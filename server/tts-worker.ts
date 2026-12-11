/**
 * Isolated Kokoro-82M TTS worker process.
 *
 * Runs onnxruntime-node in a disposable child process that handles ~25 lines
 * at full warm speed (~0.4s/line) and is then recycled by server/tts.ts so
 * ONNX native C++ arena memory is 100% returned to the OS!
 *
 * Protocol (newline-delimited JSON over stdin/stdout):
 *   stdin  -> { id, text, voice, speed }
 *   stdout -> { id, sampleRate, phonemes, pcmBase64 } | { id, error }
 */
import { KokoroTTS, TextSplitterStream, type GenerateOptions } from 'kokoro-js';
import { createInterface } from 'node:readline';

let ttsPromise: Promise<KokoroTTS> | null = null;

function getTts(): Promise<KokoroTTS> {
  if (!ttsPromise) {
    ttsPromise = KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', {
      dtype: 'fp32',
    });
  }
  return ttsPromise;
}

async function handleJob(req: { id: number; text: string; voice: string; speed: number }): Promise<void> {
  try {
    const tts = await getTts();
    const chunks: Float32Array[] = [];
    const phonemeParts: string[] = [];
    let sampleRate = 24000;
    const streamOpts: GenerateOptions = {
      voice: req.voice as GenerateOptions['voice'],
      speed: req.speed,
    };
    const splitter = new TextSplitterStream();
    splitter.push(req.text);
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
    const buf = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    process.stdout.write(JSON.stringify({
      id: req.id,
      sampleRate,
      phonemes: phonemeParts.join(' '),
      pcmBase64: buf.toString('base64'),
    }) + '\n');
  } catch (err) {
    process.stdout.write(JSON.stringify({
      id: req.id,
      error: err instanceof Error ? err.message : String(err),
    }) + '\n');
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const req = JSON.parse(trimmed) as { id: number; text: string; voice: string; speed: number };
    chain = chain.then(() => handleJob(req));
  } catch {
    // ignore malformed input
  }
});
rl.on('close', () => {
  void chain.finally(() => process.exit(0));
});
