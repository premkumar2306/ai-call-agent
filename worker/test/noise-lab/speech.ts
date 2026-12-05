// Synthetic speech for the noise lab: espeak-ng (apt package `espeak-ng`, GPL-3, its voices are
// bundled in the package), English and Hindi. Clips are cached under .cache/ (gitignored); the same
// text, voice, speed and pitch always give the same audio.
//
// Word timings are approximate: the voiced span is split across the words in proportion to
// their length. That is enough for the STT emulator, which reveals words as their audio ends.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SR, resample, rms } from './dsp';

const CACHE = join(dirname(fileURLToPath(import.meta.url)), '.cache');

export interface Voice { lang: 'en' | 'hi'; variant: string; speed: number; pitch: number }

export interface Clip {
  text: string;
  audio: Float32Array;          // 16 kHz, peak-normalised to 0.5
  words: { w: string; start: number; end: number }[];   // seconds, relative to the clip
}

export function hasEspeak(): boolean {
  try { execFileSync('espeak-ng', ['--version'], { stdio: 'pipe' }); return true; } catch { return false; }
}

function parseWav(buf: Buffer): { rate: number; data: Float32Array } {
  let off = 12, rate = 22050;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4), size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') rate = buf.readUInt32LE(off + 12);
    if (id === 'data') {
      const n = Math.min(size, buf.length - off - 8) >> 1;
      const d = new Float32Array(n);
      for (let i = 0; i < n; i++) d[i] = buf.readInt16LE(off + 8 + 2 * i) / 32768;
      return { rate, data: d };
    }
    off += 8 + size + (size & 1);
  }
  throw new Error('no data chunk');
}

export function speak(text: string, v: Voice): Clip {
  const name = v.lang === 'hi' ? 'hi' : 'en-us';
  const args = ['-v', `${name}${v.variant ? '+' + v.variant : ''}`, '-s', String(v.speed), '-p', String(v.pitch), '--stdout', text];
  const key = createHash('sha1').update(args.join('\u0000')).digest('hex').slice(0, 16);
  const file = join(CACHE, `${key}.wav`);
  let wav: Buffer;
  if (existsSync(file)) wav = readFileSync(file);
  else {
    wav = execFileSync('espeak-ng', args, { maxBuffer: 64 << 20 });
    mkdirSync(CACHE, { recursive: true });
    writeFileSync(file, wav);
  }
  const { rate, data } = parseWav(wav);
  const audio = resample(data, rate, SR);
  let peak = 0; for (const s of audio) peak = Math.max(peak, Math.abs(s));
  for (let i = 0; i < audio.length; i++) audio[i] *= 0.5 / (peak || 1);
  // Voiced span: first and last 10 ms frame within 35 dB of the clip's loudest frame.
  const f = SR / 100, lv: number[] = [];
  for (let i = 0; i + f <= audio.length; i += f) lv.push(rms(audio, i, i + f));
  const top = Math.max(...lv);
  const on = lv.findIndex(l => l > top * 0.018), off = lv.length - 1 - [...lv].reverse().findIndex(l => l > top * 0.018);
  const t0 = on / 100, t1 = (off + 1) / 100;
  const ws = text.split(/\s+/).filter(Boolean);
  const total = ws.reduce((s, w) => s + w.length + 2, 0);
  let t = t0;
  const words = ws.map(w => { const d = (t1 - t0) * (w.length + 2) / total; const o = { w, start: t, end: t + d }; t += d; return o; });
  return { text, audio, words };
}

export const CALLER_EN: Voice = { lang: 'en', variant: 'f3', speed: 160, pitch: 55 };
export const CALLER_HI: Voice = { lang: 'hi', variant: 'm3', speed: 150, pitch: 45 };
export const AGENT: Voice = { lang: 'en', variant: 'f2', speed: 165, pitch: 60 };

/** Background talkers: varied voices, pitches and speeds. */
export const TALKERS: Voice[] = [
  { lang: 'en', variant: 'm1', speed: 170, pitch: 35 },
  { lang: 'hi', variant: 'f1', speed: 160, pitch: 70 },
  { lang: 'en', variant: 'm4', speed: 150, pitch: 40 },
  { lang: 'hi', variant: 'm2', speed: 175, pitch: 50 },
  { lang: 'en', variant: 'f4', speed: 180, pitch: 65 },
  { lang: 'hi', variant: 'f2', speed: 155, pitch: 60 },
  { lang: 'en', variant: 'm7', speed: 165, pitch: 30 },
  { lang: 'hi', variant: 'm1', speed: 145, pitch: 40 },
];

export const BACKGROUND_TEXT = {
  en: [
    'the doctor will see you in a few minutes please take a seat',
    'did you bring the old reports with you',
    'my son has had a fever since last night',
    'which floor is the x ray department on',
    'please fill in this form and sign at the bottom',
    'the pharmacy closes at nine today',
    'can you tell me where the billing counter is',
    'she said the results will come tomorrow morning',
  ],
  hi: [
    'आप थोड़ी देर बैठ जाइए डॉक्टर अभी आएंगे',
    'मेरी रिपोर्ट कब तक मिलेगी',
    'बच्चे को कल रात से बुखार है',
    'दवाई की दुकान कहाँ पर है',
    'यह फॉर्म भरकर नीचे साइन कर दीजिए',
    'अगला नंबर किसका है',
  ],
};
