/**
 * QwenMovieStudio local server.
 * - Express API + static hosting (built studio + assets) on port 4000
 * - ws server on the same port (used by later milestones for render progress)
 * - POST /api/tts { text, voice, speed } -> { wavUrl, durationSec, visemeTrack }
 */
import express from 'express';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { existsSync } from 'node:fs';
import { mkdir, writeFile, readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { synthesize, encodeWav, VOICE_INFO } from './tts.js';
import { ensureAllSfx, SFX_NAMES } from './sfx.js';
import { analyzeLipsync, loadCachedTrack, saveCachedTrack, ttsCacheKey } from './lipsync.js';
import { createProjectsRouter } from './projects.js';
import { createRenderRouter } from './render.js';
import { createLlmRouter } from './llm.js';
import { createComfyRouter } from './comfy.js';
import { createSeriesRouter } from './series.js';
import { createShowrunnerRouter } from './showrunner.js';
import { createJobsRouter } from './jobs.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const PORT = Number(process.env.PORT ?? 4000);
const CACHE_DIR = join(ROOT, 'cache', 'tts');
const SFX_DIR = join(ROOT, 'cache', 'sfx');
const COMFY_CACHE_DIR = join(ROOT, 'cache', 'comfy');
void ensureAllSfx(SFX_DIR);

const app = express();
app.use(express.json({ limit: '15mb' }));

// Static: built studio first, then repo root (html pages in dev), then assets/sets/assets3d.
app.use(express.static(join(ROOT, 'dist')));
app.use('/assets', express.static(join(ROOT, 'assets')));
app.use('/assets3d', express.static(join(ROOT, 'assets3d')));
app.use('/sets', express.static(join(ROOT, 'sets')));
app.use(express.static(ROOT, { index: false }));

// Project CRUD API.
app.use('/api/projects', createProjectsRouter());

// Deterministic MP4 render jobs + LLM screenwriter + ComfyUI bridge.
app.use('/api/render', createRenderRouter());
app.use('/api/llm', createLlmRouter());
app.use('/api/comfy', createComfyRouter());
app.use('/api/series', createSeriesRouter());
app.use('/api/showrunner', createShowrunnerRouter());
app.use('/api/jobs', createJobsRouter(() => PORT));

// Finished renders (projects/<name>/out/*.mp4) and Series Reference Portraits (series/<slug>/refs/*.png)
app.use('/projects', express.static(join(ROOT, 'projects')));
app.use('/series', express.static(join(ROOT, 'series')));

// All 28 Kokoro voices with friendly labels, grouped by accent/gender.
app.get('/api/voices', (_req, res) => {
  res.json({ voices: VOICE_INFO });
});

app.get('/api/sfx', (_req, res) => {
  res.json({ sfx: SFX_NAMES.map((name) => ({ name, wavUrl: `/cache/sfx/${name}.wav` })) });
});

// Character manifest + auto-discovery: reads characters.json AND scans
// assets/characters/*.vrm so any newly dropped VRM appears without config.
// fem_vroid.vrm / masc_vroid.vrm are base underwear meshes and are ignored.
const CHARACTERS_DIR = join(ROOT, 'assets', 'characters');
const IGNORED_VRMS = new Set(['fem_vroid.vrm', 'masc_vroid.vrm']);

app.get('/api/characters', async (_req, res) => {
  try {
    let manifest: Array<{ id: string; name: string; url: string; voice: string }> = [];
    try {
      const raw = await readFile(join(ROOT, 'characters.json'), 'utf8');
      manifest = JSON.parse(raw) as typeof manifest;
    } catch {
      manifest = [];
    }

    const knownUrls = new Set(manifest.map((m) => m.url.replace(/^\//, '').toLowerCase()));
    const knownIds = new Set(manifest.map((m) => m.id.toLowerCase()));

    let files: string[] = [];
    try {
      files = await readdir(CHARACTERS_DIR);
    } catch {
      // no characters dir — just serve the manifest
    }
    for (const file of files) {
      if (!file.toLowerCase().endsWith('.vrm')) continue;
      if (IGNORED_VRMS.has(file.toLowerCase())) continue;
      const url = `/assets/characters/${file}`;
      if (knownUrls.has(url.replace(/^\//, '').toLowerCase())) continue;
      const id = file
        .replace(/\.vrm$/i, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
      if (!id || knownIds.has(id)) continue;
      const name = file.replace(/\.vrm$/i, '').replace(/[_-]+/g, ' ');
      manifest.push({ id, name, url, voice: 'af_heart' });
    }

    res.json({ characters: manifest });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Auto-discover all JSON set recipes in sets/*.json
const SETS_DIR = join(ROOT, 'sets');
app.get('/api/sets', async (_req, res) => {
  try {
    const files = await readdir(SETS_DIR);
    const sets: Array<{ id: string; name: string }> = [];
    for (const file of files.sort()) {
      if (!file.toLowerCase().endsWith('.json')) continue;
      try {
        const raw = await readFile(join(SETS_DIR, file), 'utf8');
        const parsed = JSON.parse(raw) as { id?: string; name?: string };
        const id = parsed.id ?? file.replace(/\.json$/i, '');
        const name = parsed.name ?? id;
        sets.push({ id, name });
      } catch {
        // skip malformed set json
      }
    }
    res.json({ sets });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

app.post('/api/tts', async (req, res) => {
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  const voice = typeof req.body?.voice === 'string' ? req.body.voice : 'af_heart';
  const speed = typeof req.body?.speed === 'number' ? req.body.speed : 1.0;

  if (!text) {
    res.status(400).json({ error: 'text is required' });
    return;
  }
  if (text.length > 5000) {
    res.status(400).json({ error: 'text too long (max 5000 chars)' });
    return;
  }

  try {
    const key = ttsCacheKey(voice, speed, text);
    const wavPath = join(CACHE_DIR, `${key}.wav`);

    let cached = await loadCachedTrack(CACHE_DIR, key);
    if (!cached || !existsSync(wavPath)) {
      console.log(`[tts] generating (${voice}, speed=${speed}): "${text.slice(0, 60)}${text.length > 60 ? '…' : ''}"`);
      const t0 = Date.now();
      const { pcm, sampleRate, phonemes } = await synthesize(text, voice, speed);
      console.log(`[tts] synthesized in ${((Date.now() - t0) / 1000).toFixed(1)}s, analysing…`);
      const track = analyzeLipsync(pcm, sampleRate);
      await mkdir(CACHE_DIR, { recursive: true });
      await writeFile(wavPath, encodeWav(pcm, sampleRate));
      await saveCachedTrack(CACHE_DIR, key, track);
      cached = track;
    } else {
      console.log(`[tts] cache hit ${key}`);
    }

    res.json({
      wavUrl: `/cache/tts/${key}.wav`,
      durationSec: cached.durationSec,
      visemeTrack: cached,
      key,
    });
  } catch (err) {
    console.error('[tts] failed:', err);
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Book Drop: scan a local folder of chapter .md / .txt files in natural numeric order
app.post('/api/book-drop/scan', async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawDir = typeof body.folderPath === 'string' ? body.folderPath.trim().replace(/^["']|["']$/g, '') : '';
    if (!rawDir) {
      res.status(400).json({ error: 'folderPath is required' });
      return;
    }
    const resolvedDir = resolve(rawDir);
    if (!existsSync(resolvedDir)) {
      res.status(404).json({ error: `Folder not found: ${resolvedDir}` });
      return;
    }
    const st = await stat(resolvedDir);
    if (!st.isDirectory()) {
      res.status(400).json({ error: `Not a folder: ${resolvedDir}` });
      return;
    }
    const entries = await readdir(resolvedDir, { withFileTypes: true });
    const chapterNum = (name: string): number => {
      const m = name.match(/^chapter[\s_-]*(\d+)/i);
      return m ? parseInt(m[1], 10) : Number.MAX_SAFE_INTEGER;
    };
    const files = entries
      .filter((e) => e.isFile() && /^chapter/i.test(e.name) && /\.(md|txt)$/i.test(e.name))
      .map((e) => e.name)
      .sort((a, b) => {
        const diff = chapterNum(a) - chapterNum(b);
        return diff !== 0 ? diff : a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
      });

    const chapters: Array<{ name: string; filePath: string; title: string; chars: number; chapterNumber: number }> = [];
    for (let idx = 0; idx < files.length; idx++) {
      const name = files[idx];
      const filePath = join(resolvedDir, name);
      const text = await readFile(filePath, 'utf8');
      const heading = text.match(/^#\s+(.+)$/m)?.[1]?.trim();
      const title = heading || name.replace(/\.(md|txt)$/i, '').replace(/[_-]+/g, ' ');
      const num = chapterNum(name);
      chapters.push({
        name,
        filePath,
        title,
        chars: text.length,
        chapterNumber: num === Number.MAX_SAFE_INTEGER ? idx + 1 : num,
      });
    }
    // Prefer exact series title from outline.json (in folder or parent), and avoid naming the book "manuscript"/"chapters"
    const dirBase = basename(resolvedDir);
    const parentDir = dirname(resolvedDir);
    const fallbackName = (/^(manuscript|chapters?|text|drafts?)$/i.test(dirBase) ? basename(parentDir) : dirBase)
      .replace(/[_-]+/g, ' ');
    let bookName = fallbackName;
    for (const outlinePath of [join(resolvedDir, 'outline.json'), join(parentDir, 'outline.json')]) {
      if (existsSync(outlinePath)) {
        try {
          const outlineData = JSON.parse(await readFile(outlinePath, 'utf8')) as { pitch?: { title?: string } };
          if (outlineData?.pitch?.title?.trim()) {
            bookName = outlineData.pitch.title.trim();
            break;
          }
        } catch {
          // ignore malformed outline.json
        }
      }
    }
    res.json({
      folderPath: resolvedDir,
      bookName,
      chapters,
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/book-drop/read', async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const filePath = typeof body.filePath === 'string' ? body.filePath.trim() : '';
    if (!filePath || !/\.(md|txt)$/i.test(filePath) || !existsSync(filePath)) {
      res.status(404).json({ error: 'Chapter file not found' });
      return;
    }
    const text = await readFile(filePath, 'utf8');
    res.json({ filePath, text });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Check which chapter numbers already have a rendered MP4 for a given series slug (for auto-unchecking!)
app.get('/api/book-drop/rendered', async (req, res) => {
  try {
    const rawSeries = typeof req.query.series === 'string' ? req.query.series : '';
    const slug = rawSeries.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    const compact = slug.replace(/-/g, '');
    const projRoot = join(ROOT, 'projects');
    const done: Record<number, { projectName: string; mp4Url: string }> = {};
    if (!existsSync(projRoot)) {
      res.json({ done });
      return;
    }
    const dirs = await readdir(projRoot, { withFileTypes: true });
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const chMatch = d.name.match(/-ch(\d+)-/i);
      if (!chMatch) continue;
      const chNum = parseInt(chMatch[1], 10);
      const prefix = d.name.slice(0, chMatch.index).toLowerCase().replace(/-/g, '');
      const matchesSeries = !compact
        || prefix === compact
        || (compact === 'kungfukevin' && prefix === 'manuscript');
      if (!matchesSeries) continue;
      const outDir = join(projRoot, d.name, 'out');
      if (!existsSync(outDir)) continue;
      const mp4s = (await readdir(outDir)).filter((f) => f.toLowerCase().endsWith('.mp4'));
      if (mp4s.length === 0) continue;
      // Pick the most recently modified MP4 so upgraded -animated / -live-action cuts always win!
      const withTime = await Promise.all(
        mp4s.map(async (f) => ({ f, mtime: (await stat(join(outDir, f))).mtimeMs }))
      );
      withTime.sort((a, b) => b.mtime - a.mtime);
      done[chNum] = {
        projectName: d.name,
        mp4Url: `/projects/${encodeURIComponent(d.name)}/out/${encodeURIComponent(withTime[0].f)}`,
      };
    }
    res.json({ done });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Cached TTS, SFX, and ComfyUI artifacts are served from cache/.
app.use('/cache/comfy', express.static(COMFY_CACHE_DIR));
app.use('/cache/sfx', express.static(SFX_DIR));
app.use('/cache/tts', express.static(CACHE_DIR));
app.use('/cache', express.static(CACHE_DIR));

const server = createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', (socket) => {
  socket.send(JSON.stringify({ type: 'hello', studio: 'QwenMovieStudio' }));
});

server.listen(PORT, () => {
  console.log(`QwenMovieStudio server: http://localhost:${PORT}`);
  console.log(`  face test:  http://localhost:${PORT}/face-test.html`);
  console.log(`  cache dir:  ${CACHE_DIR}`);
});