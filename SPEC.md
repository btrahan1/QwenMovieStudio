# QwenMovieStudio - Technical Spec

A local, offline movie studio for skits, ads and short clips (movies eventually).
Life-like VRM characters, speech-matched lip sync, facial expressions, close-ups,
real camera work, and one-click MP4 export. Everything runs on this PC.

## Stack (do not deviate)
- Node.js + TypeScript, ESM (`"type": "module"`), run server with `tsx`.
- Vite + Three.js (`three` ^0.170) for the studio UI and stage.
- `@pixiv/three-vrm` (^3.x) - loads VRM 0.x AND 1.0, expressions, lookAt, spring bones.
- Express + `ws` for the local server (port 4000, configurable).
- `kokoro-js` (^1.2.1) for offline TTS. **Use `dtype: 'fp32'`** (4x faster than q8 on this CPU).
- `ffmpeg-static` npm package for video encoding (no system ffmpeg is installed).
- No React/Vue. Plain TypeScript + HTML/CSS. No external CDNs - everything works offline.
- Optional LLM screenwriter: OpenAI-compatible endpoint at `http://localhost:8081/v1`
  (llama-server, model `qwen4-35b-a3b`).

IMPORTANT file-writing rule: write all JSON/text files as UTF-8 **without BOM**.

## Assets (already downloaded)
- `assets/characters/fem_vroid.vrm`, `masc_vroid.vrm` (VRM 0.x, VRoid Studio 1.13 samples)
- `assets/characters/VRM1_Constraint_Twist_Sample.vrm` (VRM 1.0)
- See `ASSETS.md`. Characters are referenced by id in `characters.json`; adding a new
  `.vrm` + one JSON entry must be all it takes to add a cast member.
- Body animation v1 is PROCEDURAL (no Mixamo files): idle breathing, weight shift,
  head/neck follow, arm gestures (beat, point, shrug, hands-on-hips, wave), sit pose,
  simple walk cycle. Implement as bone-rotation layers on the VRM humanoid so the same
  code works for every character. Leave a clean hook to load `.vrma` animation clips
  later (`@pixiv/three-vrm-animation`).

## Face & speech (the heart of the product)
Every character needs ALL of these working at once, layered:
1. **Visemes** - VRM expressions `aa ih ou ee oh` driven from a per-line viseme track.
2. **Emotion layer** - `neutral happy angry sad surprised relaxed` (plus custom
   expressions if the model has them). Smoothly blend (ease in/out ~150-300ms), allow
   intensity 0..1, and let emotion modulate the mouth (smile widens, anger tightens).
3. **Blinks** - random 2-6s interval, 120ms, occasionally double-blink; suppress on
   surprise.
4. **Eyes** - VRM lookAt: saccades (small random darts), look at the other speaker,
   glance away when thinking; look at camera on request.
5. **Head & brows** - subtle idle sway, nods on emphasized words, tilt on questions,
   brow raise on stress via expression mix.
6. **Mouth closures** - bilabial sounds (m, b, p) briefly close the mouth if phoneme
   timing is available; otherwise skip.

### Lip-sync pipeline (deterministic, cached)
For each dialogue line the server:
1. Generates speech with Kokoro (per-character `voice`, optional `speed`) -> mono WAV
   (24 kHz). Also capture the `phonemes` string Kokoro returns.
2. Analyses the PCM offline: 60 fps frames, RMS envelope + FFT formant estimate (F1/F2)
   classified into aa/ih/ou/ee/oh with smoothing and attack/release. Output a
   `visemeTrack`: `[{t, aa, ih, ou, ee, oh}]` plus `durationSec`.
3. Caches `wav` + `visemeTrack` on disk under `cache/tts/<hash>.*` (hash = voice+speed+text).
Playback and rendering both read the same track, so preview == final render.

## Screenplay JSON (single source of truth)
`projects/<name>/screenplay.json`:
```json
{
  "title": "The Last Donut",
  "format": { "aspect": "16:9", "width": 1920, "height": 1080, "fps": 30 },
  "cast": [
    { "id": "alex", "character": "masc_vroid", "voice": "am_michael", "name": "Alex" },
    { "id": "sam",  "character": "fem_vroid",  "voice": "af_heart",  "name": "Sam" }
  ],
  "scenes": [
    {
      "id": "s1", "set": "office_day", "lighting": "sitcom",
      "music": null,
      "staging": { "alex": { "pos": [-0.9, 0, 0], "face": "sam" },
                   "sam":  { "pos": [ 0.9, 0, 0], "face": "alex" } },
      "beats": [
        { "type": "shot", "camera": "two_shot" },
        { "type": "action", "who": "sam", "do": "hands_on_hips" },
        { "type": "line", "who": "alex", "emotion": "happy",
          "text": "Sam. Please tell me you did not eat the last donut.", "camera": "auto" },
        { "type": "line", "who": "sam", "emotion": "surprised", "gesture": "shrug",
          "text": "Define 'eat'.", "camera": "close_up" },
        { "type": "pause", "seconds": 0.6 }
      ]
    }
  ]
}
```
Beat types: `shot`, `line`, `action`, `pause`, `emotion` (change mid-scene), `sfx`, `title`.
`camera: "auto"` = the auto-director picks shots (see Camera). Validate the JSON on load
and show readable errors in the UI.

## Camera & look
- Shot presets: `wide`, `two_shot`, `medium`, `close_up` (face fills ~60% of frame,
  slight depth of field), `extreme_close_up` (eyes+mouth), `over_shoulder`, `dolly_in`,
  `dolly_out`, `handheld` (low-amplitude noise), `orbit`. Each is a function of the
  characters' current head positions so it works with any staging.
- **Auto-director:** speaker gets close-up / medium; reaction shots cut to the listener
  for emotional lines; return to two_shot every few lines; never cut faster than 1.2s.
  Cuts are hard cuts by default, with optional 6-frame crossfade/dip-to-black between scenes.
- Lighting presets: `sitcom` (bright, even), `moody` (low-key, rim light), `sunny`,
  `night`, `neon`. Soft shadows. Subtle bloom/vignette optional (keep render deterministic).
- Built-in procedural sets (no external models needed): `office_day`, `living_room`,
  `street_night`, `kitchen`, `void` (gradient studio). Simple furniture from boxes/cylinders
  with decent materials. Sets are data (`sets/*.json`) so more can be added.

## Rendering to MP4 (deterministic, frame-stepped)
1. UI "Render" button builds the full timeline from the screenplay (line durations come
   from the cached WAVs).
2. Page steps the timeline frame by frame (`t = frame / fps`, fixed dt - never wall clock),
   renders, reads `canvas.toBlob('image/png')` (renderer with `preserveDrawingBuffer`)
   and `POST /api/render/frame` (raw body). Server pipes frames to
   `ffmpeg-static` via `-f image2pipe`.
3. Server builds the audio track: each line's WAV placed at its timeline offset
   (`adelay`), optional music bed with ducking under dialogue, mixed with `amix`.
4. Output `projects/<name>/out/<title>.mp4` (H.264 yuv420p + AAC, `-movflags +faststart`).
5. Progress bar with frames/sec + ETA over WebSocket. Render at selectable resolution/aspect:
   16:9 1920x1080, 9:16 1080x1920, 1:1 1080x1080.

## Studio UI (`src/studio/`)
Dark theme, one window in the browser at `http://localhost:4000`.
- **Left:** Cast & Scene panel (characters, voices, set, lighting).
- **Center:** live 3D viewport with shot overlay; transport controls (play/pause/scrub);
  "preview camera" dropdown plus free-orbit toggle.
- **Right:** Script editor - a friendly beat list (add/edit/reorder lines, emotion dropdown,
  gesture dropdown, camera dropdown) AND a raw JSON tab. Edits apply live.
- **Bottom:** Timeline strip showing beats, shots and a waveform per speaker.
- **Top bar:** Project open/save/new, "Write with AI" (LLM screenwriter: user types an
  idea, LLM returns screenplay JSON, validated, loaded into the editor), Render MP4.
- Face test page `/face-test.html`: one character, close-up camera, buttons for each
  viseme and emotion, a text box that speaks with Kokoro and lip-syncs live. This page is
  the FIRST thing to get working and is the acceptance test for the face system.

## Project layout
```
QwenMovieStudio/
  SPEC.md  ASSETS.md  README.md  package.json  tsconfig.json  vite.config.ts
  characters.json            # id -> vrm path, default voice, display name
  assets/characters/*.vrm
  sets/*.json
  projects/the-last-donut/screenplay.json   # included sample
  server/    index.ts  tts.ts  lipsync.ts  render.ts  llm.ts  projects.ts
  src/studio/   main.ts  stage.ts  character.ts  face.ts  body.ts  camera.ts
                director.ts  timeline.ts  sets.ts  ui.ts  render-client.ts
  Start-Studio.ps1
```

## Milestones (build in this order, verify each with `npm run build` and a real run)
1. **Face test:** load a VRM, close-up camera, visemes/emotions/blinks/eyes, Kokoro speech
   with lip sync. Must look alive.
2. **Stage + body:** sets, lighting, two characters facing each other, procedural idle
   and gestures.
3. **Screenplay player:** play `the-last-donut` with auto-director and subtitles toggle.
4. **MP4 render** with audio.
5. **Studio UI polish**, project save/load, "Write with AI".

## Quality bar
- Mouth must visibly match speech; no robotic jaw flapping. Smooth, with natural attack/release.
- Characters never freeze: always some micro-motion (breathing, sway, eyes).
- `npm run build` must finish with 0 errors. Do not leave debug stubs.
