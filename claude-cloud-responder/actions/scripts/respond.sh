#!/usr/bin/env bash
set -euo pipefail

if [[ ! "$JOB_ID" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]; then
  echo "Invalid job id"
  exit 1
fi

report_fail() {
  curl --silent --max-time 20 -X POST -H "X-Bridge-Secret: $BRIDGE_SECRET" "$WORKER_URL/fail/$JOB_ID" > /dev/null || true
}

TMP_BASE="${RUNNER_TEMP:-$HOME}"
TMP="$(mktemp -d "$TMP_BASE/cc-XXXXXX")"
WS="$(mktemp -d /tmp/ws-XXXXXX)"

CODE="$(curl --silent --max-time 20 -o "$TMP/job.json" -w "%{http_code}" \
  -H "X-Bridge-Secret: $BRIDGE_SECRET" \
  "$WORKER_URL/job/$JOB_ID" || echo "000")"
if [ "$CODE" = "409" ]; then
  echo "Laptop is active, job handed over, nothing to do"
  exit 0
fi
if [ "$CODE" = "404" ]; then
  echo "Job no longer active, nothing to do"
  exit 0
fi
if [ "$CODE" != "200" ]; then
  echo "Could not fetch job: $CODE"
  report_fail
  exit 1
fi
jq -r ".prompt" "$TMP/job.json" > "$TMP/prompt.txt"
if [ ! -s "$TMP/prompt.txt" ]; then
  echo "Empty prompt"
  report_fail
  exit 1
fi

HAS_REPO=false
TURNS=2
if [ -n "${GITHUB_WORKSPACE:-}" ] && [ -d "$GITHUB_WORKSPACE/target" ]; then
  cp -a "$GITHUB_WORKSPACE/target/." "$WS/"
  rm -rf "$WS/.git"
  HAS_REPO=true
  TURNS=12
fi

jq -n '{
  permissions: {
    deny: [
      "Bash", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch", "Task",
      "Read(//proc/**)", "Read(//sys/**)", "Read(//etc/**)", "Read(//root/**)",
      "Read(//home/**)", "Read(//var/**)", "Read(//run/**)", "Read(//opt/**)", "Read(//usr/**)",
      "Read(//dev/**)", "Read(//mnt/**)", "Read(//srv/**)", "Read(~/**)"
    ]
  }
}' > "$TMP/settings.json"

run_model() {
  : > "$TMP/out.txt"
  local args=(-p "請依照標準輸入中的說明，直接寫出要發到群組的回覆內容。"
    --model "$1"
    --output-format text
    --max-turns "$TURNS"
    --settings "$TMP/settings.json")
  if [ "$HAS_REPO" = "true" ]; then
    args+=(--disallowedTools "Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch,Task")
  else
    args+=(--disallowedTools "Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch,Task,Read,Glob,Grep")
  fi
  (cd "$WS" && claude "${args[@]}" < "$TMP/prompt.txt" > "$TMP/out.txt" 2> "$TMP/err.txt")
}

USED="$PRIMARY_MODEL"
if ! run_model "$PRIMARY_MODEL" || [ ! -s "$TMP/out.txt" ]; then
  echo "Primary model failed, trying fallback"
  USED="$FALLBACK_MODEL"
  run_model "$FALLBACK_MODEL" || true
fi
if [ ! -s "$TMP/out.txt" ]; then
  echo "Both models failed"
  tail -c 300 "$TMP/err.txt" | grep -v -i "token" || true
  report_fail
  exit 1
fi

echo "Model output: $(wc -c < "$TMP/out.txt") bytes"
head -c 200 "$TMP/out.txt" | sed -E "s/sk-ant-[A-Za-z0-9_-]+/[REDACTED]/g; s/gh[pousr]_[A-Za-z0-9]+/[REDACTED]/g; s/github_pat_[A-Za-z0-9_]+/[REDACTED]/g" || true
echo
if [ -s "$TMP/err.txt" ]; then
  echo "Model stderr (tail):"
  tail -c 300 "$TMP/err.txt" | sed -E "s/sk-ant-[A-Za-z0-9_-]+/[REDACTED]/g" || true
  echo
fi

jq -n --rawfile text "$TMP/out.txt" --arg model "$USED" "{text: \$text, model: \$model}" > "$TMP/result.json"

for i in 1 2 3; do
  CODE="$(curl --silent --max-time 20 -o "$TMP/post.txt" -w "%{http_code}" -X POST \
    -H "X-Bridge-Secret: $BRIDGE_SECRET" \
    -H "Content-Type: application/json" \
    --data-binary @"$TMP/result.json" \
    "$WORKER_URL/result/$JOB_ID" || echo "000")"
  if [ "$CODE" = "200" ]; then
    echo "Reply delivered with $USED"
    exit 0
  fi
  echo "Result post failed: $CODE $(head -c 200 "$TMP/post.txt" 2>/dev/null)"
  sleep 5
done
echo "Could not deliver result"
report_fail
exit 1
