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
and more, and runs both sets of rules. How to run it: [testing in noise](#testing-in-noise).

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

## Testing in noise

Two checks: the noise lab against the **real** Deepgram STT on your Mac, and real phone calls in a noisy room. Do both before and after each turn-taking change, and compare. (Section 1b is an optional step in between.) Nothing here records or uploads audio or transcripts, and no keys are printed.

### 1. Noise lab with the real STT (`--real`)

Needs: Node 22+, `espeak-ng` (`brew install espeak-ng`), and `DEEPGRAM_API_KEY` in the repo-root `.env` or in `worker/.dev.vars`. Add `SARVAM_API_KEY` there too for `--sarvam`.

```
cd worker
npm ci
npm run noise:lab -- --real                    # Deepgram nova-3: legacy rules vs the engine, US and India settings
npm run noise:lab -- --real --flux             # also Deepgram Flux (flux-general-en)
npm run noise:lab -- --real --sarvam           # also Sarvam Saaras (Hindi lines)
npm run noise:lab -- --real --trials=2         # quicker, rougher
```

What it does: the same mixed scenarios as the offline lab (hospital babble at 5 dB plus a quiet-room reference at 20 dB; caller speech, backchannels, interruptions, a 1.2 s pause, side talk, a question and a booking). The audio is streamed **in real time** through the production STT model and parameters. Both sets of rules (legacy and the engine) decide on the real results.

If a key is missing, it stops at once with "noise:lab --real needs DEEPGRAM_API_KEY …".

| run | call audio | wall time | Deepgram cost (pay-as-you-go list price, check your plan) |
|---|---|---|---|
| `--real` (3 policies) | about 24 min | about 25 min | about $0.20–0.30 |
| `--flux` | +8 min | +8 min | +about $0.10 |
| `--sarvam` | +8 min | +8 min | a few rupees |
| `--trials=2` | about half | about half | about half |

Output (in `worker/test/noise-lab/report/`, gitignored):
- `noise-lab-real.md`: the target table (false interruptions, yield within 300 ms, no reply in the pause, booking, overlap, reply latency) per policy, plus per-scenario detail.
- `calibration-real.json`: what the real STT did, as numbers only. Per STT and condition: spurious words per minute without caller speech and their confidence; caller word recall and confidence; first interim after onset; endpoint delay and how often `speech_final` (not UtteranceEnd) closed the utterance. Compare it with the offline `calibration.json`. The emulator (`DEFAULT_EMU` in `stt-emulator.ts`) is fitted to these numbers, so refit it if a new run differs. The last fit was in December 2026: see [the evidence](#evidence-from-the-noise-lab).

### 1b. Synthetic noisy calls through the full call path (local)

Between the lab and real calls: synthetic caller audio (the lab's voice plus hospital babble at 5 dB, and one quiet call) is played into a **local** Worker over the Twilio stream protocol. It goes through Deepgram, Claude and Cartesia with the real turn-taking code, first on legacy, then on the engine. The business is the fictional `demo_clinic_india` set to jas_dental's voice settings. The Worker gets only the Anthropic, Deepgram and Cartesia keys, so nothing can call, text or email anyone.

```
cd worker
brew install espeak-ng ffmpeg     # once
npm run noisy-call-test           # about 6 min
```

It prints one table row per mode and call: turns, cut-offs, withdrawn replies, engine pauses / resumes / confirms, yield ms, SNR and first-audio gap (numbers only). Logs and `summary.md` go to `worker/test/noise-lab/report/calls/`. The audio plays on a fixed timeline and can't hear the agent, so its timing is approximate. The calls are backchannels about 5 s after the question, a 1.2 s pause mid-sentence, and an interruption about 5 s after the question.

### 2. Real calls in a noisy room

Setup: a phone on speaker or handset, about 1 m from a TV or a laptop playing a crowd/babble video (a hospital waiting room, a café) at a level where you need to raise your voice a little. Call the business line, for jas_dental the Twilio number.

Per call (5–10 calls), do all of these at least once:
1. Stay silent for a whole agent reply. It should not stop or cut itself off.
2. Say "haan" or "okay" mid-reply. It may pause briefly, then carry on. It should not drop the reply.
3. Interrupt mid-reply with "wait, I need Tuesday instead". It should stop at once, then answer the change without repeating what it was saying.
4. Start a sentence, pause about a second ("I want to book for… my daughter on Friday"). It should not jump in.
5. Ask a question and finish it. It should answer promptly.
6. Have someone next to you say a sentence to you while the agent speaks. It should not stop.
7. Book an appointment end to end.

Then, from `worker/`:

```
WORKER_URL=https://<worker> ADMIN_KEY=… npm run voice:report -- --business jas_dental --days 1
```

Note the interruptions, the clear times (caller speech → stop), withdrawn replies, first-audio gaps and the barge-in descriptors (voiced ms, confidence, noise floor). Run the same calls and the report before and after the change is switched on for the business, and keep the two reports side by side.

### 3. Compare the engine with the previous rules

Save a `voice:report`, change the business's [turn-taking setting](#which-rules-a-business-uses), then make the same
calls and run the report again. Per turn, `barge.engine` holds pauses, resumes, confirmed interruptions, yield ms, line
noise and SNR (numbers only). Change one setting at a time (turn-taking, ducking or early replies).
