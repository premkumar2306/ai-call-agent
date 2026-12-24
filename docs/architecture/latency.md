# Response latency: caller stops → first audio

How long a caller waits for a reply, where the time goes, and how early replies shorten it.
To measure what the caller hears on a real handset, see the
[handset test](#handset-test-what-the-caller-actually-hears).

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

## Handset test: what the caller actually hears

The server records a timeline for every turn (`GET /admin/calls/:callSid/turns`, p50/p90/p95 at
`GET /admin/latency`). Those numbers stop at the carrier's socket. This test measures the rest: a
recorder next to a real handset on a real call, compared turn by turn with the server's own numbers.

### What the server stamps mean

All times are ms from **t=0 = the moment the speech-to-text service reported the end of the caller's
speech** (`end_signal` says which signal: Deepgram `speech_final` / `utterance_end` / `stable`, Sarvam
`END_SPEECH`). That is *after* the endpointing wait (`DG_ENDPOINTING_MS`, default 250 ms), so the
caller finished speaking earlier than t=0.

| Field | Meaning |
|---|---|
| `t_final` | final transcript delivered (includes any hold for an unfinished sentence) |
| `tools[]` | each tool call: name, start, end, ok |
| `t_first_phrase` | first speakable phrase out of the model stream |
| `t_first_tts` | first TTS audio bytes received |
| `t_first_sent` | first audio frame written to the carrier socket |
| `t_playback_done` | **playback finished (carrier-confirmed)** |
| `t_first_filler_sent` | a "one moment" filler went out before the real reply (if any) |

**`t_playback_done` is not when the first sound became audible.** It is when the carrier told us it
had finished playing the reply's last chunk (Twilio `mark` echo, Exotel `mark` echo, Plivo
`playedStream` for the checkpoint we place after each chunk). It is null for an interrupted reply.
Neither it nor `t_first_sent` says when the caller first *heard* anything: carrier buffering and the
network sit between them and the handset. That gap is what this test measures.

Counters per turn: `stt_audio_s` (caller audio sent to STT since the previous turn began),
`tts_chars`, `reply_used_cached_audio` / `audio_cache` (always false/null today: the code has no
pre-rendered audio store, every greeting and filler is synthesized), `barge_in`, `stt_provider`,
`tts_provider`, `llm_model`. Each turn also logs one JSON line, `{"evt":"turn.timeline",...}`, for
`wrangler tail`.

### What you need

- A handset (phone A) to call the line, speaker on, **keypad tones on** (Settings → Sounds → Dial pad / Keypad tones).
- A recorder that hears phone A's speaker and the room: a second phone's voice memo app is fine. Put it
  20–30 cm from phone A, in a quiet room. Record at 16 kHz or better.
- A scripted caller: you reading the lines below, or the lines played from a laptop speaker into phone A.
- The operator key (`ADMIN_KEY`) and the API base URL.
- Node 22+. WAV recordings work as-is; MP3/M4A need `ffmpeg` installed (or convert to WAV first).
- A test business with `dtmf_input` off (the default), so the sync digit is ignored by the agent.
  Do not use `0`: it asks for staff.

### Procedure

1. Start the recording.
2. Call the line from phone A on speaker. As soon as the call connects, press **5** once. This is the
   sync marker: the server stamps the digit's arrival and the recorder hears the tone.
3. Let the greeting finish. Then say each line, and **stay silent until the reply has finished plus
   about 3 seconds** (do not talk over it; that would be a barge-in turn, not a latency turn):
   1. "Hi, I'd like to book an appointment."
   2. "Tomorrow morning, please."
   3. "The first one works."
   4. "Thank you, that's all."
   Say each line at a normal pace, in one breath, ending clearly (no trailing "um").
4. Hang up. Stop the recording. Wait about 10 seconds: the turn rows are written after the call.
5. Find the call and fetch its timeline:
   ```
   API=https://<your worker>      BUSINESS=<business key>
   SID=$(curl -s -H "X-Admin-Key: $ADMIN_KEY" $API/admin/transcripts/$BUSINESS | jq -r '.data[0].callSid')
   curl -s -H "X-Admin-Key: $ADMIN_KEY" $API/admin/calls/$SID/turns > turns.json
   ```
6. Run the comparison:
   ```
   cd worker
   node scripts/latency-from-recording.mjs /path/to/recording.wav ../turns.json
   ```
7. Repeat on each carrier (Twilio, Exotel, Plivo) and, if you can, on mobile and landline handsets.
   Five or more calls per carrier before drawing conclusions: one call is an anecdote.

### Reading the table

```
turn  heard ms  server ms  diff ms  endpointing  diff − endpointing
1     1180      610        570      250          320
```

- **heard**: the caller stopped speaking → the first audible sound of the reply, both measured in the
  recording (simple energy threshold, gaps under 300 ms bridged).
- **server**: the server's `t_first_sent − t_speech_end` for the same turn.
- **diff** = heard − server. It contains (a) the endpoint wait the server does not count, shown in the
  `endpointing` column when known, and (b) the carrier and network delay in both directions plus the
  handset's audio path. **diff − endpointing** is the best estimate of (b). It is an estimate:
  STT also takes a few ms after the endpoint, and the handset's speaker adds ~20–50 ms.
- A note instead of numbers means the script could not find that turn's caller speech or reply. It
  never guesses.

### How the alignment works, and where it can be wrong

The first DTMF tone in the recording is matched to the server's timestamp for that digit (`sync_dtmf_at`),
which maps each turn's server time onto the recording. That only picks *which* sound bursts belong to
which turn; the heard latency is measured entirely inside the recording, so a small alignment error
(the digit's own uplink delay, ~100–300 ms) does not change it.

Limits: it is an energy detector, not speech recognition. Room noise, the caller talking over the
reply, a reply that starts with a very quiet word, or speaker echo can produce a wrong burst; check
the note column and rerun in a quieter room. If a recording has no detectable DTMF tone, the script
says so and stops.

### Developer check

`cd worker && npx vitest run test/latency-from-recording.test.ts` generates a synthetic recording
(noise, a DTMF 5, two caller lines, two replies at known offsets) and checks the detection and the
per-turn numbers against it.
