/**
 * Procedural comedic SFX synthesizer for TikTok/Shorts skits & ads.
 *
 * Generates crisp 24 kHz mono 16-bit WAV files on disk under cache/sfx/
 * (zero external downloads!) so both the live browser preview and ffmpeg MP4
 * rendering can play/mux them at exact timeline offsets.
 */
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { encodeWav } from './tts.js';

export type SfxName =
  | 'vine_boom'
  | 'record_scratch'
  | 'whoosh'
  | 'pop'
  | 'ding'
  | 'rimshot'
  | 'alert'
  | 'funk_drop';

export const SFX_NAMES: SfxName[] = [
  'vine_boom', 'record_scratch', 'whoosh', 'pop', 'ding', 'rimshot', 'alert', 'funk_drop',
];

const SR = 24000;

function synthSfx(name: SfxName): Float32Array {
  switch (name) {
    case 'vine_boom': {
      // Iconic low dramatic sub-bass thud + punchy transient (1.1s)
      const n = Math.floor(SR * 1.1);
      const out = new Float32Array(n);
      let phase = 0;
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        const freq = 92 * Math.exp(-t * 3.8) + 36;
        phase += (2 * Math.PI * freq) / SR;
        const env = Math.min(1, t / 0.008) * Math.exp(-t * 3.2);
        const click = t < 0.03 ? Math.sin(t * 900) * (1 - t / 0.03) * 0.45 : 0;
        const s = Math.tanh((Math.sin(phase) * 1.6 + Math.sin(phase * 2) * 0.35 + click) * env);
        out[i] = s * 0.85;
      }
      return out;
    }

    case 'record_scratch': {
      // Classic comedic vinyl zip-stop (0.42s)
      const n = Math.floor(SR * 0.42);
      const out = new Float32Array(n);
      let phase = 0;
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        const u = t / 0.42;
        const freq = u < 0.45 ? 320 + u * 2600 : 1450 * (1 - (u - 0.45) / 0.55) + 120;
        phase += (2 * Math.PI * freq) / SR;
        const noise = (Math.random() * 2 - 1) * 0.25;
        const env = Math.sin(Math.min(1, u) * Math.PI);
        out[i] = Math.tanh((Math.sin(phase) * 0.9 + Math.sin(phase * 3) * 0.4 + noise) * env) * 0.72;
      }
      return out;
    }

    case 'whoosh': {
      // Fast swipe transition whoosh (0.35s)
      const n = Math.floor(SR * 0.35);
      const out = new Float32Array(n);
      let lp = 0;
      for (let i = 0; i < n; i++) {
        const u = i / n;
        const env = Math.sin(u * Math.PI);
        const cutoff = 0.04 + env * 0.26;
        const white = Math.random() * 2 - 1;
        lp += cutoff * (white - lp);
        out[i] = lp * env * 0.9;
      }
      return out;
    }

    case 'pop': {
      // Bright UI / caption bubble pop (0.12s)
      const n = Math.floor(SR * 0.12);
      const out = new Float32Array(n);
      let phase = 0;
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        const freq = 320 + (t / 0.12) * 580;
        phase += (2 * Math.PI * freq) / SR;
        const env = Math.exp(-t * 36);
        out[i] = Math.sin(phase) * env * 0.75;
      }
      return out;
    }

    case 'ding': {
      // Clean elevator / idea lightbulb chime (0.9s)
      const n = Math.floor(SR * 0.9);
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        const env = Math.min(1, t / 0.004) * Math.exp(-t * 4.2);
        const s = Math.sin(2 * Math.PI * 1046.5 * t) * 0.65
          + Math.sin(2 * Math.PI * 2093 * t) * 0.25
          + Math.sin(2 * Math.PI * 3136 * t) * 0.1;
        out[i] = s * env * 0.75;
      }
      return out;
    }

    case 'rimshot': {
      // Ba-dum-tss comedy sting (0.85s)
      const n = Math.floor(SR * 0.85);
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        let s = 0;
        // Ba (0.0s)
        if (t < 0.18) {
          const e = Math.exp(-t * 28);
          s += (Math.sin(2 * Math.PI * 190 * t) + (Math.random() * 2 - 1) * 0.45) * e * 0.65;
        }
        // Dum (0.18s)
        if (t >= 0.18 && t < 0.42) {
          const dt = t - 0.18;
          const e = Math.exp(-dt * 20);
          s += Math.sin(2 * Math.PI * (140 * Math.exp(-dt * 5)) * dt) * e * 0.75;
        }
        // Tss cymbal (0.36s)
        if (t >= 0.36) {
          const dt = t - 0.36;
          const e = Math.exp(-dt * 7.5);
          s += (Math.random() * 2 - 1) * e * 0.45;
        }
        out[i] = Math.max(-0.95, Math.min(0.95, s));
      }
      return out;
    }

    case 'alert': {
      // Double notification ping (0.45s)
      const n = Math.floor(SR * 0.45);
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        let s = 0;
        if (t < 0.16) {
          s += Math.sin(2 * Math.PI * 880 * t) * Math.exp(-t * 18) * 0.65;
        }
        if (t >= 0.18) {
          const dt = t - 0.18;
          s += Math.sin(2 * Math.PI * 1174.6 * dt) * Math.exp(-dt * 14) * 0.7;
        }
        out[i] = s;
      }
      return out;
    }

    case 'funk_drop': {
      // 100% original 1990s retro hip-hop swagger sting (1.95s @ 126 BPM, E-minor pentatonic)
      // Punchy 808 kick + crisp gated snare + hi-hats + original funky synth-bass + brass stab
      const dur = 1.95;
      const n = Math.floor(SR * dur);
      const out = new Float32Array(n);
      const step = 60 / 126 / 2; // 8th-note step (~0.238s)

      // Completely original 8-step funky bass groove in E minor (Hz)
      const bassSteps: Array<{ idx: number; freq: number; len: number }> = [
        { idx: 0, freq: 82.41, len: 0.18 },   // E2
        { idx: 1, freq: 98.00, len: 0.14 },   // G2
        { idx: 2, freq: 110.00, len: 0.16 },  // A2
        { idx: 3, freq: 123.47, len: 0.14 },  // B2
        { idx: 4, freq: 146.83, len: 0.20 },  // D3
        { idx: 5, freq: 123.47, len: 0.14 },  // B2
        { idx: 6, freq: 110.00, len: 0.14 },  // A2
        { idx: 7, freq: 82.41, len: 0.24 },   // E2 drop!
      ];

      for (let i = 0; i < n; i++) {
        const t = i / SR;
        let s = 0;

        // 1) Funky synth-bass notes (warm saw + octave sub)
        for (const note of bassSteps) {
          const dt = t - note.idx * step;
          if (dt >= 0 && dt < note.len) {
            const env = Math.min(1, dt / 0.006) * Math.exp(-dt * 8.5);
            const f = note.freq;
            const fund = Math.sin(2 * Math.PI * f * dt);
            const h2 = Math.sin(2 * Math.PI * f * 2 * dt) * 0.55;
            const h3 = Math.sin(2 * Math.PI * f * 3 * dt) * 0.28;
            const h4 = Math.sin(2 * Math.PI * f * 4 * dt) * 0.14 * Math.exp(-dt * 18);
            s += (fund + h2 + h3 + h4) * env * 0.42;
          }
        }

        // 2) Punchy 808 kick on 8th-steps 0, 3, 4, 7
        for (const kIdx of [0, 3, 4, 7]) {
          const dt = t - kIdx * step;
          if (dt >= 0 && dt < 0.22) {
            const freq = 118 * Math.exp(-dt * 26) + 46;
            const env = Math.min(1, dt / 0.003) * Math.exp(-dt * 14);
            s += Math.sin(2 * Math.PI * freq * dt) * env * 0.65;
          }
        }

        // 3) Crisp 90s snare/clap on 8th-steps 2 and 6
        for (const sIdx of [2, 6]) {
          const dt = t - sIdx * step;
          if (dt >= 0 && dt < 0.16) {
            const env = Math.exp(-dt * 24);
            const tone = Math.sin(2 * Math.PI * 195 * dt) * Math.exp(-dt * 35) * 0.45;
            const snap = (Math.random() * 2 - 1) * env * 0.42;
            s += tone + snap;
          }
        }

        // 4) Tight closed hi-hat on every 8th-step
        for (let hIdx = 0; hIdx < 8; hIdx++) {
          const dt = t - hIdx * step;
          if (dt >= 0 && dt < 0.045) {
            const env = Math.exp(-dt * 85);
            s += (Math.random() * 2 - 1) * env * 0.14;
          }
        }

        // 5) Retro 90s brassy synth-chord stab on step 7 (right before the dead-stop punchline!)
        const stabDt = t - 7 * step;
        if (stabDt >= 0 && stabDt < 0.26) {
          const env = Math.min(1, stabDt / 0.008) * Math.exp(-stabDt * 10);
          // E minor 7 chord (E4, G4, B4, D5)
          const chord =
            Math.sin(2 * Math.PI * 329.63 * stabDt) +
            Math.sin(2 * Math.PI * 392.00 * stabDt) * 0.8 +
            Math.sin(2 * Math.PI * 493.88 * stabDt) * 0.8 +
            Math.sin(2 * Math.PI * 587.33 * stabDt) * 0.65 +
            Math.sin(2 * Math.PI * 659.25 * stabDt) * 0.35;
          s += chord * env * 0.16;
        }

        out[i] = Math.tanh(s * 1.15) * 0.88;
      }
      return out;
    }
  }
}

export async function ensureSfxWav(sfxDir: string, name: string): Promise<{ name: SfxName; wavPath: string; wavUrl: string } | null> {
  const clean = name.toLowerCase().trim() as SfxName;
  if (!SFX_NAMES.includes(clean)) return null;
  await mkdir(sfxDir, { recursive: true });
  const wavPath = join(sfxDir, `${clean}.wav`);
  if (!existsSync(wavPath)) {
    const pcm = synthSfx(clean);
    await writeFile(wavPath, encodeWav(pcm, SR));
  }
  return { name: clean, wavPath, wavUrl: `/cache/sfx/${clean}.wav` };
}

export async function ensureAllSfx(sfxDir: string): Promise<void> {
  await Promise.all(SFX_NAMES.map((n) => ensureSfxWav(sfxDir, n)));
}
