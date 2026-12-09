/**
 * Deterministic lip-sync analysis.
 *
 * Input: mono PCM (from Kokoro) + sample rate.
 * Output: 60 fps viseme track [{ t, aa, ih, ou, ee, oh }] with values 0..1,
 * produced from an RMS envelope + FFT formant estimate (F1/F2), smoothed with
 * attack/release so the mouth never flaps robotically.
 *
 * Results are cached under cache/tts/<hash>.json (hash = voice+speed+text),
 * so preview playback and final render read the exact same track.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const VISEMES = ['aa', 'ih', 'ou', 'ee', 'oh'] as const;
export type Viseme = (typeof VISEMES)[number];
export type VisemeFrame = { t: number } & Record<Viseme, number>;
export interface VisemeTrack {
  fps: number;
  durationSec: number;
  frames: VisemeFrame[];
}

export function ttsCacheKey(voice: string, speed: number, text: string): string {
  return createHash('sha1').update(`${voice}|${speed}|${text}`).digest('hex').slice(0, 24);
}

// ---------------------------------------------------------------------------
// Minimal iterative radix-2 FFT (in-place, real input padded to power of 2).
// ---------------------------------------------------------------------------
class Fft {
  private n: number;
  private cosTable: Float64Array;
  private sinTable: Float64Array;
  private rev: Uint32Array;

  constructor(n: number) {
    this.n = n;
    this.cosTable = new Float64Array(n / 2);
    this.sinTable = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
      this.cosTable[i] = Math.cos((-2 * Math.PI * i) / n);
      this.sinTable[i] = Math.sin((-2 * Math.PI * i) / n);
    }
    this.rev = new Uint32Array(n);
    const bits = Math.log2(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r = (r << 1) | ((i >> b) & 1);
      this.rev[i] = r;
    }
  }

  /** Magnitude spectrum of a real signal of length n (power of two). */
  magnitude(input: Float64Array): Float64Array {
    const n = this.n;
    const re = new Float64Array(n);
    const im = new Float64Array(n);
    re.set(input);
    // bit-reversal permutation
    for (let i = 0; i < n; i++) {
      const r = this.rev[i];
      if (r > i) {
        const tr = re[i]; re[i] = re[r]; re[r] = tr;
        const ti = im[i]; im[i] = im[r]; im[r] = ti;
      }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size / 2;
      const step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = 0; j < half; j++) {
          const k = j * step;
          const c = this.cosTable[k];
          const s = this.sinTable[k];
          const a = i + j;
          const b = a + half;
          const tre = re[b] * c - im[b] * s;
          const tim = re[b] * s + im[b] * c;
          re[b] = re[a] - tre;
          im[b] = im[a] - tim;
          re[a] += tre;
          im[a] += tim;
        }
      }
    }
    const mag = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
      mag[i] = Math.hypot(re[i], im[i]);
    }
    return mag;
  }
}

// ---------------------------------------------------------------------------
// Formant estimation + viseme classification
// ---------------------------------------------------------------------------
const FFT_SIZE = 1024;
const HOP_DIVISOR = 60; // frames per second of the viseme track

/** Gaussian membership: 1 at mu, falling off with sigma. */
function gauss(x: number, mu: number, sigma: number): number {
  const d = (x - mu) / sigma;
  return Math.exp(-0.5 * d * d);
}

/** Find the strongest spectral peak within [loHz, hiHz]; returns 0 if none. */
function peakFreq(mag: Float64Array, binHz: number, loHz: number, hiHz: number): number {
  const lo = Math.max(1, Math.floor(loHz / binHz));
  const hi = Math.min(mag.length - 1, Math.ceil(hiHz / binHz));
  let best = 0;
  let bestVal = 0;
  for (let i = lo; i <= hi; i++) {
    // require a local max to avoid plateau edges
    if (mag[i] >= mag[i - 1] && mag[i] >= mag[i + 1] && mag[i] > bestVal) {
      bestVal = mag[i];
      best = i * binHz;
    }
  }
  return best;
}

/**
 * Classify (F1, F2) into soft viseme scores. Formant targets are rough
 * adult-vowel regions; scores are Gaussian memberships so transitions blend.
 */
function classifyFormants(f1: number, f2: number): Record<Viseme, number> {
  const scores: Record<Viseme, number> = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
  if (f1 <= 0 || f2 <= 0) return scores;
  scores.aa = gauss(f1, 750, 160) * gauss(f2, 1250, 350);
  scores.ih = gauss(f1, 420, 120) * gauss(f2, 2000, 450);
  scores.ee = gauss(f1, 500, 130) * gauss(f2, 2500, 500);
  scores.ou = gauss(f1, 320, 100) * gauss(f2, 900, 220);
  scores.oh = gauss(f1, 520, 130) * gauss(f2, 850, 250);
  return scores;
}

export function analyzeLipsync(pcm: Float32Array, sampleRate: number): VisemeTrack {
  const fps = HOP_DIVISOR;
  const hop = Math.max(1, Math.floor(sampleRate / fps));
  const win = FFT_SIZE;
  const fft = new Fft(FFT_SIZE);
  const binHz = sampleRate / FFT_SIZE;

  const numFrames = Math.max(1, Math.floor((pcm.length - win) / hop) + 1);
  const hann = new Float64Array(win);
  for (let i = 0; i < win; i++) {
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (win - 1)));
  }

  // Pass 1: raw per-frame scores + RMS.
  const raw: Record<Viseme, number>[] = [];
  const rms: number[] = [];
  const windowed = new Float64Array(win);
  for (let f = 0; f < numFrames; f++) {
    const start = f * hop;
    let sumSq = 0;
    for (let i = 0; i < win; i++) {
      const s = start + i < pcm.length ? pcm[start + i] : 0;
      windowed[i] = s * hann[i];
      sumSq += s * s;
    }
    const r = Math.sqrt(sumSq / win);
    rms.push(r);

    const mag = fft.magnitude(windowed);
    const f1 = peakFreq(mag, binHz, 200, 1000);
    const f2 = peakFreq(mag, binHz, 700, 3000);
    raw.push(classifyFormants(f1, f2));
  }

  // Silence gate: adaptive threshold from the frame RMS distribution.
  const sorted = [...rms].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const maxRms = sorted[sorted.length - 1] || 1e-9;
  const gate = Math.max(median * 1.6, maxRms * 0.03, 0.004);

  // Pass 2: temporal smoothing (3-frame moving average) then normalize per frame.
  const smoothed: Record<Viseme, number>[] = raw.map((_, f) => {
    const out: Record<Viseme, number> = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
    for (const v of VISEMES) {
      let acc = 0;
      let cnt = 0;
      for (let k = -1; k <= 1; k++) {
        const j = f + k;
        if (j >= 0 && j < numFrames) {
          acc += raw[j][v];
          cnt++;
        }
      }
      out[v] = acc / cnt;
    }
    return out;
  });

  // Pass 3: attack/release envelope + silence gating.
  const ATTACK = 0.55; // per-frame gain toward target when opening
  const RELEASE = 0.18; // per-frame gain toward target when closing
  const frames: VisemeFrame[] = [];
  const env: Record<Viseme, number> = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
  for (let f = 0; f < numFrames; f++) {
    const t = f / fps;
    const voiced = rms[f] > gate;
    // Normalize the winning viseme so the mouth opens fully on clear vowels.
    let total = 0;
    for (const v of VISEMES) total += smoothed[f][v];
    const norm = total > 1e-6 ? 1 / total : 0;
    for (const v of VISEMES) {
      const target = voiced ? Math.min(1, smoothed[f][v] * norm * 1.15) : 0;
      const k = target > env[v] ? ATTACK : RELEASE;
      env[v] += (target - env[v]) * k;
      if (env[v] < 0.005) env[v] = 0;
    }
    frames.push({ t: round3(t), aa: round3(env.aa), ih: round3(env.ih), ou: round3(env.ou), ee: round3(env.ee), oh: round3(env.oh) });
  }

  return { fps, durationSec: round3(pcm.length / sampleRate), frames };
}

function round3(x: number): number {
  return Math.round(x * 1000) / 1000;
}

// ---------------------------------------------------------------------------
// Disk cache: cache/tts/<hash>.json
// ---------------------------------------------------------------------------
export async function loadCachedTrack(cacheDir: string, key: string): Promise<VisemeTrack | null> {
  try {
    const file = join(cacheDir, `${key}.json`);
    const txt = await readFile(file, 'utf8');
    const parsed = JSON.parse(txt) as VisemeTrack;
    if (parsed && Array.isArray(parsed.frames) && parsed.frames.length > 0) return parsed;
    return null;
  } catch {
    return null;
  }
}

export async function saveCachedTrack(cacheDir: string, key: string, track: VisemeTrack): Promise<void> {
  await mkdir(dirname(join(cacheDir, `${key}.json`)), { recursive: true });
  await writeFile(join(cacheDir, `${key}.json`), JSON.stringify(track), 'utf8');
}