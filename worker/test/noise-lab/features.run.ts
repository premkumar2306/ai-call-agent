// Feature study (NOISE_LAB_FEATURES=1): how separable is "the caller starts talking to the agent"
// from noise, backchannels and other voices, 250 ms after onset, at hospital babble 5 dB?
// Prints detection rate at a given false-alarm rate for candidate acoustic features.

import { it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { SR, activeRms, biquad, fromDb, rng } from './dsp';
import { TelephoneChannel } from './channel';
import { makeBed } from './noise';
import { AGENT, CALLER_EN, TALKERS, speak } from './speech';
import { mulawToLinear } from '../../src/durable-objects/audio';

const F = 320;   // 20 ms at 16 kHz

let denoise: { processFrame(f: Float32Array): number } | undefined;
let rnCpuMs = 0, rnFrames = 0;
/** RNNoise on 8 kHz telephone audio: ×6 to 48 kHz, 10 ms frames, back to 8 kHz. */
function rnnoise8k(f: Float32Array): Float32Array {
  const up = new Float32Array(f.length * 6);
  for (let i = 0; i < up.length; i++) { const p = i / 6, j = Math.floor(p), a = p - j; up[i] = ((f[j] ?? 0) * (1 - a) + (f[j + 1] ?? f[j] ?? 0) * a) * 32768; }
  const t = performance.now();
  for (let o = 0; o + 480 <= up.length; o += 480) denoise!.processFrame(up.subarray(o, o + 480));
  rnCpuMs += performance.now() - t; rnFrames++;
  const lp = biquad(up, 'lowpass', 3400, 0.707, 0, 48000);
  const out = new Float32Array(f.length);
  for (let i = 0; i < out.length; i++) out[i] = lp[i * 6]! / 32768;
  return out;
}

function frames8k(x: Float32Array): Float32Array[] {
  const ch = new TelephoneChannel(), out: Float32Array[] = [];
  for (let i = 0; i + F <= x.length; i += F) {
    const m = ch.frame(x.subarray(i, i + F));
    const f = new Float32Array(m.length); for (let k = 0; k < m.length; k++) f[k] = mulawToLinear(m[k]!) / 32768;
    out.push(denoise ? rnnoise8k(f) : f);
  }
  return out;
}
const dB = (f: Float32Array) => { let s = 0; for (const v of f) s += v * v; return 10 * Math.log10(s / f.length + 1e-10); };

it.skipIf(process.env.NOISE_LAB_FEATURES !== '1')('features', async () => {
  if (process.env.RNNOISE) {
    const { Rnnoise } = await import(process.env.RNNOISE);
    denoise = (await Rnnoise.load()).createDenoiseState();
  }
  const snr = Number(process.env.SNR ?? 5);
  const bed = makeBed((process.env.BED ?? 'hospital') as never, 90, 1);
  const bed2 = makeBed((process.env.BED ?? 'hospital') as never, 90, 2);
  const r = rng(5);
  const speech = fromDb(-20);
  const ng = speech / fromDb(snr) / 0.1;
  const agentClip = speak('We have openings on Tuesday at ten, Wednesday at two, and Friday at eleven.', AGENT);
  const ag = speech / activeRms(agentClip.audio);
  const lines = ['Wait, I need Tuesday instead.', 'Sorry, can I come in the evening?', 'No no, that is too early for me.', 'Hold on, what was the second time?'];
  const bcs = ['okay', 'haan', 'ji', 'achha', 'hmm', 'yes'];
  type Sample = { kind: 'interrupt' | 'backchannel' | 'other' | 'noise'; feats: number[][] };
  const samples: Sample[] = [];
  for (let k = 0; k < 160; k++) {
    const b = k % 2 ? bed : bed2;
    const kind = (['interrupt', 'backchannel', 'other', 'noise'] as const)[k % 4]!;
    const n = 6 * SR, x = new Float32Array(n);
    const off = Math.floor(r() * (80 * SR));
    for (let i = 0; i < n; i++) x[i] = b.audio[(off + i) % b.audio.length]! * ng;
    // agent echo at -25 dB throughout
    for (let i = 0; i < n; i++) x[i] += (agentClip.audio[i % agentClip.audio.length]! * ag) * fromDb(-25);
    const at = 3 * SR;
    let onset = at;
    if (kind !== 'noise') {
      const clip = kind === 'interrupt' ? speak(lines[k % lines.length]!, CALLER_EN) : kind === 'backchannel' ? speak(bcs[k % bcs.length]!, CALLER_EN) : speak('did you bring the old reports', TALKERS[2]!);
      const g = speech / activeRms(clip.audio) * (kind === 'other' ? fromDb(-6) : 1);
      onset = at + Math.floor((clip.words[0]?.start ?? 0) * SR);
      for (let i = 0; i < clip.audio.length && at + i < n; i++) x[at + i] += clip.audio[i]! * g;
    }
    const fr = frames8k(x);
    const o = Math.floor(onset / F);
    // features at each frame from o-? : we evaluate at decision frames o+5..o+15 (100–300 ms) for speech, and every frame in 1–5 s for noise
    const feats: number[][] = [];
    const range = kind === 'noise' ? [50, 290] : [o + 5, o + 14];
    for (let t = range[0]!; t <= range[1]!; t++) {
      const hist = fr.slice(Math.max(0, t - 150), Math.max(1, t - 15)).map(dB).sort((a, c) => a - c);
      const med = hist[Math.floor(hist.length / 2)]!, p25 = hist[Math.floor(hist.length / 4)]!;
      const last = fr.slice(t - 10, t).map(dB);
      const avg = 10 * Math.log10(last.reduce((s, v) => s + 10 ** (v / 10), 0) / last.length);
      const minLast = Math.min(...fr.slice(t - 15, t).map(dB)), maxLast = Math.max(...fr.slice(t - 15, t).map(dB));
      const above = last.filter(v => v > med + 3).length;
      // HF share: 1.8–3.4 kHz vs 0.3–1.2 kHz energy in last 10 frames, minus the same in noise history
      const seg = (a: number, c: number) => { const s = fr.slice(a, c); const y = new Float32Array(s.length * 160); s.forEach((f, i) => y.set(f, i * 160)); return y; };
      const ratio = (y: Float32Array) => { const h = biquad(y, 'highpass', 1800, 0.707, 0, 8000), l = biquad(biquad(y, 'lowpass', 1200, 0.707, 0, 8000), 'highpass', 300, 0.707, 0, 8000); let eh = 0, el = 0; for (let i = 0; i < y.length; i++) { eh += h[i]! ** 2; el += l[i]! ** 2; } return 10 * Math.log10((eh + 1e-12) / (el + 1e-12)); };
      const hf = ratio(seg(t - 10, t)) - ratio(seg(Math.max(0, t - 150), t - 15));
      feats.push([avg - med, avg - p25, maxLast - minLast, above, hf]);
    }
    samples.push({ kind, feats });
  }
  // For each feature, threshold so that noise frames exceed it on ≤ X% of frames; report how many speech samples cross by 250 ms.
  const names = ['avg-med', 'avg-p25', 'range', 'aboveMed+3', 'hfShift'];
  const out: string[] = [`hospital ${snr} dB`];
  for (let f = 0; f < names.length; f++) {
    const noise = samples.filter(s => s.kind === 'noise').flatMap(s => s.feats.map(v => v[f]!)).sort((a, b) => a - b);
    for (const fa of [0.002, 0.01, 0.03]) {
      const th = noise[Math.floor(noise.length * (1 - fa))]!;
      const det = (k: string) => { const ss = samples.filter(s => s.kind === k); return Math.round(100 * ss.filter(s => s.feats.slice(0, 8).some(v => v[f]! > th)).length / ss.length); };
      out.push(`${names[f]} FA/frame ${fa}: th ${th.toFixed(1)} → interrupt ${det('interrupt')}% backchannel ${det('backchannel')}% other ${det('other')}%`);
    }
  }
  if (denoise) out.push(`rnnoise cpu ${(rnCpuMs / rnFrames).toFixed(3)} ms per 20 ms frame`);
  writeFileSync(process.env.FEATURES_OUT ?? 'test/noise-lab/report/features.txt', out.join('\n'));
}, 600_000);
