/**
 * "Write with AI" screenwriter.
 *
 * Calls a local OpenAI-compatible llama-server (default http://localhost:8081/v1,
 * model qwen4-35b-a3b; configurable via LLM_URL / LLM_MODEL env vars) and asks
 * it to produce a screenplay as strict JSON matching our exact schema.
 *
 * POST /api/llm/write { idea, set, lighting, castIds, durationSec } -> { screenplay }
 */
import { Router } from 'express';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { validateScreenplay } from './projects.js';
import { VOICE_INFO } from './tts.js';
import {
  loadSeriesBible,
  mergeCastIntoSeries,
  sanitizeIdentity,
  slugifySeries,
  stableSeedForCharacter,
  type SeriesBible,
} from './series.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

const LLM_URL = process.env.LLM_URL ?? 'http://localhost:8081/v1';
const LLM_MODEL = process.env.LLM_MODEL ?? 'qwen4-35b-a3b';
const LLM_API_KEY = process.env.LLM_API_KEY ?? '';

const VALID_EMOTIONS = ['neutral', 'happy', 'angry', 'sad', 'surprised', 'relaxed'];
const VALID_GESTURES = ['idle', 'beat', 'point', 'shrug', 'hands_on_hips', 'wave', 'nod', 'sit'];
const VALID_ANIMS = [
  'relax', 'angry', 'blush', 'clapping', 'goodbye', 'jump',
  'look_around', 'sad', 'sleepy', 'surprised', 'thinking',
];
const VALID_SFX = ['vine_boom', 'record_scratch', 'whoosh', 'pop', 'ding', 'rimshot', 'alert', 'funk_drop'];
const VALID_SHOTS = [
  'auto', 'wide', 'two_shot', 'medium', 'close_up', 'extreme_close_up',
  'over_shoulder', 'dolly_in', 'dolly_out', 'handheld', 'orbit',
];
const VALID_SETS = [
  'office_day', 'elevator', 'sidewalk_day', 'park_day', 'construction_site',
  'coffee_shop', 'living_room', 'kitchen', 'street_night', 'void',
];
const PROP_TYPES = [
  'desk', 'monitor', 'mug', 'donutbox', 'chair', 'plant', 'window', 'couch', 'table',
  'lamp', 'tv', 'bookshelf', 'counter', 'fridge', 'stove', 'streetlamp', 'crate',
  'elevator_doors', 'button_panel', 'floor_display', 'handrail', 'ceiling_light',
  'whiteboard', 'water_cooler', 'coffee_counter', 'hospital_bed',
  'tree', 'bush', 'flower_bed', 'sidewalk', 'road', 'park_bench', 'fire_hydrant',
  'building_facade', 'traffic_cone', 'barricade', 'sign_post', 'trash_can',
  'car', 'police_car', 'fire_truck', 'truck',
];
const VALID_LIGHTING = ['sitcom', 'moody', 'sunny', 'night', 'neon'];
const VALID_COSTUMES = [
  'none', 'firefighter', 'police', 'construction',
  'office', 'doctor', 'chef', 'detective', 'santa',
];

/** Random creative angles injected into the user prompt so no two scripts feel alike. */
const COMEDY_ANGLES = [
  'slapstick physical comedy',
  'deadpan dry humor',
  'fast-paced witty banter',
  'awkward silence comedy',
  'over-the-top melodrama played straight',
  'absurdist non-sequitur humor',
  'warmhearted slice-of-life',
  'sarcastic best-friends bickering',
  'misunderstanding farce',
  'one-upmanship escalation',
];
const COSTUME_HINTS: Record<string, string> = {
  none: 'default outfit',
  firefighter: 'red firefighter helmet + turnout vest',
  police: 'police cap, badge, aviator sunglasses',
  construction: 'yellow hard hat + hi-vis vest',
  office: 'necktie, eyeglasses, name badge',
  doctor: 'stethoscope, glasses, medical badge',
  chef: 'chef toque hat + neckerchief',
  detective: 'fedora + dark sunglasses',
  santa: 'red Santa hat with fur trim',
};

interface CharacterManifestEntry {
  id: string;
  name: string;
  voice: string;
}

const IGNORED_VRMS = new Set(['fem_vroid.vrm', 'masc_vroid.vrm']);

/** characters.json + any .vrm auto-discovered in assets/characters/. */
async function loadCharacterManifest(): Promise<CharacterManifestEntry[]> {
  let manifest: CharacterManifestEntry[] = [];
  try {
    const raw = await readFile(join(ROOT, 'characters.json'), 'utf8');
    manifest = JSON.parse(raw) as CharacterManifestEntry[];
  } catch {
    manifest = [];
  }
  try {
    const knownUrls = new Set(manifest.map((m) => (m as { url?: string }).url ?? '').map((u) => u.toLowerCase()));
    const knownIds = new Set(manifest.map((m) => m.id.toLowerCase()));
    const files = await readdir(join(ROOT, 'assets', 'characters'));
    for (const file of files) {
      if (!file.toLowerCase().endsWith('.vrm')) continue;
      if (IGNORED_VRMS.has(file.toLowerCase())) continue;
      const url = `/assets/characters/${file}`.toLowerCase();
      if (knownUrls.has(url)) continue;
      const id = file.replace(/\.vrm$/i, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
      if (!id || knownIds.has(id)) continue;
      manifest.push({ id, name: file.replace(/\.vrm$/i, '').replace(/[_-]+/g, ' '), voice: 'af_heart' });
    }
  } catch {
    // no characters dir — manifest only
  }
  return manifest;
}

/** Strip markdown code fences and any surrounding prose, returning the JSON object text. */
function stripFences(text: string): string {
  let s = text.trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  // If there is still leading/trailing junk, grab the outermost {...} block.
  if (!s.startsWith('{')) {
    const start = s.indexOf('{');
    const end = s.lastIndexOf('}');
    if (start >= 0 && end > start) s = s.slice(start, end + 1);
  }
  return s;
}

/**
 * Map a free-form set/lighting string from the LLM to the closest valid preset.
 * Prevents the silent "everything becomes office_day" fallback when the model
 * writes something like "elevator", "construction site" or "blackout hallway".
 */
function repairSet(raw: unknown, idea: string): string {
  const s = typeof raw === 'string' ? raw.toLowerCase() : '';
  if (VALID_SETS.includes(s)) return s;
  const hay = `${s} ${idea.toLowerCase()}`;
  if (/elevator|lift/.test(hay)) return 'elevator';
  if (/construction|hard hat|roadwork|scaffold|job site/.test(hay)) return 'construction_site';
  if (/coffee|cafe|barista|espresso|bakery/.test(hay)) return 'coffee_shop';
  if (/park|garden|flowers|picnic|bench|trees/.test(hay)) return 'park_day';
  if (/sidewalk|fire truck|police car|hydrant|parking|crosswalk|curb/.test(hay)) return 'sidewalk_day';
  if (/kitchen|cook|bake|fridge|dinner|chef|restaurant/.test(hay)) return 'kitchen';
  if (/street|city|alley|night/.test(hay)) return 'street_night';
  if (/living|home|house|lounge|apartment|couch|tv|sofa/.test(hay)) return 'living_room';
  if (/office|work|desk|meeting|coworker|cubicle|boardroom/.test(hay)) return 'office_day';
  return 'sidewalk_day';
}

function repairLighting(raw: unknown, idea: string): string {
  const s = typeof raw === 'string' ? raw.toLowerCase() : '';
  if (VALID_LIGHTING.includes(s)) return s;
  const hay = `${s} ${idea.toLowerCase()}`;
  if (/blackout|dark|night|eerie|scary/.test(hay)) return 'night';
  if (/moody|dramatic|tense|serious/.test(hay)) return 'moody';
  if (/neon|cyber|club|glow/.test(hay)) return 'neon';
  if (/sunny|bright|happy|cheerful|day/.test(hay)) return 'sunny';
  return 'sitcom';
}

/**
 * Guarantee every cast member is actually used: staged in the first scene and
 * given at least one beat. Small local models sometimes write a 3-person cast
 * but only stage/speak 2 of them — this repairs that so nobody is invisible.
 */
function enforceCastUsage(sp: Record<string, unknown>): Record<string, unknown> {
  const out = { ...sp };
  const cast = (out.cast as Array<Record<string, unknown>>) ?? [];
  const scenes = (out.scenes as Array<Record<string, unknown>>) ?? [];
  if (cast.length === 0 || scenes.length === 0) return out;

  const scene0 = { ...(scenes[0] as Record<string, unknown>) };
  const staging = { ...((scene0.staging as Record<string, unknown>) ?? {}) };
  const beats = Array.isArray(scene0.beats)
    ? (scene0.beats as Array<Record<string, unknown>>)
    : [];

  const used = new Set<string>();
  for (const b of beats) {
    if (typeof b.who === 'string') used.add(b.who);
  }

  const n = cast.length;
  // Insert repair beats right after the opening shot beat (or at the start) so
  // the character appears on screen early instead of only at the very end.
  let insertAt = 0;
  if (beats.length > 0 && beats[0].type === 'shot') insertAt = 1;

  cast.forEach((c, i) => {
    const id = c.id as string;
    // 1) Make sure they're staged (spread in an arc facing stage center).
    if (!staging[id]) {
      const angle = n <= 1 ? 0 : (i / (n - 1)) * Math.PI - Math.PI / 2; // -90°..+90°
      const radius = n <= 2 ? 0.85 : 1.1;
      staging[id] = {
        pos: [Math.round(Math.sin(angle) * radius * 100) / 100, 0, Math.round(Math.cos(angle) * radius * 0.4 * 100) / 100],
        face: cast[(i + 1) % n].id,
      };
    }
    // 2) Make sure they appear in at least one beat.
    if (!used.has(id)) {
      const gesture = VALID_GESTURES[(i + 1) % VALID_GESTURES.length];
      beats.splice(insertAt, 0, { type: 'action', who: id, do: gesture });
      insertAt++;
      used.add(id);
    }
  });

  scene0.staging = staging;
  scene0.beats = beats;
  out.scenes = [scene0, ...scenes.slice(1)];
  return out;
}

/** Coerce/repair minor LLM deviations so valid screenplays survive. */
function normalizeScreenplay(sp: Record<string, unknown>, fallbackCastIds: string[], idea = ''): Record<string, unknown> {
  const out = { ...sp };
  if (typeof out.title !== 'string' || !out.title) out.title = 'Untitled';

  const cast = Array.isArray(out.cast) ? (out.cast as Array<Record<string, unknown>>) : [];
  out.cast = cast.map((c, i) => {
    const entry: Record<string, unknown> = {
      id: typeof c.id === 'string' && c.id ? c.id : `c${i + 1}`,
      character: typeof c.character === 'string' && c.character ? c.character : (fallbackCastIds[0] ?? 'avatar_a'),
      voice: typeof c.voice === 'string' && c.voice ? c.voice : 'af_heart',
      name: typeof c.name === 'string' && c.name ? c.name : `Character ${i + 1}`,
    };
    if (typeof c.costume === 'string' && VALID_COSTUMES.includes(c.costume) && c.costume !== 'none') {
      entry.costume = c.costume;
    }
    if (typeof c.tint === 'string' && /^#[0-9a-fA-F]{6}$/.test(c.tint)) {
      entry.tint = c.tint;
    }
    if (typeof c.appearance === 'string' && c.appearance.trim()) {
      entry.appearance = c.appearance.trim();
    }
    if (typeof c.identity === 'string' && c.identity.trim()) {
      entry.identity = sanitizeIdentity(c.identity);
    }
    if (typeof c.defaultOutfit === 'string' && c.defaultOutfit.trim()) {
      entry.defaultOutfit = c.defaultOutfit.trim();
    }
    if (typeof c.seed === 'number' && Number.isFinite(c.seed)) {
      entry.seed = Math.floor(c.seed);
    }
    if (c.isNarrator === true || entry.id === 'narrator') {
      entry.isNarrator = true;
    }
    return entry;
  });

  const validCastIds = new Set(
    (out.cast as Array<Record<string, unknown>>).map((c) => c.id as string)
  );

  const scenes = Array.isArray(out.scenes) ? (out.scenes as Array<Record<string, unknown>>) : [];
  out.scenes = scenes.map((scene, si) => {
    const s = { ...scene };
    if (typeof s.id !== 'string' || !s.id) s.id = `s${si + 1}`;
    s.set = repairSet(s.set, idea);
    s.lighting = repairLighting(s.lighting, idea);
    const beats = Array.isArray(s.beats) ? (s.beats as Array<Record<string, unknown>>) : [];
    const firstCastId = (out.cast as Array<Record<string, unknown>>)[0]?.id as string | undefined;
    const VALID_TYPES = new Set(['shot', 'line', 'action', 'pause', 'emotion', 'sfx', 'title', 'move', 'cta']);
    s.beats = beats.map((b) => {
      const beat = { ...b };
      // Repair common LLM-invented beat types (e.g. narration, dialogue, sound, end_card, system)
      const rawType = typeof beat.type === 'string' ? beat.type.toLowerCase().trim() : '';
      if (rawType === 'narration' || rawType === 'narrator' || rawType === 'dialogue' || rawType === 'speech') {
        beat.type = 'line';
      } else if (rawType === 'sound' || rawType === 'audio') {
        beat.type = 'sfx';
      } else if (rawType === 'end_card' || rawType === 'endcard' || rawType === 'outro' || rawType === 'card') {
        beat.type = 'cta';
      } else if (rawType === 'system' || rawType === 'systembox' || rawType === 'notification') {
        beat.type = 'pause';
        if (typeof beat.seconds !== 'number') beat.seconds = 2.2;
        if (!beat.systemBox && typeof beat.text === 'string') {
          beat.systemBox = { title: 'SYSTEM NOTIFICATION', body: beat.text };
        }
      } else if (!VALID_TYPES.has(rawType)) {
        if (typeof beat.text === 'string' && beat.text.trim()) beat.type = 'line';
        else return null;
      } else {
        beat.type = rawType;
      }

      if (beat.type === 'line') {
        if (typeof beat.text !== 'string' || !beat.text.trim()) return null;
        if (typeof beat.who !== 'string' || !validCastIds.has(beat.who)) {
          beat.who = validCastIds.has('narrator') ? 'narrator' : (firstCastId ?? 'c1');
        }
      }
      if (beat.type === 'action' && (typeof beat.who !== 'string' || !validCastIds.has(beat.who))) {
        beat.who = firstCastId ?? 'c1';
      }
      if (typeof beat.emotion === 'string' && !VALID_EMOTIONS.includes(beat.emotion)) beat.emotion = 'neutral';
      if (typeof beat.gesture === 'string' && !VALID_GESTURES.includes(beat.gesture)) delete beat.gesture;
      if (typeof beat.camera === 'string' && !VALID_SHOTS.includes(beat.camera)) beat.camera = 'auto';
      if (beat.type === 'pause' && typeof beat.seconds !== 'number') beat.seconds = 0.5;
      if (beat.type === 'cta' && typeof beat.seconds !== 'number') beat.seconds = 4.0;
      if (beat.type === 'move') {
        // Repair/validate move beats: need a known cast id + a [x, 0, z] target.
        const to = beat.to;
        const okTo = Array.isArray(to) && to.length === 3 &&
          to.every((n) => typeof n === 'number' && Number.isFinite(n));
        if (typeof beat.who !== 'string' || !validCastIds.has(beat.who) || !okTo) {
          return null; // drop malformed move beats
        }
        beat.to = [to[0], 0, to[2]]; // keep characters on the ground plane
        if (typeof beat.seconds !== 'number' || beat.seconds <= 0) beat.seconds = 1.4;
      }
      return beat;
    }).filter((b): b is Record<string, unknown> => b !== null);
    return s;
  });

  return enforceCastUsage(out);
}

export function createLlmRouter(): Router {
  const router = Router();

  /** One LLM round-trip. Returns the raw message content or throws. */
  const callLlm = async (messages: Array<{ role: string; content: string }>): Promise<string> => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 300_000);
    let llmRes: Response;
    try {
      llmRes = await fetch(`${LLM_URL}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(LLM_API_KEY ? { Authorization: `Bearer ${LLM_API_KEY}` } : {}),
        },
        signal: controller.signal,
        body: JSON.stringify({
          model: LLM_MODEL,
          temperature: 0.75,
          max_tokens: 8192,
          response_format: { type: 'json_object' },
          messages,
        }),
      });
    } finally {
      clearTimeout(timeout);
    }
    if (!llmRes.ok) throw new Error(`HTTP_${llmRes.status}`);
    const data = (await llmRes.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = data.choices?.[0]?.message?.content;
    if (!content) throw new Error('EMPTY');
    return content;
  };

  router.post('/write', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const idea = typeof body.idea === 'string' ? body.idea.trim() : '';
    if (!idea) {
      res.status(400).json({ error: 'idea is required' });
      return;
    }
    if (idea.length > 2000) {
      res.status(400).json({ error: 'idea too long (max 2000 chars)' });
      return;
    }
    // 'auto' (or anything invalid) means "you decide" — the LLM picks from the
    // valid lists below. Explicit picks from the modal are treated as hints.
    const rawSet = typeof body.set === 'string' ? body.set : 'auto';
    const rawLighting = typeof body.lighting === 'string' ? body.lighting : 'auto';
    const set = VALID_SETS.includes(rawSet) ? rawSet : 'auto';
    const lighting = VALID_LIGHTING.includes(rawLighting) ? rawLighting : 'auto';
    const castIds = Array.isArray(body.castIds)
      ? (body.castIds as unknown[]).filter((x): x is string => typeof x === 'string' && !!x)
      : [];
    const durationSec = typeof body.durationSec === 'number' && body.durationSec > 0
      ? Math.min(300, Math.round(body.durationSec))
      : 30;

    const manifest = await loadCharacterManifest();
    const manifestIds = manifest.map((m) => m.id);
    if (manifestIds.length === 0) {
      res.status(500).json({ error: 'no characters available in characters.json' });
      return;
    }
    // Checked boxes narrow the candidate pool; unchecked = AI may use anyone.
    const usableCastIds = castIds.filter((id) => manifestIds.includes(id));
    const candidateIds = usableCastIds.length > 0 ? usableCastIds : manifestIds;
    const finalCastIds = candidateIds.slice(0, 6);

    const castHint = manifest
      .map((m) => `- character id "${m.id}" (${m.name}, default voice "${m.voice}")`)
      .join('\n');
    const candidateHint = finalCastIds
      .map((id) => {
        const m = manifest.find((x) => x.id === id);
        return `"${id}" (${m?.name ?? id})`;
      })
      .join(', ');

    const voiceHint = VOICE_INFO
      .map((v) => `${v.id} (${v.label}, ${v.accent} ${v.gender})`)
      .join(', ');
    const costumeHint = VALID_COSTUMES
      .map((c) => `${c} = ${COSTUME_HINTS[c]}`)
      .join('; ');

    const systemPrompt = [
      'You are a screenplay writer for a short comedy/skit movie studio.',
      'You output ONLY a single valid JSON object. No markdown, no code fences, no commentary.',
      '',
      'The JSON must match this exact schema:',
      '{',
      '  "title": string,',
      '  "format": { "aspect": "16:9", "width": 1920, "height": 1080, "fps": 30 },',
      '  "cast": [ { "id": string, "character": string, "voice": string, "name": string, "costume": string, "tint": string } ],',
      '  "scenes": [ {',
      '    "id": string, "set": string, "lighting": string, "music": null,',
      '    "staging": { "<castId>": { "pos": [x, 0, z], "face": "<otherCastId>" } },',
      '    "beats": [ ... ]',
      '  } ]',
      '}',
      '',
      'Beat objects (one per entry):',
      '  { "type": "shot", "camera": "<shot>" }',
      '  { "type": "line", "who": "<castId>", "emotion": "<emotion>", "gesture": "<gesture>", "anim": "<mocap>", "text": "...", "camera": "auto" }',
      '  { "type": "action", "who": "<castId>", "do": "<gesture>", "anim": "<mocap>", "face": "<optional: otherCastId or camera>" }',
      '  { "type": "move", "who": "<castId>", "to": [x, 0, z], "face": "<optional: otherCastId or camera>", "seconds": 1.4 }',
      '  { "type": "sfx", "name": "<sfx>" }',
      '  { "type": "cta", "title": "...", "subtitle": "...", "url": "...", "badge": "FREE · LINK IN BIO", "seconds": 3.5 }',
      '  { "type": "pause", "seconds": 0.5 }',
      '',
      `Valid emotions: ${VALID_EMOTIONS.join(', ')}.`,
      `Valid gestures: ${VALID_GESTURES.join(', ')}.`,
      `Valid mocap animations ("anim"): ${VALID_ANIMS.join(', ')}.`,
      `Valid comedic SFX ("sfx" beats): ${VALID_SFX.join(', ')}.`,
      `Valid shots: ${VALID_SHOTS.join(', ')}.`,
      `Valid sets: ${VALID_SETS.join(', ')}.`,
      `Valid lighting: ${VALID_LIGHTING.join(', ')}.`,
      '',
      'Optional inline "customSet" recipe (use when the story needs a custom location or specific vehicles/nature props not in the built-in sets):',
      '  "customSet": { "id": "custom", "name": "...", "outdoor": true/false, "floor": { "color": "#..." }, "walls": { "back": { "color": "#...", "z": -3.2 } }, "props": [ { "type": "<prop>", "pos": [x, 0, z], "rot": [0, rad, 0], "color": "#..." } ], "defaultLighting": "sunny" }',
      `Available 3D props for customSet: ${PROP_TYPES.join(', ')}.`,
      '',
      'Available VRM characters (use these exact ids for "character"):',
      castHint,
      '',
      `Available Kokoro voices for "cast[].voice" (pick one that fits each character): ${voiceHint}.`,
      '',
      'Available 3D costume presets for "cast[].costume" (omit or use "none" for the default outfit):',
      costumeHint,
      '',
      'Optional "cast[].tint" is a hex color like "#3b6ea5" that subtly tints the character\'s clothing.',
      '',
      'Rules:',
      '- "cast[].id" must be short lowercase ids like "alex" or "sam"; "cast[].character" must be one of the VRM character ids above.',
      '- You choose everything that fits the story: which VRM character models play each role, their "costume", their "voice", and the scene "set" + "lighting".',
      '- CAST SIZE: use 2-4 characters. If the idea mentions or implies a specific number of people, use EXACTLY that number. Longer ideas (60s+) suit 3-4 characters; short 20-30s ideas suit 2.',
      '- EVERY cast member must appear in the scene "staging" map AND have at least one "line" beat with dialogue. Never write a 3-person cast where only 2 of them appear or speak.',
      '- Pick VRM models whose look fits the role (use the names/descriptions above as hints, e.g. a formal character for a butler, a sporty one for a coach). Use DIFFERENT models for different roles.',
      '- Match costumes to the story: e.g. a firefighter wears "firefighter", a police officer wears "police", a builder wears "construction", a doctor wears "doctor", a chef wears "chef", a noir investigator wears "detective", an office worker wears "office", someone in a holiday special wears "santa". Always set "costume" when the role has a recognizable uniform or look.',
      '- VARY THE LOOKS: give each character a distinct costume and, when useful, a distinct "tint" so nobody looks identical. Mix it up — not every skit needs uniforms; "none" with a tint is valid too.',
      '- Match voices to the character: gender/accent should fit the role (e.g. use "am_santa" or a deep male voice for Santa, "bf_emma" for a British butler, etc.).',
      '- Choose the "set" and "lighting" that best fit the scene (e.g. an elevator story uses "elevator"; a sidewalk/car/hydrant story uses "sidewalk_day"; a construction story uses "construction_site"; a park/nature story uses "park_day"; a cafe uses "coffee_shop"). If the story needs specific vehicles or props (like a police_car + fire_truck, or a hospital_bed, or extra trees/flower_beds), include an inline "customSet" recipe using props from the catalog above!',
      '- MOVEMENT IS MANDATORY: characters must not stand frozen all scene. Include at least 2 "move" beats per scene (e.g. storming over, stepping aside, gathering in a circle, walking to the fridge) and use "action" beats with varied gestures (point, shrug, wave, hands_on_hips, nod, sit).',
      '- Staging: 2 characters ~0.85m apart; 3 characters in a triangle (~1m sides); 4 characters in a loose arc or diamond. Vary z positions (-0.4 to 0.4) so nobody is in a straight line. Use "move" beats to re-block mid-scene.',
      '- Every "line"/"action"/"move" beat "who" must reference a cast id.',
      '- For TikTok ads or promos: start with a punchy 3-second comedy hook, sprinkle 2-3 "sfx" beats (record_scratch, vine_boom, ding, rimshot) for comedic timing, pick expressive "anim" mocap clips on every line, and finish with a "cta" end card beat!',
      '- Keep dialogue short, punchy and natural.',
    ].join('\n');

    const setLine = set === 'auto'
      ? 'Set: you choose the best set and lighting for the idea from the valid lists above.'
      : `Set: ${set}. Lighting: ${lighting}.`;
    // Random creative angle so repeated generations never feel identical.
    const angle = COMEDY_ANGLES[Math.floor(Math.random() * COMEDY_ANGLES.length)];
    const castSizeHint = durationSec >= 60
      ? 'Use 3-4 characters unless the idea specifies otherwise.'
      : 'Use 2-3 characters unless the idea specifies otherwise.';
    const userPrompt = [
      `Write a screenplay of about ${durationSec} seconds.`,
      `Idea: ${idea}`,
      setLine,
      `Comedy angle for this script: ${angle}. Make the humor, pacing and character dynamics fit this angle.`,
      castSizeHint,
      `Candidate VRM characters: ${candidateHint}. Pick the characters that fit the story best and give each a short lowercase cast id (like "alex") and a display name.`,
      'Assign each cast member a fitting "costume", "voice" and optional "tint" based on the story context. Vary the looks between characters.',
      'Include "move" beats so characters walk around, and "action" beats with varied gestures so nobody stands frozen.',
      'Return ONLY the JSON object.',
    ].join('\n');

    /** Cast ids that actually speak (have a "line" beat) in the screenplay. */
    const speakersOf = (sp: Record<string, unknown>): Set<string> => {
      const used = new Set<string>();
      const scenes = Array.isArray(sp.scenes) ? (sp.scenes as Array<Record<string, unknown>>) : [];
      for (const scene of scenes) {
        const beats = Array.isArray(scene.beats) ? (scene.beats as Array<Record<string, unknown>>) : [];
        for (const b of beats) {
          if (b.type === 'line' && typeof b.who === 'string') used.add(b.who);
        }
      }
      return used;
    };

    try {
      const castIdsOf = (sp: Record<string, unknown>): string[] =>
        (Array.isArray(sp.cast) ? (sp.cast as Array<Record<string, unknown>>) : [])
          .map((c) => (typeof c.id === 'string' ? c.id : ''))
          .filter(Boolean);

      let normalized: Record<string, unknown> | null = null;
      const messages: Array<{ role: string; content: string }> = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ];

      // Up to 2 attempts: if the model writes a multi-character cast but only
      // gives dialogue to some of them, retry once with explicit feedback.
      for (let attempt = 0; attempt < 2; attempt++) {
        let content: string;
        try {
          content = await callLlm(messages);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.startsWith('HTTP_')) {
            res.status(502).json({ error: `llama-server returned ${msg.slice(5)}` });
            return;
          }
          if (msg === 'EMPTY') {
            res.status(502).json({ error: 'llama-server returned an empty response' });
            return;
          }
          throw err;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(stripFences(content));
        } catch {
          if (attempt === 0) {
            messages.push({ role: 'assistant', content });
            messages.push({ role: 'user', content: 'That was not valid JSON. Return ONLY the JSON object, no other text.' });
            continue;
          }
          res.status(502).json({ error: 'LLM did not return valid JSON. Try again.' });
          return;
        }

        const candidate = normalizeScreenplay(parsed as Record<string, unknown>, finalCastIds, idea);
        const validation = validateScreenplay(candidate);
        if (!validation.ok) {
          if (attempt === 0) {
            messages.push({ role: 'assistant', content });
            messages.push({
              role: 'user',
              content: `That screenplay failed validation:\n${validation.errors.join('\n')}\nFix these problems and return ONLY the corrected JSON object.`,
            });
            continue;
          }
          res.status(502).json({ error: 'LLM screenplay failed validation', details: validation.errors });
          return;
        }

        // Every cast member should speak; if not, one corrective retry.
        const allIds = castIdsOf(candidate);
        const speakers = speakersOf(candidate);
        const silent = allIds.filter((id) => !speakers.has(id));
        if (silent.length > 0 && attempt === 0) {
          console.log(`[llm] cast members without dialogue: ${silent.join(', ')} — retrying with feedback`);
          messages.push({ role: 'assistant', content });
          messages.push({
            role: 'user',
            content: `Your screenplay lists ${allIds.length} cast members (${allIds.join(', ')}) but only these speak: ${[...speakers].join(', ') || 'none'}. The characters ${silent.join(', ')} must each get at least one "line" beat with dialogue, and every cast member must appear in the scene staging. Rewrite the FULL screenplay JSON so all ${allIds.length} characters participate. Return ONLY the JSON object.`,
          });
          continue;
        }

        normalized = candidate;
        break;
      }

      if (!normalized) {
        res.status(502).json({ error: 'LLM did not produce a usable screenplay. Try again.' });
        return;
      }

      console.log(`[llm] generated screenplay "${(normalized as { title?: string }).title}" (${durationSec}s)`);
      res.json({ screenplay: normalized });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('abort')) {
        res.status(504).json({ error: 'llama-server timed out after 5 minutes' });
      } else {
        res.status(503).json({
          error: `Could not reach llama-server at ${LLM_URL}. Is it running? (${msg})`,
        });
      }
    }
  });

  // Adapt a book excerpt / chapter (LitRPG, fantasy, sci-fi, comedy) into a ready-to-render QwenMovieStudio screenplay!
  router.post('/book-to-skit', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const excerpt = typeof body.excerpt === 'string' ? body.excerpt.trim() : '';
    const bookTitle = typeof body.bookTitle === 'string' ? body.bookTitle.trim() : '';
    const author = typeof body.author === 'string' ? body.author.trim() : '';
    const mode = body.mode === 'episode' ? 'episode' : 'tiktok_hook';
    const requestedSeries = typeof body.seriesSlug === 'string' ? body.seriesSlug.trim() : '';
    const ctaUrl = typeof body.ctaUrl === 'string' && body.ctaUrl.trim()
      ? body.ctaUrl.trim()
      : 'Available on Kindle Unlimited';
    const coverDataUrl = typeof body.coverDataUrl === 'string' ? body.coverDataUrl : '';
    const litrpg = body.litrpg === true;
    // Optional story context (from Showrunner outline) so the adapter knows what this chapter is FOR.
    const ctxRaw = (body.storyContext && typeof body.storyContext === 'object') ? body.storyContext as Record<string, unknown> : {};
    const ctxStr = (k: string, max = 1200): string => (typeof ctxRaw[k] === 'string' ? (ctxRaw[k] as string).trim().slice(0, max) : '');
    const ctxNum = (k: string): number => (typeof ctxRaw[k] === 'number' && Number.isFinite(ctxRaw[k]) ? Math.floor(ctxRaw[k] as number) : 0);
    const story = {
      logline: ctxStr('logline', 400),
      chapterNumber: ctxNum('chapterNumber'),
      totalChapters: ctxNum('totalChapters'),
      chapterTitle: ctxStr('chapterTitle', 200),
      summary: ctxStr('summary'),
      keyScene: ctxStr('keyScene'),
      cliffhanger: ctxStr('cliffhanger'),
      previously: ctxStr('previously', 2000),
    };
    const hasStoryContext = Boolean(story.summary || story.keyScene || story.cliffhanger || story.previously);

    if (!excerpt) {
      res.status(400).json({ error: 'Please paste a book excerpt or chapter scene first.' });
      return;
    }
    if (excerpt.length > 15000) {
      res.status(400).json({ error: 'Excerpt is too long (max 15,000 chars — paste 1 scene or chapter section).' });
      return;
    }

    // Load existing Series Cast Bible if continuing a series (or matching bookTitle)
    const seriesSlug = requestedSeries
      ? slugifySeries(requestedSeries)
      : (bookTitle ? slugifySeries(bookTitle) : '');
    const existingBible: SeriesBible | null = seriesSlug ? await loadSeriesBible(seriesSlug) : null;
    const lockedCastPrompt = existingBible && existingBible.cast.length > 0
      ? [
          '',
          `LOCKED SERIES CAST BIBLE ("${existingBible.title}") — MANDATORY CONTINUITY:`,
          'For ANY returning character below, you MUST reuse their EXACT id, name, voice, identity, and seed!',
          'NEVER change their voice, age, face, hair color, or hair style. You may ONLY change their clothes per scene using "outfit" on a beat or "outfits" on a scene.',
          ...existingBible.cast.map((c) =>
            `- id: "${c.id}" | name: "${c.name}" | voice: "${c.voice}" | seed: ${c.seed} | LOCKED identity: "${c.identity}"${c.defaultOutfit ? ` | defaultOutfit: "${c.defaultOutfit}"` : ''}`
          ),
        ].join('\n')
      : '';

    const manifest = await loadCharacterManifest();
    const manifestIds = manifest.map((m) => m.id);
    const defaultChar = manifestIds[0] ?? 'avatar_c';
    const voiceHint = VOICE_INFO
      .map((v) => `${v.id} (${v.label}, ${v.accent} ${v.gender})`)
      .join(', ');

    const isHook = mode === 'tiktok_hook';
    const targetLines = isHook
      ? '6 to 9 punchy lines (30-55 seconds total)'
      : '16 to 24 clear, well-paced lines (90-150 seconds total)';

    const systemPrompt = [
      litrpg
        ? 'You are an expert BookTok trailer director & LitRPG/fantasy animation adapter.'
        : 'You are an expert cinematic screenwriter & animated series adapter.',
      'You convert a prose book excerpt into a QwenMovieStudio screenplay JSON.',
      'You output ONLY a single valid JSON object. No markdown, no code fences, no commentary.',
      '',
      'EXACT JSON SCHEMA:',
      '{',
      '  "title": "Short catchy episode/trailer title",',
      '  "format": { "aspect": "9:16", "width": 1080, "height": 1920, "fps": 30 },',
      '  "cast": [',
      '    {',
      '      "id": "narrator",',
      '      "character": "avatar_c",',
      '      "voice": "bm_george",',
      '      "name": "Narrator",',
      '      "isNarrator": true,',
      '      "appearance": "dramatic fantasy storyteller"',
      '    },',
      '    {',
      '      "id": "hero",',
      '      "character": "avatar_c",',
      '      "voice": "am_adam",',
      '      "name": "Character Name",',
      '      "identity": "28-year-old lean human male, sharp jawline, green eyes, messy dark brown hair, crooked grin",',
      '      "defaultOutfit": "dark leather dungeon armor, tattered traveler cloak"',
      '    }',
      '  ],',
      '  "scenes": [',
      '    {',
      '      "id": "s1",',
      '      "set": "street_night",',
      '      "setting": "rich visual description of THIS scene location & atmosphere (e.g. cramped wood-paneled suburban basement dojo with hanging bare bulb, OR circular white marble platform floating above golden clouds)",',
      '      "outfits": { "hero": "optional scene-specific outfit override if character changed clothes in this scene" },',
      '      "lighting": "moody",',
      '      "staging": { "hero": { "pos": [-0.7, 0, 0], "face": "camera" } },',
      '      "beats": [',
      '        { "type": "sfx", "name": "whoosh" },',
      '        {',
      '          "type": "line",',
      '          "who": "narrator",',
      '          "emotion": "neutral",',
      '          "camera": "wide",',
      '          "text": "Short punchy narration line...",',
      '          "visualPrompt": "vivid cinematic illustration of the exact dungeon, monster, magic spell, or scene happening right now (no text)"',
      '        },',
      '        {',
      '          "type": "line",',
      '          "who": "hero",',
      '          "emotion": "surprised",',
      '          "camera": "close_up",',
      litrpg
        ? '          "text": "Spoken dialogue line from the book!",'
        : '          "text": "Spoken dialogue line from the book!"',
      ...(litrpg ? ['          "systemBox": { "title": "SYSTEM NOTIFICATION", "body": "[LEVEL UP! +5 SNARK]" }'] : []),
      '        },',
      '        { "type": "sfx", "name": "ding" },',
      '        {',
      '          "type": "cta",',
      '          "seconds": 4.0,',
      '          "badge": "KINDLE UNLIMITED",',
      '          "title": "Book Title",',
      '          "subtitle": "Read the full LitRPG adventure today!",',
      '          "url": "Available on Kindle Unlimited"',
      '        }',
      '      ]',
      '    }',
      '  ]',
      '}',
      '',
      'RULES:',
      isHook
        ? `- Target ${targetLines}. Keep every spoken line crisp (6-18 words) so captions pop and pacing feels electric.`
        : `- Target ${targetLines}. Write complete, crystal-clear sentences (10-24 words each) — NO choppy poetic fragments, cryptic metaphors, or vague trailer soundbites!`,
      '- CLEAR STORYTELLING FIRST: Assume the viewer has NEVER read the book. Your opening 1-2 narrator lines MUST clearly introduce WHO the main character is, WHERE they are, and WHAT is at stake in plain, concrete English.',
      '- CAUSE -> ACTION -> CONSEQUENCE: Every scene and beat must connect logically to the previous one so the plot is effortless to follow from beginning to end. Do NOT jump randomly between unintroduced side characters.',
      '- NATURAL DIALOGUE ONLY: Characters only speak natural human dialogue (NEVER poetic self-narration like "Red across the visor, alarms screaming"). Put visual/action narration in "narrator" lines.',
      ...(hasStoryContext
        ? [
            '- USE THE CHAPTER PLAN: A CHAPTER PLAN is provided with the excerpt. Use it to decide which moments matter most. The KEY SCENE must be clearly dramatized on screen, the main plot beat must be unmistakable, and the episode must END on the planned CLIFFHANGER.',
            '- When trimming the prose to fit, cut descriptive flourishes and minor side moments FIRST — never cut the events that move the plot forward.',
            '- If a PREVIOUSLY recap is provided, the very first narrator line must briefly (one sentence) remind the viewer where the story left off before moving forward.',
          ]
        : []),
      `- Valid character fallback IDs (for 3D preview): ${manifestIds.slice(0, 8).join(', ')}.`,
      `- Valid Kokoro voices: ${voiceHint}. Give EVERY cast member a distinct voice! Use bm_george or am_adam for "narrator".`,
      '- EVERY speaking character in cast MUST separate permanent "identity" (age, face, exact hair color & hairstyle, build) from "defaultOutfit" (clothes/armor).',
      '- For "narrator" lines (and action/establishing moments), ALWAYS include a rich "visualPrompt" describing the exact scene, character action, or setting happening on screen (no text in image), AND if a cast member appears in that action shot, include "featuredWho": "their_cast_id" so ComfyUI locks their exact face/hair!',
      lockedCastPrompt,
      '- For character dialogue lines, omit "visualPrompt" (so the studio automatically frames that character using their locked "appearance" for Talking Sonic lip-sync!).',
      '- OPTIONAL 3D CEL-SHADED ACTION SHOTS (Auto-3D Director): For 2-4 big exterior narrator/action beats ONLY when they match one of these genres, you may ALSO attach `"scene3d": { "preset": "<id>" }` alongside `visualPrompt`:',
      '  * Space / sci-fi battle: `"orbital_patrol"` (fighters flying over Earth), `"dreadnought_reveal"` (giant alien warship looming), `"swarm_launch"` (enemy drones pouring out), `"space_dogfight"` (high-G barrel-roll dogfight).',
      '  * Train / locomotive chase or heist: `"train_chase"` (midnight steam train roaring through a moonlit canyon).',
      '  * Anime / martial arts / LitRPG magic duel (Dragon Ball Z style): `"dbz_powerup"` (flaring golden ki aura, levitating rocks, 360 orbit), `"dbz_flash_clash"` (high-speed teleport shockwave exchanges), `"dbz_beam_clash"` (massive cyan-gold vs. violet energy beam struggle!).',
      '  * NEVER attach `scene3d` to indoor talking scenes, quiet character moments, or genres that do not match the presets above.',
      litrpg
        ? '- LitRPG System Popups: whenever the excerpt has a level-up, stat gain, skill unlock, quest, damage number, or funny system message (at least 1-2 times if it fits!), attach "systemBox": { "title": "SYSTEM ALERT", "body": "..." } to that beat and put a { "type": "sfx", "name": "ding" } or "alert" right before it!'
        : '- STAY FAITHFUL TO THE STORY: DO NOT include systemBox popups, game stats, level-ups, or invented superpowers. Adapt the actual events, genre, quiet emotional beats, and dialogue from the excerpt faithfully, and NEVER break the fourth wall (no "Chapter two ends here").',
      `- Valid SFX names: ${VALID_SFX.join(', ')}. Use 2-4 well-placed SFX.`,
      `- Valid emotions: ${VALID_EMOTIONS.join(', ')}.`,
      isHook
        ? '- TIKTOK BOOK HOOK MODE: Start with an instant scroll-stopping hook in the first 3 seconds, build to a funny or intense cliffhanger, and END with a "cta" beat teasing the book!'
        : '- EPISODE SCENE MODE: Faithfully dramatize the scene with narrator prose + character dialogue, and finish with a brief "cta" title card.',
    ].join('\n');

    const userPrompt = [
      bookTitle ? `Book Title: "${bookTitle}"` : 'Book Title: (infer a punchy title from the excerpt)',
      author ? `Author: ${author}` : '',
      `CTA URL / Tagline: ${ctaUrl}`,
      `Mode: ${isHook ? 'TikTok Book Hook Trailer (30-55s cliffhanger)' : 'Animated Episode Scene (90-150s)'}`,
      ...(hasStoryContext
        ? [
            '',
            'CHAPTER PLAN (what this episode must accomplish):',
            story.logline ? `Series Logline: ${story.logline}` : '',
            story.chapterNumber
              ? `Episode: ${story.chapterNumber}${story.totalChapters ? ` of ${story.totalChapters}` : ''}${story.chapterTitle ? ` — "${story.chapterTitle}"` : ''}`
              : '',
            story.previously ? `PREVIOUSLY: ${story.previously}` : 'PREVIOUSLY: (This is the first episode — introduce the world and main character clearly.)',
            story.summary ? `MAIN PLOT BEAT: ${story.summary}` : '',
            story.keyScene ? `KEY SCENE (must be on screen): ${story.keyScene}` : '',
            story.cliffhanger ? `ENDING CLIFFHANGER (end here): ${story.cliffhanger}` : '',
          ]
        : []),
      '',
      'BOOK EXCERPT TO ADAPT:',
      '"""',
      excerpt,
      '"""',
      '',
      'Return ONLY the valid JSON screenplay object.',
    ].filter(Boolean).join('\n');

    try {
      const messages: Array<{ role: string; content: string }> = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ];

      let normalized: Record<string, unknown> | null = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        const content = await callLlm(messages);
        let parsed: unknown;
        try {
          parsed = JSON.parse(stripFences(content));
        } catch (parseErr) {
          console.warn(`[llm/book-to-skit] attempt ${attempt + 1} invalid JSON:`, parseErr, '\nRAW:', content.slice(0, 400));
          if (attempt === 0) {
            messages.push({ role: 'assistant', content });
            messages.push({ role: 'user', content: 'Invalid JSON. Return ONLY the raw JSON object.' });
            continue;
          }
          res.status(502).json({ error: 'LLM did not return valid JSON. Try again.' });
          return;
        }
        const candidate = normalizeScreenplay(parsed as Record<string, unknown>, [defaultChar], bookTitle || excerpt.slice(0, 200));
        const validation = validateScreenplay(candidate);
        if (!validation.ok) {
          console.warn(`[llm/book-to-skit] attempt ${attempt + 1} validation failed:`, validation.errors);
          if (attempt === 0) {
            messages.push({ role: 'assistant', content });
            messages.push({ role: 'user', content: `Fix these schema errors and return ONLY JSON:\n${validation.errors.join('\n')}` });
            continue;
          }
          res.status(502).json({ error: 'Book adaptation failed validation', details: validation.errors });
          return;
        }
        normalized = candidate;
        break;
      }

      if (!normalized) {
        res.status(502).json({ error: 'Could not adapt excerpt into a valid screenplay.' });
        return;
      }

      // If LitRPG mode is OFF, strip any stray systemBox popups the LLM may have emitted.
      if (!litrpg && Array.isArray(normalized.scenes)) {
        for (const sc of normalized.scenes as Array<Record<string, unknown>>) {
          if (Array.isArray(sc.beats)) {
            for (const bt of sc.beats as Array<Record<string, unknown>>) {
              if ('systemBox' in bt) delete bt.systemBox;
            }
          }
        }
      }

      const titleStr = String((normalized as { title?: string }).title || bookTitle || 'book-skit');
      const slug = titleStr.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'book-skit';

      // Hard-enforce Series Continuity: lock voice, identity, seed & character for returning cast,
      // and automatically merge any newly introduced characters into series/<seriesSlug>/bible.json!
      const effectiveSeriesSlug = seriesSlug || slug;
      const effectiveSeriesTitle = existingBible?.title || bookTitle || titleStr;
      const castArr = (normalized.cast as Array<Record<string, unknown>>) ?? [];
      if (existingBible) {
        const byId = new Map(existingBible.cast.map((c) => [c.id.toLowerCase(), c]));
        const byName = new Map(existingBible.cast.map((c) => [c.name.toLowerCase(), c]));
        for (const c of castArr) {
          const cid = typeof c.id === 'string' ? c.id.toLowerCase() : '';
          const cname = typeof c.name === 'string' ? c.name.toLowerCase() : '';
          const locked = byId.get(cid) ?? byName.get(cname);
          if (locked) {
            c.voice = locked.voice;
            c.character = locked.character;
            c.identity = locked.identity;
            c.seed = locked.seed;
            if (!c.defaultOutfit && locked.defaultOutfit) c.defaultOutfit = locked.defaultOutfit;
            if (locked.isNarrator) c.isNarrator = true;
          } else {
            c.seed = stableSeedForCharacter(effectiveSeriesSlug, String(c.id || cname || 'char'));
          }
        }
      } else {
        for (const c of castArr) {
          if (typeof c.seed !== 'number') {
            c.seed = stableSeedForCharacter(effectiveSeriesSlug, String(c.id || 'char'));
          }
        }
      }

      const updatedBible = await mergeCastIntoSeries(effectiveSeriesSlug, effectiveSeriesTitle, castArr);
      normalized.seriesSlug = updatedBible.slug;

      // Save optional book cover image into projects/<slug>/media/cover.png & attach to CTA beat!
      let coverUrl: string | null = null;
      if (coverDataUrl) {
        const m = coverDataUrl.match(/^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i);
        if (m) {
          const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
          const mediaDir = join(ROOT, 'projects', slug, 'media');
          await mkdir(mediaDir, { recursive: true });
          await writeFile(join(mediaDir, `cover.${ext}`), Buffer.from(m[2], 'base64'));
          coverUrl = `/projects/${slug}/media/cover.${ext}`;

          // Attach cover to the last CTA beat (or last line beat)
          const scenes = (normalized.scenes as Array<{ beats?: Array<Record<string, unknown>> }>) ?? [];
          const beats = scenes[0]?.beats ?? [];
          const ctaBeat = [...beats].reverse().find((b) => b.type === 'cta');
          if (ctaBeat) {
            ctaBeat.media = coverUrl;
            ctaBeat.mediaLabel = bookTitle || 'READ NOW';
          }
        }
      }

      console.log(`[llm/book-to-skit] adapted "${titleStr}" (${mode}) -> project "${slug}" (series: "${updatedBible.slug}")${hasStoryContext ? ' [with chapter plan + recap]' : ''}${litrpg ? ' [LitRPG]' : ''}`);
      res.json({ screenplay: normalized, suggestedProjectName: slug, coverUrl, seriesSlug: updatedBible.slug, seriesBible: updatedBible });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(503).json({
        error: `Could not reach llama-server at ${LLM_URL}. Is it running? (${msg})`,
      });
    }
  });

  return router;
}