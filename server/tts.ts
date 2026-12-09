/**
 * Offline TTS via kokoro-js (Kokoro-82M).
 * - dtype fp32 (4x faster than q8 on CPU)
 * - per-voice, optional speed
 * - returns mono Float32 PCM + sampling rate + Kokoro phonemes
 */
import { KokoroTTS, TextSplitterStream, type GenerateOptions } from 'kokoro-js';

export interface TtsResult {
  pcm: Float32Array;
  sampleRate: number;
  phonemes: string;
}

let ttsPromise: Promise<KokoroTTS> | null = null;

export function getTts(): Promise<KokoroTTS> {
  if (!ttsPromise) {
    ttsPromise = KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', {
      dtype: 'fp32',
    }).catch((err) => {
      ttsPromise = null; // allow retry after a failed load
      throw err;
    });
  }
  return ttsPromise;
}

// All 28 built-in English Kokoro voices (af_ US female, am_ US male,
// bf_/bm_ British female/male) with friendly labels for the UI.
export interface VoiceInfo {
  id: string;
  label: string;
  accent: 'US' | 'British';
  gender: 'female' | 'male';
}

export const VOICE_INFO: VoiceInfo[] = [
  // US female
  { id: 'af_heart', label: 'Heart', accent: 'US', gender: 'female' },
  { id: 'af_alloy', label: 'Alloy', accent: 'US', gender: 'female' },
  { id: 'af_aoede', label: 'Aoede', accent: 'US', gender: 'female' },
  { id: 'af_bella', label: 'Bella', accent: 'US', gender: 'female' },
  { id: 'af_jessica', label: 'Jessica', accent: 'US', gender: 'female' },
  { id: 'af_kore', label: 'Kore', accent: 'US', gender: 'female' },
  { id: 'af_nicole', label: 'Nicole', accent: 'US', gender: 'female' },
  { id: 'af_nova', label: 'Nova', accent: 'US', gender: 'female' },
  { id: 'af_river', label: 'River', accent: 'US', gender: 'female' },
  { id: 'af_sarah', label: 'Sarah', accent: 'US', gender: 'female' },
  { id: 'af_sky', label: 'Sky', accent: 'US', gender: 'female' },
  // US male
  { id: 'am_adam', label: 'Adam', accent: 'US', gender: 'male' },
  { id: 'am_echo', label: 'Echo', accent: 'US', gender: 'male' },
  { id: 'am_eric', label: 'Eric', accent: 'US', gender: 'male' },
  { id: 'am_fenrir', label: 'Fenrir', accent: 'US', gender: 'male' },
  { id: 'am_liam', label: 'Liam', accent: 'US', gender: 'male' },
  { id: 'am_michael', label: 'Michael', accent: 'US', gender: 'male' },
  { id: 'am_onyx', label: 'Onyx', accent: 'US', gender: 'male' },
  { id: 'am_puck', label: 'Puck', accent: 'US', gender: 'male' },
  { id: 'am_santa', label: 'Santa (deep)', accent: 'US', gender: 'male' },
  // British female
  { id: 'bf_emma', label: 'Emma', accent: 'British', gender: 'female' },
  { id: 'bf_isabella', label: 'Isabella', accent: 'British', gender: 'female' },
  { id: 'bf_alice', label: 'Alice', accent: 'British', gender: 'female' },
  { id: 'bf_lily', label: 'Lily', accent: 'British', gender: 'female' },
  // British male
  { id: 'bm_george', label: 'George', accent: 'British', gender: 'male' },
  { id: 'bm_lewis', label: 'Lewis', accent: 'British', gender: 'male' },
  { id: 'bm_daniel', label: 'Daniel', accent: 'British', gender: 'male' },
  { id: 'bm_fable', label: 'Fable', accent: 'British', gender: 'male' },
];

/** Plain voice ids (backwards compatibility for anything reading VOICES). */
export const VOICES: string[] = VOICE_INFO.map((v) => v.id);

export async function synthesize(text: string, voice: string, speed = 1.0): Promise<TtsResult> {
  const tts = await getTts();
  const v = (VOICES as readonly string[]).includes(voice) ? voice : 'af_heart';
  const sp = Math.min(2.0, Math.max(0.5, speed));
  // stream() yields { text, phonemes, audio } per sentence — the only place
  // Kokoro exposes the phonemized text. Concatenate sentence audio into one
  // mono buffer and join the phonemes.
  const chunks: Float32Array[] = [];
  const phonemeParts: string[] = [];
  let sampleRate = 24000;
  const streamOpts: GenerateOptions = { voice: v as GenerateOptions['voice'], speed: sp };
  // The splitter MUST be closed or stream() never finishes after the first sentence.
  const splitter = new TextSplitterStream();
  splitter.push(text);
  splitter.close();
  for await (const part of tts.stream(splitter, streamOpts)) {
    chunks.push(part.audio.audio);
    if (part.phonemes) phonemeParts.push(part.phonemes);
    sampleRate = part.audio.sampling_rate;
  }
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const pcm = new Float32Array(total);
  let off = 0;
  for (const c of chunks) {
    pcm.set(c, off);
    off += c.length;
  }
  return { pcm, sampleRate, phonemes: phonemeParts.join(' ') };
}

/** Encode mono Float32 PCM as a 16-bit PCM WAV file. */
export function encodeWav(pcm: Float32Array, sampleRate: number): Buffer {
  const numSamples = pcm.length;
  const bytesPerSample = 2;
  const dataSize = numSamples * bytesPerSample;
  const buf = Buffer.alloc(44 + dataSize);

  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * bytesPerSample, 28); // byte rate
  buf.writeUInt16LE(bytesPerSample, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);

  let off = 44;
  for (let i = 0; i < numSamples; i++) {
    let s = pcm[i];
    if (s > 1) s = 1;
    else if (s < -1) s = -1;
    buf.writeInt16LE(Math.round(s * 32767), off);
    off += 2;
  }
  return buf;
}