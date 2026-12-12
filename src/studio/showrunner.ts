/**
 * Showrunner ("🪄 New AI Series" — Prompt -> Book -> BartFlix).
 *
 * Step 1: Enter a mashup prompt + notes + chapter count -> Pitch Cast Bible & Outline.
 * Step 2: Review the locked cast, voices & episode guide -> Greenlight!
 *         Writes Chapter_01.md..Chapter_NN.md to C:\Projects\Books\<Title>\manuscript\
 *         AND (optionally) adapts + voices + renders each chapter straight into BartFlix!
 */
import { buildTimeline, prefetchScreenplayTts, type Screenplay } from './timeline';
import { RENDER_FORMATS } from './render-client';
import { renderWithComfyUI, type ComfyStyleMode } from './comfy-render';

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
  const summaryEl = document.getElementById('sr-summary') as HTMLDivElement;
  const errorEl = document.getElementById('sr-error') as HTMLDivElement;
  const goRenderBtn = document.getElementById('sr-go-render') as HTMLButtonElement;
  const goBookOnlyBtn = document.getElementById('sr-go-book') as HTMLButtonElement;
  const stopBtn = document.getElementById('sr-stop-btn') as HTMLButtonElement;
  const closeBtn = document.getElementById('sr-close-btn') as HTMLButtonElement;

  let currentPitch: SeasonPitch | null = null;
  let running = false;
  let cancelRequested = false;
  const rowStatus = new Map<number, { text: string; color?: string; mp4Url?: string }>();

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
      left.innerHTML = `<div style="font-weight:700;">Ch ${ch.number}: ${ch.title}</div>`
        + `<div style="font-size:11px; color:var(--muted); margin-top:2px;">${ch.summary}</div>`
        + (st ? `<div style="font-size:11px; margin-top:3px; font-weight:600; color:${st.color ?? '#38bdf8'};">${st.text}</div>` : '');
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

  openBtn.addEventListener('click', () => {
    errorEl.textContent = '';
    modal.hidden = false;
  });

  closeBtn.addEventListener('click', () => {
    if (running) return;
    modal.hidden = true;
  });

  stopBtn.addEventListener('click', () => {
    cancelRequested = true;
    stopBtn.disabled = true;
    stopBtn.textContent = 'Stopping…';
    void fetch('/api/comfy/interrupt', { method: 'POST' }).catch(() => undefined);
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
    cancelRequested = false;
    pitchBtn.disabled = true;
    stopBtn.hidden = false;
    stopBtn.disabled = false;
    stopBtn.textContent = 'Stop';
    closeBtn.disabled = true;
    renderPitchPreview();

    const recaps: string[] = [];
    let finished = 0;

    try {
      for (let i = 0; i < pitch.chapters.length; i++) {
        const ch = pitch.chapters[i];
        if (cancelRequested) {
          rowStatus.set(ch.number, { text: 'Cancelled', color: '#94a3b8' });
          renderPitchPreview();
          continue;
        }

        const basePct = (i / pitch.chapters.length) * 100;
        const slicePct = 100 / pitch.chapters.length;
        const setChProgress = (text: string, subPct: number, color = '#38bdf8', mp4Url?: string) => {
          rowStatus.set(ch.number, { text, color, mp4Url });
          progressBar.style.width = `${Math.min(100, Math.round(basePct + (subPct / 100) * slicePct))}%`;
          summaryEl.textContent = `[Ch ${ch.number}/${pitch.chapters.length}] ${ch.title}: ${text}`;
          hooks.onStatus(`AI Series "${pitch.title}" [Ch ${ch.number}/${pitch.chapters.length}]: ${text}`);
          renderPitchPreview();
        };

        try {
          // 1. Write Chapter_XX.md to C:\Projects\Books\<Title>\manuscript\
          setChProgress('1/4 Writing chapter prose via Qwen…', 10);
          // Recap of chapters BEFORE this one (captured before we push this chapter's recap)
          const priorRecap = recaps.slice(-4).join('\n');
          const wRes = await fetch('/api/showrunner/write-chapter', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              title: pitch.title,
              bookDir: pitch.bookDir,
              logline: pitch.logline,
              prompt: promptEl.value.trim(),
              notes: notesEl.value.trim(),
              cast: pitch.cast,
              chapter: ch,
              previousSummary: priorRecap,
              wordsPerChapter,
            }),
          });
          const wData = (await wRes.json()) as { text?: string; fileName?: string; recap?: string; error?: string };
          if (!wRes.ok || !wData.text) throw new Error(wData.error ?? `Chapter write failed (HTTP ${wRes.status})`);
          if (wData.recap) recaps.push(wData.recap);

          if (!renderVideos) {
            finished++;
            setChProgress(`✅ Wrote ${wData.fileName} (${(wData.text.length / 1000).toFixed(1)}k chars)`, 100, '#4caf7d');
            continue;
          }
          if (cancelRequested) break;

          // 2. Adapt chapter to screenplay using our locked Series Cast Bible!
          setChProgress('2/4 Adapting chapter into WebToon script…', 32);
          const llmRes = await fetch('/api/llm/book-to-skit', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              excerpt: wData.text.slice(0, 14500),
              bookTitle: `${pitch.title} — Chapter ${ch.number}: ${ch.title}`,
              seriesSlug: pitch.slug,
              mode: 'episode',
              ctaUrl: `Original Series on BartFlix`,
              litrpg: Boolean(litrpgCheck?.checked),
              // Story context so the adapter knows what this chapter is FOR (not just its raw prose)
              storyContext: {
                logline: pitch.logline,
                chapterNumber: ch.number,
                totalChapters: pitch.chapters.length,
                chapterTitle: ch.title,
                summary: ch.summary,
                keyScene: ch.keyScene,
                cliffhanger: ch.cliffhanger,
                previously: priorRecap,
              },
            }),
          });
          const llmData = (await llmRes.json()) as { screenplay?: Screenplay; error?: string };
          if (!llmRes.ok || !llmData.screenplay) throw new Error(llmData.error ?? 'Script adaptation failed');
          if (cancelRequested) break;

          const sp = llmData.screenplay;
          const projName = slugify(`${pitch.slug}-ch${String(ch.number).padStart(2, '0')}-${ch.title}`);
          const saveRes = await fetch(`/api/projects/${encodeURIComponent(projName)}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(sp),
          });
          if (!saveRes.ok) throw new Error(`Failed to save project ${projName}`);

          // 3. Kokoro TTS voices
          setChProgress('3/4 Synthesizing Kokoro voices…', 48);
          const ttsMap = await prefetchScreenplayTts(sp, (p) => {
            setChProgress(`3/4 Voices ${p.done}/${p.total}…`, 48 + Math.round((p.done / Math.max(1, p.total)) * 12));
          });
          if (cancelRequested) break;

          const timeline = buildTimeline(sp, ttsMap);
          const audioClips: Array<{ wavPath: string; startSec: number }> = [];
          for (const beat of timeline.beats) {
            if (beat.type === 'line' && beat.tts) {
              audioClips.push({ wavPath: beat.tts.wavUrl.replace(/^\//, ''), startSec: beat.start });
            } else if (beat.type === 'sfx' && beat.name) {
              audioClips.push({ wavPath: `cache/sfx/${beat.name}.wav`, startSec: beat.start });
            }
          }

          // 4. Render WebToon / Photorealistic MP4 straight into BartFlix!
          setChProgress('4/4 Rendering ComfyUI MP4 for BartFlix…', 62);
          const result = await renderWithComfyUI({
            mode: engine,
            screenplay: sp,
            timeline,
            projectName: projName,
            format,
            captionsEnabled: true,
            audioClips,
            suppressModals: true,
            shouldCancel: () => cancelRequested,
            onProgress: (msg, pct) => {
              setChProgress(`4/4 ${msg}`, 62 + Math.round((pct / 100) * 36));
            },
          });

          if (!result) {
            setChProgress('Cancelled', 100, '#94a3b8');
          } else {
            finished++;
            setChProgress(
              `✅ Live on BartFlix! (${(result.sizeBytes / 1024 / 1024).toFixed(1)} MB)`,
              100,
              '#4caf7d',
              result.mp4Url
            );
          }
        } catch (err) {
          setChProgress(`❌ ${err instanceof Error ? err.message : String(err)}`, 100, '#ff7b7b');
        }
      }

      progressBar.style.width = cancelRequested ? progressBar.style.width : '100%';
      summaryEl.textContent = cancelRequested
        ? `Stopped — ${finished} / ${pitch.chapters.length} chapters completed.`
        : renderVideos
          ? `🍿 Season complete! ${finished} / ${pitch.chapters.length} episodes live on BartFlix (and book saved in ${pitch.bookDir})!`
          : `📖 Book complete! ${finished} / ${pitch.chapters.length} chapters saved in ${pitch.bookDir}\\manuscript\\`;
      await hooks.onProjectsUpdated();
    } finally {
      running = false;
      pitchBtn.disabled = false;
      stopBtn.hidden = true;
      closeBtn.disabled = false;
      renderPitchPreview();
    }
  }

  goRenderBtn.addEventListener('click', () => void runSeason(true));
  goBookOnlyBtn.addEventListener('click', () => void runSeason(false));
}
