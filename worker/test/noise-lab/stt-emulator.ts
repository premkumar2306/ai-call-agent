// Noise-aware STT emulators: Deepgram nova-3 (streaming, interims, SpeechStarted, endpointing,
// UtteranceEnd) and Sarvam Saaras (own VAD, one final transcript per utterance). They speak the
// providers' WebSocket messages to the *real* adapters in src/durable-objects/stt-*.ts.
//
// Words are not recognised from the waveform (there is no STT here): each word's outcome is drawn
// from its local SNR, measured on the actual mixed stems of the call, with the parameters below.
// Calibration (docs/architecture/turn-taking.md, "Noise lab"): the parameters reproduce the shapes
// seen in production barge decisions (one-word fragments while the agent talks, 2–3-word echo,
// backchannels, the low-confidence drop at 0.5) and the latencies (first word ~0.4–0.6 s after
// onset, t_final ~0.4 s at 250 ms endpointing). They are a model, not a measurement: the lab reports
// every result at 0.5× and 2× the spurious-word rates to show which conclusions depend on them.

import type { Sim, Scheduled } from './sim';
import type { Clip } from './speech';
import { db, rng } from './dsp';

export interface EmuParams {
  /** Word error: P(error) = 1 / (1 + exp((snr - errMidDb) / errSlopeDb)). */
  errMidDb: number;
  errSlopeDb: number;
  /** Share of word errors that are deletions (the rest are wrong words, at wrongConf × confidence). */
  deleteShare: number;
  wrongConf: number;
  /** Caller word confidence: confTop - confSlope * max(0, 25 - snr), ± confJitter. */
  confTop: number;
  confSlope: number;
  confJitter: number;
  /** Background talker word heard: sigmoid((TMR - tmrMidDb) / 2) * spuriousScale. */
  tmrMidDb: number;
  spuriousScale: number;
  /** Agent echo heard: sigmoid((echoSNR - echoMidDb) / 2.5) * echoScale. */
  echoMidDb: number;
  echoScale: number;
  /** Non-speech transients: P(SpeechStarted) and P(one hallucinated word). */
  transientVad: number;
  transientWord: number;
  /** Word visible this long after it ends, plus an exponential delay with mean latencyJitterMs. */
  latencyMs: number;
  latencyJitterMs: number;
  /** Deepgram: the endpoint final (and UtteranceEnd) arrives this much later than silence alone predicts. */
  endpointLagMs: number;
  /** Deepgram: UtteranceEnd comes a further exponential delay (mean this) after its 1 s word gap. */
  utteranceEndJitterMs: number;
  /** Deepgram on a speech-like bed: P(no speech_final, UtteranceEnd closes) = sigmoid((vadBusyMidDb - SNR) / vadBusySlopeDb). */
  vadBusyMidDb: number;
  vadBusySlopeDb: number;
  /** Speaker labels (diarize=true): share of words given a wrong speaker. Real 8 kHz diarization accuracy is unmeasured. */
  diarErr: number;
}

/** Fitted to the real Deepgram nova-3 run (calibration-real.json, hospital babble 5 and 20 dB): see
 *  docs/architecture/turn-taking.md, "Calibration". The pre-fit values are noted there. */
export const DEFAULT_EMU: EmuParams = {
  errMidDb: -0.5, errSlopeDb: 2.5, deleteShare: 0.8, wrongConf: 0.85,
  confTop: 1, confSlope: 0.0008, confJitter: 0.01,
  tmrMidDb: 3, spuriousScale: 0.02,
  echoMidDb: 8, echoScale: 0.02,
  transientVad: 0.5, transientWord: 0.02,
  latencyMs: 110, latencyJitterMs: 300,
  endpointLagMs: 1500, utteranceEndJitterMs: 250, vadBusyMidDb: 13.2, vadBusySlopeDb: 5.4,
  diarErr: 0.1,
};

const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));
/** Deepgram's processing time for a Finalize (assumed; not measured). */
const FINALIZE_MS = 80;
const clamp = (x: number, a: number, b: number) => Math.max(a, Math.min(b, x));
const WRONG = ['the', 'a', 'and', 'to', 'it', 'that', 'in', 'is', 'you', 'on'];
const HALLUC = ['uh', 'hey', 'the', 'yeah', 'no', 'oh', 'hi', 'hmm', 'okay'];

interface Token { w: string; start: number; end: number; conf: number; src: 'caller' | 'noise' | 'echo' | 'halluc'; visibleAt: number; /** Who said it: 0 the caller, 1 the person beside them, 2–4 background talkers, 5 the agent's echo. */ spk: number }

/** A fake WebSocket the adapters accept: addEventListener('message'|'close'|'error'), send, close. */
class FakeWs {
  private listeners: Record<string, ((e: any) => void)[]> = {};
  sent: unknown[] = [];
  closed = false;
  accept() {}
  addEventListener(type: string, fn: (e: any) => void) { (this.listeners[type] ??= []).push(fn); }
  send(d: unknown) { this.sent.push(d); this.onSend?.(d); }
  onSend?: (d: unknown) => void;
  close() { this.closed = true; }
  emit(msg: unknown) { if (!this.closed) for (const fn of this.listeners.message ?? []) fn({ data: JSON.stringify(msg) }); }
}

export abstract class Emulator {
  protected p: EmuParams;
  protected ws = new FakeWs();
  protected r: () => number;
  /** Candidate tokens, decided at their start, revealed after their end. */
  protected tokens: Token[] = [];
  protected vadStarts: number[] = [];
  private echoWords: { w: string; start: number; end: number }[] = [];

  constructor(protected sim: Sim, p: Partial<EmuParams>) {
    this.p = { ...DEFAULT_EMU, ...p };
    this.r = rng(sim.cfg.seed * 31 + 7);
    this.ws.onSend = (d) => this.onClientMessage(d);
    // Background speech and transients from the bed, shifted to call time.
    const off = sim.cfg.bedOffset, len = sim.script.seconds;
    const nDb = sim.noiseDb;
    for (const w of sim.cfg.bed.words) {
      const s = w.start - off, e = w.end - off;
      if (s < 0 || e > len) continue;
      if (nDb + w.relDb < -50) continue;   // too quiet to transcribe
      const rest = w.relDb < -0.1 ? db(Math.sqrt(Math.max(1e-6, 1 - 10 ** (w.relDb / 10)))) : -10;
      const tmr = w.relDb - rest;
      if (this.r() < sigmoid((tmr - this.p.tmrMidDb) / 2) * this.p.spuriousScale) {
        this.tokens.push({ w: w.w, start: s, end: e, conf: clamp(0.3 + 0.4 * sigmoid(tmr / 3) + (this.r() - 0.5) * 0.15, 0.05, 0.95), src: 'noise', visibleAt: e + this.lat(), spk: 2 + Math.floor(this.r() * 3) });
      }
    }
    if (nDb > -45) for (const t of sim.cfg.bed.transients) {
      const s = t.start - off;
      if (s < 0 || s > len) continue;
      if (this.r() < this.p.transientVad) this.vadStarts.push(s + 0.08);
      if (this.r() < this.p.transientWord * this.p.spuriousScale) {
        const e = Math.min(t.end - off, s + 0.35);
        this.tokens.push({ w: HALLUC[Math.floor(this.r() * HALLUC.length)]!, start: s, end: e, conf: 0.25 + this.r() * 0.35, src: 'halluc', visibleAt: e + this.lat(), spk: Math.floor(this.r() * 6) });
      }
    }
  }

  protected lat(): number { return (this.p.latencyMs - this.p.latencyJitterMs * Math.log(1 - this.r() * 0.999)) / 1000; }

  socket(url: string): FakeWs { this.onOpen(url); return this.ws; }
  protected onOpen(_url: string) {}
  protected onClientMessage(_d: unknown) {}

  /** Local SNR (dB) of [start, end) s: the utterance's own energy vs everything else. */
  protected snr(start: number, end: number, which: 'caller' | 'echo'): number {
    const a = Math.floor(start * 50), b = Math.max(a + 1, Math.ceil(end * 50));
    let s = 0, n = 0;
    for (let k = a; k < b; k++) {
      const c = this.sim.callerE[k] ?? 0, i = this.sim.interfE[k] ?? 0, e = this.sim.echoE[k] ?? 0;
      if (which === 'caller') { s += c; n += i + e; } else { s += e; n += i + c; }
    }
    return 10 * Math.log10((s + 1e-12) / (n + 1e-12));
  }

  addUtterance(u: Scheduled) {
    this.vadStarts.push(u.start + 0.12 + 0.05);   // VAD fires on any voice near the phone
    for (const w of u.clip.words) this.pendingCaller.push({ w: w.w, start: u.start + w.start, end: u.start + w.end, spk: u.label === 'other_person' ? 1 : 0 });
  }
  protected callerTalking(t: number): boolean { return this.pendingCaller.some(w => w.start < t); }
  /** English-only recognition renders Hindi background speech as short English words. */
  protected englishOnly = false;
  /** Caller words whose outcome is drawn once their audio has been mixed (their SNR is known then). */
  private pendingCaller: { w: string; start: number; end: number; spk: number }[] = [];

  agentSpeaks(clip: Clip, at: number, _gain: number) { this.agentResumes(clip, 0, at, _gain); }
  agentResumes(clip: Clip, fromSample: number, at: number, _gain: number) {
    const from = fromSample / 16000;
    this.echoWords = clip.words.filter(w => w.start >= from).map(w => ({ w: w.w, start: at + w.start - from, end: at + w.end - from }));
  }
  agentStops(at: number) { this.echoWords = this.echoWords.filter(w => w.end <= at); }

  /** Decides caller and echo words whose audio has fully played by `t` (s). */
  protected decide(t: number) {
    this.pendingCaller = this.pendingCaller.filter(w => {
      if (w.end > t) return true;
      const snr = this.snr(w.start, w.end, 'caller');
      const pErr = 1 / (1 + Math.exp((snr - this.p.errMidDb) / this.p.errSlopeDb));
      const conf = clamp(this.p.confTop - this.p.confSlope * Math.max(0, 25 - snr) + (this.r() - 0.5) * 2 * this.p.confJitter, 0.05, 0.99);
      const u = this.r();
      if (u < pErr * this.p.deleteShare) return false;                         // deleted
      const wrong = u < pErr;
      this.tokens.push({ w: wrong ? WRONG[Math.floor(this.r() * WRONG.length)]! : w.w, start: w.start, end: w.end, conf: wrong ? conf * this.p.wrongConf : conf, src: 'caller', visibleAt: t + this.lat(), spk: w.spk });
      return false;
    });
    this.echoWords = this.echoWords.filter(w => {
      if (w.end > t) return true;
      const s = this.snr(w.start, w.end, 'echo');
      if (this.r() < sigmoid((s - this.p.echoMidDb) / 2.5) * this.p.echoScale) {
        this.tokens.push({ w: w.w.replace(/[.,?!]/g, ''), start: w.start, end: w.end, conf: 0.55 + this.r() * 0.3, src: 'echo', visibleAt: t + this.lat(), spk: 5 });
      }
      return false;
    });
    // A noise word under the caller's own speech is masked by it.
    this.tokens = this.tokens.filter(k => k.src === 'caller' || k.src === 'echo' || !this.sim.utts.some(u => u.label !== 'other_person' && k.start < u.end && k.end > u.start));
  }

  abstract tick(t: number, frame?: Uint8Array): void;
}

// ── Deepgram nova-3 ─────────────────────────────────────────────────────────

export class DeepgramEmulator extends Emulator {
  private endpointing = 0.25;
  private flushFinalize = false;
  private open?: { start: number; toks: Token[]; lastText: string; isFinalSent: boolean; lastEnd: number; finalDueAt?: number };
  private shown = new Set<Token>();
  private utteranceEndAt = -1;
  private vadSent = new Set<number>();

  private diarize = false;
  /** Its own random stream: labels must not shift the rest of the call, so runs with and without them are the same call. */
  private rd = rng(this.sim.cfg.seed * 131 + 11);
  /** Words as Deepgram sends them with diarize=true: a speaker per word, wrong for a share diarErr of them. */
  private words(toks: Token[]) {
    if (!this.diarize) return undefined;
    return toks.map(k => ({ word: k.w, start: k.start, end: k.end, confidence: k.conf, speaker: this.rd() < this.p.diarErr ? (k.spk + 1 + Math.floor(this.rd() * 5)) % 6 : k.spk }));
  }

  protected onOpen(url: string) {
    const q = new URL(url).searchParams;
    this.diarize = q.get('diarize') === 'true';
    this.endpointing = Number(q.get('endpointing') ?? 250) / 1000;
    if (q.get('language') === 'en') for (const k of this.tokens) if (k.src !== 'caller' && /[^\x00-\x7f]/.test(k.w)) k.w = WRONG[Math.floor(this.r() * WRONG.length)]!;
  }

  protected onClientMessage(d: unknown) {
    if (typeof d !== 'string') return;
    const m = JSON.parse(d);
    // Deepgram's Finalize flushes all audio received so far: every word already spoken is transcribed,
    // whatever its usual reveal delay, and the final comes back after a short processing time.
    if (m.type === 'Finalize') this.finalizeAt = this.now + FINALIZE_MS / 1000;
  }
  private now = 0;
  private finalizeAt = -1;

  /** Deepgram's VAD treats loud background speech as speech: its silence-based endpoint doesn't come. Drawn per utterance. */
  private vadBusy = false;
  private drawVadBusy() { this.vadBusy = this.sim.cfg.bed.speechy && this.r() < sigmoid((this.p.vadBusyMidDb - this.sim.cfg.snrDb) / this.p.vadBusySlopeDb); }

  private text(toks: Token[]) { return [...toks].sort((a, b) => a.start - b.start).map(k => k.w).join(' '); }   // spoken order
  private conf(toks: Token[]) { return toks.reduce((s, k) => s + k.conf, 0) / Math.max(1, toks.length); }

  private finalMsg(speechFinal: boolean, fromFinalize = false) {
    const o = this.open!;
    const toks = o.toks;
    this.ws.emit({
      type: 'Results', is_final: true, speech_final: speechFinal, ...(fromFinalize ? { from_finalize: true } : {}),
      start: o.start, duration: Math.max(0.02, o.lastEnd - o.start),
      channel: { alternatives: [{ transcript: this.text(toks), confidence: this.conf(toks), ...(this.diarize ? { words: this.words(toks) } : {}) }] },
    });
    o.isFinalSent = true;
  }

  tick(t: number) {
    this.now = t;
    this.decide(t);
    if (this.finalizeAt >= 0 && t >= this.finalizeAt) {
      this.finalizeAt = -1;
      for (const k of this.tokens) if (!this.shown.has(k) && k.end <= t - FINALIZE_MS / 1000) k.visibleAt = Math.min(k.visibleAt, t);
      this.flushFinalize = true;
    }
    for (const v of this.vadStarts) if (v <= t && !this.vadSent.has(v)) {
      this.vadSent.add(v);
      if (!this.open) this.ws.emit({ type: 'SpeechStarted', timestamp: v });
    }
    const visible = this.tokens.filter(k => k.visibleAt <= t && !this.shown.has(k)).sort((a, b) => a.start - b.start);
    for (const k of visible) {
      if (this.open?.finalDueAt !== undefined && !this.open.isFinalSent) break;   // endpointed, final still in flight
      this.shown.add(k);
      if (!this.open || this.open.isFinalSent) {
        this.open = { start: k.start, toks: [], lastText: '', isFinalSent: false, lastEnd: k.end };
        this.utteranceEndAt = -1;
        this.drawVadBusy();
      }
      this.open.toks.push(k);
      this.open.lastEnd = Math.max(this.open.lastEnd, k.end);
    }
    const o = this.open;
    if (this.flushFinalize) { this.flushFinalize = false; if (o && !o.isFinalSent && o.toks.length) { this.finalMsg(false, true); return; } }
    if (!o) return;
    if (visible.length && !o.isFinalSent) {
      const text = this.text(o.toks);
      if (text !== o.lastText) {
        o.lastText = text;
        this.ws.emit({ type: 'Results', is_final: false, speech_final: false, start: o.start, duration: Math.max(0.02, t - this.p.latencyMs / 1000 - o.start), channel: { alternatives: [{ transcript: text, confidence: this.conf(o.toks), ...(this.diarize ? { words: this.words(o.toks) } : {}) }] } });
      }
    }
    // Endpointing: nothing new for `endpointing` after the last word (and none still to be revealed).
    // Deepgram's own VAD still hears the caller mid-word: no endpoint while a caller word is under way.
    const pending = this.tokens.some(k => !this.shown.has(k) && k.start < t) || this.callerTalking(t);
    // The endpoint is decided on silence, then delivered endpointLagMs later.
    const lag = this.p.endpointLagMs / 1000;
    if (!o.isFinalSent && o.finalDueAt === undefined && !pending && t >= o.lastEnd + this.endpointing + 0.05) o.finalDueAt = t + lag;
    if (!o.isFinalSent && o.finalDueAt !== undefined && t >= o.finalDueAt) {
      this.finalMsg(!this.vadBusy);
      if (this.vadBusy) this.utteranceEndAt = o.lastEnd + 1.0 + 0.05 + lag - this.p.utteranceEndJitterMs / 1000 * Math.log(1 - this.r() * 0.999);
      else this.open = undefined;
    }
    if (this.utteranceEndAt > 0 && t >= this.utteranceEndAt) {
      this.utteranceEndAt = -1;
      this.ws.emit({ type: 'UtteranceEnd', last_word_end: o.lastEnd });
      this.open = undefined;
    }
  }
}

// ── Sarvam Saaras ───────────────────────────────────────────────────────────
// Its own (neural) VAD: START_SPEECH when voice is heard (caller, or background speech / echo that
// would be transcribed), END_SPEECH 500 ms after it stops, then one transcript ~900 ms later
// (production t_final p50 933 ms). No interims, no confidence.

export class SarvamEmulator extends Emulator {
  private segStart = -1;
  private lastVoice = -1;
  private queue: { at: number; text: string }[] = [];
  private vadIdx = 0;

  tick(t: number) {
    this.decide(t);
    const voiced = this.callerTalking(t) || this.tokens.some(k => k.start <= t && k.end >= t - 0.02);
    const vad = this.vadStarts.some(v => v <= t && v > t - 0.04);
    if (voiced || vad) {
      if (this.segStart < 0) { this.segStart = t; this.ws.emit({ type: 'events', data: { signal_type: 'START_SPEECH' } }); }
      this.lastVoice = t;
    } else if (this.segStart >= 0 && t - this.lastVoice >= 0.5) {
      this.ws.emit({ type: 'events', data: { signal_type: 'END_SPEECH' } });
      const a = this.segStart, b = this.lastVoice;
      const toks = this.tokens.filter(k => (k.start + k.end) / 2 >= a - 0.3 && (k.start + k.end) / 2 <= b + 0.1).sort((x, y) => x.start - y.start);
      this.tokens = this.tokens.filter(k => !toks.includes(k));
      this.queue.push({ at: t + 0.9, text: toks.map(k => k.w).join(' ') });
      this.segStart = -1;
    }
    void this.vadIdx;
    while (this.queue.length && this.queue[0]!.at <= t) this.ws.emit({ type: 'data', data: { transcript: this.queue.shift()!.text } });
  }
}
