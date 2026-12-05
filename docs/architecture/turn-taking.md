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
- **Interruption**: an acoustic onset (above the median + 6–7 dB, above the tail, and within 6 dB of the caller's level) **pauses** the reply (the carrier buffer is cleared and the position kept). Confirming words (≥ 2 content words that aren't backchannels or fillers, or a stop word; confidence ≥ 0.5; the segment's level within 3 dB of the caller's) **stop** it and the caller's words are answered; the existing prompt rule says not to restart the cut-off reply. Otherwise the reply **resumes** from the quietest frame in the 300 ms before the pause, i.e. the last word boundary. A word-only path covers bursty noise that blinds the onset.
- **End of turn**: one judge: complete (a question, a short answer to our question) 150 ms; ambiguous 450 ms; incomplete (dangling word) 1200 ms. Add 300 ms on a noisy line and 200 ms if the business is patient. It also waits while the caller is still audibly talking or an interim's final is still coming. Unsure finals with no caller voice on the line are ignored.
- **Knobs**: `interruption_sensitivity` maps onto the onset margin and the words needed; `endpointing: patient` adds to the holds. The legacy env flags and constants remain only on the legacy path, and are deleted once every business is on the engine.
- **Not adopted (yet)**: WebRTC VAD and RNNoise WASM (evaluation needs the owner's approval of the installs). Silero VAD is rejected: about 10 MB of onnxruntime, and babble is speech to it. Deepgram Flux is recommended for the owner to test via `--real --flux`; the engine takes its `EndOfTurn` as complete.

## Results (lab-verified, field-pending)

Hospital babble 5 dB, 24 trials per scenario, emulator at 1× (0.5–2× in brackets), today's India default against the engine with India settings:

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
3. Sarvam (no interims): false interruptions 10% (today 34%), but yields are slow. Keep Sarvam businesses on legacy.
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

## Next

1. Find why the onset misses ~17% of hospital interrupts: trace the missed runs (`NOISE_LAB_TRACE`) before adding another detector. The remaining false interruptions are speech (side talk, backchannels, phantom words), so the next lever is caller-voice separation (level, pitch or speaker match), not speech/non-speech.
2. Degradation: on a very noisy line, ask once to move somewhere quieter, slow down, read back the date, time and name, and offer WhatsApp confirmation.
3. Fit the emulator to `--real` results and the noisy-room calls (`docs/noisy-room-test.md`); switch jas_dental on; delete the legacy path once every business has moved.
