# Documentation

Every guide in this folder, by task. The project overview, local development and feature
reference are in the [root README](../README.md); working rules are in [CLAUDE.md](../CLAUDE.md).

## Go live

| Guide | Use it to |
|---|---|
| [Production readiness](production-readiness.md) | See every outside service, its secrets and checks, the go-live order, and the scheduled jobs |
| [First live calls](live-test-checklist.md) | Test each provider with a real account and a real phone |

## Set up a provider

| Guide | Covers |
|---|---|
| [Plivo](plivo-setup.md) | Indian numbers, webhooks, the live check, the fallback answer URL |
| [WhatsApp](whatsapp-setup.md) | Meta business verification, the setup script, templates, automatic messages, costs |
| [Razorpay](razorpay-setup.md) | Keys, webhook, GST, plans and offers, test run, going live |
| [Email deliverability](email-deliverability.md) | DKIM, SPF and DMARC for deskzen.in |

Exotel, Google Calendar and Sarvam setup are in the [root README](../README.md).

## Features for a business

| Guide | Covers |
|---|---|
| [Overflow pilot](overflow-pilot.md) | Forwarding only missed calls from the clinic's own number, with carrier codes |
| [Pilot metrics](pilot-metrics.md) | The exact formula behind every reported figure |
| [Clinic features](clinic-features.md) | Booking by procedure length, no-show recovery, recalls, review requests |
| [Practice software](practice-software.md) | Practo, Clinicia, Eka: front-desk confirmation and calendar import |
| [Languages](languages.md) | What each language supports and what is still unverified |
| [Translations to review](translations-review.md) | Kannada, Telugu and Tamil strings for a native speaker (generated; don't edit by hand) |
| [Guardrails](guardrails.md) | What the assistant may say and do |

## How calls work

| Guide | Covers |
|---|---|
| [Turn-taking](architecture/turn-taking.md) | Interruptions and end of turn, in noise |
| [Response latency](architecture/latency.md) | Where reply time goes, and early replies |
| [Call termination](architecture/call-termination.md) | Making sure an ended call really ends |
| [Noisy-room test](noisy-room-test.md) | Noise lab, synthetic noisy calls, real calls |
| [Handset latency test](latency-handset-test.md) | Measuring what the caller actually hears |

## Run and secure the platform

| Guide | Covers |
|---|---|
| [Staging](staging-environment.md) | Isolated staging resources and deploys |
| [Database migrations](database-migrations.md) | Migration rules, rollout and recovery |
| [Browser authentication](authentication-security.md) | Sessions and browser security headers |
| [Rate limiting](rate-limiting.md) | The rate-limiter Durable Object |
| [Supply chain](supply-chain-security.md) | Dependency audits, SBOMs, secret scanning |

## Compliance (India)

- [DPDP and AI-call disclosure](compliance-india.md): what Avery does and what stays the business's job.
- [Privacy notice template](privacy-notice-template.md): for the business to adapt and publish.

These are implementation notes, not legal advice.

## Pricing and sales

- [Pricing](pricing.md): public copy, plans, margin check.
- [Cost rates](cost-rates.md): provider rates in the code against list prices.
- [Trust one-pager](sales/trust.md): privacy, phone lines and GST billing, for clinic owners.

## Keeping these docs useful

- Update an existing guide instead of adding a second one for the same thing, and list every guide here.
- Describe what the code does today. Plans, review notes and superseded results belong in the pull request.
- Say plainly what hasn't been tested on a live service.
- File paths are linked from code comments and the admin UI: search the repo before moving a file.
- Never include credentials, customer data or unredacted production output.
