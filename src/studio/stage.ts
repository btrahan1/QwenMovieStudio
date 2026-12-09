/**
 * Stage: orchestrates the 3D scene, characters, set, lighting, camera rigs,
 * auto-director and timeline playback.
 *
 * The stage owns the render loop. The main.ts UI drives it (play/pause/scrub,
 * set/lighting/character swaps, preview camera, free orbit, subtitles).
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

import {
  loadCharacter,
  getHeadWorldPosition,
  type CharacterEntry,
  type LoadedCharacter,
} from './character';
import { FaceRig, type EmotionName, type VisemeTrack } from './face';
import { BodyRig, type GestureName } from './body';
import { MocapRig, pickMocapForCue } from './mocap';
import { drawStudioOverlay, type CaptionState, type CtaState, type MediaOverlayState, type SystemBoxState } from './overlay';
import {
  buildSet,
  createLightingRig,
  loadSetDef,
  getPresetBackground,
  type BuiltSet,
  type LightingRig,
  type LightingPresetName,
  type SetDef,
} from './sets';
import { CameraRig, type ShotName, type ShotTargets } from './camera';
import { Director } from './director';
import { createWardrobe, type Wardrobe, type CostumeId } from './wardrobe';
import {
  TimelinePlayer,
  type Screenplay,
  type Timeline,
  type TimelineBeat,
  type TtsAsset,
} from './timeline';

export interface StageCharacter {
  castId: string;
  name: string;
  characterId: string;
  loaded: LoadedCharacter;
  face: FaceRig;
  body: BodyRig;
  mocap: MocapRig;
  wardrobe: Wardrobe;
  seated: boolean;
}

export interface StageCallbacks {
  onSubtitle?: (text: string | null, speakerName?: string) => void;
  onShot?: (shot: ShotName) => void;
  onTime?: (time: number, duration: number, playing: boolean) => void;
  onEnd?: () => void;
}

const STAGE_CENTER = new THREE.Vector3(0, 0, 0);

export class Stage {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  readonly camera: THREE.PerspectiveCamera;
  readonly controls: OrbitControls;

  private container: HTMLElement;
  private callbacks: StageCallbacks;
  private overlayCanvas: HTMLCanvasElement;
  private overlayCtx: CanvasRenderingContext2D | null;
  private captionsEnabled = true;

  private lighting: LightingRig;
  private currentSet: BuiltSet | null = null;
  private currentSetId: string | null = null;

  private characters = new Map<string, StageCharacter>(); // castId -> char
  private characterGroup = new THREE.Group();

  private cameraRig: CameraRig;
  private director = new Director();
  private previewShot: ShotName | 'auto' = 'auto';
  private freeOrbit = false;

  private timeline: Timeline | null = null;
  private player: TimelinePlayer | null = null;
  private screenplay: Screenplay | null = null;

  private clock = new THREE.Clock();
  private running = false;
  private disposed = false;
  private stepping = false;
  private virtualTime: number | null = null;

  // Scratch vectors
  private headPositions = new Map<string, THREE.Vector3>();
  private headForwards = new Map<string, THREE.Vector3>();
  private gazeTarget = new THREE.Vector3();

  // Movement: per-character position keyframes derived from `move` beats,
  // evaluated deterministically from timeline time (scrub + MP4 safe).
  private posKeys = new Map<string, Array<{ t: number; pos: THREE.Vector3; face?: string }>>();
  private faceTargets = new Map<string, string | null>();

  constructor(container: HTMLElement, callbacks: StageCallbacks = {}) {
    this.container = container;
    this.callbacks = callbacks;

    this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    container.appendChild(this.renderer.domElement);

    // 2D overlay canvas for live Kinetic TikTok Captions + CTA End Cards.
    this.overlayCanvas = document.createElement('canvas');
    this.overlayCanvas.style.position = 'absolute';
    this.overlayCanvas.style.inset = '0';
    this.overlayCanvas.style.width = '100%';
    this.overlayCanvas.style.height = '100%';
    this.overlayCanvas.style.pointerEvents = 'none';
    this.overlayCanvas.style.zIndex = '5';
    container.appendChild(this.overlayCanvas);
    this.overlayCtx = this.overlayCanvas.getContext('2d');

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x1a1c22);

    this.camera = new THREE.PerspectiveCamera(50, 1, 0.05, 100);
    // Sets have their back wall at -Z, so the studio camera sits on +Z.
    this.camera.position.set(0, 1.5, 3.6);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.minDistance = 0.3;
    this.controls.maxDistance = 15;
    this.controls.target.copy(STAGE_CENTER).add(new THREE.Vector3(0, 1.2, 0));
    this.controls.enabled = false; // free orbit off by default

    this.lighting = createLightingRig();
    this.scene.add(this.lighting.group);
    this.scene.add(this.characterGroup);

    this.cameraRig = new CameraRig(this.camera);

    this.resize();
    window.addEventListener('resize', this.resize);
  }

  private resize = (): void => {
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    if (w === 0 || h === 0) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  };

  // -------------------------------------------------------------------------
  // Set & lighting
  // -------------------------------------------------------------------------
  async setSet(setId: string): Promise<void> {
    if (this.currentSetId === setId) return;
    const def: SetDef = await loadSetDef(setId);
    this.applySetDef(def);
  }

  /** Build a custom procedural set recipe inline (from screenplay.scenes[].customSet). */
  setCustomSet(def: SetDef): void {
    this.applySetDef(def);
  }

  private applySetDef(def: SetDef): void {
    if (this.currentSet) {
      this.scene.remove(this.currentSet.group);
      this.currentSet.dispose();
    }
    this.currentSet = buildSet(def);
    this.scene.add(this.currentSet.group);
    this.currentSetId = def.id ?? '__custom__';
    if (def.defaultLighting) this.setLighting(def.defaultLighting);
    if (def.skyColor) (this.scene.background as THREE.Color).set(def.skyColor);
  }

  setLighting(preset: LightingPresetName): void {
    this.lighting.setPreset(preset);
    (this.scene.background as THREE.Color).set(getPresetBackground(preset));
  }

  // -------------------------------------------------------------------------
  // Characters
  // -------------------------------------------------------------------------
  /**
   * Load (or reload) the full cast from a screenplay + pre-fetched TTS assets.
   * Positions characters according to the first scene's staging.
   */
  async loadCast(
    screenplay: Screenplay,
    characterEntries: Map<string, CharacterEntry>
  ): Promise<void> {
    this.screenplay = screenplay;

    // Remove existing characters.
    for (const sc of this.characters.values()) {
      this.characterGroup.remove(sc.loaded.vrm.scene);
      sc.face.dispose();
      sc.body.dispose();
      sc.mocap.dispose();
      sc.wardrobe.dispose();
      sc.loaded.dispose();
    }
    this.characters.clear();

    const scene = screenplay.scenes[0];
    const staging = scene?.staging ?? {};

    this.posKeys.clear();
    this.faceTargets.clear();

    for (const member of screenplay.cast) {
      const entry = characterEntries.get(member.character);
      if (!entry) {
        console.warn(`[stage] no VRM entry for character '${member.character}'`);
        continue;
      }
      const loaded = await loadCharacter(entry);
      const staging0 = staging[member.id];
      const startPos = new THREE.Vector3();
      if (staging0?.pos) {
        startPos.set(...staging0.pos);
      } else {
        // Default: spread characters out.
        const idx = screenplay.cast.indexOf(member);
        startPos.set((idx - (screenplay.cast.length - 1) / 2) * 1.4, 0, 0);
      }
      loaded.vrm.scene.position.copy(startPos);
      this.posKeys.set(member.id, [{ t: 0, pos: startPos }]);
      // Face the other character (or camera) based on staging.
      this.orientCharacter(loaded, member.id, staging, screenplay.cast);

      this.characterGroup.add(loaded.vrm.scene);

      const face = new FaceRig(loaded);
      const body = new BodyRig(loaded);
      const seated = staging0?.posture === 'sit';
      if (seated) body.setSeated(true);
      const mocap = new MocapRig(loaded);
      await mocap.init();
      // Gaze at the camera by default in the studio.
      face.setGazeBase(new THREE.Vector3(0, 1.5, 3));
      face.setVirtualTime(this.virtualTime);

      const wardrobe = createWardrobe(loaded);
      if (member.costume && member.costume !== 'none') {
        wardrobe.setCostume(member.costume as CostumeId);
      }
      if (member.tint && member.tint !== 'none') wardrobe.setTint(member.tint);

      this.characters.set(member.id, {
        castId: member.id,
        name: member.name,
        characterId: member.character,
        loaded,
        face,
        body,
        mocap,
        wardrobe,
        seated,
      });
    }

    // Set body targets: each character faces the others.
    this.updateBodyTargets();
  }

  /**
   * Derive per-character position keyframes from `move` beats so movement is a
   * pure function of timeline time (deterministic for scrubbing + MP4 export).
   */
  private buildPositionTracks(timeline: Timeline): void {
    for (const beat of timeline.beats) {
      if (beat.type !== 'move' || !beat.who || !beat.to) continue;
      const keys = this.posKeys.get(beat.who);
      if (!keys) continue;
      const last = keys[keys.length - 1];
      keys.push({
        t: beat.start,
        pos: last.pos.clone(),
        face: beat.face,
      });
      keys.push({
        t: beat.start + beat.duration,
        pos: new THREE.Vector3(...beat.to),
        face: beat.face,
      });
    }
  }

  /** Smoothstep ease for walking. */
  private static ease(t: number): number {
    return t * t * (3 - 2 * t);
  }

  /** Position + facing of a character at timeline time t (deterministic). */
  private applyMovement(t: number): void {
    for (const [id, sc] of this.characters) {
      const keys = this.posKeys.get(id);
      if (!keys || keys.length === 0) continue;

      // Find the surrounding keyframes.
      let a = keys[0];
      let b: { t: number; pos: THREE.Vector3; face?: string } | null = null;
      for (let i = 0; i < keys.length; i++) {
        if (keys[i].t <= t) {
          a = keys[i];
          b = keys[i + 1] ?? null;
        } else {
          break;
        }
      }

      const pos = new THREE.Vector3();
      if (b && t < b.t) {
        const k = Stage.ease(Math.max(0, Math.min(1, (t - a.t) / Math.max(0.001, b.t - a.t))));
        pos.lerpVectors(a.pos, b.pos, k);
      } else {
        pos.copy(a.pos);
      }
      sc.loaded.vrm.scene.position.copy(pos);

      // Facing: the active move keyframe's face target wins (scrub-safe), then
      // event-driven face targets (action beats); otherwise keep the staging
      // orientation from loadCast.
      const faceTarget = a.face ?? this.faceTargets.get(id);
      if (faceTarget) {
        let toward: THREE.Vector3 | null = null;
        if (faceTarget === 'camera') {
          toward = this.camera.position.clone();
        } else {
          const other = this.characters.get(faceTarget);
          if (other) toward = other.loaded.vrm.scene.position.clone();
        }
        if (toward) {
          toward.y = pos.y;
          const dir = toward.sub(pos);
          if (dir.lengthSq() > 0.0001) {
            sc.loaded.vrm.scene.rotation.y = sc.loaded.baseYaw + Math.atan2(dir.x, dir.z);
          }
        }
      }
    }
  }

  private orientCharacter(
    loaded: LoadedCharacter,
    castId: string,
    staging: NonNullable<Screenplay['scenes'][0]['staging']>,
    _cast: Screenplay['cast']
  ): void {
    const s = staging[castId];
    if (s?.face) {
      // Turn toward the target character, cheated ~35 deg open toward the +Z camera
      // (classic sitcom blocking so both faces read clearly in two-shots and close-ups).
      const targetStaging = staging[s.face];
      if (targetStaging?.pos) {
        const from = new THREE.Vector3(...s.pos);
        const to = new THREE.Vector3(...targetStaging.pos);
        const dir = to.sub(from).normalize();
        dir.z += 0.65; // cheat open toward +Z stage front
        const yaw = Math.atan2(dir.x, dir.z);
        loaded.vrm.scene.rotation.y = loaded.baseYaw + yaw;
        return;
      }
    }
    // Default: face the +Z stage camera.
    loaded.vrm.scene.rotation.y = loaded.baseYaw;
  }

  private updateBodyTargets(): void {
    const ids = [...this.characters.keys()];
    for (const [id, sc] of this.characters) {
      // Each character targets the first *other* character.
      const otherId = ids.find((o) => o !== id);
      const other = otherId ? this.characters.get(otherId) : null;
      sc.body.setTarget(other ? other.loaded : null);
    }
  }

  /** Swap a cast member's VRM model live. */
  async swapCharacterModel(castId: string, entry: CharacterEntry): Promise<void> {
    const sc = this.characters.get(castId);
    if (!sc) return;
    const old = sc.loaded;
    const pos = old.vrm.scene.position.clone();
    const rotY = old.vrm.scene.rotation.y;

    this.characterGroup.remove(old.vrm.scene);
    sc.face.dispose();
    sc.body.dispose();
    sc.mocap.dispose();
    sc.wardrobe.dispose();
    old.dispose();

    const loaded = await loadCharacter(entry);
    loaded.vrm.scene.position.copy(pos);
    loaded.vrm.scene.rotation.y = rotY;
    this.characterGroup.add(loaded.vrm.scene);

    sc.loaded = loaded;
    sc.characterId = entry.id;
    sc.face = new FaceRig(loaded);
    sc.face.setGazeBase(new THREE.Vector3(0, 1.5, 3));
    sc.face.setVirtualTime(this.virtualTime);
    sc.body = new BodyRig(loaded);
    if (sc.seated) sc.body.setSeated(true);
    sc.mocap = new MocapRig(loaded);
    await sc.mocap.init();
    // Re-apply the cast member's costume/tint onto the new model.
    const member = this.screenplay?.cast.find((c) => c.id === castId);
    sc.wardrobe = createWardrobe(loaded);
    if (member?.costume && member.costume !== 'none') {
      sc.wardrobe.setCostume(member.costume as CostumeId);
    }
    if (member?.tint && member.tint !== 'none') sc.wardrobe.setTint(member.tint);
    this.updateBodyTargets();
  }

  /** Swap a cast member's costume preset live. */
  setCostume(castId: string, costume: CostumeId): void {
    this.characters.get(castId)?.wardrobe.setCostume(costume);
  }

  /** Tint a cast member's clothing live ('none'/null removes the tint). */
  setOutfitTint(castId: string, tint: string | null): void {
    this.characters.get(castId)?.wardrobe.setTint(tint);
  }

  // -------------------------------------------------------------------------
  // Timeline / playback
  // -------------------------------------------------------------------------
  loadTimeline(timeline: Timeline): void {
    this.timeline = timeline;
    this.buildPositionTracks(timeline);
    this.player = new TimelinePlayer(timeline, {
      onLineStart: (beat) => this.handleLineStart(beat),
      onLineEnd: (beat) => this.handleLineEnd(beat),
      onBeatStart: (beat) => this.handleBeatStart(beat),
      onSubtitle: (text, name) => this.callbacks.onSubtitle?.(text, name),
      onEnd: () => {
        this.callbacks.onEnd?.();
        this.callbacks.onTime?.(this.player?.time ?? 0, this.timeline?.duration ?? 0, false);
      },
    });
    this.director.reset();
  }

  play(): void {
    this.player?.play();
  }

  pause(): void {
    this.player?.pause();
  }

  stop(): void {
    this.player?.stop();
    this.resetCharacters();
  }

  seek(t: number): void {
    this.player?.seek(t);
    // Re-apply the state at the new time (for scrubbing).
    this.applyStateAtTime(this.player?.time ?? 0);
  }

  get playing(): boolean {
    return this.player?.playing ?? false;
  }

  get time(): number {
    return this.player?.time ?? 0;
  }

  get duration(): number {
    return this.timeline?.duration ?? 0;
  }

  /** The active timeline player (used by the deterministic MP4 exporter). */
  get timelinePlayer(): TimelinePlayer | null {
    return this.player;
  }

  /** Make the auto-director's shot decisions reproducible (MP4 export). */
  setDirectorSeed(seed: number | null): void {
    this.director.setDeterministic(seed);
  }

  private resetCharacters(): void {
    for (const sc of this.characters.values()) {
      sc.face.stopTrack();
      sc.face.setEmotion('neutral');
      sc.body.setGesture('idle');
      sc.mocap.stop(0.2);
    }
  }

  /** Toggle kinetic TikTok captions overlay (both live preview & MP4 export). */
  setCaptionsEnabled(on: boolean): void {
    this.captionsEnabled = on;
  }

  /** Compute current kinetic caption, media showcase, LitRPG system box & CTA end-card state from the active beat. */
  private getOverlayState(): { caption: CaptionState | null; cta: CtaState | null; media: MediaOverlayState | null; systemBox: SystemBoxState | null } {
    if (!this.player) return { caption: null, cta: null, media: null, systemBox: null };
    const beat = this.player.activeBeat();
    if (!beat) return { caption: null, cta: null, media: null, systemBox: null };
    const t = this.player.time;
    const dur = Math.max(0.05, beat.end - beat.start);
    const progress = Math.max(0, Math.min(1, (t - beat.start) / dur));
    const media: MediaOverlayState | null = beat.media
      ? { imageUrl: beat.media, label: beat.mediaLabel, progress }
      : null;
    const systemBox: SystemBoxState | null = beat.systemBox?.body
      ? { title: beat.systemBox.title, body: beat.systemBox.body, progress }
      : null;

    if (beat.type === 'cta' && beat.title) {
      return {
        caption: null,
        cta: {
          title: beat.title,
          subtitle: beat.subtitle,
          url: beat.url,
          badge: beat.badge,
          progress,
        },
        media: null,
        systemBox: null,
      };
    }
    if (beat.type === 'line' && beat.text) {
      const sc = beat.who ? this.characters.get(beat.who) : null;
      return {
        caption: {
          text: beat.text,
          speaker: sc?.name ?? beat.who,
          progress,
        },
        cta: null,
        media,
        systemBox,
      };
    }
    return { caption: null, cta: null, media, systemBox };
  }

  /** Draw live kinetic captions, media showcase, LitRPG system box & CTA end-card onto an arbitrary 2D canvas. */
  drawOverlayOn(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    const { caption, cta, media, systemBox } = this.getOverlayState();
    drawStudioOverlay(ctx, width, height, caption, cta, this.captionsEnabled, media, systemBox);
  }

  private renderLiveOverlay(): void {
    if (!this.overlayCtx) return;
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    if (w <= 0 || h <= 0) return;
    if (this.overlayCanvas.width !== w || this.overlayCanvas.height !== h) {
      this.overlayCanvas.width = w;
      this.overlayCanvas.height = h;
    }
    this.overlayCtx.clearRect(0, 0, w, h);
    this.drawOverlayOn(this.overlayCtx, w, h);
  }

  // -- beat handlers ---------------------------------------------------------

  private handleLineStart(beat: TimelineBeat): void {
    const sc = beat.who ? this.characters.get(beat.who) : null;
    if (!sc) return;

    // Emotion
    if (beat.emotion) sc.face.setEmotion(beat.emotion, 1);

    // Gesture + real VRMA mocap acting (seated characters keep seated lower-body posture)
    if (beat.gesture) sc.body.setGesture(beat.gesture);
    else sc.body.setGesture('beat');
    if (!sc.seated) {
      sc.mocap.play(pickMocapForCue(beat.emotion, beat.gesture, beat.anim), 0.25);
    }

    // Lip sync: start the viseme track synced with the audio.
    if (beat.tts) {
      const audio = this.player?.getActiveAudio();
      const startAt = this.virtualTime !== null
        ? this.virtualTime
        : audio ? performance.now() / 1000 : undefined;
      sc.face.playTrack(beat.tts.visemeTrack as VisemeTrack, [], startAt);
    }

    // Nod on emphasized lines (exclamation marks / all-caps words).
    if (beat.text && /[!?]/.test(beat.text)) sc.face.nod(1);
  }

  private handleLineEnd(beat: TimelineBeat): void {
    const sc = beat.who ? this.characters.get(beat.who) : null;
    if (!sc) return;
    sc.face.stopTrack();
    sc.body.setGesture('idle');
    sc.mocap.stop(0.3);
  }

  private handleBeatStart(beat: TimelineBeat): void {
    // Action beats trigger gestures + real VRMA mocap (and optional facing).
    if (beat.type === 'action' && beat.who) {
      const sc = this.characters.get(beat.who);
      if (sc) {
        if (beat.do) sc.body.setGesture(beat.do as GestureName);
        if (!sc.seated) sc.mocap.play(pickMocapForCue(beat.emotion, beat.do, beat.anim), 0.25);
      }
      if (beat.face) this.faceTargets.set(beat.who, beat.face);
    }
    // Comedic SFX beats play in live preview (and are muxed into MP4 via audioClips).
    if (beat.type === 'sfx' && beat.name && !this.stepping && !this.player?.audioSuppressed) {
      try {
        const sfxAudio = new Audio(`/cache/sfx/${encodeURIComponent(beat.name)}.wav`);
        void sfxAudio.play().catch(() => undefined);
      } catch {
        // ignore playback errors
      }
    }
    // Move beats: remember the facing target (position is handled by
    // applyMovement() from the deterministic keyframe track).
    if (beat.type === 'move' && beat.who && beat.face) {
      this.faceTargets.set(beat.who, beat.face);
    }
    // Emotion beats change a character's emotion mid-scene.
    if (beat.type === 'emotion' && beat.who && beat.emotion) {
      const sc = this.characters.get(beat.who);
      if (sc) sc.face.setEmotion(beat.emotion, 1);
    }
    // Set / lighting changes.
    if (beat.set) void this.setSet(beat.set);
    if (beat.lighting) this.setLighting(beat.lighting as LightingPresetName);

    // Director picks the shot (unless a preview shot is forced).
    if (this.previewShot === 'auto') {
      const speakerId = beat.who ?? null;
      const otherId = this.otherCharacterId(speakerId);
      const shot = this.director.decideShot(beat, speakerId, otherId);
      this.cameraRig.setShot(shot, true);
      this.callbacks.onShot?.(shot);
    }
  }

  private otherCharacterId(id: string | null): string | null {
    const ids = [...this.characters.keys()];
    return ids.find((o) => o !== id) ?? null;
  }

  /** Re-apply emotions/gestures/lip-sync for the beat active at time t (scrub). */
  private applyStateAtTime(t: number): void {
    if (!this.timeline) return;
    this.resetCharacters();
    this.applyMovement(t);
    // Find the active line and apply its emotion/gesture/lip-sync.
    for (const beat of this.timeline.beats) {
      if (t >= beat.start && t < beat.end) {
        if (beat.type === 'line' && beat.who) {
          const sc = this.characters.get(beat.who);
          if (sc) {
            if (beat.emotion) sc.face.setEmotion(beat.emotion, 1);
            sc.body.setGesture(beat.gesture ?? 'beat');
            if (beat.tts) {
              // Start the track partway through for scrubbing.
              const offset = t - beat.start;
              const base = this.virtualTime ?? performance.now() / 1000;
              sc.face.playTrack(beat.tts.visemeTrack as VisemeTrack, [], base - offset);
            }
          }
        } else if (beat.type === 'action' && beat.who && beat.do) {
          const sc = this.characters.get(beat.who);
          if (sc) sc.body.setGesture(beat.do as GestureName);
        }
        break;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Camera
  // -------------------------------------------------------------------------
  setPreviewShot(shot: ShotName | 'auto'): void {
    this.previewShot = shot;
    if (shot !== 'auto') {
      this.cameraRig.setShot(shot, true);
      this.callbacks.onShot?.(shot);
    }
  }

  setFreeOrbit(on: boolean): void {
    this.freeOrbit = on;
    this.controls.enabled = on;
    this.cameraRig.setFreeOrbit(on);
    if (on) {
      // Sync orbit controls to the current camera target.
      this.controls.target.copy(this.cameraRig.getTarget());
      this.controls.update();
    }
  }

  // -------------------------------------------------------------------------
  // Deterministic frame stepping (MP4 export)
  // -------------------------------------------------------------------------
  /**
   * Advance the whole stage by exactly dt seconds of *timeline* time and render
   * one frame. Never uses wall clock, so frame N is always identical.
   * Used by the render client to bake deterministic MP4s.
   */
  stepFrame(dt: number): void {
    if (!this.player) return;
    this.stepping = true;
    // The player must advance beats even though real-time playback is paused.
    const wasStepping = this.player.stepping;
    this.player.stepping = true;
    try {
      // Deterministic clock: faces sample viseme tracks against timeline time.
      this.setVirtualTime(this.player.time);

      // Advance the timeline (fires beat transitions, subtitles, etc.).
      this.player.update(dt);
      this.director.update(this.player.time);
      this.setVirtualTime(this.player.time);

      // Deterministic movement + head positions for camera + gaze.
      this.applyMovement(this.player.time);
      this.updateHeadPositions();

      // Update characters: real VRMA mocap drives expressive one-shot reactions,
      // calm standing BodyRig holds natural grounded posture when idle, and FaceRig layers lip-sync & blinks on top!
      for (const sc of this.characters.values()) {
        if (sc.mocap.isActive) sc.mocap.update(dt);
        else sc.body.update(dt);
        sc.face.setCameraPosition(this.camera.position);
        sc.face.update(dt);
      }

      // Camera.
      if (!this.freeOrbit) {
        const targets = this.buildShotTargets();
        this.cameraRig.update(dt, targets);
      } else {
        this.controls.update();
      }

      this.renderer.render(this.scene, this.camera);
    } finally {
      this.player.stepping = wasStepping;
      this.stepping = false;
    }
  }

  /** True while a deterministic stepFrame() is in progress. */
  get isStepping(): boolean {
    return this.stepping;
  }

  /**
   * Set (or clear, with null) the deterministic clock used by face rigs and
   * lip-sync. While set, all face timing follows this value instead of
   * performance.now(), so exported frames are reproducible.
   */
  setVirtualTime(t: number | null): void {
    this.virtualTime = t;
    for (const sc of this.characters.values()) {
      sc.face.setVirtualTime(t);
    }
  }

  /**
   * Temporarily resize the renderer to an exact pixel size for export.
   * Pass null to restore the container-driven size.
   */
  setRenderSize(width: number | null, height: number | null): void {
    if (width === null || height === null) {
      this.resize();
      return;
    }
    this.renderer.setPixelRatio(1);
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }

  // -------------------------------------------------------------------------
  // Render loop
  // -------------------------------------------------------------------------
  start(): void {
    if (this.running) return;
    this.running = true;
    this.clock.start();
    const loop = (): void => {
      if (this.disposed) return;
      const dt = Math.min(this.clock.getDelta(), 0.1);
      // While exporting, stepFrame() owns the simulation + rendering.
      if (!this.stepping) {
        this.update(dt);
        this.renderer.render(this.scene, this.camera);
        this.renderLiveOverlay();
      }
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  private update(dt: number): void {
    // Advance timeline.
    if (this.player && this.player.playing) {
      this.player.update(dt);
      this.director.update(this.player.time);
      this.callbacks.onTime?.(this.player.time, this.duration, true);
    }

    // Deterministic movement (also runs while paused so scrubbing works).
    if (this.player) this.applyMovement(this.player.time);

    // Update head positions for camera + gaze.
    this.updateHeadPositions();

    // Update characters: real VRMA mocap drives expressive one-shot reactions,
    // calm standing BodyRig holds natural grounded posture when idle, and FaceRig layers lip-sync & blinks on top!
    for (const sc of this.characters.values()) {
      if (sc.mocap.isActive) sc.mocap.update(dt);
      else sc.body.update(dt);
      sc.face.setCameraPosition(this.camera.position);
      sc.face.update(dt);
    }

    // Camera.
    if (!this.freeOrbit) {
      const targets = this.buildShotTargets();
      this.cameraRig.update(dt, targets);
    } else {
      this.controls.update();
    }
  }

  private updateHeadPositions(): void {
    this.headPositions.clear();
    this.headForwards.clear();
    for (const [id, sc] of this.characters) {
      const p = new THREE.Vector3();
      getHeadWorldPosition(sc.loaded, p);
      this.headPositions.set(id, p);
      const fwd = new THREE.Vector3();
      sc.loaded.getForwardDirection(fwd);
      this.headForwards.set(id, fwd);
    }
  }

  private buildShotTargets(): ShotTargets {
    // Determine the current speaker from the active beat.
    let speaker: string | null = null;
    if (this.player) {
      const beat = this.player.activeBeat();
      if (beat && (beat.type === 'line' || beat.type === 'action')) {
        speaker = beat.who ?? null;
      }
    }
    const other = this.otherCharacterId(speaker);
    return { heads: this.headPositions, forwards: this.headForwards, speaker, other };
  }

  dispose(): void {
    this.disposed = true;
    window.removeEventListener('resize', this.resize);
    for (const sc of this.characters.values()) {
      sc.face.dispose();
      sc.body.dispose();
      sc.loaded.dispose();
    }
    this.characters.clear();
    if (this.currentSet) {
      this.scene.remove(this.currentSet.group);
      this.currentSet.dispose();
    }
    this.lighting.dispose();
    this.renderer.dispose();
    if (this.renderer.domElement.parentElement === this.container) {
      this.container.removeChild(this.renderer.domElement);
    }
  }
}