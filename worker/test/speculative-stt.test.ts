import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSarvamSTT } from '../src/durable-objects/stt-sarvam';

// The Sarvam adapter's end-of-turn hold, as seen by the speculative-start callbacks.
type Listener = (e: any) => void;
let listeners: Record<string, Listener[]> = {};
const fakeWs = {
  accept() {}, send() {}, close() {},
  addEventListener(type: string, fn: Listener) { (listeners[type] ??= []).push(fn); },
};
const emit = (msg: unknown) => listeners.message.forEach(fn => fn({ data: JSON.stringify(msg) }));
const event = (signal_type: string) => emit({ type: 'events', data: { signal_type } });
const transcript = (t: string) => emit({ type: 'data', data: { transcript: t } });

beforeEach(() => {
  vi.useFakeTimers();
  listeners = {};
  vi.stubGlobal('fetch', async () => ({ webSocket: fakeWs, status: 101 }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const open = async (extra: Record<string, unknown> = {}) => {
  const calls: string[] = [];
  const stt = await createSarvamSTT(
    { apiKey: 'k', language: 'hi', settleMs: 500, onTentative: (t) => calls.push(`tentative:${t}`), onTentativeCancel: () => calls.push('cancel'), ...extra },
    (t, end) => calls.push(`final:${t}:${end?.holdMs}`),
  );
  return { calls, stt };
};

describe('Sarvam hold and speculative callbacks', () => {
  it('fires onTentative when the hold starts and releases the same text, with the measured hold', async () => {
    const { calls } = await open();
    event('START_SPEECH'); event('END_SPEECH'); transcript('book an appointment');
    expect(calls).toEqual(['tentative:book an appointment']);
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toEqual(['tentative:book an appointment', 'final:book an appointment:500']);
  });

  it('caller continues during the hold: cancel, then a new tentative with both parts', async () => {
    const { calls } = await open();
    transcript('book an appointment');
    await vi.advanceTimersByTimeAsync(250);
    event('START_SPEECH');
    expect(calls).toEqual(['tentative:book an appointment', 'cancel']);
    transcript('for tomorrow');
    expect(calls.slice(2)).toEqual(['tentative:book an appointment for tomorrow']);
    await vi.advanceTimersByTimeAsync(500);
    expect(calls.at(-1)).toBe('final:book an appointment for tomorrow:500');
  });

  it('a new transcript during the hold also voids the tentative one', async () => {
    const { calls } = await open();
    transcript('book');
    transcript('an appointment');
    expect(calls).toEqual(['tentative:book', 'cancel', 'tentative:book an appointment']);
  });

  it('no hold (settleMs 0): no tentative, transcript goes straight through with hold 0', async () => {
    const { calls } = await open({ settleMs: 0 });
    transcript('hello there');
    expect(calls).toEqual(['final:hello there:0']);
  });

  it('callbacks absent: behaves as before', async () => {
    const calls: string[] = [];
    await createSarvamSTT({ apiKey: 'k', language: 'hi', settleMs: 500 }, t => calls.push(t));
    transcript('book an appointment');
    event('START_SPEECH');
    await vi.advanceTimersByTimeAsync(1500);
    expect(calls).toEqual(['book an appointment']);
  });
});
