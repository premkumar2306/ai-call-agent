import { eq, asc } from 'drizzle-orm';
import { getDb } from '../db/client';
import { sectors as sectorsTable, resources as resourcesTable } from '../db/schema';
import type { Env, Resource, SectorMeta } from '../types';
import { resolveVoiceSettings, type EndpointingMode, type InterruptionLevel, type SpeakingRate, type TurnTakingMode, type VoiceSettings } from './voice-language';

// Versioned with the SectorMeta shape: a list cached by an older deploy lacks
// newer fields (assistantName, 0018), so it must not be read after an upgrade.
// The previous key simply expires.
export const SECTORS_CACHE_KEY = 'sectors_list:v2';
const CACHE_KEY = SECTORS_CACHE_KEY;
const CACHE_TTL = 300; // 5 minutes

function rowToMeta(row: typeof sectorsTable.$inferSelect): SectorMeta {
  return {
    name:       row.name,
    model:      row.model as SectorMeta['model'],
    categories: row.categories as string[],
    hours:      row.hours as SectorMeta['hours'],
    timezone:   row.timezone,
    currency:   row.currency,
    locale:     row.locale ?? 'en-US',
    countryCode: row.countryCode ?? 'US',
    address:    row.address ?? undefined,
    phone:      row.phone ?? undefined,
    website:    row.website ?? undefined,
    about:      row.about ?? undefined,
    notifyEmail: row.notifyEmail ?? undefined,
    capacity:   row.capacity ?? 1,
    // Only present when set, so a business without one reads exactly as before.
    ...(row.vertical ? { vertical: row.vertical } : {}),
    aiDisclosure:     row.aiDisclosure ?? undefined,
    disclosureText:   row.disclosureText ?? undefined,
    privacyNoticeUrl: row.privacyNoticeUrl ?? undefined,
    retentionDays:    row.retentionDays ?? undefined,
    ...(row.guardrails ? { guardrails: true } : {}),
    voice: resolveVoiceSettings({ voice: {
      language: row.voiceLanguage as VoiceSettings['language'],
      sttProvider: row.sttProvider as VoiceSettings['sttProvider'],
      ttsProvider: row.ttsProvider as VoiceSettings['ttsProvider'],
      voiceId: row.voiceId ?? undefined,
    } }),
    // Only present when something was chosen, so other businesses read exactly as before.
    ...(row.speakingRate || row.interruptionSensitivity || row.endpointing || row.noiseCancellation != null || row.turnTaking ? { tuning: {
      ...(row.speakingRate ? { speakingRate: row.speakingRate as SpeakingRate } : {}),
      ...(row.interruptionSensitivity ? { interruption: row.interruptionSensitivity as InterruptionLevel } : {}),
      ...(row.endpointing ? { endpointing: row.endpointing as EndpointingMode } : {}),
      ...(row.noiseCancellation != null ? { noiseCancellation: row.noiseCancellation } : {}),
      ...(row.turnTaking ? { turnTaking: row.turnTaking as TurnTakingMode } : {}),
    } } : {}),
    kind:       row.kind ?? undefined,
    ...(row.assistantName ? { assistantName: row.assistantName } : {}),
    // Only present when on, so a business without it reads exactly as before.
    ...(row.dtmfInput ? { dtmfInput: true } : {}),
    ...(row.speculativeStart ? { speculativeStart: true } : {}),
    ...(row.ducking ? { ducking: true } : {}),
    ...(row.speakerLock ? { speakerLock: true } : {}),
    ...(row.shortAnswers ? { shortAnswers: true } : {}),
    ...(row.autoHangup ? { autoHangup: true } : {}),
    ...(row.quietLine ? { quietLine: true } : {}),
    ...(row.silencePromptSec ? { silencePromptSec: row.silencePromptSec } : {}),
    ...(row.silenceHangupSec ? { silenceHangupSec: row.silenceHangupSec } : {}),
    ...(row.maxCallMinutes ? { maxCallMinutes: row.maxCallMinutes } : {}),
  };
}

function rowToResource(row: typeof resourcesTable.$inferSelect): Resource {
  return {
    id:          row.id,
    name:        row.name,
    ...(row.role ? { role: row.role } : {}),
    hours:       row.hours as Resource['hours'],
    slotMinutes: row.slotMinutes > 0 ? row.slotMinutes : 15,
    feeCents:    row.feeCents ?? null,
    ...(row.about ? { about: row.about } : {}),
    ...(Array.isArray(row.categories) && row.categories.length ? { categories: row.categories } : {}),
  };
}

export async function getSectors(env: Env): Promise<Record<string, SectorMeta>> {
  const cached = await env.CACHE.get(CACHE_KEY);
  if (cached) return JSON.parse(cached);

  const db = getDb(env.DB);
  const rows = await db.select().from(sectorsTable).where(eq(sectorsTable.isActive, true));
  const result: Record<string, SectorMeta> = {};
  for (const row of rows) result[row.key] = rowToMeta(row);
  // Doctors (resources) ride along with their business; most have none.
  const resourceRows = await db.select().from(resourcesTable)
    .where(eq(resourcesTable.isActive, true))
    .orderBy(asc(resourcesTable.sortOrder), asc(resourcesTable.name));
  for (const r of resourceRows) {
    const meta = result[r.businessType];
    if (meta) (meta.resources ??= []).push(rowToResource(r));
  }

  await env.CACHE.put(CACHE_KEY, JSON.stringify(result), { expirationTtl: CACHE_TTL });
  return result;
}

export async function getSector(env: Env, key: string): Promise<SectorMeta | null> {
  const all = await getSectors(env);
  return all[key] ?? null;
}

export async function upsertSector(env: Env, key: string, data: {
  name: string;
  model: string;
  categories: string[];
  hours: Record<string, string>;
  timezone?: string;
  currency?: string;
  locale?: string;
  countryCode?: string;
  address?: string;
  phone?: string;
  website?: string;
  about?: string;
  notifyEmail?: string;
  capacity?: number;
  vertical?: string | null;
  voice?: Partial<VoiceSettings>;
}): Promise<void> {
  const db = getDb(env.DB);
  const now = new Date();
  await db.insert(sectorsTable).values({
    key,
    name:       data.name,
    model:      data.model,
    categories: data.categories,
    hours:      data.hours,
    timezone:   data.timezone ?? 'America/Chicago',
    currency:   data.currency ?? 'USD',
    locale:     data.locale ?? 'en-US',
    countryCode: data.countryCode ?? 'US',
    address:    data.address,
    phone:      data.phone,
    website:    data.website,
    about:      data.about,
    notifyEmail: data.notifyEmail,
    capacity:   data.capacity ?? 1,
    vertical:   data.vertical ?? null,
    ...voiceColumns(data.voice),
    isActive:   true,
    createdAt:  now,
    updatedAt:  now,
  }).onConflictDoUpdate({
    target: sectorsTable.key,
    set: {
      name:       data.name,
      model:      data.model,
      categories: data.categories,
      hours:      data.hours,
      timezone:   data.timezone ?? 'America/Chicago',
      address:    data.address,
      phone:      data.phone,
      website:    data.website,
      about:      data.about,
      // Only overwritten when given, so re-saving a sector from an older
      // admin form doesn't wipe them.
      ...(data.notifyEmail !== undefined ? { notifyEmail: data.notifyEmail } : {}),
      ...(data.capacity !== undefined ? { capacity: data.capacity } : {}),
      // Locale likewise: an older client that doesn't send it must not reset
      // an Indian business to USD / en-US.
      ...(data.currency !== undefined ? { currency: data.currency } : {}),
      ...(data.locale !== undefined ? { locale: data.locale } : {}),
      ...(data.countryCode !== undefined ? { countryCode: data.countryCode } : {}),
      ...(data.vertical !== undefined ? { vertical: data.vertical } : {}),
      ...voiceColumns(data.voice),
      isActive:   true,
      updatedAt:  now,
    },
  });
  // Invalidate cache
  await env.CACHE.delete(CACHE_KEY);
}

export async function invalidateSectors(env: Env): Promise<void> {
  await env.CACHE.delete(CACHE_KEY);
}

/** Switches conversation guardrails on or off for one business. False when it doesn't exist. */
export async function setGuardrails(env: Env, key: string, enabled: boolean): Promise<boolean> {
  const rows = await getDb(env.DB).update(sectorsTable).set({ guardrails: enabled, updatedAt: new Date() })
    .where(eq(sectorsTable.key, key)).returning({ key: sectorsTable.key });
  await env.CACHE.delete(CACHE_KEY);
  return rows.length > 0;
}

export interface PrivacySettings {
  aiDisclosure: boolean | null;     // null = automatic (on in India)
  disclosureText: string | null;    // null = built-in wording
  privacyNoticeUrl: string | null;
  retentionDays: number | null;     // null = keep
}

// Partial update of the DPDP settings (POST /admin/privacy/:key/settings).
// Only the keys present are written; null clears a setting.
export async function updatePrivacySettings(env: Env, key: string, settings: Partial<PrivacySettings>): Promise<boolean> {
  const set: Partial<typeof sectorsTable.$inferInsert> = {};
  if ('aiDisclosure' in settings) set.aiDisclosure = settings.aiDisclosure;
  if ('disclosureText' in settings) set.disclosureText = settings.disclosureText;
  if ('privacyNoticeUrl' in settings) set.privacyNoticeUrl = settings.privacyNoticeUrl;
  if ('retentionDays' in settings) set.retentionDays = settings.retentionDays;
  if (!Object.keys(set).length) return true;
  const rows = await getDb(env.DB).update(sectorsTable).set({ ...set, updatedAt: new Date() })
    .where(eq(sectorsTable.key, key)).returning({ key: sectorsTable.key });
  await env.CACHE.delete(CACHE_KEY);
  return rows.length > 0;
}

// Only the voice fields that were given (voiceId: undefined clears it).
function voiceColumns(v: Partial<VoiceSettings> | undefined) {
  if (!v) return {};
  return {
    ...(v.language !== undefined ? { voiceLanguage: v.language } : {}),
    ...(v.sttProvider !== undefined ? { sttProvider: v.sttProvider } : {}),
    ...(v.ttsProvider !== undefined ? { ttsProvider: v.ttsProvider } : {}),
    ...('voiceId' in v ? { voiceId: v.voiceId ?? null } : {}),
  };
}

/** Updates only a sector's voice settings. False when the sector doesn't exist. */
export async function updateSectorVoice(env: Env, key: string, voice: Partial<VoiceSettings>): Promise<boolean> {
  const db = getDb(env.DB);
  const cols = voiceColumns(voice);
  if (!Object.keys(cols).length) return !!(await getSector(env, key));
  const res = await db.update(sectorsTable).set({ ...cols, updatedAt: new Date() }).where(eq(sectorsTable.key, key)).returning({ key: sectorsTable.key });
  await env.CACHE.delete(CACHE_KEY);
  return res.length > 0;
}

/** Changes only the given columns of an existing sector. False if there's no such sector. */
export async function updateSector(env: Env, key: string, patch: Partial<Pick<typeof sectorsTable.$inferInsert,
  'name' | 'kind' | 'vertical' | 'assistantName' | 'address' | 'phone' | 'website' | 'timezone' | 'currency' | 'countryCode' | 'locale' | 'hours' | 'about' | 'notifyEmail' | 'capacity' | 'dtmfInput' | 'speculativeStart' | 'ducking' | 'speakerLock' | 'shortAnswers' | 'autoHangup' | 'silencePromptSec' | 'silenceHangupSec' | 'maxCallMinutes' | 'speakingRate' | 'interruptionSensitivity' | 'endpointing' | 'noiseCancellation' | 'turnTaking'>>): Promise<boolean> {
  const rows = await getDb(env.DB).update(sectorsTable)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(sectorsTable.key, key))
    .returning({ key: sectorsTable.key });
  await env.CACHE.delete(CACHE_KEY);
  return rows.length > 0;
}
