/**
 * Screenplay timeline: build a deterministic schedule from a screenplay and
 * play it back in sync with audio, lip-sync, emotions, gestures and subtitles.
 *
 * The timeline is the single source of truth for "what happens at time t".
 */
import type { VisemeTrack, EmotionName } from './face';
import type { GestureName } from './body';
import type { ShotName } from './camera';
import type { SetDef } from './sets';

// ---------------------------------------------------------------------------
// Screenplay types
// ---------------------------------------------------------------------------
export interface CastMember {
  id: string;
  character: string;
  voice: string;
  name: string;
  /** Optional 3D costume preset (see wardrobe.ts). */
  costume?: string;
  /** Optional outfit tint (hex color like "#3b6ea5", or "none"). */
  tint?: string;
  /** Optional locked physical/wardrobe description for ComfyUI consistency across shots (legacy). */
  appearance?: string;
  /** Locked permanent traits across the entire series: age, race, face, eyes, exact hair color & style, build. */
  identity?: string;
  /** Default clothing/armor (can be overridden per scene via scene.outfits or beat.outfit). */
  defaultOutfit?: string;
  /** Locked Flux seed across all chapters of the series. */
  seed?: number;
  /** Optional saved Reference Portrait PNG URL (e.g. /series/<slug>/refs/<charId>.png) for Flux Redux locking. */
  refImageUrl?: string;
  /** True for off-screen narrators (renders action/scene visualPrompt instead of talking head). */
  isNarrator?: boolean;
}

export interface SystemBoxDef {
  title?: string;
  body: string;
}

export interface ScreenplayBeat {
  type: string;
  who?: string;
  emotion?: string;
  gesture?: string;
  camera?: string;
  text?: string;
  seconds?: number;
  do?: string;
  set?: string;
  lighting?: string;
  /** move beat: walk to this position [x, y, z] over `seconds`. */
  to?: [number, number, number];
  /** move beat: face this cast id (or "camera") while/after moving. */
  face?: string;
  /** Optional real VRMA mocap animation name (relax, angry, blush, clapping, goodbye, jump, look_around, sad, sleepy, surprised, thinking). */
  anim?: string;
  /** SFX name for 'sfx' beats (vine_boom, record_scratch, whoosh, pop, ding, rimshot, alert). */
  name?: string;
  /** CTA end card fields for 'cta' beats. */
  title?: string;
  subtitle?: string;
  url?: string;
  badge?: string;
  /** Optional product screenshot URL to pop up as a showcase card during this beat. */
  media?: string;
  mediaLabel?: string;
  /** Optional custom Flux/ComfyUI visual prompt for narration, action, or monster shots. */
  visualPrompt?: string;
  /** Optional cast id featured in a narrator/action visualPrompt so their locked identity & seed apply! */
  featuredWho?: string;
  /** Optional outfit override for this specific beat. */
  outfit?: string;
  /** Optional LitRPG glowing blue System Notification HUD box during this beat. */
  systemBox?: SystemBoxDef;
}

export interface ScreenplayScene {
  id: string;
  set?: string;
  /** Optional rich visual environment description for ComfyUI (e.g. "wood-paneled basement dojo", "floating marble cloud sect"). */
  setting?: string;
  /** Optional per-character outfit overrides for this scene (character identity stays locked!). */
  outfits?: Record<string, string>;
  customSet?: SetDef;
  lighting?: string;
  music?: string | null;
  staging?: Record<string, { pos: [number, number, number]; face?: string; posture?: 'stand' | 'sit' }>;
  beats: ScreenplayBeat[];
}

export interface Screenplay {
  title: string;
  /** Optional Series Cast Bible slug for cross-chapter continuity. */
  seriesSlug?: string;
  format?: { aspect?: string; width?: number; height?: number; fps?: number };
  cast: CastMember[];
  scenes: ScreenplayScene[];
}

// ---------------------------------------------------------------------------
// Timeline types
// ---------------------------------------------------------------------------
export interface TtsAsset {
  wavUrl: string;
  durationSec: number;
  visemeTrack: VisemeTrack;
}

export interface TimelineBeat {
  index: number;
  type: string;
  start: number;
  duration: number;
  end: number;
  who?: string;
  text?: string;
  emotion?: EmotionName;
  gesture?: GestureName;
  camera?: ShotName | 'auto';
  tts?: TtsAsset;
  seconds?: number;
  do?: string;
  set?: string;
  lighting?: string;
  to?: [number, number, number];
  face?: string;
  anim?: string;
  name?: string;
  title?: string;
  subtitle?: string;
  url?: string;
  badge?: string;
  media?: string;
  mediaLabel?: string;
  visualPrompt?: string;
  featuredWho?: string;
  outfit?: string;
  systemBox?: SystemBoxDef;
  setting?: string;
  sceneId?: string;
}

export interface Timeline {
  duration: number;
  beats: TimelineBeat[];
  cast: CastMember[];
}

const DEFAULT_ACTION_DURATION = 0.7;
const DEFAULT_SHOT_DURATION = 0.4;
const LINE_TAIL = 0.25;

// ---------------------------------------------------------------------------
// TTS pre-fetch
// ---------------------------------------------------------------------------
export interface PrefetchProgress {
  done: number;
  total: number;
  currentText: string;
}

export async function prefetchScreenplayTts(
  screenplay: Screenplay,
  onProgress?: (p: PrefetchProgress) => void
): Promise<Map<string, TtsAsset>> {
  const castById = new Map(screenplay.cast.map((c) => [c.id, c]));

  const lines: Array<{ text: string; voice: string }> = [];
  for (const scene of screenplay.scenes) {
    for (const beat of scene.beats) {
      if (beat.type === 'line' && beat.text && beat.who) {
        const member = castById.get(beat.who);
        lines.push({ text: beat.text, voice: member?.voice ?? 'af_heart' });
      }
    }
  }

  const assets = new Map<string, TtsAsset>();
  let done = 0;
  for (const line of lines) {
    onProgress?.({ done, total: lines.length, currentText: line.text });
    const res = await fetch('/api/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: line.text, voice: line.voice, speed: 1.0 }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(err.error ?? `TTS failed for "${line.text}"`);
    }
    const data = (await res.json()) as TtsAsset;
    assets.set(`${line.voice}|${line.text}`, data);
    done++;
  }
  onProgress?.({ done, total: lines.length, currentText: '' });
  return assets;
}

function lookupAsset(assets: Map<string, TtsAsset>, voice: string, text: string): TtsAsset | undefined {
  return assets.get(`${voice}|${text}`);
}

// ---------------------------------------------------------------------------
// Timeline build
// ---------------------------------------------------------------------------
export function buildTimeline(
  screenplay: Screenplay,
  assets: Map<string, TtsAsset>
): Timeline {
  const castById = new Map(screenplay.cast.map((c) => [c.id, c]));
  const beats: TimelineBeat[] = [];
  let t = 0;
  let index = 0;

  for (const scene of screenplay.scenes) {
    for (const beat of scene.beats) {
      const tb: TimelineBeat = {
        index: index++,
        type: beat.type,
        start: t,
        duration: 0,
        end: t,
        who: beat.who,
        text: beat.text,
        emotion: beat.emotion as EmotionName | undefined,
        gesture: beat.gesture as GestureName | undefined,
        camera: beat.camera as ShotName | 'auto' | undefined,
        seconds: beat.seconds,
        do: beat.do,
        set: beat.set ?? scene.set,
        lighting: beat.lighting ?? scene.lighting,
        to: beat.to,
        face: beat.face,
        anim: beat.anim,
        name: beat.name,
        title: beat.title,
        subtitle: beat.subtitle,
        url: beat.url,
        badge: beat.badge,
        media: beat.media,
        mediaLabel: beat.mediaLabel,
        visualPrompt: beat.visualPrompt,
        featuredWho: beat.featuredWho,
        outfit: beat.outfit ?? (beat.who ? scene.outfits?.[beat.who] : undefined),
        systemBox: beat.systemBox,
        setting: scene.setting,
        sceneId: scene.id,
      };

      switch (beat.type) {
        case 'line': {
          const member = beat.who ? castById.get(beat.who) : undefined;
          const tts = member ? lookupAsset(assets, member.voice, beat.text ?? '') : undefined;
          tb.tts = tts;
          tb.duration = (tts?.durationSec ?? 1.5) + LINE_TAIL;
          break;
        }
        case 'pause':
          tb.duration = beat.seconds ?? 0.5;
          break;
        case 'action':
          tb.duration = DEFAULT_ACTION_DURATION;
          break;
        case 'move':
          // Walking takes ~1.4s by default; explicit `seconds` wins.
          tb.duration = Math.max(0.6, beat.seconds ?? 1.4);
          break;
        case 'cta':
          tb.duration = Math.max(1.5, beat.seconds ?? 3.5);
          break;
        case 'sfx':
          tb.duration = beat.seconds ?? 0.35;
          break;
        case 'shot':
        case 'title':
        case 'emotion':
          tb.duration = DEFAULT_SHOT_DURATION;
          break;
        default:
          tb.duration = DEFAULT_SHOT_DURATION;
      }

      tb.end = t + tb.duration;
      t = tb.end;
      beats.push(tb);
    }
  }

  return { duration: t, beats, cast: screenplay.cast };
}

// ---------------------------------------------------------------------------
// Playback
// ---------------------------------------------------------------------------
export interface TimelinePlaybackHooks {
  /** A line beat started: play its audio + viseme track. */
  onLineStart?: (beat: TimelineBeat) => void;
  /** A line beat ended. */
  onLineEnd?: (beat: TimelineBeat) => void;
  /** Any beat started (for gestures / emotions / director). */
  onBeatStart?: (beat: TimelineBeat) => void;
  /** Subtitle text changed (null = hide). */
  onSubtitle?: (text: string | null, speakerName?: string) => void;
  /** Playback reached the end. */
  onEnd?: () => void;
}

export class TimelinePlayer {
  readonly timeline: Timeline;
  private hooks: TimelinePlaybackHooks;
  private audio: HTMLAudioElement | null = null;
  private activeLine: TimelineBeat | null = null;
  private lastBeatIndex = -1;

  time = 0;
  playing = false;
  /** When true, line beats do not start HTML audio (used during MP4 export). */
  audioSuppressed = false;
  /**
   * When true, update(dt) advances the timeline and fires beat transitions
   * even though `playing` is false. Used by the deterministic MP4 exporter,
   * which steps frames manually instead of running real-time playback.
   */
  stepping = false;
  private ended = false;

  constructor(timeline: Timeline, hooks: TimelinePlaybackHooks = {}) {
    this.timeline = timeline;
    this.hooks = hooks;
  }

  get duration(): number {
    return this.timeline.duration;
  }

  /** The beat active at the current time (or null). */
  activeBeat(): TimelineBeat | null {
    for (const b of this.timeline.beats) {
      if (this.time >= b.start && this.time < b.end) return b;
    }
    return null;
  }

  play(): void {
    if (this.ended) this.seek(0);
    this.playing = true;
  }

  pause(): void {
    this.playing = false;
    this.stopAudio();
  }

  stop(): void {
    this.playing = false;
    this.stopAudio();
    this.seek(0);
  }

  seek(t: number): void {
    this.time = Math.max(0, Math.min(t, this.duration));
    this.ended = false;
    // Stop any playing audio when scrubbing.
    this.stopAudio();
    this.activeLine = null;
    this.lastBeatIndex = -1;
  }

  private stopAudio(): void {
    if (this.audio) {
      this.audio.pause();
      this.audio = null;
    }
  }

  /** Advance playback by dt seconds. Returns true if still playing. */
  update(dt: number): boolean {
    if (!this.playing && !this.stepping) return false;

    this.time += dt;
    if (this.time >= this.duration) {
      this.time = this.duration;
      this.playing = false;
      this.stopAudio();
      if (!this.ended) {
        this.ended = true;
        this.hooks.onEnd?.();
        this.hooks.onSubtitle?.(null);
      }
      return false;
    }

    this.processBeats();
    return true;
  }

  private processBeats(): void {
    const beat = this.activeBeat();
    if (!beat) return;

    // Detect beat transitions.
    if (beat.index !== this.lastBeatIndex) {
      // Ending the previous line (if any).
      if (this.activeLine && this.activeLine.index !== beat.index) {
        this.hooks.onLineEnd?.(this.activeLine);
        this.activeLine = null;
      }
      this.lastBeatIndex = beat.index;
      this.hooks.onBeatStart?.(beat);

      if (beat.type === 'line') {
        this.activeLine = beat;
        this.hooks.onLineStart?.(beat);
        this.startAudio(beat);
      }
    }

    // Subtitles: show the active line's text.
    const active = this.activeBeat();
    if (active && active.type === 'line' && active.text) {
      const member = this.timeline.cast.find((c) => c.id === active.who);
      this.hooks.onSubtitle?.(active.text, member?.name);
    } else if (active && (active.type === 'pause' || active.type === 'action')) {
      // keep the last subtitle during short pauses/actions
    } else {
      this.hooks.onSubtitle?.(null);
    }
  }

  private startAudio(beat: TimelineBeat): void {
    this.stopAudio();
    if (!beat.tts || this.audioSuppressed) return;
    const audio = new Audio(beat.tts.wavUrl);
    audio.play().catch(() => {
      // Autoplay may be blocked; the viseme track still drives the mouth.
    });
    this.audio = audio;
  }

  /** The audio element currently playing a line (for sync), or null. */
  getActiveAudio(): HTMLAudioElement | null {
    return this.audio;
  }

  /** The line beat currently active (for lip-sync), or null. */
  getActiveLine(): TimelineBeat | null {
    return this.activeLine;
  }
}