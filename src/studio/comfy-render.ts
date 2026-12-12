/**
 * ComfyUI Render Client (Photorealistic & WebToon Motion-Comic modes).
 *
 * Takes the exact same Screenplay + Timeline + Kokoro Audio + SFX as the 3D VRM
 * stage, generates one high-res keyframe per dialogue/action beat via local
 * ComfyUI (Flux.1-schnell / SDXL), animates each shot with smooth Ken Burns
 * pan/zoom, composites our Kinetic TikTok Captions + Product Showcase Cards +
 * Branded CTA End Card, and pipes frames to ffmpeg-static for a finished MP4!
 */
import type { Screenplay, Timeline, TimelineBeat } from './timeline';
import type { RenderFormat, RenderResult } from './render-client';
import { drawStudioOverlay, type CaptionState, type CtaState, type MediaOverlayState, type SystemBoxState } from './overlay';

export type ComfyStyleMode =
  | 'comfy_photo'
  | 'comfy_webtoon'
  | 'comfy_talk_photo'
  | 'comfy_talk_webtoon';

export interface ComfyRenderOptions {
  mode: ComfyStyleMode;
  screenplay: Screenplay;
  timeline: Timeline;
  projectName: string;
  format: RenderFormat;
  captionsEnabled: boolean;
  audioClips: Array<{ wavPath: string; startSec: number }>;
  /** Batch/headless mode: suppress progress & preview modals and stream status via callbacks. */
  suppressModals?: boolean;
  onProgress?: (status: string, pct: number) => void;
  shouldCancel?: () => boolean;
}

const SET_DESCRIPTIONS: Record<string, string> = {
  office_day: 'bright modern tech office interior with wooden desk, glowing computer monitor, coffee mug, large window',
  elevator: 'compact brushed-steel elevator cab interior with glowing floor buttons, metal handrails, moody overhead light',
  living_room: 'cozy living room with couch, big glowing TV screen on the wall, warm lamp lighting',
  kitchen: 'modern bright home kitchen with counter, stove, warm morning light',
  sidewalk_day: 'sunny city sidewalk with storefront awnings, green trees, colorful flower beds, parked car',
  park_day: 'sunny green city park with oak trees, flower beds, wooden park bench, dappled sunlight',
  construction_site: 'outdoor urban construction site with orange traffic cones, striped barricades, yellow truck',
  coffee_shop: 'cozy modern coffee shop interior with espresso bar, warm Edison lights, wooden tables',
  street_night: 'dramatic neon-lit city street at night, glowing streetlamps, cinematic reflections',
  void: 'clean cinematic studio backdrop with dramatic rim lighting',
};

/**
 * Locked Character Bibles per VRM character id so hair style, hair color,
 * age, and exact outfit stay consistent across every ComfyUI shot!
 */
const CHARACTER_BIBLES: Record<string, string> = {
  avatar_c: '28-year-old man with short dark brown hair, neat side part, light stubble, wearing a charcoal-gray zip-up hoodie over a white crew-neck t-shirt',
  avatar_a: '26-year-old woman with shoulder-length chestnut brown bob hair and soft bangs, wearing a crisp white button-up blouse and dark navy cardigan',
  avatar_b: '25-year-old woman with long wavy auburn hair tied half-up, wearing a forest-green knit sweater and silver necklace',
  victoria: '28-year-old woman with sleek straight dark-brown shoulder-length hair, wearing a tailored cream blazer over a black mock-neck top',
  shibu: '27-year-old stylish young adult with short black layered hair, wearing a black-and-white streetwear tech jacket',
  vita: '24-year-old athletic woman with high dark ponytail, wearing a cobalt-blue zip athletic jacket',
  vivi: '25-year-old woman with short trendy pink-tinted bob hair, wearing an oversized black graphic hoodie',
  shino: '30-year-old man with neatly combed dark hair and glasses, wearing a light-blue oxford button-down shirt',
  fumiriya: '32-year-old woman with dark hair in an elegant low bun, wearing a tailored dark navy suit jacket',
  dark_shibu: '31-year-old man with sharp dark hair, wearing a long black wool overcoat over a dark turtleneck',
};

function stableCharacterSeed(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (Math.abs(h) % 900000) + 10000;
}

function describeCastMember(sp: Screenplay, castId?: string, beat?: TimelineBeat): string {
  const m = sp.cast.find((c) => c.id === castId);
  if (!m) return CHARACTER_BIBLES.avatar_c;
  const scene = sp.scenes.find((s) => s.id === beat?.sceneId) ?? sp.scenes[0];
  // Separate locked permanent identity (face, hair color/style, age, build) from scene-changeable outfit!
  const lockedIdentity = m.identity?.trim()
    || m.appearance?.trim()
    || CHARACTER_BIBLES[m.character]
    || (/^(af_|bf_)/.test(m.voice) ? CHARACTER_BIBLES.avatar_a : CHARACTER_BIBLES.avatar_c);
  // Prevent non-human animals (e.g. Midnight the Magic Panther) from morphing into anime cat-girls!
  const isAnimal = /\b(panther|wolf|dog|cat|fox|tiger|lion|bear|horse|dragon|hound|feline)\b/i.test(lockedIdentity)
    && !/\b(human|elf|drow|goblin|orc|dwarf)\b/i.test(lockedIdentity);
  const animalGuard = isAnimal ? ', four-legged quadrupedal real animal, NOT humanoid, NOT anthropomorphized' : '';
  const activeOutfit = beat?.outfit?.trim()
    || (m.id ? scene?.outfits?.[m.id]?.trim() : '')
    || m.defaultOutfit?.trim()
    || '';
  const outfitClause = activeOutfit && !/^none\b/i.test(activeOutfit) ? `, wearing ${activeOutfit}` : '';
  const costumeDesc = !activeOutfit && m.costume && m.costume !== 'none'
    ? `, wearing a realistic ${m.costume} uniform`
    : '';
  const staging = scene?.staging?.[m.id];
  const posture = staging?.posture === 'sit'
    ? ', seated casually in a black ergonomic office chair in front of a wooden desk with a glowing computer monitor'
    : '';
  return `${lockedIdentity}${animalGuard}${outfitClause}${costumeDesc}${posture}`;
}

/** Find a cast member referenced by a visualPrompt (explicit featuredWho, name mention, or speaking character fallback!). */
function detectFeaturedMember(sp: Screenplay, beat: TimelineBeat) {
  if (beat.featuredWho) {
    const explicit = sp.cast.find((c) => c.id === beat.featuredWho && !c.isNarrator);
    if (explicit) return explicit;
  }
  const vp = (beat.visualPrompt ?? '').toLowerCase();
  if (vp) {
    const byName = sp.cast.find((c) => !c.isNarrator && c.id !== 'narrator' && (
      (c.name && c.name.length >= 3 && vp.includes(c.name.toLowerCase()))
      || (c.id.length >= 3 && vp.includes(c.id.toLowerCase()))
    ));
    if (byName) return byName;
  }
  // If this is a speaking character's own dialogue beat (not narrator), always lock that speaker!
  if (beat.who && beat.who !== 'narrator') {
    const speaker = sp.cast.find((c) => c.id === beat.who && !c.isNarrator);
    if (speaker) return speaker;
  }
  return undefined;
}

function buildBeatPrompt(
  mode: ComfyStyleMode,
  sp: Screenplay,
  beat: TimelineBeat,
  inheritedEnv?: string
): string {
  const isPhoto = mode === 'comfy_photo' || mode === 'comfy_talk_photo';
  const isTalking = mode === 'comfy_talk_photo' || mode === 'comfy_talk_webtoon';
  const style = isPhoto
    ? 'photorealistic cinematic live-action film still, shot on 35mm lens, natural skin texture, crisp focus, shallow depth of field, movie lighting'
    : 'vibrant Korean WebToon manhwa comic illustration, clean sharp ink lineart, rich cel-shaded colors, expressive cinematic lighting';

  // If the beat specifies a custom visualPrompt (e.g., Book-to-Skit narrator / monster / spell / action shot),
  // lock any featured character's permanent identity + current outfit right into the prompt!
  if (beat.visualPrompt && beat.visualPrompt.trim()) {
    const featured = detectFeaturedMember(sp, beat);
    const lockPrefix = featured && (featured.identity || featured.appearance)
      ? `featuring ${featured.name} (${describeCastMember(sp, featured.id, beat)}), `
      : '';
    return `${style}, ${lockPrefix}${beat.visualPrompt.trim()}, dramatic cinematic composition, high detail, no text, no subtitles, no UI`;
  }

  const scene = sp.scenes.find((s) => s.id === beat.sceneId) ?? sp.scenes[0];
  const setDesc = beat.setting?.trim()
    || scene?.setting?.trim()
    || (inheritedEnv ? `the exact same environment: ${inheritedEnv}` : '')
    || (scene?.customSet?.name ? `${scene.customSet.name} interior` : '')
    || (SET_DESCRIPTIONS[beat.set ?? scene?.set ?? 'office_day'] ?? 'modern cinematic interior');

  const emotion = beat.emotion ?? 'neutral';
  // For Sonic audio-driven talking portraits, frame head-and-shoulders clearly facing camera!
  const shot = isTalking
    ? 'head-and-shoulders close-up portrait facing forward toward camera, face clearly visible in upper center'
    : (beat.camera === 'two_shot' || beat.camera === 'wide'
      ? 'medium two-shot framing'
      : 'medium close-up cinematic framing with generous headroom above head, full head and shoulders in frame');

  const actor = describeCastMember(sp, beat.who, beat);
  const emotionCue: Record<string, string> = {
    happy: 'smiling warmly, amused confident grin',
    angry: 'frustrated exasperated expression, furrowed brows',
    surprised: 'wide-eyed shocked disbelief expression',
    sad: 'sheepish guilty worried expression',
    relaxed: 'cool laid-back smirk, totally chill',
    neutral: 'natural conversational expression',
  };

  return `${style}, ${shot} of ${actor}, ${emotionCue[emotion] ?? emotionCue.neutral}, background setting is ${setDesc}, high detail, no text, no subtitles`;
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolvePromise, rejectPromise) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolvePromise(img);
    img.onerror = () => rejectPromise(new Error(`Failed to load generated image: ${url}`));
    img.src = url;
  });
}

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolvePromise, rejectPromise) => {
    canvas.toBlob((b) => (b ? resolvePromise(b) : rejectPromise(new Error('toBlob failed'))), 'image/png');
  });
}

export async function renderWithComfyUI(opts: ComfyRenderOptions): Promise<RenderResult | null> {
  const {
    mode, screenplay, timeline, projectName, format, captionsEnabled, audioClips,
    suppressModals = false, onProgress, shouldCancel,
  } = opts;
  if (!projectName) throw new Error('Save the project first before rendering.');

  // 1. Check ComfyUI availability & Flux Redux reference-portrait readiness.
  const stRes = await fetch('/api/comfy/status');
  const st = (await stRes.json()) as { online: boolean; url: string; checkpoints: string[]; reduxReady?: boolean };
  if (!st.online) {
    throw new Error(`ComfyUI is not running at ${st.url}. Start ComfyUI first, then click Render MP4!`);
  }
  if (!st.checkpoints.length) {
    throw new Error(`ComfyUI is online, but no checkpoints were found in models/checkpoints/ yet (download may still be finishing).`);
  }
  // Flux.1 Redux is an image-variation adapter (not a face-only ID lock) and flattens pose,
  // expression, and backgrounds on 4-step Flux-schnell. Disabled by default for expressive scenes.
  const reduxReady = false;

  // Modal UI (skipped in headless Book Drop batch mode)
  const root = document.createElement('div');
  root.className = 'modal-backdrop';
  const box = document.createElement('div');
  box.className = 'modal-box';
  const titleEl = document.createElement('h3');
  const isTalking = mode === 'comfy_talk_photo' || mode === 'comfy_talk_webtoon';
  titleEl.textContent = mode === 'comfy_talk_photo'
    ? 'ComfyUI · Talking Photorealistic (Sonic)'
    : mode === 'comfy_talk_webtoon'
      ? 'ComfyUI · Talking WebToon (Sonic)'
      : mode === 'comfy_photo'
        ? 'ComfyUI · Photorealistic Render'
        : 'ComfyUI · WebToon Render';
  const statusEl = document.createElement('div');
  statusEl.className = 'modal-status';
  statusEl.textContent = 'Preparing shots…';
  const barOuter = document.createElement('div');
  barOuter.className = 'modal-bar-outer';
  const bar = document.createElement('div');
  bar.className = 'modal-bar';
  barOuter.appendChild(bar);
  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'modal-cancel';
  cancelBtn.textContent = 'Cancel';
  let cancelled = false;
  const isCancelled = () => cancelled || Boolean(shouldCancel?.());
  const report = (msg: string, pct: number) => {
    statusEl.textContent = msg;
    bar.style.width = `${pct}%`;
    onProgress?.(msg, pct);
  };
  cancelBtn.addEventListener('click', () => {
    cancelled = true;
    cancelBtn.disabled = true;
    cancelBtn.textContent = 'Cancelling…';
    void fetch('/api/comfy/interrupt', { method: 'POST' }).catch(() => undefined);
  });
  box.append(titleEl, statusEl, barOuter, cancelBtn);
  root.appendChild(box);
  if (!suppressModals) document.body.appendChild(root);

  let jobId: string | null = null;
  try {
    // 2. PASS 1: Generate ALL Flux keyframes first (keeps Flux hot in VRAM — zero model swapping!).
    const lineBeats = timeline.beats.filter((b) => b.type === 'line');
    const genW = format.height > format.width ? 576 : 960;
    const genH = format.height > format.width ? 1024 : 544;
    const beatImages = new Map<number, HTMLImageElement>();
    const beatImageUrls = new Map<number, string>();
    const beatSeeds = new Map<number, number>();
    const beatTalkClips = new Map<number, { frames: HTMLImageElement[]; fps: number }>();
    let firstImage: HTMLImageElement | null = null;

    let lastVisualEnv = '';
    let lastSceneId: string | undefined = undefined;

    // 1b. Reference Portrait Locking (Flux.1 Redux): load or auto-generate 1 canonical portrait per character!
    const refUrlByChar = new Map<string, string>();
    const seriesSlugForRefs = screenplay.seriesSlug || projectName;
    if (reduxReady) {
      // Load any existing saved Reference Portraits from the Series Cast Bible
      try {
        const bRes = await fetch(`/api/series/${encodeURIComponent(seriesSlugForRefs)}`);
        if (bRes.ok) {
          const bible = (await bRes.json()) as { cast?: Array<{ id: string; refImageUrl?: string }> };
          for (const c of bible.cast ?? []) {
            if (c.refImageUrl) refUrlByChar.set(c.id.toLowerCase(), c.refImageUrl);
          }
        }
      } catch {
        // ok if no bible yet
      }
      for (const c of screenplay.cast) {
        if (c.refImageUrl) refUrlByChar.set(c.id.toLowerCase(), c.refImageUrl);
      }

      // Auto-generate missing Reference Portraits for non-narrator cast appearing in this episode
      const neededChars = new Set<string>();
      for (const b of lineBeats) {
        const tm = b.visualPrompt ? detectFeaturedMember(screenplay, b) : screenplay.cast.find((c) => c.id === b.who);
        if (tm && !tm.isNarrator && tm.id !== 'narrator') neededChars.add(tm.id);
      }

      const isPhoto = mode === 'comfy_photo' || mode === 'comfy_talk_photo';
      const refStyle = isPhoto
        ? 'photorealistic close-up character portrait, 35mm lens, crisp focus, warm soft lighting, softly blurred cinematic background'
        : 'vibrant Korean WebToon manhwa character portrait, clean sharp ink lineart, rich cel-shaded colors, softly blurred warm painted background';

      let refIdx = 0;
      const missingIds = [...neededChars].filter((cid) => !refUrlByChar.has(cid.toLowerCase()));
      for (const cid of missingIds) {
        if (isCancelled()) return null;
        const member = screenplay.cast.find((c) => c.id === cid);
        if (!member) continue;
        refIdx++;
        report(`Locking Reference Portrait ${refIdx} / ${missingIds.length}: ${member.name}…`, Math.round((refIdx / Math.max(1, missingIds.length)) * 8));
        const charDesc = describeCastMember(screenplay, member.id);
        const refPrompt = `${refStyle}, clear front-facing head-and-shoulders portrait of ${charDesc}, full head visible with headroom, neutral confident expression, high detail, no text`;
        const refSeed = typeof member.seed === 'number'
          ? member.seed
          : stableCharacterSeed(`${seriesSlugForRefs}:${member.id}`);
        const rfRes = await fetch('/api/comfy/frame', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt: refPrompt, width: 768, height: 768, seed: refSeed }),
        });
        const rfData = (await rfRes.json()) as { imageUrl?: string };
        if (rfRes.ok && rfData.imageUrl) {
          // Persist permanently to series/<slug>/refs/<charId>.png for all future chapters!
          try {
            const saveRef = await fetch(`/api/series/${encodeURIComponent(seriesSlugForRefs)}/ref/${encodeURIComponent(member.id)}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ imageUrl: rfData.imageUrl }),
            });
            const savedData = (await saveRef.json()) as { refImageUrl?: string };
            refUrlByChar.set(member.id.toLowerCase(), savedData.refImageUrl ?? rfData.imageUrl);
          } catch {
            refUrlByChar.set(member.id.toLowerCase(), rfData.imageUrl);
          }
        }
      }
    }

    for (let i = 0; i < lineBeats.length; i++) {
      if (isCancelled()) return null;
      const b = lineBeats[i];
      if (b.sceneId !== lastSceneId) {
        lastSceneId = b.sceneId;
        // Keep lastVisualEnv across scene transition only if the new scene hasn't established one yet
      }
      if (b.visualPrompt && b.visualPrompt.trim()) {
        lastVisualEnv = b.visualPrompt.trim().slice(0, 220);
      }
      report(
        `Pass 1/${isTalking ? 2 : 1} — Generating AI shot ${i + 1} / ${lineBeats.length} via Flux${reduxReady ? ' + Redux' : ''}…`,
        8 + Math.round((i / Math.max(1, lineBeats.length)) * (isTalking ? 20 : 37))
      );

      const prompt = buildBeatPrompt(mode, screenplay, b, lastVisualEnv);
      // Lock the seed to the character's permanent Series Bible seed (even across chapters & featured action shots!)
      const targetMember = b.visualPrompt
        ? detectFeaturedMember(screenplay, b)
        : screenplay.cast.find((c) => c.id === b.who);
      const seriesKey = screenplay.seriesSlug || projectName;
      const actorSeed = typeof targetMember?.seed === 'number'
        ? targetMember.seed
        : stableCharacterSeed(
            b.visualPrompt && !targetMember
              ? `${projectName}:scene:${b.index}`
              : `${seriesKey}:${targetMember?.id ?? b.who ?? 'scene'}`
          );
      const refImageUrl = targetMember ? refUrlByChar.get(targetMember.id.toLowerCase()) : undefined;
      beatSeeds.set(b.index, actorSeed);
      const fRes = await fetch('/api/comfy/frame', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt,
          width: genW,
          height: genH,
          seed: actorSeed,
          ...(refImageUrl ? { refImageUrl, refStrength: 0.22 } : {}),
        }),
      });
      const fData = (await fRes.json()) as { imageUrl?: string; error?: string };
      if (!fRes.ok || !fData.imageUrl) {
        throw new Error(fData.error ?? `ComfyUI frame ${i + 1} failed`);
      }
      const img = await loadImage(fData.imageUrl);
      beatImages.set(b.index, img);
      beatImageUrls.set(b.index, fData.imageUrl);
      if (!firstImage) firstImage = img;
    }

    // 2b. PASS 2: Animate ALL talking clips in one batch (keeps Sonic/SVD hot in VRAM — ~3x faster!).
    if (isTalking) {
      for (let i = 0; i < lineBeats.length; i++) {
        if (isCancelled()) return null;
        const b = lineBeats[i];
        const imgUrl = beatImageUrls.get(b.index);
        if (!imgUrl || !b.tts?.wavUrl) continue;
        // Skip Sonic lip-sync on off-screen narrator / custom action scene illustrations
        const speakerMember = screenplay.cast.find((c) => c.id === b.who);
        if (b.visualPrompt || speakerMember?.isNarrator || b.who === 'narrator') continue;
        report(
          `Pass 2/2 — Animating talking face ${i + 1} / ${lineBeats.length} via Sonic…`,
          25 + Math.round((i / Math.max(1, lineBeats.length)) * 35)
        );
        try {
          const tRes = await fetch('/api/comfy/talk', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              imageUrl: imgUrl,
              wavUrl: b.tts.wavUrl,
              durationSec: b.tts.durationSec ?? Math.max(1, b.end - b.start),
              seed: beatSeeds.get(b.index) ?? 42,
              steps: 10,
              minResolution: 384,
            }),
          });
          const tData = (await tRes.json()) as { frameUrls?: string[]; fps?: number; fallback?: boolean; error?: string };
          if (tRes.ok && Array.isArray(tData.frameUrls) && tData.frameUrls.length > 0) {
            const loadedFrames = await Promise.all(tData.frameUrls.map((u) => loadImage(u)));
            beatTalkClips.set(b.index, { frames: loadedFrames, fps: tData.fps ?? 25 });
          } else {
            console.warn(`[comfy-talk] shot ${i + 1} fell back to still:`, tData.error);
          }
        } catch (err) {
          console.warn(`[comfy-talk] shot ${i + 1} failed, falling back to still:`, err);
        }
      }
    }

    if (!firstImage) throw new Error('No dialogue shots found to render.');

    // 3. Start ffmpeg job and composite 30fps Ken Burns + Captions + Showcase + CTA!
    const fps = format.fps;
    const totalFrames = Math.max(1, Math.ceil(timeline.duration * fps));
    const startRes = await fetch('/api/render/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectName,
        title: `${screenplay.title}-${mode === 'comfy_photo' ? 'photo' : 'webtoon'}`,
        width: format.width,
        height: format.height,
        fps,
        totalFrames,
        audioClips,
      }),
    });
    if (!startRes.ok) throw new Error(`Render start failed: HTTP ${startRes.status}`);
    jobId = ((await startRes.json()) as { jobId: string }).jobId;

    const comp = document.createElement('canvas');
    comp.width = format.width;
    comp.height = format.height;
    const ctx = comp.getContext('2d');
    if (!ctx) throw new Error('2D canvas unavailable');

    let currentImg = firstImage;
    let currentBeatStart = 0;
    let currentBeatDur = 2;

    for (let frame = 0; frame < totalFrames; frame++) {
      if (isCancelled()) {
        void fetch(`/api/render/cancel/${jobId}`, { method: 'POST' }).catch(() => undefined);
        return null;
      }

      const t = frame / fps;
      const beat = timeline.beats.find((b) => t >= b.start && t < b.end) ?? null;
      if (beat && beatImages.has(beat.index)) {
        currentImg = beatImages.get(beat.index)!;
        currentBeatStart = beat.start;
        currentBeatDur = Math.max(0.5, beat.end - beat.start);
      }

      // If Sonic generated talking frames for this beat, sample the exact lip-synced frame!
      let drawImg = currentImg;
      let zoom = 1.0 + Math.max(0, Math.min(1, (t - currentBeatStart) / currentBeatDur)) * 0.06;
      if (beat && beatTalkClips.has(beat.index)) {
        const clip = beatTalkClips.get(beat.index)!;
        const idx = Math.min(clip.frames.length - 1, Math.max(0, Math.floor((t - beat.start) * clip.fps)));
        drawImg = clip.frames[idx];
        zoom = 1.02; // gentle steady framing when Sonic is animating the face
      }

      ctx.fillStyle = '#090d16';
      ctx.fillRect(0, 0, format.width, format.height);

      // Cover-fit image with top-safe anchor (0.15) so Ken Burns zoom never clips the top of heads
      const scale = Math.max(format.width / drawImg.naturalWidth, format.height / drawImg.naturalHeight) * zoom;
      const dw = drawImg.naturalWidth * scale;
      const dh = drawImg.naturalHeight * scale;
      ctx.drawImage(drawImg, (format.width - dw) / 2, (format.height - dh) * 0.15, dw, dh);

      // Build overlay states (captions, product showcase card, LitRPG system box, CTA end card)
      let caption: CaptionState | null = null;
      let cta: CtaState | null = null;
      let media: MediaOverlayState | null = null;
      let systemBox: SystemBoxState | null = null;
      if (beat) {
        const dur = Math.max(0.05, beat.end - beat.start);
        const progress = Math.max(0, Math.min(1, (t - beat.start) / dur));
        if (beat.media) media = { imageUrl: beat.media, label: beat.mediaLabel, progress };
        if (beat.systemBox?.body) systemBox = { title: beat.systemBox.title, body: beat.systemBox.body, progress };
        if (beat.type === 'cta' && beat.title) {
          cta = { title: beat.title, subtitle: beat.subtitle, url: beat.url, badge: beat.badge, progress };
          media = null;
          systemBox = null;
        } else if (beat.type === 'line' && beat.text) {
          const member = screenplay.cast.find((c) => c.id === beat.who);
          caption = { text: beat.text, speaker: member?.name ?? beat.who, progress };
        }
      }
      drawStudioOverlay(ctx, format.width, format.height, caption, cta, captionsEnabled, media, systemBox);

      const blob = await canvasToPngBlob(comp);
      const fr = await fetch(`/api/render/frame/${jobId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: blob,
      });
      if (!fr.ok) throw new Error(`Frame ${frame} rejected`);

      if (frame % 10 === 0 || frame === totalFrames - 1) {
        report(
          `Encoding MP4 frame ${frame + 1} / ${totalFrames}…`,
          45 + Math.round(((frame + 1) / totalFrames) * 50)
        );
        // Yield via MessageChannel instead of setTimeout(0) so Chrome doesn't throttle backgrounded/minimized tabs to 1Hz!
        await new Promise<void>((r) => {
          const ch = new MessageChannel();
          ch.port1.onmessage = () => r();
          ch.port2.postMessage(null);
        });
      }
    }

    report('Muxing voices + SFX…', 98);
    const finRes = await fetch(`/api/render/finish/${jobId}`, { method: 'POST' });
    const fin = (await finRes.json()) as Partial<RenderResult> & { error?: string };
    if (!finRes.ok || !fin.mp4Url) throw new Error(fin.error ?? 'Render finish failed');

    report('Done!', 100);
    if (root.isConnected) root.remove();

    if (suppressModals) {
      return { mp4Url: fin.mp4Url, filePath: fin.filePath ?? '', sizeBytes: fin.sizeBytes ?? 0 };
    }

    // Show finished MP4 preview modal
    const resModal = document.createElement('div');
    resModal.className = 'modal-backdrop';
    const rBox = document.createElement('div');
    rBox.className = 'modal-box modal-result';
    rBox.innerHTML = `<h3>ComfyUI Render Complete</h3>`;
    const vid = document.createElement('video');
    vid.controls = true;
    vid.src = fin.mp4Url;
    vid.className = 'modal-video';
    const meta = document.createElement('div');
    meta.className = 'modal-status';
    meta.textContent = `${((fin.sizeBytes ?? 0) / 1024 / 1024).toFixed(2)} MB - ${fin.filePath ?? ''}`;
    const row = document.createElement('div');
    row.className = 'modal-row';
    const dl = document.createElement('a');
    dl.className = 'modal-download';
    dl.href = fin.mp4Url;
    dl.download = '';
    dl.textContent = 'Download MP4';
    const closeBtn = document.createElement('button');
    closeBtn.textContent = 'Close';
    closeBtn.addEventListener('click', () => resModal.remove());
    row.append(dl, closeBtn);
    rBox.append(vid, meta, row);
    resModal.appendChild(rBox);
    document.body.appendChild(resModal);

    return { mp4Url: fin.mp4Url, filePath: fin.filePath ?? '', sizeBytes: fin.sizeBytes ?? 0 };
  } finally {
    if (root.isConnected) root.remove();
  }
}
