// TurnTakingEngine: decides whether the caller is speaking, finished or interrupting (one per call).
// Design: docs/architecture/turn-taking.md. No I/O, no timers: the host feeds 20 ms caller frames and the
// STT's words, and the engine calls back.
//   line model    200 ms level vs the line's own history (median = noise, 97th pct = its loud tail), kept
//                 apart for "agent playing" (includes our echo) and "agent quiet"; the caller's level.
//   interruption  acoustic onset → pause; confirming words → stop; otherwise resume. A word-only path
//                 covers lines where bursty noise blinds the onset.
//   end of turn   judge: complete 150 ms, ambiguous 450, incomplete 1200; longer on a noisy line.

import { mulawToLinear } from '../../durable-objects/audio';
import { STOP_WORDS, isBackchannelLow, isDiscourseOnly, isEchoOf, looksIncomplete, type EndInfo } from '../../durable-objects/stt-deepgram';
import type { InterruptionLevel, VoiceLanguage } from '../voice-language';

export interface EngineHost {
  agentBusy(): boolean;          // thinking or audible
  agentPlaying(): boolean;       // reply audio on the line (not paused)
  audioPlayedMs(): number;       // of this reply; 0 before its first audio
  spokenRecently(): string;      // for echo detection
  lastAudioEndAt(): number;
  heardAsked(): boolean;         // the reply heard so far asked a question
  heardOffer?(): boolean;        // ...or is offering times to choose from (shortAnswers)
  askedMany?(): boolean;         // ...and that question asked for more than one thing
  pause(): boolean;              // stop audio, keep the position; false if nothing to pause
  resume(): void;                // carry on from the last word boundary
  stop(cause: string, heard?: string): void;   // drop the reply for good
  commit(text: string, end?: EndInfo): void;   // the caller's turn is complete
  finalize?(): void;             // ask the STT for its final words now (the caller went quiet)
  tentative?(text: string, end?: EndInfo): void;   // a turn is being held: a reply may start on these words, unheard
  tentativeCancel?(): void;      // ...the caller carried on: that reply is void
}

export interface EngineOptions {
  lang: VoiceLanguage; level?: InterruptionLevel; patient?: boolean; now: () => number;
  /** Ask the STT for its final words once the caller has been quiet EARLY_FINALIZE_MS (default on). */
  earlyFinalize?: boolean;
  /** Speaker labels (diarization): only the main caller (the speaker of the first turn) can cut the agent off.
   *  Anyone may still take a turn while the agent is quiet, so two people booking together both work. */
  speakerLock?: boolean;
  /** While the reply asks something or offers times, one word is an answer: "book it", "no", "tomorrow", a name. */
  shortAnswers?: boolean;
  /** On a line quieter than QUIET_LINE_DB, faint sounds are not the caller talking. */
  quietLine?: boolean;
}

/** Per-turn numbers for the timeline (never words). */
export interface EngineTurnStats { pauses: number; resumes: number; confirms: number; yieldMs?: number; snrDb?: number; noiseDb?: number; /** Early finalize requests (caller went quiet with words in progress). */ finalizes?: number; /** Words ignored as another speaker's (speakerLock). */ otherSpeaker?: number }

export type Verdict = 'complete' | 'ambiguous' | 'incomplete';
export const HOLD_MS: Record<Verdict, number> = { complete: 150, ambiguous: 450, incomplete: 1200 };
/** Pause budget: after this many pauses that ended with no words within the window, sound alone no longer
 *  pauses the reply (words still stop it) until the window passes. Repeating noise (rings, beeps, chimes,
 *  crying) otherwise pauses the agent every few seconds. */
export const FALSE_PAUSE_LIMIT = 2;
export const FALSE_PAUSE_WINDOW_MS = 10_000;

/** Onset: above the noise median by `margin` and above the noise's own tail (the lab sweeps these). */
export const ONSET = { margin: { low: 7, normal: 6, high: 4 } as Record<InterruptionLevel, number>, tailPct: 0.97, tailMargin: 1 };
const VOICE_DB = 5;            // a frame this far above the noise median is someone's voice
const DIRECTED_GATE_DB = 6;    // onset: at most this far below the caller's own level
const CONFIRM_GATE_DB = 3;     // taking the floor: segment p75 within this of the caller's level
const MIN_AUDIO_MS = 400;      // no pause in a reply's first moments
const VOICE_GONE_MS = 300;
const QUIET_LINE_DB = -65;     // quietLine: a line that sends digital silence (-100 dB) is treated as this noisy
const FIRST_TURN_GATE_DB = 15; // quietLine: before the caller's level is known, at most this far below their words so far
const PAUSE_MIN_MS = 500, PAUSE_MAX_MS = 1500, PAUSE_MAX_WORDS_MS = 2500;
const REFRACTORY_MS = 400;     // no new pause this soon after a resume
const WORD_ONLY_VOICED_MS = 350;
const SHORT_ANSWER_VOICED_MS = 200;   // ...for a short answer: "yes" is over in about 300 ms
const YES = new Set(['yes', 'yep', 'yup']);   // to an offer; "okay" and "yeah" there may only mean "go on"
const ECHO_TAIL_MS = 1500;
const NOISY_EXTRA_MS = 300, PATIENT_EXTRA_MS = 200, MAX_EXTENSION_MS = 1500;
/** Quiet after the caller's words before the STT is asked to finalize them, instead of waiting for its own
 *  endpoint (which arrives 0.15-0.65 s after speech on real calls). The engine still judges the turn. */
export const EARLY_FINALIZE_MS = 250;
/** ...only on a line this clean (caller voice above the noise, dB): in loud rooms the gaps between words look like silence. */
export const EARLY_FINALIZE_MIN_SNR_DB = 15;
const FINAL_WAIT_MS = 1300;    // an interim's final can come this late (Deepgram UtteranceEnd 1 s)
const MAX_QUIET_WAIT_MS = 1500; // however unfinished it looked: answer once the caller has been quiet this long
const UNSURE_CONF = 0.6;       // a final below this needs caller voice on the line to count
const HISTORY = 400, WARMUP = 25, FRAME = 160;

const FILLER = new Set(['the', 'a', 'an', 'uh', 'um', 'umm', 'er', 'oh', 'ah', 'hmm', 'mm', 'and', 'so', 'it', 'to']);
const tokens = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ').split(/\s+/).filter(w => w && !FILLER.has(w));
const join = (a: string, b: string) => [a, b].filter(Boolean).join(' ');

/** Is this utterance a finished turn? */
export function judgeTurn(text: string, lang: VoiceLanguage, ctx: { agentAsked: boolean; askedMany?: boolean; signal?: string }): Verdict {
  const t = text.trim();
  if (!t) return 'incomplete';
  // A question is finished even when it ends on "in", "for" or "to" ("When can I come in?", "Who should I talk to?").
  if (/[?？]["')]?$/.test(t) || ctx.signal?.startsWith('flux_')) return 'complete';
  // A dangling word or "…" (English without closing punctuation too, unless it ends on a number).
  if (looksIncomplete(t, lang) && !(lang === 'en' && /\d$/.test(t))) return 'incomplete';
  // A short answer to what we just asked ("Priya Sharma.", "Yes."), unless we asked for two things at once.
  if (ctx.agentAsked && !ctx.askedMany && t.split(/\s+/).length <= 6) return 'complete';
  return 'ambiguous';
}

/** "I have openings today at 1:30 pm or tomorrow at 9:30 am": times to pick from (not a booking read back). */
export function offersTimes(text: string): boolean {
  return /\d\s*[ap]\.?m\b/i.test(text) && /\b(openings?|available|or)\b/i.test(text);
}

/** Quietest 20 ms frame in the `windowMs` before `offsetMs`: where a word most likely ended. */
export function wordBoundaryMs(levelsDb: number[], offsetMs: number, windowMs = 300): number {
  const end = Math.min(levelsDb.length, Math.floor(offsetMs / 20));
  const start = Math.max(0, end - Math.floor(windowMs / 20));
  let best = start;
  for (let i = start; i < end; i++) if (levelsDb[i]! < levelsDb[best]!) best = i;
  return best * 20;
}

function frameDb(b: Uint8Array, o = 0): number {
  let s = 0;
  for (let i = o; i < o + FRAME; i++) { const v = mulawToLinear(b[i]!); s += v * v; }
  return 10 * Math.log10(s / FRAME / 2 ** 30 + 1e-10);
}

export function mulawLevels(bytes: Uint8Array): number[] {
  const out: number[] = [];
  for (let o = 0; o + FRAME <= bytes.length; o += FRAME) out.push(frameDb(bytes, o));
  return out;
}

/** `db` with the noise's power taken out (so noise doesn't lift a quieter voice to the caller's level). */
const cleanDb = (db: number, noise: number) => 10 * Math.log10(Math.max(1e-12, 10 ** (db / 10) - 10 ** (noise / 10)));

class History {
  private xs: number[] = [];
  med = NaN;
  tail = NaN;
  push(v: number) {
    this.xs.push(v);
    if (this.xs.length > HISTORY) this.xs.shift();
    if (this.xs.length >= WARMUP && this.xs.length % 5 === 0) {
      const s = [...this.xs].sort((a, b) => a - b);
      this.med = s[s.length >> 1]!;
      this.tail = s[Math.floor(s.length * ONSET.tailPct)]!;
    }
  }
  get ready() { return !Number.isNaN(this.med); }
}

export class TurnTakingEngine {
  private carry = new Uint8Array(0);
  private pw: number[] = [];
  private quiet = new History();
  private playing = new History();
  private recentVoiced: number[] = [];
  private lastVoicedAt = -1e9;
  private lastDirectedAt = -1e9;
  private voicedSince = -1e9;     // start of the current directed run
  private voicedRun = 0;
  private lastNearVoiceAt = -1e9; // last frame of voice at about the caller's level
  private resumesThisReply = 0;
  private voiceLevels: { t: number; avg: number; near: boolean }[] = [];   // voice frames, last 3 s
  private callerLevel = NaN;
  private callerSamples: number[] = [];
  private paused?: { at: number; onsetAt: number; lastWordsAt: number };
  private interrupted = false;    // confirmed: the caller has the floor
  private resumedAt = -1e9;
  private lastCommitAt = -1e9;
  /** When recent pauses ended with no words (the pause budget). */
  private falsePauses: number[] = [];
  /** Diarized speaker of the first committed turn (speakerLock), and of the turn being held. */
  private mainSpeaker?: number;
  private pendingSpeaker?: number;
  private pending = '';
  private pendingEnd?: EndInfo;
  private holdUntil = 0;
  private holdStartedAt = 0;
  private openInterimAt = -1e9;   // an interim arrived during a hold: its final is coming
  /** The caller's words in progress (an interim with no final yet), and whether finalize was asked for them. */
  private interimAt = -1e9;
  private finalizeAsked = true;
  private stats: EngineTurnStats = { pauses: 0, resumes: 0, confirms: 0 };

  constructor(private host: EngineHost, private opts: EngineOptions) {}

  private get level(): InterruptionLevel { return this.opts.level ?? 'normal'; }
  // While the agent talks the noise includes our echo; until the quiet line is known, that stands in.
  private get hist(): History { return this.playing.ready && (this.host.agentPlaying() || !this.quiet.ready) ? this.playing : this.quiet; }
  private get noiseDb(): number { return this.quiet.ready ? this.quiet.med : this.playing.med; }
  get snrDb(): number | undefined { const s = this.callerLevel - this.noiseDb; return Number.isNaN(s) ? undefined : s; }

  private floor(db: number): number { return this.opts.quietLine ? Math.max(db, QUIET_LINE_DB) : db; }

  /** quietLine: how loud the caller has been in their first turn so far (0.3 s of voice or more), else no limit. */
  private firstTurnLevel(): number {
    if (!this.opts.quietLine || this.callerSamples.length < 15) return -Infinity;
    return [...this.callerSamples].sort((a, b) => a - b)[Math.floor(this.callerSamples.length * 0.75)]!;
  }

  /** Caller audio (8 kHz μ-law, any chunk size). */
  audio(mulaw: Uint8Array): void {
    const buf = this.carry.length ? new Uint8Array([...this.carry, ...mulaw]) : mulaw;
    let o = 0;
    for (; o + FRAME <= buf.length; o += FRAME) this.frame(frameDb(buf, o));
    this.carry = buf.slice(o);
  }

  private frame(d: number) {
    const now = this.opts.now();
    this.pw.push(10 ** (d / 10));
    if (this.pw.length > 10) this.pw.shift();
    const avg = 10 * Math.log10(this.pw.reduce((a, b) => a + b, 0) / this.pw.length);
    const h = this.hist;
    const noise = h.ready ? this.floor(h.med) : -60;
    const clean = h.ready ? cleanDb(avg, noise) : avg;
    const near = Number.isNaN(this.callerLevel) ? clean >= this.firstTurnLevel() - FIRST_TURN_GATE_DB : clean >= this.callerLevel - DIRECTED_GATE_DB;
    const voiced = h.ready && d > noise + VOICE_DB;
    // Directed: loud enough to be the caller talking into the phone (also above the noise's tail).
    const directed = h.ready && avg > Math.max(noise + VOICE_DB, h.tail) && near;
    if (h.ready && avg > noise + VOICE_DB) {
      this.voiceLevels.push({ t: now, avg: clean, near });
      if (near) this.lastNearVoiceAt = now;
    }
    if (this.host.audioPlayedMs() === 0 && !this.paused) this.resumesThisReply = 0;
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
    // Until the noise is known every frame counts (voice-like noise would otherwise keep it unknown).
    if (!callerTurn || (!this.quiet.ready && !this.playing.ready)) (this.host.agentPlaying() ? this.playing : this.quiet).push(avg);
    else if (h.ready && avg > noise + VOICE_DB) this.callerSamples.push(clean);
    this.interruptionTick(now, avg, h);
    this.finalizeTick(now);
    this.holdTick(now);
  }

  // ── interruption ────────────────────────────────────────────────────────

  private interruptionTick(now: number, avg: number, h: History) {
    const p = this.paused;
    if (p) {
      const wordsComing = now - p.lastWordsAt < 300;
      const gone = now - this.lastVoicedAt > VOICE_GONE_MS && now - p.at >= PAUSE_MIN_MS && !wordsComing;
      if (gone || now - p.at > (wordsComing ? PAUSE_MAX_WORDS_MS : PAUSE_MAX_MS)) {
        this.paused = undefined;
        this.resumedAt = now;
        if (p.lastWordsAt < p.at) this.falsePauses.push(now);
        this.stats.resumes++;
        this.resumesThisReply++;
        this.callerSamples = [];
        this.host.resume();
      }
      return;
    }
    if (this.interrupted || !this.host.agentPlaying() || !h.ready) return;
    if (this.host.audioPlayedMs() < MIN_AUDIO_MS || now - this.resumedAt < REFRACTORY_MS) return;
    if (avg <= Math.max(this.floor(h.med) + ONSET.margin[this.level], h.tail + ONSET.tailMargin)) return;
    if (!Number.isNaN(this.callerLevel) && cleanDb(avg, h.med) < this.callerLevel - DIRECTED_GATE_DB) return;
    while (this.falsePauses.length && this.falsePauses[0]! < now - FALSE_PAUSE_WINDOW_MS) this.falsePauses.shift();
    if (this.falsePauses.length >= FALSE_PAUSE_LIMIT) return;   // repeating noise: wait for words
    // Just after a resume, only steadier voice pauses it again (fragments and "haan" made it stutter).
    const again = this.resumesThisReply > 0 && now - this.resumedAt < 2000;
    if (this.recentVoiced.reduce((a, b) => a + b, 0) < (again ? 7 : 5) || !this.host.pause()) return;
    this.paused = { at: now, onsetAt: this.voicedSince, lastWordsAt: -1e9 };
    this.stats.pauses++;
    this.stats.yieldMs ??= Math.max(0, now - this.voicedSince);
  }

  private isEcho(text: string): boolean {
    if (!this.host.agentPlaying() && !this.paused && this.opts.now() - this.host.lastAudioEndAt() > ECHO_TAIL_MS) return false;
    return isEchoOf(text, this.host.spokenRecently(), this.opts.lang);
  }

  /** ms of caller-level voice heard after `t` (last 3 s). */
  private callerVoiceMsSince(t: number): number { return this.voiceLevels.filter(v => v.t > t && v.near).length * 20; }

  /** The voice since `t` is at the caller's level (someone beside them, or an aside, is quieter). */
  private soundsLikeCaller(t: number): boolean {
    const xs = this.voiceLevels.filter(v => v.t > t).map(v => v.avg).sort((a, b) => a - b);
    return Number.isNaN(this.callerLevel) || xs.length < 8 || xs[Math.floor(xs.length * 0.75)]! >= this.callerLevel - CONFIRM_GATE_DB;
  }

  /** The reply is waiting for a choice or an answer (shortAnswers). */
  private get awaitingAnswer(): boolean { return !!this.opts.shortAnswers && (this.host.heardAsked() || !!this.host.heardOffer?.()); }

  /** Do these words take the floor? Content words (not backchannels or fillers) and confidence. */
  private confirms(text: string, conf: number | undefined, strict: boolean): boolean {
    const tk = tokens(text);
    if (!tk.length || this.isEcho(text)) return false;
    if (tk.length <= 3 && tk.some(t => STOP_WORDS.has(t))) return conf === undefined || conf >= 0.5;
    const content = tk.filter(t => !isBackchannelLow(t, this.opts.lang));
    if (!content.length) return this.host.heardAsked() || (this.awaitingAnswer && tk.some(t => YES.has(t)));   // "yes" to our question is an answer
    if (isDiscourseOnly(content.join(' '), this.opts.lang) || (conf !== undefined && conf < (strict ? 0.6 : 0.5))) return false;
    if (!strict && this.awaitingAnswer && (conf === undefined || conf >= UNSURE_CONF)) return true;
    return content.length >= (strict ? 3 : this.level === 'high' ? 1 : 2);
  }

  private confirm(cause: string, text: string): boolean {
    if (cause !== 'continuation' && !this.soundsLikeCaller(this.paused ? this.paused.onsetAt - 200 : this.opts.now() - 2500)) return false;
    this.paused = undefined;
    this.interrupted = true;
    this.falsePauses = [];
    this.stats.confirms++;
    this.host.stop(cause, text);
    return true;
  }

  /** Still talking after we committed, before any of the reply was heard: they weren't finished. */
  private isContinuation(text: string, conf?: number): boolean {
    return !this.host.agentPlaying() && this.host.audioPlayedMs() === 0 && this.callerVoiceMsSince(this.lastCommitAt) >= 200
      && !isBackchannelLow(text, this.opts.lang) && tokens(text).length >= 1 && (conf === undefined || conf >= 0.5);
  }

  /** Words from someone other than the main caller (speakerLock, with speaker labels on both). */
  private otherSpeaker(speaker?: number): boolean {
    return !!this.opts.speakerLock && speaker !== undefined && this.mainSpeaker !== undefined && speaker !== this.mainSpeaker;
  }

  /** A new STT socket numbers speakers from scratch: learn the main caller again from their next turn. */
  resetSpeakers(): void { this.mainSpeaker = undefined; this.pendingSpeaker = undefined; }

  interim(text: string, conf?: number, speaker?: number): void {
    if (!text.trim()) return;
    const now = this.opts.now();
    // Someone else talking while the agent speaks or is paused: like noise, it can't take the floor.
    if (this.otherSpeaker(speaker) && (this.paused || this.host.agentBusy())) { this.stats.otherSpeaker = (this.stats.otherSpeaker ?? 0) + 1; return; }
    if (!this.host.agentPlaying()) { this.interimAt = now; this.finalizeAsked = false; }
    if (this.pending && (conf === undefined || conf >= 0.5) && !this.isEcho(text) && !isBackchannelLow(text, this.opts.lang)) {
      this.openInterimAt = now;
      this.cancelTentative();   // the caller carried on: the words will change
    }
    if (this.paused) {
      this.paused.lastWordsAt = now;
      if (this.confirms(text, conf, false)) this.confirm('confirmed', text);
    } else if (!this.interrupted && this.host.agentBusy()) {
      if (this.isContinuation(text, conf)) this.confirm('continuation', text);
      else if (this.host.agentPlaying() && this.callerVoiceMsSince(now - 1500) >= WORD_ONLY_VOICED_MS && this.confirms(text, conf, true)) this.confirm('words', text);
    }
  }

  final(text: string, end?: EndInfo): void {
    const now = this.opts.now();
    const t = text.trim();
    this.openInterimAt = -1e9;
    this.finalizeAsked = true;
    if (!t || this.isEcho(t)) return;
    const conf = end?.confidence;
    // Unsure words with no caller voice on the line: background speech or noise.
    if (conf !== undefined && conf < UNSURE_CONF && this.callerVoiceMsSince(this.lastCommitAt) < 300) return;
    if (this.otherSpeaker(end?.speaker) && (this.paused || this.host.agentBusy())) { this.stats.otherSpeaker = (this.stats.otherSpeaker ?? 0) + 1; return; }
    if (this.paused) {
      this.paused.lastWordsAt = now;
      if (!this.confirms(t, conf, false) || !this.confirm('confirmed', t)) return;
    } else if (!this.interrupted && this.host.agentBusy()) {
      const ok = this.host.audioPlayedMs() === 0 && !this.host.agentPlaying()
        ? this.isContinuation(t, conf) && this.confirm('continuation', t)
        : this.callerVoiceMsSince(now - 2500) >= (this.awaitingAnswer ? SHORT_ANSWER_VOICED_MS : WORD_ONLY_VOICED_MS) && this.confirms(t, conf, false) && this.confirm('transcript', t);
      if (!ok) return;   // noise, a backchannel, someone else
    }
    // The caller has the floor: how long to wait for more.
    if (this.pending) this.cancelTentative();
    this.pending = join(this.pending, t);
    this.pendingEnd = end;
    this.pendingSpeaker ??= end?.speaker;
    const verdict = !this.host.agentBusy() && isDiscourseOnly(this.pending, this.opts.lang) ? 'incomplete'
      : judgeTurn(this.pending, this.opts.lang, { agentAsked: this.host.heardAsked(), askedMany: this.host.askedMany?.(), signal: end?.signal });
    const noisy = (this.snrDb ?? 99) < 12;
    this.holdStartedAt = now;
    this.holdUntil = now + HOLD_MS[verdict] + (verdict === 'complete' ? 0 : (noisy ? NOISY_EXTRA_MS : 0) + (this.opts.patient ? PATIENT_EXTRA_MS : 0));
    // The reply can start on these words while the hold runs (the relay plays it only if the hold ends on them).
    if (!this.host.agentBusy()) { this.tentativeOut = true; this.host.tentative?.(this.pending, end); }
  }

  private finalizeTick(now: number) {
    if (this.finalizeAsked || this.opts.earlyFinalize === false || !this.host.finalize) return;
    // Quiet since the words: the caller's level voice stopped at least EARLY_FINALIZE_MS ago (a noisy line keeps it busy).
    if (now - this.interimAt > 3000 || now - this.lastNearVoiceAt < EARLY_FINALIZE_MS || this.host.agentPlaying()) return;
    // Line quality: the learned caller level, or this utterance's voice (first turn), above the noise.
    const xs = [...this.callerSamples].sort((a, b) => a - b);
    const snr = this.snrDb ?? (xs.length >= 10 ? xs[Math.floor(xs.length * 0.75)]! - this.noiseDb : undefined);
    if (snr === undefined || snr < EARLY_FINALIZE_MIN_SNR_DB) return;
    this.finalizeAsked = true;
    this.stats.finalizes = (this.stats.finalizes ?? 0) + 1;
    this.host.finalize();
  }

  private tentativeOut = false;
  private cancelTentative() { if (this.tentativeOut) { this.tentativeOut = false; this.host.tentativeCancel?.(); } }

  private holdTick(now: number) {
    if (!this.pending || !this.holdUntil) return;
    // Waits never stack past MAX_QUIET_WAIT_MS of the caller being quiet (a 3–4 s silence is worse than early).
    if (now - Math.max(this.lastNearVoiceAt, this.holdStartedAt - 300) < MAX_QUIET_WAIT_MS) {
      if (now < this.holdUntil) return;
      const talking = now - this.lastDirectedAt < 200 && this.voicedRun >= 200;
      if (now - this.openInterimAt < FINAL_WAIT_MS || (talking && now - this.holdStartedAt < HOLD_MS.incomplete + MAX_EXTENSION_MS)) {
        this.holdUntil = now + 100;
        return;
      }
    }
    const [text, end] = [this.pending, this.pendingEnd];
    this.tentativeOut = false;   // the commit itself adopts or replaces it
    this.pending = '';
    this.pendingEnd = undefined;
    this.holdUntil = 0;
    this.interrupted = false;
    this.lastCommitAt = now;
    if (this.callerSamples.length >= 10) {
      const s = [...this.callerSamples].sort((a, b) => a - b);
      const p75 = s[Math.floor(s.length * 0.75)]!;
      this.callerLevel = Number.isNaN(this.callerLevel) ? p75 : 0.7 * this.callerLevel + 0.3 * p75;
    }
    this.callerSamples = [];
    if (this.mainSpeaker === undefined) this.mainSpeaker = this.pendingSpeaker;
    this.pendingSpeaker = undefined;
    const quietMs = now - this.lastNearVoiceAt;
    this.host.commit(text, end && quietMs < 10_000 ? { ...end, quietMs } : end);
  }

  /** Numbers for the turn just finished; resets the counters. */
  takeStats(): EngineTurnStats {
    const r = (x?: number) => (x === undefined || Number.isNaN(x) ? undefined : Math.round(x));
    const s = { ...this.stats, snrDb: r(this.snrDb), noiseDb: r(this.noiseDb) };
    this.stats = { pauses: 0, resumes: 0, confirms: 0 };
    return s;
  }
}
