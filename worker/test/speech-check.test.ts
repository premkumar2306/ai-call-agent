import { describe, expect, it } from 'vitest';
import { encodeMulaw } from '../src/durable-objects/audio';
import { SpeechCheck } from '../src/services/turn-taking/speech-check';
import { rng, gauss } from './noise-lab/dsp';

const SR = 8000;
const frames = (gen: (t: number) => number, n = 50) => {
  const out: Uint8Array[] = [];
  for (let f = 0; f < n; f++) {
    const pcm = new Int16Array(160);
    for (let i = 0; i < 160; i++) pcm[i] = Math.round(Math.max(-1, Math.min(1, gen((f * 160 + i) / SR))) * 12000);
    out.push(encodeMulaw(pcm));
  }
  return out;
};
const share = (fs: Uint8Array[]) => { const c = new SpeechCheck(); const x = fs.map(f => c.push(f, 0, 160)); return x.filter(Boolean).length / x.length; };

describe('SpeechCheck', () => {
  it('rejects a beep and white noise, accepts a voiced, syllable-modulated source', () => {
    const r = rng(1);
    expect(share(frames(t => 0.5 * Math.sin(2 * Math.PI * 1000 * t)))).toBe(0);
    expect(share(frames(() => gauss(r) * 0.3))).toBeLessThan(0.2);
    // Glottal-like harmonic stack (f0 120 Hz, formant-ish envelope) with a 4 Hz syllabic envelope.
    const voice = (t: number) => {
      let s = 0;
      for (let h = 1; h <= 25; h++) { const f = 120 * h; s += Math.sin(2 * Math.PI * f * t) * Math.exp(-((f - 600) ** 2) / 2e5) / Math.sqrt(h); }
      return 0.25 * s * (0.6 + 0.4 * Math.sin(2 * Math.PI * 4 * t));
    };
    expect(share(frames(voice))).toBeGreaterThan(0.6);
  });
});
