#!/usr/bin/env bash
set -euo pipefail
source "$HATCH_HOOK_RUNTIME"

STATE_DIR="$HOME/hooks/state"
STATE_FILE="$STATE_DIR/muse-gate-state.json"
ENDPOINT_FILE="$STATE_DIR/muse-gate-endpoint.txt"
HOOK_FILE="$STATE_DIR/muse-gate-hook.json"
STALE_MS=2700000
RETRY_MS=900000
NOW_MS=$(( $(date +%s) * 1000 ))

GATE_URL=""
if [ -f "$ENDPOINT_FILE" ]; then
  GATE_URL="$(tr -d ' \t\r\n' < "$ENDPOINT_FILE")"
fi
case "$GATE_URL" in
  https://*) ;;
  *)
    silent "gate_not_configured" '{"pending":0}'
    exit 0
    ;;
esac

LAST_SIG=""
if [ -f "$STATE_FILE" ]; then
  LAST_SIG="$(jq -r '.last_done_sig // ""' "$STATE_FILE" 2>/dev/null || echo "")"
fi

if [ -f "$HOOK_FILE" ]; then
  LAST_OK="$(jq -r '.last_ok_ms // 0' "$HOOK_FILE" 2>/dev/null || echo 0)"
  LAST_WAKE="$(jq -r '.last_wake_ms // 0' "$HOOK_FILE" 2>/dev/null || echo 0)"
  LAST_WAKE_SIG="$(jq -r '.last_wake_sig // ""' "$HOOK_FILE" 2>/dev/null || echo "")"
else
  LAST_OK="$NOW_MS"
  LAST_WAKE=0
  LAST_WAKE_SIG=""
fi
[[ "$LAST_OK" =~ ^[0-9]+$ ]] || LAST_OK="$NOW_MS"
[[ "$LAST_WAKE" =~ ^[0-9]+$ ]] || LAST_WAKE=0

save_hook() {
  jq -n -c --argjson ok "$LAST_OK" --argjson wake "$LAST_WAKE" --arg sig "$LAST_WAKE_SIG" \
    '{last_ok_ms:$ok,last_wake_ms:$wake,last_wake_sig:$sig}' > "$HOOK_FILE.tmp"
  mv "$HOOK_FILE.tmp" "$HOOK_FILE"
}

do_wake() {
  LAST_WAKE="$NOW_MS"
  save_hook
  wake "$1" "$2"
  exit 0
}

do_silent() {
  save_hook
  silent "$1" "$2"
  exit 0
}

BODY="$(curl --fail --silent --max-time 10 -A "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36" "$GATE_URL" 2>/dev/null || echo "")"
if [ -z "$BODY" ] || ! echo "$BODY" | jq -e '(.pending|type=="number") and (.backlog|type=="number") and (.checked_at|type=="number")' >/dev/null 2>&1; then
  DOWN_MS=$((NOW_MS - LAST_OK))
  log "observation" "$(jq -n -c --argjson d "$DOWN_MS" '{gate:"unreachable",down_ms:$d}')"
  if [ "$DOWN_MS" -gt "$STALE_MS" ] && [ $((NOW_MS - LAST_WAKE)) -gt "$STALE_MS" ]; then
    do_wake "gate_unreachable" "$(jq -n -c --argjson d "$DOWN_MS" '{pending:-1,down_ms:$d}')"
  fi
  do_silent "gate_unreachable_waiting" "$(jq -n -c --argjson d "$DOWN_MS" '{down_ms:$d}')"
fi

LAST_OK="$NOW_MS"
PENDING="$(echo "$BODY" | jq -r '.pending | floor')"
BACKLOG="$(echo "$BODY" | jq -r '.backlog | floor')"
SIG="$(echo "$BODY" | jq -r '.sig // "" | tostring')"
CHECKED_AT="$(echo "$BODY" | jq -r '.checked_at | floor')"
AGE_MS=$((NOW_MS - CHECKED_AT))

log "observation" "$(jq -n -c --argjson p "$PENDING" --argjson b "$BACKLOG" --arg s "$SIG" --argjson a "$AGE_MS" '{pending:$p,backlog:$b,sig:$s,age_ms:$a}')"

if [ "$PENDING" -gt 0 ] && [ "$SIG" != "$LAST_SIG" ]; then
  if [ "$SIG" != "$LAST_WAKE_SIG" ] || [ $((NOW_MS - LAST_WAKE)) -ge "$RETRY_MS" ]; then
    LAST_WAKE_SIG="$SIG"
    do_wake "muse_mentioned" "$(jq -n -c --argjson p "$PENDING" --arg s "$SIG" '{pending:$p,sig:$s}')"
  fi
fi

if [ "$BACKLOG" -ge 15 ] && [ "$CHECKED_AT" -gt "$LAST_WAKE" ]; then
  do_wake "inbox_backlog" "$(jq -n -c --argjson b "$BACKLOG" '{backlog:$b}')"
fi

if [ "$AGE_MS" -gt "$STALE_MS" ] && [ $((NOW_MS - LAST_WAKE)) -gt "$STALE_MS" ]; then
  do_wake "gate_stale" "$(jq -n -c --argjson a "$AGE_MS" '{age_ms:$a}')"
fi

do_silent "no_muse_mention" "$(jq -n -c --argjson p "$PENDING" --argjson b "$BACKLOG" '{pending:$p,backlog:$b}')"
