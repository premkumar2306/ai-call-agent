#!/usr/bin/env bash
# Synthetic noisy test calls through the full local call path (Twilio protocol → Deepgram → Claude →
# Cartesia, turn-taking legacy vs engine), on a local Worker with a local, fictional clinic
# (seeds/demo_clinic_india.sql) set to jas_dental's voice settings. Nothing leaves this machine except
# requests to Anthropic, Deepgram and Cartesia: the Worker gets only those three keys, no carrier,
# WhatsApp or email keys, and the clinic has no phone, so a transfer only takes a message.
#
#   cd worker && npm run noisy-call-test           # about 6 min, a few cents of API use
#
# Needs: Node 22.12+, espeak-ng and ffmpeg (brew install espeak-ng ffmpeg), and ANTHROPIC_API_KEY,
# DEEPGRAM_API_KEY, CARTESIA_API_KEY in worker/.dev.vars or the repo-root .env.
# Prints per-turn numbers only (no words). Logs: test/noise-lab/report/calls/.
set -euo pipefail
cd "$(dirname "$0")/.."

BUSINESS=demo_clinic_india
PORT=${PORT:-8799}
STATE=.wrangler/noisy-call-test
OUT=test/noise-lab/report/calls
WAVS=test/noise-lab/report/wavs
CALLS=(quiet-booking babble-booking babble-backchannel babble-pause babble-interrupt)

for bin in espeak-ng ffmpeg node; do command -v "$bin" >/dev/null || { echo "noisy-call-test: needs $bin (brew install $bin)"; exit 1; }; done

key() {   # key NAME: from worker/.dev.vars, then the repo-root .env
  local v
  v=$( (grep -h "^$1=" .dev.vars ../.env 2>/dev/null || true) | head -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//')
  [ -n "$v" ] || { echo "noisy-call-test: $1 missing (worker/.dev.vars or the repo-root .env)" >&2; exit 1; }
  printf '%s' "$v"
}
ENVF=$(mktemp)
trap 'rm -f "$ENVF"; [ -n "${DEV_PID:-}" ] && kill "$DEV_PID" 2>/dev/null || true' EXIT
{
  echo "NODE_ENV=development"
  echo "TOKEN_SECRET=$(openssl rand -hex 16)"
  echo "CUSTOMER_HASH_SALT=$(openssl rand -hex 16)"
  echo "ADMIN_SECRET=$(openssl rand -hex 16)"
  echo "ANTHROPIC_API_KEY=$(key ANTHROPIC_API_KEY)"
  echo "DEEPGRAM_API_KEY=$(key DEEPGRAM_API_KEY)"
  echo "CARTESIA_API_KEY=$(key CARTESIA_API_KEY)"
} > "$ENVF"

echo "── 1/4 test audio (synthetic voice + hospital babble)"
npm run --silent noise:lab -- --wavs >/dev/null
mkdir -p "$OUT"; rm -f "$OUT"/*

echo "── 2/4 local database ($STATE, separate from your usual local state)"
rm -rf "$STATE"
d1() { npx wrangler d1 execute DB --local --persist-to "$STATE" "$@" >/dev/null; }
d1 --file=schema.sql
npx wrangler d1 migrations apply DB --local --persist-to "$STATE" >/dev/null
d1 --file=seeds/demo_clinic_india.sql
# jas_dental's voice settings in production (2026-12-05).
d1 --command="UPDATE sectors SET voice_language='en', stt_provider='deepgram', tts_provider='cartesia', speaking_rate='slow', interruption_sensitivity='low', endpointing='patient', noise_cancellation=1 WHERE key='$BUSINESS'"

echo "── 3/4 local Worker on :$PORT"
npx wrangler dev --local --port "$PORT" --persist-to "$STATE" --env-file "$ENVF" > "$OUT/wrangler.log" 2>&1 &
DEV_PID=$!
for _ in $(seq 60); do curl -s -o /dev/null "http://localhost:$PORT/" && break; sleep 1; done
curl -s -o /dev/null "http://localhost:$PORT/" || { echo "the local Worker did not start: see $OUT/wrangler.log"; exit 1; }

echo "── 4/4 calls"
for mode in legacy engine; do
  d1 --command="UPDATE sectors SET turn_taking='$mode' WHERE key='$BUSINESS'"
  for c in "${CALLS[@]}"; do
    printf '   %-7s %-20s' "$mode" "$c"
    CALL_SID="CA-noise-$mode-$c" BUSINESS_TYPE=$BUSINESS RELAY_URL="ws://localhost:$PORT/twilio/stream?businessType=$BUSINESS" \
      node scripts/simulate-call.mjs "$WAVS/$c.wav" > "$OUT/$mode-$c.log" 2>&1 || true
    echo "clears $(grep -c 'clear (barge-in' "$OUT/$mode-$c.log" || true)"
    sleep 3   # let the call record be written
  done
done
rm -f scripts/received-*.ul

npx wrangler d1 execute DB --local --persist-to "$STATE" --json \
  --command="SELECT call_sid, turn_n, end_signal, t_speech_end, t_final, t_first_sent, barge FROM call_turn_metrics WHERE call_sid LIKE 'CA-noise-%' ORDER BY call_sid, turn_n" \
  > "$OUT/turns.json"
node scripts/noisy-call-summary.mjs "$OUT/turns.json" | tee "$OUT/summary.md"
echo
echo "Send the summary above (numbers only). Logs: $OUT/"
