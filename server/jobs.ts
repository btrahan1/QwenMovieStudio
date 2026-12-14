/**
 * Unified Server-Side Background Job Runner for QwenMovieStudio.
 *
 * Runs Single Episode Renders, Book Drop Batches, and New AI Series Showrunner
 * jobs completely on the server — zero browser tab required! You can close the
 * browser, reopen it later, or monitor progress from your phone.
 *
 * Endpoints (mounted at /api/jobs):
 *   GET  /                    -> list active & recent jobs
 *   GET  /:id                 -> detailed status + per-chapter progress
 *   POST /:id/cancel          -> cancel running job + interrupt ComfyUI
 *   POST /render-episode      -> render a single screenplay/project on the server
 *   POST /book-drop           -> run a multi-chapter Book Drop batch on the server
 *   POST /showrunner          -> write + adapt + render an entire AI Series on the server
 */
import { Router } from 'express';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  renderComfyEpisodeServer,
  SERVER_RENDER_FORMATS,
  type ServerComfyMode,
  type ServerRenderFormat,
  type ServerScreenplay,
} from './comfy-pipeline.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const PROJECTS_DIR = join(ROOT, 'projects');
const COMFY_URL = process.env.COMFY_URL ?? 'http://127.0.0.1:8188';
const LLM_URL = (process.env.LLM_URL ?? 'http://127.0.0.1:8081').replace(/\/+$/, '');
const LLM_MODEL = process.env.LLM_MODEL ?? 'qwen4-35b-a3b';
const LLM_API_KEY = process.env.LLM_API_KEY ?? '';

/** Fast (~0.5s) 2-sentence chapter summary so Book Drop carries "Previously on..." continuity forward. */
async function summarizeChapterQuick(chNum: number, title: string, text: string): Promise<string> {
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (LLM_API_KEY) headers.Authorization = `Bearer ${LLM_API_KEY}`;
    const res = await fetch(`${LLM_URL}/v1/chat/completions`, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({
        model: LLM_MODEL,
        temperature: 0.2,
        max_tokens: 140,
        chat_template_kwargs: { enable_thinking: false },
        messages: [
          { role: 'system', content: 'Summarize what happened in this chapter in 2 crisp, concrete sentences for episode continuity. Plain text only.' },
          { role: 'user', content: text.slice(0, 6000) },
        ],
      }),
    });
    if (!res.ok) return '';
    const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const summary = data.choices?.[0]?.message?.content?.trim() ?? '';
    return summary ? `Ch ${chNum} (${title}): ${summary}` : '';
  } catch {
    return '';
  }
}

export type JobKind = 'episode' | 'book_drop' | 'showrunner';
export type JobState = 'running' | 'done' | 'error' | 'cancelled';

export interface JobChapterStatus {
  id: string;
  chapterNumber: number;
  title: string;
  state: 'queued' | 'running' | 'done' | 'error' | 'cancelled';
  statusText: string;
  pct: number;
  projectName?: string;
  mp4Url?: string;
  sizeBytes?: number;
  encodeSec?: number;
}

export interface StudioJob {
  id: string;
  kind: JobKind;
  title: string;
  state: JobState;
  pct: number;
  statusText: string;
  error?: string;
  startedAt: string;
  finishedAt?: string;
  cancelled: boolean;
  chapters: JobChapterStatus[];
  result?: { mp4Url: string; filePath: string; sizeBytes: number; encodeSec: number };
}

const jobs = new Map<string, StudioJob>();
let jobSeq = 0;

function slugify(raw: string, maxLen = 64): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/g, '') || 'chapter';
}

function makeChapterProjectName(seriesSlug: string, chapterNum: number, chapterTitle: string): string {
  const sPart = slugify(seriesSlug, 28);
  const numPart = String(chapterNum).padStart(2, '0');
  const tPart = slugify(chapterTitle, 24);
  return `${sPart}-ch${numPart}-${tPart}`;
}

function resolveFormat(raw: unknown): ServerRenderFormat {
  if (typeof raw === 'string' && SERVER_RENDER_FORMATS[raw]) {
    return SERVER_RENDER_FORMATS[raw];
  }
  if (raw && typeof raw === 'object') {
    const o = raw as Record<string, unknown>;
    const w = Number(o.width);
    const h = Number(o.height);
    const fps = Number(o.fps) || 30;
    if (w >= 256 && h >= 256) {
      return { id: String(o.id ?? 'custom'), width: w, height: h, fps };
    }
  }
  return SERVER_RENDER_FORMATS.fast720;
}

function resolveMode(raw: unknown): ServerComfyMode {
  if (raw === 'comfy_photo' || raw === 'comfy_webtoon' || raw === 'comfy_talk_photo' || raw === 'comfy_talk_webtoon') {
    return raw;
  }
  return 'comfy_webtoon';
}

function newJob(kind: JobKind, title: string, chapters: JobChapterStatus[]): StudioJob {
  const id = `j${Date.now().toString(36)}${(jobSeq++).toString(36)}`;
  const job: StudioJob = {
    id,
    kind,
    title,
    state: 'running',
    pct: 0,
    statusText: 'Starting…',
    startedAt: new Date().toISOString(),
    cancelled: false,
    chapters,
  };
  jobs.set(id, job);
  // Keep at most 30 recent jobs in memory
  if (jobs.size > 30) {
    const oldestKey = jobs.keys().next().value;
    if (oldestKey && jobs.get(oldestKey)?.state !== 'running') {
      jobs.delete(oldestKey);
    }
  }
  return job;
}

async function saveScreenplayToDisk(projectName: string, sp: ServerScreenplay): Promise<void> {
  const dir = join(PROJECTS_DIR, projectName);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'screenplay.json'), JSON.stringify(sp, null, 2), 'utf8');
}

async function loadScreenplayFromDisk(projectName: string): Promise<ServerScreenplay | null> {
  const p = join(PROJECTS_DIR, projectName, 'screenplay.json');
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(await readFile(p, 'utf8')) as ServerScreenplay;
  } catch {
    return null;
  }
}

export function createJobsRouter(getServerPort: () => number): Router {
  const router = Router();

  router.get('/', (_req, res) => {
    const list = [...jobs.values()].reverse().map((j) => ({
      id: j.id,
      kind: j.kind,
      title: j.title,
      state: j.state,
      pct: j.pct,
      statusText: j.statusText,
      startedAt: j.startedAt,
      finishedAt: j.finishedAt,
      chaptersTotal: j.chapters.length,
      chaptersDone: j.chapters.filter((c) => c.state === 'done').length,
    }));
    res.json({ jobs: list });
  });

  router.get('/:id', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) {
      res.status(404).json({ error: 'Unknown job id' });
      return;
    }
    res.json(job);
  });

  router.post('/:id/cancel', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) {
      res.status(404).json({ error: 'Unknown job id' });
      return;
    }
    job.cancelled = true;
    job.statusText = 'Cancelling…';
    void fetch(`${COMFY_URL}/interrupt`, { method: 'POST', signal: AbortSignal.timeout(2000) }).catch(() => undefined);
    res.json({ ok: true });
  });

  // ---- 1. Single Episode Server Render ----
  router.post('/render-episode', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const projectName = typeof body.projectName === 'string' ? body.projectName.trim() : '';
    const mode = resolveMode(body.mode);
    const format = resolveFormat(body.format);
    const captionsEnabled = body.captionsEnabled !== false;
    const animateDialogue = body.animateDialogue === true;
    const animateActions = body.animateActions === true;
    const fastSonic = body.fastSonic !== false;
    let sp = (body.screenplay && typeof body.screenplay === 'object')
      ? (body.screenplay as ServerScreenplay)
      : null;

    if (!projectName) {
      res.status(400).json({ error: 'projectName is required' });
      return;
    }
    if (!sp) {
      sp = await loadScreenplayFromDisk(projectName);
    }
    if (!sp) {
      res.status(404).json({ error: `Saved screenplay not found for project "${projectName}"` });
      return;
    }

    const chRow: JobChapterStatus = {
      id: projectName,
      chapterNumber: 1,
      title: sp.title || projectName,
      state: 'running',
      statusText: 'Starting server render…',
      pct: 0,
      projectName,
    };
    const job = newJob('episode', sp.title || projectName, [chRow]);
    res.json({ jobId: job.id });

    // Run asynchronously on the server!
    void (async () => {
      try {
        const result = await renderComfyEpisodeServer({
          mode,
          screenplay: sp,
          projectName,
          format,
          captionsEnabled,
          animateDialogue,
          animateActions,
          fastSonic,
          serverPort: getServerPort(),
          shouldCancel: () => job.cancelled,
          onProgress: (status, pct) => {
            job.statusText = status;
            job.pct = pct;
            chRow.statusText = status;
            chRow.pct = pct;
          },
        });
        job.state = 'done';
        job.pct = 100;
        job.statusText = `Done (${(result.sizeBytes / 1024 / 1024).toFixed(1)} MB, encoded in ${result.encodeSec}s)`;
        job.finishedAt = new Date().toISOString();
        job.result = {
          mp4Url: result.mp4Url,
          filePath: result.filePath,
          sizeBytes: result.sizeBytes,
          encodeSec: result.encodeSec,
        };
        chRow.state = 'done';
        chRow.pct = 100;
        chRow.mp4Url = result.mp4Url;
        chRow.sizeBytes = result.sizeBytes;
        chRow.encodeSec = result.encodeSec;
        chRow.statusText = job.statusText;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (job.cancelled || msg === 'Cancelled') {
          job.state = 'cancelled';
          job.statusText = 'Cancelled';
          chRow.state = 'cancelled';
          chRow.statusText = 'Cancelled';
        } else {
          job.state = 'error';
          job.error = msg;
          job.statusText = `Error: ${msg}`;
          chRow.state = 'error';
          chRow.statusText = `Error: ${msg}`;
        }
        job.finishedAt = new Date().toISOString();
      }
    })();
  });

  // ---- 2. Book Drop Batch Server Job ----
  router.post('/book-drop', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawChapters = Array.isArray(body.chapters) ? (body.chapters as Array<Record<string, unknown>>) : [];
    if (rawChapters.length === 0) {
      res.status(400).json({ error: 'chapters[] is required' });
      return;
    }
    const seriesTitle = typeof body.seriesTitle === 'string' && body.seriesTitle.trim() ? body.seriesTitle.trim() : 'Book Series';
    const seriesSlug = slugify(seriesTitle);
    const adaptMode = body.mode === 'tiktok_hook' ? 'tiktok_hook' : 'episode';
    const engine = resolveMode(body.engine);
    const format = resolveFormat(body.format);
    const captionsEnabled = body.captionsEnabled !== false;
    const litrpg = body.litrpg === true;
    const reuseScript = body.reuseScript === true;
    const animateDialogue = body.animateDialogue === true;
    const animateActions = body.animateActions === true;
    const fastSonic = body.fastSonic !== false;
    const ctaUrl = typeof body.ctaUrl === 'string' && body.ctaUrl.trim() ? body.ctaUrl.trim() : 'Available on Kindle Unlimited';
    const coverDataUrl = typeof body.coverDataUrl === 'string' ? body.coverDataUrl : '';

    const chRows: JobChapterStatus[] = rawChapters.map((c, idx) => ({
      id: String(c.id ?? `ch_${idx + 1}`),
      chapterNumber: typeof c.chapterNumber === 'number' ? c.chapterNumber : idx + 1,
      title: typeof c.title === 'string' ? c.title : `Chapter ${idx + 1}`,
      state: 'queued',
      statusText: 'Queued',
      pct: 0,
      projectName: typeof c.projectName === 'string' ? c.projectName : undefined,
    }));

    const job = newJob('book_drop', seriesTitle, chRows);
    res.json({ jobId: job.id });

    void (async () => {
      const baseUrl = `http://127.0.0.1:${getServerPort()}`;
      const recaps: string[] = [];
      let completed = 0;
      for (let i = 0; i < rawChapters.length; i++) {
        const input = rawChapters[i];
        const row = chRows[i];
        if (job.cancelled) {
          row.state = 'cancelled';
          row.statusText = 'Cancelled';
          continue;
        }
        row.state = 'running';
        const basePct = (i / rawChapters.length) * 100;
        const slicePct = 100 / rawChapters.length;
        const setProgress = (txt: string, subPct: number) => {
          row.statusText = txt;
          row.pct = subPct;
          job.pct = Math.min(100, Math.round(basePct + (subPct / 100) * slicePct));
          job.statusText = `Chapter ${i + 1}/${rawChapters.length} (${row.title}): ${txt}`;
        };

        try {
          const numPrefix = String(row.chapterNumber).padStart(2, '0');
          const defaultProj = row.projectName || makeChapterProjectName(seriesSlug, row.chapterNumber, row.title);
          let sp: ServerScreenplay | null = null;
          let projName = defaultProj;

          if (reuseScript) {
            setProgress('1/2 Loading saved script…', 5);
            sp = await loadScreenplayFromDisk(defaultProj);
            if (sp && !sp.seriesSlug) sp.seriesSlug = seriesSlug;
          }

          if (!sp) {
            setProgress('1/2 Reading chapter…', 3);
            let excerpt = typeof input.text === 'string' ? input.text : '';
            if (!excerpt && typeof input.filePath === 'string' && existsSync(input.filePath)) {
              excerpt = await readFile(input.filePath, 'utf8');
            }
            if (!excerpt.trim()) throw new Error('Chapter text/file missing');
            if (excerpt.length > 14500) excerpt = excerpt.slice(0, 14500);

            setProgress('1/2 Adapting script via Qwen…', 10);
            const priorRecap = recaps.slice(-4).join('\n');
            const llmRes = await fetch(`${baseUrl}/api/llm/book-to-skit`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                excerpt,
                bookTitle: `${seriesTitle} — ${row.title}`,
                seriesSlug,
                mode: adaptMode,
                ctaUrl,
                coverDataUrl,
                litrpg,
                storyContext: {
                  chapterNumber: row.chapterNumber,
                  totalChapters: rawChapters.length,
                  chapterTitle: row.title,
                  previously: priorRecap,
                },
              }),
            });
            const llmData = (await llmRes.json()) as { screenplay?: ServerScreenplay; error?: string };
            if (!llmRes.ok || !llmData.screenplay) {
              throw new Error(llmData.error ?? `Script adaptation failed (HTTP ${llmRes.status})`);
            }
            sp = llmData.screenplay;
            projName = makeChapterProjectName(seriesSlug, row.chapterNumber, row.title);
            await saveScreenplayToDisk(projName, sp);
            const recap = await summarizeChapterQuick(row.chapterNumber, row.title, excerpt);
            if (recap) recaps.push(recap);
          }

          row.projectName = projName;
          if (job.cancelled) throw new Error('Cancelled');

          const result = await renderComfyEpisodeServer({
            mode: engine,
            screenplay: sp,
            projectName: projName,
            format,
            captionsEnabled,
            animateDialogue,
            animateActions,
            fastSonic,
            serverPort: getServerPort(),
            shouldCancel: () => job.cancelled,
            onProgress: (msg, pct) => {
              setProgress(`2/2 ${msg}`, 20 + Math.round((pct / 100) * 80));
            },
          });

          row.state = 'done';
          row.pct = 100;
          row.mp4Url = result.mp4Url;
          row.sizeBytes = result.sizeBytes;
          row.encodeSec = result.encodeSec;
          row.statusText = `✅ Done (${(result.sizeBytes / 1024 / 1024).toFixed(1)} MB · ${result.encodeSec}s encode)`;
          completed++;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (job.cancelled || msg === 'Cancelled') {
            row.state = 'cancelled';
            row.statusText = 'Cancelled';
          } else {
            row.state = 'error';
            row.statusText = `❌ ${msg}`;
          }
        }
      }

      job.state = job.cancelled ? 'cancelled' : 'done';
      job.pct = 100;
      job.statusText = job.cancelled
        ? `Stopped after ${completed}/${rawChapters.length} chapters.`
        : `Batch complete! ${completed}/${rawChapters.length} chapters rendered.`;
      job.finishedAt = new Date().toISOString();
    })();
  });

  // ---- 3. New AI Series Showrunner Server Job ----
  router.post('/showrunner', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const pitch = body.pitch as {
      title: string;
      slug: string;
      bookDir: string;
      logline: string;
      cast: unknown[];
      chapters: Array<{ number: number; title: string; summary: string; keyScene: string; cliffhanger: string }>;
    } | undefined;
    if (!pitch || !Array.isArray(pitch.chapters) || pitch.chapters.length === 0) {
      res.status(400).json({ error: 'pitch with chapters[] is required' });
      return;
    }

    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    const notes = typeof body.notes === 'string' ? body.notes.trim() : '';
    const wordsPerChapter = Math.max(400, Math.min(2500, Math.floor(Number(body.wordsPerChapter) || 1000)));
    const renderVideos = body.renderVideos !== false;
    const engine = resolveMode(body.engine);
    const format = resolveFormat(body.format);
    const litrpg = body.litrpg === true;
    const fastSonic = body.fastSonic !== false;

    const chRows: JobChapterStatus[] = pitch.chapters.map((ch) => ({
      id: `ch_${ch.number}`,
      chapterNumber: ch.number,
      title: ch.title,
      state: 'queued',
      statusText: 'Queued',
      pct: 0,
    }));
    const job = newJob('showrunner', pitch.title, chRows);
    res.json({ jobId: job.id });

    void (async () => {
      const baseUrl = `http://127.0.0.1:${getServerPort()}`;
      const recaps: string[] = [];
      let finished = 0;

      for (let i = 0; i < pitch.chapters.length; i++) {
        const ch = pitch.chapters[i];
        const row = chRows[i];
        if (job.cancelled) {
          row.state = 'cancelled';
          row.statusText = 'Cancelled';
          continue;
        }
        row.state = 'running';
        const basePct = (i / pitch.chapters.length) * 100;
        const slicePct = 100 / pitch.chapters.length;
        const setProgress = (txt: string, subPct: number) => {
          row.statusText = txt;
          row.pct = subPct;
          job.pct = Math.min(100, Math.round(basePct + (subPct / 100) * slicePct));
          job.statusText = `[Ch ${ch.number}/${pitch.chapters.length}] ${ch.title}: ${txt}`;
        };

        try {
          setProgress('1/3 Writing chapter prose via Qwen…', 8);
          const priorRecap = recaps.slice(-4).join('\n');
          const wRes = await fetch(`${baseUrl}/api/showrunner/write-chapter`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              title: pitch.title,
              bookDir: pitch.bookDir,
              logline: pitch.logline,
              prompt,
              notes,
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
            row.state = 'done';
            row.pct = 100;
            row.statusText = `✅ Wrote ${wData.fileName} (${(wData.text.length / 1000).toFixed(1)}k chars)`;
            continue;
          }
          if (job.cancelled) throw new Error('Cancelled');

          setProgress('2/3 Adapting chapter into script…', 25);
          const llmRes = await fetch(`${baseUrl}/api/llm/book-to-skit`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              excerpt: wData.text.slice(0, 14500),
              bookTitle: `${pitch.title} — Chapter ${ch.number}: ${ch.title}`,
              seriesSlug: pitch.slug,
              mode: 'episode',
              ctaUrl: 'Original Series on BartFlix',
              litrpg,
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
          const llmData = (await llmRes.json()) as { screenplay?: ServerScreenplay; error?: string };
          if (!llmRes.ok || !llmData.screenplay) throw new Error(llmData.error ?? 'Script adaptation failed');
          if (job.cancelled) throw new Error('Cancelled');

          const sp = llmData.screenplay;
          const projName = makeChapterProjectName(pitch.slug, ch.number, ch.title);
          await saveScreenplayToDisk(projName, sp);
          row.projectName = projName;

          const result = await renderComfyEpisodeServer({
            mode: engine,
            screenplay: sp,
            projectName: projName,
            format,
            captionsEnabled: true,
            fastSonic,
            serverPort: getServerPort(),
            shouldCancel: () => job.cancelled,
            onProgress: (msg, pct) => {
              setProgress(`3/3 ${msg}`, 35 + Math.round((pct / 100) * 65));
            },
          });

          finished++;
          row.state = 'done';
          row.pct = 100;
          row.mp4Url = result.mp4Url;
          row.sizeBytes = result.sizeBytes;
          row.encodeSec = result.encodeSec;
          row.statusText = `✅ Live on BartFlix (${(result.sizeBytes / 1024 / 1024).toFixed(1)} MB · ${result.encodeSec}s encode)`;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (job.cancelled || msg === 'Cancelled') {
            row.state = 'cancelled';
            row.statusText = 'Cancelled';
          } else {
            row.state = 'error';
            row.statusText = `❌ ${msg}`;
          }
        }
      }

      job.state = job.cancelled ? 'cancelled' : 'done';
      job.pct = 100;
      job.statusText = job.cancelled
        ? `Stopped after ${finished}/${pitch.chapters.length} chapters.`
        : renderVideos
          ? `🎉 Series "${pitch.title}" complete! ${finished}/${pitch.chapters.length} episodes live on BartFlix!`
          : `🎉 Book written! ${finished}/${pitch.chapters.length} chapters saved to ${pitch.bookDir}\\manuscript`;
      job.finishedAt = new Date().toISOString();
    })();
  });

  return router;
}
