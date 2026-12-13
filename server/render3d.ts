/**
 * Headless 3D Cel-Shaded Action Shot Renderer (puppeteer-core + Three.js WebGL).
 *
 * Renders deterministic 24fps cel-shaded 3D action sequences from /stage3d.html
 * into cache/comfy/scene3d/<hash>/frame_XXXX.png so they drop straight into
 * server/comfy-pipeline.ts alongside Sonic talking WebToon characters!
 */
import puppeteer, { type Browser, type Page } from 'puppeteer-core';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const SCENE3D_CACHE = join(ROOT, 'cache', 'comfy', 'scene3d');
const ASSETS3D_DIR = join(ROOT, 'assets3d');

export type Scene3DPreset =
  | 'orbital_patrol'
  | 'dreadnought_reveal'
  | 'swarm_launch'
  | 'space_dogfight'
  | 'train_chase'
  | 'dbz_powerup'
  | 'dbz_flash_clash'
  | 'dbz_beam_clash';

export interface Scene3DRenderRequest {
  preset: Scene3DPreset;
  durationSec: number;
  width: number;
  height: number;
  fps?: number;
  seed?: number;
  serverPort: number;
}

function findBrowserExecutable(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    `${process.env.LOCALAPPDATA ?? ''}\\Google\\Chrome\\Application\\chrome.exe`,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter((p): p is string => Boolean(p));
  return candidates.find((p) => existsSync(p)) ?? null;
}

let sharedBrowser: Browser | null = null;
let sharedPage: Page | null = null;

async function getStage3DPage(serverPort: number, width: number, height: number): Promise<Page> {
  if (!sharedBrowser || !sharedBrowser.connected) {
    const exe = findBrowserExecutable();
    if (!exe) throw new Error('Chrome/Edge executable not found for headless 3D rendering.');
    sharedBrowser = await puppeteer.launch({
      executablePath: exe,
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--enable-webgl',
        '--ignore-gpu-blocklist',
        '--use-gl=angle',
        '--use-angle=d3d11',
      ],
    });
    sharedPage = null;
  }
  if (!sharedPage || sharedPage.isClosed()) {
    sharedPage = await sharedBrowser.newPage();
    await sharedPage.setViewport({ width, height, deviceScaleFactor: 1 });
    await sharedPage.goto(`http://127.0.0.1:${serverPort}/stage3d.html`, { waitUntil: 'networkidle0', timeout: 20_000 });
    await sharedPage.waitForFunction('window.__stage3dReady === true', { timeout: 15_000 });
  } else {
    const vp = sharedPage.viewport();
    if (!vp || vp.width !== width || vp.height !== height) {
      await sharedPage.setViewport({ width, height, deviceScaleFactor: 1 });
    }
  }
  return sharedPage;
}

/** Render (or return cached) 24fps cel-shaded 3D action shot PNG sequence. */
export async function renderScene3DClip(req: Scene3DRenderRequest): Promise<{ framePaths: string[]; fps: number; cached: boolean }> {
  const fps = req.fps ?? 24;
  const durationSec = Math.max(1.5, Math.min(15.0, req.durationSec));
  const totalFrames = Math.max(12, Math.ceil(durationSec * fps));

  // Fingerprint any drop-in .glb/.png models in assets3d/ so swapping a model or texture auto-rerenders!
  let glbSig = 'proc';
  if (existsSync(ASSETS3D_DIR)) {
    const files = (await readdir(ASSETS3D_DIR)).filter((f) => /\.(glb|png)$/i.test(f)).sort();
    const parts: string[] = [];
    for (const f of files) {
      const st = await stat(join(ASSETS3D_DIR, f));
      parts.push(`${f}:${st.size}:${Math.floor(st.mtimeMs)}`);
    }
    if (parts.length > 0) glbSig = parts.join(',');
  }

  const key = createHash('sha1')
    .update(`s3d_v4|${req.preset}|${req.width}x${req.height}|${fps}|${totalFrames}|${req.seed ?? 42}|${glbSig}`)
    .digest('hex')
    .slice(0, 18);
  const outDir = join(SCENE3D_CACHE, key);

  if (existsSync(outDir)) {
    const existing = (await readdir(outDir)).filter((f) => f.endsWith('.png')).sort();
    if (existing.length >= totalFrames) {
      return {
        framePaths: existing.map((f) => join(outDir, f)),
        fps,
        cached: true,
      };
    }
  }

  const t0 = Date.now();
  await mkdir(outDir, { recursive: true });
  const page = await getStage3DPage(req.serverPort, req.width, req.height);

  await page.evaluate(
    async (cfg) => {
      await (window as unknown as { initScene3D: (c: unknown) => Promise<void> }).initScene3D(cfg);
    },
    {
      preset: req.preset,
      width: req.width,
      height: req.height,
      durationSec,
      seed: req.seed ?? 42,
    }
  );

  const framePaths: string[] = [];
  for (let i = 0; i < totalFrames; i++) {
    const tSec = i / fps;
    const dataUrl = await page.evaluate((t: number) => {
      (window as unknown as { renderFrame3D: (sec: number) => void }).renderFrame3D(t);
      const canvas = document.querySelector('canvas');
      return canvas ? canvas.toDataURL('image/png') : '';
    }, tSec);
    if (!dataUrl) throw new Error('stage3d canvas returned empty frame');
    const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
    const fpath = join(outDir, `frame_${String(i).padStart(4, '0')}.png`);
    await writeFile(fpath, Buffer.from(b64, 'base64'));
    framePaths.push(fpath);
  }

  console.log(`[render3d] rendered ${req.preset} (${totalFrames} frames @ ${fps}fps) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  return { framePaths, fps, cached: false };
}
