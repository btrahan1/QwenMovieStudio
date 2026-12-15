/**
 * Local Zero-Dependency Stereo Soundtrack & Broadcast Intro Generator.
 *
 * Generates warm, musical, genre-matched stereo WAV background beds (44.1 kHz)
 * with smooth fades, cached in cache/music/. Also checks assets/music/<mood>.(mp3|wav)
 * first so you can drop any custom royalty-free track in at any time!
 */
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export type MusicMood =
  | 'bnn_news'
  | 'noir_jazz'
  | 'scifi_tension'
  | 'adventure_fantasy'
  | 'upbeat_comedy';

const SAMPLE_RATE = 44100;

function midiToHz(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/** Encode stereo Float32Array pair (L, R in [-1, 1]) into a 16-bit PCM WAV Buffer. */
function encodeStereoWav(left: Float32Array, right: Float32Array, sampleRate = SAMPLE_RATE): Buffer {
  const n = Math.min(left.length, right.length);
  const dataBytes = n * 4; // 2 channels * 2 bytes
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(2, 22); // Stereo
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);

  let off = 44;
  for (let i = 0; i < n; i++) {
    const l = Math.max(-1, Math.min(1, left[i]));
    const r = Math.max(-1, Math.min(1, right[i]));
    buf.writeInt16LE(Math.round(l * 32767), off);
    buf.writeInt16LE(Math.round(r * 32767), off + 2);
    off += 4;
  }
  return buf;
}

/** Auto-detect the best soundtrack mood from series slug, title, and scene settings. */
export function pickMusicMood(opts: {
  projectName: string;
  seriesSlug?: string;
  title?: string;
  settingText?: string;
}): MusicMood {
  const hay = `${opts.projectName} ${opts.seriesSlug ?? ''} ${opts.title ?? ''} ${opts.settingText ?? ''}`.toLowerCase();
  if (opts.seriesSlug === 'bart-news-network' || opts.projectName.toLowerCase().startsWith('bnn-') || /\b(news|anchor|broadcast|channel 8|teleprompter|bnn)\b/.test(hay)) {
    return 'bnn_news';
  }
  if (/\b(space|orbit|starfighter|dreadnought|galaxy|alien|cockpit|laser|mech|cyber|robot|scifi|sci-fi|drone)\b/.test(hay)) {
    return 'scifi_tension';
  }
  if (/\b(mafia|don|ledger|mob|noir|detective|heist|train|midnight|steakhouse|harbor|crime|gangster|poker|jazz|mystery)\b/.test(hay)) {
    return 'noir_jazz';
  }
  if (/\b(comedy|funny|pizza|donut|kennel|sitcom|prank|slim tim|office|laugh|joke)\b/.test(hay)) {
    return 'upbeat_comedy';
  }
  return 'adventure_fantasy';
}

/** Soft warm Rhodes / pad voice (fundamental + gentle 2nd/3rd harmonics). */
function warmTone(phase: number): number {
  return Math.sin(phase) * 0.72 + Math.sin(phase * 2) * 0.2 + Math.sin(phase * 3) * 0.08;
}

/** Soft brassy synth wave for news fanfare / sci-fi swells. */
function softBrass(phase: number): number {
  return Math.sin(phase) * 0.55 + Math.sin(phase * 2) * 0.25 + Math.sin(phase * 3) * 0.13 + Math.sin(phase * 4) * 0.07;
}

/** Render a warm, musical stereo bed of `durationSec` seconds for the given mood. */
function synthesizeBed(mood: MusicMood, durationSec: number): Buffer {
  const totalSec = Math.max(4, Math.ceil(durationSec + 1));
  const n = totalSec * SAMPLE_RATE;
  const left = new Float32Array(n);
  const right = new Float32Array(n);

  // Chord progressions in MIDI notes (4-bar loops)
  const chordsByMood: Record<MusicMood, number[][]> = {
    bnn_news: [
      [50, 57, 62, 65], // Dm
      [48, 55, 60, 64], // C
      [46, 53, 58, 62], // Bb
      [45, 52, 57, 61], // A
    ],
    noir_jazz: [
      [50, 57, 60, 64, 67], // Dm9
      [43, 53, 59, 62, 66], // G13
      [48, 55, 59, 62, 67], // Cmaj9
      [45, 55, 60, 64, 67], // Am7
    ],
    scifi_tension: [
      [38, 45, 50, 57], // D5 dark power drone
      [34, 41, 46, 53], // Bb5
      [36, 43, 48, 55], // C5
      [33, 40, 45, 52], // A5
    ],
    adventure_fantasy: [
      [48, 55, 60, 64, 67], // C
      [43, 50, 55, 59, 62], // G
      [45, 52, 57, 60, 64], // Am
      [41, 48, 53, 57, 60], // F
    ],
    upbeat_comedy: [
      [48, 55, 60, 64], // C
      [45, 52, 57, 60], // Am
      [41, 48, 53, 57], // F
      [43, 50, 55, 59], // G
    ],
  };

  const chords = chordsByMood[mood];
  const bpm = mood === 'bnn_news' ? 116 : mood === 'upbeat_comedy' ? 112 : mood === 'noir_jazz' ? 84 : mood === 'scifi_tension' ? 92 : 96;
  const beatSec = 60 / bpm;
  const barSec = beatSec * 4;

  // Deterministic gentle noise PRNG for soft brushed percussion / air
  let rng = 1234567;
  const nextNoise = () => {
    rng = (rng * 16807) % 2147483647;
    return (rng / 1073741823.5) - 1.0;
  };

  for (let i = 0; i < n; i++) {
    const t = i / SAMPLE_RATE;
    const barIdx = Math.floor(t / barSec) % chords.length;
    const barLocal = (t % barSec) / barSec; // 0..1 within bar
    const beatLocal = (t % beatSec) / beatSec; // 0..1 within beat
    const chord = chords[barIdx];

    // Smooth crossfade envelope at bar boundaries so chords never click
    const barEnv = Math.min(1, barLocal * 10) * Math.min(1, (1 - barLocal) * 10);

    let l = 0;
    let r = 0;

    if (mood === 'bnn_news') {
      // 0.0s - 2.2s: Classic TV Broadcast News Intro Fanfare Sting!
      if (t < 2.2) {
        const hitEnv = Math.exp(-t * 1.45) * Math.min(1, t * 40);
        const notes = t < 0.45 ? [50, 57, 62] : t < 0.9 ? [53, 60, 65] : [57, 62, 69, 74];
        for (const m of notes) {
          const w = softBrass(2 * Math.PI * midiToHz(m) * t);
          l += w * 0.14 * hitEnv;
          r += w * 0.14 * hitEnv;
        }
        // Broadcast timpani thump on beat 0 and 0.9s
        const timpT = t < 0.9 ? t : t - 0.9;
        if (timpT < 0.4) {
          const timp = Math.sin(2 * Math.PI * (78 - timpT * 30) * timpT) * Math.exp(-timpT * 11);
          l += timp * 0.25;
          r += timp * 0.25;
        }
      }
      // Steady subtle newsroom telemetry pulse bed underneath
      const pulse = Math.exp(-beatLocal * 8.5);
      const bassHz = midiToHz(chord[0] - 12);
      const bass = Math.sin(2 * Math.PI * bassHz * t) * (0.14 + 0.12 * pulse);
      l += bass;
      r += bass;
      // Crisp 8th-note ticker arpeggio (very gentle!)
      const eighthIdx = Math.floor((t / (beatSec * 0.5)) % chord.length);
      const eighthLocal = (t % (beatSec * 0.5)) / (beatSec * 0.5);
      const tickEnv = Math.exp(-eighthLocal * 12) * 0.055;
      const tickHz = midiToHz(chord[eighthIdx] + 12);
      const tick = Math.sin(2 * Math.PI * tickHz * t) * tickEnv;
      l += tick * (eighthIdx % 2 === 0 ? 1.1 : 0.7);
      r += tick * (eighthIdx % 2 === 0 ? 0.7 : 1.1);
    } else if (mood === 'noir_jazz') {
      // Warm upright walking bass (root -> 3rd -> 5th -> 6th)
      const beatNum = Math.floor((t % barSec) / beatSec);
      const walkOffsets = [0, 3, 7, 5];
      const bassHz = midiToHz(chord[0] - 12 + walkOffsets[beatNum % 4]);
      const bassEnv = Math.exp(-beatLocal * 4.2) * Math.min(1, beatLocal * 60);
      const bass = Math.sin(2 * Math.PI * bassHz * t) * 0.26 * bassEnv;
      l += bass;
      r += bass;

      // Mellow Rhodes electric piano chords with gentle stereo tremolo
      const tremL = 0.85 + 0.15 * Math.sin(2 * Math.PI * 2.2 * t);
      const tremR = 0.85 + 0.15 * Math.cos(2 * Math.PI * 2.2 * t);
      const chordEnv = Math.exp(-barLocal * 1.4) * barEnv;
      for (let c = 1; c < chord.length; c++) {
        const w = warmTone(2 * Math.PI * midiToHz(chord[c]) * t) * 0.085 * chordEnv;
        l += w * tremL;
        r += w * tremR;
      }

      // Soft brushed snare whisper on beats 2 and 4
      if ((beatNum === 1 || beatNum === 3) && beatLocal < 0.18) {
        const brush = nextNoise() * Math.exp(-beatLocal * 22) * 0.032;
        l += brush;
        r += brush * 0.9;
      }
    } else if (mood === 'scifi_tension') {
      // Deep analog sub-bass drone + shimmering stereo fifths pad + soft 16th pulse
      const subHz = midiToHz(chord[0]);
      const sub = (Math.sin(2 * Math.PI * subHz * t) * 0.22 + Math.sin(2 * Math.PI * subHz * 0.5 * t) * 0.14) * barEnv;
      l += sub;
      r += sub;
      for (let c = 1; c < chord.length; c++) {
        const hz = midiToHz(chord[c] + 12);
        const swell = 0.75 + 0.25 * Math.sin(2 * Math.PI * 0.22 * t + c);
        l += warmTone(2 * Math.PI * (hz * 0.998) * t) * 0.075 * swell * barEnv;
        r += warmTone(2 * Math.PI * (hz * 1.002) * t) * 0.075 * swell * barEnv;
      }
      const arpIdx = Math.floor((t / (beatSec * 0.5)) % chord.length);
      const arpLocal = (t % (beatSec * 0.5)) / (beatSec * 0.5);
      const arp = Math.sin(2 * Math.PI * midiToHz(chord[arpIdx] + 24) * t) * Math.exp(-arpLocal * 9) * 0.05;
      l += arp * 0.85;
      r += arp * 1.15;
    } else if (mood === 'upbeat_comedy') {
      // Bouncy marimba pluck + cheerful walking bass
      const beatNum = Math.floor((t % barSec) / beatSec);
      const bassHz = midiToHz(chord[0] - 12 + (beatNum % 2 === 0 ? 0 : 7));
      const bass = Math.sin(2 * Math.PI * bassHz * t) * Math.exp(-beatLocal * 6) * 0.22;
      l += bass;
      r += bass;
      const noteIdx = Math.floor((t / (beatSec * 0.5)) % chord.length);
      const noteLocal = (t % (beatSec * 0.5)) / (beatSec * 0.5);
      const pluck = warmTone(2 * Math.PI * midiToHz(chord[noteIdx] + 12) * t) * Math.exp(-noteLocal * 10) * 0.12;
      l += pluck * (noteIdx % 2 === 0 ? 1.1 : 0.75);
      r += pluck * (noteIdx % 2 === 0 ? 0.75 : 1.1);
    } else {
      // adventure_fantasy: warm strings pad + gentle harp arpeggio
      const bassHz = midiToHz(chord[0] - 12);
      const bass = Math.sin(2 * Math.PI * bassHz * t) * 0.18 * barEnv;
      l += bass;
      r += bass;
      for (let c = 1; c < chord.length; c++) {
        const hz = midiToHz(chord[c]);
        l += warmTone(2 * Math.PI * (hz * 0.999) * t) * 0.075 * barEnv;
        r += warmTone(2 * Math.PI * (hz * 1.001) * t) * 0.075 * barEnv;
      }
      const harpIdx = Math.floor((t / (beatSec * 0.5)) % chord.length);
      const harpLocal = (t % (beatSec * 0.5)) / (beatSec * 0.5);
      const harp = Math.sin(2 * Math.PI * midiToHz(chord[harpIdx] + 12) * t) * Math.exp(-harpLocal * 7) * 0.085;
      l += harp * 1.1;
      r += harp * 0.8;
    }

    // Smooth 1.0s fade-in (instant on bnn_news sting!) and 2.2s fade-out at end of episode
    const fadeIn = mood === 'bnn_news' ? Math.min(1, t / 0.04) : Math.min(1, t / 1.0);
    const fadeOut = Math.min(1, Math.max(0, (totalSec - t) / 2.2));
    const gain = fadeIn * fadeOut;

    left[i] = Math.tanh(l * gain * 1.15);
    right[i] = Math.tanh(r * gain * 1.15);
  }

  return encodeStereoWav(left, right, SAMPLE_RATE);
}

/**
 * Return the path to a ready stereo music bed for this episode:
 *  1. If a custom file exists in assets/music/<mood>.mp3 or .wav, use it!
 *  2. Otherwise synthesize & cache a clean stereo WAV in cache/music/.
 */
export async function ensureMusicBed(
  rootDir: string,
  mood: MusicMood,
  durationSec: number
): Promise<string> {
  const customDir = join(rootDir, 'assets', 'music');
  for (const ext of ['.mp3', '.wav', '.m4a']) {
    const custom = join(customDir, `${mood}${ext}`);
    if (existsSync(custom)) return custom;
  }

  const cacheDir = join(rootDir, 'cache', 'music');
  await mkdir(cacheDir, { recursive: true });
  const bucketSec = Math.max(10, Math.ceil(durationSec / 15) * 15);
  const outPath = join(cacheDir, `${mood}_${bucketSec}s.wav`);
  if (!existsSync(outPath)) {
    const wav = synthesizeBed(mood, bucketSec);
    await writeFile(outPath, wav);
  }
  return outPath;
}
