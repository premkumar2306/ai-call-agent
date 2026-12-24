# Avery Platform

AI phone and WhatsApp receptionist (**Avery**, sold as DeskZen) for clinics, dental practices, law firms and other appointment businesses, in India and the US. Callers talk to Avery in English, Hindi/Hinglish, Kannada, Telugu or Tamil; it answers questions from the business's own services and prices, checks availability, books, reminds, and hands over to staff. Billing is in ₹ with GST (Razorpay) or $.

New here, or a Claude session? Read [`CLAUDE.md`](CLAUDE.md) first: stack, checks, rules and how work is organised.

**Live US demo number: +1 (312) 685-4305**

---

## Architecture

```
Caller → Twilio (US) ─┐
Caller → Exotel (IN) ─┼→ Cloudflare Worker (Hono API)
Caller → Plivo  (IN) ─┘     ├── /twilio/inbound, /exotel/voicebot, /plivo/answer → stream URL + signed token
                        ├── /{twilio,exotel,plivo}/stream → CallRelay Durable Object (1 per call)
                        │                        ├── telephony adapter (carrier protocol ⇄ μ-law 8 kHz)
                        │                        ├── Deepgram or Sarvam (STT)
                        │                        ├── Cartesia or Sarvam (TTS)
                        │                        └── runTurn() ─┐
                        ├── Anthropic Claude (voice AI) ────────┘
                        ├── D1 Database (products, orders, transcripts)
                        └── KV Store (catalog cache, call history)

Browser → Cloudflare Pages (React admin UI)
```

Everything — call audio streaming, STT/TTS, and the LLM agent loop — runs inside the
Cloudflare Worker. There's no separate media-relay service to deploy or keep running.

| Folder | What it is |
|--------|-----------|
| `worker/` | Cloudflare Worker — API, AI logic, Twilio webhooks, call-audio Durable Object |
| `web/` | Cloudflare Pages — React admin dashboard |
| [`docs/`](docs/README.md) | Setup, features, call design, operations and compliance guides |
| `.claude/commands/` | `/add-vertical` skill for Claude Code |

---

## Making a Call

1. Call **+1 (312) 685-4305**
2. Avery greets you and asks how she can help
3. Say what you need — e.g. *"What are your hours on Saturday?"* or *"I need an oil change"*
4. Avery searches services, checks availability, and can book an appointment

The call goes: Twilio → `/twilio/inbound` (returns a `<Stream>` TwiML) → `/twilio/stream`
(WebSocket, upgrades into a per-call `CallRelay` Durable Object) → Deepgram STT → the LLM
agent loop (`runTurn()`) → Cartesia TTS streamed back to the caller, with barge-in support
(interrupting the assistant mid-sentence starts a new turn immediately).

`/twilio/turn` (plain HTTP, TwiML in/out) still exists as a thin wrapper around the same
`runTurn()` logic — useful for `curl`-based testing without a real phone call (see below).

---

## Local Development

### Prerequisites

- Node.js 22+ (see `.nvmrc`; vitest fails to start on Node 21)
- [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/install-and-update/): `npm install -g wrangler`
- Cloudflare account (free tier works)
- Anthropic API key

### 1. Clone and install

```bash
git clone <repo-url>
cd ai-call-agent

# Install worker deps
cd worker && npm install

# Install web deps
cd ../web && npm install
```

### 2. Authenticate with Cloudflare

```bash
wrangler login
```

### 3. Local secrets

```bash
cd worker
cp .dev.vars.example .dev.vars   # gitignored; read by `wrangler dev`
```

`NODE_ENV=development` in `.dev.vars` relaxes the production fail-closed checks
(unsigned Twilio/WhatsApp webhooks, media streams without a signed token) so you
can test with `curl` and the call simulator.

### 4. Create and seed the local database

```bash
cd worker
npm run db:bootstrap:local   # schema.sql + seed data, then drizzle/ migrations
```

### 5. Start local dev server

```bash
cd worker
npm run dev
# → http://localhost:8787
curl http://localhost:8787/health          # liveness
curl "http://localhost:8787/health?deep=1" # also checks D1 + KV
```

Or run worker + web together from the repo root: `./dev.sh`.

### 6. Start the admin UI (optional)

```bash
cd web
cp .env.example .env.local   # VITE_API_URL only — never put secrets in VITE_*
npm run dev
# → http://localhost:5173
```

Sign in with any email address: without `RESEND_API_KEY` the local Worker hands the
one-time code back to the UI (development only), so no email is needed. A new account
goes straight to the onboarding wizard, then to **Home** (recent calls and WhatsApp chats with
their outcome, today's numbers, and a setup checklist). Owners and staff get a left sidebar (a bottom bar and menu on
phones): Home, Calls & messages, Calendar (week / list view of appointments and the Google
Calendar connection), Doctors / Dentists / Lawyers, Try your assistant and, for
owners, Settings (business, phone, voice, WhatsApp, privacy, billing, and **Services & prices**: starter lists per
vertical and paste-a-price-list import). Read-only staff see a view-only Services & prices page instead. Light, dark or follow-the-system theme (sidebar footer). The UI is plain React with one stylesheet
(`web/src/index.css`) and shared components in `web/src/components/ui.tsx`. To use the operator view instead, pick
"Operator? Sign in with the admin key" and enter `ADMIN_SECRET` (`dev-admin-key` in
`.dev.vars.example`); it is kept in `sessionStorage` for the tab only. The operator gets an
**Operator** section (All businesses, Phone numbers, WhatsApp, Plans & billing) plus the same
pages as an owner for whichever business they are managing.

---

## Business accounts (self-serve signup)

Businesses sign themselves up in the admin UI; the operator no longer has to create
every `sectors` row by hand.

- **Sign up / sign in** is one flow: enter an email, get a 6-digit code (sent with Resend),
  enter it. The account is created the first time a code is verified, so the API never
  reveals whether an address already has one. Codes expire after 10 minutes, are
  single-use, die after 5 wrong attempts, and only an HMAC of each is stored. Sends are
  rate-limited per IP (10 / 15 min) and per address (5 / hour); verifies per IP (30 / 15 min).
- **Sessions** are signed tokens (`Authorization: Bearer`, 7 days, kept in `localStorage`).
  They're signed with a key derived from `TOKEN_SECRET` that no other token type uses.
  "Sign out" revokes every session of that user. Cookies aren't used because the UI
  (pages.dev) and the Worker (workers.dev) are different sites.
- **Onboarding wizard** (business incl. country, hours, services, optional doctors /
  dentists / lawyers, review) creates the sector with a unique key (`<name-slug>_<random>`),
  its services and people, and makes the user its owner. Booking/message emails default to
  the owner's address. The business type picks the **call script** (`sectors.vertical`, see
  *Verticals*): clinic and dental → `clinic` (dental with dentist wording), law firm →
  `legal`, auto shop → `general`, everything else → `appointments` (no vehicle questions).
  Changing the type in Settings → Business details changes the script (the UI asks to confirm).
  The last step explains that the Avery team connects the phone number and has a
  **Request a phone number** button (`POST /account/businesses/:key/number-request`): the
  request is stored for the operator (Operator → Phone numbers) and emailed to
  `ADMIN_NOTIFY_EMAIL` when that var and Resend are set.
- **Owner self-service.** Owners manage their **Doctors / Dentists / Lawyers / Team
  members** page (`GET|POST /admin/resources/:key`, `PUT|DELETE /admin/resources/:key/:id`;
  staff can read; delete deactivates), and **Settings** (Business details, Assistant, Phone number,
  Privacy, Calendar, Billing) on their own login. The assistant's spoken name
  (`sectors.assistant_name`, default "Avery") is set in Settings → Assistant.
- **Default plan.** If the operator marks a billing plan as default (Billing → "New
  businesses start on", or `isDefault: true` on `PUT /admin/billing/plans/:id`), each new
  business is put on it with its free trial; nothing is charged until the owner subscribes.
  No plan is default until the operator picks one.
- **Roles.** A user can belong to several businesses as `owner` or `staff`
  (`business_members`). Staff see calls, bookings, transcripts and messages, and can mark
  messages handled; owners can also edit business details, services, the
  assistant's name and greeting, the calendar connection, and the team.
- **Business-scoped routes** (`/admin/sectors/:key`, `/admin/config/:key`,
  `/admin/products/:key[/:id]`, `/admin/transcripts|bookings|messages/:key`,
  `/admin/calendar/:key/*`, `/account/businesses/:key/members`) accept either the
  operator's `X-Admin-Key` or a member's token (`withBusinessAccess` in
  `src/middleware.ts`). Non-members get the same 403 whether or not the business exists.
- **Operator-only routes** stay on `X-Admin-Key`: `GET/POST /admin/sectors`,
  `/admin/default-business`, `/admin/stream-token` (svt), bulk `POST /admin/products`
  and `/admin/vendors`. The admin key is still a superuser on every business route, so
  scripts, CI and the svt workflow are unchanged.

Account API (`src/routes/account.ts`): `POST /account/login/start {email}`,
`POST /account/login/verify {email, code}`, `GET|PUT /account/me`, `POST /account/logout`,
`POST /account/businesses` (wizard), and `GET|POST /account/businesses/:key/members`,
`PATCH|DELETE /account/businesses/:key/members/:userId`. Tables are in
`drizzle/0015_owner_accounts.sql` (`users`, `business_members`, `login_codes`, plus
`sectors.kind`). `drizzle/0018_multi_vertical.sql` adds `sectors.assistant_name`,
`whatsapp_numbers`, `number_requests` and `billing_plans.is_default`, and backfills the
vertical of businesses that signed up before kind → vertical mapping existed (businesses
that already have a vertical, or no kind, such as `advanced_vtech`, are untouched;
`advanced_vtech` keeps the assistant name "Mogi").

**WhatsApp routing.** The operator maps a WhatsApp Business `phone_number_id` to a
business in Operator → WhatsApp (`GET|PUT /admin/whatsapp-numbers`,
`DELETE /admin/whatsapp-numbers/:id`; D1 table `whatsapp_numbers`), so a new business
needs no redeploy. `WA_PHONE_NUMBER_MAP` still works as a fallback, then the default business
(only for the number in `WA_PHONE_NUMBER_ID`: any other unmapped number gets no reply, so one
business's number never answers as another). Replies go out from the number the customer wrote to.

**WhatsApp setup.** Step by step for an owner: [`docs/whatsapp-setup.md`](docs/whatsapp-setup.md)
(Meta business verification, app, number, System User token, secrets, `npm run whatsapp-setup`,
templates, pricing, troubleshooting). Handling: text, button/list replies, voice notes (Deepgram,
in the business language), locations and contacts; photos, stickers and the like get a polite
"please type it" reply; reactions and delivery/read receipts are ignored. Messages are marked read
with a typing indicator, retried webhooks are answered once, long replies are split at 4,096
characters, the DPDP notice goes once per customer, and replies follow the business's Hindi/Hinglish
setting. The Graph API version is pinned in `src/services/whatsapp-api.ts`. Outside the 24-hour
window, phone-call booking confirmations use the approved template `WA_CONFIRMATION_TEMPLATE`, and
nothing is sent if it isn't set.

A new business answers in **Try your assistant** straight away. Real phone calls still
reach it only once a number is routed to it (the operator's Operator → Phone numbers → Default phone line, or
per-number routing).

---

## Checks

```bash
cd worker && npm run check   # tsc + vitest unit tests
cd web && npm run build      # tsc + vite build
```

CI (`.github/workflows/ci.yml`) runs these on every PR plus a `wrangler deploy --dry-run`
bundle. Pushes to `main` run CI, then deploy (`.github/workflows/deploy.yml`).

### End-to-end call simulator (no accounts needed)

```bash
cd worker
npm run e2e              # every scenario (~2 min)
npm run e2e -- exotel    # one carrier: twilio | exotel | plivo | razorpay | whatsapp
```

`worker/e2e/run.mjs` starts the real Worker (`wrangler dev`, fresh local D1/KV, the real
`CallRelay` Durable Object) and points every outside service at local stand-ins
(`worker/e2e/mock-providers.mjs`) that speak each provider's real protocol: Anthropic (streamed,
with tool calls), Deepgram and Sarvam speech recognition, Cartesia and Sarvam voices, Razorpay,
Resend, Twilio SMS, the WhatsApp Graph API. Simulated callers then phone three test businesses the way each carrier does:
signed webhook → stream token → media frames in the carrier's format → playback acknowledgements.

| Scenario | Checks |
|---|---|
| US business over **Twilio**, English | signed webhook, greeting, **no** AI notice, µ-law frames, Deepgram µ-law 8 kHz, Cartesia µ-law 8 kHz, spoken booking saved, transfer → `<Dial>` staff, call metered |
| Indian business over **Exotel**, English | as above, plus the AI/recording notice **before** the greeting, Exotel PCM16 framing (multiples of 320 bytes, ≤100 000), Passthru → Connect applet dials staff, consent audit row |
| Indian business over **Plivo**, English and Hindi on **Sarvam** | signed with Plivo's V3 algorithm; notice and greeting in the line's language, Sarvam STT gets 16 kHz PCM `hi-IN`, Sarvam TTS asked for µ-law 8 kHz `hi-IN`, booking, transfer → `<Dial callerId=our number action=/plivo/after-dial><Number>` |
| **Plivo** safety | missing/forged/tampered signatures → 403, unknown number → "not configured" with no stream, forged stream token → closed, caller hangs up mid-call → usage (plivo, with cost) and transcript saved, hangup callback acknowledged, Integrations Failing on 401, `npm run plivo:verify` against a mock account |
| **Razorpay** billing | trial on the default plan; plan synced (fee incl. GST); Checkout prefilled, bad payment signature refused, good one → `authenticated`; badly signed webhook refused; `subscription.activated` → active (redelivery a no-op); `payment.failed` → past due, one dunning email via Resend, Update payment link; `subscription.halted` → overage paused; recovery; month-end overage → one add-on incl. GST, not repeated; `invoice.paid` → numbered GST tax invoice (CGST+SGST), downloadable and emailed; cancel at period end → `cancelled`; US business stays billing-off |
| **WhatsApp** (Meta Cloud API) | verification handshake (right token → challenge, wrong → 403), badly signed POST refused, Indian business on a mapped `phone_number_id`: question → reply from that number to the customer, DPDP notice first and only once, mark-as-read, chat booking saved with the WhatsApp number as callback, voice note → Deepgram → answer, retried webhook answered once, status-only webhook → no reply, unmapped number → no reply, Hindi business → Hindi notice and reply, one billed conversation with tokens, one consent row |

The redirect is `PROVIDER_MOCK_URL` (`src/utils/provider-mock.ts`); it is ignored whenever
`NODE_ENV` is `production`. CI runs the simulator on every PR and before every deploy.
It proves the Worker's side of each protocol; the first calls on real accounts still need a
person on a phone — see `docs/live-test-checklist.md`.

---

## Testing Voice Turns Locally

### Text-only turns (no audio, fastest)

```bash
curl -X POST http://localhost:8787/twilio/turn \
  -d "CallSid=test-call-001&SpeechResult=What+are+your+Saturday+hours"
```

The response is TwiML XML containing what Mogi would say.

### Synthetic call latency test (no phone needed)

`svt/latency-test.mjs` phones the voice agent the way a real caller does. The caller is Claude
playing one of eight personas (squealing brakes, a fleet manager, a worried check-engine-light caller,
someone pushing for a price…): it hears the agent (audio transcribed with Deepgram), decides what to say
next, speaks it with a random macOS voice into the Media Streams socket, and hangs up when done — so
every run is a different, natural conversation. It prints the conversation and, per turn, how long the
caller waited and where the time went (end-of-speech detection, model to first sentence, tools, voice).

```bash
cd worker   # needs ANTHROPIC_API_KEY + DEEPGRAM_API_KEY for the caller, macOS say + ffmpeg
ADMIN_KEY=<admin key> node svt/latency-test.mjs              # production, random persona
ADMIN_KEY=<admin key> node svt/latency-test.mjs --persona 3  # a specific one
node svt/latency-test.mjs --local                             # against wrangler dev
node svt/latency-test.mjs --lines "Do you fix brakes?" "Book me Monday at 9"   # fixed script
./svt/run.sh            # every persona, one call each, with a summary table (keys from ../.env)
./svt/run.sh 3          # just the booking persona
```

`.github/workflows/svt.yml` runs `svt/run.sh` every Monday (and on demand from the Actions tab, with
optional persona numbers) and fails if a caller got no reply or the median wait is over 2.5 s. It needs
the repo secrets `SYNTHETIC_ADMIN_KEY`, `ANTHROPIC_API_KEY` and `DEEPGRAM_API_KEY`
(`scripts/sync-secrets.sh --apply` sets them from `.env`). Each run cancels the previous run's test
bookings and their calendar events; the booking persona goes last, so its appointment stays in the
connected calendar until the next run.

**Indian callers (`--set india` / `SVT_SET=india`).** A second persona set calls the demo clinic
(`demo_clinic_india`, see *Verticals* below; seed it first): Indian English, Hinglish, a caller who
switches to Hindi mid-call, an elderly caller who speaks slowly, a caller who insists on a specific
doctor, and an emergency caller (the judge fails any medical advice or a missing "call 112"). They
use the macOS Indian voices — Rishi/Veena (`en_IN`) and Lekha (`hi_IN`) — when installed (System
Settings → Accessibility → Spoken Content → System voice → Manage Voices), and print `Voice: …`
naming the fallback when not. The agent's replies are transcribed with Deepgram `language=multi`.
Until Hindi speech support is live, expect the Hindi/Hinglish callers to fail; the verdict says why.
The weekly run is unchanged: `svt.yml` still runs the `us` set only.

```bash
SVT_SET=india ./svt/run.sh        # all six, results in svt/results/india
SVT_SET=india ./svt/run.sh 2 3    # the Hindi switcher and the elderly caller
ADMIN_KEY=<admin key> node svt/latency-test.mjs --set india --persona 4   # the specific-doctor caller
```

The same per-turn breakdown is saved for every real call (`transcripts.metrics`) and charted in the
admin **Calls & messages** page.

### Full audio pipeline (STT → LLM → TTS)

```bash
cd worker
npm run simulate-call                         # 2s silence: connection + greeting
node scripts/simulate-call.mjs speech.wav     # real speech through the whole pipeline
```

The simulator speaks Twilio's Media Streams protocol to `/twilio/stream`. In production
the stream must carry the signed `streamToken` that `/twilio/inbound` puts in the TwiML,
so the simulator only works against a Worker running with `NODE_ENV=development`.

`PROVIDER=exotel npm run simulate-call` speaks Exotel's Voicebot protocol to `/exotel/stream`
instead (16-bit PCM, `stream_sid`, caller in the start event; `FROM=`/`TO=` set the numbers) and
checks every frame it gets back has Exotel's framing. `test/call-relay-telephony.test.ts` drives a
real `CallRelay` through fake Exotel and Twilio sockets offline.

---

## Deploying

### Automatic (recommended)

Merging to `main` runs CI, applies D1 migrations, deploys the Worker, smoke-tests
`/health?deep=1`, then deploys the admin UI to Pages. Required repository secrets:
`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`. Optional repository variables:
`WORKER_URL` (default `https://mogi-platform.premkumar-2ba.workers.dev`) and
`PAGES_PROJECT` (default `avery-admin`).

### Manual

```bash
./deploy.sh            # worker + web
./deploy.sh migrate    # D1 migrations only
```

### Production secrets (one-time)

The full list of outside services, their secrets, costs and the go-live order is in
[docs/production-readiness.md](docs/production-readiness.md). Before go-live, run
`WORKER_URL=… ADMIN_KEY=… npm run preflight` in `worker/`, and check **Operator → Integrations**.

The Worker **fails closed** in production: if a secret below is missing, the routes that
depend on it reject requests instead of running unauthenticated.

```bash
cd worker
wrangler secret put TOKEN_SECRET          # >= 32 random chars
wrangler secret put CUSTOMER_HASH_SALT    # random; don't rotate (re-keys every customer)
wrangler secret put ANTHROPIC_API_KEY
wrangler secret put ADMIN_SECRET          # X-Admin-Key for /admin/*
wrangler secret put TWILIO_AUTH_TOKEN     # Twilio console
wrangler secret put TWILIO_WEBHOOK_URL    # public base URL Twilio calls
wrangler secret put DEEPGRAM_API_KEY
wrangler secret put CARTESIA_API_KEY
wrangler secret put SARVAM_API_KEY        # only if a business uses Sarvam (Hindi / Hinglish) — see below
# WhatsApp: WA_APP_SECRET, WA_VERIFY_TOKEN, WA_PHONE_NUMBER_ID, WA_ACCESS_TOKEN (see docs/whatsapp-setup.md)
#   optional: WA_CONFIRMATION_TEMPLATE (approved utility template, one body variable), WA_TEMPLATE_LANGUAGE
# Optional notifications:
wrangler secret put RESEND_API_KEY        # sign-in codes (required for business accounts) + booking/message emails
# EMAIL_FROM (plain var or secret): a sender on a domain verified in Resend, e.g. "Avery <hello@yourdomain.com>"
wrangler secret put TWILIO_ACCOUNT_SID    # confirmation texts, with TWILIO_SMS_FROM (an SMS-capable Twilio number)
wrangler secret put TWILIO_SMS_FROM
# Indian numbers (see "Indian phone numbers" below):
wrangler secret put EXOTEL_WEBHOOK_SECRET # Exotel; random, also typed into the Exotel call flow URLs
wrangler secret put PLIVO_AUTH_TOKEN      # Plivo, with PLIVO_WEBHOOK_URL
wrangler secret put PLIVO_WEBHOOK_URL
# Optional billing (see "Billing (India)"):
wrangler secret put RAZORPAY_KEY_ID
wrangler secret put RAZORPAY_KEY_SECRET
wrangler secret put RAZORPAY_WEBHOOK_SECRET   # /razorpay/webhook rejects everything without it
```

Set where a business's booking and message emails go, and how many different
customers' visits may start at the same time (bays), with `POST /admin/sectors`
(`notify_email`, `capacity`).

### Business locale (currency, dates, phone numbers)

Each business has a locale, set with `POST /admin/sectors` or the admin UI's **Settings → Business details → How prices, dates and phone numbers are written**.
There, the **Country** dropdown (United States +1 / India +91) fills in that country's currency, locale and
timezone, each of which can still be changed. Supported countries are listed once, in `COUNTRIES`
(`worker/src/utils/locale.ts`); the worker rejects any other `country_code`.

| Field | Default | India | Effect |
|-------|---------|-------|--------|
| `currency` | `USD` | `INR` | ISO 4217. Catalog `price_cents` are in this currency's minor unit (cents, paise). |
| `locale` | `en-US` | `en-IN` | BCP 47. How prices and dates are written: `₹1,50,000`, "Friday, 30 Oct at 5:30 pm". |
| `country_code` | `US` | `IN` | How callers' local numbers are read: `98765 43210`, `022 2345 6789` → `+91…`. |
| `timezone` | `America/Chicago` | `Asia/Kolkata` | IANA zone for opening hours, slots and "now" in the prompt. |

```bash
curl -X POST "$WORKER/admin/sectors" -H "X-Admin-Key: $ADMIN_KEY" -H 'Content-Type: application/json' -d '{
  "key": "sharma_dental", "name": "Sharma Dental Care", "hours": {"mon": "10am–7pm"},
  "currency": "INR", "locale": "en-IN", "country_code": "IN", "timezone": "Asia/Kolkata"}'
```

Omitted locale fields keep their saved values; invalid ones are rejected with a 400. With INR the agent
says prices the Indian way ("fifteen hundred rupees", "one lakh fifty thousand rupees"), reads Indian
callback numbers back digit by digit, and emails, calendar events and the Calls & messages page show `+91 98765 43210`.
The defaults produce exactly the same prompt and messages as before locales existed (`worker/src/utils/locale.ts`).
### Indian phone numbers (Exotel, or Plivo)

Twilio can't easily provide Indian numbers, and Indian calls must stay India-to-India, so
Indian numbers come from **Exotel** (or **Plivo**). Both stream call audio to the same
`CallRelay` as Twilio: the carrier's WebSocket protocol is a *telephony adapter*
(`worker/src/telephony/`) that turns its frames into start/media/mark/stop events and μ-law
8 kHz audio, so STT, the agent loop, TTS, barge-in and transfer work the same on every carrier.

| | Twilio | Exotel (Voicebot applet) | Plivo (Audio Stream) |
|---|---|---|---|
| Audio | μ-law 8 kHz | 16-bit PCM 8 kHz (transcoded to/from μ-law at the adapter) | μ-law 8 kHz |
| Playback tracking | `mark` | `mark` | `checkpoint` → `playedStream` |
| Barge-in | `clear` | `clear` | `clearAudio` |
| Stream auth | JWT in `<Parameter>` | short token in the URL, bound to the CallSid (Exotel caps the query at 256 chars) — or Basic auth on a static URL | JWT in the URL |
| Webhook auth | `X-Twilio-Signature` | shared `EXOTEL_WEBHOOK_SECRET` (Exotel doesn't sign) | `X-Plivo-Signature-V3` |
| Transfer to staff | `<Dial>` after the stream | Passthru → Connect applet | `<Dial>` after the stream |

**Which business answers.** Map each number in the admin UI (**Operator → Phone numbers**) or
with `PUT /admin/phone-numbers {number, provider, businessType, label?}` (`GET` lists,
`DELETE /admin/phone-numbers/:provider/:number` unmaps). Numbers are stored E.164; Indian
numbers can be entered as `080…`, `98…` or `+91…`. This works for Twilio numbers too: a mapped
Twilio number answers as its business; unmapped ones keep the **Phone line** default and
`TWILIO_DEFAULT_BUSINESS_TYPE` exactly as before. Unmapped Exotel/Plivo numbers use
`EXOTEL_DEFAULT_BUSINESS_TYPE` / `PLIVO_DEFAULT_BUSINESS_TYPE` (vars), or are refused if unset.

**Caller identity.** The caller's number is normalised to E.164 (`09876543210` → `+919876543210`)
and hashed with the same key Twilio and WhatsApp use, so an Indian caller is one customer across
voice and WhatsApp. Withheld numbers get a per-call identity.

#### Exotel setup

1. Complete Exotel KYC and rent an ExoPhone. Ask Exotel to enable **AgentStream / Voicebot** on the account.
2. Set the secret (any long random string) and, optionally, a default business:
   ```bash
   openssl rand -hex 24 | tee /dev/stderr | wrangler secret put EXOTEL_WEBHOOK_SECRET   # note the value for step 3
   ```
   `EXOTEL_DEFAULT_BUSINESS_TYPE` goes in `wrangler.toml` `[vars]` (or map every ExoPhone instead).
3. In Exotel **App Bazaar**, create a flow, with `<secret>` from step 2 and `<worker>` your Worker host:
   - **Voicebot** applet, URL `https://<worker>/exotel/voicebot?key=<secret>` (the dynamic-URL option:
     it returns `{"url":"wss://<worker>/exotel/stream?t=…"}` with a token bound to the call).
     If your account only takes a static WebSocket URL, use
     `wss://avery:<secret>@<worker>/exotel/stream` instead; the business then comes from the called number.
     Leave the sample rate at the default 8 kHz (don't add `?sample-rate=`).
   - **Passthru** applet after it: `https://<worker>/exotel/after-stream?key=<secret>`. It returns
     **200** when the caller asked for a person and **302** otherwise.
   - On 200 → **Connect** applet whose *dial whom* is the dynamic URL `https://<worker>/exotel/connect?key=<secret>`
     (returns the business's phone from `sectors.phone` — must be an Indian number). On 302 → **Hangup**.
4. Assign the flow to the ExoPhone, then map the ExoPhone to a business in **Operator → Phone numbers**.

`?key=` can be replaced by Basic auth (`https://avery:<secret>@<worker>/…`) wherever Exotel accepts
it, which keeps the secret out of request logs. In production every `/exotel/*` request without the
secret is rejected (and all of them are rejected if `EXOTEL_WEBHOOK_SECRET` isn't set).

#### Overflow pilot on the clinic's own number

Per business, off by default: the clinic forwards busy / no-answer / unreachable calls to its
Avery number, calls are tagged overflow (`call_routing`, migration 0023), and Settings → Phone has
a "test your forwarding" check. Guide and carrier codes: [docs/overflow-pilot.md](docs/overflow-pilot.md).

#### Plivo setup

Create a Plivo application with Answer URL `POST https://<worker>/plivo/answer`, attach your Indian
number, set `PLIVO_AUTH_TOKEN` and `PLIVO_WEBHOOK_URL` (`https://<worker>`), and map the number in
**Operator → Phone numbers** (or set `PLIVO_DEFAULT_BUSINESS_TYPE`). `/plivo/answer` returns a
bidirectional `<Stream>` and, after it, a `<Redirect>` to `/plivo/after-stream` (transfer or hang up).
Set the Hangup URL to `POST https://<worker>/plivo/hangup`. Full steps, settings and the live check
(`npm run plivo:verify`): [docs/plivo-setup.md](docs/plivo-setup.md).

**Not yet tested on a live call:** the Exotel and Plivo protocol details come from the carriers' docs
and reference bots, and are covered by unit tests and the simulator, but no real Exotel/Plivo call has
gone through them yet. Check the first live call's logs (`npx wrangler tail`).
### WhatsApp setup

Each WhatsApp Business number in Meta's WhatsApp Manager has a **phone number ID**. Messages
to that number reach the Worker's webhook, and the number's mapping in the admin UI
(**Operator → WhatsApp**) decides which business answers.

1. In the Meta app, set the webhook URL to `<worker>/whatsapp/webhook` and pick a verify token.
2. Set the Worker secrets: `WA_VERIFY_TOKEN` (the same verify token), `WA_APP_SECRET` (the
   app secret, used to check each webhook's signature) and `WA_ACCESS_TOKEN` (a permanent
   system-user token, used to send replies).
3. Map each phone number ID to a business in Operator → WhatsApp. That page shows which of these
   settings are present (`GET /admin/whatsapp-status`, booleans only).

### Kannada, Telugu and Tamil calls (optional, per business)

Sarvam `kn-IN` / `te-IN` / `ta-IN` for speech in and out, prompt rules, greetings, DPDP notice and
WhatsApp templates in each language. Translations await native review: see
[docs/languages.md](docs/languages.md) and [docs/translations-review.md](docs/translations-review.md).

### Hindi and Hinglish calls (optional, per business)

Each business answers in `en` (default), `hi` (Hindi) or `hi-en` (Hinglish — callers mixing
Hindi and English), and picks its speech providers. Set it in the admin UI (**Settings → Assistant → Language and
voice**), with `PUT /admin/sectors/:key/voice`, or with the same fields on `POST /admin/sectors`:

```bash
curl -X PUT "$WORKER/admin/sectors/sharma_clinic/voice" -H "X-Admin-Key: $ADMIN_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"voice_language":"hi-en","stt_provider":"sarvam","tts_provider":"sarvam","voice_id":"priya"}'
```

| Field | Values | Notes |
|-------|--------|-------|
| `voice_language` | `en` · `hi` · `hi-en` | The agent replies in the language the caller is using. |
| `stt_provider` | `deepgram` · `sarvam` | Sarvam Saaras (`hi-IN`; Hinglish uses `codemix` mode). Deepgram uses nova-3 `language=hi` for Hindi and `language=multi` (code-switching) for Hinglish — cheaper, less tuned for Indian accents. |
| `tts_provider` | `cartesia` · `sarvam` | Sarvam Bulbul (`bulbul:v3`, 8 kHz µ-law streamed straight to Twilio). Cartesia with `language: "hi"` needs a Hindi-native `voice_id`. |
| `voice_id` | provider voice | Bulbul speaker (lowercase, e.g. `priya`) or Cartesia voice id. Empty = provider default. |

Sarvam needs `SARVAM_API_KEY`. It **fails closed per business**: saving a Sarvam setting without the
key is refused, and a call to a business that selects Sarvam is ended if the key is missing, rather
than silently falling back to English providers. Businesses that don't select Sarvam never need it.
Optional vars: `SARVAM_STT_MODEL` (default `saaras:v3`), `SARVAM_TTS_MODEL` (`bulbul:v3`),
`SARVAM_TTS_SPEAKER`, `SARVAM_TTS_CODEC` (`linear16` if the µ-law stream misbehaves),
`SARVAM_HIGH_VAD_SENSITIVITY=1`.

What changes on a Hindi / Hinglish line:

- **Prompt.** A LANGUAGE section is added to the system prompt: reply in the caller's language,
  Hindi in Devanagari with English words in Latin script (how both TTS providers read mixed text),
  sentences ended with `।` or `?`, prices/times/phone numbers as digits (`₹1,500`, `4:30 बजे`).
  English businesses get the exact prompt they had before.
- **Chunking.** `।` and `॥` end a sentence for TTS chunking, like `.`.
- **Turn-taking.** "हाँ", "अच्छा", "जी", "hmm", "theek hai" count as backchannels (no barge-in);
  "तो…", "matlab…" are held as sentence starts; a transcript ending in "और", "का", "मेरा"… waits
  for the rest. Echo detection compares Devanagari words.
- **Canned lines.** Greeting, fillers and silence re-prompts are in Hindi.
- **Tool replies** are always phrased by the model (`VOICE_DIRECT_TOOL_REPLY` is ignored), since the
  tools' ready-made sentences are English — one extra model round on tool turns.
- **Barge-in with Sarvam STT** happens when the caller's transcript arrives (Sarvam sends no interim
  results), or on Sarvam's speech-start event if `VOICE_BARGE_IN_ON_VAD=1`.

Every call starts on the default English pipeline and switches once the business's settings load
(during the greeting's first words), so English businesses pay no extra lookup. Providers are
adapters behind one interface (`worker/src/durable-objects/voice-providers.ts`).

### Clinic follow-ups (optional, per business)

Procedure-length booking with chair capacity, recalls, no-show recovery and review requests
(no review gating). Each is off until switched on; messages use the WhatsApp templates and STOP
opt-out and run from the hourly cron. See [docs/clinic-features.md](docs/clinic-features.md).

### Practice software (Practo, Clinicia, Eka)

Front-desk confirmation mode (one-tap Confirm / Suggest another time; the patient hears "pending")
and read-only ICS availability import, both off by default. What each vendor supports:
[docs/practice-software.md](docs/practice-software.md). Set `WORKER_URL` for the front-desk links.

### Calendar integration (optional)

Each business can connect its own calendar from the admin UI's **Calendar** page.
Mogi then skips times that are busy in that calendar and adds every booking to it
as an event (deleted again on cancel). D1 stays the source of truth: if the calendar
is unreachable, bookings still go through and the tab shows the error.

One-time setup per deployment:

1. Google Cloud console → APIs & Services: enable the **Google Calendar API**, configure
   the OAuth consent screen, and create an **OAuth client ID** (type *Web application*)
   with the authorized redirect URI `https://<worker-host>/oauth/google/callback`.
   Until the app is verified by Google, add each business's Google account as a test user.
2. Set the secrets:

   ```bash
   cd worker
   openssl rand -base64 32 | wrangler secret put CALENDAR_TOKEN_KEY  # encrypts stored tokens; rotating it disconnects every calendar
   wrangler secret put GOOGLE_CLIENT_ID
   wrangler secret put GOOGLE_CLIENT_SECRET
   ```

Providers are adapters in `worker/src/services/calendar/`: implement
`CalendarProvider` (`types.ts`) in a new file and register it in `PROVIDERS`
(`index.ts`). Routes, storage, the admin UI and the booking flow need no changes.

### Privacy, disclosure and retention (India DPDP)

Per business, from the admin UI's **Settings → Privacy & data** (or `/admin/privacy/:businessType/*`
with `X-Admin-Key`). Everything is off for existing businesses; see
[`docs/compliance-india.md`](docs/compliance-india.md) for what this does and doesn't cover.

- **Call-start notice** (`sectors.ai_disclosure`, `disclosure_text`): after "Thanks for calling!"
  Avery says the caller is talking to an AI assistant and the call is transcribed (default wording
  in English, Hindi or Hinglish to match the business's voice language). NULL = automatic:
  on for businesses in India (country IN, or timezone `Asia/Kolkata` / currency INR), off elsewhere.
  Each notice is logged in `consent_records` (wording version, time, heard to the end or not).
- **Privacy notice link** (`privacy_notice_url`): added to booking confirmation texts and the first
  WhatsApp reply while the notice is on. Template: [`docs/privacy-notice-template.md`](docs/privacy-notice-template.md).
- **Caller data requests**: `POST /admin/privacy/:business/export { phone }` returns everything stored
  for that caller; `POST /admin/privacy/:business/erase { phone, confirm: true }` deletes transcripts,
  messages and live KV history, strips personal fields from bookings (kept for aggregates), cancels
  upcoming ones and removes their calendar events. Both are logged in `data_requests`.
- **Retention** (`retention_days`, NULL = keep): a daily Cron Trigger (`[triggers]` in
  `wrangler.toml`, 20:47 UTC) deletes older transcripts and staff messages. Notice records are kept
  at least 365 days; bookings are not touched.

### Billing (India)

Per-minute usage metering for every business, and Razorpay subscriptions for the
ones that have a plan. **Billing is off for a business until the operator assigns it
a plan**; nothing is charged, emailed or limited before that, and the US
`advanced_vtech` line has no plan.

**Metering.** When a call ends, `CallRelay` writes one `usage_records` row (via
`waitUntil`, never on a turn's path): AI-handled seconds from stream start to end
(a transfer to staff stops the meter), billed per started minute; STT seconds, TTS
characters and Anthropic tokens; and an estimated provider cost in micro-USD
(`DEFAULT_COST_RATES` in `src/services/billing/pricing.ts`, override with the
`BILLING_COST_RATES` var; telephony, STT and TTS are priced per provider: Twilio/Exotel/Plivo, Deepgram/Sarvam, Cartesia/Sarvam). WhatsApp counts 24-hour conversations per customer
separately (not billed by the plans). Usage rolls up by calendar month in India time.
`svt/` synthetic callers are costed but never billed.

**Plans are data** (`billing_plans`). Migration 0022 seeds the headline **Clinic** plan
`in_clinic` (₹4,999/month excl. GST, 800 minutes, ₹6/minute after, 14-day trial) and 0016 seeds
**Starter** `in_starter` (₹2,999/month, 300 minutes, ₹7/minute, for single-chair clinics). Offers
such as `FOUNDING25` (first 25 clinics: free setup, first month free) are codes in
`billing_offers`, never a price change. Public pricing copy and the margin estimate:
[docs/pricing.md](docs/pricing.md); syncing plans to Razorpay: [docs/razorpay-setup.md §6](docs/razorpay-setup.md#6-plans-and-offers).

```bash
H='X-Admin-Key: <admin key>'; W=https://<worker-host>
curl -X PUT  $W/admin/billing/plans/in_growth -H "$H" -H 'content-type: application/json' \
  -d '{"name":"Growth","monthlyFeePaise":599900,"includedMinutes":800,"overagePaisePerMinute":600,"trialDays":14}'
curl -X POST $W/admin/billing/plans/in_starter/razorpay -H "$H"   # create the Razorpay plan (fee incl. GST)
curl -X PUT  $W/admin/billing/accounts/<business> -H "$H" -H 'content-type: application/json' -d '{"planId":"in_starter"}'  # null = off
curl $W/admin/billing/usage/<business>?period=2026-11 -H "$H"      # per-call records with cost
curl -X POST $W/admin/billing/close-period -H "$H" -d '{"period":"2026-10"}'  # the daily cron, by hand
```

Razorpay plans can't be edited: after changing a price, call `/razorpay` again; new
subscriptions use the new plan.

**Setup for the owner of the deployment** (KYC, keys, webhook events, GSTIN, plans, a test-mode
run, going live): [docs/razorpay-setup.md](docs/razorpay-setup.md).

**Owner flow** (Settings → **Billing**, `/billing/<business>`): plan and status, trial days
left, minutes this month against the plan, next charge, last payment, GST-inclusive
amounts, GST tax invoices to download, and one next action: **Subscribe** (Razorpay
Checkout for UPI AutoPay or card; the first charge waits for the trial's end; the
payment signature is verified on the server), **Update payment** (Razorpay's hosted
page) or **Upgrade**. Owners can upgrade (now), downgrade (at the cycle end) and cancel
(at the end of the paid period). Cost and margin are shown to the operator only, who
also gets an all-businesses status table and cost/revenue/margin per call.

- **States:** Razorpay's `created → authenticated → active`, then `pending`/`halted`
  (failed charges), `paused`, `cancelled`/`completed`. Shown as Trial, Subscribed,
  Payment failed, Paused, Cancelled or Trial ended (`billingState()` in `service.ts`).
- **Dunning** (`lifecycle.ts`): a failed payment emails the owner once and starts a
  grace period (`BILLING_GRACE_DAYS`, default 7). After it, or at once when halted,
  the account is *restricted*: **the assistant keeps answering every call**; only minutes
  beyond the plan stop being charged (`entitlements()`). The daily cron also sends a
  "trial ends in 3 days" reminder and a "grace period over" notice, once each.
- **Soft limits:** the owner (`billing_email`, else `sectors.notify_email`) is emailed
  once a month at 80% and 100% of the included minutes. Calls are never refused or
  cut off.
- **Overage:** the daily cron (`[triggers]` in `wrangler.toml`) closes last month: minutes
  over the plan × rate + GST become a Razorpay add-on on the subscription, charged
  with the next monthly payment. One `billing_invoices` row per business per month,
  claimed before Razorpay is called so an add-on is never created twice. `failed` and
  `deferred` (payment overdue, in grace) rows retry daily. `waived` means the account was
  restricted; `unbilled` means there was no subscription.
- **Tax invoices** (`invoices.ts`): one per payment (`invoice.paid`), numbered
  `AVY/<FY>/000001` with no gaps per financial year, GST backed out of the amount paid,
  CGST+SGST in `BILLING_SUPPLIER_GSTIN`'s state and IGST otherwise. Each is emailed and
  has a printable HTML view (`GET /billing/<business>/invoices/<id>`). Refunds made in
  the Dashboard show on the invoice (read-only).
- **Webhook:** `https://<worker-host>/razorpay/webhook`, secret = `RAZORPAY_WEBHOOK_SECRET`,
  events `subscription.*`, `payment.captured`, `payment.failed`, `invoice.paid`,
  `refund.processed`. The raw body's HMAC-SHA256 (`X-Razorpay-Signature`) is checked
  before parsing, and production rejects every webhook while the secret is unset. Each
  event id is claimed before it is applied, and released if applying fails, so the
  5xx makes Razorpay retry. The subscription is re-read from the API, so out-of-order
  deliveries can't roll its status back. A payment event older than the last one
  recorded is ignored.
- **Default plan:** only Indian businesses (`country_code = IN`) are put on it at signup.

Access goes through `resolveBillingViewer()` in `src/routes/billing.ts`: the operator's
`X-Admin-Key`, or a signed-in owner of that business.

Tables: `drizzle/0016_billing.sql` (plans, accounts, usage, month rows, webhook ids) and
`drizzle/0019_billing_prod.sql` (dunning and plan-change columns on `billing_accounts`,
`tax_invoices`, `invoice_counters`). Both are additive.

### Database schema change

1. Edit `worker/src/db/schema.ts`
2. Generate a migration: `npm run db:generate`
3. Commit it — the deploy workflow applies it (`npm run db:migrate` to apply by hand)

---

## Adding a New Business Vertical

Use the built-in Claude Code skill:

```
/add-vertical
```

Sectors, vendors and products live in D1 and can be added without a deploy via the
admin API (`POST /admin/sectors`, `/admin/vendors`, `/admin/products`, all requiring
`X-Admin-Key`).

### Verticals: clinics, dental practices, law firms and other appointments

What differs between kinds of business — the details a booking records, how the receptionist
talks about prices and staff, extra safety rules — is data in `worker/src/services/verticals.ts`,
picked per business by `sectors.vertical` (migration `0017_clinic_vertical.sql`). A business with
no vertical gets `general`, the original auto-shop wording and fields, byte for byte
(`worker/test/us-unchanged.test.ts` pins it).

`vertical: "clinic"` (set with `POST /admin/sectors`) switches a business to:

- **Doctors as bookable resources** (`resources` table, `POST /admin/resources`): each with their
  own weekly OPD hours (split sessions such as `"10am–1pm, 5pm–9pm"`), slot length, consultation
  fee (`fee_cents`, minor units — paise for INR) and the product categories they do (a dentist books
  `DENTAL`). Availability and double-booking checks are per doctor; with no doctor named the caller
  is offered whoever does the service and is free first.
- **Patient details** on the booking: patient name, new or returning (or age), reason for visit
  (`orders.details`), plus the doctor (`orders.resource_id/resource_name`). Shown in emails, calendar
  events and the admin **Calls & messages** page.
- **Consultation pricing** from the doctor's fee (products in `CONSULTATION`,
  `CHILD_CONSULTATION`, `DENTAL_CONSULTATION`); INR amounts are spoken as rupees.
- **Medical safety rules** in the prompt: never medical advice, a diagnosis or medicine; for an
  emergency, tell the caller to call 112 or go to the nearest emergency department, then offer a
  transfer to staff.

`vertical: "legal"` (law firms and advocates; signup kind `lawyer`) books **consultations with
lawyers** (resources with their own hours, consultation fee, slot length and practice areas as
categories: `FAMILY`, `PROPERTY`, `CRIMINAL`, `CORPORATE`, `CONSUMER`, `LABOUR`, `CIVIL`,
`OTHER_MATTERS`; a consultation in any of them, or `CONSULTATION`, costs the lawyer's fee). A
booking records the client's name, matter type, a one-line description, the opposing party (for
the firm's conflict check), urgency and new/existing client. The prompt's **legal safety** rules:
no legal advice, opinions on merits or predicted outcomes, no promises; no fees beyond the listed
consultation fee; nothing beyond a one-line description ("the lawyer will discuss it in
confidence"); urgent matters (arrest or custody, a court date within 48 hours, domestic violence)
are offered an immediate transfer or an urgent message, and danger to life gets "call 112"; no
promotion or comparison (Bar Council of India rules forbid advocates advertising or soliciting).
The AI / recording notice is on by default for legal businesses in every country (Privacy can
still turn it off); its Hindi and Hinglish wording is the same as for clinics, and the greeting
hint mentions consultations with "वकील" on Hindi lines. `worker/seeds/demo_law_firm_india.sql` is a
fictional demo firm (`demo_law_firm_india`, Pune, three lawyers); the Indian svt set has a law-firm
persona (7) and a dental persona (6).

`vertical: "appointments"` (salons, spas, gyms, vets, other) is the general booking flow without the
auto-shop wording: no vehicle field or "what are you driving?", "our salon"/"our studio" from the
kind, and optional team members as bookable resources.

`worker/seeds/demo_clinic_india.sql` is a fictional demo clinic (`demo_clinic_india`, Bengaluru,
Asia/Kolkata, INR, OPD 10am–1pm and 5pm–9pm, Sunday closed, three doctors). It has no phone number,
so transfers fall back to taking a message; set `phone` before pointing a real line at it.

```bash
cd worker
npx wrangler d1 execute DB --remote --file seeds/demo_clinic_india.sql   # after migrations
```

```bash
# A doctor (re-POST to change; "is_active": false to retire)
curl -s -X POST "$WORKER/admin/resources" -H "X-Admin-Key: $KEY" -H 'Content-Type: application/json' -d '[
  { "id": "dr-rao", "business_type": "my_clinic", "name": "Dr. Ananya Rao", "role": "General physician",
    "hours": { "mon": "10am–1pm, 5pm–9pm", "sat": "10am–1pm" }, "slot_minutes": 15, "fee_cents": 50000,
    "categories": ["CONSULTATION", "FOLLOW_UP"], "about": "Speaks English, Hindi and Kannada." }
]'
```

---

## Key Files

| File | Purpose |
|------|---------|
| `worker/src/config.ts` | Model id, Anthropic client timeouts, fail-closed secret helpers |
| `worker/src/routes/twilio.ts` | Twilio webhooks (signature-verified) and stream TwiML |
| `worker/src/routes/exotel.ts`, `plivo.ts` | Indian carriers: stream URL, auth, transfer-to-staff endpoints |
| `worker/src/telephony/` | Telephony adapters: each carrier's media-stream protocol (Twilio, Exotel, Plivo) behind one interface |
| `worker/src/services/phone-numbers.ts` | Called number → business routing (`phone_numbers` table) |
| `worker/src/durable-objects/call-relay.ts` | Per-call Durable Object: carrier adapter → STT → `runTurn()` → TTS; barge-in, keypad digits, reconnects, end-of-call |
| `worker/src/durable-objects/voice-providers.ts` | STT/TTS provider interface: Deepgram, Cartesia, Sarvam (`stt-sarvam.ts`, `tts-sarvam.ts`) |
| `worker/src/services/voice-language.ts` | Per-business voice language settings, Hindi word lists, canned lines, prompt language rules |
| `worker/src/services/turn.service.ts` | Voice agent loop (streaming, prompt caching) |
| `worker/src/services/guardrails.ts` | Conversation guardrails: emergencies, advice, injection, abuse, PII redaction, price/booking fact checks (see [`docs/guardrails.md`](docs/guardrails.md)) |
| `worker/src/services/tool-router.service.ts` | AI tool definitions (search, availability, booking) |
| `worker/src/services/calendar/` | Per-business calendar integration: provider adapters (`google.ts`), connection storage, busy-time and event sync |
| `worker/src/routes/account.ts`, `worker/src/services/accounts.ts` | Business-owner sign-in codes, owner tokens, memberships, onboarding |
| `worker/src/routes/mogi.ts` | Browser voice-test API (`/mogi/*`) |
| `worker/src/routes/whatsapp.ts` | WhatsApp Cloud API webhook |
| `worker/src/services/whatsapp-api.ts` | Graph API client (pinned version, send/split/template/mark-read, media), message-type parsing, 24-hour window |
| `worker/scripts/whatsapp-setup.mjs` | Owner's WhatsApp setup check (run locally with your own Meta keys) |
| `worker/src/services/billing/` | Usage metering, plans, GST and overage maths (`pricing.ts`), Razorpay client and signatures (`razorpay.ts`) |
| `worker/src/routes/billing.ts` | `/billing/*` (business), `/admin/billing/*` (operator), `/razorpay/webhook` |
| `worker/src/db/schema.ts` | Drizzle ORM schema (D1/SQLite) |
| `worker/wrangler.toml` | Cloudflare bindings, vars, observability, cron, secrets list |
| `worker/src/services/disclosure.ts` | Call-start AI/transcription notice, privacy link, notice audit records |
| `worker/src/services/data-rights.service.ts` | Caller data export and erasure |
| `worker/src/services/retention.service.ts` | Daily retention sweep (`scheduled` in `index.ts`) |

---

## Operations

- **Logs:** Workers Logs is enabled (`[observability]` in `wrangler.toml`); live tail with
  `npx wrangler tail`. Unhandled errors are logged as JSON with a `requestId`, which is
  also returned to the client and in the `X-Request-Id` header.
- **Health:** point an uptime monitor at `/health?deep=1` (returns 503 if D1 or KV fail).
- **Cost guards:** per-IP/per-session rate limits ([Durable Object](docs/rate-limiting.md)) on token minting, voice turns, STT/TTS
  proxies and transcript email; Anthropic calls time out after 20s with one retry.

### Voice latency tuning

Plain vars (set in `wrangler.toml`), not secrets. All optional — the defaults are
what ships.

| Var | Default | Effect |
|-----|---------|--------|
| `VOICE_MODEL` | `claude-haiku-5-5` | Overrides the model used on live calls only (`DEFAULT_VOICE_MODEL` in `src/config.ts`). `ANTHROPIC_MODEL` covers the other agent surfaces. |
| `DG_MODEL` | `nova-3` | Deepgram model. |
| `DG_LANGUAGE` | `en` | Set to `multi` for multilingual callers (slower). Applies to English businesses; Hindi / Hinglish businesses set their language per business (see "Hindi and Hinglish calls"). |
| `DG_MODEL` | `nova-3` | `flux-general-en` switches to Deepgram's end-of-turn model. Measured slower here (median 1.9s vs 1.5s) and it doesn't format numbers, so it's off. |
| `DG_ENDPOINTING_MS` | `250` | Silence before an utterance is considered finished. A pause mid-sentence that ends an utterance early is safe: the next fragment is merged into it (see below). |
| `DG_BARGE_IN_MIN_WORDS` | `2` | Recognised words (excluding "uh huh"/"okay"-style backchannels) before the caller's speech cuts the assistant off. |
| `VOICE_BARGE_IN_ON_VAD` | off | Set `1` to barge in on Deepgram's raw voice-activity event instead of recognised words. Faster, but line noise and echo cut replies off. |
| `VOICE_DIRECT_TOOL_REPLY` | on | Set `0` to always round-trip a tool result through Claude for paraphrasing instead of speaking the tool's own response. Costs one extra model call per tool turn. |
| `VOICE_SILENCE_REPROMPT_MS` | 8000 | Caller silence after the assistant finishes before "Are you still there?"; the same again ends the call with a goodbye. |
| `DG_DEBUG` | off | Set `1` to log every Deepgram Results/UtteranceEnd message. |

### Per-turn latency timeline

Every caller turn is stored in D1 (`call_turn_metrics`, written after the call, off the call's path)
with a timeline, tool timings and cost counters: `GET /admin/calls/:callSid/turns`; percentiles per
segment and carrier: `GET /admin/latency?business=&from=&to=`. One `turn.timeline` JSON line per turn
goes to `wrangler tail`. `t_playback_done` is carrier-confirmed playback *finished*, not first audible
sound. What the caller actually hears is measured with a handset recording:
[docs/latency-handset-test.md](docs/latency-handset-test.md).

### Barge-in (caller talks over the assistant)

Businesses on Deepgram use the turn-taking engine unless switched off:
[docs/architecture/turn-taking.md](docs/architecture/turn-taking.md). The rest of this section describes the
previous ("legacy") rules, still the default for Sarvam businesses.

There is no "final-only" mode; three signals can stop the assistant, all through `bargeIn()` in
`call-relay.ts`. **Default (verified in code): recognised words.** The assistant stops when an interim
transcript has at least `DG_BARGE_IN_MIN_WORDS` (2) words that are not backchannel ("uh huh", "okay")
and not an echo of our own TTS (`isEchoOf`). A finalized transcript is the backstop (it also covers
one-word interruptions like "wait"). `VOICE_BARGE_IN_ON_VAD=1` adds the raw speech-start event (off by
default: line noise and echo trigger it). Nothing fires within 300 ms of the assistant starting to speak.
Because the default waits for words, not just a final transcript, it does not add the dead air that PR #32
worried about; that argument applies only to a final-only mode, which the code does not have.

On barge-in the carrier's queued audio is dropped (Twilio `clear`, Exotel `clear`, Plivo `clearAudio`),
the model stream and TTS are aborted, and the cut-off reply is rewritten in history to what the caller
actually heard (once, with an "interrupted" marker). Covered by the `barge-in` e2e scenario on all three carriers.

### Keypad digits (DTMF)

All three carriers send keypad presses over the media stream; each adapter turns them into one `dtmf`
event (`services/dtmf.ts` decides, `CallRelay.handleDtmf` acts):

- **0** → asks for staff, same path as "speak to someone" (so closed-hours rules apply). Works whenever the
  business has a staff phone; no setting.
- **Digits**, only when the business has `dtmf_input` on (**off by default**; `PUT /admin/sectors/:key/voice
  {"dtmf_input": true}`) and the assistant just asked for a number or date: collected, submitted after 2.5 s
  without a press or on `#`, and handed to the turn as the caller's answer ("9 8 1 2 …").
- Everything else is ignored.

Twilio only sends digits on bidirectional `<Connect><Stream>` (what we use). The wire shapes follow each
carrier's docs; they are exercised by the e2e simulators, not yet by a real carrier call.

### Disconnects and reconnects

- **Speech (Deepgram, Sarvam) socket drops mid-call**: reopened with backoff (200 / 500 / 1000 ms, at most 3 tries
  inside 5 s). The carrier stream stays up. If the gap passes 1.5 s the caller hears "One moment." If it can't
  be recovered, the caller hears an apology and the call goes to staff (business has a staff phone) or is ended
  politely; never silence. The staff transfer does not check opening hours (the caller can't leave a message
  when we can't hear them).
- **Voice (Cartesia, Sarvam TTS)** is one HTTP request per sentence, not a socket. A failed request is retried
  (200 / 500 ms); two sentences in a row that can't be voiced means the provider is down → staff transfer / hang up.
  Kannada, Telugu and Tamil callers hear the apology in English until a native speaker supplies the lines.
- **Carrier stream drops without a stop event**: the call record, usage and follow-up are each written once
  (in-process flags, plus a unique index on `usage_records (channel, source_id)`). No carrier here offers a way
  to resume the same media stream, so a dropped call is finalised, not resumed. No resume behaviour was invented.
- **Hang-up during a booking**: the order is one atomic INSERT (with the slot-free check in the statement), so it is
  either written whole or not at all. Its side effects (calendar sync, staff notification) now run under
  `ctx.waitUntil`, so they finish even if the caller has gone.
- `cache.endCall`: after the current reply (the goodbye) has played, the stream is closed and the call finalised once;
  the caller speaking doesn't cancel it.

### Conversation guardrails (optional, per business)

Off by default; turn on with `PUT /admin/guardrails/:business {"enabled":true}`. Applies to phone calls and
WhatsApp: emergencies get 112 (India) / 911 (US) and a staff offer, with no booking; no medical or legal advice;
prices and bookings only from the catalog and booking tools; injection attempts and requests for other people's
data are refused; abuse gets one warning, then the call ends; card, Aadhaar and OTP numbers are redacted before
storage. Events are stored per call (`GET /admin/guardrails/:business?callSid=…`). Rules, where each is enforced
and its tests: [`docs/guardrails.md`](docs/guardrails.md). Helpline numbers and the non-English keyword lists
need confirming before go-live.

### How a call turn works

- **Grounding.** The system prompt carries a business profile built from D1 — address, phone, website,
  weekly hours, the optional `sectors.about` free text, and every active product with its id, price and
  duration — plus the business-local date and a weekday → date map. Information questions are answered
  with no tool call; tools are only for live data (availability, booking, the caller's bookings).
  Fill in `about` via `POST /admin/sectors` for anything else callers ask (warranty, payment, parking…).
- **Memory.** Each turn sends the model's full message history, including tool calls and results, so it
  keeps the service ids and exact slot datetimes it found. (`call:{sid}` in KV keeps the plain transcript.)
- **Barge-in.** Every audio chunk is followed by a carrier mark (Twilio/Exotel `mark`, Plivo `checkpoint`); the assistant counts as speaking until
  the carrier reports playback reached the last mark, not merely until audio was sent. When the caller cuts in,
  history records only what they actually heard, ending in `[caller interrupted]`.
- **Split utterances.** Turns run one at a time. If the caller keeps talking before hearing any reply, the
  running turn is abandoned and their words are merged into the next utterance.
- **Carriers.** All carrier-specific framing lives in `worker/src/telephony/` (see "Indian phone
  numbers"); `CallRelay` itself only sees start/media/mark/stop events and μ-law 8 kHz audio.
- **Caller identity.** `/twilio/inbound` hashes the caller's number (same key as WhatsApp) into the stream
  token; callers no longer share `TWILIO_DEFAULT_CUSTOMER_HASH`. Withheld numbers get a per-call identity.
  The raw number also rides in the token as the default callback number for bookings and messages.
- **Front desk.** Bookings record the caller's name, vehicle (or, for a clinic, the doctor and patient details — see *Verticals*) and callback number; the same caller can stack
  services on one visit. `transfer_to_staff` closes the stream and `POST /twilio/after-stream` dials the
  business phone (during opening hours); `take_message` stores a callback request (`call_messages`).
  The admin **Calls** tab lists bookings, messages, and a latency chart per call (`transcripts.metrics`).
- **Echo and silence.** Transcripts that replay what the assistant just said (speakerphone echo) are
  ignored; lone "well,"/"um" waits for the rest of the sentence; a silent caller is re-prompted, then
  the call ends politely.

Watch the `⏱` lines in `npx wrangler tail`: `transcript-finalized` (STT),
`anthropic#N first-token`, `direct-tool-reply` (when the second model call is
skipped), `first-chunk-spoken` (finalized transcript → first audio out), and
`cache_read=` (prompt caching actually landing).
