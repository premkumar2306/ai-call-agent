# Response latency: caller stops → first audio

Status: measured 5 Dec 2026. First item (speculative start) is being built behind a per-business flag, off by default.

## Measurement (production D1, read-only, last 14 days)

`call_turn_metrics`, every business. Times are ms after the STT end-of-speech signal (Sarvam `END_SPEECH`, Deepgram `speech_final`). No transcripts were read.

The sample is small: **59 turns, one business** (jas_dental: IN, Twilio). 45 turns were Sarvam STT + Sarvam TTS (Hindi), 14 were Deepgram + Cartesia (English). `sectors.turn_taking` is NULL for all 12 businesses, so the TurnTakingEngine's hold is **0 in production**: no turn ran through it.

| Part | All p50 / p90 | Sarvam (45) | Deepgram (14) |
|---|---|---|---|
| End signal → transcript (`t_final`) | 125 / 1021 | **931 / 1578** | 0 / 400 |
| Transcript → first phrase (`t_first_phrase − t_final`) | 494 / 969 | 477 / 585 | **861 / 1138** |
| First phrase → first TTS byte | 369 / 662 | 388 / 802 | 140 / 152 |
| First TTS byte → first sent | 0 / 0 | 0 / 0 | 0 / 0 |
| **End signal → first audio** | **1428 / 2497** | **1665 / 2504** | **1013 / 2497** |

Also: prompt cache read share p50 99% (6 turns with no cache read: first turns); input ~5.6k tokens; model `claude-haiku-5-5` on every turn; fillers sent on 2 turns; 26 of 59 turns ended `interrupted`; 8 turns used a tool (first audio p50 1528).

### What the numbers include that they don't name

jas_dental is an India business, so it gets the automatic "patient" tuning (`call-relay.ts`): Deepgram endpointing 700 ms and a 500 ms settle hold (`PATIENT_SETTLE_MS`). The adapters also hold a transcript that looks unfinished (900 ms) and, on Deepgram, a statement (400 ms, `DG_STATEMENT_HOLD_MS`). These holds run inside the STT adapters before `onTranscript`, and **no column records them**, so:

- Sarvam's 931 ms "STT final" is Sarvam's own transcription time **plus** our 500 ms settle (and 900 ms incomplete hold on some turns: the p90).
- Deepgram's endpointing (250–700 ms per turn, `endpointing_ms`) is before the clock starts, so the caller waits that long **in addition** to the 1013 ms shown.
- Where Deepgram's statement/incomplete hold lands (in `t_final` or after it) needs a `hold_ms` stamp to say; it is the likely reason its transcript → phrase (861) is far above Sarvam's (477) with the same model and cache.

So the largest single block we control is **our own end-of-turn hold** (≈400–900 ms on most turns), not the LLM or TTS. Send time is zero; prompt caching is already working.

## Plan, ranked by gain

1. **Speculative start through the hold** (~400–500 ms off p50, every provider). When the adapter (or the engine) starts holding a transcript, start the LLM and the first TTS on it straight away, but play nothing. If the hold releases with the same text, play what is ready. If the caller continues, abort the request and drop the audio; nothing enters history. Same for Flux `EagerEndOfTurn` / a confident complete-looking Deepgram interim (the engine already withdraws on continuation). Cost: wasted tokens when the caller continues (cheap: 99% cache read). Flag `sectors.speculative_start`, off by default. Adds `call_turn_metrics.hold_ms` so the hold becomes visible. **First PR.**
2. **Short acknowledgement when nothing is ready ~600 ms after the end signal** (Sarvam's residual ~430 ms transcription time, tool turns). Content-agnostic ("Okay." / "जी।"), only after enough voiced speech, cancelled if the caller resumes, not on consecutive turns. Reuse PR #127's KV audio cache; #127 is open and conflicts with main, and its filler waits 700 ms after the *transcript*, which on Sarvam is ~1.6 s after the caller stopped. Needs #127 merged (or rebased) first.
3. **Retune "patient" for jas_dental** (config, owner decision). 700 ms endpointing + 500 ms settle was set for noisy rooms; the engine (`turn_taking='engine'`) replaces both with 150 / 450 / 1200 ms by turn shape. Turning it on is the cheapest large gain but changes turn-taking in noise; try on staging/handset first.
4. **Sarvam TTS first byte** (388 / 802 ms vs Cartesia 140 / 152): Sarvam's streaming TTS socket, if it is faster than per-chunk HTTP. Needs keys → staging.
5. **Prompt and response shape**: cache is already 99%, so the remaining lever is a shorter first clause (≤ 6 words) so `popFirstChunk` flushes sooner. Expected ≤ 100–150 ms.
6. **Cartesia WebSocket** (streaming text in, audio out, word timestamps): measured Cartesia first byte is already 140 ms p50, so the latency gain is ≤ ~100 ms. Worth doing for word timing (coordinate with the word-level timing workstream), not for latency. Needs keys → staging.

Also worth knowing: the clock starts at the STT end signal, so it never shows Deepgram endpointing or Sarvam's VAD tail. A caller-side number needs either a handset recording or a VAD stamp from the media stream.

## How speculation works per provider (PR #146)

Common path (`call-relay.ts`): when an STT adapter *starts* holding a finished transcript it calls `onTentative(text)`. The relay runs a normal turn on it behind a gate: the model runs and the first TTS request is sent, but no audio plays, no tool runs and nothing enters history. Same text released → the gate opens and the ready audio plays (`[spec] adopted`). Caller continues (`onTentativeCancel`), different text, or 5 s without a release → the requests are aborted and the turn is dropped from metrics (`[spec] discarded (why)`). Never while the agent is speaking, on echo or filler-only words, or in engine mode.

| | Sarvam STT | Deepgram nova-3 | Deepgram Flux |
|---|---|---|---|
| End-of-speech contract | VAD `END_SPEECH`, then one final transcript (~430 ms); no interims | interims, `speech_final` after endpointing (700 ms patient), `UtteranceEnd` | `EagerEndOfTurn` → `TurnResumed` / `EndOfTurn` |
| Turns held (so speculated) | every turn on patient (500 ms settle; 900 ms dangling) | 4+ word statements (400 ms) and dangling ones (900 ms); short answers aren't held | none (no adapter hold) |
| Speculation starts | at the transcript | at `speech_final` when a hold starts | not wired yet (would be `EagerEndOfTurn`) |
| Cancelled by | `START_SPEECH` (VAD: noise can cancel) or a new transcript | an interim with words or `SpeechStarted` | `TurnResumed` |
| Expected gain | ~500 ms, nearly every turn | ~400 ms on held turns, 0 on short ones | up to the endpointing delay |
| Tested | unit + e2e | code read only: needs staging | — |

Not recovered: Sarvam's own ~430 ms transcription time (only the acknowledgement item hides it) and Deepgram's endpointing before `speech_final` (needs interim or Flux speculation).

TTS: Cartesia `/tts/bytes` and Sarvam `/text-to-speech/stream` are both one POST per sentence with streamed audio. The relay sends the POST during the hold and reads the body only once the gate opens, so first-byte time (Cartesia ~140 ms, Sarvam ~390 ms p50) is hidden in the hold; a discard aborts via `AbortSignal`. A Cartesia WebSocket would change this to cancelling a context on a long-lived socket and gating incoming frames: it needs its own speculation test. Untested: whether a provider cuts off a stream left unread for up to 900 ms (staging).

Follow-ups: Flux `EagerEndOfTurn` speculation; speculation in engine mode; Deepgram unit/e2e coverage and a staging run measuring adoption vs. discard.
