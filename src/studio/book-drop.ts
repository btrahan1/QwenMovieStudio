/**
 * Book Drop — Whole-Book Folder Batch Pipeline.
 *
 * Point to a folder of chapter .md / .txt files (either by pasting a local folder
 * path OR via browser folder picker), verify/tweak defaults (WebToon Fast,
 * 16:9 Widescreen 720p Fast YouTube, Animated Episode ~90s, Locked Series Cast Bible),
 * and hit GO to adapt, voice, and render every chapter sequentially!
 */
import { buildTimeline, prefetchScreenplayTts, type Screenplay } from './timeline';
import { RENDER_FORMATS } from './render-client';
import { renderWithComfyUI, type ComfyStyleMode } from './comfy-render';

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
  let cancelRequested = false;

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
      if (!seriesInput.value.trim() && data.bookName) seriesInput.value = data.bookName;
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
    cancelRequested = true;
    stopBtn.disabled = true;
    stopBtn.textContent = 'Stopping…';
    void fetch('/api/comfy/interrupt', { method: 'POST' }).catch(() => undefined);
  });

  // 🚀 GO — Process every checked chapter sequentially!
  goBtn.addEventListener('click', async () => {
    const queue = chapters.filter((c) => c.selected);
    if (queue.length === 0 || running) return;

    errorEl.textContent = '';
    running = true;
    cancelRequested = false;
    stopBtn.hidden = false;
    stopBtn.disabled = false;
    stopBtn.textContent = 'Stop Batch';
    closeBtn.disabled = true;
    renderList();

    const seriesTitle = seriesInput.value.trim() || 'Book Drop Series';
    const seriesSlug = slugify(seriesTitle);
    const mode = modeSelect.value === 'tiktok_hook' ? 'tiktok_hook' : 'episode';
    const engine = engineSelect.value as ComfyStyleMode;
    const format = RENDER_FORMATS.find((f) => f.id === formatSelect.value) ?? RENDER_FORMATS[0];
    const ctaUrl = ctaInput.value.trim() || 'Available on Kindle Unlimited';
    const captionsEnabled = captionsCheck.checked;

    // Optional shared book cover for every chapter's CTA end-card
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

    let completed = 0;
    try {
      for (let i = 0; i < queue.length; i++) {
        const ch = queue[i];
        if (cancelRequested) {
          ch.status = 'cancelled';
          ch.statusText = 'Cancelled';
          renderList();
          continue;
        }

        const basePct = (i / queue.length) * 100;
        const slicePct = 100 / queue.length;
        const setChapterStatus = (txt: string, subPct: number) => {
          ch.statusText = txt;
          progressBar.style.width = `${Math.min(100, Math.round(basePct + (subPct / 100) * slicePct))}%`;
          summaryEl.textContent = `Chapter ${i + 1} / ${queue.length} (${ch.name}): ${txt}`;
          hooks.onStatus(`Book Drop [${i + 1}/${queue.length}] ${ch.name}: ${txt}`);
          renderList();
        };

        ch.status = 'running';
        try {
          const numPrefix = String(ch.chapterNumber).padStart(2, '0');
          const defaultProjName = ch.projectName || slugify(`${seriesSlug}-ch${numPrefix}-${ch.title}`);
          let sp: Screenplay | null = null;
          let projName = defaultProjName;

          // Optional: Keep Existing Script (Re-render Video Only) — skip Qwen and reuse saved screenplay.json!
          if (reuseScriptCheck?.checked) {
            setChapterStatus('1/3 Loading saved script (keeping story & dialogue)…', 8);
            const existingRes = await fetch(`/api/projects/${encodeURIComponent(defaultProjName)}`);
            if (existingRes.ok) {
              const existingData = (await existingRes.json()) as Screenplay & { screenplay?: Screenplay };
              const loaded = existingData.screenplay ?? (Array.isArray(existingData.scenes) ? existingData : null);
              if (loaded) {
                sp = loaded;
                // Keep seriesSlug linked so Flux Redux Reference Portraits are reused
                if (!sp.seriesSlug && seriesSlug) sp.seriesSlug = seriesSlug;
              }
            }
          }

          if (!sp) {
            // 1. Read chapter markdown text
            setChapterStatus('Reading chapter…', 2);
            let excerpt = '';
            if (ch.fileObj) {
              excerpt = await ch.fileObj.text();
            } else if (ch.filePath) {
              const rRes = await fetch('/api/book-drop/read', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ filePath: ch.filePath }),
              });
              const rData = (await rRes.json()) as { text?: string; error?: string };
              if (!rRes.ok || !rData.text) throw new Error(rData.error ?? 'Failed to read chapter');
              excerpt = rData.text;
            }
            // Trim safely to 14,500 chars if a chapter is huge
            if (excerpt.length > 14500) excerpt = excerpt.slice(0, 14500);

            // 2. Adapt chapter into screenplay via local Qwen (using locked Series Cast Bible!)
            setChapterStatus('1/3 Adapting script via Qwen (locked Series Bible)…', 10);
            const llmRes = await fetch('/api/llm/book-to-skit', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                excerpt,
                bookTitle: `${seriesTitle} — ${ch.title}`,
                seriesSlug,
                mode,
                ctaUrl,
                coverDataUrl,
                litrpg: Boolean(litrpgCheck?.checked),
              }),
            });
            const llmData = (await llmRes.json()) as {
              screenplay?: Screenplay;
              suggestedProjectName?: string;
              error?: string;
            };
            if (!llmRes.ok || !llmData.screenplay) {
              throw new Error(llmData.error ?? `Script generation failed (HTTP ${llmRes.status})`);
            }
            if (cancelRequested) {
              ch.status = 'cancelled';
              ch.statusText = 'Cancelled';
              renderList();
              break;
            }

            sp = llmData.screenplay;
            projName = slugify(`${seriesSlug}-ch${numPrefix}-${ch.title}`);
            ch.projectName = projName;

            // Save screenplay to projects/<projName>/screenplay.json
            const saveRes = await fetch(`/api/projects/${encodeURIComponent(projName)}`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(sp),
            });
            if (!saveRes.ok) throw new Error(`Failed to save project "${projName}"`);
          } else {
            ch.projectName = projName;
          }

          // 3. Synthesize Kokoro TTS voices & build timeline
          setChapterStatus('2/3 Synthesizing Kokoro voices…', 25);
          const ttsMap = await prefetchScreenplayTts(sp, (p) => {
            const pct = 25 + Math.round((p.done / Math.max(1, p.total)) * 15);
            setChapterStatus(`2/3 Voices ${p.done}/${p.total}…`, pct);
          });
          if (cancelRequested) {
            ch.status = 'cancelled';
            ch.statusText = 'Cancelled';
            renderList();
            break;
          }

          const timeline = buildTimeline(sp, ttsMap);
          const audioClips: Array<{ wavPath: string; startSec: number }> = [];
          for (const beat of timeline.beats) {
            if (beat.type === 'line' && beat.tts) {
              audioClips.push({ wavPath: beat.tts.wavUrl.replace(/^\//, ''), startSec: beat.start });
            } else if (beat.type === 'sfx' && beat.name) {
              audioClips.push({ wavPath: `cache/sfx/${beat.name}.wav`, startSec: beat.start });
            }
          }

          // 4. Render ComfyUI WebToon/Photo MP4 headlessly
          setChapterStatus('3/3 Rendering ComfyUI MP4…', 42);
          const result = await renderWithComfyUI({
            mode: engine,
            screenplay: sp,
            timeline,
            projectName: projName,
            format,
            captionsEnabled,
            audioClips,
            suppressModals: true,
            shouldCancel: () => cancelRequested,
            onProgress: (msg, pct) => {
              setChapterStatus(`3/3 ${msg}`, 42 + Math.round((pct / 100) * 56));
            },
          });

          if (!result) {
            ch.status = 'cancelled';
            ch.statusText = 'Cancelled';
          } else {
            ch.status = 'done';
            ch.mp4Url = result.mp4Url;
            ch.statusText = `✅ Done (${(result.sizeBytes / 1024 / 1024).toFixed(1)} MB)`;
            completed++;
          }
          renderList();
        } catch (err) {
          ch.status = 'error';
          ch.statusText = `❌ ${err instanceof Error ? err.message : String(err)}`;
          renderList();
        }
      }

      progressBar.style.width = cancelRequested ? progressBar.style.width : '100%';
      summaryEl.textContent = cancelRequested
        ? `Batch stopped — ${completed} / ${queue.length} chapters rendered.`
        : `🎉 Book Drop complete! ${completed} / ${queue.length} chapters rendered to MP4!`;
      await hooks.onProjectsUpdated();
    } finally {
      running = false;
      stopBtn.hidden = true;
      closeBtn.disabled = false;
      renderList();
    }
  });
}
