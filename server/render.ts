/**
 * Deterministic MP4 render jobs.
 *
 * The browser steps the timeline frame-by-frame and POSTs raw PNG frames.
 * This module pipes them into `ffmpeg-static` (image2pipe -> H.264 yuv420p),
 * then muxes the cached TTS WAVs at their exact timeline offsets with
 * adelay + amix (or silent audio when there are no clips) and writes
 * projects/<project>/out/<safeTitle>.mp4 with -movflags +faststart.
 *
 * Endpoints (mounted at /api/render):
 *   POST /start            { projectName, title, width, height, fps, totalFrames, audioClips }
 *   POST /frame/:jobId     raw application/octet-stream PNG body
 *   POST /finish/:jobId    -> { mp4Url, filePath, sizeBytes }
 *   POST /cancel/:jobId    -> kills ffmpeg cleanly
 *   GET  /status/:jobId    -> { framesSent, totalFrames, state }
 */
import { Router } from 'express';
import express from 'express';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, stat, unlink } from 'node:fs/promises';
import { dirname, join, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import ffmpegPath from 'ffmpeg-static';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const PROJECTS_DIR = join(ROOT, 'projects');
const RENDER_TMP = join(ROOT, 'cache', 'render');

const FFMPEG = ffmpegPath;
if (!FFMPEG) {
  console.warn('[render] ffmpeg-static binary not found - MP4 export will fail');
}

interface AudioClip {
  wavPath: string;
  startSec: number;
}

interface RenderJob {
  id: string;
  projectName: string;
  title: string;
  width: number;
  height: number;
  fps: number;
  totalFrames: number;
  audioClips: AudioClip[];
  proc: ChildProcessWithoutNullStreams;
  videoPath: string;
  framesSent: number;
  cancelled: boolean;
  done: boolean;
  exitError: string | null;
  exitCode: Promise<number>;
}

const jobs = new Map<string, RenderJob>();
let jobCounter = 0;

/** Prevent path traversal; only allow simple project folder names. */
function safeName(name: string): string | null {
  const base = basename(name);
  if (!base || base !== name || base.includes('..') || base.includes('/') || base.includes('\\')) {
    return null;
  }
  return base;
}

/** Sanitize a movie title into a safe file name (ASCII-ish, no separators). */
function safeTitle(title: string): string {
  const s = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return s || 'render';
}

function runFfmpeg(args: string[]): Promise<{ code: number; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (!FFMPEG) {
      rejectPromise(new Error('ffmpeg-static binary not found'));
      return;
    }
    const proc = spawn(FFMPEG, args, { windowsHide: true });
    let stderr = '';
    proc.stderr.on('data', (d: Buffer) => {
      stderr += d.toString();
      if (stderr.length > 20000) stderr = stderr.slice(-20000);
    });
    proc.on('error', rejectPromise);
    proc.on('close', (code) => resolvePromise({ code: code ?? -1, stderr }));
  });
}

function collectStderr(proc: ChildProcessWithoutNullStreams): Promise<string> {
  return new Promise((resolvePromise) => {
    let stderr = '';
    proc.stderr.on('data', (d: Buffer) => {
      stderr += d.toString();
      if (stderr.length > 20000) stderr = stderr.slice(-20000);
    });
    proc.on('close', () => resolvePromise(stderr));
  });
}

export function createRenderRouter(): Router {
  const router = Router();

  // POST /api/render/start — spawn ffmpeg reading PNG frames from stdin.
  router.post('/start', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const projectName = typeof body.projectName === 'string' ? body.projectName : '';
    const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : projectName || 'render';
    const width = Number(body.width);
    const height = Number(body.height);
    const fps = Number(body.fps);
    const totalFrames = Number(body.totalFrames);
    const audioClips = Array.isArray(body.audioClips) ? (body.audioClips as AudioClip[]) : [];

    const safeProject = safeName(projectName);
    if (!safeProject) {
      res.status(400).json({ error: 'projectName is required (simple folder name)' });
      return;
    }
    if (!Number.isInteger(width) || width < 16 || width > 7680 ||
        !Number.isInteger(height) || height < 16 || height > 4320) {
      res.status(400).json({ error: 'invalid width/height' });
      return;
    }
    if (!(fps > 0 && fps <= 120) || !Number.isInteger(totalFrames) || totalFrames <= 0 || totalFrames > 100000) {
      res.status(400).json({ error: 'invalid fps/totalFrames' });
      return;
    }
    for (const clip of audioClips) {
      if (typeof clip?.wavPath !== 'string' || !clip.wavPath) {
        res.status(400).json({ error: 'audioClips[].wavPath must be a string' });
        return;
      }
      if (typeof clip.startSec !== 'number' || !(clip.startSec >= 0)) {
        res.status(400).json({ error: 'audioClips[].startSec must be a number >= 0' });
        return;
      }
    }
    if (!FFMPEG) {
      res.status(500).json({ error: 'ffmpeg-static binary not found' });
      return;
    }

    try {
      const jobId = `r${Date.now().toString(36)}${(jobCounter++).toString(36)}`;
      const tmpDir = join(RENDER_TMP, jobId);
      await mkdir(tmpDir, { recursive: true });
      const videoPath = join(tmpDir, 'video.mp4');

      const proc = spawn(
        FFMPEG,
        [
          '-hide_banner', '-loglevel', 'error', '-y',
          '-f', 'image2pipe', '-vcodec', 'png', '-r', String(fps), '-i', 'pipe:0',
          '-vf', `scale=${width}:${height}`,
          '-c:v', 'libx264', '-preset', 'medium', '-crf', '18',
          '-pix_fmt', 'yuv420p', '-g', String(Math.max(1, Math.round(fps * 2))),
          videoPath,
        ],
        { windowsHide: true },
      );

      const job: RenderJob = {
        id: jobId,
        projectName: safeProject,
        title,
        width,
        height,
        fps,
        totalFrames,
        audioClips,
        proc,
        videoPath,
        framesSent: 0,
        cancelled: false,
        done: false,
        exitError: null,
        exitCode: new Promise((resolvePromise) => {
          proc.on('error', (err) => {
            job.exitError = err.message;
            resolvePromise(-1);
          });
          proc.on('close', (code) => resolvePromise(code ?? -1));
        }),
      };
      // Keep stderr drained so ffmpeg never blocks on a full pipe.
      void collectStderr(job.proc);
      jobs.set(jobId, job);

      console.log(`[render] job ${jobId} started: ${width}x${height}@${fps}fps, ${totalFrames} frames, ${audioClips.length} audio clips`);
      res.json({ jobId });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // POST /api/render/frame/:jobId — raw PNG body written to ffmpeg stdin.
  router.post(
    '/frame/:jobId',
    express.raw({ type: () => true, limit: '50mb' }),
    (req, res) => {
      const job = jobs.get(req.params.jobId);
      if (!job || job.done || job.cancelled) {
        res.status(404).json({ error: 'unknown or finished job' });
        return;
      }
      const stdin = job.proc.stdin;
      if (!stdin || stdin.destroyed || !stdin.writable) {
        res.status(409).json({ error: 'ffmpeg stdin closed' });
        return;
      }
      const chunk: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (chunk.length === 0) {
        res.status(400).json({ error: 'empty frame body' });
        return;
      }
      job.framesSent++;
      // Handle backpressure: wait for the drain before responding so the
      // client can never outrun ffmpeg's decode speed.
      if (stdin.write(chunk)) {
        res.json({ ok: true, framesSent: job.framesSent });
      } else {
        stdin.once('error', (err: Error) => {
          if (!res.headersSent) res.status(500).json({ error: err.message });
          else res.end();
        });
        stdin.once('drain', () => res.json({ ok: true, framesSent: job.framesSent }));
      }
    },
  );

  // POST /api/render/finish/:jobId — close stdin, wait for encode, mux audio.
  router.post('/finish/:jobId', async (req, res) => {
    const job = jobs.get(req.params.jobId);
    if (!job) {
      res.status(404).json({ error: 'unknown job' });
      return;
    }
    if (job.done) {
      res.status(409).json({ error: 'job already finished' });
      return;
    }
    if (job.cancelled) {
      res.status(409).json({ error: 'job was cancelled' });
      return;
    }

    try {
      // Close stdin so ffmpeg finalizes the video file.
      job.proc.stdin.end();
      const code = await job.exitCode;
      job.done = true;
      if (code !== 0) {
        throw new Error(job.exitError ?? `ffmpeg video encode failed (exit ${code})`);
      }

      const outDir = join(PROJECTS_DIR, job.projectName, 'out');
      await mkdir(outDir, { recursive: true });
      const outPath = join(outDir, `${safeTitle(job.title)}.mp4`);

      const muxArgs: string[] = ['-hide_banner', '-loglevel', 'error', '-y', '-i', job.videoPath];
      const filterParts: string[] = [];
      const mixLabels: string[] = [];

      if (job.audioClips.length === 0) {
        // Silent stereo track matching the video duration.
        const dur = (job.totalFrames / job.fps).toFixed(3);
        muxArgs.push('-f', 'lavfi', '-i', `anullsrc=r=44100:cl=stereo`, '-t', dur);
        filterParts.push('[1:a]anull[aout]');
        mixLabels.push('[aout]');
      } else {
        job.audioClips.forEach((clip, i) => {
          // Accept paths relative to the repo root or absolute.
          muxArgs.push('-i', resolve(ROOT, clip.wavPath));
          const ms = Math.max(0, Math.round(clip.startSec * 1000));
          filterParts.push(`[${i + 1}:a]aformat=sample_rates=44100:channel_layouts=stereo,adelay=${ms}|${ms}[a${i}]`);
          mixLabels.push(`[a${i}]`);
        });
        filterParts.push(
          `${mixLabels.join('')}amix=inputs=${job.audioClips.length}:duration=longest:normalize=0:dropout_transition=0[aout]`,
        );
      }
      muxArgs.push(
        '-filter_complex', filterParts.join(';'),
        '-map', '0:v', '-map', '[aout]',
        '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k',
        '-shortest', '-movflags', '+faststart',
        outPath,
      );

      const mux = await runFfmpeg(muxArgs);
      if (mux.code !== 0) {
        throw new Error(`audio mux failed (exit ${mux.code}): ${mux.stderr.trim().slice(-400)}`);
      }

      const info = await stat(outPath);
      const mp4Url = `/projects/${encodeURIComponent(job.projectName)}/out/${encodeURIComponent(basename(outPath))}`;
      console.log(`[render] job ${job.id} finished: ${outPath} (${(info.size / 1024 / 1024).toFixed(2)} MB)`);
      res.json({ mp4Url, filePath: outPath, sizeBytes: info.size });

      // Clean up the temp video (best effort).
      void unlink(job.videoPath).catch(() => undefined);
    } catch (err) {
      job.done = true;
      console.error(`[render] job ${job.id} failed:`, err);
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // POST /api/render/cancel/:jobId — kill ffmpeg cleanly.
  router.post('/cancel/:jobId', async (req, res) => {
    const job = jobs.get(req.params.jobId);
    if (!job) {
      res.status(404).json({ error: 'unknown job' });
      return;
    }
    job.cancelled = true;
    job.done = true;
    try {
      job.proc.stdin.end();
    } catch {
      // stdin may already be gone
    }
    try {
      job.proc.kill('SIGKILL');
    } catch {
      // already dead
    }
    await job.exitCode.catch(() => undefined);
    console.log(`[render] job ${job.id} cancelled`);
    res.json({ ok: true });
  });

  // GET /api/render/status/:jobId — lightweight progress info.
  router.get('/status/:jobId', (req, res) => {
    const job = jobs.get(req.params.jobId);
    if (!job) {
      res.status(404).json({ error: 'unknown job' });
      return;
    }
    res.json({
      framesSent: job.framesSent,
      totalFrames: job.totalFrames,
      done: job.done,
      cancelled: job.cancelled,
    });
  });

  return router;
}