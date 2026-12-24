// What makes a whole conversation a failure, as plain functions over the transcript, so the unit tests can show
// that each one catches what it should (test/conversation-checks.test.ts). Used by e2e/conversation.mjs.
//
// A transcript is [{ who: 'caller' | 'assistant', text }], the assistant's text being what the caller heard.

const sentences = text => text.match(/[^.!?।]+[.!?।]*/g)?.map(s => s.trim()).filter(Boolean) ?? [];
const wordsOf = s => s.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s]/gu, '').split(/\s+/).filter(Boolean);

// Words that make two otherwise equal sentences say different things: "I have Monday at ten" / "I have Friday at six".
const SPECIFIC = /^(\d.*|mon|tues|wednes|thurs|fri|satur|sun)(day)?$|^(today|tomorrow|morning|afternoon|evening|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|half|quarter|fifteen|thirty|fortyfive|dr|doctor|not|no|isnt)$/;

const CALLER_ASKED_AGAIN = /\b(sorry|pardon|repeat|say that again|come again|what was that|didn'?t (catch|hear|get)|what did you say|which times?|what times?)\b/i;

const MIN_WORDS = 5;            // "Which works for you?" and "Anything else?" are not repeats worth failing
const SAME_SENTENCE = 0.85;     // share of words two sentences have in common

/** The same sentence said in two different replies, unless the caller had just asked to hear it again. */
export function findRepeats(transcript) {
  const said = [], found = [];
  transcript.forEach((t, i) => {
    if (t.who !== 'assistant') return;
    const asked = CALLER_ASKED_AGAIN.test(transcript[i - 1]?.text ?? '');
    const mine = sentences(t.text).map(text => ({ text, words: wordsOf(text) })).filter(s => s.words.length >= MIN_WORDS);
    if (!asked) {
      for (const s of mine) {
        const earlier = said.find(e => sameSentence(e.words, s.words));
        if (earlier) found.push(`"${s.text}" (said before as "${earlier.text}")`);
      }
    }
    said.push(...mine);
  });
  return found;
}

function sameSentence(a, b) {
  const A = new Set(a), B = new Set(b);
  const shared = [...A].filter(w => B.has(w)).length;
  if (shared / Math.max(A.size, B.size) < SAME_SENTENCE) return false;
  return [...A, ...B].every(w => !SPECIFIC.test(w) || (A.has(w) && B.has(w)));
}

// How a receptionist asks for each detail.
const ASKS = {
  name: /\b((your|the|patient'?s|their|full|what|which) name|name (should|shall|is it|for)|who('s| is| will be) (the (patient|appointment|booking)|coming|this))\b/i,
  visited: /\b((have|has) (you|the patient|he|she|they)\b.*\b(visited|been|come|seen)|(is|are) (this|it|you|they|the patient|he|she)\b.*\b(first (visit|time)|new))\b/i,
  age: /\b(how old|(your|the|patient'?s|their) age)\b/i,
  reason: /\b(reason for|what('s| is) (the (visit|appointment|problem|matter)|bothering)|what (would you like|do you want|do you need) to (see|be seen)|what brings you|what are you coming)\b/i,
};

/**
 * Questions for a detail the caller had already given. `facts` is [{ topic, value }], `value` matching the caller
 * saying it; asking again after a vague answer is fine, because the value has not been said yet.
 */
export function findReasks(transcript, facts) {
  const found = [];
  transcript.forEach((t, i) => {
    if (t.who !== 'assistant') return;
    for (const { topic, value } of facts) {
      const given = transcript.slice(0, i).find(p => p.who === 'caller' && value.test(p.text));
      if (!given) continue;
      // "Is that Rahul?" checks what was heard; it is not asking again. ("Is this your first visit?" always asks.)
      const q = sentences(t.text).find(s => s.endsWith('?') && ASKS[topic].test(s) && (topic === 'visited' || !value.test(s)));
      if (q) found.push(`${topic}: "${q}" after the caller said "${given.text}"`);
    }
  });
  return found;
}

/** What is wrong with the bookings the call left behind; empty when it made exactly the one that was wanted. */
export function bookingProblems(orders, want) {
  const live = orders.filter(o => o.status !== 'CANCELLED');
  if (live.length !== 1) return [`${live.length} active bookings, expected 1`];
  const [o] = live, problems = [];
  const [date, time = ''] = (o.scheduled_at ?? '').split('T');
  const hour = Number(time.slice(0, 2));
  if (!want.service.test(o.product_name)) problems.push(`service "${o.product_name}"`);
  if (!want.name.test(o.customer_name ?? '')) problems.push(`name "${o.customer_name}"`);
  if (date !== want.date) problems.push(`date ${date}, expected ${want.date}`);
  if (!(hour >= want.fromHour && hour < want.toHour)) problems.push(`time ${time.slice(0, 5)}, expected ${want.fromHour}:00 to ${want.toHour}:00`);
  return problems;
}

/** The reviewer's findings whose quotes really are the assistant's words, so an invented one can't fail a call. */
export function quotedFindings(findings, transcript) {
  const heard = transcript.filter(t => t.who === 'assistant').map(t => wordsOf(t.text).join(' '));
  const inCall = q => { const w = wordsOf(q).join(' '); return !!w && heard.some(h => h.includes(w)); };
  return findings.filter(f => inCall(f.first_quote) && inCall(f.second_quote));
}
