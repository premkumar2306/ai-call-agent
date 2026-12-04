// Feasibility prototype (lab only, not the engine): today's STT path and end-of-turn, but the
// interruption decision is acoustic-first: an adaptive noise level and a sustained-energy onset
// detector pause the agent; recognised words confirm (stop for good) or the agent resumes.

import { createDeepgramSTT, isBackchannelLow, isEchoOf, type EndInfo, type Stt } from '../../src/durable-objects/stt-deepgram';
import { PATIENT_ENDPOINTING_MS, type VoiceLanguage } from '../../src/services/voice-language';
import { mulawToLinear } from '../../src/durable-objects/audio';
import type { Policy, PolicyIO } from './sim';

export interface ProtoConfig { lang: VoiceLanguage; marginDb?: number; window?: number; resumeMs?: number; minWords?: number; pct?: number; tailPct?: number; tailMarginDb?: number }

export function protoPolicy(cfg: ProtoConfig): Policy {
  let io!: PolicyIO;
  let stt: Stt | undefined;
  const M = cfg.marginDb ?? 6, WIN = cfg.window ?? 11, RESUME = cfg.resumeMs ?? 900;
  const hist: number[] = [];          // recent frame dB (noise estimate)
  const recent: number[] = [];        // last WIN frames: above threshold?
  let noiseDb = -60;
  let tailDb = -60;
  const pw: number[] = [];
  let paused: { at: number; pos: number } | undefined;
  let stopped = false;
  let lastVoiceAt = 0;
  let carry = '';

  const frameDb = (f: Uint8Array) => { let s = 0; for (let i = 0; i < f.length; i++) { const v = mulawToLinear(f[i]!); s += v * v; } return 20 * Math.log10(Math.max(1, Math.sqrt(s / f.length)) / 32768); };
  const echo = (text: string) => (io.agent.playing() || io.now() - io.agent.lastAudioEndAt() < 1500) && isEchoOf(text, io.agent.spoken(), cfg.lang);

  const confirm = (text: string, conf: number | undefined, final: boolean) => {
    if (!io.agent.busy() && !paused) return false;
    if (echo(text) || isBackchannelLow(text, cfg.lang)) return false;
    const words = text.trim().split(/\s+/).filter(Boolean).length;
    if (conf !== undefined && conf < 0.5) return false;
    // Words only count while the line shows directed voice (a paused agent), or on a final with enough words.
    if (!paused && !(final && words >= 3)) return false;
    return words >= (cfg.minWords ?? 2);
  };

  const handleTranscript = (text: string, end?: EndInfo) => {
    if (echo(text)) return;
    if (io.agent.busy() || paused) {
      if (!confirm(text, end?.confidence, true)) return;
      stopped = true; paused = undefined; io.agent.stop('confirmed');
    }
    const u = [carry, text].filter(Boolean).join(' '); carry = '';
    stopped = false;
    io.commit(u);
  };

  return {
    name: 'proto',
    async open(x) {
      io = x;
      const real = globalThis.fetch; globalThis.fetch = io.fetch;
      try {
        stt = await createDeepgramSTT({
          apiKey: 'lab', voiceLanguage: cfg.lang, language: 'en', endpointingMs: PATIENT_ENDPOINTING_MS, interruption: () => 'low', interimBargeIn: false,
          isEcho: echo,
          onBargeDecision: (d) => {
            if (paused && !stopped && confirm(d.text, d.confidence, false)) { stopped = true; paused = undefined; }   // stays stopped
          },
        }, handleTranscript, () => {});
      } finally { globalThis.fetch = real; }
    },
    audio(f) {
      // Level of the last 200 ms (power average) against the line's own recent history: the median (noise)
      // and the loud tail (the noise's own bursts), so the false-alarm rate is bounded by construction.
      const d = frameDb(f);
      pw.push(10 ** (d / 10)); if (pw.length > 10) pw.shift();
      const avg = 10 * Math.log10(pw.reduce((a, b) => a + b, 0) / pw.length);
      const th = Math.max(noiseDb + M, tailDb + (cfg.tailMarginDb ?? 1));
      const voiced = d > noiseDb + 3;
      recent.push(voiced ? 1 : 0); if (recent.length > WIN) recent.shift();
      if (!paused) { hist.push(avg); if (hist.length > 400) hist.shift(); }
      if (hist.length >= 25 && (hist.length % 5 === 0)) { const s = [...hist].sort((a, b) => a - b); noiseDb = s[Math.floor(s.length * 0.5)]!; tailDb = s[Math.floor(s.length * (cfg.tailPct ?? 0.99))]!; }
      if (voiced) lastVoiceAt = io.now();
      const onset = hist.length >= 25 && avg > th;
      if (onset && io.agent.playing() && !paused && io.agent.sinceStart() > 400) {
        paused = { at: io.now(), pos: io.agent.playedMs() };
        io.agent.stop('pause');
      }
      // Resume when the voice that paused us has stopped (or it never turned into words): not a turn.
      const frac = recent.reduce((a, b) => a + b, 0) / recent.length;
      if (paused && !stopped && ((io.now() - lastVoiceAt > 300 && io.now() - paused.at > 500) || (io.now() - paused.at > RESUME && frac < 0.5) || io.now() - paused.at > 1500)) {
        io.agent.resume(Math.max(0, paused.pos - 300));
        paused = undefined;
      }
      stt?.sendAudio(f.buffer.slice(f.byteOffset, f.byteOffset + f.byteLength) as ArrayBuffer);
    },
    close() { stt?.close(); },
  };
}
