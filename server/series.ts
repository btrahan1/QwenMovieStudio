/**
 * Series Continuity / Master Cast Bible API.
 *
 * Persists locked character identities (face, age, hair color & style, build,
 * voice, and Flux seed) under series/<slug>/bible.json so characters stay
 * visually & vocally identical across every chapter/episode while allowing
 * clothes/outfits to change per scene!
 *
 * Endpoints (mounted at /api/series):
 *   GET  /api/series                           -> list all saved Series Bibles
 *   GET  /api/series/:slug                     -> read one Series Bible
 *   PUT  /api/series/:slug                     -> create or update a Series Bible
 *   POST /api/series/:slug/import-from-project -> seed/merge a Series Bible from an existing project
 */
import { Router } from 'express';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
export const SERIES_DIR = join(ROOT, 'series');
const PROJECTS_DIR = join(ROOT, 'projects');

export interface SeriesCastMember {
  id: string;
  name: string;
  character: string;
  voice: string;
  /** Locked permanent traits: age, gender, race/species, face, eye color, exact hair color & style, build. */
  identity: string;
  /** Default outfit when a scene does not specify a custom outfit. */
  defaultOutfit?: string;
  /** Locked Flux seed so this character renders with the same facial structure across chapters. */
  seed: number;
  /** Optional saved Reference Portrait PNG URL (e.g. /series/<slug>/refs/<charId>.png) for Flux Redux locking! */
  refImageUrl?: string;
  isNarrator?: boolean;
}

export interface SeriesBible {
  slug: string;
  title: string;
  updatedAt: string;
  cast: SeriesCastMember[];
}

export function slugifySeries(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'untitled-series';
}

export function stableSeedForCharacter(seriesSlug: string, charId: string): number {
  const key = `${seriesSlug}:${charId}`;
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (Math.abs(h) % 900000) + 10000;
}

function safeSlug(raw: string): string | null {
  const s = basename(raw.trim());
  if (!s || s !== raw.trim() || s.includes('..') || s.includes('/') || s.includes('\\')) return null;
  return s;
}

export async function loadSeriesBible(slug: string): Promise<SeriesBible | null> {
  const clean = safeSlug(slug);
  if (!clean) return null;
  const p = join(SERIES_DIR, clean, 'bible.json');
  if (!existsSync(p)) return null;
  try {
    const raw = await readFile(p, 'utf8');
    return JSON.parse(raw) as SeriesBible;
  } catch {
    return null;
  }
}

export function sanitizeIdentity(raw: string): string {
  return raw
    .replace(/PERMANENT\s+locked\s+traits\s+ONLY\s*:\s*/gi, '')
    .replace(/\(?\s*NO\s+clothes\s+here!?\s*\)?/gi, '')
    .replace(/\(\s*this\s+stays\s+identical[^)]*\)/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[,;:\s-]+|[,;:\s-]+$/g, '')
    .trim();
}

export async function saveSeriesBible(bible: SeriesBible): Promise<SeriesBible> {
  const clean = slugifySeries(bible.slug || bible.title);
  const dir = join(SERIES_DIR, clean);
  await mkdir(dir, { recursive: true });
  const normalized: SeriesBible = {
    slug: clean,
    title: bible.title || clean,
    updatedAt: new Date().toISOString(),
    cast: bible.cast.map((c) => ({
      id: c.id,
      name: c.name || c.id,
      character: c.character || 'avatar_c',
      voice: c.voice || 'am_adam',
      identity: sanitizeIdentity(c.identity || ''),
      ...(c.defaultOutfit?.trim() ? { defaultOutfit: c.defaultOutfit.trim() } : {}),
      seed: typeof c.seed === 'number' && Number.isFinite(c.seed)
        ? Math.floor(c.seed)
        : stableSeedForCharacter(clean, c.id),
      ...(c.refImageUrl?.trim() ? { refImageUrl: c.refImageUrl.trim() } : {}),
      ...(c.isNarrator || c.id === 'narrator' ? { isNarrator: true } : {}),
    })),
  };
  await writeFile(join(dir, 'bible.json'), JSON.stringify(normalized, null, 2), 'utf8');
  return normalized;
}

/**
 * Merge newly introduced characters from a generated screenplay into the Series Bible,
 * WITHOUT overwriting existing locked characters (so voice, identity & seed stay 100% locked!).
 */
export async function mergeCastIntoSeries(
  seriesSlug: string,
  seriesTitle: string,
  screenplayCast: Array<Record<string, unknown>>
): Promise<SeriesBible> {
  const clean = slugifySeries(seriesSlug || seriesTitle);
  const existing = await loadSeriesBible(clean);
  const bible: SeriesBible = existing ?? {
    slug: clean,
    title: seriesTitle || clean,
    updatedAt: new Date().toISOString(),
    cast: [],
  };

  const byId = new Map(bible.cast.map((c) => [c.id.toLowerCase(), c]));
  const byName = new Map(bible.cast.map((c) => [c.name.toLowerCase(), c]));

  for (const raw of screenplayCast) {
    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : '';
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id;
    if (!id) continue;
    if (byId.has(id.toLowerCase()) || byName.has(name.toLowerCase())) {
      continue; // Already locked in the Series Bible — preserve original identity, voice & seed!
    }
    const identity = (
      (typeof raw.identity === 'string' && raw.identity.trim())
      || (typeof raw.appearance === 'string' && raw.appearance.trim())
      || ''
    );
    const defaultOutfit = typeof raw.defaultOutfit === 'string' ? raw.defaultOutfit.trim() : '';
    const member: SeriesCastMember = {
      id,
      name,
      character: typeof raw.character === 'string' && raw.character ? raw.character : 'avatar_c',
      voice: typeof raw.voice === 'string' && raw.voice ? raw.voice : 'am_adam',
      identity,
      ...(defaultOutfit ? { defaultOutfit } : {}),
      seed: typeof raw.seed === 'number' && Number.isFinite(raw.seed)
        ? Math.floor(raw.seed)
        : stableSeedForCharacter(clean, id),
      ...(raw.isNarrator === true || id === 'narrator' ? { isNarrator: true } : {}),
    };
    bible.cast.push(member);
    byId.set(id.toLowerCase(), member);
    byName.set(name.toLowerCase(), member);
  }

  return saveSeriesBible(bible);
}

export function createSeriesRouter(): Router {
  const router = Router();

  router.get('/', async (_req, res) => {
    try {
      await mkdir(SERIES_DIR, { recursive: true });
      const entries = await readdir(SERIES_DIR, { withFileTypes: true });
      const list: Array<{ slug: string; title: string; castCount: number; updatedAt: string }> = [];
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const b = await loadSeriesBible(e.name);
        if (b) {
          list.push({
            slug: b.slug,
            title: b.title,
            castCount: b.cast.length,
            updatedAt: b.updatedAt,
          });
        }
      }
      list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      res.json({ series: list });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/:slug', async (req, res) => {
    const bible = await loadSeriesBible(req.params.slug);
    if (!bible) {
      res.status(404).json({ error: 'Series Bible not found' });
      return;
    }
    res.json(bible);
  });

  router.put('/:slug', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Partial<SeriesBible>;
      const saved = await saveSeriesBible({
        slug: req.params.slug,
        title: typeof body.title === 'string' && body.title.trim() ? body.title.trim() : req.params.slug,
        updatedAt: new Date().toISOString(),
        cast: Array.isArray(body.cast) ? body.cast : [],
      });
      res.json(saved);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/:slug/import-from-project', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const projectName = typeof body.projectName === 'string' ? basename(body.projectName) : '';
      const seriesTitle = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : req.params.slug;
      if (!projectName) {
        res.status(400).json({ error: 'projectName is required' });
        return;
      }
      const spPath = join(PROJECTS_DIR, projectName, 'screenplay.json');
      if (!existsSync(spPath)) {
        res.status(404).json({ error: `Project "${projectName}" not found` });
        return;
      }
      const sp = JSON.parse(await readFile(spPath, 'utf8')) as {
        cast?: Array<Record<string, unknown>>;
      };
      const bible = await mergeCastIntoSeries(req.params.slug, seriesTitle, sp.cast ?? []);
      res.json(bible);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Save a character's Reference Portrait PNG (from /cache/comfy/...png) into series/<slug>/refs/<charId>.png
  router.post('/:slug/ref/:charId', async (req, res) => {
    try {
      const slug = slugifySeries(req.params.slug);
      const charId = req.params.charId.replace(/[^a-z0-9_-]/gi, '').toLowerCase();
      const body = (req.body ?? {}) as Record<string, unknown>;
      const imageUrl = typeof body.imageUrl === 'string' ? body.imageUrl.trim() : '';
      if (!charId || !imageUrl) {
        res.status(400).json({ error: 'charId and imageUrl are required' });
        return;
      }
      const srcPath = join(ROOT, imageUrl.replace(/^\//, '').split('?')[0]);
      if (!existsSync(srcPath)) {
        res.status(404).json({ error: `Source image not found: ${imageUrl}` });
        return;
      }
      const refsDir = join(SERIES_DIR, slug, 'refs');
      await mkdir(refsDir, { recursive: true });
      const destPath = join(refsDir, `${charId}.png`);
      await copyFile(srcPath, destPath);
      const refImageUrl = `/series/${slug}/refs/${charId}.png`;

      const bible = await loadSeriesBible(slug);
      if (bible) {
        const hit = bible.cast.find((c) => c.id.toLowerCase() === charId);
        if (hit) {
          hit.refImageUrl = refImageUrl;
          await saveSeriesBible(bible);
        }
      }
      res.json({ refImageUrl });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  return router;
}
