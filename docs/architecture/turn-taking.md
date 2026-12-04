# Turn-taking in noise: design (Phase 2)

Status: **draft for approval. No production code changes until it is approved.** The noise lab described below (`worker/test/noise-lab/`) and its numbers are in the same branch.

Owner's complaint, still true after #126 and #134–#137: calls don't hold up in a noisy room, the agent cuts itself off, and it talks over people. Earlier fixes moved thresholds. This document replaces those thresholds with one turn-taking design and tests it against realistic noise.

## 1. Evidence

### 1.1 Production (D1 `avery-platform`, read-only, 4 Dec)

- **Since #134 shipped (28 Nov) there has been one real call**: jas_dental, 8 turns, 94 s, Twilio, Deepgram + Cartesia, 250 ms endpointing. That is before #135/#137 took effect: no automatic India settings yet, and none of #134's per-decision descriptors (`heard`) were stored. **We have no production descriptors to calibrate against**, and no production noise-floor numbers.
- All the stored history (100 turns, 11 calls, jas_dental only, 19–28 Nov):

| | turns | interrupted | withdrawn | first audio p50 / p90 | clear (caller signal → stop) p50 / p90 |
|---|---|---|---|---|---|
| Sarvam STT + Sarvam TTS | 45 | 21 (47%) | 0 | 1665 / 2504 ms | 2135 / 3482 ms (n=21, 5 of them 0 ms) |
| Sarvam STT + Cartesia | 47 | 1 | 0 | 1736 / 2419 ms | — |
| Deepgram + Cartesia (28 Nov) | 8 | 4 (50%) | 0 | 1120 / 2497 ms | 1382 / 4806 ms (n=4, all on the final transcript) |

  Skipped barge decisions on the Deepgram call: 4 single-word fragments, 2 backchannels, 1 three-word echo of the agent. Every interruption on Deepgram came from the final transcript (interim barge-in is off), 0.6–4.8 s after the caller started.
- jas_dental's sector row now is `country_code=IN`, English, Deepgram + Cartesia, tuning columns null. So the automatic India set applies: **LOW interruption sensitivity, patient endpointing (700 ms), slow speech, noise_cancellation=on, which only acts on Plivo, and jas_dental calls come in on Twilio.**

### 1.2 The noise lab

`npm run noise:lab` (fast subset, about 1 min per policy) and `NOISE_LAB_FULL=1 npm run noise:lab` (every bed × SNR). It is a closed-loop call simulator in `worker/test/noise-lab/`:

- **Speech**: espeak-ng (the apt package, GPL-3, voices bundled), English and Hindi, cached in `.cache/`.
- **Noise beds are procedural** (no downloaded clips): multi-talker babble (6 synthetic talkers, English and Hindi, at different distances, low-passed, 0.7 s reverb), PA chime plus announcement in a 1.6 s hall, monitor beeps, an Indian ring cadence, door slams and trolleys, a crying-baby-like harmonic burst, TV (Hindi speech plus music), 50 Hz HVAC hum with pink noise, and a street heard through a window. `hospital` mixes babble, beeps, HVAC, clatter and PA, and is the target condition.
- **Channel**: mixed at a caller SNR of 20/10/5/0 dB (active speech level vs bed RMS), plus the agent's own echo at an ERL of 20–30 dB with a 120 ms delay. The echo depends on what the agent is actually playing in the run. Then 300–3400 Hz band-limiting, 8 kHz, G.711 μ-law, sent in 20 ms frames.
- **STT emulator**: there is no paid STT key in the sandbox. Deepgram and Sarvam are emulated by speaking their WebSocket messages to the **real, unmodified adapters** (`stt-deepgram.ts`, `stt-sarvam.ts`). Each word's fate (recognised, substituted or deleted, and its confidence) is drawn from its local SNR, measured on the actual mixed stems. Background talkers' words leak in according to their target-to-masker ratio. The agent's echo is transcribed according to the echo-to-noise ratio. Transients trip SpeechStarted, and sometimes produce a one-word hallucination. Timing: the first word is visible about 0.35–0.5 s after onset. Endpointing follows the URL parameter. With speech-like noise at 12 dB SNR or worse, Deepgram's endpoint is assumed not to come, and UtteranceEnd (1 s) closes the utterance.
- **Calibration, honestly**: the parameters (`stt-emulator.ts` `DEFAULT_EMU`) reproduce the *shapes* seen in production: one-word fragments and 2–3-word echoes while the agent speaks, backchannels, the 0.5 confidence drop, and t_final of about 0.4 s at 250 ms endpointing. **They are not fitted to production numbers, because there are none since #134.** Every result is therefore also reported with the spurious-word and echo rates at 0.5× and 2×. Conclusions that change between those runs are flagged. Once real calls store `heard` descriptors, the lab's skip-reason and word-count histograms should be checked against them (Phase 3 adds `noise:lab -- calibrate`).
- **Relay logic**: the Durable Object can't run outside workerd. The lab's `baseline.ts` is therefore a line-by-line port of the deciding parts of `handleSpeechStart`, `handleTranscript` and `bargeIn`, driven by the real STT adapters. The engine below will be a plain class, so the lab will exercise the production code itself.
- **Scenarios** (ground truth from the script): `noise_only` (agent talks 7.8 s; must not stop); `backchannel` (2 × "okay / haan / ji / achha / mm hmm"; must not stop); `interrupt` (a 4–7-word interruption mid-reply; must yield within 300 ms of onset); `pause` (the caller pauses 1.2 s mid-thought, either on a dangling word or after a complete-looking sentence; the agent must not start speaking); `side_talk` (a person next to the caller talks, and the caller answers them turned away; must not stop); `question` (reply latency); `booking` (a 4-step booking that must finish with the right day, time and name; the caller repeats a line when asked, or when the agent goes quiet for 4 s, at most 3 times).

### 1.3 Today's behaviour in the lab (hospital babble, 5 dB SNR)

Two policies, each run on 24 trials per scenario. The emulator's spurious-word rates are at 1×, with the 0.5×–2× range in brackets. `today-in` is what jas_dental runs now: Deepgram, LOW, patient. `today-us` is the US default. `today-sarvam` is the India Sarvam preset (LOW, patient, Hindi).

| | today-us | today-in | today-sarvam |
|---|---|---|---|
| false interruptions, % of agent turns (target ≤ 2) | 20.6 (18.8–29.0) | 34.1 (31.7–38.8) | 34.8 (29.4–46.8) |
| real interruption yielded within 300 ms (≥ 95%) | 0% (p50 3.4 s) | 0% (p50 0.84 s) | 4% (p50 3.8 s) |
| no reply into a 1.2 s mid-thought pause (≥ 90%) | 100 (all) | 100 (all) | 50 (21–79) |
| booking completed (≥ 95%) | 91.7 (62.5–100) | 87.5 (79–96) | 91.7 (67–96) |
| runs with an overlap > 500 ms (0) | 100% | 96% | 100% |
| reply after a finished question, p50 / p90 | 1060 / 1060 ms | 1060 / 2590 ms | 1900 / 2540 ms |

Breakdown for `today-in`: cut off by a backchannel ("haan", "okay ji") in 25% of runs, by a nearby person or an aside in 100%, and by babble alone in 4%. The pause passes at 5 dB only by accident: babble stops Deepgram's silence endpoint, so UtteranceEnd (1 s) plus the holds outlast the pause. In a quiet room (20 dB), `today-us` replies into the pause in 67% of runs: the 250 ms endpoint plus the 400 ms statement hold is shorter than 1.2 s. `today-sarvam` answers background speech when nobody spoke to it ("phantom replies"): 207 of them in 24 bookings.

Reading it: at the India default (LOW), the agent cannot yield fast: two recognised words are needed, so p50 is about 0.8 s and never within 300 ms. Meanwhile babble and a nearby voice still produce two "confident" words often enough to cut it off. At the US default, interim barge-in is off, so the agent talks over a real interruption until the final transcript arrives, 2–3.5 s later. In babble, Deepgram's silence endpoint doesn't come and UtteranceEnd does, so replies start 1 s after the caller stops. These two failure modes are the owner's complaint, reproduced.

### 1.4 What the audio itself can tell us (feature study, `features.run.ts`)

At 250 ms after onset, at hospital 5 dB, with the agent's echo present, the best cheap feature is **the 200 ms power average against the line's own recent median**:

- At a false-alarm rate of 0.2% per frame, 73% of interruptions are detected by 250 ms; at 1%, 93%. At 10 dB, 100% at 0.2%.
- **Backchannels are indistinguishable from interruptions at 250 ms (78% vs 73%)**: same voice, same level. The words decide, and they arrive later.
- Envelope range and high-frequency share don't separate the classes. That is good, because it means the result does not depend on how the lab's babble happens to be filtered.
- On impulsive non-speech noise (clatter, monitor beeps, ring, a baby crying, a horn), a fixed margin fires on the bursts. A threshold set at **the noise's own loud tail (99th percentile of the last 8 s)** bounds false alarms by construction, at the cost of slow (word-based) yields while such noise lasts.

### 1.5 Feasibility prototype (`proto.ts`, lab only)

Acoustic onset (200 ms average above max(median + 6 dB, p99 + 1 dB)) **pauses** the agent. Two confident, non-backchannel, non-echo words **confirm** the interruption. If the voice stops without confirming words, the agent **resumes** from 0.3 s before where it stopped. End-of-turn is today's. Result at hospital 5 dB:

| | prototype at 1× (0.5×–2×) | today-in |
|---|---|---|
| false interruptions | 15.3% (16.6–19.8) | 34.1% |
| yield within 300 ms | **91.7%, p50 131 ms** (the same at 0.5× and 2×: the acoustic path doesn't depend on the emulator) | 0% |
| no reply in the pause | 100% | 100% |
| booking completed | 87.5% (75–100) | 87.5% |
| runs with overlap > 500 ms | 37.5% | 96% |
| unconfirmed pauses per agent turn | 0.38 on babble alone, 1.75 with two backchannels | — |

At 10 and 20 dB the prototype yields within 300 ms in 100% of runs (p50 83 / 49 ms). At 0 dB it fails (17%). On clatter, beeps or a crying baby at 5 dB it pauses on the bursts, or misses the caller (§1.4).

The yield target is reachable as *pause first, confirm with words*. The remaining failures are known, and each has a mechanism below: backchannels cause audible pauses (resumed); impulsive noise needs a speech-likeness check; a person next to the caller needs the caller-level gate; end-of-turn hasn't changed yet.

## 2. Today: every place that decides, and every knob

| # | Where | Decides | Inputs / knobs |
|---|---|---|---|
| 1 | `stt-deepgram.ts` `announceSpeech` | whether a speech start is passed on (one per utterance, or one per signal at LOW / interim on) | `VOICE_BARGE_IN_ON_INTERIM`, level |
| 2 | `stt-deepgram.ts` `bargeInDecision` (interims) | interrupt on words | `bargeInMinWords` 2 (`DG_BARGE_IN_MIN_WORDS`), `INTERIM_MIN_WORDS` 3, `minConfidence` 0.5, `STOP_WORDS`, backchannel lists, echo; at LOW: `LOW_MIN_VOICED_MS` 350 (fed Deepgram's result *window* length, not voiced audio), `LOW_STOP_WORD_CONFIDENCE` 0.85, `LOW_BACKCHANNEL` |
| 3 | `stt-deepgram.ts` `finalize` | drop as noise; hold for more | `DG_MIN_CONFIDENCE` 0.5, `statementHoldMs` 400 (`DG_STATEMENT_HOLD_MS`), `incompleteHoldMs` 900 (`DG_INCOMPLETE_HOLD_MS`), 1500 ms re-hold on SpeechStarted, `STABLE_MS` 1000 → Finalize |
| 4 | Deepgram URL | end of speech | `endpointing` 250 / patient 700 (`DG_ENDPOINTING_MS`), `utterance_end_ms` 1000 |
| 5 | `createDeepgramFluxSTT` | interrupt on words; end of turn | `bargeInDecision` **without** level or confidence; `eot_threshold` 0.7, `eot_timeout_ms` 3000; `DG_MODEL=flux-*` |
| 6 | `stt-sarvam.ts` | interrupt on the final; hold | `bargeInDecision` without confidence (so the LOW one-word rule is always off), `incompleteHoldMs` 900, `settleMs` 500 (patient), `SARVAM_HIGH_VAD_SENSITIVITY` |
| 7 | `call-relay.ts` `handleSpeechStart` | yield on a speech start | VAD ignored unless HIGH or `VOICE_BARGE_IN_ON_VAD`; `BARGE_IN_MIN_SPEAK_MS` 300 / LOW 600, **counted from the turn's start, not from its first audio**; reads `lastVerdict`, mutable state shared with the adapter |
| 8 | `call-relay.ts` `handleTranscript` | echo, discourse-only carry-over, backchannel ignore (unless a "?" was heard), LOW re-check of the final, final-transcript backstop | `ECHO_TAIL_MS` 1500, `isEchoOf` (≥ 4 words) |
| 9 | `call-relay.ts` `bargeIn` | withdraw the reply as "caller wasn't finished" | `CONTINUATION_MS` 2000, not at LOW |
| 10 | `LineLevel` (#134) | nothing (measures noise floor and voiced ms for diagnostics only) | margin 9 dB, floor rise 1 dB/s, hangover 600 ms |
| 11 | sector tuning (#135) | `speaking_rate`, `interruption_sensitivity`, `endpointing`, `noise_cancellation` | `resolveTuning`: India gets slow/low/patient/on |
| 12 | `plivo.ts` | carrier noise cancellation | Plivo only, level 85 |

### Contradictions and duplication

1. **Two opposite failure modes from one knob.** At normal sensitivity interim barge-in is off, so the agent only yields on the final transcript (2–3.5 s in the lab; 1.4–2.1 s p50 in production). At LOW it needs two words plus 350 ms, so about 0.8 s. Neither can reach 300 ms, because neither looks at the audio.
2. **The VAD announcement uses up the latch** (#1): with interim barge-in off, Deepgram's SpeechStarted takes the utterance's single announcement and the relay then ignores it, so only the final can interrupt. The code comments document this.
3. **"Voiced ms" means three different things**: Deepgram's result window (adapter), START→END_SPEECH (Sarvam), and LineLevel's acoustic run (recorded but never used to decide).
4. **The protection window doesn't protect** (#7): `speakStartedAt` is set when the turn starts, before the LLM and TTS, so the 300/600 ms window has usually expired by the time audio plays.
5. **The same cut-in means different things at different levels** (#9): at normal it withdraws the reply and merges utterances (including on a false barge-in in noise); at LOW it never does.
6. **Backchannel lists differ** between adapter and relay, and between levels. The "they were asked a question, so 'yes' is an answer" rule only exists on the final path.
7. **The three STT paths diverge**: Flux ignores level, confidence and holds; Sarvam has no confidence, so the LOW one-word rule is off there.
8. **`noise_cancellation` does nothing on Twilio or Exotel**, and the business that complained is on Twilio.
9. **Holds stack**: patient (700) + incomplete (900) = 1.6 s before the timer even starts; noise-triggered SpeechStarted extends a hold to 1.5 s more. In noise, latency grows without bound.
10. **Echo is text-only and needs ≥ 4 words**: 2–3-word echoes count as "enough words" at LOW (seen in production: a 3-word echo).
11. **"InterruptionClassifier" doesn't exist as a unit**: the #133 design named it, but #137 shipped as LOW-level branches in three places. `bargeInDecision` is called from four places with different inputs.

## 3. Design: one `TurnTakingEngine`

### 3.1 Shape

A plain TypeScript class (`worker/src/services/turn-taking/`), one per call, with an injected clock, no I/O, and no dependence on the provider. CallRelay feeds it events and carries out its actions; the STT adapters become thin event sources that decide nothing. The lab drives the same class.

```
inputs                                   outputs (actions)
  audio(frame μ-law 20 ms)                 pause()            clear the carrier buffer, keep position
  playout(level, chunkId, ms)              resume(fromMs)     re-send the rest of the chunk from a word boundary
  stt: speechStart | words(interim|final,  stop(cause)        drop the reply for good
       text, conf, t0, t1) | endOfTurn     commit(text, meta) start a caller turn (meta: interrupted-after, snr class)
  agent: replyRequested | chunkQueued |    degrade(step)      quieter-room ask, slower, read-back (3.6)
         chunkPlayed | replyDone           metrics            per-turn descriptors
  context: lastQuestion (slot kind), lang
```

State machine (one per side, one owner):

```
agent:  idle ─reply→ thinking ─audio→ speaking ─onset→ paused ─confirm→ stopped → (thinking for the new turn)
                                         ▲               │
                                         └───resume──────┘ (voice ended, no directed words)
caller: silent ─voice→ speaking ─gap→ paused ─EOT verdict→ (commit) silent
                                         └──voice──→ speaking (same turn, joined)
```

### 3.2 Line model: adaptive noise level and SNR per call

- 200 ms power average of the inbound audio (μ-law decode only: about 0.02 ms of CPU per frame).
- **Noise level** = median of the last 8 s of averages, excluding frames inside a caller turn or a pause. **Noise tail** = 99th percentile of the same. Both settle within about 0.5 s of the stream starting (the greeting plays meanwhile).
- **Caller level** = the speech level of confirmed caller turns (75th percentile of their voiced frames); **SNR** = caller level − noise level, classed as good (≥ 12 dB), noisy (5–12) or very noisy (< 5).
- **Echo**: the agent's playout level (known, since we sent it) is compared with the inbound level while the caller is silent, to estimate ERL. While the agent plays, the onset threshold is at least the expected echo plus 6 dB, so a loud speakerphone cannot pause the agent with its own voice. Text echo (`isEchoOf`) stays as the word-level check.
- Replaces `LineLevel` (it keeps its diagnostics) and the scattered "voiced ms" notions: the engine's voiced duration is the one used everywhere.

### 3.3 Interruption: pause fast, confirm with words, never restart

1. **Onset (acoustic)**: 200 ms average > max(noise + 6 dB, tail + 1 dB, echo + 6 dB) and, once the caller's level is known, ≥ caller level − 6 dB. The last condition is the **directed-speech gate**: someone next to the caller, or the caller answering them turned away, is 6–10 dB below the caller's level into the phone. Not before 400 ms of *audio* has played (fixes contradiction 4). → `pause()`. The lab yield is measured from onset to this clear: 80–130 ms p50.
2. **Confirm (words)**: while paused, words that overlap the voiced segment confirm when they are ≥ 2 words (or 1 stop word) with mean confidence ≥ 0.5, not a backchannel (one merged list per language), not echo, and not a lone discourse word. → `stop()`, then `commit(text, interruptedAfter)`.
3. **Resume**: if the voice ends (300 ms below the threshold) without confirming words, or 1.5 s pass, → `resume()` from the start of the word at the stop position, rewinding at most 300 ms. Not the sentence. The caller hears a short hesitation, as with a person.
4. **Word-only path** when the acoustics are blind (impulsive noise pushing the tail up, or a Sarvam line where the acoustic onset still works but words come only at the end): confirming words while *speaking* stop the agent directly, with an acoustic voiced duration of at least 350 ms. Yield about 0.6–0.9 s on Deepgram; on Sarvam the acoustic pause is the only fast path.
5. **After a confirmed interruption**: the rest of the reply is dropped (as today) and the model gets a one-line note, "you were cut off after: '…'; answer what they said, briefly; don't repeat what you were saying". A cheap guard drops the new reply's first sentence if it repeats the cut-off sentence (normalised text match). The first chunk is a short acknowledgement when the next phrase isn't ready within 600 ms (from the #127 cache once merged; until then the LLM's first phrase).
6. **Backchannels**: a backchannel can cause a pause (they are acoustically identical at 250 ms; §1.4) and then a resume. If a caller backchannels a lot (2 resumes in a call), their onset needs 300 ms sustained instead of 200 ms: the engine learns the caller.
7. **Speech-likeness veto (evaluate in PR 2)**: monitor beeps, rings and horns are tonal, and clatter is impulsive. A WebRTC VAD in WASM (`@echogarden/fvad-wasm`, BSD-3, 56 kB) or a spectral-flatness check could veto onsets that aren't speech. **Not yet measured**: adding and running the WASM packages was refused by this session's permission check (see "Asks"). Silero VAD is rejected for now: onnxruntime-web is about 10 MB of WASM per Worker (over the bundle budget), and babble is speech to it, so it doesn't address the main problem.
8. **Server-side noise suppression (RNNoise WASM, evaluate in PR 2)**: candidates are `@jitsi/rnnoise-wasm` (112 kB WASM) and `@shiguredo/rnnoise-wasm` (Apache-2.0). It would feed only the **engine's detector**, never the STT stream, unless an STT A/B with the owner's key shows it helps: suppression artefacts often hurt modern ASR. On a 6-talker babble, RNNoise is expected to help little, because babble is speech. It would be adopted only if the lab shows fewer false onsets at the same yield, and CPU stays under 1 ms per 20 ms frame. Not measured yet, for the same permission reason.

### 3.4 End of turn: one judge, patient in noise

One function replaces `statementHoldMs`, `incompleteHoldMs`, `settleMs`, the patient endpointing value and the re-hold timer:

`hold = judge(text, ctx)`, where ctx is the agent's last question kind (name / date / time / number / yes-no / open), the language, and the SNR class.
- **complete** (a question; an answer that fills the asked slot, e.g. a name after "your name?" or a day and time after "which day?"; yes or no after a yes/no question): 150 ms.
- **ambiguous** (ends a sentence, open question): 450 ms.
- **incomplete** (dangling word, trailing "and…", a number cut short): 1200 ms. This covers the 1.2 s mid-thought pause.
- In a noisy or very noisy line: +300 ms, and the hold doesn't end while the acoustic layer still hears the caller (voiced above the directed-speech gate). Noise alone (below the gate) no longer extends holds. That fixes contradiction 9.
- Deepgram endpointing is fixed at 300 ms (the judge waits, not the STT), and `utterance_end_ms` stays at 1000 as the fallback.
- If new caller voice arrives within the hold, or within 1.2 s after a commit and before any audio has played, the turn is withdrawn and joined (today's carry-over, now one rule at every level). After audio has played, it is an interruption (3.3).
- **Flux**: when `DG_MODEL=flux-*`, `EndOfTurn` / `EagerEndOfTurn` replace the endpoint input and the judge's `complete` rule (Flux's model already does semantic end-of-turn), while the acoustic interruption layer stays the same.

### 3.5 Sarvam (Hindi and Indic lines)

Sarvam has no interims and no confidence. The acoustic pause works the same way; confirmation comes only from the final transcript (about 1.4 s after the caller stops), so a real interruption pauses within 300 ms but is *confirmed* late. If no transcript arrives, the pause resumes at 1.5 s. This is the documented weaker path. The recommendation stands to evaluate Deepgram multilingual for Hinglish lines (from the #133 design).

### 3.6 Graceful degradation (per call, once)

Triggers: the SNR class is very noisy for ≥ 8 s of listening; or ≥ 2 unconfirmed pauses per agent turn over 2 turns; or ≥ 2 "say that again" in a row. Then:
1. **Once per call**, at the next turn start: "It's a bit noisy where you are — if you can, step somewhere quieter. I'll speak a little slower." (per-language line in `voiceLines`)
2. Speaking rate one step slower; replies capped at one sentence plus a question.
3. **Read-back of key details**: date, time and name are confirmed in one line before booking ("Friday the 12th at 11 am, for Priya — is that right?"). This becomes a prompt rule enabled by the engine's flag on the turn.
4. **WhatsApp or SMS confirmation** is offered at the end if the business has WhatsApp (the existing follow-up path).
The call always continues. Nothing ends a call because of noise.

### 3.7 Knobs after the engine

| knob | becomes |
|---|---|
| `interruption_sensitivity` low / normal / high | onset margin +3 / 0 / −2 dB and confirm words 2 / 2 / 1 |
| `endpointing` patient / normal | judge +300 ms / 0 |
| `speaking_rate` | unchanged; degradation steps it down once |
| `noise_cancellation` | unchanged on Plivo (carrier); if RNNoise is adopted, it gates server-side suppression on Twilio and Exotel |
| `VOICE_BARGE_IN_ON_INTERIM`, `VOICE_BARGE_IN_ON_VAD`, `DG_BARGE_IN_MIN_WORDS`, `DG_STATEMENT_HOLD_MS`, `DG_INCOMPLETE_HOLD_MS`, `DG_ENDPOINTING_MS`, `LOW_*`, `INTERIM_MIN_WORDS`, `BARGE_IN_MIN_SPEAK*`, `CONTINUATION_MS`, `PATIENT_SETTLE_MS` | removed (engine constants, one file) |
| `DG_MIN_CONFIDENCE` | kept (STT-level noise filter) |

### 3.8 Rollout and the US business

The engine sits behind a per-business column (`turn_taking`: `legacy` | `engine`, migration 0036, default `legacy`), so **the US businesses don't change** until the owner flips them. The legacy logic moves behind the same interface in PR 1, so CallRelay has one turn-taking call site either way. Once the engine is proven on jas_dental and then on one US business, a last small PR deletes `legacy` and the removed knobs. Behaviour changes for a business switched to `engine`: faster yields; short pauses then resumes on backchannels and noise; one end-of-turn judge (US replies to questions start sooner, about 150 ms instead of 250 + 0–400 ms; fragments wait longer); withdrawal works the same at every level; the degradation line (at most once).

## 4. Targets

Measured in the lab at hospital babble, 5 dB, the same suite before and after; and in production after deploy, with `voice:report` (it gets yield ms, pauses and resumes, confirms, SNR class and degradation steps from the per-turn descriptors).

| target | today (India default, lab) | prototype (lab) | engine (expected; to be shown in each PR) |
|---|---|---|---|
| false interruption ≤ 2% of agent turns | 34.1% | 15.3% | the directed-speech gate plus confirmation |
| yield ≤ 300 ms in ≥ 95% | 0% (p50 837 ms) | 91.7% (p50 131 ms) | the onset with a per-call threshold |
| no reply in a 1.2 s mid-thought pause ≥ 90% | 100% at 5 dB (in a quiet room: 100% India, 33% US) | 100% at 5 dB | the end-of-turn judge |
| booking completion ≥ 95% | 87.5% | 87.5% | all of the above plus read-back |
| no overlap > 500 ms | 96% of runs have one | 37.5% of runs have one | yield plus hold rules |

Reported alongside, because a target can be met by trading one of these away: unconfirmed pauses per agent turn (the cost of fast yields), reply latency after a question (p50 / p90), phantom replies (answers to noise), and all of it at 0.5× and 2× the emulator's spurious rates.

## 5. Deepgram Flux (recommendation for the owner to test)

Flux (`flux-general-en`, `/v2/listen`) is already wired up behind `DG_MODEL` (`createDeepgramFluxSTT`). It emits `StartOfTurn`, `Update`, `EagerEndOfTurn`, `TurnResumed` and `EndOfTurn`, with an end-of-turn confidence. `eot_threshold` (0.7 here) and `eot_timeout_ms` (3000) control it. Turn detection is model-based, so it targets exactly the mid-thought-pause and prompt-reply problems, and `StartOfTurn` is a word-free speech start. Limits: English only (no Hindi or Hinglish), so Sarvam and multilingual lines are unaffected; the per-word confidence and the noise behaviour are not known to us. Today's Flux path also skips the level, confidence and holds (contradiction 7). The engine fixes that by taking Flux events as inputs to the same acoustic layer and judge. **Suggested owner test** (it needs the key): set `DG_MODEL=flux-general-en` on staging, place calls with `docs/noisy-room-test.md`, and compare `voice:report` against nova-3. I could not check the current Flux docs from this sandbox; the event names are as already used in the code.

## 6. PR plan (after approval)

1. **Engine and migration of the existing logic**: `TurnTakingEngine` (line model, onset, confirm, resume, judge, one backchannel list per language), the per-business `turn_taking` column (0036, default legacy), the legacy logic moved behind the same interface, STT adapters reduced to event sources, `resume()` support in CallRelay (keep the current chunk's μ-law, re-send from a word boundary). The noise lab moves to the engine and runs in CI as `npm run noise:lab` (fast subset; CI installs `espeak-ng`). This PR also delivers `docs/noisy-room-test.md`. The e2e suite must stay green with the US business on legacy.
2. **Noise robustness**: the speech-likeness veto (WebRTC VAD WASM or spectral flatness) and RNNoise for the detector path: adopted only if the lab shows they help, with CPU measured.
3. **Degradation behaviours**: the quieter-room line, slower pace, read-back and WhatsApp offer, plus `voice:report` fields.

Each PR: lab before/after against the targets, existing checks green, behaviour changes listed.

## 7. Asks for the owner

1. **Accept "pause, then confirm or resume" as the meaning of yield.** At 250 ms a backchannel and an interruption sound the same (§1.4); a pause that resumes within about 0.5 s is how people handle overlap. The alternative is a 0.6–0.9 s word-based yield.
2. **A permission rule for running third-party WASM in this session.** The auto-permission check refused running `@jitsi/rnnoise-wasm` and `@echogarden/fvad-wasm` in the lab, even after the owner said to run it. So the VAD and noise-suppression evaluation is not done. Found so far: `@shiguredo/rnnoise-wasm` is a browser-only build that doesn't load in Node or Workers, so `@jitsi/rnnoise-wasm` (Emscripten, 112 kB WASM) is the candidate. The lab has the hook (`RNNOISE=<module> NOISE_LAB_FEATURES=1`), so the owner can also run it locally.
3. **Real-STT calibration run**: `npm run noise:lab -- --real [--flux]` on the owner's Mac (keys from the repo-root `.env`; about 25 min and about $0.25; see `docs/noisy-room-test.md`). It writes `calibration-real.json` (numbers only) to fit the emulator, plus 5–10 noisy-room phone calls before and after.
4. **CI**: `noise:lab` needs `apt-get install espeak-ng` on the CI runner (about 10 s).

## 8. PR A result (engine + migration, lab-verified, field-pending)

`worker/src/services/turn-taking/engine.ts`, wired into CallRelay behind `sectors.turn_taking = 'engine'` (migration 0036; default legacy; operator toggle in Admin → Voice; steps in `docs/noisy-room-test.md`). The lab drives the same class (`test/noise-lab/engine-policy.ts`).

Hospital babble 5 dB, 24 trials per scenario, emulator at 1× (0.5×–2× in brackets):

| target | today (India default) | engine (India settings) | met? |
|---|---|---|---|
| false interruption ≤ 2% | 41.4% (35.9–44.0) | **4.7%** (1.6–4.7) | not yet |
| yield ≤ 300 ms in ≥ 95% | 0% (p50 752 ms) | **83.3%** (79–83), p50 148 ms | not yet |
| no reply in a 1.2 s pause ≥ 90% | 100% | 100% | yes |
| booking completion ≥ 95% | 87.5% (79–96) | **100%** (all) | yes |
| no overlap > 500 ms | 83% of runs had one | 8.3% (8–12) | not yet |

Per scenario at 5 dB (engine): noise only 0% cut-offs (0.17 pauses per turn); backchannels 4.2% cut-offs (1.75 resumed pauses per turn); side talk 12.5%; interruptions yield ≤ 300 ms in 83%. At 10 and 20 dB, yields are within 300 ms in 100% of runs. At **0 dB (reported, not gated)** the acoustic onset fails: 0% within 300 ms, falling back to the 1 s word path, with 17% cut-offs on babble.

Where the remaining gap is (traced), and what PR B targets:
1. **Yield 83%, not 95%**: in the remaining runs, hospital bursts (PA, trolleys) put the noise's 97th percentile above the caller, so the acoustic onset is (deliberately) blind and the word path yields in 0.5–1.8 s. A speech-likeness check (WebRTC VAD or spectral) could let the tail threshold ignore non-speech bursts.
2. **Side talk 12.5% (50% at 10 dB)**: a person beside the caller at −6 dB measures only about 3 dB below the caller after noise subtraction in this lab. That is near the floor of level-based separation; content-based addressee detection is out of scope here.
3. **Sarvam engine path** (`engine-sarvam`): false interruptions 10% (today 34%), but yields are slow (p50 1.1 s) and the mid-pause rate is 42%. Sarvam has no interims, and its end-of-speech is about 1.4 s. Keep Sarvam businesses on legacy until PR B.
4. **US settings** (`engine-us`, normal sensitivity): 9.4% false interruptions. US businesses stay on legacy; no US change is proposed.

Behaviour changes: none for any business until an operator switches it to `engine`. Legacy code paths are unchanged (e2e: 448/448 legacy checks pass; the new engine scenario passes 6/6). The scattered legacy logic is removed in a follow-up once the engine runs on every business; until then it is the flag-off path.
