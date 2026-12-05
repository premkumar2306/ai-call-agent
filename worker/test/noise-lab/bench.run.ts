// CPU per 20 ms frame of each detector: NOISE_LAB_BENCH=1 npx vitest run --config test/noise-lab/vitest.config.ts bench
import { it } from 'vitest';
import { encodeMulaw } from '../../src/durable-objects/audio';
import { SpeechCheck } from '../../src/services/turn-taking/speech-check';
import { rng, gauss } from './dsp';
import { rnnoiseVad, webrtcVad } from './detectors';

it.skipIf(process.env.NOISE_LAB_BENCH !== '1')('bench', async () => {
  const r = rng(7);
  const frames = Array.from({ length: 3000 }, (_, f) => {
    const pcm = new Int16Array(160);
    for (let i = 0; i < 160; i++) pcm[i] = Math.round(gauss(r) * 3000 + 4000 * Math.sin(2 * Math.PI * 150 * (f * 160 + i) / 8000));
    return encodeMulaw(pcm);
  });
  const dets: Record<string, { push(b: Uint8Array, o: number, n: number): unknown }> = {
    'A spectral': new SpeechCheck(), 'B webrtc-vad': await webrtcVad(), 'C rnnoise': await rnnoiseVad(),
  };
  for (const [name, d] of Object.entries(dets)) {
    for (const f of frames.slice(0, 300)) d.push(f, 0, 160);   // warm-up
    const ts: number[] = [];
    for (const f of frames) { const t = performance.now(); d.push(f, 0, 160); ts.push(performance.now() - t); }
    ts.sort((a, b) => a - b);
    process.stderr.write(`BENCH ${name}: mean ${(ts.reduce((a, b) => a + b, 0) / ts.length).toFixed(4)} ms/frame, p99 ${ts[Math.floor(ts.length * 0.99)]!.toFixed(4)} ms/frame\n`);
  }
});
