// npm run noise:lab -- --wavs
// Writes caller-side WAVs for synthetic test calls (scripts/noisy-call-test.sh → simulate-call):
// the lab's synthetic caller voice mixed with the hospital bed at a set SNR, on a fixed timeline
// (the file can't hear the agent: it leaves gaps where the agent is expected to talk).
// Output: test/noise-lab/report/wavs/<name>.wav, 16 kHz mono 16-bit. Synthetic audio only.

import { it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SR, rms } from './dsp';
import { makeBed } from './noise';
import { CALLER_EN, hasEspeak, speak } from './speech';

const OUT = join(dirname(fileURLToPath(import.meta.url)), 'report', 'wavs');

/** [seconds into the call, caller line]. The agent's greeting fills roughly the first 5 s. */
type Line = [number, string];
const CALLS: { name: string; snrDb: number; seconds: number; lines: Line[] }[] = [
  { name: 'quiet-booking', snrDb: 25, seconds: 40, lines: [[5, 'I would like to book a cleaning.'], [16, 'Next Friday at eleven in the morning.'], [27, 'My name is Priya Sharma.']] },
  { name: 'babble-booking', snrDb: 5, seconds: 40, lines: [[5, 'I would like to book a cleaning.'], [16, 'Next Friday at eleven in the morning.'], [27, 'My name is Priya Sharma.']] },
  // Backchannels while the agent answers: they must not stop it.
  { name: 'babble-backchannel', snrDb: 5, seconds: 30, lines: [[5, 'What are your opening hours on Saturday?'], [10.5, 'Mm hmm.'], [12.5, 'Okay.'], [20, 'Thank you.']] },
  // A 1.2 s mid-thought pause: the agent must not reply into it.
  { name: 'babble-pause', snrDb: 5, seconds: 25, lines: [[5, 'I would like to book an appointment for'], [-1.2, 'a cleaning next Friday.']] },
  // A real interruption about 2 s into the agent's answer: it should stop within 300 ms.
  { name: 'babble-interrupt', snrDb: 5, seconds: 30, lines: [[5, 'Do you have any appointments next week?'], [10, 'Sorry, actually, can we do Saturday instead?']] },
];

function wav16(x: Float32Array): Buffer {
  const b = Buffer.alloc(44 + x.length * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + x.length * 2, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(SR, 24); b.writeUInt32LE(SR * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(x.length * 2, 40);
  for (let i = 0; i < x.length; i++) b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, x[i]!)) * 32767), 44 + i * 2);
  return b;
}

it.skipIf(!hasEspeak() || process.env.NOISE_LAB_WAVS !== '1')('call wavs', () => {
  mkdirSync(OUT, { recursive: true });
  for (const [k, c] of CALLS.entries()) {
    const caller = new Float32Array(c.seconds * SR);
    let prevEnd = 0, voiced = 0, energy = 0;
    for (const [at, text] of c.lines) {
      const clip = speak(text, CALLER_EN);
      const s0 = Math.round((at < 0 ? prevEnd - at : at) * SR);   // negative: this long after the previous line
      caller.set(clip.audio.subarray(0, Math.max(0, caller.length - s0)), s0);
      const w0 = clip.words[0]?.start ?? 0, w1 = clip.words.at(-1)?.end ?? clip.audio.length / SR;
      const r = rms(clip.audio, Math.round(w0 * SR), Math.round(w1 * SR));
      energy += r * r * (w1 - w0); voiced += w1 - w0;
      prevEnd = (s0 + Math.round(w1 * SR)) / SR;
    }
    const speechRms = Math.sqrt(energy / voiced);
    const bed = makeBed('hospital', c.seconds, 1000 + k);
    const gain = speechRms / 10 ** (c.snrDb / 20) / 0.1;           // beds are RMS 0.1
    const mix = new Float32Array(caller.length);
    for (let i = 0; i < mix.length; i++) mix[i] = caller[i]! + gain * (bed.audio[i] ?? 0);
    writeFileSync(join(OUT, `${c.name}.wav`), wav16(mix));
    console.log(`[noise:lab --wavs] ${c.name}.wav: ${c.seconds} s, hospital ${c.snrDb} dB`);
  }
});
