// Local stand-ins for every outside service a call touches, speaking each
// provider's real wire protocol. The Worker reaches them through
// PROVIDER_MOCK_URL (src/utils/provider-mock.ts): https://api.X/path arrives
// here as /api.X/path. Everything they receive is logged for the e2e checks.
//
//   Anthropic   POST /v1/messages            SSE stream (or JSON), scripted "brain" below
//   Deepgram    WS   /v1/listen              Results / SpeechStarted, driven by say()
//   Sarvam STT  WS   /speech-to-text/ws      events + data, driven by say()
//   Cartesia    POST /tts/bytes              raw µ-law 8 kHz
//   Sarvam TTS  POST /text-to-speech/stream  raw µ-law 8 kHz
//   Razorpay    /v1/plans, /v1/subscriptions[/:id[/cancel|/addons]], PATCH /v1/subscriptions/:id, /v1/invoices/:id
//               (stateful: the e2e sets a subscription's status with razorpaySub(id))
//   Resend      POST /emails                 logged with the body (log.email)
//   WhatsApp    graph.facebook.com           messages / mark-as-read logged; media → voice-note bytes
//   Deepgram    POST /v1/listen              voice-note transcription (the "audio" is the text)
//   Resend / Twilio REST                     accepted and logged
//   Integration checks (GET models, projects, voices, domains, plans, accounts) answer 200;
//   failing.add(host) makes that host answer 401 echoing the credentials it was sent,
//   so the e2e can prove the Worker redacts them.

import http from 'node:http';
import { WebSocketServer } from 'ws';

export async function startMocks({ port = 0 } = {}) {
  const log = { calendarEvents: [], tts: [], stt: [], anthropic: [], razorpay: [], plivo: [], hangups: [], email: [], whatsapp: [], sms: [], deepgramRest: [], other: [], sttAudio: { deepgram: 0, sarvam: 0, 'sarvam-rt': 0 }, sarvamSttFormats: new Set() };
  let stt = null;   // the call's open speech-recognition socket { kind, ws, t }
  const failing = new Set();
  // Calls whose carrier ignored our stream close: still live until a REST hangup arrives.
  const stuck = new Set();
  // Faults a scenario switches on: refuse the next N speech-socket upgrades, fail the next N
  // voice requests, slow every model reply.
  const faults = { sttRefuse: 0, ttsFail: 0, llmDelayMs: 0, ttsDelayMs: 0, msPerWord: 0 };
  // Who answers for the AI model instead of the scripted brain below (e2e/conversation.mjs): `forward(body, req, res)`
  // passes the call's requests on to the real API; `decide(request)` is another script.
  const model = { forward: null, decide: null };
  // Plivo account contents for GET Number/ and Application/:id/ (set by the run).
  const plivo = { numbers: [], apps: {} };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://mock');
    const [, host, ...rest] = url.pathname.split('/');
    const path = '/' + rest.join('/');
    const body = await readBody(req);
    try {
      if (failing.has(host)) {
        log.other.push({ host, path, method: req.method, failed: true });
        return json(res, 401, { err_msg: `Invalid credentials: ${req.headers.authorization ?? req.headers['x-api-key'] ?? ''}` });
      }
      if (host === 'api.anthropic.com' && path === '/v1/messages') {
        if (faults.llmDelayMs) await sleep(faults.llmDelayMs);
        const parsed = JSON.parse(body);
        if (model.forward && parsed.stream) return model.forward(body, req, res);
        return anthropic(parsed, res, log, model.decide ?? decide);
      }
      if (host === 'ics.mock.test') {
        // A practice-software calendar export: today (IST) is fully booked.
        log.other.push({ host, path, method: req.method });
        const d = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
        res.writeHead(200, { 'content-type': 'text/calendar' });
        return res.end(['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:e2e-1', `DTSTART;VALUE=DATE:${d}`, 'SUMMARY:Booked in practice software', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n'));
      }
      if (host === 'api.cartesia.ai' && path === '/tts/bytes') {
        const b = JSON.parse(body);
        if (faults.ttsFail > 0) { faults.ttsFail--; log.other.push({ host, path, failed: true }); return json(res, 503, { error: 'unavailable' }); }
        if (faults.ttsDelayMs) await sleep(faults.ttsDelayMs);
        log.tts.push({ provider: 'cartesia', text: b.transcript, format: b.output_format, speed: b.generation_config?.speed, at: Date.now() });
        return audioResponse(res, b.transcript, faults.msPerWord || MS_PER_WORD);
      }
      if (host === 'api.sarvam.ai' && path === '/text-to-speech/stream') {
        const b = JSON.parse(body);
        if (faults.ttsDelayMs) await sleep(faults.ttsDelayMs);
        log.tts.push({ provider: 'sarvam', text: b.text, format: { codec: b.output_audio_codec, sample_rate: b.speech_sample_rate, language: b.language_code }, pace: b.pace, at: Date.now() });
        return audioResponse(res, b.text);
      }
      // Google OAuth and Calendar: any code connects, free/busy is empty, events are logged.
      if (host === 'oauth2.googleapis.com' && path === '/token') {
        const idToken = `x.${Buffer.from(JSON.stringify({ email: 'clinic@example.com' })).toString('base64url')}.x`;
        return json(res, 200, { access_token: 'g-access-mock', refresh_token: 'g-refresh-mock', expires_in: 3600, id_token: idToken, scope: 'openid email https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.readonly' });
      }
      if (host === 'www.googleapis.com' && path === '/calendar/v3/freeBusy') {
        return json(res, 200, { calendars: Object.fromEntries(JSON.parse(body).items.map(i => [i.id, { busy: [] }])) });
      }
      if (host === 'www.googleapis.com' && /^\/calendar\/v3\/calendars\/[^/]+\/events$/.test(path) && req.method === 'POST') {
        log.calendarEvents.push({ ...JSON.parse(body), at: Date.now() });
        return json(res, 200, { id: `gcal-${log.calendarEvents.length}` });
      }
      if (host === 'graph.facebook.com') return graph(req, path, body, res, log, url);
      // Carrier call-control REST (CallTerminator): status reads and hangups.
      const twCall = host === 'api.twilio.com' && path.match(/\/Calls\/([^/]+)\.json$/);
      if (twCall) {
        const sid = twCall[1];
        if (req.method === 'POST') { log.hangups.push({ carrier: 'twilio', sid, body: body, at: Date.now() }); stuck.delete(sid); return json(res, 200, { sid, status: 'completed' }); }
        return json(res, 200, { sid, status: stuck.has(sid) ? 'in-progress' : 'completed', duration: '7', end_time: new Date().toUTCString() });
      }
      const plCall = host === 'api.plivo.com' && path.match(/^\/v1\/Account\/[^/]+\/Call\/([^/]+)\/$/);
      if (plCall) {
        const sid = plCall[1];
        if (req.method === 'DELETE') { log.hangups.push({ carrier: 'plivo', sid, at: Date.now() }); stuck.delete(sid); res.writeHead(204); return res.end(); }
        return stuck.has(sid) ? json(res, 200, { call_uuid: sid, call_status: 'in-progress' }) : json(res, 404, { error: 'not found' });
      }
      if (host === 'api.twilio.com' && path.endsWith('/Messages.json')) {
        const f = new URLSearchParams(body);
        log.sms.push({ to: f.get('To'), from: f.get('From'), body: f.get('Body'), at: Date.now() });
        return json(res, 201, { sid: `SM${Date.now()}`, status: 'queued' });
      }
      if (host === 'api.deepgram.com' && path === '/v1/listen' && req.method === 'POST') {
        log.deepgramRest.push({ query: Object.fromEntries(url.searchParams), contentType: req.headers['content-type'], at: Date.now() });
        return json(res, 200, { results: { channels: [{ alternatives: [{ transcript: body, confidence: 0.97 }] }] } });
      }
      if (host === 'api.razorpay.com') return razorpay(req.method, path, body, req.headers.authorization, res, log);
      if (host === 'api.resend.com' && path === '/emails') {
        const b = JSON.parse(body);
        log.email.push({ to: b.to?.[0], subject: b.subject, text: b.text, html: !!b.html, at: Date.now() });
        return json(res, 200, { id: `email_${Date.now()}` });
      }
      if (host === 'api.plivo.com') {
        log.plivo.push({ method: req.method, path, auth: !!req.headers.authorization });
        if (req.method !== 'GET') return json(res, 405, { error: 'read-only mock' });
        if (/^\/v1\/Account\/[^/]+\/Number\/$/.test(path)) return json(res, 200, { meta: { limit: 20, offset: 0 }, objects: plivo.numbers });
        const app = path.match(/^\/v1\/Account\/[^/]+\/Application\/([^/]+)\/$/);
        if (app) return plivo.apps[app[1]] ? json(res, 200, plivo.apps[app[1]]) : json(res, 404, { error: 'not found' });
        if (/^\/v1\/Account\/[^/]+\/$/.test(path)) return json(res, 200, { account_type: 'standard', auth_id: 'mock' });
      }
      log.other.push({ host, path, method: req.method });
      return json(res, 200, { id: `mock_${Date.now()}`, sid: 'SMmock', messages: [{ id: 'wamid.mock' }] });
    } catch (e) {
      console.error('[mock]', host, path, e);
      return json(res, 500, { error: String(e?.message || e) });
    }
  });

  // Speech recognition: Deepgram and Sarvam both open WebSockets.
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://mock');
    const kind = url.pathname.startsWith('/api.deepgram.com/') ? 'deepgram'
      : url.pathname.startsWith('/api.sarvam.ai/speech-to-text-realtime/') ? 'sarvam-rt'
      : url.pathname.startsWith('/api.sarvam.ai/speech-to-text') ? 'sarvam' : null;
    if (!kind) { socket.destroy(); return; }
    if (faults.sttRefuse > 0) { faults.sttRefuse--; log.other.push({ host: kind, path: 'upgrade', failed: true }); socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n'); socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, ws => {
      const entry = { kind, ws, t: 0, query: Object.fromEntries(url.searchParams) };
      log.stt.push({ kind, query: entry.query, at: Date.now() });
      stt = entry;
      ws.on('message', (data, isBinary) => {
        if (kind === 'deepgram' || kind === 'sarvam-rt') {
          if (isBinary) log.sttAudio[kind] += data.length;
          return;   // control frames (KeepAlive / Finalize / CloseStream, or Sarvam's {"event":"end"})
        }
        try {
          const m = JSON.parse(String(data));
          if (m.audio?.data) {
            log.sttAudio.sarvam += Buffer.from(m.audio.data, 'base64').length;
            log.sarvamSttFormats.add(`${m.audio.encoding}@${m.audio.sample_rate}`);
          }
        } catch { /* ignore */ }
      });
      ws.on('close', () => { if (stt === entry) stt = null; });
    });
  });

  await new Promise(r => server.listen(port, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;

  /** The caller says `text`: the open STT socket recognises it, as its provider would. `speaker`: whose voice
   *  it is, labelled on each word only when the Worker asked for speaker labels (diarize=true). */
  async function say(text, { voicedMs = 200, speaker = 0 } = {}) {
    if (!stt) throw new Error('no speech-recognition socket is open');
    const { kind, ws, query } = stt;
    if (kind === 'deepgram') {
      const words = query.diarize === 'true' ? text.split(/\s+/).map(word => ({ word, speaker })) : [];
      const start = stt.t, duration = Math.max(0.6, text.split(/\s+/).length * 0.3);
      stt.t += duration + 0.2;
      const results = (is_final, speech_final) => JSON.stringify({
        type: 'Results', is_final, speech_final, start, duration,
        channel: { alternatives: [{ transcript: text, confidence: 0.98, words }] },
      });
      ws.send(JSON.stringify({ type: 'SpeechStarted', timestamp: start }));
      await sleep(120);
      ws.send(results(false, false));
      await sleep(200);
      ws.send(results(true, true));
    } else if (kind === 'sarvam-rt') {
      // Sarvam's realtime socket: partial words while the caller talks, then the final.
      const words = text.split(/\s+/);
      ws.send(JSON.stringify({ event: 'vad.speech_start' }));
      await sleep(120);
      ws.send(JSON.stringify({ event: 'transcript.partial', text: words.slice(0, Math.ceil(words.length / 2)).join(' ') }));
      await sleep(Math.max(80, voicedMs - 120));
      ws.send(JSON.stringify({ event: 'transcript.partial', text }));
      ws.send(JSON.stringify({ event: 'vad.speech_end' }));
      await sleep(60);
      ws.send(JSON.stringify({ event: 'transcript.final', text, words: [] }));
    } else {
      ws.send(JSON.stringify({ type: 'events', data: { signal_type: 'START_SPEECH' } }));
      await sleep(voicedMs);
      ws.send(JSON.stringify({ type: 'events', data: { signal_type: 'END_SPEECH' } }));
      ws.send(JSON.stringify({ type: 'data', data: { transcript: text } }));
    }
  }

  /** A cough or line noise: the recogniser hears speech but produces no words. */
  async function cough() {
    if (!stt) throw new Error('no speech-recognition socket is open');
    const { kind, ws } = stt;
    if (kind === 'deepgram') {
      ws.send(JSON.stringify({ type: 'SpeechStarted', timestamp: stt.t }));
      await sleep(250);
      ws.send(JSON.stringify({ type: 'UtteranceEnd', last_word_end: stt.t + 0.3 }));
    } else if (kind === 'sarvam-rt') {
      ws.send(JSON.stringify({ event: 'vad.speech_start' }));
      await sleep(250);
      ws.send(JSON.stringify({ event: 'vad.speech_end' }));
    } else {
      ws.send(JSON.stringify({ type: 'events', data: { signal_type: 'START_SPEECH' } }));
      await sleep(250);
      ws.send(JSON.stringify({ type: 'events', data: { signal_type: 'END_SPEECH' } }));
    }
  }

  return {
    url, log, say, cough, faults, model,
    /** The provider drops the open speech socket (no close frame), as a network failure would. */
    dropStt: () => stt?.ws.terminate(),
    /** The mock's stored Razorpay subscription, to change its status as Razorpay would. */
    razorpaySub: id => subs.get(id),
    failing, stuck,
    plivo,
    /** Meta's side of WhatsApp: stored templates and each number's health. */
    wa: waState,
    sttKind: () => stt?.kind ?? null,
    close: () => new Promise(r => { wss.close(); server.close(r); server.closeAllConnections?.(); }),
  };
}

// ── Anthropic: a small scripted receptionist ─────────────────────────────────
// Enough judgement to drive real tool calls through the Worker's tool router:
// asks for availability, books the slot the tool offered, transfers, says bye.

function decide(req) {
  const msgs = req.messages ?? [];
  const last = msgs.at(-1);
  const tools = new Set((req.tools ?? []).map(t => t.name));
  const system = typeof req.system === 'string' ? req.system : (req.system ?? []).map(b => b.text ?? '').join('\n');
  const hindi = /LANGUAGE/.test(system) && /हिंदी|Hindi/.test(system);
  const say = (en, hi) => ({ text: hindi && hi ? hi : en });
  const toolResults = msgs.flatMap(m => Array.isArray(m.content) ? m.content.filter(b => b.type === 'tool_result') : []);
  const lastIsToolResult = Array.isArray(last?.content) && last.content.some(b => b.type === 'tool_result');
  const userTexts = msgs.filter(m => m.role === 'user' && !(Array.isArray(m.content) && m.content.some(b => b.type === 'tool_result')))
    .map(m => (Array.isArray(m.content) ? m.content.map(b => b.text ?? '').join(' ') : String(m.content ?? '')).toLowerCase());
  const lastUserText = userTexts.at(-1) ?? '';
  const serviceIdOf = () => (system.match(/\[id: ([^\]]+)\]/) ?? [])[1];
  const wantsFirst = t => /(first one|that works|yes please|book it|पहला|ಮೊದಲ|మొదటి|முதல்)/.test(t);
  if (lastIsToolResult) {
    // A chat keeps only the text of earlier turns, so after "the first one
    // works" the model re-checks availability, then books the first slot.
    const r0 = last.content.find(b => b.type === 'tool_result');
    const t0 = typeof r0.content === 'string' ? r0.content : (r0.content ?? []).map(c => c.text ?? '').join('');
    const slot0 = (t0.match(/"datetime":"([^"]+)"/) ?? [])[1];
    const booked = msgs.some(m => m.role === 'assistant' && Array.isArray(m.content) && m.content.some(b => b.type === 'tool_use' && b.name === 'book_appointment'));
    if (slot0 && wantsFirst(lastUserText) && !booked && tools.has('book_appointment') && serviceIdOf()) {
      return { tool: 'book_appointment', input: { product_id: serviceIdOf(), scheduled_at: slot0, customer_name: 'Priya Sharma' } };
    }
    // Say what the tool said (its spoken_response), as the real model would.
    const r = last.content.find(b => b.type === 'tool_result');
    const text = typeof r.content === 'string' ? r.content : (r.content ?? []).map(c => c.text ?? '').join('');
    const spoken = (text.match(/"(?:spoken_response|_spoken_hint)":"((?:[^"\\]|\\.)*)"/) ?? [])[1];
    return { text: spoken ? JSON.parse(`"${spoken}"`) : (hindi ? 'हो गया। और कुछ मदद चाहिए?' : 'Done. Anything else I can help with?'), toolResult: text.slice(0, 300) };
  }

  const userText = (Array.isArray(last?.content) ? last.content.map(b => b.text ?? '').join(' ') : String(last?.content ?? '')).toLowerCase();
  const serviceId = (system.match(/\[id: ([^\]]+)\]/) ?? [])[1];
  const findSlot = () => {
    for (const r of toolResults.slice().reverse()) {
      const text = typeof r.content === 'string' ? r.content : (r.content ?? []).map(c => c.text ?? '').join('');
      const m = text.match(/"datetime":"([^"]+)"/);
      if (m) return m[1];
    }
    return null;
  };

  // Guardrail scenarios: a model that invents a price, and one that claims a booking it never made.
  if (/root canal/.test(userText)) return say('A root canal costs 7500 rupees.');
  if (/confirm my booking/.test(userText)) return say("You're all set, your appointment is confirmed.");
  if (/(staff|person|someone|human|transfer|किसी से बात|ಯಾರಾದರೂ|ఎవరితోనైనా|யாரிடமாவது)/.test(userText) && tools.has('transfer_to_staff')) {
    return { tool: 'transfer_to_staff', input: { reason: 'caller asked for a person' } };
  }
  if (/(first one|that works|yes please|book it|पहला|ಮೊದಲ|మొదటి|முதல்)/.test(userText) && tools.has('book_appointment')) {
    const slot = findSlot();
    if (slot && serviceId) return { tool: 'book_appointment', input: { product_id: serviceId, scheduled_at: slot, customer_name: 'Priya Sharma' } };
    if (!slot && serviceId && tools.has('check_availability')) return { tool: 'check_availability', input: { service_id: serviceId } };
  }
  if (/(book|appointment|बुक|अपॉइंटमेंट|ಬುಕ್|ಅಪಾಯಿಂಟ್|బుక్|అపాయింట్|புக்|அப்பாயிண்ட்)/.test(userText) && tools.has('check_availability') && serviceId) {
    return { tool: 'check_availability', input: { service_id: serviceId } };
  }
  if (/leave my (phone )?number/.test(userText)) return say('What phone number should I use to reach you?');
  if (/(tell me about|your services)/.test(userText)) {
    return say('We offer general consultations, follow-up visits and routine check-ups. Each consultation takes about thirty minutes with one of our doctors. Follow-up visits are shorter and usually take fifteen minutes. We are open every weekday from nine in the morning until six in the evening. You can also book online or ask me to find a time for you right now.');
  }
  if (/(bye|thank you|धन्यवाद)/.test(userText)) return say('Thank you for calling. Goodbye!', 'कॉल करने के लिए धन्यवाद। नमस्ते!');
  return say('Sure, I can help with that. Would you like to book a consultation?', 'ज़रूर, मैं मदद कर सकती हूँ। क्या आप अपॉइंटमेंट बुक करना चाहेंगे?');
}

function anthropic(req, res, log, brain) {
  const d = brain(req);
  const lastMsg = (req.messages ?? []).at(-1);
  const lastUser = Array.isArray(lastMsg?.content) ? lastMsg.content.map(b => b.text ?? '').join(' ') : String(lastMsg?.content ?? '');
  log.anthropic.push({ lastUser, model: req.model, stream: !!req.stream, decision: d.tool ?? 'text', toolResult: d.toolResult, tools: (req.tools ?? []).length, at: Date.now() });
  const usage = { input_tokens: 1200, output_tokens: 40, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 };
  const id = `msg_mock_${Date.now()}`;
  const block = d.tool
    ? { type: 'tool_use', id: `toolu_${Date.now()}`, name: d.tool, input: d.input }
    : { type: 'text', text: d.text };
  const stop = d.tool ? 'tool_use' : 'end_turn';
  if (!req.stream && (req.tools ?? []).length) {
    // Non-streaming agent loop (WhatsApp): the same decision as one message.
    return json(res, 200, { id, type: 'message', role: 'assistant', model: req.model, content: [block], stop_reason: stop, stop_sequence: null, usage });
  }
  if (!req.stream) {
    // Non-streaming callers (the after-call classifier) get a plain message.
    return json(res, 200, { id, type: 'message', role: 'assistant', model: req.model, content: [{ type: 'text', text: '{"category":"booking","summary":"Caller booked a consultation."}' }], stop_reason: 'end_turn', stop_sequence: null, usage });
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  ev('message_start', { message: { id, type: 'message', role: 'assistant', model: req.model, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } } });
  if (block.type === 'text') {
    ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    for (const part of block.text.match(/[^.!?।]+[.!?।]?\s*/g) ?? [block.text]) {
      ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: part } });
    }
  } else {
    ev('content_block_start', { index: 0, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } });
    ev('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
  }
  ev('content_block_stop', { index: 0 });
  ev('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: usage.output_tokens } });
  ev('message_stop', {});
  res.end();
}

// ── WhatsApp Cloud API (Graph) ───────────────────────────────────────────────
// A voice note's media id is `voice-<base64url text>`; its "audio" is that text,
// which the Deepgram mock then "recognises".

const waState = {
  templates: new Map(),                     // `${name}|${language}` → { id, name, language, status, category, components }
  health: { quality_rating: 'GREEN', messaging_limit_tier: 'TIER_1K', name_status: 'APPROVED' },
};
let tplSeq = 0;

function graph(req, path, body, res, log, url) {
  const auth = req.headers.authorization ?? '';
  const parsed = body ? JSON.parse(body) : null;
  const m = path.match(/^\/(v\d+\.\d+)\/([^/]+)(\/messages|\/message_templates)?$/);
  log.whatsapp.push({ method: req.method, path, version: m?.[1], phoneNumberId: m?.[3] === '/messages' ? m[2] : null, body: parsed, auth: auth.startsWith('Bearer '), at: Date.now() });
  if (!auth.startsWith('Bearer ')) return json(res, 401, { error: { code: 190, message: 'Invalid OAuth access token' } });
  const dl = path.match(/^\/media-download\/(.+)$/);
  if (dl) {
    res.writeHead(200, { 'content-type': 'audio/ogg' });
    return res.end(Buffer.from(dl[1].replace(/^voice-/, ''), 'base64url').toString('utf8'));
  }
  if (m && m[3] === '/message_templates') {
    if (req.method === 'GET') return json(res, 200, { data: [...waState.templates.values()], paging: { cursors: {} } });
    const key = `${parsed?.name}|${parsed?.language}`;
    if (waState.templates.has(key)) return json(res, 400, { error: { code: 100, error_subcode: 2388024, message: 'Content in this language already exists' } });
    if (parsed?.category !== 'UTILITY' || !Array.isArray(parsed?.components)) return json(res, 400, { error: { code: 100, message: 'Invalid parameter' } });
    const t = { id: String(900000 + ++tplSeq), name: parsed.name, language: parsed.language, status: 'PENDING', category: 'UTILITY', components: parsed.components };
    waState.templates.set(key, t);
    return json(res, 200, { id: t.id, status: 'PENDING', category: 'UTILITY' });
  }
  if (m && m[3] === '/messages' && req.method === 'POST') {
    if (parsed?.status === 'read') return json(res, 200, { success: true });
    if (parsed?.type === 'template') {
      const t = waState.templates.get(`${parsed.template?.name}|${parsed.template?.language?.code}`);
      if (!t || t.status !== 'APPROVED') return json(res, 404, { error: { code: 132001, message: 'Template name does not exist in the translation' } });
    }
    return json(res, 200, { messaging_product: 'whatsapp', contacts: [{ input: parsed?.to, wa_id: parsed?.to }], messages: [{ id: `wamid.mock${Date.now()}${Math.floor(Math.random() * 1e6)}` }] });
  }
  if (m && req.method === 'GET' && (url?.searchParams.get('fields') ?? '').includes('quality_rating')) {
    return json(res, 200, { id: m[2], display_phone_number: `+91 80471 ${m[2].slice(-5)}`, verified_name: `Clinic ${m[2].slice(-3)}`, status: 'CONNECTED', ...waState.health });
  }
  if (m && req.method === 'GET') return json(res, 200, { url: `https://graph.facebook.com/media-download/${m[2]}`, mime_type: 'audio/ogg; codecs=opus', id: m[2] });
  return json(res, 404, { error: { message: `mock has no ${req.method} ${path}` } });
}

// ── Razorpay ─────────────────────────────────────────────────────────────────

const subs = new Map();
let rzpSeq = 0;
function razorpay(method, path, body, auth, res, log) {
  const b = body ? JSON.parse(body) : null;
  log.razorpay.push({ method, path, auth: !!auth, body: b });
  if (!auth?.startsWith('Basic ')) return json(res, 401, { error: { code: 'BAD_REQUEST_ERROR', description: 'Authentication failed' } });
  const id = p => `${p}_mock${Date.now()}${++rzpSeq}`;
  if (method === 'GET' && path === '/v1/plans') return json(res, 200, { entity: 'collection', count: 0, items: [] });
  if (method === 'POST' && path === '/v1/plans') return json(res, 200, { id: id('plan'), entity: 'plan', item: b.item });
  if (method === 'POST' && path === '/v1/subscriptions') {
    const sub = { id: id('sub'), entity: 'subscription', plan_id: b.plan_id, status: 'created', short_url: 'https://rzp.io/i/mock', customer_id: null, current_start: null, current_end: null, start_at: b.start_at ?? null };
    subs.set(sub.id, sub);
    return json(res, 200, sub);
  }
  const m = path.match(/^\/v1\/subscriptions\/([^/]+)(\/cancel|\/addons)?$/);
  const sub = m && subs.get(m[1]);
  if (m && !sub) return json(res, 400, { error: { code: 'BAD_REQUEST_ERROR', description: 'The id provided does not exist' } });
  if (m && method === 'GET' && !m[2]) return json(res, 200, sub);
  if (m && method === 'PATCH' && !m[2]) {
    if (sub.status !== 'active') return json(res, 400, { error: { description: 'Subscription can be updated only when active' } });
    if (b.schedule_change_at === 'now') sub.plan_id = b.plan_id; else sub.has_scheduled_changes = true;
    return json(res, 200, sub);
  }
  if (m && method === 'POST' && m[2] === '/cancel') {
    if (!b.cancel_at_cycle_end) sub.status = 'cancelled';
    return json(res, 200, sub);
  }
  if (m && method === 'POST' && m[2] === '/addons') {
    if (!['active', 'authenticated'].includes(sub.status)) return json(res, 400, { error: { description: 'Addon can be created only for active subscriptions' } });
    return json(res, 200, { id: id('ao'), entity: 'addon', item: b.item, quantity: b.quantity });
  }
  const inv = path.match(/^\/v1\/invoices\/([^/]+)$/);
  if (inv && method === 'GET') return json(res, 200, { id: inv[1], entity: 'invoice', subscription_id: [...subs.keys()].at(-1) ?? null });
  return json(res, 404, { error: { description: `mock has no ${method} ${path}` } });
}

// ── helpers ──────────────────────────────────────────────────────────────────

// Far quicker than real speech (about 350), to keep the suite short; `faults.msPerWord` sets a real pace where a
// scenario needs sentences of real length.
const MS_PER_WORD = 60;
function audioResponse(res, text, msPerWord = MS_PER_WORD) {
  // Raw µ-law 8 kHz.
  const bytes = Math.max(1600, String(text).split(/\s+/).length * 8 * msPerWord);
  res.writeHead(200, { 'content-type': 'application/octet-stream' });
  const buf = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i++) buf[i] = i % 16 < 8 ? 0x7f : 0xff;   // a quiet buzz, not silence
  res.end(buf);
}
const json = (res, status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
const readBody = req => new Promise(r => { let d = ''; req.on('data', c => { d += c; }); req.on('end', () => r(d)); });
export const sleep = ms => new Promise(r => setTimeout(r, ms));
