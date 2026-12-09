/**
 * Layered face system for VRM characters.
 *
 * Layers (all active at once, blended):
 *  1. Visemes      - aa/ih/ou/ee/oh from a 60fps track, with bilabial closures
 *  2. Emotion      - neutral/happy/angry/sad/surprised/relaxed, eased 150-300ms,
 *                    intensity 0..1, modulates the mouth (smile widens, anger tightens)
 *  3. Blinks       - random 2-6s, ~120ms, occasional double-blink, suppressed on surprise
 *  4. Eyes         - lookAt with saccades, glance-away, look-at-camera
 *  5. Head/brows   - subtle idle sway + nods on emphasized words, brow raise on stress
 *
 * The character never freezes: every frame produces some micro-motion.
 */
import * as THREE from 'three';
import type { LoadedCharacter } from './character';

export type VisemeName = 'aa' | 'ih' | 'ou' | 'ee' | 'oh';
export type EmotionName = 'neutral' | 'happy' | 'angry' | 'sad' | 'surprised' | 'relaxed';

export const VISEME_NAMES: VisemeName[] = ['aa', 'ih', 'ou', 'ee', 'oh'];
export const EMOTION_NAMES: EmotionName[] = ['neutral', 'happy', 'angry', 'sad', 'surprised', 'relaxed'];

export interface VisemeFrame {
  t: number;
  aa: number;
  ih: number;
  ou: number;
  ee: number;
  oh: number;
}

export interface VisemeTrack {
  fps: number;
  durationSec: number;
  frames: VisemeFrame[];
}

/** Optional bilabial (m/b/p) mouth-closure events, in seconds. */
export interface ClosureEvent {
  t: number;
  dur: number;
}

const EMOTION_EXPRESSION: Record<EmotionName, string> = {
  neutral: 'neutral',
  happy: 'happy',
  angry: 'angry',
  sad: 'sad',
  surprised: 'surprised',
  relaxed: 'relaxed',
};

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

/** Frame-rate independent exponential approach. */
function approach(current: number, target: number, rate: number, dt: number): number {
  const k = 1 - Math.exp(-rate * dt);
  return current + (target - current) * k;
}

export class FaceRig {
  readonly character: LoadedCharacter;

  // -- viseme layer ---------------------------------------------------------
  private track: VisemeTrack | null = null;
  private trackStart = 0; // performance-clock seconds when the track starts
  private virtualNow: number | null = null; // deterministic clock override (render export)
  private trackPlaying = false;
  private closures: ClosureEvent[] = [];
  private visemeSmooth: Record<VisemeName, number> = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };

  // -- emotion layer ----------------------------------------------------------
  private emotion: EmotionName = 'neutral';
  private emotionIntensity = 1;
  private emotionCurrent = 0; // eased 0..1 weight of the active emotion
  private emotionPrev: EmotionName = 'neutral';
  private emotionPrevWeight = 0;

  // -- blink layer -------------------------------------------------------------
  private nextBlinkAt = 0;
  private blinkPhase = -1; // -1 idle, >=0 progress 0..1 of current blink
  private blinkPendingDouble = false;

  // -- eye layer ----------------------------------------------------------------
  private gazeTarget: THREE.Object3D;
  private _gazeDesired = new THREE.Vector3();
  private gazeBase = new THREE.Vector3(0, 1.5, 2); // world position eyes rest on
  private saccadeOffset = new THREE.Vector2();
  private nextSaccadeAt = 0;
  private glanceUntil = 0;
  private glanceOffset = new THREE.Vector2();
  private lookAtCamera = false;
  private cameraPosition = new THREE.Vector3();

  // -- head layer -----------------------------------------------------------------
  private swayPhase = Math.random() * 100;
  private nodQueue: number[] = []; // scheduled nod start times (seconds)
  private nodActive = -1; // progress 0..1 of current nod, -1 idle
  private breathPhase = Math.random() * 100;

  private disposed = false;

  constructor(character: LoadedCharacter) {
    this.character = character;
    this.gazeTarget = new THREE.Object3D();
    this.gazeTarget.position.copy(this.gazeBase);
    if (character.vrm.lookAt) {
      character.vrm.lookAt.target = this.gazeTarget;
    }
    this.scheduleBlink(0);
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /** Start playing a viseme track. `startAt` is a performance.now()/1000 timestamp (default: now). */
  playTrack(track: VisemeTrack, closures: ClosureEvent[] = [], startAt?: number): void {
    this.track = track;
    this.closures = closures;
    this.trackStart = startAt ?? this.virtualNow ?? performance.now() / 1000;
    this.trackPlaying = true;
  }

  /**
   * Virtual clock override (in the same units as performance.now()/1000).
   * Used by the deterministic MP4 exporter so lip sync follows timeline time
   * instead of wall clock. Pass null to go back to real time.
   */
  setVirtualTime(t: number | null): void {
    this.virtualNow = t;
  }

  stopTrack(): void {
    this.trackPlaying = false;
    this.track = null;
    this.closures = [];
  }

  get isSpeaking(): boolean {
    return this.trackPlaying;
  }

  /** Set the emotion layer. Intensity 0..1; eases in over ~200ms. */
  setEmotion(emotion: EmotionName, intensity = 1): void {
    if (emotion === this.emotion) {
      this.emotionIntensity = clamp01(intensity);
      return;
    }
    this.emotionPrev = this.emotion;
    this.emotionPrevWeight = this.emotionCurrent;
    this.emotion = emotion;
    this.emotionIntensity = clamp01(intensity);
  }

  get currentEmotion(): EmotionName {
    return this.emotion;
  }

  /** Force a single viseme pose (for UI buttons); clears any playing track. */
  holdViseme(name: VisemeName | null, weight = 1): void {
    this.stopTrack();
    this.heldViseme = name;
    this.heldWeight = clamp01(weight);
  }

  private heldViseme: VisemeName | null = null;
  private heldWeight = 0;

  /** Eyes follow the camera (close-up "talking to the viewer"). */
  setLookAtCamera(on: boolean): void {
    this.lookAtCamera = on;
  }

  /** Update the world position the camera currently occupies (for lookAtCamera). */
  setCameraPosition(p: THREE.Vector3): void {
    this.cameraPosition.copy(p);
  }

  /** Nod on emphasized words: queue one or more nods. */
  nod(count = 1): void {
    const now = this.virtualNow ?? performance.now() / 1000;
    for (let i = 0; i < count; i++) {
      this.nodQueue.push(now + i * 0.45);
    }
  }

  /** Briefly glance away (thinking). */
  glanceAway(seconds = 1.2): void {
    const now = this.virtualNow ?? performance.now() / 1000;
    this.glanceUntil = now + seconds;
    this.glanceOffset.set((Math.random() * 2 - 1) * 0.9, (Math.random() * 2 - 1) * 0.4 + 0.25);
  }

  /** Where the gaze target should sit by default (in front of the face). */
  setGazeBase(p: THREE.Vector3): void {
    this.gazeBase.copy(p);
  }

  // ---------------------------------------------------------------------------
  // Per-frame update
  // ---------------------------------------------------------------------------

  update(dt: number): void {
    if (this.disposed) return;
    const now = this.virtualNow ?? performance.now() / 1000;

    this.updateVisemes(dt, now);
    this.updateEmotion(dt);
    this.updateBlink(dt, now);
    this.updateEyes(dt, now);
    this.updateHead(dt, now);

    this.character.update(dt);
  }

  // -- 1. visemes -------------------------------------------------------------

  private sampleTrack(t: number): Record<VisemeName, number> | null {
    if (!this.track || this.track.frames.length === 0) return null;
    const frames = this.track.frames;
    if (t <= frames[0].t) return pick(frames[0]);
    if (t >= frames[frames.length - 1].t) return null; // track finished
    // binary search
    let lo = 0;
    let hi = frames.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (frames[mid].t <= t) lo = mid;
      else hi = mid;
    }
    const a = frames[lo];
    const b = frames[hi];
    const span = b.t - a.t || 1e-6;
    const k = clamp01((t - a.t) / span);
    const out: Record<VisemeName, number> = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
    for (const v of VISEME_NAMES) {
      out[v] = a[v] + (b[v] - a[v]) * k;
    }
    return out;

    function pick(f: VisemeFrame): Record<VisemeName, number> {
      return { aa: f.aa, ih: f.ih, ou: f.ou, ee: f.ee, oh: f.oh };
    }
  }

  private updateVisemes(dt: number, now: number): void {
    const em = this.character.vrm.expressionManager;
    if (!em) return;

    let target: Record<VisemeName, number> | null = null;

    if (this.trackPlaying && this.track) {
      const t = now - this.trackStart;
      const sampled = this.sampleTrack(t);
      if (sampled) {
        target = sampled;
      } else {
        this.trackPlaying = false; // speech ended
      }
      // Bilabial closures (m/b/p): briefly force the mouth shut.
      for (const c of this.closures) {
        if (t >= c.t && t <= c.t + c.dur) {
          target = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
          break;
        }
      }
    }

    if (!target && this.heldViseme) {
      target = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
      target[this.heldViseme] = this.heldWeight;
    }

    // Emotion modulates the mouth: smile widens, anger tightens.
    const mod = this.mouthModulation();

    // Smooth toward targets (fast attack, slightly slower release) so nothing flaps.
    const rate = 18;
    for (const v of VISEME_NAMES) {
      const tgt = target ? clamp01(target[v] * mod[v]) : 0;
      this.visemeSmooth[v] = approach(this.visemeSmooth[v], tgt, tgt > this.visemeSmooth[v] ? rate : rate * 0.7, dt);
      em.setValue(v, this.visemeSmooth[v]);
    }
  }

  private mouthModulation(): Record<VisemeName, number> {
    const w = this.emotionCurrent * this.emotionIntensity;
    const base: Record<VisemeName, number> = { aa: 1, ih: 1, ou: 1, ee: 1, oh: 1 };
    switch (this.emotion) {
      case 'happy':
        // smile widens: open shapes get a little bigger
        base.aa = 1 + 0.15 * w;
        base.ee = 1 + 0.1 * w;
        break;
      case 'angry':
        // anger tightens: everything smaller, tighter
        for (const v of VISEME_NAMES) base[v] = 1 - 0.25 * w;
        break;
      case 'sad':
        base.aa = 1 - 0.15 * w;
        base.ou = 1 + 0.1 * w;
        break;
      case 'surprised':
        base.aa = 1 + 0.2 * w;
        base.oh = 1 + 0.2 * w;
        break;
      default:
        break;
    }
    return base;
  }

  // -- 2. emotion ---------------------------------------------------------------

  private updateEmotion(dt: number): void {
    const em = this.character.vrm.expressionManager;
    if (!em) return;

    // Ease current emotion weight toward its target (~200ms => rate ~15).
    const targetWeight = this.emotion === 'neutral' ? 0 : this.emotionIntensity;
    this.emotionCurrent = approach(this.emotionCurrent, targetWeight, 15, dt);
    this.emotionPrevWeight = approach(this.emotionPrevWeight, 0, 15, dt);

    for (const name of EMOTION_NAMES) {
      const preset = EMOTION_EXPRESSION[name];
      let weight = 0;
      if (name === this.emotion) weight += this.emotionCurrent;
      if (name === this.emotionPrev) weight += this.emotionPrevWeight;
      // neutral preset carries a little baseline so the face is never "off"
      if (name === 'neutral' && this.emotion !== 'neutral') weight += (1 - this.emotionCurrent) * 0.0;
      em.setValue(preset, clamp01(weight));
    }

    // Brow raise on stress via expression mix (surprised/angry lift brows a touch).
    const browLift =
      (this.emotion === 'surprised' ? this.emotionCurrent * 0.35 : 0) +
      (this.emotion === 'angry' ? this.emotionCurrent * 0.15 : 0);
    if (browLift > 0.01) {
      const lookUp = em.getValue('lookUp');
      em.setValue('lookUp', clamp01((lookUp ?? 0) + browLift));
    }
  }

  // -- 3. blinks ------------------------------------------------------------------

  private scheduleBlink(now: number): void {
    this.nextBlinkAt = now + 2 + Math.random() * 4; // 2-6s
  }

  private updateBlink(dt: number, now: number): void {
    const em = this.character.vrm.expressionManager;
    if (!em) return;

    // Suppress blinks while surprised (eyes stay wide).
    const surprised = this.emotion === 'surprised' ? this.emotionCurrent * this.emotionIntensity : 0;
    if (surprised > 0.5) {
      em.setValue('blink', 0);
      this.blinkPhase = -1;
      this.scheduleBlink(now);
      return;
    }

    const BLINK_DUR = 0.12; // 120ms

    if (this.blinkPhase < 0) {
      if (now >= this.nextBlinkAt) {
        this.blinkPhase = 0;
        this.blinkPendingDouble = Math.random() < 0.2; // occasional double-blink
      }
    } else {
      this.blinkPhase += dt / BLINK_DUR;
      if (this.blinkPhase >= 1) {
        this.blinkPhase = -1;
        if (this.blinkPendingDouble) {
          this.blinkPendingDouble = false;
          this.nextBlinkAt = now + 0.18; // quick second blink
        } else {
          this.scheduleBlink(now);
        }
      }
    }

    // Triangle envelope: close then open within the blink.
    let blink = 0;
    if (this.blinkPhase >= 0) {
      const p = clamp01(this.blinkPhase);
      blink = p < 0.5 ? p * 2 : (1 - p) * 2;
    }
    em.setValue('blink', clamp01(blink));
  }

  // -- 4. eyes ---------------------------------------------------------------------

  private updateEyes(dt: number, now: number): void {
    const desired = this._gazeDesired;
    desired.set(0, 0, 0);

    if (this.lookAtCamera) {
      desired.copy(this.cameraPosition);
    } else {
      desired.copy(this.gazeBase);
      // saccades: small random darts every 0.4-2s
      if (now >= this.nextSaccadeAt) {
        this.saccadeOffset.set((Math.random() * 2 - 1) * 0.12, (Math.random() * 2 - 1) * 0.06);
        this.nextSaccadeAt = now + 0.4 + Math.random() * 1.6;
      }
      desired.x += this.saccadeOffset.x;
      desired.y += this.saccadeOffset.y;

      // glance away when thinking
      if (now < this.glanceUntil) {
        desired.x += this.glanceOffset.x;
        desired.y += this.glanceOffset.y;
      }
    }

    // Smoothly move the gaze target so eye darts are never jerky-robotic.
    this.gazeTarget.position.lerp(desired, 1 - Math.exp(-10 * dt));
  }

  // -- 5. head sway + nods -------------------------------------------------------------

  private updateHead(dt: number, now: number): void {
    const head = this.character.head;
    if (!head) return;

    this.swayPhase += dt;
    this.breathPhase += dt;

    // Subtle idle sway: two slow sine components + a breath bob.
    const swayY = Math.sin(this.swayPhase * 0.4) * 0.02 + Math.sin(this.swayPhase * 0.13 + 1.7) * 0.015;
    const swayX = Math.sin(this.swayPhase * 0.23 + 0.6) * 0.012;
    const breath = Math.sin(this.breathPhase * 0.9) * 0.006;

    // Nods on emphasized words.
    let nod = 0;
    if (this.nodActive < 0 && this.nodQueue.length > 0 && now >= this.nodQueue[0]) {
      this.nodQueue.shift();
      this.nodActive = 0;
    }
    if (this.nodActive >= 0) {
      this.nodActive += dt / 0.4; // one nod ~400ms
      if (this.nodActive >= 1) {
        this.nodActive = -1;
      } else {
        // single smooth down-up
        nod = Math.sin(this.nodActive * Math.PI) * 0.09;
      }
    }

    // Emotion tilts: sad tilts head down slightly, relaxed tilts to one side.
    const w = this.emotionCurrent * this.emotionIntensity;
    let tiltZ = 0;
    let tiltX = 0;
    if (this.emotion === 'sad') tiltX = 0.06 * w;
    if (this.emotion === 'relaxed') tiltZ = 0.05 * w;
    if (this.emotion === 'happy') tiltX = -0.02 * w;

    head.rotation.x = swayX + breath + nod + tiltX;
    head.rotation.y = swayY;
    head.rotation.z = Math.sin(this.swayPhase * 0.17) * 0.01 + tiltZ;
  }

  dispose(): void {
    this.disposed = true;
    if (this.character.vrm.lookAt) {
      this.character.vrm.lookAt.target = null;
    }
  }
}