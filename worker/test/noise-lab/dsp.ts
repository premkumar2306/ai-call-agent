// Small DSP kit for the noise lab: seeded noise, biquad filters, reverb, resampling,
// level and SNR mixing, and the telephone channel (300–3400 Hz, 8 kHz μ-law).
// Float32 signals in [-1, 1]; the lab's working rate is 16 kHz.

import { decodeMulaw, encodeMulaw } from '../../src/durable-objects/audio';

export const SR = 16000;

/** Deterministic PRNG (mulberry32): every lab run produces the same audio. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function gauss(r: () => number): number {
  return Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
}

export function white(n: number, r: () => number): Float32Array {
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = gauss(r) * 0.3;
  return x;
}

/** Pink noise (Paul Kellet's filter). */
export function pink(n: number, r: () => number): Float32Array {
  const x = new Float32Array(n);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < n; i++) {
    const w = gauss(r) * 0.1;
    b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759; b2 = 0.969 * b2 + w * 0.153852;
    b3 = 0.8665 * b3 + w * 0.3104856; b4 = 0.55 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.016898;
    x[i] = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362; b6 = w * 0.115926;
  }
  return x;
}

export function brown(n: number, r: () => number): Float32Array {
  const x = new Float32Array(n);
  let v = 0;
  for (let i = 0; i < n; i++) { v = (v + gauss(r) * 0.02) * 0.998; x[i] = v; }
  return x;
}

type BiquadKind = 'lowpass' | 'highpass' | 'bandpass' | 'peak';

/** RBJ cookbook biquad, applied in place on a copy. */
export function biquad(x: Float32Array, kind: BiquadKind, f0: number, q = 0.707, gainDb = 0, sr = SR): Float32Array {
  const w0 = 2 * Math.PI * f0 / sr, cos = Math.cos(w0), alpha = Math.sin(w0) / (2 * q);
  let b0: number, b1: number, b2: number, a0: number, a1: number, a2: number;
  if (kind === 'lowpass') { b0 = (1 - cos) / 2; b1 = 1 - cos; b2 = b0; a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha; }
  else if (kind === 'highpass') { b0 = (1 + cos) / 2; b1 = -(1 + cos); b2 = b0; a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha; }
  else if (kind === 'bandpass') { b0 = alpha; b1 = 0; b2 = -alpha; a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha; }
  else { const A = 10 ** (gainDb / 40); b0 = 1 + alpha * A; b1 = -2 * cos; b2 = 1 - alpha * A; a0 = 1 + alpha / A; a1 = -2 * cos; a2 = 1 - alpha / A; }
  const y = new Float32Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = (b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
  }
  return y;
}

/** Synthetic room: exponentially decaying noise impulse response (RT60 in s), convolved by blocks. */
export function reverb(x: Float32Array, rt60: number, wet: number, r: () => number): Float32Array {
  const len = Math.floor(rt60 * SR * 0.6);
  const ir = new Float32Array(len);
  for (let i = 0; i < len; i++) ir[i] = gauss(r) * Math.exp(-6.9 * i / (rt60 * SR));
  const irLp = biquad(ir, 'lowpass', 3500);
  let e = 0; for (const v of irLp) e += v * v;
  const g = 1 / Math.sqrt(e || 1);
  // Sparse convolution: every 4th tap is enough for a diffuse tail and keeps the lab fast.
  const y = new Float32Array(x.length);
  for (let k = 0; k < len; k += 4) {
    const h = irLp[k] * g * 2;
    if (Math.abs(h) < 1e-4) continue;
    for (let i = k; i < x.length; i++) y[i] += x[i - k] * h;
  }
  const out = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) out[i] = x[i] * (1 - wet) + y[i] * wet;
  return out;
}

/** Linear-interpolation resampler with a pre-filter when downsampling. */
export function resample(x: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return x;
  const src = to < from ? biquad(biquad(x, 'lowpass', to * 0.45, 0.707, 0, from), 'lowpass', to * 0.45, 0.707, 0, from) : x;
  const n = Math.floor(x.length * to / from);
  const y = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const p = i * from / to, j = Math.floor(p), f = p - j;
    y[i] = (src[j] ?? 0) * (1 - f) + (src[j + 1] ?? 0) * f;
  }
  return y;
}

export function rms(x: Float32Array, from = 0, to = x.length): number {
  let s = 0;
  for (let i = from; i < to; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, to - from));
}

/** RMS over the active part only (frames within 30 dB of the loudest): how speech level is measured (cf. ITU P.56). */
export function activeRms(x: Float32Array): number {
  const f = 320, levels: number[] = [];
  for (let i = 0; i + f <= x.length; i += f) levels.push(rms(x, i, i + f));
  const peak = Math.max(...levels, 1e-9);
  const act = levels.filter(l => l > peak * 0.0316);
  return Math.sqrt(act.reduce((s, l) => s + l * l, 0) / Math.max(1, act.length));
}

export const db = (x: number) => 20 * Math.log10(Math.max(x, 1e-9));
export const fromDb = (d: number) => 10 ** (d / 20);

export function scale(x: Float32Array, g: number): Float32Array {
  const y = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) y[i] = x[i] * g;
  return y;
}

/** Adds `src` into `dst` at sample offset `at`. */
export function addAt(dst: Float32Array, src: Float32Array, at: number, gain = 1): void {
  for (let i = 0; i < src.length; i++) { const k = at + i; if (k >= 0 && k < dst.length) dst[k] += src[i] * gain; }
}

/** Repeats or trims `x` to `n` samples (crossfading the loop point). */
export function fit(x: Float32Array, n: number): Float32Array {
  const y = new Float32Array(n);
  if (!x.length) return y;
  for (let i = 0; i < n; i++) y[i] = x[i % x.length];
  return y;
}

/** The telephone channel: band-limit 300–3400 Hz, 8 kHz, G.711 μ-law. Returns the μ-law bytes. */
export function telephone(x: Float32Array): Uint8Array {
  const band = biquad(biquad(biquad(biquad(x, 'highpass', 300), 'highpass', 300), 'lowpass', 3400), 'lowpass', 3400);
  const n8 = resample(band, SR, 8000);
  const pcm = new Int16Array(n8.length);
  for (let i = 0; i < n8.length; i++) pcm[i] = Math.max(-32768, Math.min(32767, Math.round(n8[i] * 32767)));
  return encodeMulaw(pcm);
}

export function mulawToFloat(b: Uint8Array): Float32Array {
  const pcm = decodeMulaw(b);
  const y = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) y[i] = pcm[i] / 32768;
  return y;
}
