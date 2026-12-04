// The turn-taking in production today (main @ #137), as a lab policy.
//
// The STT side is the real code: createDeepgramSTT / createSarvamSTT run unmodified against the
// emulator's fake socket (bargeInDecision, holds, endpointing, confidence drop, announce latch).
// The relay side is a line-by-line port of CallRelay's handleSpeechStart, handleTranscript and
// bargeIn (call-relay.ts, the parts that decide; logging and history writes left out), because the
// Durable Object can't run outside workerd. Keep it in step with call-relay.ts until the engine
// replaces both.

import { createDeepgramSTT, createDeepgramFluxSTT, isBackchannel, isBackchannelLow, isDiscourseOnly, isEchoOf, bargeInDecision, type BargeDecision, type EndInfo, type Stt } from '../../src/durable-objects/stt-deepgram';
import { createSarvamSTT } from '../../src/durable-objects/stt-sarvam';
import { PATIENT_ENDPOINTING_MS, type InterruptionLevel, type VoiceLanguage } from '../../src/services/voice-language';
import type { Policy, PolicyIO } from './sim';

const BARGE_IN_MIN_SPEAK_MS = 300;
const BARGE_IN_MIN_SPEAK_LOW_MS = 600;
const PATIENT_SETTLE_MS = 500;
const CONTINUATION_MS = 2000;
const ECHO_TAIL_MS = 1500;

export interface BaselineConfig { stt: 'deepgram' | 'sarvam' | 'flux'; level: InterruptionLevel; endpointing: 'normal' | 'patient'; lang: VoiceLanguage }

export function baselinePolicy(cfg: BaselineConfig): Policy {
  let io!: PolicyIO;
  let stt: Stt | undefined;
  let lastVerdict: BargeDecision | undefined;
  let carryOver = '';
  let lastCommitted = '';
  let turnClosed = false;
  let turnStartAt = 0;
  let firstAudioAt: number | undefined;
  const low = cfg.level === 'low';
  const vadBargeIn = cfg.level === 'high';
  const join = (a: string, b: string) => [a, b].filter(Boolean).join(' ');

  const agentActive = () => io.agent.busy();

  const bargeIn = (cause: string) => {
    const now = io.now();
    if (!turnClosed) {
      turnClosed = true;
      // Cut in almost as soon as the reply began: the caller wasn't finished — withdraw the reply.
      if (!low && (firstAudioAt === undefined || now - firstAudioAt < CONTINUATION_MS) && lastCommitted) {
        carryOver = join(lastCommitted, carryOver);
      }
    }
    io.agent.stop(cause);
  };

  const handleSpeechStart = (reason: 'vad' | 'interim') => {
    if (!agentActive()) return;
    if (reason === 'vad' && !vadBargeIn) return;
    if (io.agent.sinceStart() < (low ? BARGE_IN_MIN_SPEAK_LOW_MS : BARGE_IN_MIN_SPEAK_MS)) return;
    bargeIn(reason === 'interim' ? lastVerdict?.reason ?? 'interim' : 'vad');
  };

  const looksLikeEcho = (text: string) => {
    if (!io.agent.playing() && io.now() - io.agent.lastAudioEndAt() > ECHO_TAIL_MS) return false;
    return isEchoOf(text, io.agent.spoken(), cfg.lang);
  };

  const handleTranscript = (text: string, end?: EndInfo) => {
    if (looksLikeEcho(text)) return;
    if (!agentActive() && isDiscourseOnly(text, cfg.lang)) { carryOver = join(carryOver, text); return; }
    let answering = false;
    if (agentActive() && (low ? isBackchannelLow : isBackchannel)(text, cfg.lang)) {
      const asked = io.agent.current()?.text.includes('?');
      if (!asked) return;
      answering = true;
    }
    if (agentActive() && low && !answering) {
      const v = bargeInDecision(text, 2, cfg.lang, undefined, { level: 'low', confidence: end?.confidence, voicedMs: end?.speechMs });
      if (!v.interrupt) return;
    }
    if (agentActive()) bargeIn('transcript');
    const utterance = join(carryOver, text);
    carryOver = '';
    lastCommitted = utterance;
    turnClosed = false;
    turnStartAt = io.now();
    firstAudioAt = undefined;
    io.commit(utterance);
  };

  return {
    name: `today ${cfg.stt}/${cfg.level}/${cfg.endpointing}`,
    async open(x) {
      io = x;
      const realFetch = globalThis.fetch;
      globalThis.fetch = io.fetch;
      try {
        const common = {
          apiKey: 'lab',
          interruption: () => cfg.level,
          isEcho: looksLikeEcho,
          onBargeDecision: (d: BargeDecision) => { lastVerdict = d; },
          interimBargeIn: false,
        };
        stt = cfg.stt === 'flux'
          // DG_MODEL=flux-general-en in production: Deepgram's end-of-turn model, today's Flux path.
          ? await createDeepgramFluxSTT({ ...common, model: 'flux-general-en' }, handleTranscript, handleSpeechStart)
          : cfg.stt === 'sarvam'
          ? await createSarvamSTT({ ...common, language: cfg.lang, settleMs: cfg.endpointing === 'patient' ? PATIENT_SETTLE_MS : 0 }, handleTranscript, handleSpeechStart)
          : await createDeepgramSTT({ ...common, voiceLanguage: cfg.lang, language: cfg.lang === 'en' ? 'en' : 'multi', endpointingMs: cfg.endpointing === 'patient' ? PATIENT_ENDPOINTING_MS : undefined }, handleTranscript, handleSpeechStart);
      } finally {
        globalThis.fetch = realFetch;
      }
    },
    audio(frame) {
      if (firstAudioAt === undefined && io.agent.playing()) firstAudioAt = io.now();
      void turnStartAt;
      stt?.sendAudio(frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) as ArrayBuffer);
    },
    close() { stt?.close(); },
  };
}
