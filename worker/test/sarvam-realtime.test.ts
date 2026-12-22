import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSarvamRealtimeSTT, sarvamRealtimeUrl } from '../src/durable-objects/stt-sarvam-realtime';
import { createStt } from '../src/durable-objects/voice-providers';
import { STT_PROVIDERS, STT_STREAMING, resolveTuning, type VoiceSettings } from '../src/services/voice-language';
import type { Env } from '../src/types';

/** Stands in for the WebSocket a Workers fetch() upgrade returns. */
class FakeSocket {
  sent: any[] = [];
  closed = false;
  accepted = false;
  private listeners: Record<string, ((e: any) => void)[]> = {};
  accept() { this.accepted = true; }
  addEventListener(type: string, fn: (e: any) => void) { (this.listeners[type] ??= []).push(fn); }
  send(data: any) { this.sent.push(data); }
  close() { this.closed = true; }
  emit(msg: unknown) { for (const fn of this.listeners.message ?? []) fn({ data: JSON.stringify(msg) }); }
  fire(type: string) { for (const fn of this.listeners[type] ?? []) fn({}); }
}

function mockUpgrade() {
  const socket = new FakeSocket();
  const calls: { url: string; init: any }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => { calls.push({ url, init }); return { status: 101, webSocket: socket } as any; }));
  return { socket, calls };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const HI: VoiceSettings = { language: 'hi', sttProvider: 'sarvam', ttsProvider: 'sarvam' };

describe('Sarvam realtime STT (turn-taking engine)', () => {
  it('connects to the realtime socket with phone audio as-is, fast partials and word times', async () => {
    const { calls, socket } = mockUpgrade();
    await createSarvamRealtimeSTT({ apiKey: 'sk', language: 'hi-en' }, () => {});
    expect(socket.accepted).toBe(true);
    const url = new URL(calls[0].url);
    expect(url.origin + url.pathname).toBe('https://api.sarvam.ai/speech-to-text-realtime/ws');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      language_code: 'hi-IN', model: 'saaras:v4', mode: 'codemix', stream_type: 'fast', endpointing: 'vad',
      encoding: 'mulaw', sample_rate: '8000', silence_duration_ms: '300', timestamp_granularity: 'word',
    });
    expect(calls[0].init.headers).toEqual({ Upgrade: 'websocket', 'api-subscription-key': 'sk' });
    // Word times exist only on saaras:v4.
    expect(new URL(sarvamRealtimeUrl({ language: 'kn', model: 'saaras:v3-realtime', silenceMs: 500 })).searchParams.get('timestamp_granularity')).toBeNull();
    expect(new URL(sarvamRealtimeUrl({ language: 'kn' })).searchParams.get('language_code')).toBe('kn-IN');
  });

  it('refuses to start without a key', async () => {
    await expect(createSarvamRealtimeSTT({ apiKey: '', language: 'hi' }, () => {})).rejects.toThrow(/SARVAM_API_KEY/);
  });

  it('streams every frame as it arrives, untouched, and ends the session on close', async () => {
    const { socket } = mockUpgrade();
    const stt = await createSarvamRealtimeSTT({ apiKey: 'sk', language: 'hi' }, () => {});
    const frame = new Uint8Array(160).fill(0x7f).buffer;   // one 20 ms carrier frame
    stt.sendAudio(frame);
    expect(socket.sent).toEqual([frame]);
    stt.close();
    stt.sendAudio(frame);
    expect(socket.sent.slice(1)).toEqual([JSON.stringify({ event: 'end' })]);
    expect(socket.closed).toBe(true);
  });

  it('reports speech start, live partials and the final words with the end of speech', async () => {
    const { socket } = mockUpgrade();
    const seen: string[] = [];
    let end: any;
    await createSarvamRealtimeSTT({ apiKey: 'sk', language: 'hi', onInterim: t => seen.push(`partial:${t}`), onActivity: () => seen.push('active') },
      (t, e) => { seen.push(`final:${t}`); end = e; }, r => seen.push(`start:${r}`));
    socket.emit({ event: 'vad.speech_start' });
    socket.emit({ event: 'transcript.partial', text: 'मुझे' });
    socket.emit({ event: 'transcript.partial', text: '   ' });
    socket.emit({ event: 'vad.speech_end' });
    socket.emit({ event: 'transcript.final', text: 'मुझे अपॉइंटमेंट चाहिए', words: [] });
    expect(seen).toEqual(['active', 'start:vad', 'active', 'partial:मुझे', 'active', 'final:मुझे अपॉइंटमेंट चाहिए']);
    expect(end.signal).toBe('speech_end');
    expect(typeof end.speechMs).toBe('number');
  });

  it('logs errors without closing, and tells the call when the socket drops', async () => {
    const { socket } = mockUpgrade();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let dropped = 0;
    const stt = await createSarvamRealtimeSTT({ apiKey: 'sk', language: 'hi', onClose: () => dropped++ }, () => {});
    socket.emit({ event: 'error', code: 'chunk_too_large', is_fatal: false, message: 'x' });
    expect(dropped).toBe(0);
    socket.fire('close');
    expect(dropped).toBe(1);
    stt.sendAudio(new Uint8Array(160).buffer);
    expect(socket.sent).toHaveLength(0);
  });
});

describe('every speech provider streams the same way', () => {
  const env = { SARVAM_API_KEY: 'sk', DEEPGRAM_API_KEY: 'dg' } as unknown as Env;

  it('declares how it feeds the turn-taking engine', () => {
    for (const p of STT_PROVIDERS) expect(STT_STREAMING[p]?.partials).toBe(true);
  });

  it('engine calls on Sarvam get the realtime socket; other calls keep the older one', async () => {
    const { calls } = mockUpgrade();
    await createStt(env, HI, { onInterim: () => {} }, () => {});
    await createStt(env, HI, {}, () => {});
    expect(new URL(calls[0].url).pathname).toBe('/speech-to-text-realtime/ws');
    expect(new URL(calls[1].url).pathname).toBe('/speech-to-text/ws');
  });

  it('turn-taking default follows the provider: engine on Deepgram, previous behaviour on Sarvam until it is validated', () => {
    expect(resolveTuning({ voice: { sttProvider: 'deepgram' } }).turnTaking).toBe('engine');
    expect(resolveTuning(null).turnTaking).toBe('engine');
    expect(resolveTuning({ voice: { sttProvider: 'sarvam' } }).turnTaking).toBe('legacy');
    expect(resolveTuning({ voice: { sttProvider: 'sarvam' }, tuning: { turnTaking: 'engine' } }).turnTaking).toBe('engine');
  });
});
