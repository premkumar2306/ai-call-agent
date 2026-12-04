// The TurnTakingEngine as a lab policy: the real engine class and the real STT adapters (no holds;
// interims passed through), with the simulator as the host.

import { createDeepgramSTT, createDeepgramFluxSTT, type Stt } from '../../src/durable-objects/stt-deepgram';
import { createSarvamSTT } from '../../src/durable-objects/stt-sarvam';
import { TurnTakingEngine, wordBoundaryMs } from '../../src/services/turn-taking/engine';
import type { InterruptionLevel, VoiceLanguage } from '../../src/services/voice-language';
import type { Policy, PolicyIO } from './sim';

export interface EngineConfig { stt: 'deepgram' | 'sarvam' | 'flux'; lang: VoiceLanguage; level?: InterruptionLevel; patient?: boolean }

export function enginePolicy(cfg: EngineConfig): Policy {
  let io!: PolicyIO;
  let stt: Stt | undefined;
  let engine!: TurnTakingEngine;
  let pausedAt = 0;
  let carry = '';
  let lastCommitted = '';
  return {
    name: `engine ${cfg.stt}`,
    async open(x) {
      io = x;
      engine = new TurnTakingEngine({
        agentBusy: () => io.agent.busy(),
        agentPlaying: () => io.agent.playing(),
        audioPlayedMs: () => io.agent.replyAudioMs(),
        spokenRecently: () => io.agent.spoken(),
        lastAudioEndAt: () => io.agent.lastAudioEndAt(),
        heardAsked: () => !!io.agent.current()?.text.includes('?'),
        pause: () => { if (!io.agent.playing()) return false; pausedAt = io.agent.playedMs(); io.agent.stop('pause'); return true; },
        resume: () => io.agent.resume(wordBoundaryMs(io.agent.clipLevels(), pausedAt)),
        stop: (cause) => {
          if (process.env.NOISE_LAB_DEBUG) { const e = engine as any; const xs = e.voiceLevels.map((v: any) => v.avg).sort((a: number, b: number) => a - b); require('node:fs').appendFileSync('test/noise-lab/report/engine-debug.txt', JSON.stringify({ at: io.now(), cause, callerLevel: e.callerLevel, n: xs.length, p75: xs[Math.floor(xs.length * 0.75)], paused: e.paused }) + '\n'); }
          // Cut in before any of the reply was heard: they weren't finished — withdraw it and join.
          if (cause === 'continuation' && lastCommitted) carry = [lastCommitted, carry].filter(Boolean).join(' ');
          io.agent.stop(cause);
        },
        commit: (text) => {
          if (process.env.NOISE_LAB_DEBUG && false) { const e = engine as any; require('node:fs').appendFileSync('test/noise-lab/report/engine-debug.txt', JSON.stringify({ at: io.now(), commit: true, callerLevel: e.callerLevel, qready: e.quiet.ready, qmed: e.quiet.med, samples: e.callerSamples.length }) + '\n'); } const u = [carry, text].filter(Boolean).join(' '); carry = ''; lastCommitted = u; io.commit(u); },
      }, { lang: cfg.lang, level: cfg.level, patient: cfg.patient, now: () => io.now() });
      const real = globalThis.fetch;
      globalThis.fetch = io.fetch;
      try {
        // minConfidence 0: the engine weighs confidence against the acoustics itself.
        const common = { apiKey: 'lab', minConfidence: 0, onInterim: (t: string, c?: number) => engine.interim(t, c), incompleteHoldMs: 0 };
        const onFinal = (t: string, end?: Parameters<TurnTakingEngine['final']>[1]) => engine.final(t, end);
        stt = cfg.stt === 'flux' ? await createDeepgramFluxSTT({ ...common, model: 'flux-general-en' }, onFinal)
          : cfg.stt === 'sarvam' ? await createSarvamSTT({ ...common, language: cfg.lang }, onFinal)
          : await createDeepgramSTT({ ...common, statementHoldMs: 0, voiceLanguage: cfg.lang, language: cfg.lang === 'en' ? 'en' : 'multi', endpointingMs: 300 }, onFinal);
      } finally {
        globalThis.fetch = real;
      }
    },
    audio(f) {
      engine.audio(f);
      stt?.sendAudio(f.buffer.slice(f.byteOffset, f.byteOffset + f.byteLength) as ArrayBuffer);
    },
    close() {
      stt?.close();
      if (process.env.NOISE_LAB_DEBUG) require('node:fs').appendFileSync('test/noise-lab/report/engine-debug.txt', JSON.stringify({ snr: engine.snrDb, line: engine.lineClass, ...(engine as any).debug?.() }) + '\n');
    },
  };
}
