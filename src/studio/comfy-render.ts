/**
 * ComfyUI Render Client — delegates the entire TTS + ComfyUI + Canvas + FFmpeg
 * render to the server (/api/jobs/render-episode) so it runs at full speed with
 * zero browser PNG uploads and continues even if the browser tab is closed!
 */
import type { Screenplay, Timeline } from './timeline';
import type { RenderFormat, RenderResult } from './render-client';
import { cancelStudioJob, pollStudioJob } from './job-poller';

export type ComfyStyleMode =
  | 'comfy_photo'
  | 'comfy_webtoon'
  | 'comfy_talk_photo'
  | 'comfy_talk_webtoon';

export interface ComfyRenderOptions {
  mode: ComfyStyleMode;
  screenplay: Screenplay;
  timeline: Timeline;
  projectName: string;
  format: RenderFormat;
  captionsEnabled: boolean;
  audioClips: Array<{ wavPath: string; startSec: number }>;
  suppressModals?: boolean;
  onProgress?: (status: string, pct: number) => void;
  shouldCancel?: () => boolean;
}

export async function renderWithComfyUI(opts: ComfyRenderOptions): Promise<RenderResult | null> {
  const { mode, screenplay, projectName, format, captionsEnabled, suppressModals = false, onProgress } = opts;
  if (!projectName) throw new Error('Save the project first before rendering.');

  const root = document.createElement('div');
  root.className = 'modal-backdrop';
  const box = document.createElement('div');
  box.className = 'modal-box';
  const titleEl = document.createElement('h3');
  titleEl.textContent = mode === 'comfy_talk_photo'
    ? 'Server Render · Talking Photorealistic (Sonic)'
    : mode === 'comfy_talk_webtoon'
      ? 'Server Render · Talking WebToon (Sonic)'
      : mode === 'comfy_photo'
        ? 'Server Render · Photorealistic'
        : 'Server Render · WebToon';
  const statusEl = document.createElement('div');
  statusEl.className = 'modal-status';
  statusEl.textContent = 'Starting server render job…';
  const barOuter = document.createElement('div');
  barOuter.className = 'modal-bar-outer';
  const bar = document.createElement('div');
  bar.className = 'modal-bar';
  barOuter.appendChild(bar);
  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'modal-cancel';
  cancelBtn.textContent = 'Cancel';

  let activeJobId: string | null = null;
  cancelBtn.addEventListener('click', () => {
    cancelBtn.disabled = true;
    cancelBtn.textContent = 'Cancelling…';
    if (activeJobId) void cancelStudioJob(activeJobId);
  });

  box.append(titleEl, statusEl, barOuter, cancelBtn);
  root.appendChild(box);
  if (!suppressModals) document.body.appendChild(root);

  try {
    const startRes = await fetch('/api/jobs/render-episode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectName,
        screenplay,
        mode,
        format,
        captionsEnabled,
      }),
    });
    const startData = (await startRes.json()) as { jobId?: string; error?: string };
    if (!startRes.ok || !startData.jobId) {
      throw new Error(startData.error ?? `Failed to start server render (HTTP ${startRes.status})`);
    }
    activeJobId = startData.jobId;

    const finalJob = await pollStudioJob(activeJobId, (job) => {
      statusEl.textContent = job.statusText;
      bar.style.width = `${job.pct}%`;
      onProgress?.(job.statusText, job.pct);
    }, 600);

    if (root.isConnected) root.remove();
    if (finalJob.state === 'cancelled') return null;
    if (finalJob.state === 'error' || !finalJob.result) {
      throw new Error(finalJob.error ?? finalJob.statusText ?? 'Server render failed');
    }

    const res: RenderResult = {
      mp4Url: finalJob.result.mp4Url,
      filePath: finalJob.result.filePath,
      sizeBytes: finalJob.result.sizeBytes,
    };

    if (suppressModals) return res;

    const resModal = document.createElement('div');
    resModal.className = 'modal-backdrop';
    const rBox = document.createElement('div');
    rBox.className = 'modal-box modal-result';
    rBox.innerHTML = `<h3>Server Render Complete</h3>`;
    const vid = document.createElement('video');
    vid.controls = true;
    vid.src = res.mp4Url;
    vid.className = 'modal-video';
    const meta = document.createElement('div');
    meta.className = 'modal-status';
    meta.textContent = `${(res.sizeBytes / 1024 / 1024).toFixed(2)} MB · encoded in ${finalJob.result.encodeSec}s · ${res.filePath}`;
    const row = document.createElement('div');
    row.className = 'modal-row';
    const dl = document.createElement('a');
    dl.className = 'modal-download';
    dl.href = res.mp4Url;
    dl.download = '';
    dl.textContent = 'Download MP4';
    const closeBtn = document.createElement('button');
    closeBtn.textContent = 'Close';
    closeBtn.addEventListener('click', () => resModal.remove());
    row.append(dl, closeBtn);
    rBox.append(vid, meta, row);
    resModal.appendChild(rBox);
    document.body.appendChild(resModal);

    return res;
  } finally {
    if (root.isConnected) root.remove();
  }
}
