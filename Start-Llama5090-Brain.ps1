# Start-Llama5090-Brain.ps1 — QwenGravity "brain" model on RTX 5090, port 8082.
# Sized to co-exist with ComfyUI (~6-8 GB) in 24 GB VRAM.
# Model: Qwen3-30B-A3B-Instruct-2507 UD-Q2_K_XL (~11.8 GB file, ~15.5 GB total with 128K q4_0 KV cache)
param(
    [int]$Port = 8082,
    [int]$ContextSize = 131072,
    [string]$LlamaExe = "C:\Projects\5090Laptop\llama.cpp\llama-server.exe",
    [string]$ModelsDir = "C:\Projects\5090Laptop\models"
)

$modelPath = Join-Path $ModelsDir "Qwen3-30B-A3B-Instruct-2507-UD-Q2_K_XL.gguf"

if (-not (Test-Path $LlamaExe)) {
    Write-Error "llama-server.exe not found at $LlamaExe"
    exit 1
}
if (-not (Test-Path $modelPath)) {
    Write-Error "Model not found: $modelPath — run Download-BrainModel-5090.ps1 first."
    exit 1
}

# VRAM guard: refuse to start if ComfyUI is using more than 6 GB (128K brain needs ~17 GB incl. compute buffers)
try {
    $stats = Invoke-RestMethod "http://127.0.0.1:8188/system_stats" -TimeoutSec 3
    $dev = $stats.devices[0]
    $vramUsedGb = [math]::Round(($dev.vram_total - $dev.vram_free) / 1GB, 1)
    if ($vramUsedGb -gt 6) {
        Write-Warning "ComfyUI is using $vramUsedGb GB VRAM. 128K brain model needs ~17 GB. Aborting - try again when ComfyUI is lighter, or run with -ContextSize 65536."
        exit 1
    }
    Write-Host "VRAM check OK: ComfyUI using $vramUsedGb GB, ~$([math]::Round(24 - $vramUsedGb, 1)) GB free for brain." -ForegroundColor Green
} catch {
    Write-Host "Could not reach ComfyUI stats (may be down) — proceeding without VRAM guard." -ForegroundColor Yellow
}

$argsList = @(
    "-m", $modelPath,
    "--alias", "qwen3-30b-brain",
    "-ngl", "999",
    "-c", "$ContextSize",
    "-fa", "on",
    "-ctk", "q4_0",
    "-ctv", "q4_0",
    "-b", "2048",
    "-ub", "512",
    "--parallel", "1",
    "--jinja",
    "--temp", "0.7",
    "--top-p", "0.9",
    "--top-k", "40",
    "--min-p", "0.05",
    "--host", "0.0.0.0",
    "--port", "$Port"
)

Write-Host "Starting QwenGravity Brain (Qwen3-30B-A3B-Instruct-2507 UD-Q2_K_XL) on http://0.0.0.0:$Port ..." -ForegroundColor Cyan
& $LlamaExe @argsList