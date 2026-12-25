/**
 * Local ComfyUI HTTP bridge for Photorealistic & WebToon rendering modes.
 *
 * Talks to ComfyUI at http://127.0.0.1:8188 (override with COMFY_URL),
 * submits a Flux.1-schnell (or SDXL) workflow, caches generated PNGs under
 * cache/comfy/<hash>.png so re-renders are instant, and serves them back.
 */
import { Router } from 'express';
import ffmpegPath from 'ffmpeg-static';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const COMFY_CACHE = join(ROOT, 'cache', 'comfy');
const COMFY_URL = (process.env.COMFY_URL ?? 'http://127.0.0.1:8188').replace(/\/$/, '');

async function uploadToComfyInput(localPath: string, targetName: string): Promise<string> {
  const bytes = await readFile(localPath);
  const form = new FormData();
  const low = targetName.toLowerCase();
  const mime = low.endsWith('.wav')
    ? 'audio/wav'
    : low.endsWith('.jpg') || low.endsWith('.jpeg')
      ? 'image/jpeg'
      : low.endsWith('.latent')
        ? 'application/octet-stream'
        : 'image/png';
  form.append('image', new Blob([bytes], { type: mime }), targetName);
  form.append('type', 'input');
  form.append('overwrite', 'true');
  const res = await fetch(`${COMFY_URL}/upload/image`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    throw new Error(`ComfyUI /upload/image failed (${res.status}): ${await res.text()}`);
  }
  const data = (await res.json()) as { name?: string };
  return data.name || targetName;
}

type ComfyOutputFile = { filename: string; subfolder: string; type: string };

let _saveVideoCapable: boolean | null = null;
async function hasSaveVideoNode(): Promise<boolean> {
  if (_saveVideoCapable !== null) return _saveVideoCapable;
  try {
    const [r1, r2] = await Promise.all([
      fetch(`${COMFY_URL}/object_info/CreateVideo`, { signal: AbortSignal.timeout(2500) }),
      fetch(`${COMFY_URL}/object_info/SaveVideo`, { signal: AbortSignal.timeout(2500) }),
    ]);
    if (!r1.ok || !r2.ok) {
      _saveVideoCapable = false;
      return false;
    }
    const [j1, j2] = (await Promise.all([r1.json(), r2.json()])) as [Record<string, unknown>, Record<string, unknown>];
    _saveVideoCapable = Boolean(j1.CreateVideo && j2.SaveVideo);
    console.log(`[comfy] Native SaveVideo MP4 transport on ${COMFY_URL}: ${_saveVideoCapable ? 'ENABLED' : 'disabled (PNG fallback)'}`);
    return _saveVideoCapable;
  } catch {
    return false;
  }
}

function extractMp4ToPngFrames(mp4Path: string, outDir: string): Promise<string[]> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (!ffmpegPath) {
      rejectPromise(new Error('ffmpeg-static not found'));
      return;
    }
    const proc = spawn(
      ffmpegPath,
      ['-hide_banner', '-loglevel', 'error', '-i', mp4Path, '-start_number', '0', '-y', join(outDir, 'frame_%04d.png')],
      { windowsHide: true }
    );
    let errTxt = '';
    proc.stderr?.on('data', (d) => { errTxt += d.toString(); });
    proc.on('error', rejectPromise);
    proc.on('close', async (code) => {
      if (code !== 0) {
        rejectPromise(new Error(`ffmpeg extract failed (${code}): ${errTxt.slice(0, 300)}`));
        return;
      }
      const files = (await readdir(outDir)).filter((f) => /^frame_\d+\.png$/i.test(f)).sort();
      resolvePromise(files);
    });
  });
}

async function fetchComfyMediaOutputs(
  outputs: ComfyOutputFile[],
  outDir: string,
  urlPrefix: string
): Promise<string[]> {
  await mkdir(outDir, { recursive: true });
  const first = outputs[0];
  if (first && /\.(mp4|webm|mov|mkv)$/i.test(first.filename)) {
    // Single-file MP4 transport over LAN (~2 MB instead of 200 PNGs / ~80 MB!)
    const viewUrl = `${COMFY_URL}/view?filename=${encodeURIComponent(first.filename)}&subfolder=${encodeURIComponent(first.subfolder ?? '')}&type=${encodeURIComponent(first.type ?? 'output')}`;
    const r = await fetch(viewUrl, { signal: AbortSignal.timeout(60_000) });
    if (!r.ok) throw new Error(`Failed to download ComfyUI MP4 (${r.status})`);
    const mp4Path = join(outDir, 'clip.mp4');
    await writeFile(mp4Path, Buffer.from(await r.arrayBuffer()));
    const extracted = await extractMp4ToPngFrames(mp4Path, outDir);
    await unlink(mp4Path).catch(() => {});
    return extracted.map((f) => `${urlPrefix}/${f}`);
  }

  // Fallback: parallel batch PNG download (12 concurrent instead of sequential 1-by-1)
  const frameUrls: string[] = new Array(outputs.length);
  const BATCH = 12;
  for (let start = 0; start < outputs.length; start += BATCH) {
    const slice = outputs.slice(start, start + BATCH);
    await Promise.all(
      slice.map(async (meta, offset) => {
        const i = start + offset;
        const viewUrl = `${COMFY_URL}/view?filename=${encodeURIComponent(meta.filename)}&subfolder=${encodeURIComponent(meta.subfolder ?? '')}&type=${encodeURIComponent(meta.type ?? 'output')}`;
        const ir = await fetch(viewUrl);
        if (!ir.ok) return;
        const fname = `frame_${String(i).padStart(4, '0')}.png`;
        await writeFile(join(outDir, fname), Buffer.from(await ir.arrayBuffer()));
        frameUrls[i] = `${urlPrefix}/${fname}`;
      })
    );
  }
  return frameUrls.filter(Boolean);
}

function collectNodeOutputFiles(
  outputs: Record<string, { images?: ComfyOutputFile[]; videos?: ComfyOutputFile[]; gifs?: ComfyOutputFile[]; latents?: ComfyOutputFile[] }>
): ComfyOutputFile[] {
  for (const nodeOut of Object.values(outputs)) {
    if (nodeOut.videos && nodeOut.videos.length > 0) return nodeOut.videos;
    if (nodeOut.gifs && nodeOut.gifs.length > 0) return nodeOut.gifs;
    if (nodeOut.images && nodeOut.images.length > 0) return nodeOut.images;
    if (nodeOut.latents && nodeOut.latents.length > 0) return nodeOut.latents;
  }
  return [];
}

async function fetchComfyCheckpoints(): Promise<string[]> {
  try {
    const res = await fetch(`${COMFY_URL}/object_info/CheckpointLoaderSimple`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      CheckpointLoaderSimple?: { input?: { required?: { ckpt_name?: [string[]] } } };
    };
    return data?.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0] ?? [];
  } catch {
    return [];
  }
}

async function fetchTextEncoders(): Promise<string[]> {
  try {
    const res = await fetch(`${COMFY_URL}/object_info/CLIPLoader`, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      CLIPLoader?: { input?: { required?: { clip_name?: [string[]] } } };
    };
    return data?.CLIPLoader?.input?.required?.clip_name?.[0] ?? [];
  } catch {
    return [];
  }
}

/** List model files in a ComfyUI folder via the matching loader node's object_info. */
async function fetchModelFolder(loaderNode: string, inputKey: string): Promise<string[]> {
  try {
    const res = await fetch(`${COMFY_URL}/object_info/${loaderNode}`, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) return [];
    const data = (await res.json()) as Record<string, { input?: { required?: Record<string, [string[]]> } }>;
    return data?.[loaderNode]?.input?.required?.[inputKey]?.[0] ?? [];
  } catch {
    return [];
  }
}

async function fetchReduxModels(): Promise<{ styleModel: string | null; clipVision: string | null }> {
  try {
    const [smRes, cvRes] = await Promise.all([
      fetch(`${COMFY_URL}/object_info/StyleModelLoader`, { signal: AbortSignal.timeout(2500) }),
      fetch(`${COMFY_URL}/object_info/CLIPVisionLoader`, { signal: AbortSignal.timeout(2500) }),
    ]);
    const smData = smRes.ok
      ? ((await smRes.json()) as { StyleModelLoader?: { input?: { required?: { style_model_name?: [string[]] } } } })
      : null;
    const cvData = cvRes.ok
      ? ((await cvRes.json()) as { CLIPVisionLoader?: { input?: { required?: { clip_name?: [string[]] } } } })
      : null;
    const styles = smData?.StyleModelLoader?.input?.required?.style_model_name?.[0] ?? [];
    const clips = cvData?.CLIPVisionLoader?.input?.required?.clip_name?.[0] ?? [];
    const styleModel = styles.find((s) => /redux/i.test(s)) ?? styles[0] ?? null;
    const clipVision = clips.find((c) => /sigclip/i.test(c)) ?? clips[0] ?? null;
    return { styleModel, clipVision };
  } catch {
    return { styleModel: null, clipVision: null };
  }
}

function buildWorkflow(opts: {
  ckpt: string;
  prompt: string;
  negativePrompt: string;
  width: number;
  height: number;
  seed: number;
  steps: number;
  cfg: number;
  refImageName?: string;
  refStrength?: number;
  styleModel?: string;
  clipVision?: string;
}): Record<string, unknown> {
  // Align dimensions to multiples of 64 for Flux/SDXL latent compatibility.
  const w = Math.max(512, Math.round(opts.width / 64) * 64);
  const h = Math.max(512, Math.round(opts.height / 64) * 64);
  const isFlux = /flux/i.test(opts.ckpt);
  const useRedux = Boolean(isFlux && opts.refImageName && opts.styleModel && opts.clipVision);

  const workflow: Record<string, unknown> = {
    '1': {
      class_type: 'CheckpointLoaderSimple',
      inputs: { ckpt_name: opts.ckpt },
    },
    '2': {
      class_type: 'CLIPTextEncode',
      inputs: { text: opts.prompt, clip: ['1', 1] },
    },
    '3': {
      class_type: 'CLIPTextEncode',
      inputs: { text: isFlux ? '' : opts.negativePrompt, clip: ['1', 1] },
    },
    '4': {
      class_type: 'EmptyLatentImage',
      inputs: { width: w, height: h, batch_size: 1 },
    },
    '5': {
      class_type: 'KSampler',
      inputs: {
        seed: opts.seed,
        steps: opts.steps,
        cfg: isFlux ? 1.0 : opts.cfg,
        sampler_name: 'euler',
        scheduler: isFlux ? 'simple' : 'normal',
        denoise: 1.0,
        model: ['1', 0],
        positive: useRedux ? ['12', 0] : ['2', 0],
        negative: ['3', 0],
        latent_image: ['4', 0],
      },
    },
    '6': {
      class_type: 'VAEDecode',
      inputs: { samples: ['5', 0], vae: ['1', 2] },
    },
    '7': {
      class_type: 'SaveImage',
      inputs: { filename_prefix: 'qwen_movie_studio', images: ['6', 0] },
    },
  };

  if (useRedux) {
    workflow['8'] = {
      class_type: 'StyleModelLoader',
      inputs: { style_model_name: opts.styleModel },
    };
    workflow['9'] = {
      class_type: 'CLIPVisionLoader',
      inputs: { clip_name: opts.clipVision },
    };
    workflow['10'] = {
      class_type: 'LoadImage',
      inputs: { image: opts.refImageName },
    };
    workflow['11'] = {
      class_type: 'CLIPVisionEncode',
      inputs: { clip_vision: ['9', 0], image: ['10', 0], crop: 'none' },
    };
    workflow['12'] = {
      class_type: 'StyleModelApply',
      inputs: {
        conditioning: ['2', 0],
        style_model: ['8', 0],
        clip_vision_output: ['11', 0],
        strength: opts.refStrength ?? 0.22,
        strength_type: 'multiply',
      },
    };
  }

  return workflow;
}

export function createComfyRouter(): Router {
  const router = Router();

  router.get('/status', async (_req, res) => {
    const checkpoints = await fetchComfyCheckpoints();
    if (checkpoints.length === 0) {
      // Distinguish between "ComfyUI offline" and "ComfyUI online, no checkpoints yet"
      try {
        const ping = await fetch(`${COMFY_URL}/system_stats`, { signal: AbortSignal.timeout(2000) });
        if (ping.ok) {
          res.json({ online: true, url: COMFY_URL, checkpoints: [] });
          return;
        }
      } catch {
        // offline
      }
      res.json({ online: false, url: COMFY_URL, checkpoints: [] });
      return;
    }
    const [redux, textEncoders] = await Promise.all([fetchReduxModels(), fetchTextEncoders()]);
    const hasLtx = checkpoints.some((c) => /ltx/i.test(c)) && textEncoders.some((t) => /t5/i.test(t));
    const hasSvd = checkpoints.some((c) => /svd/i.test(c));
    res.json({
      online: true,
      url: COMFY_URL,
      checkpoints,
      reduxReady: Boolean(redux.styleModel && redux.clipVision),
      styleModel: redux.styleModel,
      clipVision: redux.clipVision,
      animateEngine: hasLtx ? 'ltxv' : (hasSvd ? 'svd' : null),
    });
  });

  router.post('/frame', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    const negativePrompt = typeof body.negativePrompt === 'string'
      ? body.negativePrompt
      : 'blurry, distorted face, extra fingers, watermark, text, low quality';
    const width = typeof body.width === 'number' ? body.width : 768;
    const height = typeof body.height === 'number' ? body.height : 1344;
    const seed = typeof body.seed === 'number' ? Math.floor(body.seed) : 42;
    const requestedCkpt = typeof body.checkpoint === 'string' ? body.checkpoint : '';
    const refImageUrl = typeof body.refImageUrl === 'string' ? body.refImageUrl.trim() : '';
    const refStrength = typeof body.refStrength === 'number' ? Math.max(0.1, Math.min(1.0, body.refStrength)) : 0.48;

    if (!prompt) {
      res.status(400).json({ error: 'prompt is required' });
      return;
    }

    try {
      const checkpoints = await fetchComfyCheckpoints();
      if (checkpoints.length === 0) {
        res.status(503).json({
          error: `ComfyUI at ${COMFY_URL} is offline or has no checkpoints in models/checkpoints/.`,
        });
        return;
      }
      const ckpt = requestedCkpt && checkpoints.includes(requestedCkpt)
        ? requestedCkpt
        : (checkpoints.find((c) => /flux.*schnell/i.test(c)) ?? checkpoints[0]);
      const isFlux = /flux/i.test(ckpt);
      const steps = typeof body.steps === 'number' ? body.steps : (isFlux ? 4 : 20);
      const cfg = typeof body.cfg === 'number' ? body.cfg : (isFlux ? 1.0 : 7.0);

      // Optional Flux.1 Redux Reference Portrait conditioning!
      let refImageName: string | undefined;
      let styleModel: string | undefined;
      let clipVision: string | undefined;
      if (isFlux && refImageUrl) {
        const localRef = join(ROOT, refImageUrl.replace(/^\//, '').split('?')[0]);
        if (existsSync(localRef)) {
          const redux = await fetchReduxModels();
          if (redux.styleModel && redux.clipVision) {
            const refHash = createHash('sha1').update(refImageUrl).digest('hex').slice(0, 12);
            refImageName = await uploadToComfyInput(localRef, `qms_ref_${refHash}.png`);
            styleModel = redux.styleModel;
            clipVision = redux.clipVision;
          }
        }
      }

      const key = createHash('sha1')
        .update(`${ckpt}|${width}x${height}|${seed}|${steps}|${refImageName ? `${refImageUrl}@${refStrength}` : ''}|${prompt}`)
        .digest('hex')
        .slice(0, 20);
      await mkdir(COMFY_CACHE, { recursive: true });
      const outPath = join(COMFY_CACHE, `${key}.png`);
      const imageUrl = `/cache/comfy/${key}.png`;

      if (existsSync(outPath)) {
        res.json({ imageUrl, cached: true, checkpoint: ckpt, reduxUsed: Boolean(refImageName) });
        return;
      }

      const workflow = buildWorkflow({
        ckpt, prompt, negativePrompt, width, height, seed, steps, cfg,
        refImageName, refStrength, styleModel, clipVision,
      });
      const qRes = await fetch(`${COMFY_URL}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: workflow }),
      });
      if (!qRes.ok) {
        const txt = await qRes.text();
        res.status(502).json({ error: `ComfyUI rejected prompt: ${txt.slice(0, 300)}` });
        return;
      }
      const { prompt_id: promptId } = (await qRes.json()) as { prompt_id: string };

      // Poll /history/<promptId> until SaveImage produces an output (up to 4 minutes).
      let imgMeta: { filename: string; subfolder: string; type: string } | null = null;
      const deadline = Date.now() + 240_000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 800));
        const hRes = await fetch(`${COMFY_URL}/history/${promptId}`);
        if (!hRes.ok) continue;
        const hist = (await hRes.json()) as Record<string, {
          outputs?: Record<string, { images?: Array<{ filename: string; subfolder: string; type: string }> }>;
        }>;
        const entry = hist[promptId];
        if (!entry?.outputs) continue;
        for (const nodeOut of Object.values(entry.outputs)) {
          if (nodeOut.images && nodeOut.images.length > 0) {
            imgMeta = nodeOut.images[0];
            break;
          }
        }
        if (imgMeta) break;
      }

      if (!imgMeta) {
        res.status(504).json({ error: 'Timed out waiting for ComfyUI frame generation.' });
        return;
      }

      const viewUrl = `${COMFY_URL}/view?filename=${encodeURIComponent(imgMeta.filename)}&subfolder=${encodeURIComponent(imgMeta.subfolder)}&type=${encodeURIComponent(imgMeta.type)}`;
      const imgRes = await fetch(viewUrl);
      if (!imgRes.ok) throw new Error(`Failed to fetch image from ComfyUI: HTTP ${imgRes.status}`);
      const buf = Buffer.from(await imgRes.arrayBuffer());
      await writeFile(outPath, buf);

      res.json({ imageUrl, cached: false, checkpoint: ckpt });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/interrupt', async (_req, res) => {
    try {
      await fetch(`${COMFY_URL}/interrupt`, { method: 'POST', signal: AbortSignal.timeout(3000) });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---- Stage 2: Audio-driven talking portrait via ComfyUI_Sonic ----
  router.post('/talk', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const imageUrl = typeof body.imageUrl === 'string' ? body.imageUrl : '';
    const wavUrl = typeof body.wavUrl === 'string' ? body.wavUrl : '';
    const durationSec = typeof body.durationSec === 'number' ? Math.max(0.5, Math.min(30, body.durationSec)) : 4.0;
    const seed = typeof body.seed === 'number' ? Math.floor(body.seed) : 42;
    const steps = typeof body.steps === 'number' ? Math.max(6, Math.min(40, Math.floor(body.steps))) : 10;
    const minRes = typeof body.minResolution === 'number' ? Math.max(256, Math.min(768, Math.floor(body.minResolution))) : 384;
    const fastFps = body.fastFps === true; // skip Rife interpolation: native 12.5fps, ~2x faster

    if (!imageUrl || !wavUrl) {
      res.status(400).json({ error: 'imageUrl and wavUrl are required' });
      return;
    }

    try {
      const localImg = join(ROOT, imageUrl.replace(/^\//, ''));
      const localWav = join(ROOT, wavUrl.replace(/^\//, ''));
      if (!existsSync(localImg) || !existsSync(localWav)) {
        res.status(404).json({ error: 'Source image or WAV file not found on disk.' });
        return;
      }

      const key = createHash('sha1')
        .update(`sonic|${imageUrl}|${wavUrl}|${durationSec.toFixed(2)}|${seed}|${steps}|${minRes}|${fastFps ? 'f12' : 'f25'}`)
        .digest('hex')
        .slice(0, 20);
      const outDir = join(COMFY_CACHE, 'talk', key);
      if (existsSync(outDir)) {
        const existing = (await readdir(outDir)).filter((f) => f.endsWith('.png')).sort();
        if (existing.length > 0) {
          res.json({
            frameUrls: existing.map((f) => `/cache/comfy/talk/${key}/${f}`),
            fps: fastFps ? 12.5 : 25,
            cached: true,
          });
          return;
        }
      }

      // Upload source portrait + Kokoro WAV to ComfyUI's input/ folder over HTTP (works locally AND across LAN!).
      const imgInName = await uploadToComfyInput(localImg, `qms_${key}_${basename(localImg)}`);
      const wavInName = await uploadToComfyInput(localWav, `qms_${key}_${basename(localWav)}`);

      const checkpoints = await fetchComfyCheckpoints();
      const svdCkpt = checkpoints.find((c) => /svd_xt/i.test(c)) ?? 'svd_xt_1_1.safetensors';

      const workflow: Record<string, unknown> = {
        '1': { class_type: 'LoadImage', inputs: { image: imgInName } },
        '2': { class_type: 'LoadAudio', inputs: { audio: wavInName } },
        '3': {
          class_type: 'SONICNativeLoader',
          inputs: {
            svd_checkpoint: svdCkpt,
            sonic_unet: 'unet.pth',
            ip_audio_scale: 1.15,
            dtype: 'fp16',
          },
        },
        '4': {
          class_type: 'SONICNativePreData',
          inputs: {
            clip_vision: ['3', 2],
            vae: ['3', 1],
            audio: ['2', 0],
            image: ['1', 0],
            min_resolution: minRes,
            duration: durationSec,
          },
        },
        '5': {
          class_type: 'SONICNativeSampler',
          inputs: {
            model: ['3', 0],
            sonic_data: ['4', 0],
            seed,
            steps,
            dynamic_scale: 1.2,
            fps: 12.5,
            appearance_guidance: 2.0,
            audio_guidance: 8.0,
            strength: 1.0,
          },
        },
        '6': {
          class_type: 'VAEDecode',
          inputs: { samples: ['5', 0], vae: ['3', 1] },
        },
        '7': {
          class_type: 'SONICNativeRife',
          inputs: { images: ['6', 0], fps: 12.5 },
        },
      };

      const useMp4 = await hasSaveVideoNode();
      const outFps = fastFps ? 12.5 : 25;
      // fastFps: skip the Rife interpolation node - VAEDecode feeds the video
      // writer directly at the sampler's native 12.5fps (~2x fewer frames).
      const faceOut = fastFps ? ['6', 0] : ['7', 0];
      if (useMp4) {
        workflow['8'] = {
          class_type: 'CreateVideo',
          inputs: { images: faceOut, fps: outFps },
        };
        workflow['9'] = {
          class_type: 'SaveVideo',
          inputs: { video: ['8', 0], filename_prefix: `qms_talk_${key}`, format: 'mp4', codec: 'h264' },
        };
      } else {
        workflow['8'] = {
          class_type: 'SaveImage',
          inputs: { filename_prefix: `qms_talk_${key}`, images: faceOut },
        };
      }

      const qRes = await fetch(`${COMFY_URL}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: workflow }),
      });
      if (!qRes.ok) {
        const txt = await qRes.text();
        res.status(502).json({ error: `ComfyUI Sonic rejected prompt: ${txt.slice(0, 300)}` });
        return;
      }
      const { prompt_id: promptId } = (await qRes.json()) as { prompt_id: string };

      let mediaOut: ComfyOutputFile[] = [];
      let execError: string | null = null;
      const deadline = Date.now() + 1_200_000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1200));
        const hRes = await fetch(`${COMFY_URL}/history/${promptId}`);
        if (!hRes.ok) continue;
        const hist = (await hRes.json()) as Record<string, {
          status?: { status_str?: string; messages?: Array<[string, Record<string, unknown>]> };
          outputs?: Record<string, { images?: ComfyOutputFile[]; videos?: ComfyOutputFile[]; gifs?: ComfyOutputFile[] }>;
        }>;
        const entry = hist[promptId];
        if (!entry) continue;
        if (entry.status?.status_str === 'error') {
          execError = JSON.stringify(entry.status.messages ?? 'Sonic execution error').slice(0, 300);
          break;
        }
        if (entry.outputs) {
          mediaOut = collectNodeOutputFiles(entry.outputs);
          if (mediaOut.length > 0) break;
        }
      }

      if (execError) {
        res.status(422).json({ fallback: true, error: execError });
        return;
      }
      if (mediaOut.length === 0) {
        res.status(504).json({ fallback: true, error: 'Timed out waiting for ComfyUI Sonic.' });
        return;
      }

      const frameUrls = await fetchComfyMediaOutputs(mediaOut, outDir, `/cache/comfy/talk/${key}`);
      res.json({ frameUrls, fps: outFps, cached: false, mp4Transport: useMp4 });
    } catch (err) {
      res.status(500).json({ fallback: true, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---- Stage 2b: Image-to-Video Action Animation (auto-selects LTX-Video if installed, else native SVD-XT 1.1!) ----
  router.post('/animate', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const imageUrl = typeof body.imageUrl === 'string' ? body.imageUrl.trim() : '';
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : 'smooth cinematic motion, subtle camera movement, rich atmosphere';
    const durationSec = typeof body.durationSec === 'number' ? Math.max(1.5, Math.min(6.0, body.durationSec)) : 3.0;
    const width = typeof body.width === 'number' ? Math.max(384, Math.min(1024, Math.round(body.width / 32) * 32)) : 768;
    const height = typeof body.height === 'number' ? Math.max(384, Math.min(1024, Math.round(body.height / 32) * 32)) : 448;
    const seed = typeof body.seed === 'number' ? Math.floor(body.seed) : 42;

    if (!imageUrl) {
      res.status(400).json({ error: 'imageUrl is required' });
      return;
    }

    try {
      const localImg = join(ROOT, imageUrl.replace(/^\//, '').split('?')[0]);
      if (!existsSync(localImg)) {
        res.status(404).json({ error: 'Source keyframe image not found on disk.' });
        return;
      }

      const [checkpoints, textEncoders, diffusionModels, vaeModels, loraModels] = await Promise.all([
        fetchComfyCheckpoints(),
        fetchTextEncoders(),
        fetchModelFolder('UNETLoader', 'unet_name'),
        fetchModelFolder('VAELoader', 'vae_name'),
        fetchModelFolder('LoraLoaderModelOnly', 'lora_name'),
      ]);
      const ltxCkpt = checkpoints.find((c) => /ltx/i.test(c));
      const t5Enc = textEncoders.find((t) => /t5/i.test(t));
      const svdCkpt = checkpoints.find((c) => /svd/i.test(c));
      const wanCkpt = diffusionModels.find((c) => /wan2\.2.*ti2v.*5b/i.test(c)) ?? diffusionModels.find((c) => /wan.*ti2v/i.test(c));
      const umt5Enc = textEncoders.find((t) => /umt5/i.test(t));
      // Wan 2.2 5B TI2V REQUIRES the wan2.2 VAE (higher compression); the wan2.1 VAE causes latent size mismatches.
      const wanVae = vaeModels.find((v) => /^wan2\.2_vae/i.test(v)) ?? vaeModels.find((v) => /wan.*vae/i.test(v));
      // Wan 2.2 14B I2V FP8 (high+low noise) + LightX2V 4-step LoRAs. Uses the wan2.1 VAE (NOT wan2.2).
      const wan14High = diffusionModels.find((c) => /wan2\.2/i.test(c) && /14b/i.test(c) && /high/i.test(c));
      const wan14Low = diffusionModels.find((c) => /wan2\.2/i.test(c) && /14b/i.test(c) && /low/i.test(c));
      const wan21Vae = vaeModels.find((v) => /2\.1_vae/i.test(v));
      const loraHigh = loraModels.find((l) => /lightx2v/i.test(l) && /high/i.test(l));
      const loraLow = loraModels.find((l) => /lightx2v/i.test(l) && /low/i.test(l));
      const wan14Ready = Boolean(wan14High && wan14Low && wan21Vae && umt5Enc && loraHigh && loraLow);
      const engineReq = typeof body.engine === 'string' ? body.engine.trim().toLowerCase() : 'auto';
      let engine: 'wan14' | 'wan22' | 'ltxv' | 'svd' | null = null;
      if (engineReq === 'wan14' && wan14Ready) engine = 'wan14';
      else if (engineReq === 'wan22' || (engineReq === 'auto' && wanCkpt && umt5Enc && wanVae)) engine = 'wan22';
      else if ((engineReq === 'ltxv' || engineReq === 'auto') && ltxCkpt && t5Enc) engine = 'ltxv';
      else if ((engineReq === 'svd' || engineReq === 'auto') && svdCkpt) engine = 'svd';

      if (!engine) {
        res.status(503).json({
          fallback: true,
          error: `No local I2V model found (requested: ${engineReq}; have wan14=${wan14Ready}, wan=${Boolean(wanCkpt && umt5Enc && wanVae)}, ltx=${Boolean(ltxCkpt && t5Enc)}, svd=${Boolean(svdCkpt)}).`,
        });
        return;
      }

      const outFps = engine === 'ltxv' ? 24 : (engine === 'wan22' || engine === 'wan14') ? 16 : 8;
      const key = createHash('sha1')
        .update(`anim3|${engine}|${imageUrl}|${width}x${height}|${durationSec.toFixed(1)}|${seed}|${prompt.slice(0, 120)}`)
        .digest('hex')
        .slice(0, 20);
      const outDir = join(COMFY_CACHE, 'anim', key);
      if (existsSync(outDir)) {
        const existing = (await readdir(outDir)).filter((f) => f.endsWith('.png')).sort();
        if (existing.length > 0) {
          res.json({
            frameUrls: existing.map((f) => `/cache/comfy/anim/${key}/${f}`),
            fps: outFps,
            engine,
            cached: true,
          });
          return;
        }
      }

      const imgInName = await uploadToComfyInput(localImg, `qms_anim_${key}_${basename(localImg)}`);

      // ---- Wan 2.2 14B I2V FP8 + LightX2V 4-step LoRAs: 2-PASS split-VRAM design ----
      // Pass 1 (high-noise, steps 0-2) -> SaveLatent -> free VRAM -> download/re-upload latent.
      // Pass 2 (low-noise, steps 2-4) -> VAEDecode -> SaveVideo/SaveImage.
      // Mirrors StoryStudio's animate_shot_wan14_turbo() (verified ~56s for a 3s 768x448 clip on 24GB).
      if (engine === 'wan14') {
        const negPrompt = 'distorted face, melting face, warped eyes, extra limbs, blurry, watermark, text';
        const rawFrames = Math.max(21, Math.min(81, Math.round(Math.min(5.0, durationSec) * 16)));
        const length = Math.floor((rawFrames - 1) / 4) * 4 + 1;
        const freeVram = async () => {
          try { await fetch(`${COMFY_URL}/free`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ unload_models: true, free_memory: true }) }); } catch { /* best effort */ }
        };
        const runPass = async (wf: Record<string, unknown>, timeoutMs: number): Promise<ComfyOutputFile[]> => {
          const qRes = await fetch(`${COMFY_URL}/prompt`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: wf }) });
          if (!qRes.ok) throw new Error(`ComfyUI rejected wan14 pass: ${(await qRes.text()).slice(0, 300)}`);
          const { prompt_id: pid } = (await qRes.json()) as { prompt_id: string };
          const deadline = Date.now() + timeoutMs;
          while (Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 1200));
            const hRes = await fetch(`${COMFY_URL}/history/${pid}`);
            if (!hRes.ok) continue;
            const hist = (await hRes.json()) as Record<string, { status?: { status_str?: string; messages?: Array<[string, Record<string, unknown>]> }; outputs?: Record<string, { images?: ComfyOutputFile[]; videos?: ComfyOutputFile[]; gifs?: ComfyOutputFile[]; latents?: ComfyOutputFile[] }> }>;
            const entry = hist[pid];
            if (!entry) continue;
            if (entry.status?.status_str === 'error') throw new Error(`wan14 pass error: ${JSON.stringify(entry.status.messages ?? 'error').slice(0, 300)}`);
            if (entry.outputs) {
              const files = collectNodeOutputFiles(entry.outputs);
              if (files.length > 0) return files;
            }
          }
          throw new Error('wan14 pass timed out');
        };

        const buildPass = (unet: string, lora: string, latentNode: Record<string, unknown> | null, tailNodes: Record<string, unknown>) => ({
          '1': { class_type: 'UNETLoader', inputs: { unet_name: unet, weight_dtype: 'fp8_e4m3fn_fast' } },
          '2': { class_type: 'LoraLoaderModelOnly', inputs: { model: ['1', 0], lora_name: lora, strength_model: 1.0 } },
          '3': { class_type: 'ModelSamplingSD3', inputs: { model: ['2', 0], shift: 5.0 } },
          '5': { class_type: 'CLIPLoader', inputs: { clip_name: umt5Enc, type: 'wan' } },
          '6': { class_type: 'VAELoader', inputs: { vae_name: wan21Vae } },
          '7': { class_type: 'LoadImage', inputs: { image: imgInName } },
          '8': { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['5', 0] } },
          '9': { class_type: 'CLIPTextEncode', inputs: { text: negPrompt, clip: ['5', 0] } },
          '10': { class_type: 'WanImageToVideo', inputs: { positive: ['8', 0], negative: ['9', 0], vae: ['6', 0], width, height, length, batch_size: 1, start_image: ['7', 0] } },
          ...(latentNode ? { '11': latentNode } : {}),
          ...tailNodes,
        });

        // PASS 1: high-noise, steps 0 -> 2, save latent.
        await freeVram();
        const wfHigh = buildPass(wan14High!, loraHigh!, null, {
          '11': { class_type: 'KSamplerAdvanced', inputs: { model: ['3', 0], add_noise: 'enable', noise_seed: seed, steps: 4, cfg: 1.0, sampler_name: 'euler', scheduler: 'simple', positive: ['10', 0], negative: ['10', 1], latent_image: ['10', 2], start_at_step: 0, end_at_step: 2, return_with_leftover_noise: 'enable' } },
          '12': { class_type: 'SaveLatent', inputs: { samples: ['11', 0], filename_prefix: `qms_w14_${key}` } },
        });
        const latFiles = await runPass(wfHigh, 300_000);
        const latMeta = latFiles[0];
        if (!latMeta) throw new Error('wan14 pass 1 produced no latent');
        const latView = `${COMFY_URL}/view?filename=${encodeURIComponent(latMeta.filename)}&subfolder=${encodeURIComponent(latMeta.subfolder ?? '')}&type=${encodeURIComponent(latMeta.type ?? 'output')}`;
        const latRes = await fetch(latView, { signal: AbortSignal.timeout(60_000) });
        if (!latRes.ok) throw new Error(`failed to download wan14 latent (${latRes.status})`);
        const latPath = join(outDir, '_pass1.latent');
        await mkdir(outDir, { recursive: true });
        await writeFile(latPath, Buffer.from(await latRes.arrayBuffer()));
        const latInName = await uploadToComfyInput(latPath, `qms_w14_${key}.latent`);
        await unlink(latPath).catch(() => {});

        // PASS 2: low-noise, steps 2 -> 4, decode + save.
        await freeVram();
        const useMp4 = await hasSaveVideoNode();
        const tailLow: Record<string, unknown> = useMp4
          ? { '13': { class_type: 'VAEDecode', inputs: { samples: ['12', 0], vae: ['6', 0] } }, '14': { class_type: 'CreateVideo', inputs: { images: ['13', 0], fps: outFps } }, '15': { class_type: 'SaveVideo', inputs: { video: ['14', 0], filename_prefix: `qms_anim_${key}`, format: 'mp4', codec: 'h264' } } }
          : { '13': { class_type: 'VAEDecode', inputs: { samples: ['12', 0], vae: ['6', 0] } }, '14': { class_type: 'SaveImage', inputs: { filename_prefix: `qms_anim_${key}`, images: ['13', 0] } } };
        const wfLow = buildPass(wan14Low!, loraLow!, { class_type: 'LoadLatent', inputs: { latent: latInName } }, {
          '12': { class_type: 'KSamplerAdvanced', inputs: { model: ['3', 0], add_noise: 'disable', noise_seed: seed, steps: 4, cfg: 1.0, sampler_name: 'euler', scheduler: 'simple', positive: ['10', 0], negative: ['10', 1], latent_image: ['11', 0], start_at_step: 2, end_at_step: 4, return_with_leftover_noise: 'disable' } },
          ...tailLow,
        });
        const mediaOut = await runPass(wfLow, 300_000);
        const frameUrls = await fetchComfyMediaOutputs(mediaOut, outDir, `/cache/comfy/anim/${key}`);
        res.json({ frameUrls, fps: outFps, engine, cached: false, mp4Transport: useMp4 });
        return;
      }

      let workflow: Record<string, unknown>;
      if (engine === 'wan22') {
        // Wan 2.2 5B TI2V image-to-video (native ComfyUI nodes; 16fps output, length step 4).
        const wanLength = Math.max(17, Math.min(121, Math.round(Math.min(5.0, durationSec) * 16 / 4) * 4));
        workflow = {
          '1': { class_type: 'UNETLoader', inputs: { unet_name: wanCkpt, weight_dtype: 'default' } },
          '2': { class_type: 'CLIPLoader', inputs: { clip_name: umt5Enc, type: 'wan' } },
          '3': { class_type: 'VAELoader', inputs: { vae_name: wanVae } },
          '4': { class_type: 'LoadImage', inputs: { image: imgInName } },
          '5': { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['2', 0] } },
          '6': { class_type: 'CLIPTextEncode', inputs: { text: 'bright colors, oversaturated, extra limbs, extra fingers, disfigured face, watermark, text', clip: ['2', 0] } },
          '7': {
            class_type: 'Wan22ImageToVideoLatent',
            inputs: {
              vae: ['3', 0],
              width,
              height,
              length: wanLength,
              batch_size: 1,
              start_image: ['4', 0],
            },
          },
          '8': {
            class_type: 'KSampler',
            inputs: {
              model: ['1', 0],
              seed,
              steps: 20,
              cfg: 5.0,
              sampler_name: 'euler',
              scheduler: 'simple',
              positive: ['5', 0],
              negative: ['6', 0],
              latent_image: ['7', 0],
              denoise: 1.0,
            },
          },
          '9': { class_type: 'VAEDecode', inputs: { samples: ['8', 0], vae: ['3', 0] } },
        };
      } else if (engine === 'ltxv') {
        // Native ComfyUI LTX-Video I2V workflow (LTXVPreprocess + 20 steps keeps characters solid with smooth motion)
        // LTX-Video 0.9.5 was trained on ~5s clips; 121 frames @ 24fps is the safe max on a 24GB card at 768x512.
        const rawFrames = Math.max(25, Math.min(121, Math.round(Math.min(5.0, durationSec) * 24)));
        const ltxLength = Math.floor((rawFrames - 1) / 8) * 8 + 1;
        workflow = {
          '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: ltxCkpt } },
          '2': { class_type: 'CLIPLoader', inputs: { clip_name: t5Enc, type: 'ltxv' } },
          '3': { class_type: 'LoadImage', inputs: { image: imgInName } },
          '13': { class_type: 'LTXVPreprocess', inputs: { image: ['3', 0], img_compression: 32 } },
          '4': { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['2', 0] } },
          '5': { class_type: 'CLIPTextEncode', inputs: { text: 'low quality, worst quality, deformed, melting, dissolving, blurry, watermark', clip: ['2', 0] } },
          '6': { class_type: 'LTXVConditioning', inputs: { positive: ['4', 0], negative: ['5', 0], frame_rate: 24.0 } },
          '7': {
            class_type: 'LTXVImgToVideo',
            inputs: {
              positive: ['6', 0],
              negative: ['6', 1],
              vae: ['1', 2],
              image: ['13', 0],
              width,
              height,
              length: ltxLength,
              batch_size: 1,
              strength: 0.78,
            },
          },
          '8': { class_type: 'LTXVScheduler', inputs: { steps: 20, max_shift: 2.05, base_shift: 0.95, stretch: true, terminal: 0.1 } },
          '9': { class_type: 'KSamplerSelect', inputs: { sampler_name: 'euler' } },
          '10': {
            class_type: 'SamplerCustom',
            inputs: {
              model: ['1', 0],
              add_noise: true,
              noise_seed: seed,
              cfg: 3.5,
              positive: ['7', 0],
              negative: ['7', 1],
              sampler: ['9', 0],
              sigmas: ['8', 0],
              latent_image: ['7', 2],
            },
          },
          '11': { class_type: 'VAEDecode', inputs: { samples: ['10', 0], vae: ['1', 2] } },
        };
      } else {
        // Native ComfyUI SVD-XT 1.1 I2V workflow (works out of the box with svd_xt_1_1.safetensors!)
        const svdW = Math.round(Math.min(1024, Math.max(512, width)) / 64) * 64;
        const svdH = Math.round(Math.min(576, Math.max(320, height)) / 64) * 64;
        const svdFrames = Math.max(14, Math.min(25, Math.round(durationSec * 8)));
        workflow = {
          '1': { class_type: 'ImageOnlyCheckpointLoader', inputs: { ckpt_name: svdCkpt } },
          '2': { class_type: 'LoadImage', inputs: { image: imgInName } },
          '3': {
            class_type: 'SVD_img2vid_Conditioning',
            inputs: {
              clip_vision: ['1', 1],
              init_image: ['2', 0],
              vae: ['1', 2],
              width: svdW,
              height: svdH,
              video_frames: svdFrames,
              motion_bucket_id: 110,
              fps: 8,
              augmentation_level: 0.02,
            },
          },
          '4': {
            class_type: 'KSampler',
            inputs: {
              model: ['1', 0],
              seed,
              steps: 16,
              cfg: 2.5,
              sampler_name: 'euler',
              scheduler: 'karras',
              positive: ['3', 0],
              negative: ['3', 1],
              latent_image: ['3', 2],
              denoise: 1.0,
            },
          },
          '5': { class_type: 'VAEDecode', inputs: { samples: ['4', 0], vae: ['1', 2] } },
        };
      }

      const useMp4Anim = await hasSaveVideoNode();
      const decNode = engine === 'ltxv' ? '11' : engine === 'wan22' ? '9' : '5';
      if (useMp4Anim) {
        workflow['12'] = { class_type: 'CreateVideo', inputs: { images: [decNode, 0], fps: outFps } };
        // NOTE: node id '13' is taken by LTXVPreprocess in the ltxv branch — use '14' to avoid clobbering it.
        workflow['14'] = {
          class_type: 'SaveVideo',
          inputs: { video: ['12', 0], filename_prefix: `qms_anim_${key}`, format: 'mp4', codec: 'h264' },
        };
      } else {
        workflow['12'] = { class_type: 'SaveImage', inputs: { filename_prefix: `qms_anim_${key}`, images: [decNode, 0] } };
      }

      const qRes = await fetch(`${COMFY_URL}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: workflow }),
      });
      if (!qRes.ok) {
        res.status(502).json({ fallback: true, error: `ComfyUI I2V rejected prompt: ${(await qRes.text()).slice(0, 300)}` });
        return;
      }
      const { prompt_id: promptId } = (await qRes.json()) as { prompt_id: string };

      let mediaOut: ComfyOutputFile[] = [];
      let execError: string | null = null;
      const deadline = Date.now() + 1_200_000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1200));
        const hRes = await fetch(`${COMFY_URL}/history/${promptId}`);
        if (!hRes.ok) continue;
        const hist = (await hRes.json()) as Record<string, {
          status?: { status_str?: string; messages?: Array<[string, Record<string, unknown>]> };
          outputs?: Record<string, { images?: ComfyOutputFile[]; videos?: ComfyOutputFile[]; gifs?: ComfyOutputFile[] }>;
        }>;
        const entry = hist[promptId];
        if (!entry) continue;
        if (entry.status?.status_str === 'error') {
          execError = JSON.stringify(entry.status.messages ?? 'I2V execution error').slice(0, 300);
          break;
        }
        if (entry.outputs) {
          mediaOut = collectNodeOutputFiles(entry.outputs);
          if (mediaOut.length > 0) break;
        }
      }

      if (execError) {
        res.status(422).json({ fallback: true, error: execError });
        return;
      }
      if (mediaOut.length === 0) {
        res.status(504).json({ fallback: true, error: 'Timed out waiting for ComfyUI I2V animation.' });
        return;
      }

      const frameUrls = await fetchComfyMediaOutputs(mediaOut, outDir, `/cache/comfy/anim/${key}`);
      res.json({ frameUrls, fps: outFps, engine, cached: false, mp4Transport: useMp4Anim });
    } catch (err) {
      res.status(500).json({ fallback: true, error: err instanceof Error ? err.message : String(err) });
    }
  });

  return router;
}
