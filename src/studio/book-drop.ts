/**
 * Book Drop — Whole-Book Folder Batch Pipeline.
 *
 * Point to a folder of chapter .md / .txt files (either by pasting a local folder
 * path OR via browser folder picker), verify/tweak defaults (WebToon Fast,
 * 16:9 Widescreen 720p Fast YouTube, Animated Episode ~90s, Locked Series Cast Bible),
 * and hit GO to adapt, voice, and render every chapter sequentially!
 */
import { RENDER_FORMATS } from './render-client';
import { type ComfyStyleMode } from './comfy-render';
import { cancelStudioJob, pollStudioJob } from './job-poller';

interface DropChapter {
  id: string;
  chapterNumber: number;
  name: string;
  title: string;
  chars: number;
  selected: boolean;
  /** Either a local disk path (from /api/book-drop/scan) or an in-memory File (from webkitdirectory). */
  filePath?: string;
  fileObj?: File;
  status: 'queued' | 'running' | 'done' | 'error' | 'cancelled';
  statusText: string;
  mp4Url?: string;
  projectName?: string;
}

function extractChapterNumber(filename: string, fallback: number): number {
  const m = filename.match(/^chapter[\s_-]*(\d+)/i);
  return m ? parseInt(m[1], 10) : fallback;
}

export interface BookDropHooks {
  onProjectsUpdated: () => Promise<void>;
  onStatus: (msg: string) => void;
}

function slugify(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 42) || 'chapter';
}

export function initBookDrop(hooks: BookDropHooks): void {
  const openBtn = document.getElementById('book-drop-btn') as HTMLButtonElement | null;
  const modal = document.getElementById('drop-modal');
  if (!openBtn || !modal) return;

  const folderPathInput = document.getElementById('drop-folder-path') as HTMLInputElement;
  const scanBtn = document.getElementById('drop-scan-btn') as HTMLButtonElement;
  const browseInput = document.getElementById('drop-folder-browse') as HTMLInputElement;
  const seriesInput = document.getElementById('drop-series-title') as HTMLInputElement;
  const modeSelect = document.getElementById('drop-mode') as HTMLSelectElement;
  const engineSelect = document.getElementById('drop-engine') as HTMLSelectElement;
  const formatSelect = document.getElementById('drop-format') as HTMLSelectElement;
  const ctaInput = document.getElementById('drop-cta') as HTMLInputElement;
  const coverInput = document.getElementById('drop-cover-file') as HTMLInputElement;
  const captionsCheck = document.getElementById('drop-captions') as HTMLInputElement;
  const litrpgCheck = document.getElementById('drop-litrpg') as HTMLInputElement | null;
  const reuseScriptCheck = document.getElementById('drop-reuse-script') as HTMLInputElement | null;
  const animDialogueCheck = document.getElementById('drop-anim-dialogue') as HTMLInputElement | null;
  const animActionsCheck = document.getElementById('drop-anim-actions') as HTMLInputElement | null;
  const animSeriesPresetBtn = document.getElementById('drop-anim-series-preset') as HTMLButtonElement | null;
  const liveActionPresetBtn = document.getElementById('drop-live-action-preset') as HTMLButtonElement | null;
  const listEl = document.getElementById('drop-chapter-list') as HTMLDivElement;
  const summaryEl = document.getElementById('drop-summary') as HTMLDivElement;
  const progressBar = document.getElementById('drop-progress-bar') as HTMLDivElement;
  const errorEl = document.getElementById('drop-error') as HTMLDivElement;
  const goBtn = document.getElementById('drop-go-btn') as HTMLButtonElement;
  const stopBtn = document.getElementById('drop-stop-btn') as HTMLButtonElement;
  const closeBtn = document.getElementById('drop-close-btn') as HTMLButtonElement;
  const selectAllBtn = document.getElementById('drop-select-all') as HTMLButtonElement;
  const selectNoneBtn = document.getElementById('drop-select-none') as HTMLButtonElement;

  let chapters: DropChapter[] = [];
  let running = false;
  let activeJobId: string | null = null;

  /** Auto-uncheck chapters that already have a rendered MP4 on disk, and auto-check remaining ones! */
  async function syncRenderedStatus(): Promise<void> {
    if (chapters.length === 0) return;
    const seriesSlug = slugify(seriesInput.value.trim());
    try {
      const res = await fetch(`/api/book-drop/rendered?series=${encodeURIComponent(seriesSlug)}`);
      if (!res.ok) return;
      const data = (await res.json()) as {
        done?: Record<string, { projectName: string; mp4Url: string }>;
      };
      const doneMap = data.done ?? {};
      let alreadyDone = 0;
      for (const ch of chapters) {
        const hit = doneMap[String(ch.chapterNumber)];
        if (hit) {
          ch.selected = false;
          ch.status = 'done';
          ch.mp4Url = hit.mp4Url;
          ch.projectName = hit.projectName;
          ch.statusText = '✅ Already rendered (unchecked — check to re-render)';
          alreadyDone++;
        } else {
          ch.selected = true;
          ch.status = 'queued';
          ch.mp4Url = undefined;
          ch.statusText = 'Ready';
        }
      }
      const remaining = chapters.length - alreadyDone;
      if (alreadyDone > 0) {
        summaryEl.textContent = `${alreadyDone} already done (unchecked) · ${remaining} remaining (checked and ready!)`;
      }
      renderList();
    } catch {
      // non-fatal
    }
  }

  function renderList(): void {
    listEl.innerHTML = '';
    if (chapters.length === 0) {
      listEl.innerHTML = '<div style="color:var(--muted); font-size:12px; padding:10px;">No chapters loaded yet. Paste a folder path and click <b>Scan</b>, or click <b>Browse Folder</b>.</div>';
      goBtn.disabled = true;
      return;
    }

    const selectedCount = chapters.filter((c) => c.selected).length;
    goBtn.disabled = running || selectedCount === 0;
    goBtn.textContent = running
      ? 'Running Batch…'
      : `🚀 GO — Process ${selectedCount} Chapter${selectedCount === 1 ? '' : 's'}`;

    for (const ch of chapters) {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex; align-items:center; gap:8px; padding:6px 8px; border-bottom:1px solid var(--border); font-size:12px;';

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = ch.selected;
      cb.disabled = running;
      cb.style.width = 'auto';
      cb.addEventListener('change', () => {
        ch.selected = cb.checked;
        renderList();
      });

      const info = document.createElement('div');
      info.style.cssText = 'flex:1; min-width:0;';
      const titleDiv = document.createElement('div');
      titleDiv.style.cssText = 'font-weight:600; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;';
      titleDiv.textContent = `${ch.name} — ${ch.title}`;
      const subDiv = document.createElement('div');
      subDiv.style.cssText = 'font-size:11px; color:var(--muted);';
      subDiv.textContent = `${(ch.chars / 1000).toFixed(1)}k chars · ${ch.statusText}`;
      if (ch.status === 'running') subDiv.style.color = '#38bdf8';
      if (ch.status === 'done') subDiv.style.color = '#4caf7d';
      if (ch.status === 'error') subDiv.style.color = '#ff7b7b';
      info.append(titleDiv, subDiv);

      row.append(cb, info);

      if (ch.mp4Url) {
        const a = document.createElement('a');
        a.href = ch.mp4Url;
        a.target = '_blank';
        a.textContent = '▶ MP4';
        a.style.cssText = 'font-size:11px; padding:3px 8px; background:#1e3a5f; color:#7dd3fc; border-radius:4px; text-decoration:none; font-weight:600;';
        row.appendChild(a);
      }

      listEl.appendChild(row);
    }
  }

  openBtn.addEventListener('click', () => {
    errorEl.textContent = '';
    modal.hidden = false;
    renderList();
  });

  closeBtn.addEventListener('click', () => {
    if (running) return;
    modal.hidden = true;
  });

  selectAllBtn.addEventListener('click', () => {
    if (running) return;
    chapters.forEach((c) => { c.selected = true; });
    renderList();
  });
  selectNoneBtn.addEventListener('click', () => {
    if (running) return;
    chapters.forEach((c) => { c.selected = false; });
    renderList();
  });

  animSeriesPresetBtn?.addEventListener('click', () => {
    if (running) return;
    engineSelect.value = 'comfy_webtoon';
    if (reuseScriptCheck) reuseScriptCheck.checked = true;
    if (animDialogueCheck) animDialogueCheck.checked = true;
    if (animActionsCheck) animActionsCheck.checked = false;
    summaryEl.textContent = '✨ Animated Series preset active (WebToon Anime + Keep Script + Sonic Lip-Sync Dialogue). Check 1 or more episodes and click GO!';
  });

  liveActionPresetBtn?.addEventListener('click', () => {
    if (running) return;
    engineSelect.value = 'comfy_photo';
    if (reuseScriptCheck) reuseScriptCheck.checked = true;
    if (animDialogueCheck) animDialogueCheck.checked = true;
    if (animActionsCheck) animActionsCheck.checked = true;
    summaryEl.textContent = '🎬 Live Action Upgrade preset active (Photorealistic + Keep Script + Lip-Sync + I2V). Check 1 or more episodes and click GO!';
  });

  // Scan local Windows folder via server endpoint
  scanBtn.addEventListener('click', async () => {
    errorEl.textContent = '';
    const folderPath = folderPathInput.value.trim();
    if (!folderPath) {
      errorEl.textContent = 'Enter a folder path (e.g. C:\\Books\\KungFuKevin) or use Browse Folder.';
      return;
    }
    scanBtn.disabled = true;
    scanBtn.textContent = 'Scanning…';
    try {
      const res = await fetch('/api/book-drop/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderPath }),
      });
      const data = (await res.json()) as {
        bookName?: string;
        chapters?: Array<{ name: string; filePath: string; title: string; chars: number; chapterNumber?: number }>;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      if (data.bookName) seriesInput.value = data.bookName;
      chapters = (data.chapters ?? []).map((c, i) => ({
        id: `ch-${i + 1}`,
        chapterNumber: c.chapterNumber ?? extractChapterNumber(c.name, i + 1),
        name: c.name,
        title: c.title,
        chars: c.chars,
        filePath: c.filePath,
        selected: true,
        status: 'queued',
        statusText: 'Ready',
      }));
      summaryEl.textContent = chapters.length > 0
        ? `Found ${chapters.length} sequential chapter file(s) in ${folderPath}`
        : `No files starting with "chapter" (.md/.txt) found in ${folderPath}`;
      renderList();
      await syncRenderedStatus();
    } catch (err) {
      errorEl.textContent = err instanceof Error ? err.message : String(err);
    } finally {
      scanBtn.disabled = false;
      scanBtn.textContent = 'Scan Folder';
    }
  });

  // Or browse folder directly from browser file dialog (webkitdirectory)
  browseInput.addEventListener('change', async () => {
    errorEl.textContent = '';
    const rawFiles = Array.from(browseInput.files ?? [])
      .filter((f) => /^chapter/i.test(f.name) && /\.(md|txt)$/i.test(f.name))
      .sort((a, b) => {
        const diff = extractChapterNumber(a.name, 999999) - extractChapterNumber(b.name, 999999);
        return diff !== 0 ? diff : a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
      });
    if (rawFiles.length === 0) {
      errorEl.textContent = 'No .md or .txt files starting with "chapter" found in that folder.';
      return;
    }
    const relPath = (rawFiles[0] as File & { webkitRelativePath?: string }).webkitRelativePath || '';
    const folderName = relPath.split('/')[0] || 'My Book';
    if (!seriesInput.value.trim()) {
      seriesInput.value = folderName.replace(/[_-]+/g, ' ');
    }
    chapters = [];
    for (let i = 0; i < rawFiles.length; i++) {
      const f = rawFiles[i];
      const text = await f.text();
      const heading = text.match(/^#\s+(.+)$/m)?.[1]?.trim();
      const title = heading || f.name.replace(/\.(md|txt)$/i, '').replace(/[_-]+/g, ' ');
      chapters.push({
        id: `ch-${i + 1}`,
        chapterNumber: extractChapterNumber(f.name, i + 1),
        name: f.name,
        title,
        chars: text.length,
        fileObj: f,
        selected: true,
        status: 'queued',
        statusText: 'Ready',
      });
    }
    summaryEl.textContent = `Loaded ${chapters.length} sequential chapter file(s) from "${folderName}"`;
    browseInput.value = '';
    renderList();
    await syncRenderedStatus();
  });

  seriesInput.addEventListener('change', () => {
    if (!running && chapters.length > 0) void syncRenderedStatus();
  });

  stopBtn.addEventListener('click', () => {
    stopBtn.disabled = true;
    stopBtn.textContent = 'Stopping…';
    if (activeJobId) void cancelStudioJob(activeJobId);
  });

  // 🚀 GO — Submit entire batch to the server (/api/jobs/book-drop) so you can even close the browser!
  goBtn.addEventListener('click', async () => {
    const queue = chapters.filter((c) => c.selected);
    if (queue.length === 0 || running) return;

    errorEl.textContent = '';
    running = true;
    activeJobId = null;
    stopBtn.hidden = false;
    stopBtn.disabled = false;
    stopBtn.textContent = 'Stop Batch';
    closeBtn.disabled = true;
    renderList();

    const seriesTitle = seriesInput.value.trim() || 'Book Drop Series';
    const mode = modeSelect.value === 'tiktok_hook' ? 'tiktok_hook' : 'episode';
    const engine = engineSelect.value as ComfyStyleMode;
    const format = RENDER_FORMATS.find((f) => f.id === formatSelect.value) ?? RENDER_FORMATS[0];
    const ctaUrl = ctaInput.value.trim() || 'Available on Kindle Unlimited';
    const captionsEnabled = captionsCheck.checked;

    let coverDataUrl = '';
    const coverFile = coverInput.files?.[0];
    if (coverFile) {
      coverDataUrl = await new Promise<string>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ''));
        reader.onerror = () => resolve('');
        reader.readAsDataURL(coverFile);
      });
    }

    try {
      // Read browser-picked File contents upfront (disk filePath chapters are read by the server)
      const payloadChapters = await Promise.all(queue.map(async (ch) => ({
        id: ch.id,
        chapterNumber: ch.chapterNumber,
        title: ch.title,
        projectName: ch.projectName,
        filePath: ch.filePath,
        text: ch.fileObj ? await ch.fileObj.text() : undefined,
      })));

      const startRes = await fetch('/api/jobs/book-drop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          seriesTitle,
          mode,
          engine,
          format,
          captionsEnabled,
          litrpg: Boolean(litrpgCheck?.checked),
          reuseScript: Boolean(reuseScriptCheck?.checked),
          animateDialogue: Boolean(animDialogueCheck?.checked),
          animateActions: Boolean(animActionsCheck?.checked),
          ctaUrl,
          coverDataUrl,
          chapters: payloadChapters,
        }),
      });
      const startData = (await startRes.json()) as { jobId?: string; error?: string };
      if (!startRes.ok || !startData.jobId) {
        throw new Error(startData.error ?? `Failed to start batch job (HTTP ${startRes.status})`);
      }
      activeJobId = startData.jobId;
      const byId = new Map(queue.map((c) => [c.id, c]));

      const finalJob = await pollStudioJob(activeJobId, (job) => {
        progressBar.style.width = `${job.pct}%`;
        summaryEl.textContent = job.statusText;
        hooks.onStatus(`Book Drop: ${job.statusText}`);
        for (const r of job.chapters) {
          const ch = byId.get(r.id);
          if (!ch) continue;
          ch.status = r.state;
          ch.statusText = r.statusText;
          if (r.mp4Url) ch.mp4Url = r.mp4Url;
          if (r.projectName) ch.projectName = r.projectName;
        }
        renderList();
      }, 800);

      progressBar.style.width = `${finalJob.pct}%`;
      summaryEl.textContent = finalJob.statusText;
      await hooks.onProjectsUpdated();
    } catch (err) {
      errorEl.textContent = err instanceof Error ? err.message : String(err);
    } finally {
      running = false;
      activeJobId = null;
      stopBtn.hidden = true;
      closeBtn.disabled = false;
      renderList();
    }
  });
}
