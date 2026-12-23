import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallRelay } from '../src/durable-objects/call-relay';
import { TwilioAdapter } from '../src/telephony';
import { mulawToLinear } from '../src/durable-objects/audio';
import type { Env } from '../src/types';

// A sentence paused by noise and resumed, several times over. The μ-law bytes carry their own position
// (one value per 20 ms frame), so what the caller hears after each resume can be read off the wire.
const FRAME = 160, SECONDS = 4;
const audio = Uint8Array.from({ length: 8000 * SECONDS }, (_, i) => Math.floor(i / FRAME) % 251);

function midSentence() {
  vi.useFakeTimers();
  vi.setSystemTime(1_700_000_000_000);
  const relay = new CallRelay({ acceptWebSocket() {}, waitUntil() {} } as any, { NODE_ENV: 'development' } as Env) as any;
  const sent: any[] = [];
  relay.twWs = { readyState: 1, send: (m: string) => sent.push(JSON.parse(m)), close() {} };
  relay.telephony = new TwilioAdapter();
  const chunk = { text: 'Hello, thank you for calling.', played: false, filler: false, audio: [audio] };
  relay.active = { closed: false, greeting: true, chunks: [chunk], abort: new AbortController() };
  relay.pendingMarks.set('m1', chunk);
  relay.playHead = { chunk, at: Date.now() };
  /** Noise pauses the reply `ms` after it last (re)started; it resumes 1 s later. Returns where, in ms of the sentence. */
  const pauseAfter = (ms: number) => {
    vi.advanceTimersByTime(ms);
    expect(relay.pausePlayback()).toBe(true);
    vi.advanceTimersByTime(1000);
    sent.length = 0;
    relay.resumePlayback();
    const first = sent.find(m => m.event === 'media');
    return first ? Buffer.from(first.media.payload, 'base64')[0]! * 20 : SECONDS * 1000;
  };
  return { pauseAfter, relay };
}

afterEach(() => { vi.useRealTimers(); });

describe('a reply paused and resumed more than once', () => {
  it('carries on from where the caller stopped hearing it, every time', () => {
    const { pauseAfter } = midSentence();
    const heard: number[] = [];
    let at = 0;
    for (const ms of [2000, 600, 600, 600]) {
      const from = pauseAfter(ms);
      heard.push(from);
      // Resumes at a word boundary up to 300 ms before the pause, never earlier in the sentence.
      expect(from, `resumed at ${heard.join(', ')} ms`).toBeGreaterThanOrEqual(at + ms - 300);
      expect(from).toBeLessThanOrEqual(at + ms);
      at = from;
    }
  });
});

describe('a reply cut off mid-sentence', () => {
  it('records the words the caller had heard, not the whole sentence or nothing', () => {
    const { relay } = midSentence();
    const turn = relay.active;
    vi.advanceTimersByTime(2000);   // half of the 4 s sentence
    relay.bargeIn('confirmed', 'sorry');
    expect(relay.heardText(turn)).toBe('Hello, thank');
  });

  it('counts from the pause when the caller cuts in while the reply is paused', () => {
    const { relay } = midSentence();
    const turn = relay.active;
    vi.advanceTimersByTime(2000);
    relay.pausePlayback();
    vi.advanceTimersByTime(1000);
    relay.bargeIn('confirmed', 'sorry');
    expect(relay.heardText(turn)).toBe('Hello, thank');
  });
});

describe('ducking (sectors.ducking)', () => {
  // A steady loud tone, so the volume the caller hears can be read off the wire.
  const LOUD = 0x90;
  const ducked = () => {
    const { relay } = midSentence();
    relay.ducking = true;
    relay.playHead.chunk.audio = [new Uint8Array(8000 * SECONDS).fill(LOUD)];
    const out: { event: string; level?: number; end?: number; ms?: number }[] = [];
    relay.twWs.send = (m: string) => {
      const j = JSON.parse(m);
      if (j.event !== 'media') { out.push({ event: j.event }); return; }
      const b = Buffer.from(j.media.payload, 'base64');
      out.push({ event: 'media', ms: b.length / 8, level: mulawToLinear(b[1600] ?? b[b.length - 1]!) / mulawToLinear(LOUD), end: Math.abs(mulawToLinear(b[b.length - 1]!) / mulawToLinear(LOUD)) });
    };
    return { relay, out };
  };

  it('a sound lowers the voice, which fades out if nothing is decided', () => {
    const { relay, out } = ducked();
    vi.advanceTimersByTime(1000);
    expect(relay.pausePlayback()).toBe(true);
    expect(out[0]!.event).toBe('clear');
    expect(out[1]).toMatchObject({ event: 'media', ms: 900 });
    expect(out[1]!.level).toBeGreaterThan(0.25);
    expect(out[1]!.level).toBeLessThan(0.35);
    expect(out[1]!.end).toBeLessThan(0.02);
  });

  it('a cough: the voice comes back up where it is, with nothing repeated or skipped', () => {
    const { relay, out } = ducked();
    vi.advanceTimersByTime(1000);
    relay.pausePlayback();
    vi.advanceTimersByTime(500);
    out.length = 0;
    relay.resumePlayback();
    expect(out.map(o => o.event)).toEqual(['clear', 'media', 'mark']);
    expect(out[1]!.ms).toBe(SECONDS * 1000 - 1500);
    expect(out[1]!.level).toBeCloseTo(1, 1);
  });

  it('after it faded out, it carries on from a word boundary near where it was last audible', () => {
    const { relay, out } = ducked();
    vi.advanceTimersByTime(1000);
    relay.pausePlayback();
    vi.advanceTimersByTime(1500);
    out.length = 0;
    relay.resumePlayback();
    expect(out[1]!.ms).toBeGreaterThanOrEqual(SECONDS * 1000 - 1700);
    expect(out[1]!.ms).toBeLessThanOrEqual(SECONDS * 1000 - 1400);
  });
});
