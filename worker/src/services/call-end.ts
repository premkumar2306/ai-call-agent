import type { Env } from '../types';

// What the carrier says about the end of a call. Written by the carrier's status
// callbacks (Twilio /status, Plivo /hangup) and by CallTerminator's status read; it is
// read back by CallTerminator, and stored next to our own timing on call_outcomes.
// Log-only: billing still uses our own duration.
export interface CarrierEnd { endedAt?: number; durationSec?: number; source: string }

const key = (sid: string) => `ended:${sid}`;

export async function markCarrierEnded(env: Env, sid: string, end: CarrierEnd): Promise<void> {
  if (!sid) return;
  await env.CACHE.put(key(sid), JSON.stringify(end), { expirationTtl: 3600 }).catch(() => {});
  await recordCarrierTiming(env, sid, end);
}

export async function carrierEnded(env: Env, sid: string): Promise<CarrierEnd | null> {
  try {
    const raw = await env.CACHE.get(key(sid));
    return raw ? JSON.parse(raw) as CarrierEnd : null;
  } catch { return null; }
}

/** UPDATE only: the row is created when the call is finalised; the caller of this retries once the row exists. */
export async function recordCarrierTiming(env: Env, sid: string, end: CarrierEnd): Promise<void> {
  if (end.endedAt == null && end.durationSec == null) return;
  await env.DB.prepare('UPDATE call_outcomes SET carrier_ended_at = COALESCE(?, carrier_ended_at), carrier_duration_seconds = COALESCE(?, carrier_duration_seconds) WHERE call_sid = ?')
    .bind(end.endedAt ?? null, end.durationSec != null ? Math.round(end.durationSec) : null, sid).run().catch(() => {});
}

export async function recordHangupMethod(env: Env, sid: string, method: string, confirmMs: number | null): Promise<void> {
  await env.DB.prepare('UPDATE call_outcomes SET hangup_method = ?, hangup_confirm_ms = ? WHERE call_sid = ?')
    .bind(method, confirmMs, sid).run().catch(() => {});
}

/** Epoch seconds from an RFC 2822 / ISO date string, or undefined. */
export function parseEpoch(v: unknown): number | undefined {
  if (typeof v !== 'string' || !v) return undefined;
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.floor(t / 1000) : undefined;
}

const ASKS_TO_END = /\b(disconnect|hang up|(end|cut) (the|this) call|good ?bye|bye)\b/i;
const NOT_ENDING = /\b(don'?t|do not|not yet|why|did|didn'?t|before|wait)\b/i;
const CLOSING = /\b(no|nope|nothing|thanks?|(that'?s|that is) (it|all|fine)|i'?m (good|done|fine)|all (good|set|done))\b/i;
const FAREWELL = /\b(good ?bye|bye|take care|see you|have an? \w+ (day|evening|night|weekend|one)|(thanks|thank you) for calling)\b/i;

const ANYTHING_ELSE = /\b(anything|something) (else|more)\b|\bany (other|more) (help|questions?)\b|\b(need|want) any (more )?help\b/i;
/** Nothing but a "no" or a thank-you: "No, thank you", "Nope, that's all, thanks so much". */
const ONLY_DECLINES = /^(no|nope|nah|nothing|else|thanks?|you|thats|that|is|it|all|fine|im|good|done|okay|ok|so|very|much|for|now|today|bye|\s)+$/;

/** The caller is done and nothing is left to answer: they asked us to end the call, declined more help, or closed
 *  ("Thank you", "That's it") and got a goodbye. `asked` is what we said before. English only: calls in other
 *  languages keep the silence goodbye. */
export function conversationOver(caller: string, reply: string, lang: string, asked = ''): boolean {
  const c = caller.replace(/\u2019/g, "'").trim(), r = reply.trim();
  if (lang !== 'en' || !r || r.includes('?') || c.includes('?') || c.split(/\s+/).length > 12) return false;
  if (NOT_ENDING.test(c)) return false;
  const bare = c.toLowerCase().replace(/'/g, '').replace(/[^a-z\s]/g, ' ').trim();
  const declined = ANYTHING_ELSE.test(asked) && /\b(no|nope|nah|nothing|thats|that is)\b/.test(bare) && ONLY_DECLINES.test(bare);
  return declined || ASKS_TO_END.test(c) || (CLOSING.test(c) && FAREWELL.test(r));
}
