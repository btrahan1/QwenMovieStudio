/**
 * Deterministic MP4 export client.
 *
 * Resizes the renderer to the target resolution, steps the stage frame by
 * frame (t = frame / fps, fixed dt - never wall clock), captures each frame
 * as a PNG and POSTs it to the server, which pipes the frames into
 * ffmpeg-static and muxes the cached TTS audio at the end.
 */
import type { Stage } from './stage';
import type { Timeline } from './timeline';

// ---------------------------------------------------------------------------
// Formats
// ---------------------------------------------------------------------------
export interface RenderFormat {
  id: string;
  label: string;
  width: number;
  height: number;
  fps: number;
}

export const RENDER_FORMATS: RenderFormat[] = [
  { id: 'fast720', label: '16:9 720p Fast', width: 1280, height: 720, fps: 30 },
  { id: '1080p', label: '16:9 1080p', width: 1920, height: 1080, fps: 30 },
  { id: 'shorts', label: '9:16 Shorts/Reels', width: 1080, height: 1920, fps: 30 },
  { id: 'square', label: '1:1 Square', width: 1080, height: 1080, fps: 30 },
];

export interface RenderResult {
  mp4Url: string;
  filePath: string;
  sizeBytes: number;
}

export interface RenderOptions {
  stage: Stage;
  timeline: Timeline;
  projectName: string;
  title: string;
  format: RenderFormat;
  /** Absolute server path of each cached WAV + its timeline offset (seconds). */
  audioClips: Array<{ wavPath: string; startSec: number }>;
  onProgress?: (info: { frame: number; total: number; fps: number; etaSec: number }) => void;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolvePromise, rejectPromise) => {
    canvas.toBlob((blob) => {
      if (blob) resolvePromise(blob);
      else rejectPromise(new Error('canvas.toBlob failed'));
    }, 'image/png');
  });
}

function fmtEta(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '--:--';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Modal UI
// ---------------------------------------------------------------------------
interface ModalHandles {
  root: HTMLElement;
  bar: HTMLElement;
  text: HTMLElement;
  cancelBtn: HTMLButtonElement;
  close(): void;
}

function buildProgressModal(totalFrames: number): ModalHandles {
  const root = document.createElement('div');
  root.className = 'modal-backdrop';

  const box = document.createElement('div');
  box.className = 'modal-box';

  const h = document.createElement('h3');
  h.textContent = 'Rendering MP4';
  box.appendChild(h);

  const text = document.createElement('div');
  text.className = 'modal-status';
  text.textContent = `frame 0 / ${totalFrames}`;
  box.appendChild(text);

  const barOuter = document.createElement('div');
  barOuter.className = 'modal-bar-outer';
  const bar = document.createElement('div');
  bar.className = 'modal-bar';
  barOuter.appendChild(bar);
  box.appendChild(barOuter);

  const cancelBtn = document.createElement('button');
  cancelBtn.textContent = 'Cancel';
  cancelBtn.className = 'modal-cancel';
  box.appendChild(cancelBtn);

  root.appendChild(box);
  document.body.appendChild(root);

  return {
    root,
    bar,
    text,
    cancelBtn,
    close: () => root.remove(),
  };
}

function showResultModal(result: RenderResult, onClose: () => void): void {
  const root = document.createElement('div');
  root.className = 'modal-backdrop';

  const box = document.createElement('div');
  box.className = 'modal-box modal-result';

  const h = document.createElement('h3');
  h.textContent = 'Render complete';
  box.appendChild(h);

  const video = document.createElement('video');
  video.controls = true;
  video.src = result.mp4Url;
  video.className = 'modal-video';
  box.appendChild(video);

  const meta = document.createElement('div');
  meta.className = 'modal-status';
  meta.textContent = `${(result.sizeBytes / 1024 / 1024).toFixed(2)} MB - ${result.filePath}`;
  box.appendChild(meta);

  const row = document.createElement('div');
  row.className = 'modal-row';

  const dl = document.createElement('a');
  dl.className = 'modal-download';
  dl.href = result.mp4Url;
  dl.download = '';
  dl.textContent = 'Download MP4';
  row.appendChild(dl);

  const closeBtn = document.createElement('button');
  closeBtn.textContent = 'Close';
  closeBtn.addEventListener('click', () => {
    root.remove();
    onClose();
  });
  row.appendChild(closeBtn);

  box.appendChild(row);
  root.appendChild(box);
  document.body.appendChild(root);
}

// ---------------------------------------------------------------------------
// Main export flow
// ---------------------------------------------------------------------------
export async function renderToMp4(opts: RenderOptions): Promise<RenderResult | null> {
  const { stage, timeline, projectName, title, format, audioClips } = opts;

  if (!projectName) throw new Error('Save the project first (Save button) before rendering.');
  if (timeline.duration <= 0) throw new Error('Timeline is empty - nothing to render.');

  const fps = format.fps;
  const dt = 1 / fps;
  const totalFrames = Math.max(1, Math.ceil(timeline.duration * fps));

  const wasPlaying = stage.playing;
  stage.pause();
  stage.stop(); // back to t=0 with a clean character state

  // Fresh player + director state so the export starts from a clean slate
  // (director cut counters, beat indices, camera shot). A fixed seed makes
  // the auto-director's shot choices reproducible across exports.
  stage.setDirectorSeed(1337);
  stage.loadTimeline(timeline);
  const player = stage.timelinePlayer;
  if (player) player.audioSuppressed = true;

  const modal = buildProgressModal(totalFrames);
  let cancelled = false;
  modal.cancelBtn.addEventListener('click', () => {
    cancelled = true;
  });

  let jobId: string | null = null;
  try {
    // 1. Start the server-side ffmpeg job.
    const startRes = await fetch('/api/render/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectName,
        title,
        width: format.width,
        height: format.height,
        fps,
        totalFrames,
        audioClips,
      }),
    });
    if (!startRes.ok) {
      const err = await startRes.json().catch(() => ({ error: startRes.statusText }));
      throw new Error(err.error ?? `render start failed: HTTP ${startRes.status}`);
    }
    jobId = ((await startRes.json()) as { jobId: string }).jobId;

    // 2. Resize the renderer to the exact target resolution.
    stage.setRenderSize(format.width, format.height);

    const canvas = stage.renderer.domElement;
    // Offscreen 2D compositor so kinetic TikTok captions & CTA end cards are burned into the MP4.
    const comp = document.createElement('canvas');
    comp.width = format.width;
    comp.height = format.height;
    const compCtx = comp.getContext('2d');
    const t0 = performance.now();
    let lastUiUpdate = 0;

    // 3. Step frame by frame - deterministic, never wall clock.
    for (let frame = 0; frame < totalFrames; frame++) {
      if (cancelled) {
        void fetch(`/api/render/cancel/${jobId}`, { method: 'POST' }).catch(() => undefined);
        return null;
      }

      stage.stepFrame(dt);
      let blob: Blob;
      if (compCtx) {
        compCtx.clearRect(0, 0, format.width, format.height);
        compCtx.drawImage(canvas, 0, 0, format.width, format.height);
        stage.drawOverlayOn(compCtx, format.width, format.height);
        blob = await canvasToPngBlob(comp);
      } else {
        blob = await canvasToPngBlob(canvas);
      }

      const frameRes = await fetch(`/api/render/frame/${jobId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: blob,
      });
      if (!frameRes.ok) {
        const err = await frameRes.json().catch(() => ({ error: frameRes.statusText }));
        throw new Error(err.error ?? `frame ${frame} rejected: HTTP ${frameRes.status}`);
      }

      // Live progress (throttled to ~5 Hz so the UI stays smooth).
      const now = performance.now();
      if (now - lastUiUpdate > 200 || frame === totalFrames - 1) {
        lastUiUpdate = now;
        const elapsed = (now - t0) / 1000;
        const renderFps = frame > 0 ? (frame + 1) / elapsed : 0;
        const etaSec = renderFps > 0 ? (totalFrames - frame - 1) / renderFps : Infinity;
        modal.text.textContent =
          `frame ${frame + 1} / ${totalFrames} - ${renderFps.toFixed(1)} fps - ETA ${fmtEta(etaSec)}`;
        modal.bar.style.width = `${Math.round(((frame + 1) / totalFrames) * 100)}%`;
        opts.onProgress?.({ frame: frame + 1, total: totalFrames, fps: renderFps, etaSec });
        // Let the browser paint between frames.
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    modal.text.textContent = 'Encoding + muxing audio…';
    modal.bar.style.width = '100%';

    // 4. Finish: close stdin, wait for encode + audio mux.
    const finishRes = await fetch(`/api/render/finish/${jobId}`, { method: 'POST' });
    const finishData = (await finishRes.json()) as Partial<RenderResult> & { error?: string };
    if (!finishRes.ok || !finishData.mp4Url) {
      throw new Error(finishData.error ?? `render finish failed: HTTP ${finishRes.status}`);
    }

    modal.close();
    const result: RenderResult = {
      mp4Url: finishData.mp4Url,
      filePath: finishData.filePath ?? '',
      sizeBytes: finishData.sizeBytes ?? 0,
    };
    showResultModal(result, () => {
      if (wasPlaying) stage.play();
    });
    return result;
  } finally {
    // 5. Restore the viewport + real-time playback state.
    stage.setRenderSize(null, null);
    stage.setVirtualTime(null);
    stage.setDirectorSeed(null); // back to live randomness for playback
    if (player) {
      player.audioSuppressed = false;
      player.stepping = false;
    }
    if (modal.root.isConnected) modal.close();
  }
}