/**
 * Auto-Director.
 *
 * Picks camera shots for a screenplay's beats following the SPEC rules:
 *  - the speaker gets a close-up / medium shot
 *  - reaction shots cut to the listener on emotional lines
 *  - return to two_shot every few lines
 *  - never cut faster than 1.2s
 *
 * An explicit `camera` on a beat always wins (unless it is "auto").
 */
import type { ShotName } from './camera';

export interface DirectorBeat {
  type: string;
  who?: string;
  emotion?: string;
  camera?: string;
  text?: string;
  seconds?: number;
  do?: string;
}

const EMOTIONAL = new Set(['surprised', 'angry', 'sad', 'happy']);
const MIN_CUT_INTERVAL = 1.2; // seconds
const TWO_SHOT_EVERY = 3; // return to two_shot after this many lines

export class Director {
  private linesSinceTwoShot = 0;
  private lastCutTime = -Infinity;
  private currentTime = 0;
  private lastShot: ShotName = 'two_shot';
  private rng: () => number = Math.random;
  private seed: number | null = null;

  reset(): void {
    this.linesSinceTwoShot = 0;
    this.lastCutTime = -Infinity;
    this.currentTime = 0;
    this.lastShot = 'two_shot';
    if (this.seed !== null) {
      // Restart the seeded stream so repeated exports are identical.
      let s = this.seed >>> 0;
      this.rng = () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }
  }

  /**
   * Use a seeded PRNG for shot decisions so renders are reproducible
   * (same screenplay + seed = same video). Pass null for live randomness.
   */
  setDeterministic(seed: number | null): void {
    this.seed = seed;
    this.reset();
  }

  /** Call every frame with the current timeline time (seconds). */
  update(time: number): void {
    this.currentTime = time;
  }

  get currentShot(): ShotName {
    return this.lastShot;
  }

  /**
   * Decide the shot for a beat. `speakerId` is the character acting/speaking,
   * `listenerId` is the other character (or null).
   */
  decideShot(beat: DirectorBeat, speakerId: string | null, listenerId: string | null): ShotName {
    // Explicit camera override wins.
    if (beat.camera && beat.camera !== 'auto') {
      return beat.camera as ShotName;
    }

    const canCut = this.currentTime - this.lastCutTime >= MIN_CUT_INTERVAL;

    // Return to two_shot periodically.
    if (this.linesSinceTwoShot >= TWO_SHOT_EVERY) {
      this.linesSinceTwoShot = 0;
      return this.commit('two_shot', canCut);
    }

    if (beat.type === 'line') {
      this.linesSinceTwoShot++;
      const emotional = beat.emotion ? EMOTIONAL.has(beat.emotion) : false;

      // Reaction shot: cut to the listener on emotional lines (if we can cut).
      if (emotional && listenerId && canCut && this.rng() < 0.6) {
        // Show the listener reacting, then we'll come back.
        return this.commit('close_up', canCut, listenerId);
      }

      // Otherwise focus the speaker with a close-up or medium.
      const shot: ShotName = this.rng() < 0.65 ? 'close_up' : 'medium';
      return this.commit(shot, canCut);
    }

    if (beat.type === 'action' || beat.type === 'pause') {
      // Wide or two_shot for non-dialogue beats.
      return this.commit(this.rng() < 0.5 ? 'two_shot' : 'wide', canCut);
    }

    // shot / sfx / title / emotion beats
    return this.commit('two_shot', canCut);
  }

  private commit(shot: ShotName, canCut: boolean, _focusOverride?: string): ShotName {
    if (canCut) {
      this.lastCutTime = this.currentTime;
      this.lastShot = shot;
    }
    // If we can't cut yet, keep the previous shot (never cut faster than 1.2s).
    return canCut ? shot : this.lastShot;
  }
}