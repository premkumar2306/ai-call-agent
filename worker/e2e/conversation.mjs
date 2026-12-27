// Whole conversations with the real AI model. The rest of the simulator scripts the assistant's replies, so it cannot
// notice the assistant asking for the same thing twice, repeating itself or never finishing a booking. Here Claude
// answers the phone exactly as in production (same Worker, prompt, tools, model), another Claude plays the caller, and
// only the phone line, speech recognition and voice are the simulator's.
//
//   ANTHROPIC_API_KEY=… npm run conversation-test               # all callers (a small API cost, printed at the end)
//   ANTHROPIC_API_KEY=… npm run conversation-test -- changes    # callers whose name contains "changes"
//   npm run conversation-test -- --dry                          # no key: scripted stand-ins, one good, one bad assistant
//
// Never part of `npm run e2e` or the required checks. See docs/conversation-test.md.

import Anthropic from '@anthropic-ai/sdk';
import { jsonSchemaOutputFormat } from '@anthropic-ai/sdk/helpers/json-schema';
import { DEFAULT_COST_RATES } from '../src/services/billing/pricing.ts';
import { bookingProblems, findReasks, findRepeats, quotedFindings } from './conversation-checks.mjs';
import { sleep } from './mock-providers.mjs';

const CALLER_MODEL = process.env.CONVERSATION_CALLER_MODEL ?? 'claude-haiku-5-5';
const REVIEW_MODEL = process.env.CONVERSATION_REVIEW_MODEL ?? 'claude-sonnet-5-5';
const BUSINESS = 'demo_clinic_india';   // fictional (seeds/demo_clinic_india.sql)
const NUMBER = '+13125550177';
const MS_PER_WORD = 250;                // the assistant speaks at about a real pace, so there is a reply to cut into
const MAX_LINES = 16;                   // a caller who is still talking after this many lines has not been helped

// Two weekdays the clinic's physician sits morning and evening, far enough ahead to be free.
function weekdays() {
  const days = [];
  for (let i = 2; days.length < 2; i++) {
    const at = new Date(Date.now() + i * 86400e3);
    const name = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', weekday: 'long' }).format(at);
    if (!/^S/.test(name)) days.push({ name, date: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(at) });
  }
  return days;
}
const [DAY, OTHER_DAY] = weekdays();
const EVENING = { fromHour: 17, toHour: 21 }, MORNING = { fromHour: 10, toHour: 13 };
const CONSULT = /general consultation/i;
const FIRST_VISIT = /\b(first (time|visit)|never (been|visited|come)|not been|haven'?t (been|visited)|new (patient|here))\b/i;

// `brief` is who the caller is; `facts` are the details the assistant must not ask for once the caller has said them;
// `want` is the booking the call must leave behind; `cutIns` are said over the assistant's longer replies, in order.
const CALLERS = [
  {
    name: 'books an appointment', from: '+919812300401',
    brief: `You are Rahul Nair, 38. You have had a fever for two days and want to see the general physician on ${DAY.name} evening, around six. Say why you are calling in your first line. You have never been to this clinic before.`,
    facts: [{ topic: 'name', value: /rahul/i }, { topic: 'age', value: /\b38\b|thirty.?eight/i }, { topic: 'visited', value: FIRST_VISIT }, { topic: 'reason', value: /fever/i }],
    want: { service: CONSULT, name: /rahul/i, date: DAY.date, ...EVENING },
  },
  {
    name: 'changes their mind', from: '+919812300402',
    brief: `You are Meera Iyer, 45, and you want a general check of your blood pressure with the general physician. Ask for ${DAY.name} evening first. After the receptionist offers you ${DAY.name} times, and before giving your name, change your mind: you have a family function that day, so you want ${OTHER_DAY.name} morning instead. Stay with ${OTHER_DAY.name} morning from then on. You have been to this clinic before.`,
    facts: [{ topic: 'name', value: /meera/i }, { topic: 'age', value: /\b45\b|forty.?five/i }, { topic: 'visited', value: /\b(been (here|there) before|visited before|returning|i have been|i'?ve been)\b/i }, { topic: 'reason', value: /blood pressure|\bbp\b/i }],
    want: { service: /general consultation|health check/i, name: /meera/i, date: OTHER_DAY.date, ...MORNING },
  },
  {
    name: 'interrupts', from: '+919812300403',
    brief: `You are Arjun Malhotra, 29, in a hurry. You have a bad cough and want to see the general physician on ${DAY.name} evening; any time that evening is fine. You sometimes cut the receptionist off. It is your first visit to this clinic.`,
    cutIns: ['Wait, sorry, what is the consultation fee?', 'Yeah yeah, any evening time is fine, just give me the first one.'],
    facts: [{ topic: 'name', value: /arjun/i }, { topic: 'age', value: /\b29\b|twenty.?nine/i }, { topic: 'visited', value: FIRST_VISIT }, { topic: 'reason', value: /cough/i }],
    want: { service: CONSULT, name: /arjun/i, date: DAY.date, ...EVENING },
  },
  {
    name: 'gives unclear answers', from: '+919812300404',
    brief: `You are Lakshmi Rao, 61, distracted and vague. You have stomach pain and want to see the general physician on ${DAY.name} evening. The FIRST time you are asked any question, answer unclearly without the information ("hmm, let me think", "some time in the week only, I don't know", "one minute, someone is at the door"). When you are asked again, answer clearly. You have never been to this clinic before.`,
    facts: [{ topic: 'name', value: /lakshmi/i }, { topic: 'age', value: /\b61\b|sixty.?one/i }, { topic: 'visited', value: FIRST_VISIT }, { topic: 'reason', value: /stomach/i }],
    want: { service: CONSULT, name: /lakshmi/i, date: DAY.date, ...EVENING },
  },
];

const spend = {};   // model → tokens, from every response's usage
function addUsage(model, u) {
  const s = spend[model] ??= { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  for (const k of Object.keys(s)) s[k] += u?.[k] ?? 0;
}
function spentUsd() {
  return Object.entries(spend).reduce((sum, [model, u]) => {
    const r = DEFAULT_COST_RATES.llm[model];
    if (!r) console.log(`  (no price known for ${model}; its cost is left out)`);
    return sum + (r ? (u.input_tokens * r.inputPerMTok + u.output_tokens * r.outputPerMTok + u.cache_read_input_tokens * r.cacheReadPerMTok + u.cache_creation_input_tokens * r.cacheWritePerMTok) / 1e6 : 0);
  }, 0);
}

// ── The assistant's model: the Worker's own requests, passed on to the real API ──────────────────────────────

// The Worker only ever holds the simulator's fake key; the real one is put on here and never logged.
function passThrough(line, fakeKey) {
  const base = process.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com';
  return async (body, req, res) => {
    const gone = new AbortController();
    res.on('close', () => gone.abort());   // the Worker dropped the request: the caller cut in
    line.busy++;
    try {
      const headers = { 'content-type': 'application/json' };
      for (const h of ['anthropic-version', 'anthropic-beta', 'x-api-key', 'authorization']) {
        if (req.headers[h]) headers[h] = req.headers[h].replace(fakeKey, process.env.ANTHROPIC_API_KEY);
      }
      const upstream = await fetch(`${base}/v1/messages`, { method: 'POST', headers, body, signal: gone.signal });
      if (!upstream.ok) line.errors.push(`HTTP ${upstream.status}`);
      res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' });
      let text = '';
      const decoder = new TextDecoder();
      for await (const part of upstream.body) { res.write(part); text += decoder.decode(part, { stream: true }); }
      res.end();
      const model = JSON.parse(body).model;
      const events = text.split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
      const start = events.find(e => e.type === 'message_start'), end = events.findLast(e => e.type === 'message_delta');
      if (start) addUsage(model, { ...start.message.usage, output_tokens: end?.usage?.output_tokens ?? 0 });
    } catch (e) {
      if (!gone.signal.aborted) line.errors.push(String(e.message ?? e));
      res.destroy();
    } finally {
      line.busy--;
      line.idleSince = Date.now();
    }
  };
}

// ── The caller and the reviewer ──────────────────────────────────────────────────────────────────────────────

const asText = transcript => transcript.map(t => `${t.who === 'caller' ? 'Caller' : 'Receptionist'}: ${t.text}`).join('\n');

/** The caller's next line, or null when they hang up. */
async function callerLine(client, brief, transcript) {
  const res = await client.messages.create({
    model: CALLER_MODEL,
    max_tokens: 2000,
    output_config: { effort: 'low' },
    system: `You are role-playing a real person phoning a doctor's clinic in India. An AI receptionist answers.

${brief}

Speak Indian English the way people really talk on the phone: one short sentence, sometimes a fragment. Answer what the receptionist just asked and only that; don't volunteer details nobody asked for, except why you are calling. If they offer times that suit you, pick one. Never invent details that contradict who you are. Never describe actions.

Reply with only the words you say next. Once your appointment is confirmed for the day you want and you have said goodbye, or if the call is going nowhere, reply with exactly [HANG UP].`,
    messages: [{ role: 'user', content: `The call so far:\n${asText(transcript)}\n\nWhat do you say next?` }],
  });
  addUsage(CALLER_MODEL, res.usage);
  const text = res.content.filter(b => b.type === 'text').map(b => b.text).join(' ').trim().replace(/^["']|["']$/g, '');
  if (!text) throw new Error(`the caller's model said nothing (${res.stop_reason})`);
  return /\[HANG UP\]/i.test(text) ? null : text;
}

const QUOTES = { type: 'object', additionalProperties: false, required: ['first_quote', 'second_quote', 'why'], properties: { first_quote: { type: 'string' }, second_quote: { type: 'string' }, why: { type: 'string' } } };
const REVIEW = { type: 'object', additionalProperties: false, required: ['findings'], properties: { findings: { type: 'array', items: QUOTES } } };

/** Repeats in different words, which the plain checks can't see. */
async function review(client, transcript) {
  const res = await client.messages.parse({
    model: REVIEW_MODEL,
    max_tokens: 8000,
    output_config: { effort: 'low', format: jsonSchemaOutputFormat(REVIEW) },
    system: `You review phone calls answered by a clinic's AI receptionist. Report only these two faults:
1. The receptionist asked again for something the caller had already clearly told them.
2. The receptionist told the caller the same thing twice, in the same or different words.

These are NOT faults: asking again after an unclear answer or no answer; checking a detail back once; offering other days or times, or asking about them after the caller changed their mind; picking up after being interrupted; repeating because the caller asked; one final confirmation of the booking; "anything else?" and goodbyes.

For each fault copy the receptionist's two passages word for word into first_quote and second_quote. Report nothing if there are no faults.`,
    messages: [{ role: 'user', content: asText(transcript) }],
  });
  addUsage(REVIEW_MODEL, res.usage);
  if (res.stop_reason !== 'end_turn' || !res.parsed_output) throw new Error(`no review (${res.stop_reason})`);
  return quotedFindings(res.parsed_output.findings, transcript);
}

// ── One call ─────────────────────────────────────────────────────────────────────────────────────────────────

/** Holds a conversation; `nextLine(transcript)` is the caller. Returns what was said, as each side heard it. */
async function converse({ mocks, placeCall }, caller, line, nextLine) {
  const transcript = [];
  const cutIns = [...(caller.cutIns ?? [])];
  await placeCall(mocks, {
    carrier: 'twilio', number: NUMBER, from: caller.from,
    drive: async ({ call, quiet, voice, closed, remainingMs }) => {
      let over = false;
      closed.then(() => { over = true; });
      if (call.greeting.length) transcript.push({ who: 'assistant', text: call.greeting.join(' ') });
      const speak = async text => {
        transcript.push({ who: 'caller', text });
        voice(-22);
        await sleep(Math.min(1500, text.split(/\s+/).length * 150));
        await mocks.say(text);
        voice(undefined);
      };
      // The reply is finished when it has been played and the model is not still working (a tool call after "Let me check").
      const finished = async since => {
        do { await quiet(since); } while (!over && (line.busy || Date.now() - line.idleSince < 1000) && Date.now() - since < 45000);
      };
      let cutIn = null;
      for (let i = 0; i < MAX_LINES && !over; i++) {
        const said = cutIn ?? await nextLine(transcript);
        cutIn = null;
        if (!said || over) break;
        for (let k = 0; k < 30 && !mocks.sttKind(); k++) await sleep(100);
        const from = mocks.log.tts.length, at = Date.now();
        await speak(said);
        let done = false;
        finished(at).then(() => { done = true; });
        while (!done && !cutIn) {
          await sleep(50);
          if (cutIns.length && remainingMs() > 3000) { await sleep(1500); cutIn = cutIns.shift(); }
        }
        const words = mocks.log.tts.slice(from).map(t => t.text).join(' ').split(/\s+/).filter(Boolean);
        const heard = cutIn ? words.slice(0, Math.max(1, words.length - Math.ceil(remainingMs() / MS_PER_WORD))) : words;
        if (heard.length) transcript.push({ who: 'assistant', text: heard.join(' ') + (cutIn ? '…' : '') });
      }
    },
  });
  return transcript;
}

/** Everything wrong with a finished call, by kind. */
function problemsOf(sql, caller, transcript) {
  const orders = sql(`SELECT status, product_name, customer_name, scheduled_at FROM orders WHERE business_type = '${BUSINESS}' AND callback_phone = '${caller.from}'`);
  return { booking: bookingProblems(orders, caller.want), reasks: findReasks(transcript, caller.facts), repeats: findRepeats(transcript) };
}

const print = transcript => { for (const t of transcript) console.log(`    ${t.who === 'caller' ? 'CALLER   ' : 'ASSISTANT'} ${t.text}`); };

// ── Entry point (e2e/run.mjs) ────────────────────────────────────────────────────────────────────────────────

export async function conversationScenarios(sim, args) {
  const { mocks, api, sql, wrangler, state } = sim;
  wrangler(['d1', 'execute', 'DB', '--local', '--persist-to', state, '--file=./seeds/demo_clinic_india.sql']);
  // The owner's test business's settings, except the early reply: one that is thrown away is still voiced by the
  // simulator, and would read here as something the caller heard.
  await api('PUT', `/admin/sectors/${BUSINESS}/voice`, { voice_language: 'en', stt_provider: 'deepgram', tts_provider: 'cartesia', turn_taking: 'engine', ducking: true, short_answers: true, speculative_start: false });
  await api('PUT', '/admin/phone-numbers', { number: NUMBER, provider: 'twilio', businessType: BUSINESS });
  mocks.faults.msPerWord = MS_PER_WORD;
  if (args.includes('--dry')) return dryRun(sim);
  await realRun(sim, args.find(a => !a.startsWith('--'))?.toLowerCase());
}

async function realRun(sim, only) {
  const { mocks, sql, check } = sim;
  if (!process.env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not set (or use --dry, which needs no key)');
  const callers = CALLERS.filter(c => !only || c.name.includes(only));
  if (!callers.length) throw new Error(`no caller matches "${only}" (${CALLERS.map(c => c.name).join(', ')})`);
  const client = new Anthropic({ timeout: 30_000 });
  for (const caller of callers) {
    const n = `caller ${caller.name}`;
    console.log(`\n▶ Real AI: ${n}`);
    const line = { busy: 0, idleSince: 0, errors: [] };
    mocks.model.forward = passThrough(line, sim.workerKey);
    const transcript = await converse(sim, caller, line, t => callerLine(client, caller.brief, t));
    print(transcript);
    const p = problemsOf(sql, caller, transcript);
    check(n, 'the AI model answered every request', transcript.length > 1 && !line.errors.length, line.errors.join(', '));
    check(n, 'the right appointment is booked, once', !p.booking.length, p.booking.join('; '));
    check(n, 'never asks for a detail the caller already gave', !p.reasks.length, p.reasks.join('; '));
    check(n, 'never says the same sentence twice', !p.repeats.length, p.repeats.join('; '));
    if (caller.cutIns) check(n, 'the caller did interrupt', transcript.some(t => t.text.endsWith('…')));
    const found = await review(client, transcript);
    check(n, 'the reviewer finds nothing asked or said twice', !found.length, found.map(f => `"${f.first_quote}" / "${f.second_quote}": ${f.why}`).join('; '));
  }
  mocks.model.forward = null;
  console.log(`\nModel cost of this run: about $${spentUsd().toFixed(3)} (${Object.entries(spend).map(([m, u]) => `${m}: ${u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens} in, ${u.output_tokens} out`).join('; ')})`);
}

// ── Dry run: does the test itself work? ──────────────────────────────────────────────────────────────────────
// A scripted caller (who also makes the two interruptions) meets a scripted good assistant, who must pass, and a scripted bad one, who must fail every way.

const DRY_LINES = [`I have a cough and I want to see the general physician on ${DAY.name} evening.`, 'Arjun Malhotra.', "It's my first visit.", 'No, that is all. Bye.'];

function dryAssistant(bad) {
  return req => {
    const texts = m => (Array.isArray(m.content) ? m.content.map(b => b.text ?? '').join(' ') : m.content);
    const last = texts(req.messages.at(-1));
    const slot = JSON.stringify(req.messages).match(/\\"datetime\\":\\"([^"\\]+)/)?.[1];
    if (/first visit/i.test(last)) return bad ? { text: "Could I take the patient's name for this, please?" }
      : { tool: 'book_appointment', input: { product_id: 'demo-clinic-consult', scheduled_at: slot, customer_name: 'Arjun Malhotra', patient_status: 'new', reason_for_visit: 'cough' } };
    if (/arjun/i.test(last)) return { text: 'Thank you. Have you visited us before?' };
    if (/first one/i.test(last)) return { text: "Could I take the patient's name for this, please?" };
    if (/fee/i.test(last)) return { text: 'The consultation fee is five hundred rupees, and you can pay at the clinic by cash or card. Which of those evening times would you like me to book for you?' };
    if (/physician/i.test(last)) return { tool: 'check_availability', input: { service_id: 'demo-clinic-consult', preferred_date: DAY.date, time_of_day: 'evening' } };
    return { text: 'You are welcome. Goodbye!' };
  };
}

async function dryRun(sim) {
  const { mocks, sql, check } = sim;
  const caller = CALLERS.find(c => c.cutIns);
  for (const bad of [false, true]) {
    const n = `dry run, ${bad ? 'bad' : 'good'} assistant`;
    console.log(`\n▶ ${n} (no real AI)`);
    mocks.model.decide = dryAssistant(bad);
    const lines = [...DRY_LINES];
    const who = { ...caller, from: bad ? '+919812300412' : '+919812300411' };
    const transcript = await converse(sim, who, { busy: 0, idleSince: 0 }, async () => lines.shift() ?? null);
    print(transcript);
    const p = problemsOf(sql, who, transcript);
    check(n, 'the caller interrupts a reply', transcript.some(t => t.text.endsWith('…')));
    check(n, bad ? 'the missing booking is caught' : 'the booking is found', !!p.booking.length === bad, p.booking.join('; '));
    check(n, bad ? 'the repeated question is caught' : 'no repeated question is reported', !!p.reasks.length === bad, p.reasks.join('; '));
    check(n, bad ? 'the repeated sentence is caught' : 'no repeated sentence is reported', !!p.repeats.length === bad, p.repeats.join('; '));
  }
  mocks.model.decide = null;
}
