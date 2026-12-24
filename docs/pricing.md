# Pricing (India)

Public pricing copy for the website, sales deck and WhatsApp replies, plus the margin check
behind it. The numbers come from the database (`billing_plans`, `billing_offers`, migration
0022) and are served to the signup page by `GET /account/plans`. If a plan changes there,
change this page too.

## Public copy

> **DeskZen Clinic: ₹4,999/month + GST**
> Your AI receptionist answers every call on your clinic's number, in English, Hindi or Hinglish,
> books the appointment and confirms it on WhatsApp.
>
> - **800 minutes of calls included every month.** That's about 400 two-minute calls.
> - After 800 minutes: ₹6 per minute + GST. You see "Included minutes used" in Settings → Billing
>   all month, and we email you at 80% and 100%, so there are no surprises.
> - Calls are never cut off for being over your minutes.
> - Booking, transfer to your staff, call transcripts, WhatsApp confirmations and reminders.
> - One GST tax invoice a month. Pay by UPI AutoPay or card. Cancel any time.
>
> **Founding offer for the first 25 clinics:** free setup and your first month free.
> Use code **FOUNDING25** when you sign up.
>
> **Starter: ₹2,999/month + GST** for single-chair clinics: 300 minutes included, then ₹7 per
> minute + GST.
>
> Both plans start with a 14-day free trial. Nothing is charged until you subscribe.

Prices exclude 18% GST: Clinic is ₹5,898.82/month and Starter ₹3,538.82/month including GST.

Rules for anyone quoting prices:

- Don't promise "unlimited" anything. Minutes beyond the plan are billed.
- The founding offer is limited to 25 clinics and to the Clinic plan. Check seats left with
  `GET /account/plans` (`offers[].seatsLeft`) before promising it.
- Minutes are billed per started minute of each call (telecom convention). A transfer to staff
  stops the meter. Test calls from the dashboard are free.

## Plans in the code

| | Clinic (`in_clinic`) | Starter (`in_starter`) |
|---|---|---|
| Monthly fee (excl. GST) | ₹4,999 | ₹2,999 |
| Included minutes | 800 | 300 |
| Overage (excl. GST) | ₹6/min | ₹7/min (unchanged) |
| Trial | 14 days | 14 days |
| Setup fee | ₹0 (set `setupFeePaise` to charge one) | ₹0 |
| Headline on signup | yes (`is_featured`) | no |

Founding offer `FOUNDING25`: `freeDays` 30 (replaces the 14-day trial; Razorpay's first charge is
moved to day 30), `waiveSetupFee` true, `planIds` `in_clinic`, `maxRedemptions` 25. It is a coupon
row, not a price: removing or closing it changes nothing for clinics already on it.

## Margin check

Cost per connected minute, from `DEFAULT_COST_RATES` in
`worker/src/services/billing/pricing.ts` (list prices, ₹88/USD). The figures are pinned by a unit
test (`worker/test/billing-offers.test.ts`, "margin").

Assumed typical minute: the caller's audio goes through speech recognition for the whole minute;
the assistant speaks about 450 characters; about 4 LLM turns with a ~3,000-token cached prompt,
300 new input and 60 output tokens each (Claude Haiku 5.5 rates).

| Part | English call on Plivo/Exotel (Deepgram + Cartesia) | Hindi call on Plivo (Sarvam STT + TTS) |
|---|---|---|
| Phone line (Plivo/Exotel, $0.006/min) | ₹0.53 | ₹0.53 |
| Speech to text | ₹0.68 (Deepgram $0.0077/min) | ₹0.50 (Sarvam ~₹30/hour) |
| Text to speech | ₹1.19 (Cartesia $0.00003/char) | ₹0.68 (Sarvam ~₹15/10K chars) |
| LLM | ₹0.03 | ₹0.03 |
| **Total per minute** | **₹2.43** | **₹1.73** |

What that means for each plan, if every included minute is used (worst case):

| | Revenue (excl. GST) | Provider cost at ₹2.43/min | Gross margin |
|---|---|---|---|
| Clinic, 800 min | ₹4,999 | ₹1,944 | ₹3,055 (61%) |
| Clinic overage, per minute | ₹6.00 | ₹2.43 | ₹3.57 (60%) |
| Starter, 300 min | ₹2,999 | ₹729 | ₹2,270 (76%) |
| Starter overage, per minute | ₹7.00 | ₹2.43 | ₹4.57 (65%) |
| Clinic in the founding month | ₹0 | up to ₹1,944 | −₹1,944 (one month per founding clinic; 25 × = up to ₹48,600) |

Not included above, and to be confirmed against real invoices before scaling:

- the Indian number's monthly rental (Plivo/Exotel), WhatsApp template messages (Meta charges
  business-initiated conversations), Razorpay's ~2% per payment, Cloudflare;
- provider list prices: [the check below](#cost-rates-code-against-list-prices) found that the Cartesia, Sarvam voice and
  Deepgram Hindi rates used here are probably too low, so real margins may be thinner;
- the telephony rate: `$0.006/min` is the table's placeholder for Plivo and Exotel. Check the
  carrier's India inbound rate card and set `BILLING_COST_RATES` if it differs;
- real per-call mixes: the operator view (Billing → cost and margin) shows measured cost per minute
  from usage records once real calls flow. Use it instead of this estimate as soon as it exists.

Per-call rounding helps margin: a 61-second call bills 2 minutes but costs ~1 minute.

## Cost rates: code against list prices

Source of the code values: `worker/src/services/billing/pricing.ts` (`DEFAULT_COST_RATES`), tunable with `BILLING_COST_RATES`.
Checked 2026-11-20. Only the Anthropic pricing page was read directly. Everything else comes from web-search summaries and is
marked **UNVERIFIED**: open the vendor page before relying on it.

| Rate | Code value | Current list price | Source | Status |
|---|---|---|---|---|
| FX ₹/$ | 88 | Not checked | n/a | UNVERIFIED (set it to the rate you want; override `usdToInr`) |
| Twilio per minute | $0.0085 | Not read | https://www.twilio.com/en-us/voice/pricing/us | UNVERIFIED |
| Exotel per minute | $0.006 (≈ ₹0.53) | Not read | https://exotel.com/pricing/ | UNVERIFIED |
| Plivo per minute | $0.006 | Not read | https://www.plivo.com/voice/pricing/in/ | UNVERIFIED |
| Carrier rounding | every started minute, all carriers | Not read | carrier pricing pages | UNVERIFIED (Twilio and Exotel/Plivo may bill per second or 60/1 pulses; confirm in your contract) |
| Deepgram nova-3, English streaming | $0.0077/min | $0.0077/min regular; $0.0048/min limited-time promo (search summary of Deepgram's page) | https://deepgram.com/pricing | MATCH to the regular rate, UNVERIFIED (page not read). Code ignores the promo, so it overstates while the promo lasts |
| Deepgram nova-3, Hindi / Hinglish (`hi`, `multi`) | $0.0077/min (same rate) | Multilingual $0.0092/min regular, $0.0058 promo (search summaries) | https://deepgram.com/pricing | LIKELY MISMATCH (code ~16% low for Hindi/Hinglish on Deepgram), UNVERIFIED |
| Sarvam STT (saaras) | ₹30/hour | ₹30/hour (search summary of Sarvam's page; the page does not name Saaras) | https://docs.sarvam.ai/api/pricing | MATCH, UNVERIFIED |
| Cartesia TTS (sonic-3.5) | $0.00003/char | ~1 credit per character; plans Pro $5 / 100K credits ($0.00005), Startup $49 / 1.25M ($0.0000392), Scale $299 / 8M ($0.0000374) | https://docs.cartesia.ai/pricing | LIKELY MISMATCH (code is 20–40% below every listed plan), UNVERIFIED |
| Sarvam TTS (bulbul:v3, the code default) | ₹15 / 10K chars | Bulbul v3 ₹30 / 10K chars; v2 ₹15 / 10K chars (search summaries) | https://docs.sarvam.ai/api/pricing | LIKELY MISMATCH (code has the v2 price but runs v3; Hindi TTS cost understated by half), UNVERIFIED |
| Claude Haiku 5.5 (`claude-haiku-5-5`) | in $0.10, out $0.50, cache read $0.01, cache write $0.125 per MTok | Same, for prompts up to 100K tokens | https://platform.claude.com/docs/en/about-claude/pricing | **MATCH (verified, page read)** |
| Claude Haiku 4.5 | $1 / $5 / read $0.10 / write $1.25 | Same | same | **MATCH (verified)** |
| Claude Sonnet 5.5 | $2 / $10 / read $0.10 / write $2.50 | Same | same | **MATCH (verified)** |
| Haiku 5.5 above 100K prompt tokens | not modelled | $0.50 / $2.50 / read $0.05 / write $0.625 for the whole request | same | GAP: voice prompts are far below 100K, so no effect today |
| WhatsApp conversation | $0 | Not checked | n/a | UNVERIFIED |

### Summary
Verified 3 (Anthropic models). Matched but unverified 2. Likely mismatched 3 (Deepgram Hindi, Cartesia, Sarvam TTS v3). Unverified 7.
`pricing.ts` still has the old values, because the mismatches rest on search summaries.
Once confirmed, fix them without a code change: set `BILLING_COST_RATES`, for example
`{"ttsPerCharByProvider":{"cartesia":0.0000392,"sarvam":0.0003409}}` (₹30 per 10K chars at ₹88/$).

### Models in use (from code config)
| Part | Provider and model | Where |
|---|---|---|
| STT, English | Deepgram `nova-3` (or `DG_MODEL`, e.g. a `flux-*` model) | `stt-deepgram.ts`, `voice-providers.ts` |
| STT, Hindi/Hinglish on Deepgram | `nova-3` (flux never used) | `voice-providers.ts` |
| STT, Sarvam | `saaras:v3` (or `SARVAM_STT_MODEL`) | `stt-sarvam.ts` |
| STT, Sarvam on the turn-taking engine | `saaras:v4` (or `SARVAM_RT_STT_MODEL`) | `stt-sarvam-realtime.ts` |
| TTS, Cartesia | `sonic-3.5` (or `CARTESIA_MODEL_ID`) | `tts-cartesia.ts` |
| TTS, Sarvam | `bulbul:v3` (or `SARVAM_TTS_MODEL`) | `tts-sarvam.ts` |
| AI | `claude-haiku-5-5` (or `VOICE_MODEL`) | `config.ts` |

Each call now records these (migration `0031_usage_speech_models.sql`; older calls show "—").

### How the maths reconciles
Cost of a call = telephony (started minutes × carrier rate) + STT seconds × rate + TTS characters × rate + Σ tokens (input, output, cache read, cache write) × model rate. Tests: `worker/test/cost-reconcile.test.ts`.
Per-turn costs (turn timeline) sum to the call total **except** the following, which only the call total carries: the phone line (billed per call), the greeting, canned lines and silence prompts (spoken outside any turn but metered), and listening time between turns. TTS is metered only when synthesis succeeded; a greeting dropped after a voice change is requested but not metered (small undercount).
