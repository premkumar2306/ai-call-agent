# Turn-taking in noise

Status: approved design; the engine ships behind a per-business flag (`sectors.turn_taking`, default legacy).

Owner's complaint: in a noisy room the agent cuts itself off and talks over people. Earlier fixes moved thresholds. This replaces them with one engine, measured against realistic noise.

## Evidence

**Production** (D1, read-only, 4 Dec): one real call since #134 (8 turns, before #135/#137 took effect, no barge descriptors stored). All 100 stored turns: 26 interrupted, first audio p50 1.7 s, caller-starts-to-agent-stops p50 1.9 s, p90 4.0 s. jas_dental: IN, English, Deepgram + Cartesia on Twilio, automatic India tuning (LOW, patient, slow). Its `noise_cancellation` setting does nothing, because that only applies on Plivo.

**Noise lab** (`worker/test/noise-lab`, `npm run noise:lab`; `-- --full` locally, `-- --real` with keys, see `docs/noisy-room-test.md`):
- Speech: espeak-ng (en, hi).
- Noise beds, all procedural: babble, PA, monitor beeps, ring, clatter/trolley, cry, TV, HVAC, street; `hospital` mixes them.
- Line: SNR 20/10/5/0 dB, agent echo at 20–30 dB ERL, 300–3400 Hz μ-law.
- Speech recognition: a noise-aware Deepgram/Sarvam emulator drives the real STT adapters. It reproduces production's shapes but is not fitted (no data), so results are shown at 0.5–2× the spurious-word rate. `--real` measures the real STT and writes calibration numbers.
- Today's relay logic is ported in `baseline.ts`. The engine runs as itself.

**What the audio can tell us** (feature study, hospital 5 dB): 250 ms after onset, the 200 ms level against the line's median finds 73–93% of interruptions at a 0.2–1% per-frame false-alarm rate. Backchannels look the same as interruptions at that point, so words must decide. Bursty non-speech noise needs a threshold above the noise's own tail.

## What was wrong (today's logic)

Twelve places decide "speaking / finished / interrupting": the adapters' `announceSpeech`, `bargeInDecision` (called from four places with different inputs), `finalize` holds, endpointing, the Flux and Sarvam paths, and the relay's `handleSpeechStart`, `handleTranscript` and `bargeIn`, plus `LineLevel` (measures only). Main contradictions:
- At normal sensitivity interim barge-in is off, so the agent yields only on the final transcript (2–3.5 s). At LOW it needs two words (about 0.8 s). Neither looks at the audio.
- The VAD signal uses up the per-utterance barge latch.
- "Voiced ms" means three different things.
- The 300/600 ms protection counts from turn start, not from the first audio.
- Withdrawal on a cut-in happens at one level and not another.
- Backchannel lists differ between files.
- Flux ignores level and confidence.
- Holds stack (700 + 900 ms) and noise extends them.
- Echo detection needs ≥ 4 words.

## Design: `TurnTakingEngine` (`worker/src/services/turn-taking/engine.ts`)

A plain class per call (no I/O, no timers). CallRelay feeds it 20 ms caller frames and the STT's words; in engine mode the STT adapters only report (no holds, no barge-in).
- **Line model**: the 200 ms level against the line's history (median = noise, 97th percentile = the noise's tail), kept apart while the agent plays (that history includes our echo). The caller's level is learned from their turns, and levels are noise-subtracted before comparing.
- **Interruption**: an acoustic onset (above the median + 6–7 dB, above the tail, and within 6 dB of the caller's level) **pauses** the reply (the carrier buffer is cleared and the position kept). Confirming words (≥ 2 content words that aren't backchannels or fillers, or a stop word; confidence ≥ 0.5; the segment's level within 3 dB of the caller's) **stop** it and the caller's words are answered; the existing prompt rule says not to restart the cut-off reply. Otherwise the reply **resumes** from the quietest frame in the 300 ms before the pause, i.e. the last word boundary. A word-only path covers bursty noise that blinds the onset. With `sectors.short_answers` on, while the reply asks something or offers times, one confident word ("book it", "no", a name) also confirms; over an offer "okay" and "yeah" still don't.
- **End of turn**: one judge: complete (a question, a short answer to our question) 150 ms; ambiguous 450 ms; incomplete (dangling word) 1200 ms. Add 300 ms on a noisy line and 200 ms if the business is patient. It also waits while the caller is still audibly talking or an interim's final is still coming. Unsure finals with no caller voice on the line are ignored.
- **Knobs**: `interruption_sensitivity` maps onto the onset margin and the words needed; `endpointing: patient` adds to the holds. The legacy env flags and constants remain only on the legacy path, and are deleted once every business is on the engine.
- **Not adopted (yet)**: WebRTC VAD and RNNoise WASM (evaluation needs the owner's approval of the installs). Silero VAD is rejected: about 10 MB of onnxruntime, and babble is speech to it. Deepgram Flux is recommended for the owner to test via `--real --flux`; the engine takes its `EndOfTurn` as complete.

## Results (lab-verified, field-pending)

Pre-fit emulator (see "Calibration" for the fitted lab and the real run). Hospital babble 5 dB, 24 trials per scenario, emulator at 1× (0.5–2× in brackets), today's India default against the engine with India settings:

| target | today | engine |
|---|---|---|
| false interruptions ≤ 2% | 41.4% (36–44) | 4.7% (1.6–4.7) |
| yield ≤ 300 ms in ≥ 95% | 0% (p50 752 ms) | 83% (79–83), p50 148 ms |
| no reply in a 1.2 s pause ≥ 90% | 100% | 100% |
| booking completed ≥ 95% | 87.5% (79–96) | 100% |
| runs with overlap > 500 ms (0) | 83% | 8% |

At 10 and 20 dB the engine yields within 300 ms in 100% of runs. At 0 dB (reported, not gated) the onset fails and the word path yields in about 1 s. Remaining gaps:
1. The onset misses in about 17% of hospital runs. A speech-likeness check did not fix it (see below).
2. A person beside the caller (−6 dB) cuts in 12.5% of runs at 5 dB, 50% at 10 dB. After noise they are only about 3 dB below the caller, near the floor for level-based separation.
3. Sarvam's older socket (no interims): false interruptions 10% (today 34%), but yields are slow. Engine calls on Sarvam now use its realtime socket (`stt-sarvam-realtime.ts`, saaras:v4: partial words, word times, 8 kHz µ-law as it arrives), which feeds the engine like Deepgram. Sarvam businesses stay on legacy by default (`STT_STREAMING` in `voice-language.ts`) until real calls validate it; a business can switch to the engine.
4. US settings: 9.4% false interruptions. US businesses stay on legacy.

CI runs the fast subset with regression floors (`noise:lab -- --gate`, about 1 min).

### Speech-likeness detectors: tried, rejected (Dec 2026)

Each fed only the engine's detector (never the STT): a speech-like decision per 20 ms frame kept loud non-speech out of the noise history (until it lasted 2 s) and vetoed onsets unless 30% of the last 200 ms was speech-like. Lab at 5 dB, emulator 0.5/1/2× (hospital 24 trials, other beds 12). Cells are false interruptions % / yield ≤ 300 ms %:

| bed | engine today | A spectral | B WebRTC VAD | C RNNoise |
|---|---|---|---|---|
| hospital | 2.6–4.7 / 79–83 | 3.9–4.7 / 79–83 | identical to today | identical to today |
| clatter | 22–36 / 100 | 25–42 / 100 | 22–36 / 100 | 22–39 / 100 |
| beeps | 42–47 / 58–67 | 44–50 / 58–67 | 39–50 / 58–67 | 39–50 / 67 |
| cry | 36–53 / 25 | 39–61 / 25 | 36–53 / 25 | 36–53 / 25 |
| street | 36 / 67–75 | 36 / 50–58 | 33 / 58–67 | 39 / 58–67 |

CPU per 20 ms frame (Node): A 0.012 ms mean (p99 0.038), B 0.003 (0.005), C 0.81 (0.91, over the 0.5 ms budget; also needs a 6× resample).

Why none was adopted:
- Every hospital false interruption is speech (backchannel 4%, side talk 12.5%, booking phantom words 2%; noise-only 0%), which a speech/non-speech check cannot reject. Hospital yield stayed at 79–83% with every detector, so the misses are not caused by non-speech bursts in the tail as assumed.
- A: worse everywhere (the veto delays or drops some real onsets; keeping bursts out of the history lowers the floor so more side talk passes).
- B: WebRTC VAD calls beeps and white noise speech (50/50 frames on a synthetic 1 kHz beep), so it barely changes decisions; differences are within trial noise (±8 points at 12 trials).
- C: separates the synthetic signals but shows no gain beyond trial noise and costs 0.8 ms/frame.
Code is in the history (commit 7cdb53c) if a later idea needs it. `GATE` is unchanged.

## Calibration (emulator fitted to real Deepgram, 2026-12)

The owner ran `noise:lab -- --real --flux` (Deepgram nova-3 and Flux, 58.8 min of call audio, streamed in real time from a Mac). `DEFAULT_EMU` in `worker/test/noise-lab/stt-emulator.ts` is now fitted to nova-3 at hospital babble 5 and 20 dB. Numbers are p50 unless marked; ranges span the four policies.

| measure | real nova-3 | emulator before | emulator after |
|---|---|---|---|
| stray words / quiet min, 5 dB | 0.2 | 12–16 | 0 (0–0.2 at 20 dB) |
| caller word recall, 5 dB / 20 dB | 0.84–0.91 / 1.03–1.07 | 0.96–1.02 / 1.0–1.04 | 0.83–0.86 / 0.98–1.0 |
| caller confidence p10 / p50, 5 dB | 0.85–0.92 / 0.99 | 0.62–0.65 / 0.70 | 0.96 / 0.98 |
| first interim after onset p50 / p90 | 540–580 / 1030–1120 ms | 360 / 500–530 ms | 580–600 / 940–1080 ms |
| endpoint after speech p50, 5 dB / 20 dB | 2670–2890 / 1990–2250 ms | 1060 / 310–760 ms | 2650–2680 / 2010–2270 ms |
| endpoint p90, 5 dB / 20 dB | 3470–3730 / 2620–2930 ms | 1070–1690 / 313–1330 ms | 3090–3140 / 2700–2800 ms |
| closed by speech_final, 5 dB / 20 dB | 15–21% / 75–81% | 0% / 100% | 18–27% / 80–85% |

What changed (new parameters in brackets): nova-3 barely transcribes babble or echo (`spuriousScale`, `echoScale` 1 → 0.02); in noise it drops words rather than guessing (`deleteShare` 0.35 → 0.8) and stays confident (`confTop` 1, `confSlope` 0.0008, `wrongConf` 0.85); interims are later with a long tail (`latencyMs` 110 + exponential `latencyJitterMs` 300); the endpoint is decided on silence but delivered about 1.5 s later (`endpointLagMs` 1500, `utteranceEndJitterMs` 250); speech_final vs UtteranceEnd now depends on SNR (`vadBusyMidDb` 13.2, `vadBusySlopeDb` 5.4) instead of a hard 12 dB switch. Before the fit: `errMidDb` −1, `confTop` 0.97, `confSlope` 0.012, `confJitter` 0.05, `transientWord` 0.12, `latencyMs` 150 + 0–100 ms.

Policy results at 5 dB (real: 4 trials per scenario, booking 2; lab: 12):

| policy | false int. real / lab | yield ≤ 300 ms real / lab | overlap > 500 ms real / lab | question reply p50 real / lab |
|---|---|---|---|---|
| today-us | 14.3 / 9.1% | 0 / 0% | 100 / 100% | 2070 / 2920 ms |
| today-in | 21.4 / 24.9% | 0 / 0% | 100 / 92% | 2070 / 2920 ms |
| engine-in | 23 / 12.2% | 100 / 75% | 0 / 50% | 2430 / 3080 ms |
| engine-us | 14.3 / 12.7% | 100 / 92% | 0 / 25% | 2510 / 3060 ms |

Limits:
- Booking was 0% for every policy in the real run, and the pause scenario never passed at 5 dB (yet no policy spoke into the pause). Both checks look for exact caller words, and nova-3 mishears the espeak voice (for example "cleaning" as "reading"). This is a scoring artefact, not turn-taking. The lab's booking and overlap rows (the booking turns cause most of the lab overlap) are therefore not checked against real data.
- Question replies in the lab are about 0.6 s slower than real: the real is_final comes earlier than speech_final / UtteranceEnd, and `calibration-real.json` doesn't measure it separately.
- Real sample sizes are small (one trial is 25% of a 5 dB cell); the endpoint lag was measured from a home network, and from the Cloudflare edge it may be shorter.
- Flux isn't emulated. Its calibration rows show recall 0 because the tap doesn't count Flux transcripts; its endpoint p90 (21–28 s at 5 dB) means some turns never got an EndOfTurn within the scenario.

CI gate (`--gate`, engine-in) re-baselined on the fitted emulator: false interruptions ≤ 14% (was 8), overlap > 500 ms ≤ 55% (was 30). The other floors are unchanged.

## Next

1. Find why the onset misses ~17% of hospital interrupts: trace the missed runs (`NOISE_LAB_TRACE`) before adding another detector. The remaining false interruptions are speech (side talk, backchannels, phantom words), so the next lever is caller-voice separation (level, pitch or speaker match), not speech/non-speech.
2. Degradation: on a very noisy line, ask once to move somewhere quieter, slow down, read back the date, time and name, and offer WhatsApp confirmation.
3. Field check: the noisy-room calls on jas_dental before and after the switch (`docs/noisy-room-test.md`), then read `call_turn_metrics`; delete the legacy path once every business has moved.
4. Score booking and pause on meaning rather than exact words, and record is_final timing in the calibration, so the real run can check them.

## Adding a speech provider

Every STT adapter must stream the same way, so the engine works on any provider: live partial words through `onInterim` while the caller talks, the final words with the end of speech through `onTranscript`, and speech starts through `onSpeechStart`. Audio goes out frame by frame as the carrier sends it. Declare the provider in `STT_STREAMING` (`services/voice-language.ts`): `engineByDefault` starts at false and moves to true once real calls on it look right. `test/sarvam-realtime.test.ts` fails if a provider in `STT_PROVIDERS` has no entry.

## Early finalize (2026-12)

Real calls showed the recognizer's final words arriving either about 0.15 s or about 0.65 s after the caller stopped. The engine now asks the STT for its final words (Deepgram `Finalize`) once the caller has been quiet for 250 ms with words in progress, on a line whose caller voice is at least 15 dB above the noise; in loud rooms the gaps between words look like silence, so it waits for the recognizer as before. It still judges the turn itself, so a mid-sentence pause gets its usual hold. `ENGINE_EARLY_FINALIZE=0` turns it off.

A question now counts as finished even when it ends on "in", "for" or "to" ("When can I come in?"); before, it was held 1.2 s as unfinished.

Noise lab (all 10 noise models, 4 levels): time to a ready reply 2.60 → 1.58 s (quiet line 2.49 → 0.78 s), no reply in a mid-sentence pause 16 → 54%, wrong stops 14.2 → 11.9%; bookings US 92.7 → 89.0%, India 92.1 → 93.9% (4 trials per cell). The emulator now models `Finalize` as Deepgram documents it (flush everything heard, ~80 ms assumed) and reports words in spoken order.

## Speaker lock on real calls (`sectors.speaker_lock`, 2026-12)

Off by default; on for `jas_dental` (migration 0046); Settings → Assistant → Language and voice. When on, the call asks Deepgram for speaker labels (`diarize=true`), and while the agent is thinking or talking only the main caller's words (the speaker of the first turn) can stop it. Anyone can still take a turn while it is quiet. Sound alone still pauses the reply, and it resumes if the words were someone else's. Ignored words are counted per turn (`otherSpeaker`).

- The labels are chosen when the socket opens, so a business with the lock reopens it once its settings land. After a reconnect Deepgram numbers speakers afresh, so the main caller is learned again from the next turn.
- No labels, no lock: Sarvam and Flux send none, and calls there behave as before.
- Known limits: if someone else takes the first turn, or Deepgram gives the caller a new number mid-call, the caller can't talk over the agent (they can still answer when it stops).

Noise lab, same calls with the lock off and on (10 noise models × 4 levels, 4 trials per cell, so 160 calls per scenario; the lab assumes 10% of words carry the wrong label):

| | India settings, off → on | US settings, off → on |
|---|---|---|
| wrong stops, someone talking nearby | 40.6 → 19.4% | 40.0 → 18.1% |
| wrong stops, all four scenarios | 14.3 → 8.9% | 14.5 → 9.0% |
| real interruption stops it within 300 ms | 75.6 → 75.6% | 75.0 → 75.0% |
| bookings completed | 93.1 → 92.5% | 87.5 → 87.5% |

The nearby-speech scenario also has the caller answering that person, in their own voice, which the lock can't tell from an interruption. With 30% of words mislabelled instead of 10% (48 calls), wrong stops there went from 1 to 3; real interruptions were unaffected. The lab makes its own labels, with errors at random. How well Deepgram separates voices on an 8 kHz phone line, how soon its labels settle, and whether it renumbers a caller mid-call can only be measured on real calls.
