// Numbers-only record of what the STT sent during a run (word counts, confidences, timing; never the
// words), and the calibration statistics computed from it against the run's ground truth. The same tap
// runs on the emulator and on the real provider (--real), so the two can be compared side by side.

import type { Scheduled } from './sim';

export interface TapEvent { t: number; kind: 'interim' | 'final' | 'speech_final' | 'utterance_end' | 'vad' | 'sarvam_final'; words: number; conf?: number; start?: number; dur?: number }

export class SttTap {
  events: TapEvent[] = [];
  constructor(private now: () => number) {}

  wrap<T extends { addEventListener(type: string, fn: (e: any) => void): void }>(ws: T): T {
    const add = ws.addEventListener.bind(ws);
    let tapped = false;
    ws.addEventListener = (type: string, fn: (e: any) => void) => {
      if (type === 'message' && !tapped) { tapped = true; add('message', (e: any) => this.record(e.data)); }
      add(type, fn);
    };
    return ws;
  }

  private record(data: unknown) {
    if (typeof data !== 'string') return;
    let m: any;
    try { m = JSON.parse(data); } catch { return; }
    const t = this.now() / 1000;
    const wc = (s: unknown) => String(s ?? '').trim().split(/\s+/).filter(Boolean).length;
    if (m.type === 'Results') {
      const alt = m.channel?.alternatives?.[0];
      const n = wc(alt?.transcript);
      if (!n && !m.speech_final) return;
      this.events.push({ t, kind: m.speech_final ? 'speech_final' : m.is_final ? 'final' : 'interim', words: n, conf: alt?.confidence, start: m.start, dur: m.duration });
    } else if (m.type === 'UtteranceEnd') this.events.push({ t, kind: 'utterance_end', words: 0 });
    else if (m.type === 'SpeechStarted') this.events.push({ t, kind: 'vad', words: 0 });
    else if (m.type === 'TurnInfo') {
      const n = wc(m.transcript);
      if (m.event === 'EndOfTurn') this.events.push({ t, kind: 'speech_final', words: n });
      else if (n) this.events.push({ t, kind: 'interim', words: n });
    } else if (m.type === 'data') this.events.push({ t, kind: 'sarvam_final', words: wc(m.data?.transcript) });
  }
}

export interface CalibrationSample {
  /** Seconds of audio with no caller voice at all. */
  quietS: number;
  /** Words in finals (or Sarvam transcripts) that overlap no caller voice: noise, other people, echo. */
  spuriousWords: number;
  spuriousConf: number[];
  /** Directed caller speech: words spoken vs words in finals overlapping it. */
  truthWords: number;
  heardWords: number;
  callerConf: number[];
  /** Onset of directed speech → first interim overlapping it, ms. */
  firstInterimMs: number[];
  /** Voiced end → the final that closed it, ms; and whether speech_final (not UtteranceEnd) closed it. */
  endpointMs: number[];
  speechFinal: number;
  utteranceEnd: number;
}

export function calibrate(tap: SttTap, utts: Scheduled[], seconds: number): CalibrationSample {
  const voiced = utts.map(u => [u.start + (u.clip.words[0]?.start ?? 0), u.vEnd] as const);
  const overlaps = (a: number, b: number) => voiced.some(([s, e]) => a < e + 0.15 && b > s - 0.15);
  let callerS = 0;
  for (const [s, e] of voiced) callerS += Math.max(0, e - s);
  const s: CalibrationSample = { quietS: Math.max(0, seconds - callerS), spuriousWords: 0, spuriousConf: [], truthWords: 0, heardWords: 0, callerConf: [], firstInterimMs: [], endpointMs: [], speechFinal: 0, utteranceEnd: 0 };
  const finals = tap.events.filter(e => (e.kind === 'final' || e.kind === 'speech_final') && e.start !== undefined && e.words);
  for (const f of finals) {
    const a = f.start!, b = f.start! + (f.dur ?? 0);
    if (!overlaps(a, b)) { s.spuriousWords += f.words; if (f.conf !== undefined) s.spuriousConf.push(f.conf); }
  }
  for (const u of utts.filter(x => x.label === 'directed' || x.label === 'opener')) {
    const on = u.start + (u.clip.words[0]?.start ?? 0);
    s.truthWords += u.clip.words.length;
    const mine = finals.filter(f => f.start! < u.vEnd + 0.15 && f.start! + (f.dur ?? 0) > on - 0.15);
    s.heardWords += mine.reduce((n, f) => n + f.words, 0);
    for (const f of mine) if (f.conf !== undefined) s.callerConf.push(f.conf);
    const first = tap.events.find(e => e.kind === 'interim' && e.t >= on && e.t < u.vEnd + 2);
    if (first) s.firstInterimMs.push(Math.round((first.t - on) * 1000));
    const close = tap.events.find(e => (e.kind === 'speech_final' || e.kind === 'utterance_end' || e.kind === 'sarvam_final') && e.t >= u.vEnd);
    if (close) {
      s.endpointMs.push(Math.round((close.t - u.vEnd) * 1000));
      if (close.kind === 'utterance_end') s.utteranceEnd++; else s.speechFinal++;
    }
  }
  return s;
}

export function summarise(xs: CalibrationSample[]) {
  const all = <K extends keyof CalibrationSample>(k: K) => xs.flatMap(x => x[k] as unknown as number[]);
  const sum = (k: keyof CalibrationSample) => xs.reduce((n, x) => n + (x[k] as number), 0);
  const p = (a: number[], q: number) => { if (!a.length) return null; const b = [...a].sort((m, n) => m - n); return Math.round(100 * b[Math.min(b.length - 1, Math.floor(q * b.length))]!) / 100; };
  const quietMin = sum('quietS') / 60;
  return {
    runs: xs.length,
    spuriousWordsPerQuietMin: quietMin ? Math.round(10 * sum('spuriousWords') / quietMin) / 10 : null,
    spuriousConfP50: p(all('spuriousConf'), 0.5),
    callerWordRecall: sum('truthWords') ? Math.round(100 * sum('heardWords') / sum('truthWords')) / 100 : null,
    callerConfP10: p(all('callerConf'), 0.1), callerConfP50: p(all('callerConf'), 0.5),
    firstInterimMsP50: p(all('firstInterimMs'), 0.5), firstInterimMsP90: p(all('firstInterimMs'), 0.9),
    endpointMsP50: p(all('endpointMs'), 0.5), endpointMsP90: p(all('endpointMs'), 0.9),
    speechFinalShare: sum('speechFinal') + sum('utteranceEnd') ? Math.round(100 * sum('speechFinal') / (sum('speechFinal') + sum('utteranceEnd'))) / 100 : null,
  };
}
