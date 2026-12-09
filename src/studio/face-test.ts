/**
 * Face Test page — the acceptance test for the face system.
 *
 * Close-up camera on one VRM, buttons for every viseme and emotion, and a
 * text box + voice dropdown that speaks with Kokoro and lip-syncs live.
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import {
  loadCharacterManifest,
  loadCharacter,
  getHeadWorldPosition,
  type CharacterEntry,
  type LoadedCharacter,
} from './character';
import { FaceRig, VISEME_NAMES, EMOTION_NAMES, type VisemeName, type EmotionName } from './face';

// ---------------------------------------------------------------------------
// DOM
// ---------------------------------------------------------------------------
const viewport = document.getElementById('viewport') as HTMLDivElement;
const statusEl = document.getElementById('status') as HTMLDivElement;
const loadingEl = document.getElementById('loading') as HTMLDivElement;
const loadingText = document.getElementById('loading-text') as HTMLDivElement;

const characterSelect = document.getElementById('character-select') as HTMLSelectElement;
const visemeButtons = document.getElementById('viseme-buttons') as HTMLDivElement;
const emotionButtons = document.getElementById('emotion-buttons') as HTMLDivElement;
const textInput = document.getElementById('text-input') as HTMLTextAreaElement;
const voiceSelect = document.getElementById('voice-select') as HTMLSelectElement;
const speedInput = document.getElementById('speed-input') as HTMLInputElement;
const speedValue = document.getElementById('speed-value') as HTMLSpanElement;
const speakButton = document.getElementById('speak-button') as HTMLButtonElement;
const stopButton = document.getElementById('stop-button') as HTMLButtonElement;
const ttsHint = document.getElementById('tts-hint') as HTMLDivElement;
const lookAtCameraToggle = document.getElementById('lookat-camera') as HTMLInputElement;
const nodButton = document.getElementById('nod-button') as HTMLButtonElement;
const glanceButton = document.getElementById('glance-button') as HTMLButtonElement;

// ---------------------------------------------------------------------------
// Three.js scene
// ---------------------------------------------------------------------------
const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
viewport.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0d0f12);

const camera = new THREE.PerspectiveCamera(32, 1, 0.05, 50);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.minDistance = 0.25;
controls.maxDistance = 4.0;

// Soft studio lighting: key + fill + rim, plus ambient.
const hemi = new THREE.HemisphereLight(0xbfd4ff, 0x30281e, 0.7);
scene.add(hemi);
const key = new THREE.DirectionalLight(0xffffff, 1.6);
key.position.set(1.2, 2.2, 2.0);
scene.add(key);
const fillLight = new THREE.DirectionalLight(0xbfd0ff, 0.5);
fillLight.position.set(-2.0, 1.0, 1.5);
scene.add(fillLight);
const rim = new THREE.DirectionalLight(0x88aaff, 0.8);
rim.position.set(0, 1.8, -2.0);
scene.add(rim);

function resize(): void {
  const w = viewport.clientWidth;
  const h = viewport.clientHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', resize);
resize();

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
let manifest: CharacterEntry[] = [];
let current: LoadedCharacter | null = null;
let rig: FaceRig | null = null;
let audio: HTMLAudioElement | null = null;
let speaking = false;

const headPos = new THREE.Vector3();
const clock = new THREE.Clock();

// ---------------------------------------------------------------------------
// Character loading
// ---------------------------------------------------------------------------
async function loadAndShow(entry: CharacterEntry): Promise<void> {
  loadingEl.hidden = false;
  loadingText.textContent = `Loading ${entry.name}…`;
  statusEl.textContent = `Loading ${entry.name}…`;

  // Tear down the previous character.
  if (rig) {
    rig.dispose();
    rig = null;
  }
  if (current) {
    scene.remove(current.vrm.scene);
    current.dispose();
    current = null;
  }
  stopAudio();

  const character = await loadCharacter(entry);
  scene.add(character.vrm.scene);
  current = character;

  // Frame a close-up on the head (face fills ~60% of the frame).
  getHeadWorldPosition(character, headPos);
  const camDist = 0.65;
  camera.position.set(headPos.x, headPos.y + 0.02, headPos.z + camDist);
  controls.target.set(headPos.x, headPos.y + 0.02, headPos.z);
  controls.update();

  rig = new FaceRig(character);
  rig.setGazeBase(new THREE.Vector3(headPos.x, headPos.y, headPos.z + 2));
  rig.setLookAtCamera(lookAtCameraToggle.checked);

  loadingEl.hidden = true;
  statusEl.textContent = `${character.name} ready`;
}

// ---------------------------------------------------------------------------
// UI: character dropdown
// ---------------------------------------------------------------------------
async function initCharacters(): Promise<void> {
  manifest = await loadCharacterManifest();
  characterSelect.innerHTML = '';
  for (const entry of manifest) {
    const opt = document.createElement('option');
    opt.value = entry.id;
    opt.textContent = entry.name;
    characterSelect.appendChild(opt);
  }
  characterSelect.addEventListener('change', () => {
    const entry = manifest.find((e) => e.id === characterSelect.value);
    if (entry) void loadAndShow(entry);
  });
  if (manifest.length > 0) {
    characterSelect.value = manifest[0].id;
    await loadAndShow(manifest[0]);
  }
}

// ---------------------------------------------------------------------------
// UI: voices
// ---------------------------------------------------------------------------
interface VoiceInfo {
  id: string;
  label: string;
  accent: string;
  gender: string;
}

async function initVoices(): Promise<void> {
  let voices: VoiceInfo[] = [];
  try {
    const res = await fetch('/api/voices');
    if (res.ok) {
      const raw = ((await res.json()) as { voices?: unknown }).voices;
      if (Array.isArray(raw)) {
        // Support both rich [{id,label,accent,gender}] and legacy [string] formats.
        voices = raw.map((v) =>
          typeof v === 'string'
            ? { id: v, label: v, accent: v.startsWith('b') ? 'British' : 'US', gender: v[1] === 'f' ? 'female' : 'male' }
            : (v as VoiceInfo)
        );
      }
    }
  } catch {
    // fall through to defaults
  }
  if (voices.length === 0) {
    voices = [
      { id: 'af_heart', label: 'Heart', accent: 'US', gender: 'female' },
      { id: 'af_bella', label: 'Bella', accent: 'US', gender: 'female' },
      { id: 'af_sky', label: 'Sky', accent: 'US', gender: 'female' },
      { id: 'am_michael', label: 'Michael', accent: 'US', gender: 'male' },
      { id: 'am_adam', label: 'Adam', accent: 'US', gender: 'male' },
      { id: 'bf_emma', label: 'Emma', accent: 'British', gender: 'female' },
      { id: 'bm_george', label: 'George', accent: 'British', gender: 'male' },
    ];
  }
  voiceSelect.innerHTML = '';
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
      og.appendChild(opt);
    }
    voiceSelect.appendChild(og);
  }
  // Default to the current character's voice if present.
  const first = manifest[0];
  if (first && voices.some((v) => v.id === first.voice)) voiceSelect.value = first.voice;
}

// ---------------------------------------------------------------------------
// UI: viseme + emotion buttons
// ---------------------------------------------------------------------------
function initVisemeButtons(): void {
  for (const name of VISEME_NAMES) {
    const btn = document.createElement('button');
    btn.textContent = name;
    btn.dataset.viseme = name;
    btn.addEventListener('click', () => {
      if (!rig) return;
      const already = btn.classList.contains('active');
      clearVisemeButtons();
      if (!already) {
        btn.classList.add('active');
        rig.holdViseme(name as VisemeName, 1);
      } else {
        rig.holdViseme(null);
      }
    });
    visemeButtons.appendChild(btn);
  }
  const neutral = document.createElement('button');
  neutral.textContent = 'rest';
  neutral.addEventListener('click', () => {
    clearVisemeButtons();
    rig?.holdViseme(null);
  });
  visemeButtons.appendChild(neutral);
}

function clearVisemeButtons(): void {
  visemeButtons.querySelectorAll('button').forEach((b) => b.classList.remove('active'));
}

function initEmotionButtons(): void {
  for (const name of EMOTION_NAMES) {
    const btn = document.createElement('button');
    btn.textContent = name;
    btn.dataset.emotion = name;
    btn.addEventListener('click', () => {
      if (!rig) return;
      emotionButtons.querySelectorAll('button').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      rig.setEmotion(name as EmotionName, 1);
    });
    emotionButtons.appendChild(btn);
  }
  // Mark neutral active by default.
  const neutralBtn = emotionButtons.querySelector('button[data-emotion="neutral"]');
  neutralBtn?.classList.add('active');
}

// ---------------------------------------------------------------------------
// Speech (Kokoro) + lip sync
// ---------------------------------------------------------------------------
speedInput.addEventListener('input', () => {
  speedValue.textContent = Number(speedInput.value).toFixed(2);
});

function stopAudio(): void {
  if (audio) {
    audio.pause();
    audio.src = '';
    audio = null;
  }
  speaking = false;
  speakButton.disabled = false;
  stopButton.disabled = true;
  ttsHint.textContent = '';
}

async function speak(): Promise<void> {
  if (!rig || !current) return;
  const text = textInput.value.trim();
  if (!text) {
    ttsHint.textContent = 'Type something first.';
    return;
  }

  stopAudio();
  clearVisemeButtons();
  rig.holdViseme(null);
  speakButton.disabled = true;
  ttsHint.textContent = 'Generating speech…';
  statusEl.textContent = 'Generating speech…';

  try {
    const res = await fetch('/api/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text,
        voice: voiceSelect.value,
        speed: Number(speedInput.value),
      }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(err.error ?? `HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      wavUrl: string;
      durationSec: number;
      visemeTrack: { fps: number; durationSec: number; frames: Array<Record<string, number> & { t: number }> };
    };

    // Play the WAV and start the viseme track in sync with actual playback.
    audio = new Audio(data.wavUrl);
    audio.addEventListener('playing', () => {
      if (!rig) return;
      rig.playTrack(data.visemeTrack as never, [], performance.now() / 1000);
    });
    audio.addEventListener('ended', () => {
      speaking = false;
      speakButton.disabled = false;
      stopButton.disabled = true;
      statusEl.textContent = `${current?.name ?? ''} ready`;
    });
    audio.addEventListener('error', () => {
      ttsHint.textContent = 'Audio playback failed.';
      speakButton.disabled = false;
      stopButton.disabled = true;
    });

    speaking = true;
    stopButton.disabled = false;
    await audio.play();
    ttsHint.textContent = `Speaking (${data.durationSec.toFixed(1)}s)…`;
    statusEl.textContent = 'Speaking…';
  } catch (err) {
    ttsHint.textContent = err instanceof Error ? err.message : String(err);
    statusEl.textContent = 'TTS failed';
    speakButton.disabled = false;
    stopButton.disabled = true;
  }
}

speakButton.addEventListener('click', () => void speak());
stopButton.addEventListener('click', () => {
  stopAudio();
  rig?.stopTrack();
  statusEl.textContent = `${current?.name ?? ''} ready`;
});
textInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    void speak();
  }
});

// ---------------------------------------------------------------------------
// Eyes & head controls
// ---------------------------------------------------------------------------
lookAtCameraToggle.addEventListener('change', () => {
  rig?.setLookAtCamera(lookAtCameraToggle.checked);
});
nodButton.addEventListener('click', () => rig?.nod(2));
glanceButton.addEventListener('click', () => rig?.glanceAway(1.4));

// ---------------------------------------------------------------------------
// Render loop
// ---------------------------------------------------------------------------
function animate(): void {
  const dt = Math.min(clock.getDelta(), 0.1); // clamp to avoid jumps after tab switch
  controls.update();
  if (rig) {
    rig.setCameraPosition(camera.position);
    rig.update(dt);
  }
  renderer.render(scene, camera);

  // Debug hook for automated verification: expose live viseme weights + VRM.
  const em = rig?.character.vrm.expressionManager;
  if (em) {
    (window as unknown as Record<string, unknown>).__faceDebug = {
      speaking: rig?.isSpeaking ?? false,
      aa: em.getValue('aa') ?? 0,
      ih: em.getValue('ih') ?? 0,
      ou: em.getValue('ou') ?? 0,
      ee: em.getValue('ee') ?? 0,
      oh: em.getValue('oh') ?? 0,
      blink: em.getValue('blink') ?? 0,
    };
    (window as unknown as Record<string, unknown>).__vrm = rig?.character.vrm;
    (window as unknown as Record<string, unknown>).__camera = camera;
  }

  requestAnimationFrame(animate);
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
async function boot(): Promise<void> {
  initVisemeButtons();
  initEmotionButtons();
  await initCharacters();
  await initVoices();
  animate();
}

void boot();