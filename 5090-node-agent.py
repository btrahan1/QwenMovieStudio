#!/usr/bin/env python3
"""
RTX 5090 Shape-Shifter Node Agent (port 4400).

Allows EVO-X2 Mission Control (:4300) and QwenGravity to inspect and dynamically
switch the RTX 5090 (24 GB GDDR7) between:
  - "movie" mode: ComfyUI CUDA (:8188) for Flux / Sonic / LTX / MuseTalk
  - "coder" mode: llama-server CUDA (:8081) for 190 tok/s QwenStudio / QwenGravity coding

Never interrupts an active ComfyUI render unless force=true.
"""
from __future__ import annotations

import json
import os
import socket
import subprocess
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PORT = 4400
KIT_DIR = Path(r"C:\Projects\5090Laptop")
LOGS_DIR = KIT_DIR / "logs"
LOGS_DIR.mkdir(parents=True, exist_ok=True)

SWITCH_LOCK = threading.Lock()
IS_SWITCHING = False
LAST_ERROR = ""


def is_port_open(port: int) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.6):
            return True
    except Exception:
        return False


def fetch_json(url: str, timeout: float = 2.0):
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return True, json.loads(r.read().decode("utf-8", errors="replace"))
    except Exception:
        return False, None


def kill_port(port: int) -> None:
    ps = (
        f"$pids = (Get-NetTCPConnection -LocalPort {port} -State Listen -ErrorAction SilentlyContinue).OwningProcess | Sort-Object -Unique; "
        f"foreach ($p in $pids) {{ if ($p -gt 0) {{ taskkill /PID $p /T /F | Out-Null }} }}"
    )
    subprocess.run(["powershell", "-NoProfile", "-Command", ps], capture_output=True, timeout=12)


def get_status() -> dict:
    comfy_up, stats = fetch_json("http://127.0.0.1:8188/system_stats", 1.8)
    comfy_busy = False
    comfy_running = 0
    comfy_pending = 0
    vram_used_gb = 0.0
    vram_total_gb = 24.0
    if comfy_up:
        ok_q, q = fetch_json("http://127.0.0.1:8188/queue", 1.8)
        if ok_q and isinstance(q, dict):
            comfy_running = len(q.get("queue_running") or [])
            comfy_pending = len(q.get("queue_pending") or [])
            comfy_busy = (comfy_running + comfy_pending) > 0
        if isinstance(stats, dict):
            devs = stats.get("devices") or []
            if devs:
                vt = float(devs[0].get("vram_total") or 0)
                vf = float(devs[0].get("vram_free") or 0)
                vram_total_gb = round(vt / (1024**3), 1)
                vram_used_gb = round(max(0.0, vt - vf) / (1024**3), 1)

    llama_up, _ = fetch_json("http://127.0.0.1:8081/v1/models", 1.8)
    mode = "movie" if comfy_up else ("coder" if llama_up else "idle")
    return {
        "ok": True,
        "node": "MSI-RTX-5090",
        "mode": mode,
        "switching": IS_SWITCHING,
        "comfyUp": comfy_up,
        "comfyBusy": comfy_busy,
        "comfyRunning": comfy_running,
        "comfyPending": comfy_pending,
        "llamaUp": llama_up,
        "vramUsedGb": vram_used_gb,
        "vramTotalGb": vram_total_gb,
        "lastError": LAST_ERROR,
    }


def switch_mode(target: str, force: bool = False) -> tuple[int, dict]:
    global IS_SWITCHING, LAST_ERROR
    target = (target or "").strip().lower()
    if target not in {"movie", "coder"}:
        return 400, {"ok": False, "error": "mode must be 'movie' or 'coder'"}

    with SWITCH_LOCK:
        st = get_status()
        if st["mode"] == target:
            return 200, {"ok": True, "alreadyInMode": True, **st}
        if target == "coder" and st["comfyBusy"] and not force:
            return 409, {
                "ok": False,
                "busy": True,
                "error": f"ComfyUI is actively rendering ({st['comfyRunning']} running, {st['comfyPending']} queued).",
            }

        IS_SWITCHING = True
        LAST_ERROR = ""
        try:
            flags = subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0

            if target == "coder":
                if is_port_open(8188):
                    kill_port(8188)
                    time.sleep(2.5)
                script = KIT_DIR / "Start-Llama5090.ps1"
                if not script.exists():
                    LAST_ERROR = f"Missing {script}"
                    return 500, {"ok": False, "error": LAST_ERROR}
                # Auto-detect Fast256K (IQ4_XS) vs MaxQuality (UD-Q4_K_XL)
                iq4 = KIT_DIR / "models" / "Qwen4-35B-A3B-IQ4_XS.gguf"
                mode_arg = "Fast256K" if iq4.exists() else "MaxQuality"
                log_f = open(LOGS_DIR / "llama5090.log", "wb")
                subprocess.Popen(
                    ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(script), "-Mode", mode_arg],
                    cwd=str(KIT_DIR),
                    stdin=subprocess.DEVNULL,
                    stdout=log_f,
                    stderr=subprocess.STDOUT,
                    creationflags=flags,
                )
                deadline = time.time() + 90
                while time.time() < deadline:
                    ok, _ = fetch_json("http://127.0.0.1:8081/v1/models", 1.5)
                    if ok:
                        return 200, {"ok": True, "switchedTo": "coder", "llamaMode": mode_arg, **get_status()}
                    time.sleep(1.2)
                tail = ""
                try:
                    tail = (LOGS_DIR / "llama5090.log").read_text(encoding="utf-8", errors="replace")[-800:]
                except Exception:
                    pass
                LAST_ERROR = f"Timed out waiting for llama-server (:8081) on 5090 ({mode_arg}). Log tail:\n{tail}"
                return 504, {"ok": False, "error": LAST_ERROR}

            else:  # target == "movie"
                if is_port_open(8081):
                    kill_port(8081)
                    time.sleep(2.0)
                script = KIT_DIR / "Start-ComfyUI-CUDA.ps1"
                if not script.exists():
                    LAST_ERROR = f"Missing {script}"
                    return 500, {"ok": False, "error": LAST_ERROR}
                log_f = open(LOGS_DIR / "comfy5090.log", "wb")
                subprocess.Popen(
                    ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(script)],
                    cwd=str(KIT_DIR),
                    stdin=subprocess.DEVNULL,
                    stdout=log_f,
                    stderr=subprocess.STDOUT,
                    creationflags=flags,
                )
                deadline = time.time() + 75
                while time.time() < deadline:
                    ok, _ = fetch_json("http://127.0.0.1:8188/system_stats", 1.5)
                    if ok:
                        return 200, {"ok": True, "switchedTo": "movie", **get_status()}
                    time.sleep(1.2)
                LAST_ERROR = "Timed out waiting for ComfyUI (:8188) on 5090."
                return 504, {"ok": False, "error": LAST_ERROR}
        finally:
            IS_SWITCHING = False


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args) -> None:
        return

    def _send(self, code: int, obj: dict) -> None:
        raw = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self) -> None:
        if self.path.startswith("/status") or self.path == "/":
            self._send(200, get_status())
            return
        if self.path.startswith("/logs"):
            out = {}
            for name in ("llama5090.log", "comfy5090.log"):
                p = LOGS_DIR / name
                if p.exists():
                    out[name] = p.read_text(encoding="utf-8", errors="replace")[-2500:]
            self._send(200, {"ok": True, "logs": out})
            return
        self._send(404, {"error": "Not found"})

    def do_POST(self) -> None:
        ln = int(self.headers.get("Content-Length") or 0)
        body = {}
        if ln > 0:
            try:
                body = json.loads(self.rfile.read(ln).decode("utf-8", errors="replace"))
            except Exception:
                body = {}
        if self.path.startswith("/mode"):
            code, res = switch_mode(str(body.get("mode") or ""), bool(body.get("force", False)))
            self._send(code, res)
            return
        self._send(404, {"error": "Not found"})


def main() -> None:
    srv = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print(f"RTX 5090 Shape-Shifter Node Agent listening on http://0.0.0.0:{PORT}/", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
