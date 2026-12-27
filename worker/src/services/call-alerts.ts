import type { Env } from '../types';
import { hitLimit } from '../middleware';
import { sendEmail } from './notify.service';

export type CallFailure = 'stt' | 'tts' | 'llm';

const WHAT: Record<CallFailure, string> = {
  stt: 'speech recognition',
  tts: 'the voice',
  llm: 'the AI model',
};

/** One email an hour per kind of failure: an outage fails every call. */
const ALERT_EVERY_S = 3600;

/**
 * Emails the operator (ADMIN_NOTIFY_EMAIL) that a live call failed. Never throws. Carries no caller details:
 * the call id's last 8 characters find it in Operator → Calls.
 */
export async function alertCallFailure(env: Env, f: { reason: CallFailure; businessType?: string; callId: string; outcome: string }): Promise<void> {
  try {
    if (!env.ADMIN_NOTIFY_EMAIL || !env.RESEND_API_KEY) {
      console.warn(`[alert] call ${f.callId} failed (${f.reason}); set ADMIN_NOTIFY_EMAIL and RESEND_API_KEY to be emailed about this`);
      return;
    }
    if (await hitLimit(env, `alert:call:${f.reason}`, 1, ALERT_EVERY_S)) return;
    await sendEmail(env, env.ADMIN_NOTIFY_EMAIL, `Avery call problem: ${WHAT[f.reason]} failed`,
      `On a live call for ${f.businessType ?? 'an unknown business'} (call ending ${f.callId}), ${WHAT[f.reason]} failed and did not recover.\n\n`
      + `What the caller got: ${f.outcome}\n\n`
      + 'Check Operator → Integrations → Check now. You will get at most one of these emails an hour for this kind of failure, so more calls may be affected.\n');
  } catch (e: any) {
    console.error('[alert] call failure email failed', e?.message || e);
  }
}
