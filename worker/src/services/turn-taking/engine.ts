// TurnTakingEngine: one place that decides whether the caller is speaking, finished or interrupting.
// Design: docs/architecture/turn-taking.md. One instance per call; no I/O and no timers: CallRelay (or
// the noise lab) feeds it the caller's audio frames and the STT's words, and it calls back into the host.
//
//   line model    200 ms power average of the inbound audio vs the line's own history (median = noise,
//                 99th percentile = the noise's loud tail), kept separately for "agent playing" (which
//                 includes our echo) and "agent quiet"; the caller's own speech level, learned per call.
//   interruption  acoustic onset → pause (≤ 300 ms); words confirm → stop; otherwise resume.
//                 A word-only path covers lines where the acoustics can't decide (bursty noise, Sarvam).
//   end of turn   one judge: complete 150 ms, ambiguous 450 ms, incomplete 1200 ms; longer when the line
//                 is noisy or the business is patient; held while the caller is still audibly talking.

import { mulawToLinear } from '../../durable-objects/audio';
import { STOP_WORDS, isBackchannelLow, isDiscourseOnly, isEchoOf, looksIncomplete, type EndInfo } from '../../durable-objects/stt-deepgram';
import { type InterruptionLevel, type VoiceLanguage } from '../voice-language';

export interface EngineHost {
  /** Thinking or audible (CallRelay's agentActive). */
  agentBusy(): boolean;
  /** Reply audio is on the line now (not paused, not finished). */
  agentPlaying(): boolean;
  /** ms of this reply's audio the caller has heard so far (0 before the first audio). */
  audioPlayedMs(): number;
  /** What the assistant said in the last ~20 s, for echo detection. */
  spokenRecently(): string;
  /** When our audio last stopped playing (ms, host clock). */
  lastAudioEndAt(): number;
  /** The part of the reply already heard asked the caller something. */
  heardAsked(): boolean;
  /** Stop the audio for now, keeping the position. False if there is nothing to pause. */
  pause(): boolean;
  /** Carry on from the last word boundary before the pause. */
  resume(): void;
  /** Stop the reply for good (an interruption, or the caller wasn't finished). */
  stop(cause: string, heard?: string): void;
  /** The caller's turn is complete. */
  commit(text: string, end?: EndInfo): void;
}

export interface EngineOptions {
  lang: VoiceLanguage;
  level?: InterruptionLevel;
  /** Business asked for patient turn-taking: longer holds. */
  patient?: boolean;
  now: () => number;
}

/** Per-turn numbers for the timeline (no words). */
export interface EngineTurnStats { pauses: number; resumes: number; confirms: number; yieldMs?: number; snrDb?: number; noiseDb?: number }

export type Verdict = 'complete' | 'ambiguous' | 'incomplete';

export const HOLD_MS: Record<Verdict, number> = { complete: 150, ambiguous: 450, incomplete: 1200 };
/** Added to non-complete holds on a noisy line, and for patient businesses. */
const NOISY_EXTRA_MS = 300;
const PATIENT_EXTRA_MS = 200;
/**
 * Onset thresholds, in one place (the noise lab sweeps them): above the noise median by `margin` (per
 * interruption sensitivity) and above the noise's own loud tail (`tailPct` percentile + `tailMargin`), so
 * the false-alarm rate is bounded by the line's own history.
 */
export const ONSET = {
  margin: { low: 7, normal: 6, high: 4 } as Record<InterruptionLevel, number>,
  tailPct: 0.97,
  tailMargin: 1,
};
/** Directed speech is at most this far below the caller's own level (someone beside them is quieter). */
const DIRECTED_GATE_DB = 6;
/** To take the floor, the voice's typical level (p75 over the segment) must be within this of the caller's. */
const CONFIRM_GATE_DB = 3;
/** A 20 ms frame this far above the noise median is voice (someone's). */
const VOICE_DB = 5;
/** No pause in the first moments of a reply's audio. */
const MIN_AUDIO_MS = 400;
/** Resume when the voice has been gone this long (and the pause is at least PAUSE_MIN_MS old). */
const VOICE_GONE_MS = 300;
const PAUSE_MIN_MS = 500;
/** Give up waiting for words after this long; longer while words are still coming. */
const PAUSE_MAX_MS = 1500;
const PAUSE_MAX_WORDS_MS = 2500;
/** No new pause this soon after a resume. */
const REFRACTORY_MS = 400;
/** Word-only interruption (no pause first): words and acoustic voiced time needed. */
const WORD_ONLY_VOICED_MS = 350;
/** Echo can still arrive this long after our audio stopped. */
const ECHO_TAIL_MS = 1500;
/** A held turn waits at most this much longer while the caller is still audible. */
const MAX_EXTENSION_MS = 1500;
/** How long after an interim its final can still arrive (Deepgram's UtteranceEnd is 1 s). */
const FINAL_WAIT_MS = 1300;
const HISTORY = 400;   // 8 s of 20 ms frames
const WARMUP = 25;     // 0.5 s

const FRAME = 160;     // 20 ms of 8 kHz μ-law

/** The judge: is this utterance a finished turn? */
export function judgeTurn(text: string, lang: VoiceLanguage, ctx: { agentAsked: boolean; signal?: string }): Verdict {
  const t = text.trim();
  if (!t) return 'incomplete';
  // A dangling word ("…for my") or a trailing "…": the caller is drawing breath. (English without closing
  // punctuation also reads as unfinished, except a number: "my number is 98450 12345".)
  if (looksIncomplete(t, lang) && !(lang === 'en' && /\d$/.test(t))) return 'incomplete';
  if (/[?？]["')]?$/.test(t)) return 'complete';
  if (ctx.signal?.startsWith('flux_')) return 'complete';   // Flux's end-of-turn model already judged it
  // A short answer to what we just asked ("Priya Sharma.", "Friday at eleven.", "Yes.").
  if (ctx.agentAsked && t.split(/\s+/).length <= 6) return 'complete';
  return 'ambiguous';
}

/** Lowest-energy 20 ms frame in the `windowMs` before `offsetMs`: where a word most likely ended. */
export function wordBoundaryMs(levelsDb: number[], offsetMs: number, windowMs = 300): number {
  const end = Math.min(levelsDb.length, Math.floor(offsetMs / 20));
  const start = Math.max(0, end - Math.floor(windowMs / 20));
  if (end - start < 2) return Math.max(0, start * 20);
  let best = start;
  for (let i = start; i < end; i++) if (levelsDb[i]! < levelsDb[best]!) best = i;
  return best * 20;
}

/** 20 ms frame levels (dBFS) of μ-law audio. */
export function mulawLevels(bytes: Uint8Array): number[] {
  const out: number[] = [];
  for (let o = 0; o + FRAME <= bytes.length; o += FRAME) out.push(frameDb(bytes, o));
  return out;
}

/** `db` with `noiseDb` of noise power taken out. */
function cleanDb(db: number, noiseDb: number): number {
  return 10 * Math.log10(Math.max(1e-12, 10 ** (db / 10) - 10 ** (noiseDb / 10)));
}

function frameDb(b: Uint8Array, o = 0, n = FRAME): number {
  let s = 0;
  for (let i = o; i < o + n; i++) { const v = mulawToLinear(b[i]!); s += v * v; }
  return 10 * Math.log10(s / n / (32768 * 32768) + 1e-10);
}

class History {
  private xs: number[] = [];
  med = NaN;
  tail = NaN;
  push(v: number) {
    this.xs.push(v);
    if (this.xs.length > HISTORY) this.xs.shift();
    if (this.xs.length >= WARMUP && this.xs.length % 5 === 0) {
      const s = [...this.xs].sort((a, b) => a - b);
      this.med = s[Math.floor(s.length / 2)]!;
      this.tail = s[Math.floor(s.length * ONSET.tailPct)]!;
    }
  }
  get ready() { return !Number.isNaN(this.med); }
}

const join = (a: string, b: string) => [a, b].filter(Boolean).join(' ');
/** Short words noise turns into and that carry no intent on their own ("the yes" is a "yes"). */
const FILLER = new Set(['the', 'a', 'an', 'uh', 'um', 'umm', 'er', 'oh', 'ah', 'hmm', 'mm', 'and', 'so', 'it', 'to']);
const tokens = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean).filter(w => !FILLER.has(w));
/** A final this unsure is only a turn if the line also heard the caller talking. */
const UNSURE_CONF = 0.6;
const UNSURE_NEEDS_DIRECTED_MS = 300;

export class TurnTakingEngine {
  private readonly level: InterruptionLevel;
  private carry = new Uint8Array(0);
  private pw: number[] = [];
  private quiet = new History();
  private playing = new History();
  private recentVoiced: number[] = [];
  private lastVoicedAt = -1e9;
  private voicedRun = 0;          // ms of directed voice without a 300 ms gap
  private voicedSince = -1e9;     // first directed frame of the current run
  private lastDirectedAt = -1e9;
  private voiceLevels: { t: number; avg: number; near: boolean }[] = [];   // voice frames, last 3 s
  private lastCommitAt = -1e9;
  // caller speech level, learned from their turns
  private callerLevel = NaN;
  private callerSamples: number[] = [];
  // interruption state
  private paused?: { at: number; onsetAt: number; lastWordsAt: number };
  private interrupted = false;    // confirmed: the reply is stopped and the caller has the floor
  private resumedAt = -1e9;
  private backchannelResumes = 0;
  private backchannelSeen = false;
  // end of turn
  private pending = '';
  private pendingEnd?: EndInfo;
  private holdUntil = 0;
  private holdStartedAt = 0;
  /** An interim (not yet final) arrived while a turn was held: its final is on the way. */
  private openInterimAt = -1e9;
  private stats: EngineTurnStats = { pauses: 0, resumes: 0, confirms: 0 };

  constructor(private host: EngineHost, private opts: EngineOptions) {
    this.level = opts.level ?? 'normal';
  }

  // ── line model ──────────────────────────────────────────────────────────

  private get hist(): History {
    return this.host.agentPlaying() && this.playing.ready ? this.playing : this.quiet;
  }
  private get noiseDb(): number { return this.quiet.ready ? this.quiet.med : this.playing.med; }
  /** Caller level − noise median, once both are known. */
  get snrDb(): number | undefined { return Number.isNaN(this.callerLevel) || Number.isNaN(this.noiseDb) ? undefined : this.callerLevel - this.noiseDb; }
  /** good ≥ 12 dB, noisy 5–12, very noisy < 5 (unknown = good). */
  get lineClass(): 'good' | 'noisy' | 'very_noisy' {
    const s = this.snrDb;
    return s === undefined || s >= 12 ? 'good' : s >= 5 ? 'noisy' : 'very_noisy';
  }

  /** Caller audio from the carrier (8 kHz μ-law, any chunk size). */
  audio(mulaw: Uint8Array): void {
    let buf = mulaw;
    if (this.carry.length) { buf = new Uint8Array(this.carry.length + mulaw.length); buf.set(this.carry); buf.set(mulaw, this.carry.length); }
    let o = 0;
    for (; o + FRAME <= buf.length; o += FRAME) this.frame(frameDb(buf, o));
    this.carry = buf.slice(o);
  }

  private frame(d: number) {
    const now = this.opts.now();
    this.pw.push(10 ** (d / 10));
    while (this.pw.length > (this.backchannelResumes >= 2 ? 15 : 10)) this.pw.shift();
    const avg = 10 * Math.log10(this.pw.reduce((a, b) => a + b, 0) / this.pw.length);
    const h = this.hist;
    const noise = h.ready ? h.med : -60;
    // A voice frame stands out from the noise; a directed frame is also loud enough to be the caller
    // talking into the phone (above the noise's tail and, once known, near the caller's own level).
    const voiced = h.ready && d > noise + VOICE_DB;
    // Levels compared with the caller's are noise-subtracted (power): otherwise noise lifts a quieter
    // voice towards the caller's level and the gap shrinks as the line gets noisier.
    const clean = h.ready ? cleanDb(avg, noise) : avg;
    const nearCaller = Number.isNaN(this.callerLevel) || clean >= this.callerLevel - DIRECTED_GATE_DB;
    const directed = h.ready && avg > Math.max(noise + VOICE_DB, h.tail) && nearCaller;
    // The weaker test the word paths use: voice above the noise median at about the caller's level. It
    // stays usable when bursty noise puts the tail above the caller (where `directed` can't fire).
    if (h.ready && avg > noise + VOICE_DB) this.voiceLevels.push({ t: now, avg: clean, near: nearCaller });
    while (this.voiceLevels.length && this.voiceLevels[0]!.t < now - 3000) this.voiceLevels.shift();
    this.recentVoiced.push(voiced ? 1 : 0);
    if (this.recentVoiced.length > 10) this.recentVoiced.shift();
    if (voiced) this.lastVoicedAt = now;
    if (directed) {
      if (now - this.lastDirectedAt > VOICE_GONE_MS) this.voicedSince = now;
      this.voicedRun = now - this.voicedSince + 20;
      this.lastDirectedAt = now;
    } else if (now - this.lastDirectedAt > VOICE_GONE_MS) this.voicedRun = 0;
    const callerTurn = this.paused || this.interrupted || this.pending || (!this.host.agentBusy() && now - this.lastVoicedAt < 600);
    // Until the line's noise is known, every frame goes into its history (otherwise noise that sounds
    // like voice keeps the history from ever filling).
    if (!callerTurn || !this.quiet.ready) (this.host.agentPlaying() ? this.playing : this.quiet).push(avg);
    else if (h.ready && avg > noise + VOICE_DB) this.callerSamples.push(clean);

    this.interruptionTick(now, avg, h);
    this.holdTick(now);
  }

  private learnCallerLevel() {
    if (this.callerSamples.length >= 10) {
      const s = [...this.callerSamples].sort((a, b) => a - b);
      const p75 = s[Math.floor(s.length * 0.75)]!;
      this.callerLevel = Number.isNaN(this.callerLevel) ? p75 : 0.7 * this.callerLevel + 0.3 * p75;
    }
    this.callerSamples = [];
  }

  /** The caller is audibly talking to us now (above the noise and, once known, near their own level). */
  private directedVoiceNow(avg: number, h: History): boolean {
    if (!h.ready) return false;
    if (avg <= Math.max(h.med + ONSET.margin[this.level], h.tail + ONSET.tailMargin)) return false;
    if (!Number.isNaN(this.callerLevel) && cleanDb(avg, h.med) < this.callerLevel - DIRECTED_GATE_DB) return false;
    return this.recentVoiced.reduce((a, b) => a + b, 0) >= 5;
  }

  // ── interruption ────────────────────────────────────────────────────────

  private interruptionTick(now: number, avg: number, h: History) {
    if (this.paused) {
      const p = this.paused;
      const gone = now - this.lastVoicedAt > VOICE_GONE_MS && now - p.at >= PAUSE_MIN_MS;
      const wordsComing = now - p.lastWordsAt < 300;
      const timeout = now - p.at > (wordsComing ? PAUSE_MAX_WORDS_MS : PAUSE_MAX_MS);
      if ((gone && !wordsComing) || timeout) {
        this.paused = undefined;
        this.resumedAt = now;
        this.stats.resumes++;
        this.callerSamples = [];
        this.noteResumeKind();
        this.host.resume();
      }
      return;
    }
    if (this.interrupted || !this.host.agentPlaying()) return;
    if (this.host.audioPlayedMs() < MIN_AUDIO_MS || now - this.resumedAt < REFRACTORY_MS) return;
    if (!this.directedVoiceNow(avg, h)) return;
    if (!this.host.pause()) return;
    this.paused = { at: now, onsetAt: this.voicedSince, lastWordsAt: -1e9 };
    this.stats.pauses++;
    this.stats.yieldMs ??= Math.max(0, now - this.voicedSince);
  }

  private isEcho(text: string): boolean {
    if (!this.host.agentPlaying() && !this.paused && this.opts.now() - this.host.lastAudioEndAt() > ECHO_TAIL_MS) return false;
    return isEchoOf(text, this.host.spokenRecently(), this.opts.lang);
  }

  /** ms of caller-like voice heard after `t` (within the last 3 s). */
  private callerVoiceMsSince(t: number): number { return this.voiceLevels.filter(v => v.t > t && v.near).length * 20; }
  /** ms of caller-like voice in the last `ms`. */
  private callerishMs(ms: number): number { return this.callerVoiceMsSince(this.opts.now() - ms); }
  /** The voice heard since `t` is at the caller's own level (someone beside them, or an aside, is quieter). */
  private soundsLikeCaller(t: number): boolean {
    if (Number.isNaN(this.callerLevel)) return true;
    const xs = this.voiceLevels.filter(v => v.t > t).map(v => v.avg).sort((a, b) => a - b);
    if (xs.length < 8) return true;
    return xs[Math.floor(xs.length * 0.75)]! >= this.callerLevel - CONFIRM_GATE_DB;
  }

  /** Do these words take the floor from the agent? */
  private confirms(text: string, conf: number | undefined, strict: boolean): boolean {
    if (this.isEcho(text)) return false;
    const tk = tokens(text);
    if (!tk.length) return false;
    if (tk.length <= 3 && tk.some(t => STOP_WORDS.has(t))) return conf === undefined || conf >= 0.5;
    // Content words: not listener feedback. "hi achha" / "no okay" (a stray word plus a backchannel) has one.
    const content = tk.filter(t => !isBackchannelLow(t, this.opts.lang));
    if (!content.length) return this.host.heardAsked();   // "yes" to our question is an answer
    if (isDiscourseOnly(content.join(' '), this.opts.lang)) return false;
    if (conf !== undefined && conf < (strict ? 0.6 : 0.5)) return false;
    const need = strict ? 3 : this.level === 'high' ? 1 : 2;
    return content.length >= need;
  }

  /** Takes the floor for the caller; false when the voice isn't at the caller's level (someone else). */
  private confirm(cause: string, text: string): boolean {
    if (cause !== 'continuation' && !this.soundsLikeCaller(this.paused ? this.paused.onsetAt - 200 : this.opts.now() - 2500)) return false;
    this.paused = undefined;
    this.interrupted = true;
    this.stats.confirms++;
    this.host.stop(cause, text);
    return true;
  }

  /** Interim (not final) words from the STT. */
  interim(text: string, conf?: number): void {
    const now = this.opts.now();
    if (!text.trim()) return;
    // Still talking: the hold waits for that utterance's final (see holdTick), not forever.
    if (this.pending && (conf === undefined || conf >= 0.5) && !this.isEcho(text) && !isBackchannelLow(text, this.opts.lang)) this.openInterimAt = now;
    if (this.paused) {
      this.paused.lastWordsAt = now;
      if (this.confirms(text, conf, false)) this.confirm('confirmed', text);
      else if (isBackchannelLow(text, this.opts.lang)) this.backchannelSeen = true;
      return;
    }
    if (this.interrupted || !this.host.agentBusy()) return;
    if (!this.host.agentPlaying() && this.host.audioPlayedMs() === 0) {
      // We were about to answer, and they are still talking: they weren't finished.
      if (this.callerVoiceMsSince(this.lastCommitAt) < 200) return;
      if (this.confirms(text, conf, false) || (!isBackchannelLow(text, this.opts.lang) && !this.isEcho(text) && tokens(text).length >= 1 && (conf === undefined || conf >= 0.5))) this.confirm('continuation', text);
      return;
    }
    // Word-only path: the acoustics didn't pause (bursty noise), but the caller is clearly talking to us.
    if (this.host.agentPlaying() && this.callerishMs(1500) >= WORD_ONLY_VOICED_MS && this.confirms(text, conf, true)) this.confirm('words', text);
  }

  /** A finished utterance from the STT (its own endpoint; holds are the engine's). */
  final(text: string, end?: EndInfo): void {
    const now = this.opts.now();
    const t = text.trim();
    this.openInterimAt = -1e9;
    if (!t || this.isEcho(t)) return;
    const conf = end?.confidence;
    // Unsure words with no caller voice on the line: background speech or noise, not a turn.
    if (conf !== undefined && conf < UNSURE_CONF && this.callerVoiceMsSince(this.lastCommitAt) < UNSURE_NEEDS_DIRECTED_MS) return;
    if (this.paused) {
      this.paused.lastWordsAt = now;
      if (!this.confirms(t, conf, false)) { if (isBackchannelLow(t, this.opts.lang)) this.backchannelSeen = true; return; }
      if (!this.confirm('confirmed', t)) return;
    } else if (!this.interrupted && this.host.agentBusy()) {
      if (!this.host.agentPlaying() && this.host.audioPlayedMs() === 0) {
        if (isBackchannelLow(t, this.opts.lang) || this.callerVoiceMsSince(this.lastCommitAt) < 200) return;
        if (!this.confirm('continuation', t)) return;   // they weren't finished: the host withdraws the reply and joins
      } else {
        const voiced = this.callerishMs(2500) >= WORD_ONLY_VOICED_MS;
        if (!(voiced && this.confirms(t, conf, false))) return;   // noise, a backchannel, someone else
        if (!this.confirm('transcript', t)) return;
      }
    }
    // The caller has the floor: judge whether the turn is complete.
    this.pending = join(this.pending, t);
    this.pendingEnd = end;
    if (!this.host.agentBusy() && isDiscourseOnly(this.pending, this.opts.lang)) { this.holdUntil = now + HOLD_MS.incomplete; this.holdStartedAt = now; return; }
    const verdict = judgeTurn(this.pending, this.opts.lang, { agentAsked: this.host.heardAsked(), signal: end?.signal });
    let hold = HOLD_MS[verdict];
    if (verdict !== 'complete') {
      if (this.lineClass !== 'good') hold += NOISY_EXTRA_MS;
      if (this.opts.patient) hold += PATIENT_EXTRA_MS;
    }
    this.holdStartedAt = now;
    this.holdUntil = now + hold;
  }

  private holdTick(now: number) {
    if (!this.pending || !this.holdUntil || now < this.holdUntil) return;
    // Still audibly talking (above the directed gate): give it a little longer, up to a limit.
    const talking = now - this.lastDirectedAt < 200 && this.voicedRun >= 200;
    // Words still being recognised: their final (up to ~1 s later in noise) joins this turn.
    const finalComing = now - this.openInterimAt < FINAL_WAIT_MS;
    if (finalComing || (talking && now - this.holdStartedAt < HOLD_MS.incomplete + MAX_EXTENSION_MS)) { this.holdUntil = now + 100; return; }
    const text = this.pending;
    const end = this.pendingEnd;
    this.pending = '';
    this.pendingEnd = undefined;
    this.holdUntil = 0;
    this.interrupted = false;
    this.learnCallerLevel();
    this.lastCommitAt = now;
    if (this.backchannelSeen) { this.backchannelResumes++; this.backchannelSeen = false; }
    this.host.commit(text, end);
  }

  /** A pause ended without a turn: count backchannel resumes (the caller who says "haan" a lot). */
  private noteResumeKind(): void { if (this.backchannelSeen) { this.backchannelResumes++; this.backchannelSeen = false; } }

  /** Internal levels, for the noise lab's debugging. */
  debug() { return { callerLevel: this.callerLevel, quietMed: this.quiet.med, quietTail: this.quiet.tail, playMed: this.playing.med, playTail: this.playing.tail, samples: this.callerSamples.length }; }

  /** Numbers for the turn just finished; resets the counters. */
  takeStats(): EngineTurnStats {
    const s = { ...this.stats, snrDb: this.snrDb === undefined ? undefined : Math.round(this.snrDb), noiseDb: Number.isNaN(this.noiseDb) ? undefined : Math.round(this.noiseDb) };
    this.stats = { pauses: 0, resumes: 0, confirms: 0 };
    return s;
  }
}
