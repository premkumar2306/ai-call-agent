import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createD1, createKV } from './stubs/d1';
import type { Env, Order, SectorMeta } from '../src/types';
import { googleCalendarLink } from '../src/services/calendar-link';
import { notifyBooking } from '../src/services/notify.service';
import { setBusinessSettings } from '../src/services/whatsapp-outbound';
import { defaultFor, setEventChoice } from '../src/services/whatsapp-templates';

const meta = { name: 'Smile Dental', address: '12 MG Road, Pune', timezone: 'Asia/Kolkata', countryCode: 'IN', locale: 'en-IN' } as unknown as SectorMeta;
const order = {
  id: 'o1234567', businessType: 'in_p', productId: 'clean', productName: 'Cleaning', customerIdHashed: 'h1',
  scheduledAt: '2030-01-10T10:00:00', callbackPhone: '+919800000001', customerName: 'Priya', details: null,
} as unknown as Order;

describe('googleCalendarLink', () => {
  const base = { title: 'Cleaning - Smile Dental', scheduledAt: '2030-01-10T10:00:00', durationMinutes: 30, timeZone: 'Asia/Kolkata' };
  it('puts the business-local time in the link as UTC, with the address', () => {
    const u = new URL(googleCalendarLink({ ...base, location: '12 MG Road, Pune' }));
    expect(u.origin + u.pathname).toBe('https://calendar.google.com/calendar/render');
    expect(u.searchParams.get('action')).toBe('TEMPLATE');
    expect(u.searchParams.get('text')).toBe('Cleaning - Smile Dental');
    expect(u.searchParams.get('dates')).toBe('20300110T043000Z/20300110T050000Z');
    expect(u.searchParams.get('location')).toBe('12 MG Road, Pune');
  });
  it('has no whitespace and drops an address that would make it too long', () => {
    const link = googleCalendarLink({ ...base, location: 'ಎಂ ಜಿ ರಸ್ತೆ '.repeat(20) });
    expect(link).not.toMatch(/\s/);
    expect(new URL(link).searchParams.has('location')).toBe(false);
  });
});

describe('booking confirmation with calendar link', () => {
  let env: Env;
  let wa: any[];
  let sms: string[];
  beforeEach(async () => {
    env = {
      DB: createD1() as any, CACHE: createKV() as any, NODE_ENV: 'development', CUSTOMER_HASH_SALT: 's',
      WA_ACCESS_TOKEN: 't', WA_PHONE_NUMBER_ID: '109000000000999',
      TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 't', TWILIO_SMS_FROM: '+15550000000',
    } as Env;
    wa = []; sms = [];
    vi.stubGlobal('fetch', vi.fn(async (u: string, init: RequestInit = {}) => {
      if (String(u).includes('graph.facebook.com')) { wa.push(JSON.parse(String(init.body))); return Response.json({ messages: [{ id: 'w' }] }); }
      sms.push(new URLSearchParams(String(init.body)).get('Body')!);
      return Response.json({ sid: 'SM' });
    }));
    await env.DB.prepare(`INSERT INTO sectors (key, name, model, categories, hours, timezone, currency, country_code, created_at, updated_at) VALUES ('in_p', 'Smile Dental', 'service', '[]', '{}', 'Asia/Kolkata', 'INR', 'IN', 0, 0)`).run();
    await env.DB.prepare(`INSERT INTO vendors (id, name, business_type, contact_email, created_at) VALUES ('v1', 'x', 'in_p', 'x@x', 0)`).run();
    await env.DB.prepare(`INSERT INTO products (id, business_type, vendor_id, vendor_name, name, category, type, fulfillment_type, description, price_cents, original_price_cents, duration_minutes, created_at) VALUES ('clean', 'in_p', 'v1', 'x', 'Cleaning', 'c', 'SERVICE_APPOINTMENT', 'SERVICE_BOOKING', '', 50000, 50000, 30, 0)`).run();
    await env.DB.prepare(`INSERT INTO whatsapp_numbers (phone_number_id, business_type, created_at, updated_at) VALUES ('111', 'in_p', 0, 0)`).run();
  });

  const approve = async (event: 'confirmation' | 'confirmation_calendar') => {
    const def = defaultFor(event);
    await env.DB.prepare(`INSERT INTO wa_templates (name, language, status, body, param_count, updated_at) VALUES (?, 'en', 'APPROVED', ?, ?, 0)`)
      .bind(def.family, def.body.en, def.example.length).run();
    await setEventChoice(env, event, def.family);
  };

  it('switch on and template approved: one message with address and link, no SMS', async () => {
    await approve('confirmation');
    await approve('confirmation_calendar');
    await setBusinessSettings(env, 'in_p', { calendarConfirmation: true });
    await notifyBooking(env, meta, order, 'booked');
    expect(sms).toEqual([]);
    expect(wa).toHaveLength(1);
    expect(wa[0].template.name).toBe('avery_booking_calendar');
    const p = wa[0].template.components[0].parameters.map((x: any) => x.text);
    expect(p.slice(0, 2)).toEqual(['Smile Dental', 'Cleaning']);
    expect(p[3]).toBe('12 MG Road, Pune');
    expect(p[4]).toMatch(/^https:\/\/calendar\.google\.com\/calendar\/render\?action=TEMPLATE&.*dates=20300110T043000Z%2F20300110T050000Z/);
  });

  it('switch off (default): the plain confirmation, as before', async () => {
    await approve('confirmation');
    await approve('confirmation_calendar');
    await notifyBooking(env, meta, order, 'booked');
    expect(wa.map(m => m.template.name)).toEqual(['avery_booking_confirmation']);
  });

  it('switch on but template not approved: falls back to what is sent today', async () => {
    await approve('confirmation');
    await setBusinessSettings(env, 'in_p', { calendarConfirmation: true });
    await notifyBooking(env, meta, order, 'booked');
    expect(wa.map(m => m.template.name)).toEqual(['avery_booking_confirmation']);
  });

  it('a cancellation never carries the link', async () => {
    await approve('confirmation_calendar');
    await setBusinessSettings(env, 'in_p', { calendarConfirmation: true });
    await notifyBooking(env, meta, order, 'cancelled');
    expect(wa).toEqual([]);
    expect(sms).toHaveLength(1);
    expect(sms[0]).not.toMatch(/calendar\.google/);
  });
});
