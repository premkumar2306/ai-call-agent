import { toInstant } from '../utils/time';

// Google Calendar "event template" link: opens a pre-filled event the patient
// saves to their own calendar. No account or API access of ours involved.
// (.ics isn't attached: WhatsApp doesn't list text/calendar as a document type.)

/** Beyond this the address is left out, to keep the message inside Meta's length limit. */
const MAX_LINK = 600;

const stamp = (d: Date) => d.toISOString().replace(/[-:]|\.\d{3}/g, '');

export function googleCalendarLink(opts: {
  title: string; scheduledAt: string; durationMinutes: number; timeZone?: string; location?: string | null;
}): string {
  const start = toInstant(opts.scheduledAt, opts.timeZone);
  const end = new Date(start.getTime() + opts.durationMinutes * 60_000);
  const params = new URLSearchParams({ action: 'TEMPLATE', text: opts.title.slice(0, 80), dates: `${stamp(start)}/${stamp(end)}` });
  const base = `https://calendar.google.com/calendar/render?${params}`;
  if (!opts.location) return base;
  const full = `${base}&${new URLSearchParams({ location: opts.location.slice(0, 120) })}`;
  return full.length <= MAX_LINK ? full : base;
}
