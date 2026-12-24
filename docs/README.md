# Documentation

The project overview, local development and feature reference are in the [root README](../README.md);
working rules are in [CLAUDE.md](../CLAUDE.md).

| I want to… | Read |
|---|---|
| **Go live and run it** | |
| Set up services and secrets, go live, run the first live tests, see scheduled jobs | [production-readiness.md](production-readiness.md) |
| Use staging, change the database, or handle security, rate limits and email authentication | [operations.md](operations.md) |
| **Connect a provider** | |
| Add Indian numbers on Plivo | [plivo-setup.md](plivo-setup.md) |
| Connect WhatsApp, templates and automatic messages | [whatsapp-setup.md](whatsapp-setup.md) |
| Take payments with Razorpay | [razorpay-setup.md](razorpay-setup.md) |
| Add Exotel, Google Calendar or Hindi calls | [root README](../README.md) |
| **Set up a clinic** | |
| Forward only missed calls, and measure the pilot | [overflow-pilot.md](overflow-pilot.md) |
| Use recalls, no-show recovery, reviews, or practice software (Practo, Clinicia, Eka) | [clinic-features.md](clinic-features.md) |
| Know what the assistant may say and do | [guardrails.md](guardrails.md) |
| See what each language supports | [languages.md](languages.md) |
| Review Kannada, Telugu and Tamil wording (generated; don't edit by hand) | [translations-review.md](translations-review.md) |
| **Understand or test calls** | |
| Interruptions, end of turn, noisy-room tests | [architecture/turn-taking.md](architecture/turn-taking.md) |
| Reply speed, early replies, the handset test | [architecture/latency.md](architecture/latency.md) |
| How a call is ended for certain | [architecture/call-termination.md](architecture/call-termination.md) |
| **Sell and comply** | |
| Prices, margins and provider cost rates | [pricing.md](pricing.md) |
| Privacy, phone lines and GST, for clinic owners | [sales/trust.md](sales/trust.md) |
| India's DPDP rules and the AI-call notice (not legal advice) | [compliance-india.md](compliance-india.md) |
| A privacy notice for a business to adapt | [privacy-notice-template.md](privacy-notice-template.md) |

## Keeping this folder small

- Add to an existing guide before creating a new one. State each fact in one place and link to it.
- Describe what the code does today. Plans and review notes belong in the pull request.
- Say plainly what hasn't been tested on a live service.
- Code comments and the admin site mention these paths: search the repo before moving a file.
- Never include credentials, customer data or unredacted production output.
