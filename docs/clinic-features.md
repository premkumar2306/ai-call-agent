# Clinic features

Follow-ups and booking by procedure length, then working alongside a clinic's
[practice software](#practice-software-practo-clinicia-eka). Four per-business switches, all **off by default** (no `clinic_features` row means everything is
off). Owners turn them on in Settings → WhatsApp → **Clinic follow-ups** (Indian businesses). The
API is `GET/PUT /clinic/:business`. Migration 0025.

| Feature | What happens | Needs |
|---|---|---|
| **Book by procedure length** (`durationBooking`) | A slot is offered and booked only if fewer than `capacity` other patients' visits overlap **the whole procedure** (each service's `duration_minutes`, default 60). The booking stores `ends_at`. The final check is part of the atomic insert, so two callers can't take the last chair. Doctors (resources) already book by duration and overlap. | Service durations; `sectors.capacity` = chairs |
| **No-show recovery** (`noShowRecovery`) | When staff mark a visit **No-show**, the patient gets the `no_show` message ("book a new time, or reply CALL"), and a "Missed appointment … call to rebook" task appears in Messages: that's the follow-up call option, made by staff. | Visits marked on Appointments |
| **Recalls** (`recalls`, `recallMonths` 1–36, default 6, optional `recallCategory`) | About N months after a **completed** visit (in that service category, if one is set), the patient gets the `recall` message inviting them to book. Skipped if they already have a later booking. A 7-day catch-up window covers missed cron runs. | Visits marked **Came** |
| **Review requests** (`reviewRequests`, `reviewUrl`) | 2 hours after a visit scheduled in the last week is marked **Came**, the patient gets the clinic's Google review link (`review_request`). | Google review link (g.page / search.google.com / maps.app.goo.gl) |

## Google review policy: no gating

Google's review policy prohibits *selectively soliciting positive reviews* and *discouraging
negative ones* (review gating). So Avery **doesn't** ask for a rating first and send the Google
link only to happy patients. Every patient with a completed visit gets the same message, which
also invites them to reply privately to the clinic. A "quick rating first, then the link only for
4–5 stars" flow was deliberately not built.

## Messages, opt-out and timing

- All three use `sendEventMessage`: the approved WhatsApp template on the business's number,
  free text inside the 24-hour window, else SMS when Twilio SMS is set up. A patient who replied
  STOP (`messaging_consent`) gets nothing (`skipped:opted_out`). Synthetic callers are skipped.
- Template families, with bodies in all six languages (`whatsapp-templates.ts`, `indic-languages.ts`):
  `avery_recall`, `avery_missed_appointment`, `avery_review_request`. Create them from Operator →
  WhatsApp → Templates, and choose them as each event's template once Meta approves them. Until
  then SMS is used. **The Hindi, Hinglish, Kannada, Telugu and Tamil wording needs review
  by a native speaker** ([languages.md](languages.md#verification-status)).
- They run from the **hourly cron** (`17 * * * *`) via `runClinicFollowUps`, at most 200 per run per
  type. Each booking is claimed (`no_show_sent_at` / `review_sent_at` / `recall_sent_at`) before
  sending, so each message goes once. Visits marked more than 7 days ago are never messaged, so
  turning a switch on doesn't blast old visits. Run by hand: `POST /admin/clinic/run` (operator).
- Marked visits also feed the **no-show rate** in [pilot metrics](overflow-pilot.md#metrics-exact-formulas).

## Marking visits

Appointments → open a past appointment → **Came** / **No-show** (click again to clear). API:
`POST /clinic/:business/visits/:orderId { "status": "completed" | "no_show" | null }` (staff).

## Practice software: Practo, Clinicia, Eka

Clinics keep their diary in practice software (or on paper). Avery doesn't write into any of
them. What's supported, exactly:

| Software | Public, documented API? | Calendar export? | What Avery does today |
|---|---|---|---|
| **Practo Ray** | **No public API found.** A directory listing says Ray has no API ([SaaSworthy](https://www.saasworthy.com/product/ray-by-practo)). Third-party "integration guides" describe a partner API at api.practo.com, but they're unofficial and the endpoints are placeholders. Access would have to come from Practo directly. | Not documented publicly. If the clinic's Ray account offers an iCal/Google Calendar feed, use it (ICS row below). | Front-desk confirmation mode. ICS import if the clinic has a feed. |
| **Clinicia** | **No public API found** (searched for a developer documentation site and listings; nothing official). | Not documented publicly. | Front-desk confirmation mode. ICS import if the clinic has a feed. |
| **Eka Care** | **Yes, a documented developer API** ([developer.eka.care](https://developer.eka.care/api-reference/doc-tool/appointment-api/getting-started)): appointment slots, booking and appointments by date; plus a JS SDK and an MCP server. It needs client credentials from Eka. The published endpoint paths differ between pages ([slots reference](https://developer.eka.care/api-reference/doc-tool/appointment-api/get-appointment-slots)). | — | Front-desk confirmation mode. **No Eka adapter yet:** it should be built against a sandbox account with credentials, once the endpoint paths are confirmed with Eka (ekaconnect@eka.care). Until then, nothing calls Eka. |
| **Any software with an iCal / ICS feed, or Google Calendar** | — | ICS (RFC 5545) or Google Calendar | **Read-only availability import** (below), or the existing Google Calendar connection (Calendar page), which already blocks busy times. |

Researched 16 Nov 2026 by web search. The vendor sites were not opened directly, so recheck before
telling a clinic "supported". **Avery never scrapes or uses an undocumented API.**

### The safe default: front-desk confirmation mode

Per business, off by default: Settings → Business → **Practice software** → "Front desk confirms
each booking" (needs the front desk's mobile). `PUT /practice/:business { confirmationMode: true, frontDeskPhone }`.

1. Avery takes the request on the call (or WhatsApp) as usual. The booking is saved as
   **PENDING** with `front_desk_status = pending`, so the slot is held.
2. The caller hears: *"I've sent your request for Cleaning for tomorrow at 10:30 am to the clinic.
   It's pending until the front desk confirms it — you'll get a message as soon as they do."* The
   patient also gets a "pending" SMS when SMS is set up. No "you're booked" message is sent.
3. The front desk gets an SMS (plus an email to the business's notification address) with a link:
   `https://<worker>/fd/<token>` (`WORKER_URL`, else the Plivo/Twilio webhook base). The page
   shows the patient, service and time, a **Confirm** button and a **Suggest another time** picker.
   Opening the page changes nothing, so link previews in WhatsApp or SMS apps can't confirm by
   accident. Only the buttons (POST) do.
4. **Confirm** sets the booking CONFIRMED, and the patient gets the normal confirmation (WhatsApp
   template or SMS). **Suggest** records the time and texts the patient to reply or call to accept.
   The front desk then enters the booking in their own software, as they do today.

The token is 48 random hex characters, stored on the booking and never reused.

### Read-only availability import (ICS)

Per business, off by default: paste the software's calendar feed (https:// or webcal://), then
tick "Use its busy times". `PUT /practice/:business { icsUrl, icsImport: true }`;
`POST /practice/:business/ics/sync` imports now. The hourly cron refreshes it.

- Busy times for the next 14 days are cached in KV (3-hour TTL). They block slots in
  check_availability and in the booking-time re-check, exactly like Google Calendar busy times.
- Parsed: VEVENT with DTSTART + DTEND or DURATION, UTC (`Z`), `TZID=` and all-day dates.
  Skipped: `STATUS:CANCELLED`, `TRANSP:TRANSPARENT`.
  **Not supported:** recurring rules (RRULE): only the first occurrence counts. Most practice
  diaries export one event per appointment, but check the feed.
- Only an `https://` URL; at most 2 MB; 8-second timeout. The URL often contains a private token,
  so the UI never shows it back (only its host).
- Nothing is ever written to the feed or the software.

### Checks

- Unit: `worker/test/practice.test.ts` (ICS parsing, sync + busy merge + booking re-check, front-desk
  request, GET changes nothing, confirm, suggest).
- e2e: `npm run e2e -- practice`. A simulated call is told "pending", the front desk gets the
  link, opening it changes nothing, Confirm confirms and notifies the patient, and an ICS feed
  marking today busy moves the booking to tomorrow.
