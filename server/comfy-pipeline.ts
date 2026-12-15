/**
 * Server-side ComfyUI + Kokoro + @napi-rs/canvas + FFmpeg MP4 Render Pipeline.
 *
 * Eliminates the ~5,000 browser-to-server PNG HTTP uploads per episode by:
 *   1. Running Kokoro TTS (with disk cache) directly in-process
 *   2. Generating/caching ComfyUI Flux keyframes directly on the server
 *   3. Compositing Ken Burns + Kinetic Captions + System Boxes + CTA on @napi-rs/canvas
 *   4. Piping raw RGBA frames straight into ffmpeg-static (zero PNG encode/decode overhead!)
 *   5. Muxing all TTS + SFX audio tracks into projects/<project>/out/<title>.mp4
 */
import { createCanvas, loadImage, type Image } from '@napi-rs/canvas';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ffmpegPath from 'ffmpeg-static';

import { synthesize, encodeWav } from './tts.js';
import { analyzeLipsync, loadCachedTrack, saveCachedTrack, ttsCacheKey } from './lipsync.js';
import {
  drawStudioOverlayServer,
  ensureOverlayFonts,
  preloadOverlayMedia,
  type CaptionState,
  type CtaState,
  type MediaOverlayState,
  type NewsBannerState,
  type SystemBoxState,
} from './overlay.js';
import { renderScene3DClip, type Scene3DPreset } from './render3d.js';
import { ensureMusicBed, pickMusicMood } from './music.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const PROJECTS_DIR = join(ROOT, 'projects');
const TTS_CACHE_DIR = join(ROOT, 'cache', 'tts');
const COMFY_CACHE_DIR = join(ROOT, 'cache', 'comfy');
const RENDER_TMP = join(ROOT, 'cache', 'render');
const COMFY_URL = process.env.COMFY_URL ?? 'http://127.0.0.1:8188';
const LLM_URL = (process.env.LLM_URL ?? 'http://127.0.0.1:8081').replace(/\/+$/, '');
const LLM_MODEL = process.env.LLM_MODEL ?? 'qwen4-35b-a3b';
const LLM_API_KEY = process.env.LLM_API_KEY ?? '';
const VISION_QC_ENABLED = process.env.VISION_QC !== '0';

export type ServerComfyMode =
  | 'comfy_photo'
  | 'comfy_webtoon'
  | 'comfy_talk_photo'
  | 'comfy_talk_webtoon';

export interface ServerRenderFormat {
  id: string;
  width: number;
  height: number;
  fps: number;
}

export const SERVER_RENDER_FORMATS: Record<string, ServerRenderFormat> = {
  shorts: { id: 'shorts', width: 1080, height: 1920, fps: 30 },
  fast720: { id: 'fast720', width: 1280, height: 720, fps: 30 },
  '1080p': { id: '1080p', width: 1920, height: 1080, fps: 30 },
  square: { id: 'square', width: 1080, height: 1080, fps: 30 },
};

export interface ServerScreenplayCast {
  id: string;
  character: string;
  voice: string;
  name: string;
  costume?: string;
  appearance?: string;
  identity?: string;
  defaultOutfit?: string;
  seed?: number;
  refImageUrl?: string;
  isNarrator?: boolean;
}

export interface ServerScreenplayBeat {
  type: string;
  who?: string;
  emotion?: string;
  camera?: string;
  text?: string;
  seconds?: number;
  set?: string;
  lighting?: string;
  name?: string;
  title?: string;
  subtitle?: string;
  url?: string;
  badge?: string;
  media?: string;
  mediaLabel?: string;
  visualPrompt?: string;
  featuredWho?: string;
  outfit?: string;
  systemBox?: { title?: string; body: string };
  /** Optional cel-shaded 3D Three.js action shot choreography! */
  scene3d?: { preset: Scene3DPreset };
}

export interface ServerScreenplayScene {
  id: string;
  set?: string;
  setting?: string;
  outfits?: Record<string, string>;
  customSet?: { name?: string };
  lighting?: string;
  staging?: Record<string, { pos: [number, number, number]; face?: string; posture?: 'stand' | 'sit' }>;
  beats: ServerScreenplayBeat[];
}

export interface ServerScreenplay {
  title: string;
  seriesSlug?: string;
  format?: { aspect?: string; width?: number; height?: number; fps?: number };
  cast: ServerScreenplayCast[];
  scenes: ServerScreenplayScene[];
}

interface ServerTimelineBeat extends ServerScreenplayBeat {
  index: number;
  start: number;
  duration: number;
  end: number;
  wavPath?: string;
  wavUrl?: string;
  durationSec?: number;
  setting?: string;
  sceneId?: string;
}

export interface ServerRenderOptions {
  mode: ServerComfyMode;
  screenplay: ServerScreenplay;
  projectName: string;
  format: ServerRenderFormat;
  captionsEnabled: boolean;
  /** Animate speaking character dialogue shots with audio-driven lip-sync (Sonic). */
  animateDialogue?: boolean;
  /** Animate narrator & action visualPrompt shots with Image-to-Video (LTX-Video / SVD-XT). */
  animateActions?: boolean;
  /** Fast Sonic mode (6 steps @ 320px instead of 12 steps @ 384px — ~2.5x faster on iGPU for BNN/quick clips). */
  fastSonic?: boolean;
  /** Local server port for optional /api/comfy/talk and /api/comfy/animate passes. */
  serverPort?: number;
  onProgress?: (status: string, pct: number) => void;
  shouldCancel?: () => boolean;
}

export interface ServerRenderResult {
  mp4Url: string;
  filePath: string;
  sizeBytes: number;
  durationSec: number;
  encodeSec: number;
}

const SET_DESCRIPTIONS: Record<string, string> = {
  office_day: 'bright modern tech office interior with wooden desk, glowing computer monitor, coffee mug, large window',
  elevator: 'compact brushed-steel elevator cab interior with glowing floor buttons, metal handrails, moody overhead light',
  living_room: 'cozy living room with couch, big glowing TV screen on the wall, warm lamp lighting',
  kitchen: 'modern bright home kitchen with counter, stove, warm morning light',
  sidewalk_day: 'sunny city sidewalk with storefront awnings, green trees, colorful flower beds, parked car',
  park_day: 'sunny green city park with oak trees, flower beds, wooden park bench, dappled sunlight',
  construction_site: 'outdoor urban construction site with orange traffic cones, striped barricades, yellow truck',
  coffee_shop: 'cozy modern coffee shop interior with espresso bar, warm Edison lights, wooden tables',
  street_night: 'dramatic neon-lit city street at night, glowing streetlamps, cinematic reflections',
  void: 'clean cinematic studio backdrop with dramatic rim lighting',
};

const CHARACTER_BIBLES: Record<string, string> = {
  avatar_c: '28-year-old man with short dark brown hair, neat side part, light stubble, wearing a charcoal-gray zip-up hoodie over a white crew-neck t-shirt',
  avatar_a: '26-year-old woman with shoulder-length chestnut brown bob hair and soft bangs, wearing a crisp white button-up blouse and dark navy cardigan',
  avatar_b: '25-year-old woman with long wavy auburn hair tied half-up, wearing a forest-green knit sweater and silver necklace',
  victoria: '28-year-old woman with sleek straight dark-brown shoulder-length hair, wearing a tailored cream blazer over a black mock-neck top',
  shibu: '27-year-old stylish young adult with short black layered hair, wearing a black-and-white streetwear tech jacket',
  vita: '24-year-old athletic woman with high dark ponytail, wearing a cobalt-blue zip athletic jacket',
  vivi: '25-year-old woman with short trendy pink-tinted bob hair, wearing an oversized black graphic hoodie',
  shino: '30-year-old man with neatly combed dark hair and glasses, wearing a light-blue oxford button-down shirt',
  fumiriya: '32-year-old woman with dark hair in an elegant low bun, wearing a tailored dark navy suit jacket',
  dark_shibu: '31-year-old man with sharp dark hair, wearing a long black wool overcoat over a dark turtleneck',
};

function stableCharacterSeed(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (Math.abs(h) % 900000) + 10000;
}

function safeTitle(title: string): string {
  const s = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return s || 'render';
}

function describeCastMember(sp: ServerScreenplay, castId?: string, beat?: ServerTimelineBeat): string {
  const m = sp.cast.find((c) => c.id === castId);
  if (!m) return CHARACTER_BIBLES.avatar_c;
  const scene = sp.scenes.find((s) => s.id === beat?.sceneId) ?? sp.scenes[0];
  const lockedIdentity = m.identity?.trim()
    || m.appearance?.trim()
    || CHARACTER_BIBLES[m.character]
    || (/^(af_|bf_)/.test(m.voice) ? CHARACTER_BIBLES.avatar_a : CHARACTER_BIBLES.avatar_c);
  const isAnimal = /\b(panther|wolf|dog|cat|fox|tiger|lion|bear|horse|dragon|hound|feline)\b/i.test(lockedIdentity)
    && !/\b(human|elf|drow|goblin|orc|dwarf)\b/i.test(lockedIdentity);
  const animalGuard = isAnimal ? ', four-legged quadrupedal real animal, NOT humanoid, NOT anthropomorphized' : '';
  const activeOutfit = beat?.outfit?.trim()
    || (m.id ? scene?.outfits?.[m.id]?.trim() : '')
    || m.defaultOutfit?.trim()
    || '';
  const outfitClause = activeOutfit && !/^none\b/i.test(activeOutfit) ? `, wearing ${activeOutfit}` : '';
  const costumeDesc = !activeOutfit && m.costume && m.costume !== 'none'
    ? `, wearing a realistic ${m.costume} uniform`
    : '';
  const staging = scene?.staging?.[m.id];
  const posture = staging?.posture === 'sit'
    ? ', seated casually in a black ergonomic office chair in front of a wooden desk with a glowing computer monitor'
    : '';
  return `${lockedIdentity}${animalGuard}${outfitClause}${costumeDesc}${posture}`;
}

function detectFeaturedMember(sp: ServerScreenplay, beat: ServerTimelineBeat): ServerScreenplayCast | undefined {
  if (beat.featuredWho) {
    const explicit = sp.cast.find((c) => c.id === beat.featuredWho && !c.isNarrator);
    if (explicit) return explicit;
  }
  const vp = (beat.visualPrompt ?? '').toLowerCase();
  if (vp) {
    const byName = sp.cast.find((c) => !c.isNarrator && c.id !== 'narrator' && (
      (c.name && c.name.length >= 3 && vp.includes(c.name.toLowerCase()))
      || (c.id.length >= 3 && vp.includes(c.id.toLowerCase()))
    ));
    if (byName) return byName;
  }
  if (beat.who && beat.who !== 'narrator') {
    const speaker = sp.cast.find((c) => c.id === beat.who && !c.isNarrator);
    if (speaker) return speaker;
  }
  return undefined;
}

function buildBeatPrompt(
  mode: ServerComfyMode,
  sp: ServerScreenplay,
  beat: ServerTimelineBeat,
  inheritedEnv?: string,
  animateDialogue = false
): string {
  const isPhoto = mode === 'comfy_photo' || mode === 'comfy_talk_photo';
  const isTalking = Boolean(animateDialogue || mode === 'comfy_talk_photo' || mode === 'comfy_talk_webtoon');
  const style = isPhoto
    ? 'photorealistic cinematic live-action film still, shot on 35mm lens, natural skin texture, crisp focus, shallow depth of field, movie lighting'
    : 'vibrant Korean WebToon manhwa comic illustration, clean sharp ink lineart, rich cel-shaded colors, expressive cinematic lighting';

  if (beat.visualPrompt && beat.visualPrompt.trim()) {
    const featured = detectFeaturedMember(sp, beat);
    const lockPrefix = featured && (featured.identity || featured.appearance)
      ? `featuring ${featured.name} (${describeCastMember(sp, featured.id, beat)}), `
      : '';
    return `${style}, ${lockPrefix}${beat.visualPrompt.trim()}, dramatic cinematic composition, high detail, no text, no subtitles, no UI`;
  }

  const scene = sp.scenes.find((s) => s.id === beat.sceneId) ?? sp.scenes[0];
  const setDesc = beat.setting?.trim()
    || scene?.setting?.trim()
    || (inheritedEnv ? `the exact same environment: ${inheritedEnv}` : '')
    || (scene?.customSet?.name ? `${scene.customSet.name} interior` : '')
    || (SET_DESCRIPTIONS[beat.set ?? scene?.set ?? 'office_day'] ?? 'modern cinematic interior');

  const emotion = beat.emotion ?? 'neutral';
  const shot = isTalking
    ? 'head-and-shoulders close-up portrait facing forward toward camera, face clearly visible in upper center'
    : (beat.camera === 'two_shot' || beat.camera === 'wide'
      ? 'medium two-shot framing'
      : 'medium close-up cinematic framing with generous headroom above head, full head and shoulders in frame');

  const actor = describeCastMember(sp, beat.who, beat);
  const emotionCue: Record<string, string> = {
    happy: 'smiling warmly, amused confident grin',
    angry: 'frustrated exasperated expression, furrowed brows',
    surprised: 'wide-eyed shocked disbelief expression',
    sad: 'sheepish guilty worried expression',
    relaxed: 'cool laid-back smirk, totally chill',
    neutral: 'natural conversational expression',
  };

  return `${style}, ${shot} of ${actor}, ${emotionCue[emotion] ?? emotionCue.neutral}, background setting is ${setDesc}, high detail, no text, no subtitles`;
}

/** Local HTTP POST with no 5-minute undici headersTimeout (Sonic/I2V can take >5 min on iGPU). */
function postLocalJson<T>(port: number, path: string, payload: unknown): Promise<{ ok: boolean; status: number; data: T }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': body.length },
        timeout: 0,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data: T = {} as T;
          try { data = JSON.parse(text) as T; } catch { /* ignore */ }
          const status = res.statusCode ?? 500;
          resolvePromise({ ok: status >= 200 && status < 300, status, data });
        });
      }
    );
    req.setTimeout(0);
    req.on('error', rejectPromise);
    req.write(body);
    req.end();
  });
}

/** Synthesize (or reuse cached) Kokoro TTS WAV directly in-process. */
async function ensureTtsLine(text: string, voice: string): Promise<{ wavPath: string; wavUrl: string; durationSec: number }> {
  const speed = 1.0;
  const key = ttsCacheKey(voice, speed, text);
  const wavPath = join(TTS_CACHE_DIR, `${key}.wav`);
  let cached = await loadCachedTrack(TTS_CACHE_DIR, key);
  if (!cached || !existsSync(wavPath)) {
    console.log(`[server-render/tts] generating (${voice}): "${text.slice(0, 55)}${text.length > 55 ? '…' : ''}"`);
    const { pcm, sampleRate } = await synthesize(text, voice, speed);
    const track = analyzeLipsync(pcm, sampleRate);
    await mkdir(TTS_CACHE_DIR, { recursive: true });
    await writeFile(wavPath, encodeWav(pcm, sampleRate));
    await saveCachedTrack(TTS_CACHE_DIR, key, track);
    cached = track;
  }
  return {
    wavPath: `cache/tts/${key}.wav`,
    wavUrl: `/cache/tts/${key}.wav`,
    durationSec: cached.durationSec,
  };
}

/** Fetch ComfyUI checkpoints and generate (or reuse cached) Flux/SDXL keyframe directly. */
async function fetchComfyCheckpoints(): Promise<string[]> {
  try {
    const res = await fetch(`${COMFY_URL}/object_info/CheckpointLoaderSimple`, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      CheckpointLoaderSimple?: { input?: { required?: { ckpt_name?: [string[]] } } };
    };
    return data.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0] ?? [];
  } catch {
    return [];
  }
}

/**
 * Fast (~0.8s) local Qwen Vision QC check on a newly generated Flux frame.
 * Catches severe AI anatomy defects (double heads, floating headless clothes,
 * missing/mangled limbs, severely melted faces). Fails open if vision is unavailable.
 */
interface VisionQcContext {
  isSoloDialogue?: boolean;
  charName?: string;
  charIdentity?: string;
  refJpegB64?: string;
}

async function encodeQcJpegB64(imgBuffer: Buffer): Promise<string> {
  const src = await loadImage(imgBuffer);
  const targetW = 512;
  const targetH = Math.max(256, Math.round(targetW * (src.height / Math.max(1, src.width))));
  const cv = createCanvas(targetW, targetH);
  cv.getContext('2d').drawImage(src, 0, 0, targetW, targetH);
  const jpg = await cv.encode('jpeg', 78);
  return jpg.toString('base64');
}

/**
 * Continuity Supervisor Vision QC via local Qwen Vision (qwen4-35b-a3b, ~0.8-1.2s).
 * Checks every new Flux frame for:
 *  1. Severe AI anatomy defects (double heads, floating torsos, mangled limbs/hands, melted faces)
 *  2. Duplicated characters / identical clones in the same frame
 *  3. Jarring character divergence vs. locked Cast Bible + side-by-side reference portrait!
 * Fails open if vision is unavailable.
 */
async function inspectFrameVisionQc(
  pngBuffer: Buffer,
  ctx?: VisionQcContext
): Promise<{ ok: boolean; reason?: string; jpegB64?: string }> {
  if (!VISION_QC_ENABLED) return { ok: true };
  try {
    const candB64 = await encodeQcJpegB64(pngBuffer);

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (LLM_API_KEY) headers.Authorization = `Bearer ${LLM_API_KEY}`;

    const content: Array<Record<string, unknown>> = [];
    if (ctx?.refJpegB64) {
      const charNote = ctx.charName
        ? `Expected character: ${ctx.charName}${ctx.charIdentity ? ` (${ctx.charIdentity.slice(0, 140)})` : ''}. `
        : '';
      const soloNote = ctx.isSoloDialogue
        ? 'This is a solo dialogue shot: reject if there is an accidental duplicate clone of the same character. '
        : '';
      content.push({
        type: 'text',
        text:
          `Image 1 is the locked reference look for a character. Image 2 is a new candidate shot. ${charNote}${soloNote}` +
          'Reject Image 2 ONLY if it has: (a) severe AI anatomy defects (double/extra heads, floating headless torso, mangled limbs/fused fingers, severely melted face), (b) an accidental duplicated clone of the same character in the same frame, or (c) a jarring identity mismatch with Image 1 (wrong species, wrong gender, completely different hair color/age, or totally different person). Ignore normal pose, expression, camera angle, or lighting changes. ' +
          'Reply ONLY JSON: {"ok":true} or {"ok":false,"reason":"short reason"}.',
      });
      content.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${ctx.refJpegB64}` } });
      content.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${candB64}` } });
    } else {
      const charNote = ctx?.charName
        ? `Expected character: ${ctx.charName}${ctx.charIdentity ? ` (${ctx.charIdentity.slice(0, 140)})` : ''}. `
        : '';
      const soloNote = ctx?.isSoloDialogue
        ? 'This should show ONE single main character (reject duplicated clones of the same person). '
        : '';
      content.push({
        type: 'text',
        text:
          `${charNote}${soloNote}` +
          'Inspect this illustration ONLY for severe AI defects: double/extra heads, duplicated twin clone of the same character in one frame, floating headless torso/clothes, missing/mangled limbs/fused fingers, severely melted face, or glaring wrong species/gender vs the expected character. Ignore artistic style. ' +
          'Reply ONLY JSON: {"ok":true} or {"ok":false,"reason":"short reason"}.',
      });
      content.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${candB64}` } });
    }

    const res = await fetch(`${LLM_URL}/v1/chat/completions`, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({
        model: LLM_MODEL,
        temperature: 0.0,
        max_tokens: 90,
        chat_template_kwargs: { enable_thinking: false },
        response_format: { type: 'json_object' },
        messages: [{ role: 'user', content }],
      }),
    });
    if (!res.ok) return { ok: true, jpegB64: candB64 };
    const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const raw = data.choices?.[0]?.message?.content?.trim() ?? '';
    const parsed = JSON.parse(raw) as { ok?: boolean; reason?: string };
    if (parsed.ok === false) {
      return { ok: false, reason: parsed.reason || 'continuity/anatomy defect', jpegB64: candB64 };
    }
    return { ok: true, jpegB64: candB64 };
  } catch {
    return { ok: true };
  }
}

async function generateComfyFrameLocal(opts: {
  ckpt: string;
  prompt: string;
  width: number;
  height: number;
  seed: number;
  qcContext?: VisionQcContext;
  shouldCancel?: () => boolean;
}): Promise<{ filePath: string; imageUrl: string; approvedJpegB64?: string }> {
  const isFlux = /flux/i.test(opts.ckpt);
  const steps = isFlux ? 4 : 20;
  const cfg = isFlux ? 1.0 : 7.0;
  const w = Math.max(512, Math.round(opts.width / 64) * 64);
  const h = Math.max(512, Math.round(opts.height / 64) * 64);

  const key = createHash('sha1')
    .update(`${opts.ckpt}|${opts.width}x${opts.height}|${opts.seed}|${steps}||${opts.prompt}`)
    .digest('hex')
    .slice(0, 20);
  await mkdir(COMFY_CACHE_DIR, { recursive: true });
  const outPath = join(COMFY_CACHE_DIR, `${key}.png`);
  const imageUrl = `/cache/comfy/${key}.png`;

  if (existsSync(outPath)) {
    return { filePath: outPath, imageUrl };
  }

  const maxAttempts = 3; // 1 initial + up to 2 automatic Vision QC rerolls
  let finalBuf: Buffer | null = null;
  let approvedJpegB64: string | undefined;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const attemptSeed = opts.seed + attempt * 7919;
    const workflow = {
      '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: opts.ckpt } },
      '2': { class_type: 'CLIPTextEncode', inputs: { text: opts.prompt, clip: ['1', 1] } },
      '3': {
        class_type: 'CLIPTextEncode',
        inputs: {
          text: isFlux ? '' : 'blurry, distorted face, extra fingers, watermark, text, low quality',
          clip: ['1', 1],
        },
      },
      '4': { class_type: 'EmptyLatentImage', inputs: { width: w, height: h, batch_size: 1 } },
      '5': {
        class_type: 'KSampler',
        inputs: {
          seed: attemptSeed,
          steps,
          cfg,
          sampler_name: 'euler',
          scheduler: isFlux ? 'simple' : 'normal',
          denoise: 1.0,
          model: ['1', 0],
          positive: ['2', 0],
          negative: ['3', 0],
          latent_image: ['4', 0],
        },
      },
      '6': { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['1', 2] } },
      '7': { class_type: 'SaveImage', inputs: { filename_prefix: 'qwen_movie_studio', images: ['6', 0] } },
    };

    const qRes = await fetch(`${COMFY_URL}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: workflow }),
    });
    if (!qRes.ok) {
      throw new Error(`ComfyUI rejected prompt: ${(await qRes.text()).slice(0, 240)}`);
    }
    const { prompt_id: promptId } = (await qRes.json()) as { prompt_id: string };

    let imgMeta: { filename: string; subfolder: string; type: string } | null = null;
    const deadline = Date.now() + 240_000;
    while (Date.now() < deadline) {
      if (opts.shouldCancel?.()) {
        void fetch(`${COMFY_URL}/interrupt`, { method: 'POST', signal: AbortSignal.timeout(2000) }).catch(() => undefined);
        throw new Error('Cancelled');
      }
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

    if (!imgMeta) throw new Error('Timed out waiting for ComfyUI frame generation.');
    const viewUrl = `${COMFY_URL}/view?filename=${encodeURIComponent(imgMeta.filename)}&subfolder=${encodeURIComponent(imgMeta.subfolder)}&type=${encodeURIComponent(imgMeta.type)}`;
    const imgRes = await fetch(viewUrl);
    if (!imgRes.ok) throw new Error(`Failed to fetch image from ComfyUI: HTTP ${imgRes.status}`);
    const buf = Buffer.from(await imgRes.arrayBuffer());
    finalBuf = buf;

    if (attempt < maxAttempts - 1) {
      const qc = await inspectFrameVisionQc(buf, opts.qcContext);
      approvedJpegB64 = qc.jpegB64;
      if (!qc.ok) {
        console.log(`[vision-qc] rejected frame (attempt ${attempt + 1}/${maxAttempts}, seed=${attemptSeed}): ${qc.reason} — rerolling!`);
        continue;
      }
    }
    break;
  }

  await writeFile(outPath, finalBuf!);
  return { filePath: outPath, imageUrl, approvedJpegB64 };
}

function runFfmpeg(args: string[]): Promise<{ code: number; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (!FFMPEG_BIN) {
      rejectPromise(new Error('ffmpeg-static binary not found'));
      return;
    }
    const proc = spawn(FFMPEG_BIN, args, { windowsHide: true });
    let stderr = '';
    proc.stderr.on('data', (d: Buffer) => {
      stderr += d.toString();
      if (stderr.length > 20000) stderr = stderr.slice(-20000);
    });
    proc.on('error', rejectPromise);
    proc.on('close', (code) => resolvePromise({ code: code ?? -1, stderr }));
  });
}

const FFMPEG_BIN = ffmpegPath;

/** Write one buffer to ffmpeg stdin with clean drain backpressure (zero listener leaks). */
function writeStreamChunk(proc: ChildProcessWithoutNullStreams, buf: Buffer): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (proc.stdin.destroyed || !proc.stdin.writable) {
      rejectPromise(new Error('ffmpeg stdin closed unexpectedly'));
      return;
    }
    if (proc.stdin.write(buf)) {
      resolvePromise();
      return;
    }
    const onDrain = () => {
      proc.stdin.off('close', onClose);
      resolvePromise();
    };
    const onClose = () => {
      proc.stdin.off('drain', onDrain);
      rejectPromise(new Error('ffmpeg stdin closed during drain'));
    };
    proc.stdin.once('drain', onDrain);
    proc.stdin.once('close', onClose);
  });
}

/**
 * Full server-side episode render:
 *   Kokoro TTS -> Timeline -> ComfyUI Flux Frames -> @napi-rs/canvas Raw RGBA -> FFmpeg + Audio Mux!
 */
export async function renderComfyEpisodeServer(opts: ServerRenderOptions): Promise<ServerRenderResult> {
  const { mode, screenplay, projectName, format, captionsEnabled, onProgress, shouldCancel } = opts;
  if (!FFMPEG_BIN) throw new Error('ffmpeg-static binary not found');
  ensureOverlayFonts();

  const checkCancel = () => {
    if (shouldCancel?.()) throw new Error('Cancelled');
  };

  // 1. Check ComfyUI availability upfront
  const checkpoints = await fetchComfyCheckpoints();
  if (checkpoints.length === 0) {
    throw new Error(`ComfyUI at ${COMFY_URL} is offline or has no checkpoints.`);
  }
  const ckpt = checkpoints.find((c) => /flux.*schnell/i.test(c)) ?? checkpoints[0];

  // 2. Synthesize / load cached Kokoro TTS for all dialogue & narrator lines
  const castById = new Map(screenplay.cast.map((c) => [c.id, c]));
  const rawLines: Array<{ text: string; voice: string }> = [];
  for (const scene of screenplay.scenes) {
    for (const beat of scene.beats) {
      if (beat.type === 'line' && beat.text && beat.who) {
        const member = castById.get(beat.who);
        rawLines.push({ text: beat.text, voice: member?.voice ?? 'af_heart' });
      }
    }
  }

  const ttsAssets = new Map<string, { wavPath: string; wavUrl: string; durationSec: number }>();
  for (let i = 0; i < rawLines.length; i++) {
    checkCancel();
    const ln = rawLines[i];
    const key = `${ln.voice}|${ln.text}`;
    if (!ttsAssets.has(key)) {
      onProgress?.(`Synthesizing voice ${i + 1} / ${rawLines.length}…`, Math.round(((i + 1) / Math.max(1, rawLines.length)) * 12));
      const asset = await ensureTtsLine(ln.text, ln.voice);
      ttsAssets.set(key, asset);
    }
  }

  // 3. Build deterministic timeline (identical timing constants to src/studio/timeline.ts)
  const LINE_TAIL = 0.25;
  const beats: ServerTimelineBeat[] = [];
  const audioClips: Array<{ wavPath: string; startSec: number }> = [];
  let tCursor = 0;
  let bIdx = 0;

  for (const scene of screenplay.scenes) {
    for (const beat of scene.beats) {
      const tb: ServerTimelineBeat = {
        ...beat,
        index: bIdx++,
        start: tCursor,
        duration: 0,
        end: tCursor,
        set: beat.set ?? scene.set,
        lighting: beat.lighting ?? scene.lighting,
        outfit: beat.outfit ?? (beat.who ? scene.outfits?.[beat.who] : undefined),
        setting: scene.setting,
        sceneId: scene.id,
      };
      switch (beat.type) {
        case 'line': {
          const member = beat.who ? castById.get(beat.who) : undefined;
          const tts = member ? ttsAssets.get(`${member.voice}|${beat.text ?? ''}`) : undefined;
          tb.wavPath = tts?.wavPath;
          tb.wavUrl = tts?.wavUrl;
          tb.durationSec = tts?.durationSec;
          tb.duration = (tts?.durationSec ?? 1.5) + LINE_TAIL;
          if (tts?.wavPath) audioClips.push({ wavPath: tts.wavPath, startSec: tb.start });
          break;
        }
        case 'pause':
          tb.duration = beat.seconds ?? 0.5;
          break;
        case 'action':
          tb.duration = 0.7;
          break;
        case 'move':
          tb.duration = Math.max(0.6, beat.seconds ?? 1.4);
          break;
        case 'cta':
          tb.duration = Math.max(1.5, beat.seconds ?? 3.5);
          break;
        case 'sfx':
          tb.duration = beat.seconds ?? 0.35;
          if (beat.name) audioClips.push({ wavPath: `cache/sfx/${beat.name}.wav`, startSec: tb.start });
          break;
        default:
          tb.duration = 0.4;
      }
      tb.end = tCursor + tb.duration;
      tCursor = tb.end;
      beats.push(tb);
    }
  }

  const totalDuration = tCursor;
  const lineBeats = beats.filter((b) => b.type === 'line');
  if (lineBeats.length === 0) throw new Error('No dialogue shots found to render.');

  // Preload any media overlay images (e.g. book covers)
  for (const b of beats) {
    if (b.media) await preloadOverlayMedia(b.media, ROOT);
  }

  // 4. Generate / load cached ComfyUI keyframes for every line beat
  const genW = format.height > format.width ? 576 : 960;
  const genH = format.height > format.width ? 1024 : 544;
  const beatImages = new Map<number, Image>();
  const beatImageUrls = new Map<number, string>();
  const beatSeeds = new Map<number, number>();
  const charRefJpegs = new Map<string, string>(); // Locked reference 512px JPEG per character for side-by-side Vision QC!
  let firstImage: Image | null = null;
  let lastVisualEnv = '';

  // Pre-seed Continuity Supervisor with any saved Series Reference Portraits on disk
  if (screenplay.seriesSlug) {
    const refsDir = join(ROOT, 'series', screenplay.seriesSlug, 'refs');
    for (const c of screenplay.cast) {
      if (c.isNarrator || c.id === 'narrator') continue;
      const refPng = join(refsDir, `${c.id}.png`);
      if (existsSync(refPng)) {
        try {
          charRefJpegs.set(c.id, await encodeQcJpegB64(await readFile(refPng)));
        } catch {
          // ignore unreadable ref
        }
      }
    }
  }

  const doDialogueAnim = Boolean(opts.animateDialogue || mode === 'comfy_talk_photo' || mode === 'comfy_talk_webtoon');
  const doActionAnim = Boolean(opts.animateActions);
  const isPhotoStyle = mode === 'comfy_photo' || mode === 'comfy_talk_photo';

  for (let i = 0; i < lineBeats.length; i++) {
    checkCancel();
    const b = lineBeats[i];
    if (b.visualPrompt && b.visualPrompt.trim()) {
      lastVisualEnv = b.visualPrompt.trim().slice(0, 220);
    }
    onProgress?.(
      `Generating AI shot ${i + 1} / ${lineBeats.length} via Flux…`,
      12 + Math.round(((i + 1) / Math.max(1, lineBeats.length)) * 52)
    );
    const prompt = buildBeatPrompt(mode, screenplay, b, lastVisualEnv, doDialogueAnim);
    const targetMember = b.visualPrompt
      ? detectFeaturedMember(screenplay, b)
      : screenplay.cast.find((c) => c.id === b.who);
    const seriesKey = screenplay.seriesSlug || projectName;
    const baseSeed = typeof targetMember?.seed === 'number'
      ? targetMember.seed
      : stableCharacterSeed(
          b.visualPrompt && !targetMember
            ? `${projectName}:scene:${b.index}`
            : `${seriesKey}:${targetMember?.id ?? b.who ?? 'scene'}`
        );
    // Lock character seed constant on dialogue shots (Kennel Ad consistency!), vary seed on wide visualPrompt action shots
    const actorSeed = b.visualPrompt?.trim() ? baseSeed + b.index * 97 : baseSeed;
    beatSeeds.set(b.index, actorSeed);

    const isSoloDialogue = !b.visualPrompt?.trim() && Boolean(targetMember && !targetMember.isNarrator && targetMember.id !== 'narrator');
    const qcContext: VisionQcContext | undefined = targetMember && !targetMember.isNarrator && targetMember.id !== 'narrator'
      ? {
          isSoloDialogue,
          charName: targetMember.name || targetMember.id,
          charIdentity: targetMember.identity || targetMember.appearance || '',
          refJpegB64: charRefJpegs.get(targetMember.id),
        }
      : undefined;

    const { filePath, imageUrl, approvedJpegB64 } = await generateComfyFrameLocal({
      ckpt,
      prompt,
      width: genW,
      height: genH,
      seed: actorSeed,
      qcContext,
      shouldCancel,
    });
    // Lock the first approved solo portrait of each character as their episode continuity reference!
    if (isSoloDialogue && targetMember && !charRefJpegs.has(targetMember.id)) {
      try {
        const refB64 = approvedJpegB64 ?? await encodeQcJpegB64(await readFile(filePath));
        charRefJpegs.set(targetMember.id, refB64);
      } catch {
        // ok
      }
    }
    const img = await loadImage(filePath);
    beatImages.set(b.index, img);
    beatImageUrls.set(b.index, imageUrl);
    if (!firstImage) firstImage = img;
  }

  // Optional Pass 2: Hybrid Animation (3D Cel-Shaded Action + Lip-Synced Dialogue + I2V Action Scenes!)
  const beatVideoClips = new Map<number, { frames: Image[]; fps: number; loop?: boolean }>();

  // Pass 2a: Render any 3D Cel-Shaded Action beats (instant ~5s 24fps Three.js WebGL choreography!)
  if (opts.serverPort) {
    for (let i = 0; i < lineBeats.length; i++) {
      checkCancel();
      const b = lineBeats[i];
      if (!b.scene3d?.preset) continue;
      onProgress?.(`Rendering 3D cel-shaded action ${i + 1} / ${lineBeats.length} (${b.scene3d.preset})…`, 62 + Math.round(((i + 1) / Math.max(1, lineBeats.length)) * 4));
      try {
        const durSec = Math.max(1.5, b.end - b.start);
        const clip3d = await renderScene3DClip({
          preset: b.scene3d.preset,
          durationSec: durSec,
          width: Math.min(960, format.width),
          height: Math.min(544, format.height),
          fps: 24,
          seed: beatSeeds.get(b.index) ?? 42,
          serverPort: opts.serverPort,
        });
        const loaded = await Promise.all(clip3d.framePaths.map((p) => loadImage(p)));
        beatVideoClips.set(b.index, { frames: loaded, fps: clip3d.fps });
      } catch (err) {
        console.warn(`[server-render/3d] beat ${b.index} (${b.scene3d.preset}) fell back to still:`, err);
      }
    }
  }

  if (doDialogueAnim && opts.serverPort) {
    for (let i = 0; i < lineBeats.length; i++) {
      checkCancel();
      const b = lineBeats[i];
      if (beatVideoClips.has(b.index)) continue;
      const imgUrl = beatImageUrls.get(b.index);
      const speakerMember = screenplay.cast.find((c) => c.id === b.who);
      if (!imgUrl || !b.wavUrl || b.visualPrompt || speakerMember?.isNarrator || b.who === 'narrator') continue;
      onProgress?.(`Animating dialogue ${i + 1} / ${lineBeats.length} (Lip-Sync)…`, 64 + Math.round(((i + 1) / Math.max(1, lineBeats.length)) * 5));
      try {
        const tRes = await postLocalJson<{ frameUrls?: string[]; fps?: number; error?: string }>(
          opts.serverPort,
          '/api/comfy/talk',
          {
            imageUrl: imgUrl,
            wavUrl: b.wavUrl,
            durationSec: b.durationSec ?? Math.max(1, b.end - b.start),
            seed: beatSeeds.get(b.index) ?? 42,
            steps: opts.fastSonic ? 6 : 12,
            minResolution: opts.fastSonic ? 320 : 384,
          }
        );
        const tData = tRes.data;
        if (tRes.ok && Array.isArray(tData.frameUrls) && tData.frameUrls.length > 0) {
          const loaded = await Promise.all(
            tData.frameUrls.map((u) => loadImage(join(ROOT, u.replace(/^\//, ''))))
          );
          beatVideoClips.set(b.index, { frames: loaded, fps: tData.fps ?? 25 });
        } else {
          console.warn(`[server-render/talk] beat ${b.index} fell back to still:`, tData.error ?? `HTTP ${tRes.status}`);
        }
      } catch (err) {
        console.warn(`[server-render/talk] beat ${b.index} failed:`, err);
      }
    }
  }

  if (doActionAnim && opts.serverPort) {
    const animW = format.height > format.width ? 448 : 768;
    const animH = format.height > format.width ? 768 : 448;
    const styleMotionSuffix = isPhotoStyle
      ? 'subtle smooth live-action film motion, gentle camera movement, natural atmospheric motion'
      : '2D anime cel-shaded animation, smooth character motion, steady camera, crisp shapes';
    for (let i = 0; i < lineBeats.length; i++) {
      checkCancel();
      const b = lineBeats[i];
      if (beatVideoClips.has(b.index)) continue;
      const imgUrl = beatImageUrls.get(b.index);
      const durSec = Math.max(0.5, b.end - b.start);
      // Animate ONLY wide establishing / scenery / vehicle / action hero shots (skip close-up faces/hands so LTX-2B never smears faces!)
      const vp = (b.visualPrompt ?? '').trim();
      const isCloseUp = b.camera === 'close_up' || /\b(close[- ]?up|extreme close|portrait|fingers|hands holding|looking up at|facial)\b/i.test(vp);
      const isWideScenery = b.camera === 'wide' || /\b(train|locomotive|tracks|railroad|ship|fighter|starfighter|dreadnought|canyon|bridge|trestle|sky|orbit|earth|planet|stadium|field|explosion|fireball|smoke|steam|embers|mist|storm|depot|platform|horizon|roof|rooftop)\b/i.test(vp);
      const isActionShot = Boolean(vp) && !isCloseUp && isWideScenery;
      if (!imgUrl || !isActionShot || durSec < 1.5) continue;
      onProgress?.(`Animating action scene ${i + 1} / ${lineBeats.length} (I2V)…`, 69 + Math.round(((i + 1) / Math.max(1, lineBeats.length)) * 5));
      try {
        const baseActionPrompt = b.visualPrompt?.trim() || b.text?.trim() || 'dynamic character motion';
        const aRes = await postLocalJson<{ frameUrls?: string[]; fps?: number; error?: string }>(
          opts.serverPort,
          '/api/comfy/animate',
          {
            imageUrl: imgUrl,
            prompt: `${baseActionPrompt}, ${styleMotionSuffix}`,
            durationSec: Math.min(4.5, durSec),
            width: animW,
            height: animH,
            seed: beatSeeds.get(b.index) ?? 42,
          }
        );
        const aData = aRes.data;
        if (aRes.ok && Array.isArray(aData.frameUrls) && aData.frameUrls.length > 0) {
          const loaded = await Promise.all(
            aData.frameUrls.map((u) => loadImage(join(ROOT, u.replace(/^\//, ''))))
          );
          // Stretch / ping-pong short I2V clips smoothly across the full beat so action shots never freeze early!
          beatVideoClips.set(b.index, { frames: loaded, fps: aData.fps ?? 8, loop: true });
        } else {
          console.warn(`[server-render/anim] beat ${b.index} fell back to still:`, aData.error ?? `HTTP ${aRes.status}`);
        }
      } catch (err) {
        console.warn(`[server-render/anim] beat ${b.index} failed:`, err);
      }
    }
  }

  if (!firstImage) throw new Error('No keyframes were generated.');

  // 5. Stream raw RGBA frames directly from @napi-rs/canvas into ffmpeg-static!
  const tEncodeStart = Date.now();
  const fps = format.fps;
  const totalFrames = Math.max(1, Math.ceil(totalDuration * fps));
  const jobTag = `srv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const tmpDir = join(RENDER_TMP, jobTag);
  await mkdir(tmpDir, { recursive: true });
  const videoPath = join(tmpDir, 'video.mp4');

  const ffmpegProc = spawn(
    FFMPEG_BIN,
    [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'rawvideo',
      '-pix_fmt', 'rgba',
      '-s', `${format.width}x${format.height}`,
      '-r', String(fps),
      '-i', 'pipe:0',
      '-c:v', 'libx264', '-preset', 'fast', '-crf', '18',
      '-pix_fmt', 'yuv420p',
      '-g', String(Math.max(1, Math.round(fps * 2))),
      videoPath,
    ],
    { windowsHide: true }
  );

  let ffmpegStderr = '';
  ffmpegProc.stderr.on('data', (d: Buffer) => {
    ffmpegStderr += d.toString();
    if (ffmpegStderr.length > 10000) ffmpegStderr = ffmpegStderr.slice(-10000);
  });
  let stdinErr: Error | null = null;
  ffmpegProc.stdin.on('error', (err) => {
    stdinErr = err;
  });
  const exitPromise = new Promise<number>((resolvePromise) => {
    ffmpegProc.on('error', () => resolvePromise(-1));
    ffmpegProc.on('close', (code) => resolvePromise(code ?? -1));
  });

  const canvas = createCanvas(format.width, format.height);
  const ctx = canvas.getContext('2d');

  let currentImg = firstImage;
  let currentBeatStart = 0;
  let currentBeatDur = 2;
  let beatScanIdx = 0;

  try {
    for (let frame = 0; frame < totalFrames; frame++) {
      if (shouldCancel?.()) {
        try { ffmpegProc.kill('SIGKILL'); } catch { /* ignore */ }
        throw new Error('Cancelled');
      }
      if (stdinErr) throw stdinErr;

      const t = frame / fps;
      // Fast O(1) advancing beat lookup
      while (beatScanIdx < beats.length - 1 && t >= beats[beatScanIdx].end) {
        beatScanIdx++;
      }
      const beat = (t >= beats[beatScanIdx].start && t < beats[beatScanIdx].end) ? beats[beatScanIdx] : null;
      if (beat && beatImages.has(beat.index)) {
        currentImg = beatImages.get(beat.index)!;
        currentBeatStart = beat.start;
        currentBeatDur = Math.max(0.5, beat.end - beat.start);
      }

      let drawImg = currentImg;
      let zoom = 1.0 + Math.max(0, Math.min(1, (t - currentBeatStart) / currentBeatDur)) * 0.06;
      if (beat && beatVideoClips.has(beat.index)) {
        const clip = beatVideoClips.get(beat.index)!;
        const rawIdx = Math.max(0, Math.floor((t - beat.start) * clip.fps));
        let idx: number;
        if (clip.loop && clip.frames.length > 1) {
          // Ping-pong loop so short 3s action I2V clips stay smoothly animated for the entire 7-9s line!
          const period = (clip.frames.length - 1) * 2;
          const phase = rawIdx % period;
          idx = phase < clip.frames.length ? phase : period - phase;
        } else {
          idx = Math.min(clip.frames.length - 1, rawIdx);
        }
        drawImg = clip.frames[idx];
        zoom = 1.02;
      }

      ctx.fillStyle = '#090d16';
      ctx.fillRect(0, 0, format.width, format.height);

      // Cover-fit with top-safe anchor (0.15) so Ken Burns zoom never clips the top of heads
      const scale = Math.max(format.width / drawImg.width, format.height / drawImg.height) * zoom;
      const dw = drawImg.width * scale;
      const dh = drawImg.height * scale;
      ctx.drawImage(drawImg, (format.width - dw) / 2, (format.height - dh) * 0.15, dw, dh);

      let caption: CaptionState | null = null;
      let cta: CtaState | null = null;
      let media: MediaOverlayState | null = null;
      let systemBox: SystemBoxState | null = null;
      if (beat) {
        const dur = Math.max(0.05, beat.end - beat.start);
        const progress = Math.max(0, Math.min(1, (t - beat.start) / dur));
        if (beat.media) media = { imageUrl: beat.media, label: beat.mediaLabel, progress };
        if (beat.systemBox?.body) systemBox = { title: beat.systemBox.title, body: beat.systemBox.body, progress };
        if (beat.type === 'cta' && beat.title) {
          cta = { title: beat.title, subtitle: beat.subtitle, url: beat.url, badge: beat.badge, progress };
          media = null;
          systemBox = null;
        } else if (beat.type === 'line' && beat.text) {
          const member = screenplay.cast.find((c) => c.id === beat.who);
          caption = { text: beat.text, speaker: member?.name ?? beat.who, progress };
        }
      }
      const isBnn = screenplay.seriesSlug === 'bart-news-network' || projectName.toLowerCase().startsWith('bnn-');
      const newsBanner: NewsBannerState | null = isBnn
        ? {
            station: 'BNN · CH 8',
            anchor: 'Martin Reyes',
            headline: screenplay.title || 'BNN Special Report',
          }
        : null;
      drawStudioOverlayServer(ctx, format.width, format.height, caption, cta, captionsEnabled, media, systemBox, newsBanner);

      const imgData = ctx.getImageData(0, 0, format.width, format.height);
      const rawBuf = Buffer.from(imgData.data.buffer, imgData.data.byteOffset, imgData.data.byteLength);
      await writeStreamChunk(ffmpegProc, rawBuf);

      if (frame % 30 === 0 || frame === totalFrames - 1) {
        onProgress?.(
          `Encoding MP4 frame ${frame + 1} / ${totalFrames}…`,
          74 + Math.round(((frame + 1) / totalFrames) * 20)
        );
        // Yield briefly to the Node event loop so HTTP status polls stay instant
        await new Promise<void>((r) => setImmediate(r));
      }
    }

    ffmpegProc.stdin.end();
    const code = await exitPromise;
    if (code !== 0) {
      throw new Error(`ffmpeg rawvideo encode failed (exit ${code}): ${ffmpegStderr.slice(-400)}`);
    }
  } catch (err) {
    try { ffmpegProc.kill('SIGKILL'); } catch { /* ignore */ }
    void unlink(videoPath).catch(() => undefined);
    throw err;
  }

  // 6. Mux Kokoro voices + SFX + Auto-Ducked Background Soundtrack Bed into final MP4
  onProgress?.('Muxing voices + SFX + soundtrack…', 96);
  const outDir = join(PROJECTS_DIR, projectName, 'out');
  await mkdir(outDir, { recursive: true });
  const isPhotoOut = mode === 'comfy_photo' || mode === 'comfy_talk_photo';
  const isAnimOut = doDialogueAnim || doActionAnim;
  const suffix = isPhotoOut
    ? (isAnimOut ? 'live-action' : 'photo')
    : (isAnimOut ? 'webtoon-animated' : 'webtoon');
  const outPath = join(outDir, `${safeTitle(`${screenplay.title}-${suffix}`)}.mp4`);

  const settingText = screenplay.scenes.map((s) => s.setting || '').join(' ');
  const mood = pickMusicMood({
    projectName,
    seriesSlug: screenplay.seriesSlug,
    title: screenplay.title,
    settingText,
  });
  let musicPath: string | null = null;
  try {
    musicPath = await ensureMusicBed(ROOT, mood, totalDuration);
  } catch (err) {
    console.warn('[server-render/music] skipped soundtrack bed:', err);
  }

  const muxArgs: string[] = ['-hide_banner', '-loglevel', 'error', '-y', '-i', videoPath];
  const filterParts: string[] = [];
  const mixLabels: string[] = [];

  if (audioClips.length === 0) {
    muxArgs.push('-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', totalDuration.toFixed(3));
    filterParts.push('[1:a]anull[aout]');
  } else {
    audioClips.forEach((clip, i) => {
      muxArgs.push('-i', resolve(ROOT, clip.wavPath));
      const ms = Math.max(0, Math.round(clip.startSec * 1000));
      filterParts.push(`[${i + 1}:a]aformat=sample_rates=44100:channel_layouts=stereo,adelay=${ms}|${ms}[a${i}]`);
      mixLabels.push(`[a${i}]`);
    });
    if (musicPath) {
      const mIdx = audioClips.length + 1;
      muxArgs.push('-stream_loop', '-1', '-i', musicPath);
      const baseVol = mood === 'bnn_news' ? 0.24 : 0.20;
      filterParts.push(
        `${mixLabels.join('')}amix=inputs=${audioClips.length}:duration=longest:normalize=0:dropout_transition=0,asplit=2[vox][voxsc]`
      );
      filterParts.push(
        `[${mIdx}:a]aformat=sample_rates=44100:channel_layouts=stereo,atrim=0:${totalDuration.toFixed(3)},volume=${baseVol}[musraw]`
      );
      filterParts.push(
        `[musraw][voxsc]sidechaincompress=threshold=0.03:ratio=5:attack=40:release=450[musduck]`
      );
      filterParts.push(
        `[vox][musduck]amix=inputs=2:duration=first:normalize=0:dropout_transition=0[aout]`
      );
    } else {
      filterParts.push(
        `${mixLabels.join('')}amix=inputs=${audioClips.length}:duration=longest:normalize=0:dropout_transition=0[aout]`
      );
    }
  }
  muxArgs.push(
    '-filter_complex', filterParts.join(';'),
    '-map', '0:v', '-map', '[aout]',
    '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k',
    '-shortest', '-movflags', '+faststart',
    outPath
  );

  const mux = await runFfmpeg(muxArgs);
  void unlink(videoPath).catch(() => undefined);
  if (mux.code !== 0) {
    throw new Error(`Audio mux failed (exit ${mux.code}): ${mux.stderr.trim().slice(-400)}`);
  }

  const info = await stat(outPath);
  const encodeSec = Number(((Date.now() - tEncodeStart) / 1000).toFixed(1));
  const mp4Url = `/projects/${encodeURIComponent(projectName)}/out/${encodeURIComponent(basename(outPath))}`;
  console.log(`[server-render] finished ${outPath} (${(info.size / 1024 / 1024).toFixed(2)} MB, encode+mux ${encodeSec}s)`);
  onProgress?.('Done!', 100);

  return {
    mp4Url,
    filePath: outPath,
    sizeBytes: info.size,
    durationSec: totalDuration,
    encodeSec,
  };
}
