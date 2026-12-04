// Procedural hospital / clinic noise beds. Everything is generated here from code (no downloaded
// clips): synthetic talkers come from espeak-ng (speech.ts), the rest from filtered noise and tones.
//
// A bed is audio plus what an STT could pick out of it:
//   words       background speech, with each word's level relative to the bed (dB), so the STT
//               emulator can decide when a nearby talker's words leak into the transcript;
//   transients  loud non-speech events (beep, clatter, ring, cry), which trip speech detectors.

import { SR, addAt, biquad, brown, db, fit, gauss, pink, rms, reverb, rng, scale, white } from './dsp';
import { BACKGROUND_TEXT, TALKERS, speak, type Voice } from './speech';

export interface Bed {
  name: string;
  audio: Float32Array;          // RMS-normalised to 0.1
  words: { w: string; start: number; end: number; relDb: number }[];
  transients: { start: number; end: number }[];
  /** True when the bed itself contains intelligible speech (babble, PA, TV). */
  speechy: boolean;
}

export const BED_NAMES = ['hospital', 'babble', 'pa', 'beeps', 'ring', 'clatter', 'cry', 'tv', 'hvac', 'street'] as const;
export type BedName = typeof BED_NAMES[number];

function talkerTrack(v: Voice, seconds: number, r: () => number, offset: number) {
  const n = Math.floor(seconds * SR);
  const out = new Float32Array(n);
  const words: Bed['words'] = [];
  const corpus = BACKGROUND_TEXT[v.lang];
  let t = offset;
  while (t < seconds) {
    const clip = speak(corpus[Math.floor(r() * corpus.length)]!, v);
    addAt(out, clip.audio, Math.floor(t * SR));
    for (const w of clip.words) words.push({ w: w.w, start: t + w.start, end: t + w.end, relDb: 0 });
    t += clip.audio.length / SR + 0.3 + r() * 1.2;
  }
  return { out, words };
}

function normalise(x: Float32Array): { audio: Float32Array; g: number } {
  const g = 0.1 / (rms(x) || 1);
  return { audio: scale(x, g), g };
}

/** Fills each word's level relative to the whole bed: the talker's local level vs the bed's RMS. */
function levelWords(words: Bed['words'], track: Float32Array, gain: number, bedRms: number) {
  for (const w of words) {
    const a = Math.floor(w.start * SR), b = Math.min(track.length, Math.floor(w.end * SR));
    if (b > a) w.relDb = db(rms(track, a, b) * gain / bedRms);
  }
}

function babble(seconds: number, talkers: number, r: () => number): Bed {
  const n = Math.floor(seconds * SR);
  const mix = new Float32Array(n);
  const tracks: { out: Float32Array; words: Bed['words']; g: number }[] = [];
  for (let k = 0; k < talkers; k++) {
    const tr = talkerTrack(TALKERS[k % TALKERS.length]!, seconds, r, r() * 1.5);
    // Distance: farther talkers are quieter and duller.
    const g = 10 ** (-(r() * 9) / 20);
    const dull = biquad(tr.out, 'lowpass', 2200 + r() * 1200);
    addAt(mix, dull, 0, g);
    tracks.push({ out: dull, words: tr.words, g });
  }
  const room = reverb(mix, 0.7, 0.45, r);
  const { audio, g } = normalise(room);
  const words: Bed['words'] = [];
  for (const t of tracks) { levelWords(t.words, t.out, t.g * g * 0.55, 0.1); words.push(...t.words); }
  return { name: 'babble', audio, words, transients: [], speechy: true };
}

function tone(seconds: number, f: number, amp = 1, harmonics = [1]): Float32Array {
  const n = Math.floor(seconds * SR), y = new Float32Array(n);
  for (let i = 0; i < n; i++) for (let h = 0; h < harmonics.length; h++) y[i] += amp * harmonics[h]! * Math.sin(2 * Math.PI * f * (h + 1) * i / SR);
  return y;
}

function envelope(x: Float32Array, attack: number, release: number): Float32Array {
  const a = Math.max(1, Math.floor(attack * SR)), rl = Math.max(1, Math.floor(release * SR));
  const y = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) y[i] = x[i] * Math.min(1, i / a, (x.length - i) / rl);
  return y;
}

function pa(seconds: number, r: () => number): Bed {
  const n = Math.floor(seconds * SR), mix = new Float32Array(n);
  const words: Bed['words'] = [];
  const transients: Bed['transients'] = [];
  const v: Voice = { lang: 'en', variant: 'f1', speed: 140, pitch: 50 };
  const ann = ['attention please doctor sharma please report to the emergency ward', 'token number forty two please come to counter three', 'visiting hours are now over please'];
  let t = 0.5 + r() * 2;
  const voice = new Float32Array(n);
  while (t < seconds) {
    for (const [f, d] of [[660, 0], [520, 0.35]] as const) addAt(mix, envelope(tone(0.6, f, 0.5, [1, 0.3, 0.1]), 0.005, 0.5), Math.floor((t + d) * SR));
    transients.push({ start: t, end: t + 1 });
    const clip = speak(ann[Math.floor(r() * ann.length)]!, v);
    const at = t + 1.1;
    addAt(voice, clip.audio, Math.floor(at * SR));
    for (const w of clip.words) words.push({ w: w.w, start: at + w.start, end: at + w.end, relDb: 0 });
    t = at + clip.audio.length / SR + 4 + r() * 4;
  }
  const horn = biquad(biquad(voice, 'highpass', 500), 'lowpass', 3000);
  addAt(mix, horn, 0, 1);
  const hall = reverb(mix, 1.6, 0.6, r);
  const { audio, g } = normalise(hall);
  levelWords(words, horn, g * 0.6, 0.1);
  return { name: 'pa', audio, words, transients, speechy: true };
}

function beeps(seconds: number, r: () => number): Bed {
  const n = Math.floor(seconds * SR), y = new Float32Array(n);
  const transients: Bed['transients'] = [];
  for (let t = r(); t < seconds; t += 1.0) { addAt(y, envelope(tone(0.12, 1000, 0.6), 0.005, 0.01), Math.floor(t * SR)); transients.push({ start: t, end: t + 0.12 }); }
  for (let t = 2 + r() * 2; t < seconds; t += 5 + r() * 2) for (let k = 0; k < 3; k++) {
    addAt(y, envelope(tone(0.18, 880, 0.8, [1, 0.2]), 0.005, 0.02), Math.floor((t + k * 0.28) * SR));
    transients.push({ start: t + k * 0.28, end: t + k * 0.28 + 0.18 });
  }
  addAt(y, biquad(pink(n, r), 'lowpass', 1500), 0, 0.05);
  return { name: 'beeps', audio: normalise(y).audio, words: [], transients, speechy: false };
}

function ring(seconds: number, r: () => number): Bed {
  const n = Math.floor(seconds * SR), y = new Float32Array(n);
  const transients: Bed['transients'] = [];
  // Indian ring: 400 Hz modulated by 25 Hz, 0.4 on 0.2 off 0.4 on 2.0 off; and a desk phone trill.
  for (let t = r(); t < seconds; t += 3.0) for (const d of [0, 0.6]) {
    const b = tone(0.4, 400, 0.6);
    for (let i = 0; i < b.length; i++) b[i] *= 0.5 + 0.5 * Math.sin(2 * Math.PI * 25 * i / SR);
    addAt(y, envelope(b, 0.01, 0.01), Math.floor((t + d) * SR));
    transients.push({ start: t + d, end: t + d + 0.4 });
  }
  const room = reverb(y, 0.5, 0.3, r);
  addAt(room, biquad(pink(n, r), 'lowpass', 1200), 0, 0.03);
  return { name: 'ring', audio: normalise(room).audio, words: [], transients, speechy: false };
}

function clatter(seconds: number, r: () => number): Bed {
  const n = Math.floor(seconds * SR), y = new Float32Array(n);
  const transients: Bed['transients'] = [];
  let t = r();
  while (t < seconds) {
    if (r() < 0.5) {
      // A door slam / tray drop: broadband hit with metallic ring.
      const len = Math.floor((0.15 + r() * 0.4) * SR);
      let hit = white(len, r);
      for (let i = 0; i < len; i++) hit[i] *= Math.exp(-i / (0.05 * SR));
      hit = biquad(biquad(hit, 'peak', 2500 + r() * 2000, 8, 12), 'peak', 900 + r() * 600, 6, 8);
      addAt(y, hit, Math.floor(t * SR), 2 + r() * 2);
      transients.push({ start: t, end: t + len / SR });
    } else {
      // A trolley rolling past: rumble with rattles.
      const len = Math.floor((1.5 + r() * 2) * SR);
      const roll = biquad(brown(len, r), 'lowpass', 600);
      const rattle = white(len, r);
      for (let i = 0; i < len; i++) { const e = Math.sin(Math.PI * i / len); roll[i] *= e * 8; rattle[i] *= e * (Math.sin(2 * Math.PI * 13 * i / SR) > 0.7 ? 0.4 : 0.02); }
      addAt(y, roll, Math.floor(t * SR));
      addAt(y, biquad(rattle, 'bandpass', 3000, 2), Math.floor(t * SR));
      transients.push({ start: t, end: t + len / SR });
    }
    t += 1 + r() * 3;
  }
  const room = reverb(y, 0.6, 0.35, r);
  addAt(room, biquad(pink(n, r), 'lowpass', 1500), 0, 0.02);
  return { name: 'clatter', audio: normalise(room).audio, words: [], transients, speechy: false };
}

function cry(seconds: number, r: () => number): Bed {
  const n = Math.floor(seconds * SR), y = new Float32Array(n);
  const transients: Bed['transients'] = [];
  let t = 0.3 + r();
  while (t < seconds) {
    const len = 0.7 + r() * 0.8, m = Math.floor(len * SR), f0 = 380 + r() * 150;
    const b = new Float32Array(m);
    let ph = 0;
    for (let i = 0; i < m; i++) {
      const u = i / m, f = f0 * (1 + 0.35 * Math.sin(Math.PI * u)) * (1 + 0.03 * Math.sin(2 * Math.PI * 6 * i / SR));
      ph += 2 * Math.PI * f / SR;
      let s = 0; for (let h = 1; h <= 8; h++) s += Math.sin(h * ph) / h ** 0.8;
      b[i] = s * Math.sin(Math.PI * u) ** 0.5 * (1 + 0.05 * gauss(r));
    }
    addAt(y, biquad(b, 'peak', 1200, 1, 6), Math.floor(t * SR), 0.6);
    transients.push({ start: t, end: t + len });
    t += len + 0.25 + r() * 0.6;
    if (r() < 0.25) t += 2 + r() * 2;
  }
  const room = reverb(y, 0.6, 0.3, r);
  addAt(room, biquad(pink(n, r), 'lowpass', 1500), 0, 0.02);
  return { name: 'cry', audio: normalise(room).audio, words: [], transients, speechy: false };
}

function tv(seconds: number, r: () => number): Bed {
  const n = Math.floor(seconds * SR);
  const tr = talkerTrack({ lang: 'hi', variant: 'm5', speed: 170, pitch: 55 }, seconds, r, 0.2);
  const music = new Float32Array(n);
  for (let t = 0; t < seconds; t += 0.5) {
    const root = [220, 247, 196, 262][Math.floor(t * 2) % 4]!;
    addAt(music, envelope(tone(0.5, root, 0.15, [1, 0.5, 0.25]), 0.02, 0.2), Math.floor(t * SR));
    addAt(music, envelope(tone(0.5, root * 1.5, 0.1, [1, 0.3]), 0.02, 0.2), Math.floor(t * SR));
  }
  const mix = new Float32Array(n);
  const speechPart = biquad(biquad(tr.out, 'highpass', 200), 'lowpass', 5000);
  addAt(mix, speechPart, 0, 1);
  addAt(mix, music, 0, 0.6);
  const room = reverb(mix, 0.5, 0.35, r);
  const { audio, g } = normalise(room);
  levelWords(tr.words, speechPart, g * 0.65, 0.1);
  return { name: 'tv', audio, words: tr.words, transients: [], speechy: true };
}

function hvac(seconds: number, r: () => number): Bed {
  const n = Math.floor(seconds * SR);
  const y = biquad(pink(n, r), 'lowpass', 800);
  const hum = tone(seconds, 50, 0.08, [1, 0.6, 0.4, 0.2, 0.1]);
  addAt(y, hum, 0, 1);
  return { name: 'hvac', audio: normalise(y).audio, words: [], transients: [], speechy: false };
}

function street(seconds: number, r: () => number): Bed {
  const n = Math.floor(seconds * SR);
  const y = biquad(brown(n, r), 'lowpass', 400);
  const transients: Bed['transients'] = [];
  for (let t = r() * 2; t < seconds; t += 3 + r() * 4) {
    const len = Math.floor(4 * SR), car = biquad(pink(len, r), 'bandpass', 300 + r() * 300, 0.7);
    for (let i = 0; i < len; i++) car[i] *= Math.exp(-(((i / len) - 0.5) ** 2) / 0.03) * 6;
    addAt(y, car, Math.floor(t * SR));
    if (r() < 0.4) {
      const h = Math.floor(0.4 * SR), horn = new Float32Array(h);
      for (let i = 0; i < h; i++) horn[i] = Math.sign(Math.sin(2 * Math.PI * 420 * i / SR)) * 0.3 + Math.sign(Math.sin(2 * Math.PI * 510 * i / SR)) * 0.3;
      addAt(y, envelope(horn, 0.01, 0.05), Math.floor((t + 1.5) * SR));
      transients.push({ start: t + 1.5, end: t + 1.9 });
    }
  }
  // Heard through a window: dull.
  const through = biquad(biquad(y, 'lowpass', 1500), 'lowpass', 1500);
  return { name: 'street', audio: normalise(through).audio, words: [], transients, speechy: false };
}

/** The target condition: a hospital waiting area. Babble, monitors, HVAC, a trolley and a PA now and then. */
function hospital(seconds: number, r: () => number): Bed {
  const parts = [
    { b: babble(seconds, 6, r), g: 1.0 },
    { b: beeps(seconds, r), g: 0.25 },
    { b: hvac(seconds, r), g: 0.3 },
    { b: clatter(seconds, r), g: 0.35 },
    { b: pa(seconds, r), g: 0.4 },
  ];
  const n = Math.floor(seconds * SR), y = new Float32Array(n);
  for (const p of parts) addAt(y, p.b.audio, 0, p.g);
  const k = 0.1 / (rms(y) || 1);
  const words: Bed['words'] = [], transients: Bed['transients'] = [];
  for (const p of parts) {
    const adj = db(p.g * k);   // each part's words are now this much quieter/louder relative to the bed
    for (const w of p.b.words) words.push({ ...w, relDb: w.relDb + adj });
    transients.push(...p.b.transients);
  }
  return { name: 'hospital', audio: scale(y, k), words, transients, speechy: true };
}

const cacheBeds = new Map<string, Bed>();

export function makeBed(name: BedName, seconds: number, seed: number): Bed {
  const key = `${name}:${seconds}:${seed}`;
  const hit = cacheBeds.get(key);
  if (hit) return hit;
  const r = rng(seed * 7919 + name.length * 104729);
  const bed = name === 'hospital' ? hospital(seconds, r)
    : name === 'babble' ? babble(seconds, 6, r)
    : name === 'pa' ? pa(seconds, r)
    : name === 'beeps' ? beeps(seconds, r)
    : name === 'ring' ? ring(seconds, r)
    : name === 'clatter' ? clatter(seconds, r)
    : name === 'cry' ? cry(seconds, r)
    : name === 'tv' ? tv(seconds, r)
    : name === 'hvac' ? hvac(seconds, r)
    : street(seconds, r);
  bed.audio = fit(bed.audio, Math.floor(seconds * SR));
  cacheBeds.set(key, bed);
  return bed;
}
