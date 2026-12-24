# Response latency: caller stops → first audio

How long a caller waits for a reply, where the time goes, and how early replies shorten it.
To measure what the caller hears on a real handset, see
[latency-handset-test.md](../latency-handset-test.md).

## Where the time goes

Production, 5 December 2026: 59 turns over 14 days, one business (jas_dental on Twilio), all on the
legacy turn-taking rules. Milliseconds after the speech recognizer's end-of-speech signal.
**This predates the turn-taking engine and early replies**, so use it as a baseline, not as today's figure.

| Part | All p50 / p90 | Sarvam (45 turns) | Deepgram + Cartesia (14 turns) |
|---|---|---|---|
| End signal → transcript | 125 / 1021 | 931 / 1578 | 0 / 400 |
| Transcript → first phrase from the model | 494 / 969 | 477 / 585 | 861 / 1138 |
| First phrase → first voice byte | 369 / 662 | 388 / 802 | 140 / 152 |
| First voice byte → sent | 0 / 0 | 0 / 0 | 0 / 0 |
| **End signal → first audio** | **1428 / 2497** | **1665 / 2504** | **1013 / 2497** |

What it showed:

- The largest part under our control was our own wait to be sure the caller had finished (about
  400–900 ms on most turns), not the model or the voice.
- Prompt caching works: 99% of input tokens were read from cache at the median.
- The clock started at the recognizer's signal, so the recognizer's own silence wait came on top.

## Early replies (speculative start)

Per business, off by default (`sectors.speculative_start`, migration 0037). On for `jas_dental`. Switch:
**Settings → Assistant → Language and voice**, or `PUT /admin/sectors/:key/voice {"speculative_start": true}`.

While Avery waits to be sure the caller has finished, it already starts the reply:

1. The model runs and the first voice request is sent. Nothing plays, no tool runs, and nothing is
   written to the conversation.
2. The wait ends with the same words → the reply is adopted and its audio plays (`[spec] adopted`).
3. The caller carries on, the words change, or 5 s pass → the reply is dropped (`[spec] discarded`).

It never starts while the assistant is speaking, on echo, or on filler words alone. The cost is some
wasted tokens when the caller continues. It works with the turn-taking engine and with the legacy rules.

Not measured yet: how often replies are adopted rather than discarded on real calls, and whether a voice
provider cuts off a stream left unread during the wait.

## Reading the numbers

- Per call: `GET /admin/calls/:callSid/turns`. Percentiles: `GET /admin/latency?business=&from=&to=`.
- `hold_ms` is how long the finished transcript was held, where the recognizer adapter measured it.
- On the engine, the reply time in the admin UI counts from the caller's last sound (`barge.quietMs`).
  Older turns count from the recognizer's signal, so the two aren't directly comparable.

## Ideas not built

- A short acknowledgement ("Okay.") when nothing is ready about 600 ms after the caller stops.
- Sarvam's streaming voice socket, if it beats one request per sentence (388 ms at the median).
- A shorter first clause in replies, so the first phrase is ready sooner.
- A Cartesia WebSocket: mostly for word timings, since its first byte is already at 140 ms.
