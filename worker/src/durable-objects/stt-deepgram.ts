// Deepgram streaming STT — outbound WebSocket client from within a Durable Object.
// Ported from relay/relay.js's createDeepgramSTT (Node `ws` client) to the Workers
// pattern: fetch() with an `Upgrade: websocket` header, then read `response.webSocket`.
// Workers' fetch() requires http(s):// — it rewrites the scheme to ws(s):// internally
// when the Upgrade header is present.

// Two separate signals come out of here:
//
//   onSpeechStart — fired as soon as Deepgram reports *any* speech for a new
//     utterance (vad_events' SpeechStarted, or the first interim Results
//     message, whichever lands first). This is the barge-in trigger. It must
//     not wait for finalization: the caller is already talking over the
//     assistant by this point, and every ms until TTS stops is talk-over.
//
//   onTranscript — fired once per utterance with the finalized text, and is
//     what actually starts a turn.
//
// On finalization: `endpointing` (silence-based) drives speech_final, and
// utterance_end_ms drives UtteranceEnd (word-timing-based). With the values
// below speech_final normally wins — endpointing is 250ms (default) where
// utterance_end_ms cannot go below 1000ms — so UtteranceEnd is a *fallback*
// for utterances where Deepgram never emits speech_final, not a latency win
// in the common case. (The commit that introduced it claimed otherwise; the
// real win there was using the interim text rather than waiting for a final
// Results message.)

import {
  type VoiceLanguage, type InterruptionLevel, wordsOf, endsSentence,
  HINDI_BACKCHANNEL_WORDS, HINDI_DANGLING_WORDS, HINDI_DISCOURSE_WORDS,
  DRAVIDIAN_BACKCHANNEL_WORDS, DRAVIDIAN_DANGLING_WORDS, DRAVIDIAN_DISCOURSE_WORDS,
} from '../services/voice-language';

export interface SttOptions {
  apiKey: string;
  /** Told about every barge-in decision on recognised words (yes and no), for diagnostics. */
  onBargeDecision?: (d: BargeDecision) => void;
  /**
   * Interrupt on interim words (and one-word stops). Off by default: barge-in then behaves as it always
   * has (the VAD signal and the first interim share one announcement, so in practice the final transcript
   * does it). On (VOICE_BARGE_IN_ON_INTERIM=1): interims count, but only with enough words and confidence.
   */
  interimBargeIn?: boolean;
  /**
   * The caller-interruption sensitivity, read at decision time (the sector lookup lands after the
   * socket opens). 'low' = noise-robust rules, see bargeInDecision. Unset/'normal'/'high' = the rules above.
   */
  interruption?: () => InterruptionLevel;
  /** True when an interim transcript is our own voice coming back (speakerphone echo) — no barge-in. */
  isEcho?: (text: string) => boolean;
  /** Extra wait (ms) after a complete statement of 4+ words, for a follow-up question. Default 400; 0 disables. */
  statementHoldMs?: number;
  /** Speculative start: a finished transcript has started its hold and will be released as-is unless the caller continues. */
  onTentative?: (text: string, end?: EndInfo) => void;
  /** The caller continued (or the hold was merged into new speech): the tentative text is void. */
  onTentativeCancel?: () => void;
  /** Any recognised caller speech (every interim) — e.g. to reset a silence timer mid-sentence. */
  onActivity?: () => void;
  /** Every interim: the utterance so far and its confidence (the turn-taking engine decides on it). */
  onInterim?: (text: string, confidence?: number, speaker?: number) => void;
  /** Ask for speaker labels (Deepgram `diarize`): each utterance reports the speaker of most of its words. */
  diarize?: boolean;
  /** Deepgram model. Default 'nova-3'. */
  model?: string;
  /** 'en' (default); set 'multi' for multilingual. */
  language?: string;
  /**
   * Silence (ms) Deepgram waits before declaring end-of-speech. Longer is more
   * robust to background noise and mid-sentence pauses, at the cost of that
   * much extra reply latency. Default 250 — short pauses that split a sentence
   * are rejoined by the incomplete-sentence hold and segment assembly below.
   */
  endpointingMs?: number;
  /**
   * Finalized transcripts whose Deepgram confidence is below this are dropped
   * as noise / background speech rather than answered. Default 0.5; 0 disables.
   */
  minConfidence?: number;
  /**
   * An interim transcript only counts as the caller interrupting once it has
   * this many words, so a cough or a stray word from the background doesn't
   * cut the assistant off. Pure acknowledgements ("uh huh", "okay") never
   * count. The finalized transcript is still a barge-in backstop. Default 2.
   */
  bargeInMinWords?: number;
  /** The provider closed the socket (or it errored) while the call was still using it. Not called after our own close(). */
  onClose?: () => void;
  /**
   * How long an incomplete-looking transcript (see looksIncomplete) waits for
   * the caller to carry on before it's answered anyway. Default 900.
   */
  incompleteHoldMs?: number;
  /**
   * Which language's word lists and punctuation the backchannel, echo and
   * incomplete-sentence rules use. Default 'en' (today's rules, unchanged).
   * Independent of `language`, which is what Deepgram is asked to recognise.
   */
  voiceLanguage?: VoiceLanguage;
  debug?: boolean;
}

/** The speaker of most of these words (Deepgram diarization), if they carry speaker labels. */
export function dominantSpeaker(words: unknown): number | undefined {
  if (!Array.isArray(words)) return undefined;
  const n = new Map<number, number>();
  for (const w of words) if (typeof w?.speaker === 'number') n.set(w.speaker, (n.get(w.speaker) ?? 0) + 1);
  let best: number | undefined, most = 0;
  for (const [s, c] of n) if (c > most) { best = s; most = c; }
  return best;
}

function dgUrl(model: string, language: string, endpointingMs: number, diarize = false): string {
  return 'https://api.deepgram.com/v1/listen?' + new URLSearchParams({
    ...(diarize ? { diarize: 'true' } : {}),
    model, language,
    encoding: 'mulaw', sample_rate: '8000', channels: '1',
    endpointing: String(endpointingMs), interim_results: 'true', utterance_end_ms: '1000',
    smart_format: 'true',
    // Emits SpeechStarted as soon as voice activity is detected, which beats
    // even the first interim Results message. Drives barge-in.
    vad_events: 'true',
  });
}

export type SpeechStartReason = 'vad' | 'interim';

// One-word interruptions that are never a cough or a stray word: they stop the
// assistant on a single recognised word (the ≥ bargeInMinWords rule is for the rest).
// Kept short on purpose: "no", "hello", "sorry" are common in line noise and the greeting.
export const STOP_WORDS = new Set(['stop', 'wait', 'hold', 'रुको', 'रुकिए', 'रुकिये', 'रुकें', 'ruko', 'rukiye']);

/** With interim barge-in on, interim text needs at least this many words, and this confidence. */
export const INTERIM_MIN_WORDS = 3;

export interface BargeDecision {
  text: string;
  words: number;
  threshold: number;
  interrupt: boolean;
  /** Deepgram's confidence for the words, when known (interim and final results carry it). */
  confidence?: number;
  /** Which word list the words matched: listener feedback, a stop word, or neither. */
  lexicon: 'backchannel' | 'stop' | 'none';
  /** enough_words | stop_word | too_few_words | backchannel | echo | low_confidence | too_short */
  reason: 'enough_words' | 'stop_word' | 'too_few_words' | 'backchannel' | 'echo' | 'low_confidence' | 'too_short';
}

// LOW interruption sensitivity (noisy rooms, TV, other people): a caller has to sound like they mean it.
export const LOW_MIN_VOICED_MS = 350;
/** A single stop word interrupts at LOW only when the recogniser is this sure of it. */
export const LOW_STOP_WORD_CONFIDENCE = 0.85;
// Backchannels at LOW: the usual lists plus the common Indian-English ones, in either script.
const LOW_BACKCHANNEL = new Set(['yes', 'ya', 'yaa', 'haan', 'ji', 'accha', 'hmm', 'ok']);

/** "haan", "ok ji", "yes" — listener feedback, with the wider LOW list. */
export function isBackchannelLow(text: string, lang: VoiceLanguage): boolean {
  if (isBackchannel(text, lang)) return true;
  const words = wordsOf(text.replace(/-/g, ''), lang);
  return words.length > 0 && words.length <= 3 && words.every(w => LOW_BACKCHANNEL.has(w) || BACKCHANNEL_WORDS.has(w) || HINDI_BACKCHANNEL_WORDS.has(w) || DRAVIDIAN_BACKCHANNEL_WORDS.has(w));
}

/** Whether recognised words heard while the assistant speaks are a real interruption, and why. */
export function bargeInDecision(
  text: string, minWords: number, lang: VoiceLanguage, isEcho?: (t: string) => boolean,
  gate: { interim?: boolean; confidence?: number; minConfidence?: number; level?: InterruptionLevel; voicedMs?: number } = {},
): BargeDecision {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  const tokens = text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);
  const backchannel = gate.level === 'low' ? isBackchannelLow(text, lang) : isBackchannel(text, lang);
  const stop = tokens.length > 0 && tokens.length <= 2 && tokens.every(t => STOP_WORDS.has(t));
  const d = (interrupt: boolean, reason: BargeDecision['reason']): BargeDecision => ({
    text: text.slice(0, 60), words, threshold: minWords, interrupt, reason, confidence: gate.confidence,
    lexicon: backchannel ? 'backchannel' : stop ? 'stop' : 'none',
  });
  if (gate.level === 'low') {
    if (backchannel) return d(false, 'backchannel');
    if (isEcho?.(text)) return d(false, 'echo');
    if (gate.voicedMs !== undefined && gate.voicedMs < LOW_MIN_VOICED_MS) return d(false, 'too_short');
    if (gate.confidence !== undefined && gate.minConfidence && gate.confidence < gate.minConfidence) return d(false, 'low_confidence');
    if (tokens.length >= Math.max(minWords, 2)) return d(true, 'enough_words');
    // One word: only a stop word the recogniser is sure of. No confidence (Sarvam) = no one-word rule.
    if (tokens.length === 1 && STOP_WORDS.has(tokens[0]!) && gate.confidence !== undefined && gate.confidence >= LOW_STOP_WORD_CONFIDENCE) return d(true, 'stop_word');
    return d(false, 'too_few_words');
  }
  if (backchannel) return d(false, 'backchannel');
  if (isEcho?.(text)) return d(false, 'echo');
  if (gate.interim) {
    if (gate.confidence !== undefined && gate.minConfidence && gate.confidence < gate.minConfidence) return d(false, 'low_confidence');
    if (stop) return d(true, 'stop_word');
    return words >= Math.max(minWords, INTERIM_MIN_WORDS) ? d(true, 'enough_words') : d(false, 'too_few_words');
  }
  return words >= minWords ? d(true, 'enough_words') : d(false, 'too_few_words');
}

// Words a sentence doesn't end on. "I also wanna change my" is a caller
// drawing breath, not a finished request.
const DANGLING_WORDS = new Set([
  'a', 'an', 'the', 'my', 'your', 'our', 'his', 'her', 'their', 'this', 'that', 'some',
  'and', 'or', 'but', 'so', 'because', 'if', 'then', 'also', 'plus',
  'to', 'for', 'of', 'with', 'on', 'at', 'in', 'from', 'about', 'like',
  'i', "i'm", 'im', 'we', 'wanna', 'gonna', 'want', 'need', 'is', 'are', 'was', 'be', 'can', 'could', 'would',
  'um', 'uh', 'er', 'just', 'maybe',
]);

/**
 * True when a finalized transcript reads like the caller stopped mid-thought:
 * no closing punctuation from smart_format, a trailing ellipsis, or a last
 * word sentences don't end on. Such a transcript is held briefly for the
 * rest of the sentence instead of being answered — answering a fragment is
 * what makes the assistant and caller talk over each other.
 */
export function looksIncomplete(text: string, lang: VoiceLanguage = 'en'): boolean {
  const t = text.trim();
  if (!t) return false;
  if (/(\.\.\.|…)$/.test(t)) return true;
  // A number at the end ("…my number is 847-555-0123.") is a finished thought.
  const lastToken = t.split(/\s+/).pop() ?? '';
  if (lang !== 'en') {
    // Hindi / Hinglish: a dangling English or Hindi word ("मेरा", "aur").
    // Missing punctuation alone doesn't count — Hindi STT output is often
    // unpunctuated, and holding every utterance would add latency to all of
    // them. The STT's own endpointing decides.
    const last = wordsOf(t, lang).pop() ?? '';
    return !/\d/.test(lastToken) && (DANGLING_WORDS.has(last) || HINDI_DANGLING_WORDS.has(last) || DRAVIDIAN_DANGLING_WORDS.has(last));
  }
  const last = t.toLowerCase().replace(/[^a-z'\s]/g, ' ').trim().split(/\s+/).pop() ?? '';
  if (!/\d/.test(lastToken) && DANGLING_WORDS.has(last)) return true;
  return !/[.?!]["')]?$/.test(t);
}

// Listener feedback that shouldn't stop the assistant mid-sentence.
const BACKCHANNEL_WORDS = new Set([
  'uh', 'huh', 'uhhuh', 'um', 'mm', 'mhm', 'mmhmm', 'hmm', 'ok', 'okay', 'right', 'yeah', 'yep', 'yup',
  'sure', 'alright', 'got', 'it', 'i', 'see', 'cool', 'great', 'nice', 'oh',
]);

export function isBackchannel(text: string, lang: VoiceLanguage = 'en'): boolean {
  if (lang !== 'en') {
    // "हाँ जी", "achha theek hai", "ok ji" — English and Hindi feedback mix freely.
    const words = wordsOf(text.replace(/-/g, ''), lang);
    return words.length > 0 && words.length <= 3
      && words.every(w => BACKCHANNEL_WORDS.has(w) || HINDI_BACKCHANNEL_WORDS.has(w) || DRAVIDIAN_BACKCHANNEL_WORDS.has(w));
  }
  const words = text.toLowerCase().replace(/[^a-z\s-]/g, '').replace(/-/g, '').split(/\s+/).filter(Boolean);
  return words.length > 0 && words.length <= 3 && words.every(w => BACKCHANNEL_WORDS.has(w));
}

// Words that only hold the floor ("Well,", "Um, so"). Said on their own
// while the assistant is quiet they're the start of a sentence, not a turn.
const DISCOURSE_WORDS = new Set(['well', 'so', 'um', 'uh', 'umm', 'uhh', 'er', 'hmm', 'and', 'but', 'like', 'also', 'then', 'actually']);

export function isDiscourseOnly(text: string, lang: VoiceLanguage = 'en'): boolean {
  if (lang !== 'en') {
    const words = wordsOf(text, lang);
    return words.length > 0 && words.length <= 3
      && words.every(w => DISCOURSE_WORDS.has(w) || HINDI_DISCOURSE_WORDS.has(w) || DRAVIDIAN_DISCOURSE_WORDS.has(w));
  }
  const words = text.toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean);
  return words.length > 0 && words.length <= 3 && words.every(w => DISCOURSE_WORDS.has(w));
}

/**
 * Whether `heard` is (mostly) a replay of what the assistant said — its own
 * audio leaking back through a speakerphone into the caller's microphone.
 * Needs 4+ words, most of them from what was just spoken, so a caller
 * picking an option the assistant read out ("all four") isn't mistaken
 * for echo.
 */
export function isEchoOf(heard: string, spoken: string, lang: VoiceLanguage = 'en'): boolean {
  // Devanagari survives normalisation for Hindi lines; the English filter
  // would reduce a Hindi echo to nothing and never match it.
  const norm = lang === 'en'
    ? (s: string) => s.toLowerCase().replace(/[^a-z0-9'\s]/g, ' ').split(/\s+/).filter(Boolean)
    : (s: string) => s.toLowerCase().replace(/[^\p{L}\p{M}\p{N}'\s]/gu, ' ').split(/\s+/).filter(Boolean);
  const h = norm(heard);
  if (h.length < 4) return false;
  const spokenWords = norm(spoken);
  const said = new Set(spokenWords);
  if (!said.size) return false;
  if (h.filter(w => said.has(w)).length / h.length < 0.75) return false;
  if (lang === 'en') return true;
  // Hindi's short function words (मैं, से, कर, है, हूँ…) are in nearly every
  // sentence, so a caller's own question ("क्या मैं किसी से बात कर सकता हूँ?")
  // shares most of its words with whatever the assistant just said. An echo
  // also keeps the assistant's word order: require most word pairs to match.
  const pairs = (ws: string[]) => ws.slice(1).map((w, i) => `${ws[i]} ${w}`);
  const saidPairs = new Set(pairs(spokenWords));
  const heardPairs = pairs(h);
  return heardPairs.filter(p => saidPairs.has(p)).length / heardPairs.length >= 0.6;
}

/**
 * smart_format reads a spoken phone number as money: "five five five, two
 * one four, three eight seven six" → "$55,521,438.76". A "dollar amount"
 * with exactly 10 (or 1 + 10) digits is a phone number; rewrite it so the
 * agent can use it. It does the same to model years: "twenty nineteen" →
 * "$20.19" or "2,019"; those go back to "2019".
 */
export function fixPhoneNumbers(text: string): string {
  return text
    .replace(/\$\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?/g, (m) => {
      let d = m.replace(/\D/g, '');
      if (d.length === 11 && d.startsWith('1')) d = d.slice(1);
      return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : m;
    })
    .replace(/\$(19|20)\.(\d{2})\b/g, '$1$2')
    .replace(/\b([12]),(\d{3})\b(?!,\d)/g, (m, a, b) => (/^(19|20)\d\d$/.test(a + b) ? a + b : m));
}

/** Which STT signal ended the caller's speech, and when it arrived (performance.now()). For the per-turn latency timeline. */
/** `confidence` (0–1) and `speechMs` (voiced audio in the utterance) are set when the provider knows them. */
/** `holdMs`: how long the adapter held the finished transcript before releasing it (0 = none; absent = not measured). */
export interface EndInfo { signal: string; at: number; confidence?: number; speechMs?: number; holdMs?: number; /** Engine: the caller's last voice on the line → the turn released (ms). */ quietMs?: number; /** Diarized speaker of most of the words, when the STT labels speakers. */ speaker?: number }
export type OnTranscript = (text: string, end?: EndInfo) => void;

export interface Stt {
  sendAudio(buf: ArrayBuffer): void;
  close(): void;
  /** Finalize the words heard so far now, rather than at the provider's own endpoint. */
  finalize?(): void;
}

const STABLE_MS = 1000;

export async function createDeepgramSTT(
  opts: SttOptions,
  onTranscript: OnTranscript,
  onSpeechStart?: (reason: SpeechStartReason) => void,
): Promise<Stt> {
  const {
    apiKey, model = 'nova-3', language = 'en', debug = false,
    endpointingMs = 250, minConfidence = 0.5, bargeInMinWords = 2, incompleteHoldMs = 900, statementHoldMs = 400, isEcho, onActivity, onClose,
    voiceLanguage: lang = 'en',
  } = opts;
  if (!apiKey) throw new Error('Missing DEEPGRAM_API_KEY');

  const resp = await fetch(dgUrl(model, language, endpointingMs, opts.diarize), {
    headers: { Upgrade: 'websocket', Authorization: `Token ${apiKey}` },
  });
  const ws = resp.webSocket;
  if (!ws) throw new Error('Deepgram did not accept the WebSocket upgrade');
  ws.accept();

  let isOpen = true;

  // Track the latest (possibly still-changing) interim transcript text, plus
  // when the current utterance started, so either UtteranceEnd or speech_final
  // — whichever fires first — can trigger onTranscript() with the freshest
  // text instead of always waiting on a final Results message.
  //
  // `finalized` guards against firing onTranscript() twice for the same
  // utterance. Deepgram can emit UtteranceEnd and the speech_final Results
  // message in either order, and the speech_final message often repeats the
  // same trailing text UtteranceEnd already used. We only treat incoming
  // text as the *start* of a new utterance when it arrives on an interim
  // (is_final: false) message — that's the one message type Deepgram only
  // sends for genuinely new/continuing speech, never as a trailing
  // confirmation of an utterance we already finalized. This also keeps
  // `utteranceStart` from going stale: it's reset in lockstep with
  // `lastText`/`finalized` instead of drifting across utterance boundaries.
  let lastText = '';
  // Deepgram finalizes a long utterance in pieces: each is_final Results
  // carries only the words since the previous one, and speech_final carries
  // just the last piece. The utterance is all of them joined — taking only
  // the last piece turned "What times do you have Tuesday morning for an oil
  // change?" into "Tuesday morning for an oil change?".
  let segments: string[] = [];
  // Audio time (s) up to which speech has been finalized. A final Results
  // message that starts at or after it is new speech, even when no interim
  // came first — with short endpointing a quick utterance can arrive as
  // is_final straight away, and treating it as a trailing confirmation of
  // the previous utterance dropped it entirely.
  let finalizedUntil = 0;
  let lastEnd = 0;
  let lastConfidence = 1;
  let utteranceStart = 0;
  // Audio time (s) where this utterance's first words began; -1 = none yet. With lastEnd it gives the voiced span.
  let speechFrom = -1;
  let finalized = false;
  // Barge-in fires at most once per utterance. SpeechStarted and the first
  // interim both signal the same thing and can both arrive; whichever is
  // first wins and the other is ignored until the next finalize().
  // Per signal: the VAD one (ignored unless VAD barge-in is on) must not use up the
  // announcement the interim words need, or barge-in only ever fires at the final.
  const announced = new Set<SpeechStartReason>();

  const announceSpeech = (reason: SpeechStartReason) => {
    // Interim barge-in off: one announcement per utterance whichever signal comes first (the historical behaviour:
    // the VAD signal arrives first and uses it up, so only the final transcript could interrupt, seconds late).
    // At LOW interruption sensitivity each signal has its own: the VAD one is ignored by the relay, and the
    // interim words, which must clear the LOW word / confidence / backchannel gates, stop the assistant as soon as they arrive.
    const perSignal = opts.interimBargeIn || opts.interruption?.() === 'low';
    if (perSignal ? announced.has(reason) : announced.size) return;
    announced.add(reason);
    if (debug) console.log(`[dg stt] speech-start (${reason})`);
    onSpeechStart?.(reason);
  };

  // Deepgram sometimes keeps re-sending the same finished interim for
  // seconds before it endpoints (SVT: 6–9 s on "Jordan Lee. It's a 2018
  // Mazda three."). When an interim that ends a sentence repeats unchanged
  // for STABLE_MS, ask Deepgram to Finalize: it flushes the words as an
  // is_final (from_finalize), which we treat as the end of the utterance.
  // Finalizing locally instead split utterances — Deepgram's later final
  // repeated the early words and looked stale, so the rest was dropped.
  let stableTimer: ReturnType<typeof setTimeout> | undefined;
  let lastInterim = '';
  const clearStable = () => { if (stableTimer) clearTimeout(stableTimer); stableTimer = undefined; };

  // A fragment waiting for the rest of its sentence (see looksIncomplete).
  let held = '';
  let endInfo: EndInfo | undefined;
  // Speaker labels of this utterance's final words (diarize), and of the latest interim.
  const finalSpeakers: unknown[] = [];
  let interimSpeaker: number | undefined;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  let tentative = false;
  let holdStartedAt = 0;
  const cancelTentative = () => { if (tentative) { tentative = false; opts.onTentativeCancel?.(); } };
  const releaseHeld = () => {
    holdTimer = undefined;
    tentative = false;
    const text = held;
    held = '';
    if (text) {
      console.log(`[dg stt] releasing held text: "${text}"`);
      onTranscript(text, endInfo && { ...endInfo, holdMs: Math.round(performance.now() - holdStartedAt) });
    }
  };

  const finalize = (text: string, reason: 'speech_final' | 'utterance_end' | 'stable', confidence: number) => {
    if (!text || finalized) return;
    finalized = true;
    clearStable();
    lastInterim = '';
    if (confidence < minConfidence) {
      // Most likely background noise or a voice that isn't the caller's.
      console.log(`[dg stt] dropped low-confidence transcript (${confidence.toFixed(2)} < ${minConfidence}): "${text}"`);
      lastText = '';
      segments = [];
      finalizedUntil = lastEnd;
      utteranceStart = 0;
      speechFrom = -1;
      announced.clear();
      finalSpeakers.length = 0;
      interimSpeaker = undefined;
      return;
    }
    const speaker = dominantSpeaker(finalSpeakers) ?? interimSpeaker;
    finalSpeakers.length = 0;
    interimSpeaker = undefined;
    endInfo = { signal: reason, at: performance.now(), confidence, ...(speechFrom >= 0 ? { speechMs: Math.max(0, (lastEnd - speechFrom) * 1000) } : {}), ...(speaker !== undefined ? { speaker } : {}) };
    speechFrom = -1;
    const ms = utteranceStart ? Date.now() - utteranceStart : -1;
    console.log(`[dg stt] ⏱ transcript-finalized (${reason}): ${ms}ms — "${text}"`);
    lastText = '';
    segments = [];
    finalizedUntil = lastEnd;
    utteranceStart = 0;
    announced.clear();
    if (holdTimer) clearTimeout(holdTimer);
    holdTimer = undefined;
    cancelTentative();
    const combined = [held, text].filter(Boolean).join(' ');
    // A finished statement of a few words is often followed by a question
    // after a breath ("…one or two off the road at a time. Is there a fleet
    // discount?"); answering at the full stop talks over the question.
    // Questions and short answers ("Two works.") go straight through.
    const statementHold = statementHoldMs > 0 && endsSentence(combined, lang, '.!') && combined.split(/\s+/).length >= 4;
    const incomplete = looksIncomplete(combined, lang);
    if ((incompleteHoldMs > 0 && incomplete) || statementHold) {
      held = combined;
      holdTimer = setTimeout(releaseHeld, incomplete ? incompleteHoldMs : statementHoldMs);
      if (debug) console.log(`[dg stt] holding ${statementHold && !incomplete ? 'statement' : 'incomplete'} "${combined}"`);
      holdStartedAt = performance.now();
      if (opts.onTentative) { tentative = true; opts.onTentative(combined, endInfo); }
      return;
    }
    held = '';
    onTranscript(combined, endInfo && { ...endInfo, holdMs: 0 });
  };

  ws.addEventListener('message', (event: MessageEvent) => {
    try {
      const msg = JSON.parse(event.data as string);

      if (msg.type === 'SpeechStarted') {
        if (!utteranceStart) utteranceStart = Date.now();
        clearStable();  // more speech coming — wait for its words
        // Speaking again while a fragment is held: give the words time to
        // arrive (the interim clears the timer) rather than releasing the
        // fragment now — but not forever, in case it was only noise.
        if (holdTimer) { clearTimeout(holdTimer); holdTimer = setTimeout(releaseHeld, 1500); cancelTentative(); }
        announceSpeech('vad');
        return;
      }

      if (msg.type === 'Results') {
        const text = msg.channel?.alternatives?.[0]?.transcript?.trim();
        const confidence = typeof msg.channel?.alternatives?.[0]?.confidence === 'number'
          ? msg.channel.alternatives[0].confidence as number : 1;
        if (debug) {
          console.log(`[dg stt] Results is_final=${!!msg.is_final} speech_final=${!!msg.speech_final} text="${text ?? ''}"`);
        }
        if (typeof msg.start === 'number' && typeof msg.duration === 'number') {
          if (msg.is_final && text && finalized && msg.start >= finalizedUntil - 0.01) {
            // New speech that skipped the interim stage.
            finalized = false;
            segments = [];
            if (!utteranceStart) utteranceStart = Date.now();
          }
          if (text && speechFrom < 0) speechFrom = msg.start;
          lastEnd = Math.max(lastEnd, msg.start + msg.duration);
        }
        if (text) onActivity?.();
        if (text) {
          if (!msg.is_final) {
            // Interim result: reliable signal of new/ongoing speech. Only
            // stamp a fresh utteranceStart if we're not already mid-utterance
            // (lastText empty) or just finalized one (finalized true).
            if (!lastText || finalized) utteranceStart = Date.now();
            // The caller carried on — the held fragment will be joined to
            // this utterance when it finalizes.
            if (holdTimer) { clearTimeout(holdTimer); holdTimer = undefined; cancelTentative(); }
            if (finalized) segments = [];
            lastText = [...segments, text].join(' ');
            lastConfidence = confidence;
            finalized = false;
            interimSpeaker = dominantSpeaker(msg.channel?.alternatives?.[0]?.words) ?? interimSpeaker;
            opts.onInterim?.(lastText, confidence, interimSpeaker);
            if (text !== lastInterim) {
              lastInterim = text;
              clearStable();
            } else if (!stableTimer && endsSentence(text, lang) && !looksIncomplete(lastText, lang)) {
              stableTimer = setTimeout(() => {
                stableTimer = undefined;
                if (isOpen && !finalized) {
                  if (debug) console.log(`[dg stt] interim stable ${STABLE_MS}ms — Finalize`);
                  ws.send(JSON.stringify({ type: 'Finalize' }));
                }
              }, STABLE_MS);
            }
            // Barge-in once there are enough words to be a real interruption
            // — and not just the caller saying "mm-hmm" while listening.
            const verdict = bargeInDecision(text, bargeInMinWords, lang, isEcho, {
              interim: opts.interimBargeIn, confidence, minConfidence, level: opts.interruption?.(),
              voicedMs: typeof msg.duration === 'number' ? msg.duration * 1000 : undefined,
            });
            opts.onBargeDecision?.(verdict);
            if (verdict.interrupt) announceSpeech('interim');
          } else if (!finalized) {
            // is_final but not (yet) speech_final, and we haven't already
            // finalized this utterance — keep lastText fresh as a fallback
            // for UtteranceEnd, but don't finalize here: is_final alone can
            // fire mid-sentence on an endpointing pause, truncating the
            // transcript. speech_final (checked below) is Deepgram's actual
            // end-of-utterance signal.
            // Skip a piece already consumed by an earlier finalize
            // (UtteranceEnd can close an utterance before its last is_final
            // arrives) — it would be spoken twice.
            const stale = typeof msg.start === 'number' && msg.start < finalizedUntil - 0.01;
            if (!msg.speech_final && !stale) segments.push(text);
            if (!stale) for (const w of msg.channel?.alternatives?.[0]?.words ?? []) finalSpeakers.push(w);
            lastText = [...segments, ...(msg.speech_final ? [text] : [])].join(' ');
            lastConfidence = confidence;
          }
          // If finalized is already true, this is a trailing confirmation
          // Results message for an utterance UtteranceEnd already closed —
          // ignore it for state purposes so we don't double-fire.
        }
        if (msg.speech_final && !finalized) {
          const full = [...segments, text ?? ''].filter(Boolean).join(' ');
          if (full) finalize(full, 'speech_final', confidence);
        } else if (msg.from_finalize && msg.is_final && !finalized && lastText) {
          finalize(lastText, 'stable', lastConfidence);
        }
        return;
      }

      if (msg.type === 'UtteranceEnd') {
        if (debug) console.log(`[dg stt] UtteranceEnd lastText="${lastText}" finalized=${finalized}`);
        if (lastText) {
          finalize(lastText, 'utterance_end', lastConfidence);
        } else {
          // Speech was detected but produced no transcript (noise, a cough, a
          // word Deepgram couldn't place). finalize() never runs, so reset the
          // barge-in latch here — otherwise one unintelligible noise would
          // suppress barge-in for the rest of the call.
          announced.clear();
        }
        return;
      }
    } catch (e: any) {
      console.error('[dg stt] parse error', e?.message || e);
    }
  });

  const dropped = () => { const was = isOpen; isOpen = false; if (was) onClose?.(); };
  ws.addEventListener('close', dropped);
  ws.addEventListener('error', (e: any) => { console.error('[dg stt]', e?.message || e); dropped(); });

  return {
    sendAudio: (buf: ArrayBuffer) => { if (isOpen) ws.send(buf); },
    close: () => { isOpen = false; if (holdTimer) clearTimeout(holdTimer); clearStable(); try { ws.close(); } catch {} },
    finalize: () => { if (isOpen && !finalized && lastText) { clearStable(); ws.send(JSON.stringify({ type: 'Finalize' })); } },
  };
}

// ── Flux (DG_MODEL=flux-general-en) ─────────────────────────────────────────
// Deepgram's conversational model decides end-of-turn itself from how the
// sentence sounds and reads, instead of a fixed silence window. That
// replaces endpointing, the incomplete-sentence hold and segment assembly
// above: one EndOfTurn carries the whole turn.
// https://developers.deepgram.com/docs/flux/nova-3-migration

// Flux wants ~80 ms chunks; Twilio sends 20 ms (160 bytes of 8 kHz µ-law).
const FLUX_CHUNK_BYTES = 640;

export async function createDeepgramFluxSTT(
  opts: SttOptions & { eotThreshold?: number; eotTimeoutMs?: number },
  onTranscript: OnTranscript,
  onSpeechStart?: (reason: SpeechStartReason) => void,
): Promise<Stt> {
  const { apiKey, model = 'flux-general-en', debug = false, minConfidence = 0.5, bargeInMinWords = 2, isEcho, onClose } = opts;
  if (!apiKey) throw new Error('Missing DEEPGRAM_API_KEY');
  const url = 'https://api.deepgram.com/v2/listen?' + new URLSearchParams({
    model, encoding: 'mulaw', sample_rate: '8000',
    eot_threshold: String(opts.eotThreshold ?? 0.7),
    eot_timeout_ms: String(opts.eotTimeoutMs ?? 3000),
  });
  const resp = await fetch(url, { headers: { Upgrade: 'websocket', Authorization: `Token ${apiKey}` } });
  const ws = resp.webSocket;
  if (!ws) throw new Error(`Deepgram Flux did not accept the WebSocket upgrade (${resp.status})`);
  ws.accept();

  let isOpen = true;
  let pending = new Uint8Array(0);
  let announcedTurn = -1;
  let turnStartedAt = 0;

  ws.addEventListener('message', (event: MessageEvent) => {
    try {
      const msg = JSON.parse(event.data as string);
      if (msg.type !== 'TurnInfo') {
        if (debug || msg.type === 'Error') console.log(`[dg flux] ${JSON.stringify(msg).slice(0, 200)}`);
        return;
      }
      const text = String(msg.transcript ?? '').trim();
      const turn = Number(msg.turn_index ?? 0);
      if (debug) console.log(`[dg flux] ${msg.event} #${turn} eot=${msg.end_of_turn_confidence} "${text}"`);
      if (msg.event === 'StartOfTurn' && !turnStartedAt) turnStartedAt = Date.now();
      if (text) opts.onActivity?.();
      if ((msg.event === 'StartOfTurn' || msg.event === 'Update') && text) opts.onInterim?.(text);
      if ((msg.event === 'StartOfTurn' || msg.event === 'Update') && text && announcedTurn !== turn) {
        const verdict = bargeInDecision(text, bargeInMinWords, 'en', isEcho, { interim: opts.interimBargeIn });
        opts.onBargeDecision?.(verdict);
        if (verdict.interrupt) {
          announcedTurn = turn;
          onSpeechStart?.('interim');
        }
      }
      if (msg.event === 'EndOfTurn') {
        const words: { confidence?: number }[] = Array.isArray(msg.words) ? msg.words : [];
        const confidence = words.length ? words.reduce((s, w) => s + (w.confidence ?? 1), 0) / words.length : 1;
        const ms = turnStartedAt ? Date.now() - turnStartedAt : -1;
        turnStartedAt = 0;
        if (!text) return;
        if (confidence < minConfidence) {
          console.log(`[dg flux] dropped low-confidence turn (${confidence.toFixed(2)}): "${text}"`);
          return;
        }
        console.log(`[dg flux] ⏱ end-of-turn (${msg.trigger ?? 'model'}): ${ms}ms — "${text}"`);
        onTranscript(text, { signal: `flux_${msg.trigger ?? 'eot'}`, at: performance.now() });
      }
    } catch (e: any) {
      console.error('[dg flux] parse error', e?.message || e);
    }
  });
  const dropped = () => { const was = isOpen; isOpen = false; if (was) onClose?.(); };
  ws.addEventListener('close', dropped);
  ws.addEventListener('error', (e: any) => { console.error('[dg flux]', e?.message || e); dropped(); });

  return {
    sendAudio: (buf: ArrayBuffer) => {
      if (!isOpen) return;
      const next = new Uint8Array(pending.length + buf.byteLength);
      next.set(pending);
      next.set(new Uint8Array(buf), pending.length);
      if (next.length < FLUX_CHUNK_BYTES) { pending = next; return; }
      pending = new Uint8Array(0);
      ws.send(next.buffer);
    },
    close: () => {
      isOpen = false;
      try { ws.send(JSON.stringify({ type: 'CloseStream' })); } catch {}
      try { ws.close(); } catch {}
    },
  };
}
