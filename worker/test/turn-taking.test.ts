import { describe, expect, it } from 'vitest';
import { encodeMulaw } from '../src/durable-objects/audio';
import { TurnTakingEngine, judgeTurn, wordBoundaryMs, type EngineHost } from '../src/services/turn-taking/engine';

// A deterministic 20 ms frame of noise-like audio at `db` dBFS.
let seed = 1;
const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; };
function frame(db: number): Uint8Array {
  const amp = 32768 * 10 ** (db / 20) * Math.sqrt(12);
  const pcm = new Int16Array(160);
  for (let i = 0; i < 160; i++) pcm[i] = Math.round(rnd() * amp);
  return encodeMulaw(pcm);
}

function harness() {
  let now = 0;
  const log: string[] = [];
  const agent = { busy: false, playing: false, playedMs: 0, spoken: '', asked: false };
  const host: EngineHost = {
    agentBusy: () => agent.busy,
    agentPlaying: () => agent.playing,
    audioPlayedMs: () => agent.playedMs,
    spokenRecently: () => agent.spoken,
    lastAudioEndAt: () => -1e9,
    heardAsked: () => agent.asked,
    pause: () => { if (!agent.playing) return false; agent.playing = false; log.push(`pause@${now}`); return true; },
    resume: () => { agent.playing = true; log.push(`resume@${now}`); },
    stop: (cause) => { agent.playing = false; agent.busy = false; log.push(`stop:${cause}@${now}`); },
    commit: (text) => { log.push(`commit:${text}@${now}`); },
  };
  const engine = new TurnTakingEngine(host, { lang: 'en', now: () => now });
  const run = (ms: number, db: number) => {
    for (let t = 0; t < ms; t += 20) {
      if (agent.playing) agent.playedMs += 20;
      engine.audio(frame(db));
      now += 20;
    }
  };
  return { engine, agent, log, run, at: () => now };
}

describe('judgeTurn', () => {
  it('questions are complete, dangling words incomplete, short answers to our question complete', () => {
    expect(judgeTurn('Do you have anything on Friday?', 'en', { agentAsked: false })).toBe('complete');
    expect(judgeTurn('I want to book a cleaning for', 'en', { agentAsked: false })).toBe('incomplete');
    expect(judgeTurn('Priya Sharma.', 'en', { agentAsked: true })).toBe('complete');
    expect(judgeTurn('I need to see the doctor.', 'en', { agentAsked: false })).toBe('ambiguous');
    expect(judgeTurn('my number is 98450 12345', 'en', { agentAsked: false })).toBe('ambiguous');
  });
});

describe('wordBoundaryMs', () => {
  it('picks the quietest frame before the stop position', () => {
    const levels = [-20, -20, -20, -60, -20, -20, -20, -20, -20, -20];
    expect(wordBoundaryMs(levels, 200, 300)).toBe(60);
  });
});

describe('TurnTakingEngine', () => {
  it('commits a question after a short hold and learns the caller level', () => {
    const h = harness();
    h.run(1000, -45);                     // quiet line
    h.run(1500, -22);                     // the caller asks
    h.engine.final('Do you have anything on Friday?', { signal: 'speech_final', at: 0, confidence: 0.9 });
    h.run(400, -45);
    expect(h.log.some(l => l.startsWith('commit:Do you have anything on Friday?'))).toBe(true);
    expect(h.engine.snrDb).toBeGreaterThan(15);
  });

  it('holds an incomplete fragment through a 1.2 s pause and joins the rest', () => {
    const h = harness();
    h.run(1000, -45);
    h.run(1200, -22);
    h.engine.final('I want to book a cleaning for', { signal: 'speech_final', at: 0, confidence: 0.9 });
    h.run(1000, -45);   // (the STT's final already comes ~0.4 s after the last word)
    expect(h.log.filter(l => l.startsWith('commit'))).toEqual([]);
    h.run(800, -22);
    h.engine.final('my daughter on Friday.', { signal: 'speech_final', at: 0, confidence: 0.9 });
    h.run(1500, -45);
    expect(h.log.filter(l => l.startsWith('commit'))).toEqual([expect.stringMatching(/^commit:I want to book a cleaning for my daughter on Friday\./)]);
  });

  it('pauses within 300 ms of the caller cutting in, then stops on their words', () => {
    const h = harness();
    h.run(1000, -45);
    h.run(1200, -22); h.engine.final('When can I come in?', { signal: 'speech_final', at: 0, confidence: 0.9 }); h.run(400, -45);
    Object.assign(h.agent, { busy: true, playing: true, playedMs: 0, spoken: 'We have openings on Tuesday at ten.' });
    h.run(2000, -42);                      // agent speaking, small echo
    const onset = h.at();
    h.run(300, -22);
    const pause = h.log.find(l => l.startsWith('pause@'));
    expect(pause).toBeDefined();
    expect(Number(pause!.split('@')[1]) - onset).toBeLessThanOrEqual(300);
    h.engine.interim('Wait, I need Tuesday', 0.8);
    expect(h.log.some(l => l.startsWith('stop:confirmed'))).toBe(true);
  });

  it('resumes after a backchannel instead of stopping', () => {
    const h = harness();
    h.run(1000, -45);
    h.run(1200, -22); h.engine.final('When can I come in?', { signal: 'speech_final', at: 0, confidence: 0.9 }); h.run(400, -45);
    Object.assign(h.agent, { busy: true, playing: true, playedMs: 0, spoken: 'We have openings on Tuesday at ten.' });
    h.run(2000, -42);
    h.run(300, -22);
    h.engine.interim('okay', 0.8);
    h.engine.final('okay', { signal: 'speech_final', at: 0, confidence: 0.8 });
    h.run(1000, -42);
    expect(h.log.some(l => l.startsWith('resume@'))).toBe(true);
    expect(h.log.some(l => l.startsWith('stop'))).toBe(false);
  });

  it('ignores a quieter voice beside the caller', () => {
    const h = harness();
    h.run(1000, -45);
    h.run(1200, -22); h.engine.final('When can I come in?', { signal: 'speech_final', at: 0, confidence: 0.9 }); h.run(400, -45);
    Object.assign(h.agent, { busy: true, playing: true, playedMs: 0, spoken: 'We have openings on Tuesday at ten.' });
    h.run(2000, -42);
    h.run(1200, -32);                      // someone 10 dB quieter than the caller
    h.engine.final('did you bring the old reports', { signal: 'speech_final', at: 0, confidence: 0.85 });
    h.run(600, -42);
    expect(h.log.some(l => l.startsWith('stop'))).toBe(false);
  });
});
