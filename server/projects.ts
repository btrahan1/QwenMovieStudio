/**
 * Project API.
 *
 * Projects live under projects/<name>/screenplay.json. This module exposes:
 *   GET /api/projects          -> list of { name, title }
 *   GET /api/projects/:name    -> the screenplay JSON
 *   PUT /api/projects/:name    -> validate + save the screenplay JSON
 *
 * All files are written as UTF-8 without BOM.
 */
import { Router } from 'express';
import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const PROJECTS_DIR = join(ROOT, 'projects');

const VALID_BEAT_TYPES = new Set(['shot', 'line', 'action', 'pause', 'emotion', 'sfx', 'title', 'move', 'cta']);
const VALID_EMOTIONS = new Set(['neutral', 'happy', 'angry', 'sad', 'surprised', 'relaxed']);

export interface ScreenplayValidation {
  ok: boolean;
  errors: string[];
}

/** Validate a screenplay object; returns a list of human-readable errors. */
export function validateScreenplay(sp: unknown): ScreenplayValidation {
  const errors: string[] = [];
  if (typeof sp !== 'object' || sp === null) {
    return { ok: false, errors: ['screenplay must be an object'] };
  }
  const obj = sp as Record<string, unknown>;
  if (typeof obj.title !== 'string' || !obj.title) errors.push('title is required');
  if (!Array.isArray(obj.cast) || obj.cast.length === 0) errors.push('cast must be a non-empty array');
  if (!Array.isArray(obj.scenes) || obj.scenes.length === 0) {
    errors.push('scenes must be a non-empty array');
    return { ok: errors.length === 0, errors };
  }

  const castIds = new Set<string>();
  (obj.cast as Array<Record<string, unknown>>).forEach((c, i) => {
    if (typeof c.id !== 'string' || !c.id) errors.push(`cast[${i}].id is required`);
    else castIds.add(c.id);
    if (typeof c.character !== 'string' || !c.character) errors.push(`cast[${i}].character is required`);
  });

  (obj.scenes as Array<Record<string, unknown>>).forEach((scene, si) => {
    if (typeof scene.id !== 'string') errors.push(`scenes[${si}].id is required`);
    if (!Array.isArray(scene.beats)) {
      errors.push(`scenes[${si}].beats must be an array`);
      return;
    }
    (scene.beats as Array<Record<string, unknown>>).forEach((beat, bi) => {
      const where = `scenes[${si}].beats[${bi}]`;
      if (typeof beat.type !== 'string' || !VALID_BEAT_TYPES.has(beat.type)) {
        errors.push(`${where}: invalid or missing type`);
        return;
      }
      if (beat.type === 'line') {
        if (typeof beat.text !== 'string' || !beat.text) errors.push(`${where}: line requires text`);
        if (typeof beat.who !== 'string' || !castIds.has(beat.who)) {
          errors.push(`${where}: line.who must reference a cast id`);
        }
        if (beat.emotion !== undefined && !VALID_EMOTIONS.has(beat.emotion as string)) {
          errors.push(`${where}: invalid emotion`);
        }
      }
      if ((beat.type === 'action') && typeof beat.who !== 'string') {
        errors.push(`${where}: action requires who`);
      }
      if (beat.type === 'pause' && typeof beat.seconds !== 'number') {
        errors.push(`${where}: pause requires seconds`);
      }
      if (beat.type === 'move') {
        if (typeof beat.who !== 'string' || !castIds.has(beat.who)) {
          errors.push(`${where}: move requires who referencing a cast id`);
        }
        const to = beat.to;
        if (
          !Array.isArray(to) || to.length !== 3 ||
          !to.every((n) => typeof n === 'number' && Number.isFinite(n))
        ) {
          errors.push(`${where}: move requires to: [x, y, z]`);
        }
      }
    });
  });

  return { ok: errors.length === 0, errors };
}

function safeName(name: string): string | null {
  // Prevent path traversal; only allow simple project folder names.
  const base = basename(name);
  if (!base || base !== name || base.includes('..') || base.includes('/') || base.includes('\\')) {
    return null;
  }
  return base;
}

export function createProjectsRouter(): Router {
  const router = Router();

  // GET /api/projects — list available projects.
  router.get('/', async (_req, res) => {
    try {
      const entries = await readdir(PROJECTS_DIR, { withFileTypes: true });
      const projects: Array<{ name: string; title: string }> = [];
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        try {
          const raw = await readFile(join(PROJECTS_DIR, entry.name, 'screenplay.json'), 'utf8');
          const sp = JSON.parse(raw) as { title?: string };
          projects.push({ name: entry.name, title: sp.title ?? entry.name });
        } catch {
          // skip folders without a readable screenplay
        }
      }
      res.json({ projects });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // GET /api/projects/:name — load a screenplay.
  router.get('/:name', async (req, res) => {
    const name = safeName(req.params.name);
    if (!name) {
      res.status(400).json({ error: 'invalid project name' });
      return;
    }
    try {
      const raw = await readFile(join(PROJECTS_DIR, name, 'screenplay.json'), 'utf8');
      res.type('application/json').send(raw);
    } catch {
      res.status(404).json({ error: `project '${name}' not found` });
    }
  });

  // PUT /api/projects/:name — validate + save a screenplay.
  router.put('/:name', async (req, res) => {
    const name = safeName(req.params.name);
    if (!name) {
      res.status(400).json({ error: 'invalid project name' });
      return;
    }
    const validation = validateScreenplay(req.body);
    if (!validation.ok) {
      res.status(400).json({ error: 'invalid screenplay', details: validation.errors });
      return;
    }
    try {
      const dir = join(PROJECTS_DIR, name);
      await mkdir(dir, { recursive: true });
      // UTF-8 without BOM, pretty-printed.
      await writeFile(join(dir, 'screenplay.json'), JSON.stringify(req.body, null, 2), 'utf8');
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  return router;
}