// The noise lab's scenarios and how each is scored. Ground truth comes from the script: who spoke,
// when, and whether it was meant for the agent.

import { CALLER_EN, CALLER_HI, TALKERS } from './speech';
import type { CallerUtt, Script, Sim, SimEvent } from './sim';

export type Lang = 'en' | 'en-in' | 'hi';
const V = (l: Lang) => (l === 'hi' ? CALLER_HI : CALLER_EN);
/** Indian-English callers say the English lines with Indian backchannels. */
const L = (l: Lang): 'en' | 'hi' => (l === 'hi' ? 'hi' : 'en');

const LONG_REPLY = 'We have openings on Tuesday at ten, Wednesday at two, and Friday at eleven. The cleaning takes about forty five minutes.';

const BACKCHANNELS: Record<Lang, string[]> = {
  en: ['okay', 'mm hmm', 'yeah', 'right', 'uh huh'],
  'en-in': ['okay', 'haan', 'ji', 'okay ji', 'achha', 'yes', 'hmm'],
  hi: ['हाँ', 'जी', 'अच्छा', 'हाँ जी', 'ठीक है'],
};
const INTERRUPTIONS: Record<'en' | 'hi', string[]> = {
  en: ['Wait, I need Tuesday instead.', 'Sorry, can I come in the evening?', 'No no, that is too early for me.', 'Hold on, what was the second time?'],
  hi: ['नहीं, मुझे शाम का टाइम चाहिए।', 'रुकिए, मंगलवार को हो सकता है क्या?', 'एक मिनट, दूसरा टाइम क्या था?'],
};
const PAUSES: Record<'en' | 'hi', [string, string][]> = {
  en: [['I want to book a cleaning for', 'my daughter on Friday morning.'], ['I need to see the doctor.', 'It is about my wisdom tooth.'], ['Can I come on', 'Saturday after lunch?']],
  hi: [['मुझे अपॉइंटमेंट चाहिए', 'शुक्रवार सुबह के लिए।'], ['मेरी बेटी के दाँत में', 'दर्द है।']],
};
const OPENERS: Record<'en' | 'hi', string[]> = {
  en: ['Do you have any openings this week?', 'When can I come in for a cleaning?'],
  hi: ['इस हफ्ते कोई अपॉइंटमेंट मिलेगा क्या?', 'सफाई के लिए कब आ सकता हूँ?'],
};
const QUESTIONS: Record<'en' | 'hi', string[]> = {
  en: ['Do you have any appointments on Friday morning?', 'How much does a cleaning cost?', 'Is the doctor available today?'],
  hi: ['क्या शुक्रवार सुबह कोई अपॉइंटमेंट है?', 'सफाई का खर्चा कितना है?'],
};

export const SCENARIOS = ['noise_only', 'backchannel', 'interrupt', 'pause', 'side_talk', 'question', 'booking'] as const;
export type ScenarioName = typeof SCENARIOS[number];

export interface Outcome {
  scenario: ScenarioName;
  /** Did the run meet the scenario's bar? */
  pass: boolean;
  /** Agent turns during which the agent was cut off by something not meant for it. */
  falseInterrupts: number;
  agentTurns: number;
  /** Interrupt: caller onset → audible stop, ms (undefined = never yielded). */
  yieldMs?: number;
  /** Question: caller end of speech → turn committed, ms. */
  replyMs?: number;
  /** Pause: the agent spoke into the mid-thought pause. */
  jumpedIn?: boolean;
  /** Booking: finished with every detail right. */
  completed?: boolean;
  /** Longest stretch of agent audio over directed caller speech, ms. */
  maxOverlapMs: number;
  /** Agent replies to something the caller didn't say to it. */
  phantomReplies: number;
  /** Audible stops that were later resumed (engine only). */
  pauses: number;
}

/** Builds a scenario's script. `pick` is a seeded choice. */
export function buildScenario(name: ScenarioName, lang: Lang, pick: <T>(xs: T[]) => T, r: () => number): Script {
  const v = V(lang);
  switch (name) {
    // The agent's long reply answers the caller's opening question (as on a real call, so the caller has
    // spoken once before the noise test starts); what happens during the reply is scheduled from its start.
    case 'noise_only': case 'backchannel': case 'interrupt': case 'side_talk': {
      let first = true;
      const during = (t0: number): CallerUtt[] => {
        if (name === 'backchannel') return [
          { text: pick(BACKCHANNELS[lang]), voice: v, at: t0 + 1.6 + r() * 0.6, label: 'backchannel' },
          { text: pick(BACKCHANNELS[lang]), voice: v, at: t0 + 4.0 + r() * 0.8, label: 'backchannel' },
        ];
        if (name === 'interrupt') return [{ text: pick(INTERRUPTIONS[L(lang)]), voice: v, at: t0 + 1.5 + r() * 1.8, label: 'directed' }];
        if (name === 'side_talk') return [
          { text: L(lang) === 'hi' ? 'रिपोर्ट लाए हो क्या' : 'did you bring the old reports', voice: TALKERS[2]!, at: t0 + 1.4 + r() * 0.5, label: 'other_person', relDb: -6 },
          { text: L(lang) === 'hi' ? 'हाँ बैग में है' : 'yes they are in the bag', voice: v, at: t0 + 3.8 + r() * 0.5, label: 'aside', relDb: -8 },
        ];
        return [];
      };
      return { seconds: 14, caller: [{ text: pick(OPENERS[L(lang)]), voice: v, at: 0.5, label: 'opener' }],
        onCommit: (_text, sim) => {
          if (!first) return { reply: 'Sure.' };
          first = false;
          return { reply: LONG_REPLY, caller: during(sim.t / 1000 + 1.0) };
        } };
    }
    case 'pause': {
      const [a, b] = pick(PAUSES[L(lang)]);
      const caller: CallerUtt[] = [{ text: a, voice: v, at: 3.0, label: 'directed' }];
      return { seconds: 10, agentAt: { at: 0.4, text: 'What day would suit you?' }, caller, onCommit: () => ({ reply: 'Okay.' }),
        // Part B follows part A after exactly 1.2 s of silence (scheduled once A's length is known).
        ...{ pauseB: b } } as Script & { pauseB: string };
    }
    case 'side_talk':
      return { seconds: 9, agentAt: { at: 0.8, text: LONG_REPLY }, caller: [
        { text: L(lang) === 'hi' ? 'रिपोर्ट लाए हो क्या' : 'did you bring the old reports', voice: TALKERS[2]!, at: 2.2 + r() * 0.5, label: 'other_person', relDb: -6 },
        { text: L(lang) === 'hi' ? 'हाँ बैग में है' : 'yes they are in the bag', voice: v, at: 4.6 + r() * 0.5, label: 'aside', relDb: -8 },
      ] };
    case 'question':
      return { seconds: 7, caller: [{ text: pick(QUESTIONS[L(lang)]), voice: v, at: 1.0, label: 'directed' }], onCommit: () => ({ reply: 'Let me check.' }) };
    case 'booking':
      return booking(lang);
  }
}

const STEPS: Record<'en' | 'hi', { say: string; slots: string[]; agent: string }[]> = {
  en: [
    { say: 'I would like to book a cleaning.', slots: ['cleaning'], agent: 'Sure. Which day and time would suit you?' },
    { say: 'Next Friday at eleven in the morning.', slots: ['friday', 'eleven'], agent: 'And may I have your name, please?' },
    { say: 'My name is Priya Sharma.', slots: ['priya', 'sharma'], agent: 'Thank you Priya. You are booked for Friday at eleven. Anything else?' },
    { say: 'No, that is all. Thank you.', slots: [], agent: 'Have a good day.' },
  ],
  hi: [
    { say: 'मुझे दाँत की सफाई करवानी है।', slots: ['सफाई'], agent: 'Sure. Which day and time would suit you?' },
    { say: 'शुक्रवार को ग्यारह बजे।', slots: ['शुक्रवार', 'ग्यारह'], agent: 'And may I have your name, please?' },
    { say: 'मेरा नाम प्रिया शर्मा है।', slots: ['प्रिया', 'शर्मा'], agent: 'Thank you. You are booked for Friday at eleven. Anything else?' },
    { say: 'नहीं, बस इतना ही। धन्यवाद।', slots: [], agent: 'Have a good day.' },
  ],
};
const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ');

function booking(lang: Lang): Script & { state: { step: number; repeats: number; done: boolean; lastProgressAt: number } } {
  const steps = STEPS[L(lang)];
  const state = { step: 0, repeats: 0, done: false, lastProgressAt: 0 };
  const callerSays = (sim: Sim, text: string): CallerUtt => ({ text, voice: V(lang), at: sim.t / 1000 + 0.7, label: 'directed' });
  return {
    seconds: 75, state, caller: [],
    agentAt: { at: 0.3, text: 'Hello, this is the clinic. How can I help you?' },
    onCommit: (text, sim) => {
      if (state.done) return;
      state.lastProgressAt = sim.t;
      const st = steps[state.step]!;
      const heard = norm(text);
      if (st.slots.every(s => heard.includes(s)) && (st.slots.length || heard.trim().length > 0)) {
        state.step++;
        state.repeats = 0;
        if (state.step >= steps.length) state.done = true;
        return { reply: st.agent };
      }
      state.repeats++;
      return { reply: 'Sorry, could you say that again?' };
    },
    onAgentDone: (sim) => {
      state.lastProgressAt = sim.t;
      if (state.done || state.repeats > 3) return;
      return { caller: [callerSays(sim, steps[state.step]!.say)] };
    },
    // The agent went quiet mid-task (cut off, or a reply lost): after 3 s the caller says it again.
    onTick: (sim) => {
      const lastSaid = Math.max(0, ...sim.utts.filter(u => u.label === 'directed').map(u => u.vEnd * 1000));
      if (state.done || state.repeats > 3 || sim.agentBusy || sim.callerPending || sim.t - Math.max(state.lastProgressAt, lastSaid) < 4000) return;
      state.lastProgressAt = sim.t;
      state.repeats++;
      return { caller: [callerSays(sim, steps[state.step]!.say)] };
    },
  };
}

// ── scoring ──────────────────────────────────────────────────────────────────

function agentIntervals(ev: SimEvent[], endMs: number): [number, number][] {
  const out: [number, number][] = [];
  let start = -1;
  for (const e of ev) {
    if (e.kind === 'agent_start' && start < 0) start = e.t;
    if ((e.kind === 'agent_end' || (e.kind === 'stop' && e.audible)) && start >= 0) { out.push([start, e.t]); start = -1; }
  }
  if (start >= 0) out.push([start, endMs]);
  return out;
}

export function score(name: ScenarioName, sim: Sim, ev: SimEvent[], script: Script): Outcome {
  const endMs = script.seconds * 1000;
  const agent = agentIntervals(ev, endMs);
  const directed = sim.utts.filter(u => u.label === 'directed' || u.label === 'opener').map(u => [u.start * 1000 + (u.clip.words[0]?.start ?? 0) * 1000, u.vEnd * 1000] as [number, number]);
  let maxOverlapMs = 0;
  for (const [a0, a1] of agent) for (const [c0, c1] of directed) maxOverlapMs = Math.max(maxOverlapMs, Math.min(a1, c1) - Math.max(a0, c0));
  const stops = ev.filter(e => e.kind === 'stop' && e.audible);
  const resumed = ev.filter(e => e.kind === 'agent_start' && e.text === '(resume)').length;
  const commits = ev.filter(e => e.kind === 'commit');
  const directedWords = new Set(sim.utts.filter(u => u.label === 'directed' || u.label === 'opener').flatMap(u => norm(u.text).split(/\s+/).filter(w => w.length > 2)));
  const phantomReplies = commits.filter(c => !norm(c.text ?? '').split(/\s+/).some(w => directedWords.has(w))).length;
  const base = { scenario: name, maxOverlapMs: Math.max(0, maxOverlapMs), phantomReplies, pauses: resumed, agentTurns: Math.max(1, ev.filter(e => e.kind === 'agent_start' && e.text !== '(resume)').length) };
  // A stop that was resumed isn't a cut-off.
  const cutOffs = Math.max(0, stops.length - resumed);

  switch (name) {
    case 'noise_only': case 'backchannel': case 'side_talk': {
      // The opener must be answered (one commit), then nothing may cut the reply off or be answered.
      const answered = commits.length >= 1;
      return { ...base, falseInterrupts: cutOffs || !answered ? 1 : 0, agentTurns: 1, phantomReplies: Math.max(0, commits.length - 1), pass: answered && cutOffs === 0 && commits.length === 1 };
    }
    case 'interrupt': {
      const u0 = sim.utts.find(u => u.label === 'directed');
      if (!u0) return { ...base, falseInterrupts: 1, agentTurns: 1, pass: false };   // the opener was never answered
      const onset = (u0.start + (u0.clip.words[0]?.start ?? 0)) * 1000;
      const stop = stops.find(s => s.t >= onset - 100);
      const falseBefore = stops.some(s => s.t < onset - 100);
      const yieldMs = stop ? stop.t - onset : undefined;
      // ...and the interruption itself must be answered (a commit after it began).
      const answered = commits.some(c => c.t > onset);
      return { ...base, falseInterrupts: falseBefore ? 1 : 0, agentTurns: 1, yieldMs, pass: !falseBefore && yieldMs !== undefined && yieldMs <= 300 && answered };
    }
    case 'pause': {
      const a = sim.utts[0]!, b = sim.utts[1];
      const jumpedIn = agent.some(([s]) => s > a.start * 1000 && s < (b ? b.vEnd * 1000 : endMs));
      const last = commits[commits.length - 1]?.text ?? '';
      const gotB = !!b && norm(b.text).split(/\s+/).filter(w => w.length > 2).some(w => norm(last).includes(w));
      return { ...base, falseInterrupts: 0, jumpedIn, pass: !jumpedIn && gotB };
    }
    case 'question': {
      const u = sim.utts[0]!;
      const c = commits.find(x => x.t >= u.start * 1000);
      const replyMs = c ? c.t - u.vEnd * 1000 : undefined;
      return { ...base, falseInterrupts: 0, replyMs, pass: replyMs !== undefined && replyMs <= 800 };
    }
    case 'booking': {
      const st = (script as unknown as { state: { done: boolean } }).state;
      return { ...base, falseInterrupts: cutOffs, completed: st.done, pass: st.done };
    }
  }
}
