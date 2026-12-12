/**
 * Showrunner ("🪄 New AI Series" — Prompt -> Book -> BartFlix).
 *
 * Step 1: Enter a mashup prompt + notes + chapter count -> Pitch Cast Bible & Outline.
 * Step 2: Review the locked cast, voices & episode guide -> Greenlight!
 *         Writes Chapter_01.md..Chapter_NN.md to C:\Projects\Books\<Title>\manuscript\
 *         AND (optionally) adapts + voices + renders each chapter straight into BartFlix!
 */
import { RENDER_FORMATS } from './render-client';
import { type ComfyStyleMode } from './comfy-render';
import { cancelStudioJob, pollStudioJob } from './job-poller';

interface PitchCast {
  id: string;
  name: string;
  voice: string;
  identity: string;
  defaultOutfit?: string;
  seed: number;
  isNarrator?: boolean;
}

interface PitchChapter {
  number: number;
  title: string;
  summary: string;
  keyScene: string;
  cliffhanger: string;
}

interface SeasonPitch {
  title: string;
  slug: string;
  bookDir: string;
  logline: string;
  visualStyle: string;
  cast: PitchCast[];
  chapters: PitchChapter[];
}

export interface ShowrunnerHooks {
  onProjectsUpdated: () => Promise<void>;
  onStatus: (msg: string) => void;
}

function slugify(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 42) || 'episode';
}

const STARTER_PROMPTS: Record<string, { prompt: string; notes: string }> = {
  rocky: {
    prompt: 'A 10-chapter story derived from the plot and characters of Rocky I, in the style of Quentin Tarantino, with inspiration from The Terminator. A washed-up cybernetic club boxer in a neon 2049 Philadelphia gets a freak title shot against an unstoppable chrome heavyweight champion.',
    notes: 'Razor-sharp Tarantino diner banter, darkly funny, gritty neon synth atmosphere, underdog heart, unforgettable training montage and title fight.',
  },
  drizzit: {
    prompt: 'A 10-chapter comedy fantasy series in the vein of The Dark Elf trilogy, called "What\'s a Drizzit?" — a melodramatic dual-scimitar underground dark elf who takes himself way too seriously while his sarcastic magical panther and oblivious surface villagers constantly ruin his epic monologues.',
    notes: 'Fast-paced LitRPG/fantasy comedy, running gags, misunderstood hero energy, deadpan humor, snappy dialogue.',
  },
  taco: {
    prompt: 'A 10-chapter sci-fi comedy series where a retired grizzled space marine opens a fusion taco truck on Level 3 of an active fantasy dungeon and accidentally becomes the most feared faction leader in the realm.',
    notes: 'Cozy meets absurd action comedy, colorful monster regulars, glowing blue LitRPG system notifications for cooking skills.',
  },
};

export function initShowrunner(hooks: ShowrunnerHooks): void {
  const openBtn = document.getElementById('showrunner-btn') as HTMLButtonElement | null;
  const modal = document.getElementById('sr-modal');
  if (!openBtn || !modal) return;

  const promptEl = document.getElementById('sr-prompt') as HTMLTextAreaElement;
  const notesEl = document.getElementById('sr-notes') as HTMLTextAreaElement;
  const chaptersInput = document.getElementById('sr-chapters') as HTMLInputElement;
  const wordsInput = document.getElementById('sr-words') as HTMLInputElement;
  const engineSelect = document.getElementById('sr-engine') as HTMLSelectElement;
  const formatSelect = document.getElementById('sr-format') as HTMLSelectElement;
  const litrpgCheck = document.getElementById('sr-litrpg') as HTMLInputElement | null;
  const pitchBtn = document.getElementById('sr-pitch-btn') as HTMLButtonElement;
  const pitchArea = document.getElementById('sr-pitch-preview') as HTMLDivElement;
  const pitchTitleEl = document.getElementById('sr-pitch-title') as HTMLInputElement;
  const pitchLoglineEl = document.getElementById('sr-pitch-logline') as HTMLDivElement;
  const pitchCastEl = document.getElementById('sr-pitch-cast') as HTMLDivElement;
  const pitchListEl = document.getElementById('sr-pitch-chapters') as HTMLDivElement;
  const progressBar = document.getElementById('sr-progress-bar') as HTMLDivElement;
  const pctLabel = document.getElementById('sr-pct-label') as HTMLSpanElement | null;
  const elapsedLabel = document.getElementById('sr-elapsed-label') as HTMLSpanElement | null;
  const summaryEl = document.getElementById('sr-summary') as HTMLDivElement;
  const errorEl = document.getElementById('sr-error') as HTMLDivElement;
  const goRenderBtn = document.getElementById('sr-go-render') as HTMLButtonElement;
  const goBookOnlyBtn = document.getElementById('sr-go-book') as HTMLButtonElement;
  const stopBtn = document.getElementById('sr-stop-btn') as HTMLButtonElement;
  const closeBtn = document.getElementById('sr-close-btn') as HTMLButtonElement;

  let currentPitch: SeasonPitch | null = null;
  let running = false;
  let activeJobId: string | null = null;
  const rowStatus = new Map<number, { text: string; pct: number; color?: string; mp4Url?: string }>();

  function formatElapsed(startedAtIso?: string): string {
    if (!startedAtIso) return '';
    const sec = Math.max(0, Math.floor((Date.now() - new Date(startedAtIso).getTime()) / 1000));
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return m > 0 ? `${m}m ${String(s).padStart(2, '0')}s elapsed` : `${s}s elapsed`;
  }

  // Starter preset chips
  modal.querySelectorAll<HTMLButtonElement>('[data-sr-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.srPreset ?? '';
      const p = STARTER_PROMPTS[key];
      if (!p) return;
      promptEl.value = p.prompt;
      notesEl.value = p.notes;
    });
  });

  function renderPitchPreview(): void {
    if (!currentPitch) {
      pitchArea.hidden = true;
      goRenderBtn.disabled = true;
      goBookOnlyBtn.disabled = true;
      return;
    }
    pitchArea.hidden = false;
    pitchTitleEl.value = currentPitch.title;
    pitchLoglineEl.textContent = `${currentPitch.logline}  ·  Saved to: ${currentPitch.bookDir}`;

    pitchCastEl.innerHTML = currentPitch.cast
      .map((c) => `<span style="display:inline-block; background:#1c2333; border:1px solid #313b52; border-radius:6px; padding:3px 8px; margin:2px 4px 2px 0; font-size:11px;"><b>${c.name}</b> <span style="color:#7dd3fc;">[${c.voice}]</span></span>`)
      .join('');

    pitchListEl.innerHTML = '';
    for (const ch of currentPitch.chapters) {
      const st = rowStatus.get(ch.number);
      const row = document.createElement('div');
      row.style.cssText = 'display:flex; align-items:flex-start; justify-content:space-between; gap:8px; padding:7px 9px; border-bottom:1px solid var(--border); font-size:12px;';
      const left = document.createElement('div');
      left.style.cssText = 'flex:1; min-width:0;';
      left.innerHTML = `<div style="display:flex; justify-content:space-between; gap:6px; font-weight:700;"><span>Ch ${ch.number}: ${ch.title}</span>${st ? `<span style="color:${st.color ?? '#38bdf8'}; font-size:11px;">${st.pct}%</span>` : ''}</div>`
        + `<div style="font-size:11px; color:var(--muted); margin-top:2px;">${ch.summary}</div>`
        + (st
          ? `<div style="width:100%; height:5px; background:#0f172a; border-radius:3px; overflow:hidden; margin-top:5px;"><div style="height:100%; width:${st.pct}%; background:${st.color ?? '#38bdf8'}; transition:width 0.25s;"></div></div>`
            + `<div style="font-size:11px; margin-top:3px; font-weight:600; color:${st.color ?? '#38bdf8'};">${st.text}</div>`
          : '');
      row.appendChild(left);
      if (st?.mp4Url) {
        const a = document.createElement('a');
        a.href = st.mp4Url;
        a.target = '_blank';
        a.textContent = '▶ MP4';
        a.style.cssText = 'flex:0 0 auto; font-size:11px; padding:4px 8px; background:#1e3a5f; color:#7dd3fc; border-radius:5px; text-decoration:none; font-weight:700;';
        row.appendChild(a);
      }
      pitchListEl.appendChild(row);
    }

    goRenderBtn.disabled = running;
    goBookOnlyBtn.disabled = running;
  }

  async function attachToJob(jobId: string, titleForStatus: string): Promise<void> {
    running = true;
    activeJobId = jobId;
    pitchBtn.disabled = true;
    stopBtn.hidden = false;
    stopBtn.disabled = false;
    stopBtn.textContent = 'Stop';
    renderPitchPreview();
    try {
      const finalJob = await pollStudioJob(jobId, (job) => {
        progressBar.style.width = `${job.pct}%`;
        const doneCount = job.chapters.filter((c) => c.state === 'done').length;
        if (pctLabel) pctLabel.textContent = `${job.pct}%  ·  ${doneCount} / ${job.chapters.length} chapters done`;
        if (elapsedLabel) elapsedLabel.textContent = formatElapsed(job.startedAt);
        summaryEl.textContent = job.statusText;
        hooks.onStatus(`AI Series "${titleForStatus}": ${job.statusText}`);
        for (const r of job.chapters) {
          const color = r.state === 'done'
            ? '#4caf7d'
            : r.state === 'error'
              ? '#ff7b7b'
              : r.state === 'cancelled'
                ? '#94a3b8'
                : '#38bdf8';
          rowStatus.set(r.chapterNumber, { text: r.statusText, pct: r.pct ?? 0, color, mp4Url: r.mp4Url });
        }
        renderPitchPreview();
      }, 800);

      progressBar.style.width = `${finalJob.pct}%`;
      const doneCount = finalJob.chapters.filter((c) => c.state === 'done').length;
      if (pctLabel) pctLabel.textContent = `${finalJob.pct}%  ·  ${doneCount} / ${finalJob.chapters.length} chapters done`;
      if (elapsedLabel) elapsedLabel.textContent = formatElapsed(finalJob.startedAt);
      summaryEl.textContent = finalJob.statusText;
      await hooks.onProjectsUpdated();
    } finally {
      running = false;
      activeJobId = null;
      pitchBtn.disabled = false;
      stopBtn.hidden = true;
      renderPitchPreview();
    }
  }

  openBtn.addEventListener('click', () => {
    errorEl.textContent = '';
    modal.hidden = false;
    // Auto-reattach if a showrunner job is already running on the server!
    if (!running) {
      void fetch('/api/jobs').then((r) => r.json()).then((d: { jobs?: Array<{ id: string; kind: string; state: string; title: string }> }) => {
        const live = (d.jobs ?? []).find((j) => j.kind === 'showrunner' && j.state === 'running');
        if (live && !running) void attachToJob(live.id, live.title);
      }).catch(() => undefined);
    }
  });

  closeBtn.addEventListener('click', () => {
    modal.hidden = true;
  });

  stopBtn.addEventListener('click', () => {
    stopBtn.disabled = true;
    stopBtn.textContent = 'Stopping…';
    if (activeJobId) void cancelStudioJob(activeJobId);
  });

  // Step 1: Pitch Season Bible + Chapter Outline
  pitchBtn.addEventListener('click', async () => {
    errorEl.textContent = '';
    const prompt = promptEl.value.trim();
    if (!prompt) {
      errorEl.textContent = 'Enter a story mashup / premise (or click one of the starter ideas above!).';
      return;
    }
    pitchBtn.disabled = true;
    pitchBtn.textContent = 'Pitching Cast & Outline with Qwen…';
    summaryEl.textContent = 'Designing locked Series Cast Bible & chapter-by-chapter outline…';
    try {
      const res = await fetch('/api/showrunner/pitch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt,
          notes: notesEl.value.trim(),
          numChapters: Math.max(1, Math.min(40, Number(chaptersInput.value) || 10)),
          wordsPerChapter: Math.max(400, Math.min(2500, Number(wordsInput.value) || 1000)),
        }),
      });
      const data = (await res.json()) as SeasonPitch & { error?: string };
      if (!res.ok || !data.chapters) throw new Error(data.error ?? `HTTP ${res.status}`);
      currentPitch = data;
      rowStatus.clear();
      summaryEl.textContent = `✨ Pitched "${data.title}" (${data.chapters.length} chapters, ${data.cast.length} locked cast) — review below and hit Greenlight!`;
      renderPitchPreview();
    } catch (err) {
      errorEl.textContent = err instanceof Error ? err.message : String(err);
      summaryEl.textContent = 'Pitch failed.';
    } finally {
      pitchBtn.disabled = false;
      pitchBtn.textContent = '✨ 1. Pitch Cast & Outline';
    }
  });

  // Step 2: Write chapters (+ optionally render each one straight to BartFlix!)
  async function runSeason(renderVideos: boolean): Promise<void> {
    if (!currentPitch || running) return;
    const pitch = { ...currentPitch, title: pitchTitleEl.value.trim() || currentPitch.title };
    const wordsPerChapter = Math.max(400, Math.min(2500, Number(wordsInput.value) || 1000));
    const engine = engineSelect.value as ComfyStyleMode;
    const format = RENDER_FORMATS.find((f) => f.id === formatSelect.value) ?? RENDER_FORMATS[0];

    errorEl.textContent = '';
    running = true;
    activeJobId = null;
    pitchBtn.disabled = true;
    stopBtn.hidden = false;
    stopBtn.disabled = false;
    stopBtn.textContent = 'Stop';
    closeBtn.disabled = true;
    renderPitchPreview();

    try {
      const startRes = await fetch('/api/jobs/showrunner', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pitch,
          prompt: promptEl.value.trim(),
          notes: notesEl.value.trim(),
          wordsPerChapter,
          renderVideos,
          engine,
          format,
          litrpg: Boolean(litrpgCheck?.checked),
        }),
      });
      const startData = (await startRes.json()) as { jobId?: string; error?: string };
      if (!startRes.ok || !startData.jobId) {
        throw new Error(startData.error ?? `Failed to start showrunner job (HTTP ${startRes.status})`);
      }
      await attachToJob(startData.jobId, pitch.title);
    } catch (err) {
      errorEl.textContent = err instanceof Error ? err.message : String(err);
      running = false;
      activeJobId = null;
      pitchBtn.disabled = false;
      stopBtn.hidden = true;
      renderPitchPreview();
    }
  }

  goRenderBtn.addEventListener('click', () => void runSeason(true));
  goBookOnlyBtn.addEventListener('click', () => void runSeason(false));
}
