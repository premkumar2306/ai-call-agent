import { HTTP_TIMEOUT_MS } from '../config';
import type { Env, Order, SectorMeta } from '../types';
import { formatSlotLabel } from './tool-router.service';
import { formatPhone, localeOf } from '../utils/locale';
import { bookingDetailLines } from './verticals';
import { privacyLinkSuffix } from './disclosure';
import { confirmBookingOnWhatsApp } from './whatsapp-api';
import { resolveVoiceSettings } from './voice-language';
import { hashId } from '../utils/identity';
import { customerHashSalt } from '../config';
import { sendSms } from './sms';
import { eventChoices, resolveTemplate, type WaEvent } from './whatsapp-templates';
import { formatWhen, getBusinessSettings, sendEventMessage } from './whatsapp-outbound';
import { googleCalendarLink } from './calendar-link';
import type { ReplyLanguage } from './whatsapp-api';

// Tells people what the agent did: the business (email to the sector's
// notify_email) and the caller (text to their callback number). Each channel
// is optional and switches on when its credentials exist:
//   email — RESEND_API_KEY (+ EMAIL_FROM), and sectors.notify_email set
//   text  — TWILIO_ACCOUNT_SID + TWILIO_AUTH_TOKEN + TWILIO_SMS_FROM
// Failures are logged, never thrown: a booking is already made by the time
// anyone is told about it.

export type BookingEvent = 'booked' | 'rescheduled' | 'cancelled';

export async function sendEmail(env: Env, to: string, subject: string, text: string, html?: string): Promise<void> {
  if (!env.RESEND_API_KEY || env.RESEND_API_KEY === 'CHANGE_ME') {
    console.log(`[notify] RESEND_API_KEY not set; skipping email "${subject}"`);
    return;
  }
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: env.EMAIL_FROM ?? 'Mogi <mogi@mogi.ai>', to: [to], subject, text, ...(html ? { html } : {}) }),
  });
  if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

const logFail = (what: string) => (e: any) => console.error(`[notify] ${what} failed`, e?.message || e);

// Dates use the business locale; Indian callback numbers are grouped
// ("+91 98765 43210"). Defaults (en-US) give the same text as before.
export function bookingSummary(order: Order, meta?: SectorMeta | null): string {
  const locale = localeOf(meta).locale;
  const when = order.scheduledAt ? formatSlotLabel(order.scheduledAt, undefined, undefined, locale) : 'no time set';
  return [
    `${order.productName} — ${when}`,
    `Customer: ${order.customerName ?? 'not given'}`,
    ...bookingDetailLines(order),
    `Callback: ${order.callbackPhone ? formatPhone(order.callbackPhone) : 'not given'}`,
    order.notes ? `Notes: ${order.notes}` : '',
    `Booking ref: ${order.id.slice(0, 8)}`,
  ].filter(Boolean).join('\n');
}

/** The booked visit's length: its stored end, else the service's duration (60 if unknown). */
async function bookingDuration(env: Env, order: Order): Promise<number> {
  if (order.endsAt && order.scheduledAt) {
    const minutes = (Date.parse(`${order.endsAt.slice(0, 16)}:00Z`) - Date.parse(`${order.scheduledAt.slice(0, 16)}:00Z`)) / 60_000;
    if (minutes > 0) return minutes;
  }
  const row = await env.DB.prepare('SELECT duration_minutes FROM products WHERE id = ?').bind(order.productId)
    .first<{ duration_minutes: number | null }>().catch(() => null);
  return row?.duration_minutes || 60;
}

export async function notifyBooking(env: Env, meta: SectorMeta | null | undefined, order: Order, event: BookingEvent): Promise<void> {
  // svt/latency-test.mjs bookings (see /admin/stream-token) tell nobody.
  if (order.customerIdHashed.startsWith('synthetic-latency-test')) return;
  const name = meta?.name ?? order.businessType;
  const verb = event === 'booked' ? 'New booking' : event === 'rescheduled' ? 'Booking moved' : 'Booking cancelled';
  const jobs: Promise<void>[] = [];
  if (meta?.notifyEmail) {
    jobs.push(sendEmail(env, meta.notifyEmail, `${verb}: ${order.productName}`,
      `${verb} taken by the ${name} phone assistant.\n\n${bookingSummary(order, meta)}\n`).catch(logFail('booking email')));
  }
  if (order.callbackPhone) {
    const when = order.scheduledAt ? ` for ${formatSlotLabel(order.scheduledAt, undefined, undefined, localeOf(meta).locale)}` : '';
    let text = event === 'cancelled'
      ? `${name}: your ${order.productName}${when} is cancelled.`
      : `${name}: you're booked for ${order.productName}${when}.${meta?.address ? ` ${meta.address}.` : ''}${meta?.phone ? ` Questions: ${meta.phone}.` : ''}`;
    // Empty unless the business has the DPDP notice on and a privacy URL set.
    text += privacyLinkSuffix(meta);
    // Once the operator has picked a WhatsApp template for this event
    // (Operator → WhatsApp), the customer gets it on WhatsApp, with this text
    // as the SMS fallback; otherwise SMS as before.
    const waEvent: WaEvent = event === 'cancelled' ? 'cancellation' : 'confirmation';
    // Per business, off by default: the confirmation with address and calendar
    // link replaces the plain one, once its template is approved.
    const lang = resolveVoiceSettings(meta).language as ReplyLanguage;
    const withCalendar = event !== 'cancelled' && !!order.scheduledAt
      && (await getBusinessSettings(env, order.businessType)).calendarConfirmation
      && !!(await resolveTemplate(env, 'confirmation_calendar', lang).catch(() => null));
    if (withCalendar) {
      const link = googleCalendarLink({
        title: `${order.productName} - ${name}`, scheduledAt: order.scheduledAt!,
        durationMinutes: await bookingDuration(env, order), timeZone: meta?.timezone, location: meta?.address,
      });
      const params = [name, order.productName, formatWhen(order.scheduledAt!, lang), meta?.address || '-', link];
      jobs.push(sendEventMessage(env, { event: 'confirmation_calendar', businessType: order.businessType, phone: order.callbackPhone, params, lang, smsText: text })
        .then(r => console.log(`[notify] confirmation_calendar: ${r}`)));
    } else if ((await eventChoices(env).catch(() => ({} as Record<string, string>)))[waEvent]) {
      const params = [name, order.productName, order.scheduledAt ? formatWhen(order.scheduledAt, lang) : '-'];
      jobs.push(sendEventMessage(env, { event: waEvent, businessType: order.businessType, phone: order.callbackPhone, params, lang, smsText: text })
        .then(r => console.log(`[notify] ${waEvent}: ${r}`)));
    } else {
      jobs.push(sendSms(env, order.callbackPhone, text).catch(logFail('confirmation text')));
      // WhatsApp too, via the approved template — only once WA_CONFIRMATION_TEMPLATE is set.
      if (env.WA_CONFIRMATION_TEMPLATE) {
        const phone = order.callbackPhone;
        jobs.push(hashId(phone.replace(/\D/g, ''), customerHashSalt(env)).then(phoneHash => confirmBookingOnWhatsApp(env, {
          businessType: order.businessType, phone, phoneHash, text, lang: resolveVoiceSettings(meta).language,
        })).then(() => undefined).catch(logFail('WhatsApp confirmation')));
      }
    }
  }
  await Promise.all(jobs);
}

export async function notifyMessage(
  env: Env, meta: SectorMeta | null | undefined,
  msg: { callerName?: string | null; callbackPhone?: string | null; message: string; updated?: boolean },
): Promise<void> {
  if (!meta?.notifyEmail) return;
  await sendEmail(env, meta.notifyEmail, `${msg.updated ? 'Updated phone message' : 'Phone message'} from ${msg.callerName ?? 'a caller'}`,
    `Message left with the ${meta.name} phone assistant.\n\nFrom: ${msg.callerName ?? 'not given'}\nCallback: ${msg.callbackPhone ? formatPhone(msg.callbackPhone) : 'not given'}\n\n${msg.message}\n`,
  ).catch(logFail('message email'));
}
