/**
 * QwenMovieStudio main UI.
 *
 * Wires the Stage (3D), timeline playback, and all studio controls:
 * project selector, subtitles, cast/scene panels, transport, beat list editor,
 * raw JSON tab, preview camera and free orbit.
 */
import { Stage } from './stage';
import {
  loadCharacterManifest,
  type CharacterEntry,
} from './character';
import {
  prefetchScreenplayTts,
  buildTimeline,
  type Screenplay,
  type Timeline,
  type TimelineBeat,
  type PrefetchProgress,
} from './timeline';
import { SHOT_NAMES, type ShotName } from './camera';
import { GESTURE_NAMES, type GestureName } from './body';
import { EMOTION_NAMES, type EmotionName } from './face';
import {
  COSTUME_IDS,
  COSTUME_LABELS,
  TINT_SWATCHES,
  type CostumeId,
} from './wardrobe';
import { listSets, LIGHTING_PRESETS, type LightingPresetName } from './sets';
import { RENDER_FORMATS, renderToMp4 } from './render-client';
import { renderWithComfyUI, type ComfyStyleMode } from './comfy-render';
import { initBookDrop } from './book-drop';
import { initShowrunner } from './showrunner';

// ---------------------------------------------------------------------------
// DOM
// ---------------------------------------------------------------------------
const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const viewport = $('viewport');
const shotBadge = $('shot-badge');
const subtitleEl = $('subtitle');
const loadingOverlay = $('loading-overlay');
const loadingBar = $('loading-bar');
const loadingText = $('loading-text');
const loadStatus = $('load-status');

const projectSelect = $('project-select') as HTMLSelectElement;
const subtitlesToggle = $('subtitles-toggle') as HTMLInputElement;
const castList = $('cast-list');
const setSelect = $('set-select') as HTMLSelectElement;
const lightingSelect = $('lighting-select') as HTMLSelectElement;

const playBtn = $('play-btn') as HTMLButtonElement;
const restartBtn = $('restart-btn') as HTMLButtonElement;
const scrub = $('scrub') as HTMLInputElement;
const timeDisplay = $('time-display');
const previewCamera = $('preview-camera') as HTMLSelectElement;
const freeOrbit = $('free-orbit') as HTMLInputElement;

const tabBeats = $('tab-beats') as HTMLButtonElement;
const tabJson = $('tab-json') as HTMLButtonElement;
const beatList = $('beat-list');
const jsonTab = $('json-tab');
const jsonEditor = $('json-editor') as HTMLTextAreaElement;
const jsonApply = $('json-apply') as HTMLButtonElement;
const jsonSave = $('json-save') as HTMLButtonElement;
const jsonError = $('json-error');

const saveBtn = $('save-btn') as HTMLButtonElement;
const newBtn = $('new-btn') as HTMLButtonElement;
const aiWriteBtn = $('ai-write-btn') as HTMLButtonElement;
const bookSkitBtn = $('book-skit-btn') as HTMLButtonElement;
const engineSelect = $('engine-select') as HTMLSelectElement;
const renderFormatSelect = $('render-format') as HTMLSelectElement;
const renderBtn = $('render-btn') as HTMLButtonElement;

const aiModal = $('ai-modal');
const aiIdea = $('ai-idea') as HTMLTextAreaElement;
const aiSet = $('ai-set') as HTMLSelectElement;
const aiLighting = $('ai-lighting') as HTMLSelectElement;
const aiDuration = $('ai-duration') as HTMLInputElement;
const aiCast = $('ai-cast');
const aiGenerate = $('ai-generate') as HTMLButtonElement;
const aiCancel = $('ai-cancel') as HTMLButtonElement;
const aiError = $('ai-error');

const bookModal = $('book-modal');
const bookSeriesSelect = $('book-series') as HTMLSelectElement;
const bookTitleInput = $('book-title') as HTMLInputElement;
const bookModeSelect = $('book-mode') as HTMLSelectElement;
const bookFormatSelect = $('book-format') as HTMLSelectElement;
const bookEngineSelect = $('book-engine') as HTMLSelectElement;
const bookCtaInput = $('book-cta') as HTMLInputElement;
const saveSeriesBtn = $('save-series-btn') as HTMLButtonElement;
const bookCoverFile = $('book-cover-file') as HTMLInputElement;
const bookTextFile = $('book-text-file') as HTMLInputElement;
const bookExcerpt = $('book-excerpt') as HTMLTextAreaElement;
const bookGenerate = $('book-generate') as HTMLButtonElement;
const bookCancel = $('book-cancel') as HTMLButtonElement;
const bookError = $('book-error');

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
let stage: Stage;
let manifest: CharacterEntry[] = [];
let characterEntries = new Map<string, CharacterEntry>();
let currentProject = '';
let screenplay: Screenplay | null = null;
let timeline: Timeline | null = null;
let subtitlesOn = true;
let scrubbing = false;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function fmtTime(s: number): string {
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${String(sec).padStart(2, '0')}`;
}

function setStatus(msg: string): void {
  loadStatus.textContent = msg;
}

function showLoading(show: boolean): void {
  loadingOverlay.hidden = !show;
}

function setProgress(p: PrefetchProgress): void {
  const pct = p.total > 0 ? Math.round((p.done / p.total) * 100) : 0;
  loadingBar.style.width = `${pct}%`;
  loadingText.textContent = p.currentText
    ? `Generating speech ${p.done + 1}/${p.total}: "${p.currentText.slice(0, 40)}${p.currentText.length > 40 ? '…' : ''}"`
    : `Loading… ${p.done}/${p.total}`;
}

// ---------------------------------------------------------------------------
// Stage callbacks
// ---------------------------------------------------------------------------
const stageCallbacks = {
  onSubtitle: (_text: string | null, _speakerName?: string) => {
    // Kinetic TikTok captions are rendered directly on the Stage's 2D overlay canvas
    // (both in live preview and burned into the exported MP4). Keep the legacy DOM bar hidden.
    subtitleEl.hidden = true;
  },
  onShot: (shot: ShotName) => {
    shotBadge.textContent = shot.replace(/_/g, ' ');
  },
  onTime: (time: number, duration: number, playing: boolean) => {
    timeDisplay.textContent = `${fmtTime(time)} / ${fmtTime(duration)}`;
    if (!scrubbing) {
      scrub.value = duration > 0 ? String(Math.round((time / duration) * 1000)) : '0';
    }
    playBtn.textContent = playing ? 'Pause' : 'Play';
    highlightActiveBeat(time);
  },
  onEnd: () => {
    playBtn.textContent = 'Play';
  },
};

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// ---------------------------------------------------------------------------
// Project loading
// ---------------------------------------------------------------------------
async function loadProjectList(): Promise<void> {
  const res = await fetch('/api/projects');
  if (!res.ok) throw new Error(`projects: HTTP ${res.status}`);
  const data = (await res.json()) as { projects: Array<{ name: string; title: string }> };
  projectSelect.innerHTML = '';
  for (const p of data.projects) {
    const opt = document.createElement('option');
    opt.value = p.name;
    opt.textContent = p.title;
    projectSelect.appendChild(opt);
  }
}

async function loadProject(name: string): Promise<void> {
  currentProject = name;
  showLoading(true);
  loadingBar.style.width = '0%';
  loadingText.textContent = 'Loading screenplay…';
  setStatus('Loading…');

  try {
    const res = await fetch(`/api/projects/${name}`);
    if (!res.ok) throw new Error(`project '${name}': HTTP ${res.status}`);
    screenplay = (await res.json()) as Screenplay;

    // Pre-fetch TTS for all lines (cached server-side after first run).
    const assets = await prefetchScreenplayTts(screenplay, setProgress);

    // Build the deterministic timeline.
    timeline = buildTimeline(screenplay, assets);

    // Load the cast into the stage.
    await stage.loadCast(screenplay, characterEntries);

    // Load the timeline + first scene's set/lighting.
    stage.loadTimeline(timeline);
    const firstScene = screenplay.scenes[0];
    if (firstScene?.customSet) {
      stage.setCustomSet(firstScene.customSet);
    } else if (firstScene?.set) {
      await stage.setSet(firstScene.set);
      setSelect.value = firstScene.set;
    }
    if (firstScene?.lighting) {
      stage.setLighting(firstScene.lighting as LightingPresetName);
      lightingSelect.value = firstScene.lighting;
    }

    renderBeatList();
    renderCastList();
    jsonEditor.value = JSON.stringify(screenplay, null, 2);
    jsonError.textContent = '';

    showLoading(false);
    setStatus(`"${screenplay.title}" ready`);
  } catch (err) {
    showLoading(false);
    setStatus('Load failed');
    loadingText.textContent = err instanceof Error ? err.message : String(err);
    console.error(err);
  }
}

// ---------------------------------------------------------------------------
// Cast panel
// ---------------------------------------------------------------------------
interface VoiceInfo {
  id: string;
  label: string;
  accent: string;
  gender: string;
}

let cachedVoices: VoiceInfo[] | null = null;

async function fetchVoices(): Promise<VoiceInfo[]> {
  if (cachedVoices) return cachedVoices;
  try {
    const res = await fetch('/api/voices');
    if (res.ok) {
      const raw = ((await res.json()) as { voices?: unknown }).voices;
      // Support both the rich [{id,label,accent,gender}] and legacy [string] formats.
      if (Array.isArray(raw)) {
        cachedVoices = raw.map((v) =>
          typeof v === 'string'
            ? { id: v, label: v, accent: v.startsWith('b') ? 'British' : 'US', gender: v[1] === 'f' ? 'female' : 'male' }
            : (v as VoiceInfo)
        );
        return cachedVoices;
      }
    }
  } catch {
    // fall through to defaults
  }
  cachedVoices = [
    { id: 'af_heart', label: 'Heart', accent: 'US', gender: 'female' },
    { id: 'am_michael', label: 'Michael', accent: 'US', gender: 'male' },
  ];
  return cachedVoices;
}

/** Build a voice <select> with friendly labels grouped by accent + gender. */
async function buildVoiceSelect(member: VoiceInfo | undefined, onChange: (id: string) => void): Promise<HTMLSelectElement> {
  const voices = await fetchVoices();
  const sel = document.createElement('select');
  const groups: Array<{ name: string; match: (v: VoiceInfo) => boolean }> = [
    { name: 'US Female', match: (v) => v.accent === 'US' && v.gender === 'female' },
    { name: 'US Male', match: (v) => v.accent === 'US' && v.gender === 'male' },
    { name: 'British Female', match: (v) => v.accent === 'British' && v.gender === 'female' },
    { name: 'British Male', match: (v) => v.accent === 'British' && v.gender === 'male' },
  ];
  for (const g of groups) {
    const members = voices.filter(g.match);
    if (members.length === 0) continue;
    const og = document.createElement('optgroup');
    og.label = g.name;
    for (const v of members) {
      const opt = document.createElement('option');
      opt.value = v.id;
      opt.textContent = `${v.label} (${v.id})`;
      if (member && v.id === member.id) opt.selected = true;
      og.appendChild(opt);
    }
    sel.appendChild(og);
  }
  // If the member's voice isn't in any group, append it as a stray option.
  if (member && !voices.some((v) => v.id === member.id)) {
    const opt = document.createElement('option');
    opt.value = member.id;
    opt.textContent = member.id;
    opt.selected = true;
    sel.appendChild(opt);
  }
  sel.addEventListener('change', () => onChange(sel.value));
  return sel;
}

function renderCastList(): void {
  if (!screenplay) return;
  castList.innerHTML = '';
  for (const member of screenplay.cast) {
    const item = document.createElement('div');
    item.className = 'cast-item';

    const name = document.createElement('div');
    name.className = 'cast-name';
    name.textContent = member.name;
    item.appendChild(name);

    // Character (VRM model) dropdown.
    const charLabel = document.createElement('label');
    charLabel.className = 'field';
    charLabel.textContent = 'Model';
    item.appendChild(charLabel);
    const charSelect = document.createElement('select');
    for (const entry of manifest) {
      const opt = document.createElement('option');
      opt.value = entry.id;
      opt.textContent = entry.name;
      if (entry.id === member.character) opt.selected = true;
      charSelect.appendChild(opt);
    }
    charSelect.addEventListener('change', () => {
      const entry = characterEntries.get(charSelect.value);
      if (entry && stage) void stage.swapCharacterModel(member.id, entry);
    });
    item.appendChild(charSelect);

    // Costume dropdown.
    const costumeLabel = document.createElement('label');
    costumeLabel.className = 'field';
    costumeLabel.textContent = 'Costume';
    item.appendChild(costumeLabel);
    const costumeSelect = document.createElement('select');
    for (const c of COSTUME_IDS) {
      const opt = document.createElement('option');
      opt.value = c;
      opt.textContent = COSTUME_LABELS[c];
      if ((member.costume ?? 'none') === c) opt.selected = true;
      costumeSelect.appendChild(opt);
    }
    costumeSelect.addEventListener('change', () => {
      member.costume = costumeSelect.value;
      stage.setCostume(member.id, costumeSelect.value as CostumeId);
      jsonEditor.value = JSON.stringify(screenplay, null, 2);
    });
    item.appendChild(costumeSelect);

    // Outfit tint swatches.
    const tintLabel = document.createElement('label');
    tintLabel.className = 'field';
    tintLabel.textContent = 'Outfit Tint';
    item.appendChild(tintLabel);
    const tintRow = document.createElement('div');
    tintRow.className = 'tint-row';
    for (const sw of TINT_SWATCHES) {
      const swatch = document.createElement('button');
      swatch.type = 'button';
      swatch.className = 'tint-swatch';
      swatch.title = sw.label;
      swatch.style.background = sw.css;
      const current = member.tint ?? 'none';
      if (current === sw.value) swatch.classList.add('active');
      swatch.addEventListener('click', () => {
        member.tint = sw.value === 'none' ? undefined : sw.value;
        stage.setOutfitTint(member.id, sw.value === 'none' ? null : sw.value);
        tintRow.querySelectorAll('.tint-swatch').forEach((b) => b.classList.remove('active'));
        swatch.classList.add('active');
        jsonEditor.value = JSON.stringify(screenplay, null, 2);
      });
      tintRow.appendChild(swatch);
    }
    item.appendChild(tintRow);

    // Voice dropdown (grouped, friendly labels).
    const voiceLabel = document.createElement('label');
    voiceLabel.className = 'field';
    voiceLabel.textContent = 'Voice';
    item.appendChild(voiceLabel);
    const voiceHolder = document.createElement('div');
    item.appendChild(voiceHolder);
    void buildVoiceSelect({ id: member.voice, label: member.voice, accent: '', gender: '' }, (id) => {
      member.voice = id;
      // Mark the timeline as needing a rebuild so new lines use the new voice.
      jsonEditor.value = JSON.stringify(screenplay, null, 2);
    }).then((sel) => voiceHolder.appendChild(sel));

    castList.appendChild(item);
  }
}

// ---------------------------------------------------------------------------
// Beat list
// ---------------------------------------------------------------------------
function renderBeatList(): void {
  if (!timeline) return;
  beatList.innerHTML = '';
  const castById = new Map(timeline.cast.map((c) => [c.id, c]));

  for (const beat of timeline.beats) {
    const el = document.createElement('div');
    el.className = 'beat';
    el.dataset.index = String(beat.index);

    const meta = document.createElement('div');
    meta.className = 'beat-meta';
    const typeSpan = document.createElement('span');
    typeSpan.className = `beat-type ${beat.type}`;
    typeSpan.textContent = beat.type;
    meta.appendChild(typeSpan);
    if (beat.who) {
      const who = document.createElement('span');
      who.textContent = castById.get(beat.who)?.name ?? beat.who;
      meta.appendChild(who);
    }
    if (beat.emotion) {
      const em = document.createElement('span');
      em.textContent = `· ${beat.emotion}`;
      meta.appendChild(em);
    }
    el.appendChild(meta);

    const text = document.createElement('div');
    text.className = 'beat-text';
    if (beat.type === 'line') text.textContent = beat.text ?? '';
    else if (beat.type === 'action') text.textContent = `${beat.who ?? ''}: ${beat.do ?? ''}${beat.face ? ` (faces ${beat.face})` : ''}`;
    else if (beat.type === 'pause') text.textContent = `pause ${beat.seconds ?? 0}s`;
    else if (beat.type === 'shot') text.textContent = `shot: ${beat.camera ?? 'auto'}`;
    else if (beat.type === 'move') {
      const who = castById.get(beat.who ?? '')?.name ?? beat.who ?? '?';
      const to = beat.to ? `[${beat.to.map((n) => n.toFixed(1)).join(', ')}]` : '?';
      text.textContent = `${who} walks to ${to}${beat.face ? ` (faces ${beat.face})` : ''}`;
    } else text.textContent = beat.type;
    el.appendChild(text);

    // Editor (for line/action beats).
    if (beat.type === 'line' || beat.type === 'action') {
      const editor = document.createElement('div');
      editor.className = 'beat-editor';

      if (beat.type === 'line') {
        const ta = document.createElement('textarea');
        ta.value = beat.text ?? '';
        ta.dataset.field = 'text';
        editor.appendChild(ta);
      }

      const row = document.createElement('div');
      row.className = 'row';

      if (beat.type === 'line') {
        const emoSel = document.createElement('select');
        emoSel.dataset.field = 'emotion';
        for (const e of EMOTION_NAMES) {
          const opt = document.createElement('option');
          opt.value = e;
          opt.textContent = e;
          if (e === beat.emotion) opt.selected = true;
          emoSel.appendChild(opt);
        }
        row.appendChild(emoSel);
      }

      const gestSel = document.createElement('select');
      gestSel.dataset.field = 'gesture';
      for (const g of GESTURE_NAMES) {
        const opt = document.createElement('option');
        opt.value = g;
        opt.textContent = g;
        if (g === beat.gesture) opt.selected = true;
        gestSel.appendChild(opt);
      }
      row.appendChild(gestSel);

      const camSel = document.createElement('select');
      camSel.dataset.field = 'camera';
      const autoOpt = document.createElement('option');
      autoOpt.value = 'auto';
      autoOpt.textContent = 'auto';
      camSel.appendChild(autoOpt);
      for (const s of SHOT_NAMES) {
        const opt = document.createElement('option');
        opt.value = s;
        opt.textContent = s.replace(/_/g, ' ');
        if (s === beat.camera) opt.selected = true;
        camSel.appendChild(opt);
      }
      row.appendChild(camSel);

      editor.appendChild(row);

      const applyBtn = document.createElement('button');
      applyBtn.textContent = 'Apply & replay';
      applyBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        applyBeatEdit(beat, editor);
      });
      editor.appendChild(applyBtn);

      el.appendChild(editor);
    }

    // Click to seek + toggle editor.
    el.addEventListener('click', () => {
      const wasEditing = el.classList.contains('editing');
      beatList.querySelectorAll('.beat').forEach((b) => b.classList.remove('editing'));
      if (!wasEditing) el.classList.add('editing');
      stage.seek(beat.start);
    });

    beatList.appendChild(el);
  }
}

function highlightActiveBeat(time: number): void {
  if (!timeline) return;
  let activeIndex = -1;
  for (const b of timeline.beats) {
    if (time >= b.start && time < b.end) {
      activeIndex = b.index;
      break;
    }
  }
  beatList.querySelectorAll('.beat').forEach((el) => {
    const idx = Number((el as HTMLElement).dataset.index);
    el.classList.toggle('active', idx === activeIndex);
  });
}

/** Apply edits from a beat's editor back into the screenplay, then rebuild. */
async function applyBeatEdit(beat: TimelineBeat, editor: HTMLElement): Promise<void> {
  if (!screenplay || !timeline) return;
  // Find the source beat in the screenplay.
  const scene = screenplay.scenes[0];
  const source = scene.beats[beat.index];
  if (!source) return;

  const ta = editor.querySelector('textarea[data-field="text"]') as HTMLTextAreaElement | null;
  if (ta) source.text = ta.value;
  const emoSel = editor.querySelector('select[data-field="emotion"]') as HTMLSelectElement | null;
  if (emoSel) source.emotion = emoSel.value;
  const gestSel = editor.querySelector('select[data-field="gesture"]') as HTMLSelectElement | null;
  if (gestSel) source.gesture = gestSel.value;
  const camSel = editor.querySelector('select[data-field="camera"]') as HTMLSelectElement | null;
  if (camSel) source.camera = camSel.value;

  // Rebuild: re-fetch TTS (cached), rebuild timeline, reload.
  await rebuildFromScreenplay();
}

async function rebuildFromScreenplay(): Promise<void> {
  if (!screenplay) return;
  showLoading(true);
  loadingBar.style.width = '0%';
  loadingText.textContent = 'Rebuilding timeline…';
  try {
    const assets = await prefetchScreenplayTts(screenplay, setProgress);
    timeline = buildTimeline(screenplay, assets);
    stage.loadTimeline(timeline);
    renderBeatList();
    jsonEditor.value = JSON.stringify(screenplay, null, 2);
    showLoading(false);
    setStatus('Timeline updated');
  } catch (err) {
    showLoading(false);
    setStatus('Rebuild failed');
    console.error(err);
  }
}

// ---------------------------------------------------------------------------
// JSON tab
// ---------------------------------------------------------------------------
function applyJson(): void {
  jsonError.textContent = '';
  try {
    const parsed = JSON.parse(jsonEditor.value) as Screenplay;
    screenplay = parsed;
    void rebuildFromScreenplay();
  } catch (err) {
    jsonError.textContent = err instanceof Error ? err.message : String(err);
  }
}

async function saveJson(): Promise<void> {
  jsonError.textContent = '';
  try {
    const parsed = JSON.parse(jsonEditor.value);
    const res = await fetch(`/api/projects/${currentProject}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(parsed),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(err.details ? err.details.join('\n') : (err.error ?? res.statusText));
    }
    jsonError.textContent = '';
    setStatus('Saved to disk');
  } catch (err) {
    jsonError.textContent = err instanceof Error ? err.message : String(err);
  }
}

// ---------------------------------------------------------------------------
// Scene panel
// ---------------------------------------------------------------------------
async function initScenePanel(): Promise<void> {
  const sets = await listSets();
  setSelect.innerHTML = '';
  for (const s of sets) {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = s.name;
    setSelect.appendChild(opt);
  }
  setSelect.addEventListener('change', () => void stage.setSet(setSelect.value));

  lightingSelect.innerHTML = '';
  for (const p of LIGHTING_PRESETS) {
    const opt = document.createElement('option');
    opt.value = p;
    opt.textContent = p;
    lightingSelect.appendChild(opt);
  }
  lightingSelect.addEventListener('change', () => stage.setLighting(lightingSelect.value as LightingPresetName));
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------
function initTransport(): void {
  playBtn.addEventListener('click', () => {
    if (stage.playing) stage.pause();
    else stage.play();
    playBtn.textContent = stage.playing ? 'Pause' : 'Play';
  });

  restartBtn.addEventListener('click', () => {
    stage.stop();
    stage.play();
    playBtn.textContent = 'Pause';
  });

  scrub.addEventListener('input', () => {
    scrubbing = true;
    const t = (Number(scrub.value) / 1000) * stage.duration;
    stage.seek(t);
  });
  scrub.addEventListener('change', () => {
    scrubbing = false;
  });

  previewCamera.innerHTML = '';
  const autoOpt = document.createElement('option');
  autoOpt.value = 'auto';
  autoOpt.textContent = 'camera: auto';
  previewCamera.appendChild(autoOpt);
  for (const s of SHOT_NAMES) {
    const opt = document.createElement('option');
    opt.value = s;
    opt.textContent = s.replace(/_/g, ' ');
    previewCamera.appendChild(opt);
  }
  previewCamera.addEventListener('change', () => {
    const v = previewCamera.value;
    stage.setPreviewShot(v === 'auto' ? 'auto' : (v as ShotName));
  });

  freeOrbit.addEventListener('change', () => {
    stage.setFreeOrbit(freeOrbit.checked);
  });
}

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------
function initTabs(): void {
  tabBeats.addEventListener('click', () => {
    tabBeats.classList.add('active');
    tabJson.classList.remove('active');
    beatList.style.display = '';
    jsonTab.classList.remove('visible');
  });
  tabJson.addEventListener('click', () => {
    tabJson.classList.add('active');
    tabBeats.classList.remove('active');
    beatList.style.display = 'none';
    jsonTab.classList.add('visible');
  });
  jsonApply.addEventListener('click', applyJson);
  jsonSave.addEventListener('click', () => void saveJson());
}

// ---------------------------------------------------------------------------
// Project save / new
// ---------------------------------------------------------------------------
let rendering = false;

/** Parse the JSON editor and PUT it to /api/projects/:name. Returns true on success. */
async function saveCurrentProject(): Promise<boolean> {
  if (!currentProject) {
    setStatus('No project selected');
    return false;
  }
  jsonError.textContent = '';
  try {
    const parsed = JSON.parse(jsonEditor.value);
    const res = await fetch(`/api/projects/${currentProject}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(parsed),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(err.details ? err.details.join('\n') : (err.error ?? res.statusText));
    }
    setStatus(`Saved "${currentProject}"`);
    return true;
  } catch (err) {
    jsonError.textContent = err instanceof Error ? err.message : String(err);
    setStatus('Save failed');
    return false;
  }
}

function starterScreenplay(title: string): Screenplay {
  const first = manifest[0];
  const second = manifest[1] ?? manifest[0];
  return {
    title,
    format: { aspect: '16:9', width: 1920, height: 1080, fps: 30 },
    cast: [
      { id: 'alex', character: first?.id ?? 'avatar_c', voice: first?.voice ?? 'am_michael', name: 'Alex' },
      { id: 'sam', character: second?.id ?? 'avatar_a', voice: second?.voice ?? 'af_heart', name: 'Sam' },
    ],
    scenes: [
      {
        id: 's1',
        set: 'office_day',
        lighting: 'sitcom',
        music: null,
        staging: {
          alex: { pos: [-0.85, 0, 0], face: 'sam' },
          sam: { pos: [0.85, 0, 0], face: 'alex' },
        },
        beats: [
          { type: 'shot', camera: 'two_shot' },
          { type: 'line', who: 'alex', emotion: 'happy', text: 'Hello! This is a new project.', camera: 'auto' },
          { type: 'line', who: 'sam', emotion: 'relaxed', text: 'Edit me in the beats panel, then hit Render MP4.', camera: 'close_up' },
        ],
      },
    ],
  };
}

async function newProject(): Promise<void> {
  const name = window.prompt('New project folder name (lowercase, dashes):', 'my-new-project');
  if (!name) return;
  const clean = name.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!clean) {
    setStatus('Invalid project name');
    return;
  }
  const title = window.prompt('Project title:', clean.replace(/-/g, ' ')) ?? clean;

  screenplay = starterScreenplay(title.trim() || clean);
  currentProject = clean;
  jsonEditor.value = JSON.stringify(screenplay, null, 2);
  jsonError.textContent = '';

  await loadProjectList();
  projectSelect.value = clean;
  await rebuildFromScreenplay();
  setStatus(`New project "${clean}" - press Save to write it to disk`);
}

// ---------------------------------------------------------------------------
// Write with AI
// ---------------------------------------------------------------------------
function initAiModal(): void {
  // Set + lighting dropdowns ("auto" = the AI decides from the story).
  void (async () => {
    const sets = await listSets();
    aiSet.innerHTML = '';
    const autoSet = document.createElement('option');
    autoSet.value = 'auto';
    autoSet.textContent = '✨ Auto (AI picks)';
    aiSet.appendChild(autoSet);
    for (const s of sets) {
      const opt = document.createElement('option');
      opt.value = s.id;
      opt.textContent = s.name;
      aiSet.appendChild(opt);
    }
  })();
  aiLighting.innerHTML = '';
  const autoLight = document.createElement('option');
  autoLight.value = 'auto';
  autoLight.textContent = '✨ Auto (AI picks)';
  aiLighting.appendChild(autoLight);
  for (const p of LIGHTING_PRESETS) {
    const opt = document.createElement('option');
    opt.value = p;
    opt.textContent = p;
    aiLighting.appendChild(opt);
  }

  // Cast checkboxes (optional): unchecked = the AI may use any character.
  aiCast.innerHTML = '';
  for (const entry of manifest) {
    const label = document.createElement('label');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = entry.id;
    cb.checked = false;
    label.appendChild(cb);
    label.appendChild(document.createTextNode(` ${entry.name}`));
    aiCast.appendChild(label);
  }

  aiWriteBtn.addEventListener('click', () => {
    aiError.textContent = '';
    aiModal.hidden = false;
    aiIdea.focus();
  });
  aiCancel.addEventListener('click', () => {
    aiModal.hidden = true;
  });
  aiModal.addEventListener('click', (e) => {
    if (e.target === aiModal) aiModal.hidden = true;
  });

  aiGenerate.addEventListener('click', () => void generateWithAi());
}

async function generateWithAi(): Promise<void> {
  aiError.textContent = '';
  const idea = aiIdea.value.trim();
  if (!idea) {
    aiError.textContent = 'Type an idea first.';
    return;
  }
  // No checkboxes = "let the AI choose the cast" (sent as an empty list).
  const castIds = Array.from(aiCast.querySelectorAll('input[type="checkbox"]:checked'))
    .map((cb) => (cb as HTMLInputElement).value);
  const durationSec = Math.max(5, Math.min(300, Number(aiDuration.value) || 30));

  aiGenerate.disabled = true;
  aiGenerate.textContent = 'Generating…';
  setStatus('Writing with AI…');
  try {
    const res = await fetch('/api/llm/write', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idea, set: aiSet.value, lighting: aiLighting.value, castIds, durationSec }),
    });
    const data = (await res.json()) as { screenplay?: Screenplay; error?: string; details?: string[] };
    if (!res.ok || !data.screenplay) {
      throw new Error(data.details ? data.details.join('\n') : (data.error ?? `HTTP ${res.status}`));
    }

    screenplay = data.screenplay;
    aiModal.hidden = true;

    // Reserve a fresh project name (dedupe against existing projects).
    const base = (screenplay.title || 'ai-screenplay').toLowerCase()
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'ai-screenplay';
    let name = base;
    let n = 2;
    const existing = new Set(Array.from(projectSelect.options).map((o) => o.value));
    while (existing.has(name)) name = `${base}-${n++}`;
    currentProject = name;

    jsonEditor.value = JSON.stringify(screenplay, null, 2);
    jsonError.textContent = '';

    // Persist to disk immediately (projects/<name>/screenplay.json) so the
    // script survives refreshes and shows up in the project list.
    const saveRes = await fetch(`/api/projects/${name}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(screenplay),
    });
    if (!saveRes.ok) {
      const err = await saveRes.json().catch(() => ({ error: saveRes.statusText }));
      throw new Error(err.details ? err.details.join('\n') : (err.error ?? `save failed: HTTP ${saveRes.status}`));
    }

    await loadProjectList();
    projectSelect.value = name;
    await rebuildFromScreenplay();
    setStatus(`AI screenplay "${screenplay.title}" saved to disk as project "${name}"`);
  } catch (err) {
    aiError.textContent = err instanceof Error ? err.message : String(err);
    setStatus('AI write failed');
  } finally {
    aiGenerate.disabled = false;
    aiGenerate.textContent = 'Generate';
  }
}

// ---------------------------------------------------------------------------
// Book to Skit modal
// ---------------------------------------------------------------------------
async function refreshSeriesList(selectSlug?: string): Promise<void> {
  try {
    const res = await fetch('/api/series');
    if (!res.ok) return;
    const data = (await res.json()) as {
      series?: Array<{ slug: string; title: string; castCount: number }>;
    };
    const prev = selectSlug ?? bookSeriesSelect.value;
    bookSeriesSelect.innerHTML = '<option value="">-- New Series (from Book Title) --</option>';
    for (const s of data.series ?? []) {
      const opt = document.createElement('option');
      opt.value = s.slug;
      opt.textContent = `${s.title} (${s.castCount} locked cast)`;
      bookSeriesSelect.appendChild(opt);
    }
    if (prev && Array.from(bookSeriesSelect.options).some((o) => o.value === prev)) {
      bookSeriesSelect.value = prev;
    }
  } catch {
    // non-fatal
  }
}

function initBookModal(): void {
  bookSkitBtn.addEventListener('click', () => {
    bookError.textContent = '';
    void refreshSeriesList(screenplay?.seriesSlug);
    bookModal.hidden = false;
    bookExcerpt.focus();
  });
  saveSeriesBtn.addEventListener('click', async () => {
    if (!currentProject || !screenplay) return;
    const defaultName = screenplay.seriesSlug || screenplay.title || currentProject;
    const seriesTitle = window.prompt('Series name for this locked Cast Bible:', defaultName);
    if (!seriesTitle || !seriesTitle.trim()) return;
    const slug = seriesTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'series';
    try {
      const res = await fetch(`/api/series/${encodeURIComponent(slug)}/import-from-project`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectName: currentProject, title: seriesTitle.trim() }),
      });
      const data = (await res.json()) as { title?: string; cast?: unknown[]; error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      await refreshSeriesList(slug);
      setStatus(`🔒 Saved Series Bible "${data.title}" (${data.cast?.length ?? 0} locked characters)`);
    } catch (err) {
      setStatus(`Failed to save Series Bible: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
  bookCancel.addEventListener('click', () => {
    bookModal.hidden = true;
  });
  bookModal.addEventListener('click', (e) => {
    if (e.target === bookModal) bookModal.hidden = true;
  });
  bookTextFile.addEventListener('change', async () => {
    const f = bookTextFile.files?.[0];
    if (!f) return;
    bookExcerpt.value = await f.text();
    if (!bookTitleInput.value.trim()) {
      bookTitleInput.value = f.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ');
    }
    bookTextFile.value = '';
  });
  bookGenerate.addEventListener('click', () => void generateFromBook());
}

async function generateFromBook(): Promise<void> {
  bookError.textContent = '';
  const excerpt = bookExcerpt.value.trim();
  if (!excerpt) {
    bookError.textContent = 'Paste a book excerpt (or load a .txt / .md file) first.';
    return;
  }

  let coverDataUrl = '';
  const coverFile = bookCoverFile.files?.[0];
  if (coverFile) {
    coverDataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.onerror = () => reject(new Error('Failed to read cover image'));
      reader.readAsDataURL(coverFile);
    });
  }

  bookGenerate.disabled = true;
  bookGenerate.textContent = 'Adapting book with Qwen…';
  setStatus('Adapting book excerpt into a skit…');
  try {
    const res = await fetch('/api/llm/book-to-skit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        excerpt,
        bookTitle: bookTitleInput.value.trim(),
        seriesSlug: bookSeriesSelect.value.trim(),
        mode: bookModeSelect.value,
        ctaUrl: bookCtaInput.value.trim(),
        coverDataUrl,
      }),
    });
    const data = (await res.json()) as {
      screenplay?: Screenplay;
      suggestedProjectName?: string;
      error?: string;
      details?: string[];
    };
    if (!res.ok || !data.screenplay) {
      throw new Error(data.details ? data.details.join('\n') : (data.error ?? `HTTP ${res.status}`));
    }

    screenplay = data.screenplay;
    bookModal.hidden = true;

    const base = data.suggestedProjectName || 'book-skit';
    let name = base;
    let n = 2;
    const existing = new Set(Array.from(projectSelect.options).map((o) => o.value));
    while (existing.has(name)) name = `${base}-${n++}`;
    currentProject = name;

    jsonEditor.value = JSON.stringify(screenplay, null, 2);
    jsonError.textContent = '';

    const saveRes = await fetch(`/api/projects/${name}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(screenplay),
    });
    if (!saveRes.ok) {
      const err = await saveRes.json().catch(() => ({ error: saveRes.statusText }));
      throw new Error(err.details ? err.details.join('\n') : (err.error ?? `save failed: HTTP ${saveRes.status}`));
    }

    // Apply the user's chosen Engine & Aspect Ratio (defaults to Fast WebToon + chosen aspect!)
    engineSelect.value = bookEngineSelect.value || 'comfy_webtoon';
    const chosenFmt = Array.from(renderFormatSelect.options).find((o) => o.value === bookFormatSelect.value);
    if (chosenFmt) renderFormatSelect.value = chosenFmt.value;

    await loadProjectList();
    projectSelect.value = name;
    await rebuildFromScreenplay();
    setStatus(`Book adapted into "${screenplay.title}" — hit Play or Render MP4!`);
  } catch (err) {
    bookError.textContent = err instanceof Error ? err.message : String(err);
    setStatus('Book adaptation failed');
  } finally {
    bookGenerate.disabled = false;
    bookGenerate.textContent = '✨ Adapt Book to Skit';
  }
}

// ---------------------------------------------------------------------------
// Render MP4
// ---------------------------------------------------------------------------
function initRenderBar(): void {
  renderFormatSelect.innerHTML = '';
  for (const f of RENDER_FORMATS) {
    const opt = document.createElement('option');
    opt.value = f.id;
    opt.textContent = f.label;
    renderFormatSelect.appendChild(opt);
  }
  renderBtn.addEventListener('click', () => void startRender());
}

async function startRender(): Promise<void> {
  if (rendering) return;
  if (!screenplay || !timeline) {
    setStatus('Load a project first');
    return;
  }
  if (!currentProject) {
    setStatus('Save the project first');
    return;
  }

  const format = RENDER_FORMATS.find((f) => f.id === renderFormatSelect.value) ?? RENDER_FORMATS[0];

  // Map each line's cached WAV AND each SFX beat WAV to its server-side path + timeline offset.
  const audioClips: Array<{ wavPath: string; startSec: number }> = [];
  for (const beat of timeline.beats) {
    if (beat.type === 'line' && beat.tts) {
      audioClips.push({
        wavPath: beat.tts.wavUrl.replace(/^\//, ''),
        startSec: beat.start,
      });
    } else if (beat.type === 'sfx' && beat.name) {
      audioClips.push({
        wavPath: `cache/sfx/${beat.name}.wav`,
        startSec: beat.start,
      });
    }
  }

  rendering = true;
  renderBtn.disabled = true;
  setStatus('Rendering…');
  try {
    const engine = engineSelect.value;
    const result = engine.startsWith('comfy_')
      ? await renderWithComfyUI({
          mode: engine as ComfyStyleMode,
          screenplay,
          timeline,
          projectName: currentProject,
          format,
          captionsEnabled: subtitlesOn,
          audioClips,
        })
      : await renderToMp4({
          stage,
          timeline,
          projectName: currentProject,
          title: screenplay.title,
          format,
          audioClips,
        });
    if (result) setStatus(`Rendered ${(result.sizeBytes / 1024 / 1024).toFixed(2)} MB MP4`);
    else setStatus('Render cancelled');
  } catch (err) {
    setStatus('Render failed');
    jsonError.textContent = err instanceof Error ? err.message : String(err);
    console.error(err);
    window.alert(`Render failed:\n${err instanceof Error ? err.message : String(err)}`);
  } finally {
    rendering = false;
    renderBtn.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
async function boot(): Promise<void> {
  stage = new Stage(viewport, stageCallbacks);
  stage.start();

  manifest = await loadCharacterManifest();
  characterEntries = new Map(manifest.map((e) => [e.id, e]));

  await initScenePanel();
  initTransport();
  initTabs();
  initAiModal();
  initBookModal();
  initBookDrop({
    onProjectsUpdated: async () => { await loadProjectList(); },
    onStatus: (msg) => setStatus(msg),
  });
  initShowrunner({
    onProjectsUpdated: async () => { await loadProjectList(); },
    onStatus: (msg) => setStatus(msg),
  });
  initRenderBar();

  saveBtn.addEventListener('click', () => void saveCurrentProject());
  newBtn.addEventListener('click', () => void newProject());

  subtitlesToggle.addEventListener('change', () => {
    subtitlesOn = subtitlesToggle.checked;
    stage.setCaptionsEnabled(subtitlesOn);
    subtitleEl.hidden = true;
  });

  projectSelect.addEventListener('change', () => void loadProject(projectSelect.value));

  await loadProjectList();
  if (projectSelect.options.length > 0) {
    // Default to the-last-donut if present, else the first project.
    const names = Array.from(projectSelect.options).map((o) => o.value);
    const def = names.includes('the-last-donut') ? 'the-last-donut' : names[0];
    projectSelect.value = def;
    await loadProject(def);
  } else {
    setStatus('No projects found');
  }
}

void boot();