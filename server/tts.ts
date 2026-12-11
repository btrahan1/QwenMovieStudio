/**
 * Offline TTS via kokoro-js (Kokoro-82M) running in an auto-recycling worker process.
 *
 * Isolating onnxruntime-node in a disposable child process prevents ONNX native
 * C++ arena memory growth during long multi-chapter Book Drop batches: the worker
 * stays warm for up to 25 lines (~0.4s/line) or 45s idle, then exits and hands
 * 100% of native memory back to Windows.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const WORKER_SCRIPT = join(__dirname, 'tts-worker.ts');
const MAX_JOBS_PER_WORKER = 25;
const IDLE_RECYCLE_MS = 45_000;

export interface TtsResult {
  pcm: Float32Array;
  sampleRate: number;
  phonemes: string;
}

interface PendingJob {
  resolve: (res: TtsResult) => void;
  reject: (err: Error) => void;
}

let workerProc: ChildProcessWithoutNullStreams | null = null;
let workerJobs = 0;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let nextJobId = 1;
const pending = new Map<number, PendingJob>();
let synthQueue: Promise<unknown> = Promise.resolve();

function killWorker(): void {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  const proc = workerProc;
  workerProc = null;
  workerJobs = 0;
  if (proc && !proc.killed) {
    try { proc.stdin.end(); } catch { /* ignore */ }
    setTimeout(() => {
      if (!proc.killed) {
        try { proc.kill(); } catch { /* ignore */ }
      }
    }, 1500);
  }
}

function ensureWorker(): ChildProcessWithoutNullStreams {
  if (workerProc && !workerProc.killed) return workerProc;
  const tsxCli = join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const proc = spawn(process.execPath, [tsxCli, WORKER_SCRIPT], {
    cwd: ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  workerProc = proc;
  workerJobs = 0;

  const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return;
    try {
      const msg = JSON.parse(trimmed) as {
        id?: number;
        sampleRate?: number;
        phonemes?: string;
        pcmBase64?: string;
        error?: string;
      };
      if (typeof msg.id !== 'number') return;
      const job = pending.get(msg.id);
      if (!job) return;
      pending.delete(msg.id);
      if (msg.error) {
        job.reject(new Error(msg.error));
      } else {
        const buf = Buffer.from(msg.pcmBase64 ?? '', 'base64');
        const pcm = new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4));
        job.resolve({
          pcm: new Float32Array(pcm),
          sampleRate: msg.sampleRate ?? 24000,
          phonemes: msg.phonemes ?? '',
        });
      }
    } catch {
      // ignore non-JSON stdout lines
    }
  });

  proc.stderr.on('data', (d: Buffer) => {
    const s = d.toString('utf8').trim();
    if (s) console.warn('[tts-worker]', s.slice(0, 300));
  });

  proc.on('exit', () => {
    // Only reject pending jobs if THIS active worker crashed (not when an older recycled worker exits!)
    if (workerProc === proc) {
      workerProc = null;
      workerJobs = 0;
      for (const [id, job] of pending.entries()) {
        pending.delete(id);
        job.reject(new Error('TTS worker exited unexpectedly'));
      }
    }
  });

  return proc;
}

export async function getTts(): Promise<null> {
  return null;
}

// All 28 built-in English Kokoro voices (af_ US female, am_ US male,
// bf_/bm_ British female/male) with friendly labels for the UI.
export interface VoiceInfo {
  id: string;
  label: string;
  accent: 'US' | 'British';
  gender: 'female' | 'male';
}

export const VOICE_INFO: VoiceInfo[] = [
  // US female
  { id: 'af_heart', label: 'Heart', accent: 'US', gender: 'female' },
  { id: 'af_alloy', label: 'Alloy', accent: 'US', gender: 'female' },
  { id: 'af_aoede', label: 'Aoede', accent: 'US', gender: 'female' },
  { id: 'af_bella', label: 'Bella', accent: 'US', gender: 'female' },
  { id: 'af_jessica', label: 'Jessica', accent: 'US', gender: 'female' },
  { id: 'af_kore', label: 'Kore', accent: 'US', gender: 'female' },
  { id: 'af_nicole', label: 'Nicole', accent: 'US', gender: 'female' },
  { id: 'af_nova', label: 'Nova', accent: 'US', gender: 'female' },
  { id: 'af_river', label: 'River', accent: 'US', gender: 'female' },
  { id: 'af_sarah', label: 'Sarah', accent: 'US', gender: 'female' },
  { id: 'af_sky', label: 'Sky', accent: 'US', gender: 'female' },
  // US male
  { id: 'am_adam', label: 'Adam', accent: 'US', gender: 'male' },
  { id: 'am_echo', label: 'Echo', accent: 'US', gender: 'male' },
  { id: 'am_eric', label: 'Eric', accent: 'US', gender: 'male' },
  { id: 'am_fenrir', label: 'Fenrir', accent: 'US', gender: 'male' },
  { id: 'am_liam', label: 'Liam', accent: 'US', gender: 'male' },
  { id: 'am_michael', label: 'Michael', accent: 'US', gender: 'male' },
  { id: 'am_onyx', label: 'Onyx', accent: 'US', gender: 'male' },
  { id: 'am_puck', label: 'Puck', accent: 'US', gender: 'male' },
  { id: 'am_santa', label: 'Santa (deep)', accent: 'US', gender: 'male' },
  // British female
  { id: 'bf_emma', label: 'Emma', accent: 'British', gender: 'female' },
  { id: 'bf_isabella', label: 'Isabella', accent: 'British', gender: 'female' },
  { id: 'bf_alice', label: 'Alice', accent: 'British', gender: 'female' },
  { id: 'bf_lily', label: 'Lily', accent: 'British', gender: 'female' },
  // British male
  { id: 'bm_george', label: 'George', accent: 'British', gender: 'male' },
  { id: 'bm_lewis', label: 'Lewis', accent: 'British', gender: 'male' },
  { id: 'bm_daniel', label: 'Daniel', accent: 'British', gender: 'male' },
  { id: 'bm_fable', label: 'Fable', accent: 'British', gender: 'male' },
];

/** Plain voice ids (backwards compatibility for anything reading VOICES). */
export const VOICES: string[] = VOICE_INFO.map((v) => v.id);

export async function synthesize(text: string, voice: string, speed = 1.0): Promise<TtsResult> {
  const v = (VOICES as readonly string[]).includes(voice) ? voice : 'af_heart';
  const sp = Math.min(2.0, Math.max(0.5, speed));

  const run = async (): Promise<TtsResult> => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    const proc = ensureWorker();
    const id = nextJobId++;
    const result = await new Promise<TtsResult>((resolveJob, rejectJob) => {
      pending.set(id, { resolve: resolveJob, reject: rejectJob });
      proc.stdin.write(JSON.stringify({ id, text, voice: v, speed: sp }) + '\n');
    });
    workerJobs++;
    if (workerJobs >= MAX_JOBS_PER_WORKER) {
      console.log(`[tts] recycling Kokoro worker after ${workerJobs} lines to keep RAM flat`);
      killWorker();
    } else {
      idleTimer = setTimeout(() => {
        if (pending.size === 0) killWorker();
      }, IDLE_RECYCLE_MS);
    }
    return result;
  };

  const next = synthQueue.then(run, run);
  synthQueue = next.catch(() => undefined);
  return next;
}

/** Encode mono Float32 PCM as a 16-bit PCM WAV file. */
export function encodeWav(pcm: Float32Array, sampleRate: number): Buffer {
  const numSamples = pcm.length;
  const bytesPerSample = 2;
  const dataSize = numSamples * bytesPerSample;
  const buf = Buffer.alloc(44 + dataSize);

  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * bytesPerSample, 28); // byte rate
  buf.writeUInt16LE(bytesPerSample, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);

  let off = 44;
  for (let i = 0; i < numSamples; i++) {
    let s = pcm[i];
    if (s > 1) s = 1;
    else if (s < -1) s = -1;
    buf.writeInt16LE(Math.round(s * 32767), off);
    off += 2;
  }
  return buf;
}