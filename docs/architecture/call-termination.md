# Call termination

When Avery ends a call, the phone line must actually drop. Closing the media stream normally does
that, but it relies on the carrier following the close. `CallTerminator`
(`worker/src/telephony/terminator.ts`) checks, and hangs up through the carrier's API if needed.

## How a call ends

| Trigger | End reason |
|---|---|
| Assistant says goodbye | `agent_hangup` |
| Silence, maximum duration, or no audio from the carrier | `silence`, `max_duration`, `dead_media` |
| Transfer to staff | `transfer` |
| Caller hangs up (carrier sends `stop` or closes the socket) | `caller_hangup` |

For the triggers on our side, the relay writes the call records once and closes the media stream.
What the carrier does next:

- **Twilio:** `/twilio/inbound` returns `<Connect><Stream/></Connect>` followed by a `<Redirect>` to
  `/twilio/after-stream`, which returns `<Hangup/>`, or `<Dial>` for a transfer.
- **Plivo:** `<Stream keepCallAlive="true">`, then a `<Redirect>` to `/plivo/after-stream`, with the
  same two answers.
- **Exotel:** the flow in Exotel's dashboard decides. Voicebot → Passthru (`/exotel/after-stream`);
  200 → Connect applet, 302 → Hangup applet. If the flow is wired wrongly, nothing ends the call.

## Verify, then hang up

1. Every end, a caller hang-up included, is checked. The first end request is stored in Durable Object storage. Later requests do nothing.
2. After 5 s (`VOICE_HANGUP_VERIFY_MS`) an alarm checks for the carrier's own end-of-call callback
   (Twilio `/twilio/status`, Plivo `/plivo/hangup`). If it arrived, the hang-up is confirmed.
3. Otherwise it reads the call's status from the carrier. Ended → confirmed.
4. Still live on Twilio or Plivo → one REST hang-up, checked again 3 s later.
5. Still live after that, unreadable status, or a live Exotel call → `call.hangup_unconfirmed`, logged
   as an error. We know of no Exotel API to hang up a live call.

A live transfer is never cut: the staff leg is the call. State survives a Durable Object eviction,
and the same alarm serves as the maximum-duration backstop. Without the carrier's API credentials the
status can't be read, so the hang-up is logged as unconfirmed.

## What is recorded

`call_outcomes` (migration 0034) stores `hangup_method` (`callback`, `status_poll`, `rest` or
`unconfirmed`), `hangup_confirm_ms`, `carrier_ended_at` and `carrier_duration_seconds`. The operator's
call view shows our duration next to the carrier's. This is for comparison only: billing uses our own.

Log events, in order: `call.hangup_requested`, `call.after_stream`, `call.hangup_status`,
`call.hangup_rest` (only if needed), then `call.hangup_confirmed` or `call.hangup_unconfirmed`.

## Live test

Use your own phone.

1. **Twilio:** set the number's "Call status changes" URL to `https://<worker>/twilio/status` (POST).
   Nothing in the code sets it. Without it, Avery falls back to reading the status.
   **Exotel:** check the flow: Voicebot → Passthru; 200 → Connect, otherwise → Hangup; nothing after Hangup.
2. Call and stay silent. You should hear "Are you still there?", then a goodbye, then the line drops.
3. In the carrier's call log, the call ends at the goodbye.
4. In the Worker logs (`npx wrangler tail`), `call.hangup_confirmed` shows `by=callback` or
   `by=status_poll`. `by=rest` means closing the stream did not end the call and the fallback did.
5. Repeat by saying goodbye, and by hanging up yourself (expect `caller_hangup` and no `call.hangup_rest`).

Any `call.hangup_unconfirmed` means the line may still be up: check the carrier's console.

## Tests

- Unit: `worker/test/terminator.test.ts`.
- e2e: a carrier that ignores the close gets exactly one REST hang-up (Twilio, Plivo); well-behaved
  carriers, caller hang-ups and Exotel get none.
- Not tested: real carrier API responses, and the full path after a Durable Object eviction.
