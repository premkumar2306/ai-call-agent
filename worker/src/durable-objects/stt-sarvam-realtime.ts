// Sarvam's realtime streaming STT (saaras:v4) for the turn-taking engine.
// Same contract as the engine's Deepgram socket: live partial words go to
// onInterim, each finished utterance to onTranscript, speech starts to
// onSpeechStart. Holds, confidence and barge-in are the engine's, not this adapter's.
//
// Protocol (docs.sarvam.ai, "Realtime Streaming Speech-to-Text API"):
//   wss://api.sarvam.ai/speech-to-text-realtime/ws?language_code=hi-IN&model=saaras:v4&mode=…
//     &stream_type=fast&endpointing=vad&encoding=mulaw&sample_rate=8000&silence_duration_ms=…
//   header  api-subscription-key: <SARVAM_API_KEY>
//   send    binary frames of raw audio (here: the carrier's 8 kHz µ-law, as it arrives); {"event":"end"} to finish
//   receive {"event":"vad.speech_start"} / {"event":"vad.speech_end"}
//           {"event":"transcript.partial","text":"…"}   while the caller is still talking
//           {"event":"transcript.final","text":"…","words":[…]}
//           {"event":"error","code":"…","is_fatal":bool,"message":"…"}
//
// Unlike the older /speech-to-text/ws socket (stt-sarvam.ts), nothing is decoded
// or resampled and there is no batching: each 20 ms frame goes out as it arrives.

import type { EndInfo, OnTranscript, SpeechStartReason, Stt } from './stt-deepgram';
import { sarvamSttLanguage } from './stt-sarvam';
import type { VoiceLanguage } from '../services/voice-language';

export const SARVAM_REALTIME_STT_URL = 'https://api.sarvam.ai/speech-to-text-realtime/ws';
export const DEFAULT_SARVAM_REALTIME_MODEL = 'saaras:v4';
/** Silence that ends an utterance on Sarvam's side. The engine judges the end of the turn itself. */
export const SARVAM_REALTIME_SILENCE_MS = 300;

export interface SarvamRealtimeSttOptions {
  apiKey: string;
  language: VoiceLanguage;
  /** saaras:v4 (default) or saaras:v3-realtime (SARVAM_RT_STT_MODEL). */
  model?: string;
  /** Silence (ms) that finalizes an utterance. Default SARVAM_REALTIME_SILENCE_MS. */
  silenceMs?: number;
  /** Every partial: the utterance so far (no confidence: Sarvam doesn't give one). */
  onInterim?: (text: string, confidence?: number) => void;
  onActivity?: () => void;
  /** The socket closed or errored while the call was still using it (not after our own close()). */
  onClose?: () => void;
  debug?: boolean;
}

export function sarvamRealtimeUrl(opts: Pick<SarvamRealtimeSttOptions, 'language' | 'model' | 'silenceMs'>): string {
  const { languageCode, mode } = sarvamSttLanguage(opts.language);
  const model = opts.model || DEFAULT_SARVAM_REALTIME_MODEL;
  return `${SARVAM_REALTIME_STT_URL}?` + new URLSearchParams({
    language_code: languageCode,
    model,
    mode,
    stream_type: 'fast',
    endpointing: 'vad',
    encoding: 'mulaw',
    sample_rate: '8000',
    silence_duration_ms: String(opts.silenceMs ?? SARVAM_REALTIME_SILENCE_MS),
    // Word times on each final (saaras:v4 only; the engine's diagnostics use them).
    ...(model === 'saaras:v4' ? { timestamp_granularity: 'word' } : {}),
  });
}

export async function createSarvamRealtimeSTT(
  opts: SarvamRealtimeSttOptions,
  onTranscript: OnTranscript,
  onSpeechStart?: (reason: SpeechStartReason) => void,
): Promise<Stt> {
  const { apiKey, debug = false, onActivity, onClose } = opts;
  if (!apiKey) throw new Error('Missing SARVAM_API_KEY');

  const resp = await fetch(sarvamRealtimeUrl(opts), {
    headers: { Upgrade: 'websocket', 'api-subscription-key': apiKey },
  });
  const ws = resp.webSocket;
  if (!ws) throw new Error(`Sarvam realtime STT did not accept the WebSocket upgrade (${resp.status})`);
  ws.accept();

  let isOpen = true;
  let startedAt = 0;      // Date.now() at vad.speech_start
  let endedAt = 0;        // performance.now() at vad.speech_end
  let speechMs: number | undefined;

  ws.addEventListener('message', (event: MessageEvent) => {
    if (typeof event.data !== 'string') return;
    try {
      const msg = JSON.parse(event.data);
      if (debug) console.log(`[sarvam rt] ${event.data.slice(0, 200)}`);
      switch (msg.event) {
        case 'vad.speech_start':
          startedAt = Date.now();
          endedAt = 0;
          onActivity?.();
          onSpeechStart?.('vad');
          return;
        case 'vad.speech_end':
          endedAt = performance.now();
          speechMs = startedAt ? Date.now() - startedAt : undefined;
          return;
        case 'transcript.partial': {
          const text = String(msg.text ?? '').trim();
          if (!text) return;
          onActivity?.();
          opts.onInterim?.(text);
          return;
        }
        case 'transcript.final': {
          const text = String(msg.text ?? '').trim();
          const end: EndInfo = { signal: endedAt ? 'speech_end' : 'transcript', at: endedAt || performance.now(), ...(speechMs !== undefined ? { speechMs } : {}) };
          startedAt = 0; endedAt = 0; speechMs = undefined;
          if (!text) return;
          onActivity?.();
          onTranscript(text, end);
          return;
        }
        case 'error':
          console.error(`[sarvam rt] error ${msg.code ?? ''}${msg.is_fatal ? ' (fatal)' : ''}: ${String(msg.message ?? '').slice(0, 200)}`);
          return;
      }
    } catch (e: any) {
      console.error('[sarvam rt] parse error', e?.message || e);
    }
  });
  ws.addEventListener('close', (e: any) => {
    const was = isOpen;
    isOpen = false;
    if (was) { console.warn(`[sarvam rt] socket closed (${e?.code ?? ''} ${e?.reason ?? ''})`); onClose?.(); }
  });
  ws.addEventListener('error', (e: any) => {
    const was = isOpen;
    isOpen = false;
    console.error('[sarvam rt]', e?.message || e);
    if (was) onClose?.();
  });

  return {
    sendAudio: (buf: ArrayBuffer) => {
      if (!isOpen) return;
      try { ws.send(buf); } catch (e: any) { console.error('[sarvam rt] send', e?.message || e); }
    },
    close: () => {
      if (!isOpen) return;
      isOpen = false;
      try { ws.send(JSON.stringify({ event: 'end' })); } catch {}
      try { ws.close(); } catch {}
    },
  };
}
