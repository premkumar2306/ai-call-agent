# Noisy-room test (owner)

Two checks: the noise lab against the **real** Deepgram STT on your Mac, and real phone calls in a noisy room. Do both before and after each turn-taking PR, and compare. Nothing here records or uploads audio or transcripts, and no keys are printed.

## 1. Noise lab with the real STT (`--real`)

Needs: Node 20+, `espeak-ng` (`brew install espeak-ng`), and `DEEPGRAM_API_KEY` in the repo-root `.env` or in `worker/.dev.vars`. Add `SARVAM_API_KEY` there too for `--sarvam`.

```
cd worker
npm ci
npm run noise:lab -- --real                    # Deepgram nova-3: today vs the engine, US and India settings
npm run noise:lab -- --real --flux             # also Deepgram Flux (flux-general-en), today's Flux path
npm run noise:lab -- --real --sarvam           # also Sarvam Saaras (Hindi lines)
npm run noise:lab -- --real --trials=2         # quicker, rougher
```

What it does: the same mixed scenarios as the offline lab (hospital babble at 5 dB plus a quiet-room reference at 20 dB; caller speech, backchannels, interruptions, a 1.2 s pause, side talk, a question and a booking). The audio is streamed **in real time** through the production STT model and parameters. The policies (today's logic, and the engine once it lands) decide on the real results.

If a key is missing, it stops at once with "noise:lab --real needs DEEPGRAM_API_KEY …".

| run | call audio | wall time | Deepgram cost (pay-as-you-go list price, check your plan) |
|---|---|---|---|
| `--real` (3 policies) | about 24 min | about 25 min | about $0.20–0.30 |
| `--flux` | +8 min | +8 min | +about $0.10 |
| `--sarvam` | +8 min | +8 min | a few rupees |
| `--trials=2` | about half | about half | about half |

Output (in `worker/test/noise-lab/report/`, gitignored):
- `noise-lab-real.md`: the target table (false interruptions, yield within 300 ms, no reply in the pause, booking, overlap, reply latency) per policy, plus per-scenario detail.
- `calibration-real.json`: what the real STT did, as numbers only. Per STT and condition: spurious words per minute without caller speech and their confidence; caller word recall and confidence; first interim after onset; endpoint delay and how often `speech_final` (not UtteranceEnd) closed the utterance. Compare it with the offline `calibration.json`. **Please send me `calibration-real.json` and `noise-lab-real.md`**: the emulator gets refitted from them (`stt-emulator.ts`, `DEFAULT_EMU`), and the offline CI numbers then stand for the real thing.

## 1b. Synthetic noisy calls through the full call path (local)

Between the lab and real calls: synthetic caller audio (the lab's voice plus hospital babble at 5 dB, and one quiet call) is played into a **local** Worker over the Twilio stream protocol. It goes through Deepgram, Claude and Cartesia with the real turn-taking code, first on legacy, then on the engine. The business is the fictional `demo_clinic_india` set to jas_dental's voice settings. The Worker gets only the Anthropic, Deepgram and Cartesia keys, so nothing can call, text or email anyone.

```
cd worker
brew install espeak-ng ffmpeg     # once
npm run noisy-call-test           # about 6 min
```

It prints one table row per mode and call: turns, cut-offs, withdrawn replies, engine pauses / resumes / confirms, yield ms, SNR and first-audio gap (numbers only). Logs and `summary.md` go to `worker/test/noise-lab/report/calls/`. The audio plays on a fixed timeline and can't hear the agent, so its timing is approximate. The calls are backchannels about 5 s after the question, a 1.2 s pause mid-sentence, and an interruption about 5 s after the question.

## 2. Real calls in a noisy room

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

## 3. Switching a business to the turn-taking engine (operator)

The engine is off for every business (`sectors.turn_taking` NULL = legacy) until an operator switches it on. Plan: jas_dental first, after the lab and a noisy-room test pass.

1. Deploy the PR (merging to `main` runs the D1 migration `0036_turn_taking.sql`, which adds the column, NULL everywhere).
2. Before: place the noisy-room calls above and save `npm run voice:report -- --business jas_dental --days 1`.
3. Switch on: Admin site → pick the business → **⚙ Settings** → **Assistant** tab → card "Language and voice" → **Turn-taking: New engine (beta)** → Save (hard-refresh if the dropdown is missing). Or with the operator API:
   ```
   curl -X PUT "$WORKER_URL/admin/sectors/jas_dental/voice" -H "X-Admin-Key: $ADMIN_KEY" \
     -H 'Content-Type: application/json' -d '{"turn_taking":"engine"}'
   ```
   It applies to the next call; calls in progress are unaffected.
4. After: the same calls, and `voice:report` again. Per turn, `barge.engine` now holds pauses, resumes, confirmed interruptions, yield ms, line noise and SNR (numbers only).
5. Switch back at any time: the same setting to **Standard**, or `{"turn_taking":"legacy"}`.

What changes for a business on the engine: the reply pauses as soon as the caller audibly cuts in (about 0.1–0.3 s), and carries on from the last word boundary if it was only "haan" or noise. A real interruption stops the reply and gets answered. End-of-turn waits are set by one judge (questions about 0.15 s, unfinished sentences 1.2 s or more, longer on a noisy line). Speech that is too quiet to be the caller (someone beside them) no longer cuts the reply off.
