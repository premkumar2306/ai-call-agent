# Turn-taking in noise

How Avery decides whether the caller is speaking, finished or interrupting, including in a noisy
waiting room. The code is `TurnTakingEngine` (`worker/src/services/turn-taking/engine.ts`).

## Which rules a business uses

`sectors.turn_taking` (migration 0036):

| Value | Rules |
|---|---|
| `NULL` (automatic) | The engine, unless the speech provider isn't on it by default yet: Deepgram → engine, Sarvam → legacy |
| `engine` | The engine |
| `legacy` | The previous rules |

Provider defaults are in `STT_STREAMING` (`worker/src/services/voice-language.ts`). Change a business in
**Settings → Assistant → Language and voice → Turn-taking** ("Standard" is the engine, "Previous behaviour"
is legacy), or with `PUT /admin/sectors/:key/voice {"turn_taking": "engine" | "legacy" | null}`.

## How the engine works

One plain class per call, with no I/O and no timers. `CallRelay` feeds it 20 ms frames of caller audio and
the recognizer's words. On the engine the speech adapters only report; they don't decide anything.

- **Line model.** It compares the current sound level with the line's own history (median = noise, 97th
  percentile = the noise's loud tail). History while the assistant is playing is kept separately, because
  it includes echo. It also learns the caller's level.
- **Interruption.** A sound clearly above the noise and close to the caller's level **pauses** the reply.
  Confirming words (normally two real words, not "haan" or "okay", or a stop word such as "wait") **stop** it.
  Otherwise the reply **resumes** from the last word boundary. If bursty noise hides the sound, words alone can stop it.
- **Pause budget.** After two pauses with no words within 10 s, sound alone stops pausing the reply until the
  10 s pass. This keeps ringing, beeps and crying from interrupting it over and over.
- **End of turn.** A finished sentence waits 150 ms, an unclear one 450 ms, an unfinished one 1200 ms. A noisy
  line adds 300 ms and the "patient" setting adds 200 ms. A question counts as finished even if it ends on
  "in", "for" or "to".
- **Early finalize.** After 250 ms of quiet with words in progress, the engine asks the recognizer for its final
  words instead of waiting for it. This applies only when the caller is at least 15 dB above the noise.
  `ENGINE_EARLY_FINALIZE=0` turns it off.
- **What the caller heard.** When a reply is cut off, the conversation history keeps only the part that was
  played, including part of a sentence.

### Options

| Option | Default | What it does |
|---|---|---|
| Ducking (`sectors.ducking`, migration 0040) | off; on for `jas_dental` | Lowers the reply to 30% volume for up to 700 ms while a sound is judged, instead of going silent |
| Early replies (`sectors.speculative_start`) | off; on for `jas_dental` | Starts the reply during the end-of-turn wait; see [latency.md](latency.md#early-replies-speculative-start) |
| `interruption_sensitivity` | India: low; others: normal | How far above the noise a sound must be, and how many words are needed |
| `endpointing` | India: patient; others: normal | Adds to the end-of-turn waits |

Speaker lock (only the main caller can interrupt) exists in the engine but isn't connected to calls.

## Evidence from the noise lab

`worker/test/noise-lab` mixes synthetic callers with hospital babble, announcements, beeps, crying, street noise
and more, and runs both sets of rules. How to run it: [noisy-room-test.md](../noisy-room-test.md).

In December 2026 the owner ran it against real Deepgram, and the lab's recognizer emulator was fitted to the
result. Hospital babble at 5 dB; the real run had 4 trials per scenario, the lab 12:

| Rules | False interruptions, real / lab | Stops within 300 ms, real / lab | Talks over the caller > 500 ms, real / lab |
|---|---|---|---|
| Legacy, US settings | 14.3 / 9.1% | 0 / 0% | 100 / 100% |
| Legacy, India settings | 21.4 / 24.9% | 0 / 0% | 100 / 92% |
| Engine, India settings | 23 / 12.2% | 100 / 75% | 0 / 50% |
| Engine, US settings | 14.3 / 12.7% | 100 / 92% | 0 / 25% |

The engine stops far sooner and rarely talks over the caller. In the real run it did not reduce false
interruptions.

Early finalize, across all 10 noise models and 4 noise levels (4 trials per cell):

| Measure | Before | After |
|---|---|---|
| Time to a ready reply | 2.60 s | 1.58 s |
| Same, on a quiet line | 2.49 s | 0.78 s |
| No reply during a mid-sentence pause | 16% | 54% |
| Wrong stops | 14.2% | 11.9% |
| Bookings completed, US settings | 92.7% | 89.0% |
| Bookings completed, India settings | 92.1% | 93.9% |

Limits of this evidence:

- The real-Deepgram samples are small: one trial is 25% of a cell. That run predates early finalize.
- Booking and pause scores need the caller's exact words, and Deepgram mishears the synthetic voice, so those
  two were not validated in the real run.
- Deepgram Flux is not emulated.

CI runs a fast subset (`npm run noise:lab -- --gate`). The floors are `GATE` in
`worker/test/noise-lab/lab.run.ts`: false interruptions ≤ 14%, stops within 300 ms ≥ 70%, no reply in a pause
≥ 90%, booking ≥ 90%, overlap > 500 ms ≤ 55%.

## Known gaps

- A person speaking right beside the caller can still interrupt: after noise they are only about 3 dB quieter.
- About 17% of interruptions in hospital noise weren't caught by sound alone (measured before the emulator was
  fitted). The cause isn't known; trace missed runs with `NOISE_LAB_TRACE`.
- Sarvam on the engine uses its realtime socket (`saaras:v4`) and hasn't been checked on real calls.

## Tried and rejected

- **Speech detectors** (a spectral check, WebRTC VAD, RNNoise) to ignore non-speech noise. None beat trial
  noise in the lab, because the remaining false interruptions in hospital babble *are* speech. RNNoise also took
  0.8 ms per 20 ms frame. The code is in commit 7cdb53c.
- **Silero VAD:** about 10 MB of runtime, and it treats babble as speech.

## Next

1. Run the noisy-room calls on `jas_dental` and compare `npm run voice:report` with earlier reports.
2. Separate the caller's voice from others by level, pitch or speaker match.
3. On a very noisy line, ask once to move somewhere quieter, and read back the date, time and name.
4. Remove the legacy rules once every business is on the engine.

## Adding a speech provider

An adapter must send live partial words through `onInterim`, final words through `onTranscript`, and speech
starts through `onSpeechStart`, with audio going out frame by frame. Add it to `STT_STREAMING` with
`engineByDefault: false`, and change that once real calls look right. `worker/test/sarvam-realtime.test.ts` fails
if a provider has no entry.
