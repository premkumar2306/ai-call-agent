import { describe, expect, it } from 'vitest';
import { encodeMulaw } from '../src/durable-objects/audio';
import { TurnTakingEngine, judgeTurn, offersTimes, wordBoundaryMs, type EngineHost, type EngineOptions } from '../src/services/turn-taking/engine';
import { dominantSpeaker } from '../src/durable-objects/stt-deepgram';

// A deterministic 20 ms frame of noise-like audio at `db` dBFS.
let seed = 1;
const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; };
function frame(db: number): Uint8Array {
  const amp = 32768 * 10 ** (db / 20) * Math.sqrt(12);
  const pcm = new Int16Array(160);
  for (let i = 0; i < 160; i++) pcm[i] = Math.round(rnd() * amp);
  return encodeMulaw(pcm);
}

function harness(extra: Partial<EngineOptions> = {}) {
  let now = 0;
  const log: string[] = [];
  const agent = { busy: false, playing: false, playedMs: 0, spoken: '', asked: false, many: false, offer: false };
  const host: EngineHost = {
    agentBusy: () => agent.busy,
    agentPlaying: () => agent.playing,
    audioPlayedMs: () => agent.playedMs,
    spokenRecently: () => agent.spoken,
    lastAudioEndAt: () => -1e9,
    heardAsked: () => agent.asked,
    askedMany: () => agent.many,
    heardOffer: () => agent.offer,
    pause: () => { if (!agent.playing) return false; agent.playing = false; log.push(`pause@${now}`); return true; },
    resume: () => { agent.playing = true; log.push(`resume@${now}`); },
    stop: (cause) => { agent.playing = false; agent.busy = false; log.push(`stop:${cause}@${now}`); },
    commit: (text) => { log.push(`commit:${text}@${now}`); },
    finalize: () => { log.push(`finalize@${now}`); },
    tentative: (text) => { log.push(`tentative:${text}@${now}`); },
    tentativeCancel: () => { log.push(`cancel@${now}`); },
  };
  const engine = new TurnTakingEngine(host, { lang: 'en', now: () => now, ...extra });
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
    expect(judgeTurn('When can I come in?', 'en', { agentAsked: false })).toBe('complete');
    expect(judgeTurn('Who should I talk to?', 'en', { agentAsked: false })).toBe('complete');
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

  it('never leaves more than about 1.5 s of silence, even while late words are still expected', () => {
    const h = harness();
    h.run(1000, -45);
    h.run(1200, -22);
    h.engine.final('I need a cleaning', { signal: 'utterance_end', at: 0, confidence: 0.9 });
    h.run(1000, -45);
    h.engine.interim('for my', 0.9);        // would otherwise hold the turn for its final (up to 1.3 s more)
    h.run(400, -45);
    expect(h.log.filter(l => l.startsWith('commit'))).toEqual([]);
    h.run(400, -45);   // 1.5 s after the voice (+ the 200 ms level average trailing off)
    expect(h.log.some(l => l.startsWith('commit:I need a cleaning'))).toBe(true);
  });

  it('a short answer to a two-part question waits for the second part', () => {
    const h = harness();
    h.run(1000, -45);
    Object.assign(h.agent, { asked: true, many: true });
    h.run(800, -22);
    h.engine.final('Priya Sharma.', { signal: 'speech_final', at: 0, confidence: 0.9 });
    h.run(300, -45);
    expect(h.log.filter(l => l.startsWith('commit'))).toEqual([]);   // not the 150 ms "complete" hold
    h.run(500, -22);
    h.engine.final('New patient.', { signal: 'speech_final', at: 0, confidence: 0.9 });
    h.run(1200, -45);
    expect(h.log.filter(l => l.startsWith('commit'))).toEqual([expect.stringMatching(/^commit:Priya Sharma\. New patient\./)]);
  });
});

describe('quiet line (sectors.quiet_line)', () => {
  // A phone that sends digital silence between sounds. The caller's first question, then a faint sound.
  const firstTurn = (on: boolean, faint: number, voice = -25) => {
    const h = harness({ level: 'low', patient: true, quietLine: on });
    Object.assign(h.agent, { busy: true, playing: true, asked: true });
    h.run(3000, -100);
    for (let i = 0; i < 4; i++) { h.run(400, faint); h.run(2100, -100); }   // faint sounds over the greeting
    const pauses = h.log.filter(l => l.startsWith('pause')).length;
    Object.assign(h.agent, { busy: false, playing: false });
    h.run(1000, -100);
    h.run(1800, voice);
    const at = h.at();
    h.engine.final('I wanna know about the services for cleaning.', { signal: 'speech_final', at: 0, confidence: 0.95 });
    h.run(4000, faint);
    return { pauses, waited: Number(h.log.find(l => l.startsWith('commit'))!.split('@')[1]) - at };
  };
  it('off: a faint sound after the first question holds the reply (a real call, 25 Dec)', () => {
    expect(firstTurn(false, -75).waited).toBeGreaterThan(2500);
  });
  it('on: the reply is not held, and the greeting is not paused', () => {
    for (const faint of [-85, -75, -65]) {
      const r = firstTurn(true, faint);
      expect([faint, r.waited < 1000, r.pauses]).toEqual([faint, true, 0]);
    }
    expect(firstTurn(true, -50).waited).toBeLessThan(1000);   // louder, but far below their own voice
  });
  it('on: a soft-spoken caller who carries on is still waited for, and can still interrupt', () => {
    expect(firstTurn(true, -46, -45).waited).toBeGreaterThan(2500);
    const h = harness({ level: 'low', patient: true, quietLine: true });
    Object.assign(h.agent, { busy: true, playing: true });
    h.run(3000, -100); h.run(300, -48);
    h.engine.interim('Wait, I need Tuesday', 0.8);
    expect(h.log.some(l => l.startsWith('stop:confirmed'))).toBe(true);
  });
});

describe('short answers (sectors.short_answers)', () => {
  // The caller says `text` over the reply, for `voicedMs`; its final words arrive `lateMs` after the voice.
  const cutIn = (text: string, ctx: { asked?: boolean; offer?: boolean }, o: { on?: boolean; conf?: number; db?: number; voicedMs?: number; lateMs?: number } = {}) => {
    const h = harness({ level: 'low', patient: true, shortAnswers: o.on ?? true });
    h.run(1000, -45);
    h.run(1200, -22); h.engine.final('When can I come in?', { signal: 'speech_final', at: 0, confidence: 0.9 }); h.run(400, -45);
    Object.assign(h.agent, { busy: true, playing: true, playedMs: 0, spoken: 'I have openings today at 1:30 pm, tomorrow at 9:30 am', ...ctx });
    h.run(2000, -42);
    h.run(o.voicedMs ?? 400, o.db ?? -22);
    h.run(o.lateMs ?? 100, -42);
    h.engine.final(text, { signal: 'speech_final', at: 0, confidence: o.conf ?? 0.9 });
    h.run(1500, -42);
    return { stopped: h.log.some(l => l.startsWith('stop')), committed: h.log.some(l => l.startsWith(`commit:${text}@`)) };
  };
  const heard = { stopped: true, committed: true }, ignored = { stopped: false, committed: false };

  it('takes a short answer while times are offered or a question was asked', () => {
    for (const t of ['Yes, book it.', 'Yes. Book.', 'Book it.', 'No.', 'Tomorrow.', 'Sam.', 'Yes.'])
      for (const ctx of [{ offer: true }, { asked: true }]) expect([t, ctx, cutIn(t, ctx)]).toEqual([t, ctx, heard]);
  });
  it('takes a quick "yes" whose words arrive after the reply resumed', () => {
    expect(cutIn('Yes.', { offer: true }, { voicedMs: 260, lateMs: 900 })).toEqual(heard);
  });
  it('still ignores listening noises over an offer, and short words when nothing was asked', () => {
    for (const t of ['Okay.', 'Yeah.', 'Mm-hmm.']) expect([t, cutIn(t, { offer: true })]).toEqual([t, ignored]);
    for (const t of ['Yes, book it.', 'Sam.', 'Yes.']) expect([t, cutIn(t, {})]).toEqual([t, ignored]);
  });
  it('still ignores unsure words (a cough heard as a word) and a quieter voice nearby', () => {
    expect(cutIn('Book.', { offer: true }, { conf: 0.55 })).toEqual(ignored);
    expect(cutIn('Tomorrow.', { offer: true }, { db: -32 })).toEqual(ignored);
  });
  it('off: today\'s behaviour', () => {
    expect(cutIn('Yes, book it.', { offer: true }, { on: false })).toEqual(ignored);
    expect(cutIn('Yes, book it.', { asked: true }, { on: false })).toEqual(ignored);
  });
  it('knows an offer of times from a booking read back', () => {
    expect(offersTimes('I have openings for Dental Consultation today at 1:30 pm, tomorrow at 9:30 am')).toBe(true);
    expect(offersTimes("You're all set, Sam. Dental Consultation for today at 1:30 pm.")).toBe(false);
    expect(offersTimes('We do cleanings or check-ups.')).toBe(false);
  });
});

describe('booking questions for engine businesses', () => {
  it('ask one thing at a time and treat the requested service as the reason (engine only)', async () => {
    const { buildAgentRules } = await import('../src/services/turn.service');
    const { VERTICALS } = await import('../src/services/verticals');
    const legacy = buildAgentRules('c', 'Clinic', 'voice', VERTICALS.clinic, 'en', 'Mogi', '', true, false);
    const engine = buildAgentRules('c', 'Clinic', 'voice', VERTICALS.clinic, 'en', 'Mogi', '', true, true);
    expect(legacy).toContain('and the reason for the visit — in one short question');
    expect(engine).not.toContain('in one short question');
    expect(engine).toContain('Ask for ONE thing per reply');
    // No other rule may ask for the reason again (the safety section did, and it says it overrides the rest).
    expect(engine).not.toMatch(/ask (only )?for a (short )?reason for the visit/i);
    expect(buildAgentRules('c', 'Clinic', 'chat', VERTICALS.clinic, 'en', 'Mogi', '', true, true)).toContain('in one short question');
  });
});

describe('spoken replies for engine businesses', () => {
  it('are shorter, and "in the name of" is the patient; other businesses and chat are unchanged', async () => {
    const { buildAgentRules } = await import('../src/services/turn.service');
    const { VERTICALS } = await import('../src/services/verticals');
    const rules = (channel: 'voice' | 'chat', focused: boolean) => buildAgentRules('c', 'Clinic', channel, VERTICALS.clinic, 'en', 'Mogi', '', true, focused);
    expect(rules('voice', true)).toContain('Under 25 words in all');
    expect(rules('voice', true)).not.toContain('Under 35 words');
    expect(rules('voice', true)).toContain("is the patient's name, not a doctor's");
    expect(rules('voice', false)).toContain('Under 35 words in all');
    expect(rules('voice', false)).not.toContain('offer one next step');
    expect(rules('chat', true)).toBe(rules('chat', false));
  });
});

describe('speaker lock and pause budget', () => {
  // The caller (speaker 0) asks; the agent answers; returns the harness mid-reply.
  const midReply = (extra: Partial<EngineOptions>) => {
    const h = harness(extra);
    h.run(1000, -45);
    h.run(1200, -22); h.engine.final('When can I come in?', { signal: 'speech_final', at: 0, confidence: 0.9, speaker: 0 }); h.run(400, -45);
    Object.assign(h.agent, { busy: true, playing: true, playedMs: 0, spoken: 'We have openings on Tuesday at ten.' });
    h.run(2000, -42);
    return h;
  };

  it('reports the speaker of most of the words', () => {
    expect(dominantSpeaker([{ speaker: 1 }, { speaker: 0 }, { speaker: 1 }])).toBe(1);
    expect(dominantSpeaker([{ word: 'a' }])).toBeUndefined();
    expect(dominantSpeaker(undefined)).toBeUndefined();
  });

  it('someone else talking over the reply does not stop it; the main caller does', () => {
    const h = midReply({ speakerLock: true });
    h.run(300, -22);
    h.engine.interim('did you bring the old reports', 0.9, 1);
    h.engine.final('did you bring the old reports', { signal: 'speech_final', at: 0, confidence: 0.9, speaker: 1 });
    h.run(1500, -42);
    expect(h.log.some(l => l.startsWith('stop'))).toBe(false);
    expect(h.log.some(l => l.startsWith('resume@'))).toBe(true);
    h.run(2500, -42);
    h.run(300, -22);
    h.engine.interim('Wait, I need Tuesday', 0.8, 0);
    expect(h.log.some(l => l.startsWith('stop:confirmed'))).toBe(true);
  });

  it('after the STT reconnects with new speaker numbers, the caller can still interrupt', () => {
    const h = midReply({ speakerLock: true });
    h.engine.resetSpeakers();
    h.run(300, -22);
    h.engine.interim('Wait, I need Tuesday', 0.8, 1);
    expect(h.log.some(l => l.startsWith('stop:confirmed'))).toBe(true);
  });

  it('without the lock, the same words stop the reply (today\'s behaviour)', () => {
    const h = midReply({});
    h.run(300, -22);
    h.engine.interim('did you bring the old reports', 0.9, 1);
    expect(h.log.some(l => l.startsWith('stop'))).toBe(true);
  });

  it('a second person can take a turn while the agent is quiet (two people booking)', () => {
    const h = midReply({ speakerLock: true });
    Object.assign(h.agent, { busy: false, playing: false });
    h.run(500, -45);
    h.run(1200, -24);
    h.engine.final('And one for me on Friday too?', { signal: 'speech_final', at: 0, confidence: 0.9, speaker: 1 });
    h.run(600, -45);
    expect(h.log.some(l => l.startsWith('commit:And one for me on Friday too?'))).toBe(true);
  });

  it('after two pauses with no words, repeating noise no longer pauses the reply; words still stop it', () => {
    const h = midReply({});
    const pauses = () => h.log.filter(l => l.startsWith('pause@')).length;
    for (let i = 0; i < 3; i++) { h.run(300, -22); h.run(2600, -42); }   // three ring bursts, no words
    expect(pauses()).toBe(2);
    h.run(600, -22);                                                    // the caller really talks: words decide
    expect(pauses()).toBe(2);
    h.engine.interim('Wait, I need Tuesday instead', 0.9);
    expect(h.log.some(l => l.startsWith('stop'))).toBe(true);
  });
});

describe('early finalize', () => {
  it('asks the STT for its final words 250 ms after the caller goes quiet, once per utterance', () => {
    const h = harness();
    h.run(1000, -45);
    h.run(600, -22);
    h.engine.interim('When can I', 0.9);
    h.run(600, -22);
    h.engine.interim('When can I come in?', 0.9);
    const quietAt = h.at();
    h.run(600, -45);
    const asks = h.log.filter(l => l.startsWith('finalize@'));
    expect(asks).toHaveLength(1);
    const at = Number(asks[0]!.split('@')[1]);
    expect(at - quietAt).toBeGreaterThanOrEqual(250);
    expect(at - quietAt).toBeLessThanOrEqual(500);
    h.engine.final('When can I come in?', { signal: 'stable', at: 0, confidence: 0.9 });
    h.run(400, -45);
    expect(h.log.filter(l => l.startsWith('finalize@'))).toHaveLength(1);
    expect(h.log.join(' ')).toMatch(/commit:When can I come in\?/);
  });

  it('does not ask while the caller is still talking or while the agent is playing', () => {
    const h = harness();
    h.run(1000, -45);
    h.run(400, -22);
    h.engine.interim('I would like', 0.9);
    h.run(1500, -22);                      // still talking
    expect(h.log.some(l => l.startsWith('finalize@'))).toBe(false);
    Object.assign(h.agent, { busy: true, playing: true, spoken: 'Sure.' });
    h.engine.interim('okay', 0.9);         // words over the agent: not a caller turn to finalize
    h.run(1000, -45);
    expect(h.log.some(l => l.startsWith('finalize@'))).toBe(false);   // the agent took the floor: nothing to finalize
  });
});

describe('early finalize on a noisy line', () => {
  it('does not ask when the caller is barely above the noise', () => {
    const h = harness();
    h.run(1000, -30);                      // loud room
    h.run(1200, -24);                      // caller only ~6 dB above it
    h.engine.interim('I would like to book', 0.9);
    h.run(800, -30);
    expect(h.log.some(l => l.startsWith('finalize@'))).toBe(false);
  });
});

describe('speculative start on the engine', () => {
  it('offers the held words for an early reply, cancels when the caller carries on, offers the joined words', () => {
    const h = harness();
    h.run(1000, -45);
    h.run(1200, -22);
    h.engine.final('I want to book a cleaning for', { signal: 'speech_final', at: 0, confidence: 0.9 });
    expect(h.log.at(-1)).toMatch(/^tentative:I want to book a cleaning for@/);
    h.run(500, -45);
    h.run(300, -22);
    h.engine.interim('my daughter', 0.9);                 // carried on
    expect(h.log.at(-1)).toMatch(/^cancel@/);
    h.run(500, -22);
    h.engine.final('my daughter on Friday.', { signal: 'speech_final', at: 0, confidence: 0.9 });
    expect(h.log.at(-1)).toMatch(/^tentative:I want to book a cleaning for my daughter on Friday\.@/);
    h.run(1500, -45);
    const tail = h.log.slice(-2).join(' ');
    expect(tail).toMatch(/commit:I want to book a cleaning for my daughter on Friday\./);
    expect(h.log.filter(l => l.startsWith('cancel@'))).toHaveLength(1);
  });

  it('offers nothing while the agent is talking', () => {
    const h = harness();
    h.run(1000, -45);
    Object.assign(h.agent, { busy: true, playing: false });
    h.engine.final('okay', { signal: 'speech_final', at: 0, confidence: 0.9 });
    expect(h.log.some(l => l.startsWith('tentative:'))).toBe(false);
  });
});
