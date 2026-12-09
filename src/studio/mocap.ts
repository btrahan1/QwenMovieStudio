/**
 * Real Motion-Capture animation player for VRM characters via
 * @pixiv/three-vrm-animation (.vrma clips).
 *
 * Plays real human-timed mocap performances (Angry, Surprised, Thinking,
 * Clapping, Goodbye, Jump, LookAround, Relax, Sad, Sleepy, Blush) using
 * THREE.AnimationMixer with smooth cross-fades, while filtering out facial
 * expression tracks so FaceRig keeps 100% control of lip-sync and blinking.
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
  VRMAnimationLoaderPlugin,
  createVRMAnimationClip,
  type VRMAnimation,
} from '@pixiv/three-vrm-animation';
import type { LoadedCharacter } from './character';

export type MocapName =
  | 'relax'
  | 'angry'
  | 'blush'
  | 'clapping'
  | 'goodbye'
  | 'jump'
  | 'look_around'
  | 'sad'
  | 'sleepy'
  | 'surprised'
  | 'thinking';

export const MOCAP_NAMES: MocapName[] = [
  'relax', 'angry', 'blush', 'clapping', 'goodbye', 'jump',
  'look_around', 'sad', 'sleepy', 'surprised', 'thinking',
];

const MOCAP_URLS: Record<MocapName, string> = {
  relax: '/assets/animations/Relax.vrma',
  angry: '/assets/animations/Angry.vrma',
  blush: '/assets/animations/Blush.vrma',
  clapping: '/assets/animations/Clapping.vrma',
  goodbye: '/assets/animations/Goodbye.vrma',
  jump: '/assets/animations/Jump.vrma',
  look_around: '/assets/animations/LookAround.vrma',
  sad: '/assets/animations/Sad.vrma',
  sleepy: '/assets/animations/Sleepy.vrma',
  surprised: '/assets/animations/Surprised.vrma',
  thinking: '/assets/animations/Thinking.vrma',
};

// Cache loaded VRMAnimation assets across all characters so each .vrma is fetched once.
const vrmaCache = new Map<MocapName, Promise<VRMAnimation | null>>();

function loadVrmAnimation(name: MocapName): Promise<VRMAnimation | null> {
  const existing = vrmaCache.get(name);
  if (existing) return existing;
  const loader = new GLTFLoader();
  loader.register((parser) => new VRMAnimationLoaderPlugin(parser));
  const p = loader
    .loadAsync(MOCAP_URLS[name])
    .then((gltf) => {
      const anims = gltf.userData.vrmAnimations as VRMAnimation[] | undefined;
      return anims && anims.length > 0 ? anims[0] : null;
    })
    .catch((err) => {
      console.warn(`[mocap] failed to load ${name}:`, err);
      return null;
    });
  vrmaCache.set(name, p);
  return p;
}

/** Preload all 11 VRMA files into memory (fast, ~115 KB each). */
export async function preloadAllMocap(): Promise<void> {
  await Promise.all(MOCAP_NAMES.map((n) => loadVrmAnimation(n)));
}

/**
 * Map a screenplay emotion + gesture to a punchy one-shot VRMA acting clip.
 * Returns null for calm/neutral/relaxed moments so characters stay in a natural
 * grounded standing pose instead of looping the overhead-stretch Relax.vrma clip!
 */
export function pickMocapForCue(emotion?: string, gesture?: string, explicitAnim?: string): MocapName | null {
  if (explicitAnim && explicitAnim !== 'relax' && (MOCAP_NAMES as string[]).includes(explicitAnim)) {
    return explicitAnim as MocapName;
  }
  switch (gesture) {
    case 'wave': return 'goodbye';
    case 'shrug': return 'thinking';
    case 'hands_on_hips': return emotion === 'angry' ? 'angry' : 'thinking';
    case 'point': return emotion === 'angry' ? 'angry' : 'surprised';
  }
  switch (emotion) {
    case 'angry': return 'angry';
    case 'surprised': return 'surprised';
    case 'sad': return 'sad';
    case 'happy': return 'clapping';
  }
  return null;
}

export class MocapRig {
  readonly character: LoadedCharacter;
  private mixer: THREE.AnimationMixer;
  private actions = new Map<MocapName, THREE.AnimationAction>();
  private current: MocapName | null = null;
  private ready = false;
  private activeAction: THREE.AnimationAction | null = null;
  private hipsBone: THREE.Object3D | null;
  private baseHipsY = 0;

  constructor(character: LoadedCharacter) {
    this.character = character;
    this.mixer = new THREE.AnimationMixer(character.vrm.scene);
    this.hipsBone = character.vrm.humanoid.getNormalizedBoneNode('hips');
    this.baseHipsY = this.hipsBone?.position.y ?? 0;
  }

  /** Build AnimationClips bound to this specific VRM skeleton. */
  async init(): Promise<void> {
    await preloadAllMocap();
    for (const name of MOCAP_NAMES) {
      const vrma = await loadVrmAnimation(name);
      if (!vrma) continue;
      try {
        const rawClip = createVRMAnimationClip(vrma, this.character.vrm);
        // Filter out facial expression / morph tracks AND root position tracks
        // so FaceRig keeps 100% control of lip-sync/blinks and characters stay grounded!
        const filteredTracks = rawClip.tracks.filter((track) => {
          const n = track.name.toLowerCase();
          if (n.includes('expression') || n.includes('morph')) return false;
          if (n.endsWith('.position')) return false;
          return true;
        });
        const clip = new THREE.AnimationClip(name, rawClip.duration, filteredTracks);
        const action = this.mixer.clipAction(clip);
        // Play expressive acting beats ONCE cleanly (never loop overhead stretches!).
        action.setLoop(THREE.LoopOnce, 1);
        action.clampWhenFinished = false;
        this.actions.set(name, action);
      } catch (err) {
        console.warn(`[mocap] bind ${name} failed:`, err);
      }
    }
    this.ready = this.actions.size > 0;
  }

  get isReady(): boolean {
    return this.ready;
  }

  /** True only while a real VRMA reaction clip is actively playing. */
  get isActive(): boolean {
    return this.ready && this.activeAction !== null && this.activeAction.isRunning();
  }

  play(name: MocapName | null, fadeSec = 0.25): void {
    if (!this.ready) return;
    if (!name) {
      this.stop(fadeSec);
      return;
    }
    const next = this.actions.get(name);
    if (!next) return;

    const prev = this.activeAction;
    next.reset();
    next.setEffectiveTimeScale(1);
    next.setEffectiveWeight(1);
    next.play();
    if (prev && prev !== next && prev.isRunning()) {
      prev.crossFadeTo(next, fadeSec, true);
    }
    this.activeAction = next;
    this.current = name;
  }

  stop(fadeSec = 0.25): void {
    if (this.activeAction && this.activeAction.isRunning()) {
      this.activeAction.fadeOut(fadeSec);
    }
    this.activeAction = null;
    this.current = null;
  }

  update(dt: number): void {
    if (!this.ready) return;
    this.mixer.update(dt);
    if (this.activeAction && !this.activeAction.isRunning()) {
      this.activeAction = null;
      this.current = null;
    }
    // Keep hips firmly grounded at natural standing height.
    if (this.hipsBone && this.baseHipsY > 0.2) {
      this.hipsBone.position.y = this.baseHipsY;
    }
  }

  dispose(): void {
    this.mixer.stopAllAction();
    this.actions.clear();
    this.ready = false;
  }
}
