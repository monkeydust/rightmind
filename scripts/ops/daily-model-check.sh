#!/bin/bash
# Daily check that every pinned model is still served on OpenRouter.
#
# Runs `node scripts/check-models.mjs` inside the app container (free: no API
# key, no completion call), appends one dated line to the log, and emails the
# owner when a model is dead. It changes nothing: no pin, no deploy.
#
#   exit 0  all served             -> log
#   exit 1  a pinned model is dead -> log and email
#   exit 2  warnings only          -> log
#   exit 3  could not check        -> log; email from the 3rd day running, daily until it works
#
# Cron (UTC), installed by RELEASE:
#   0 6 * * *  OPS_ALERT_EMAIL=<owner's address> /opt/rightmind/scripts/ops/daily-model-check.sh
#
# The email goes out through scripts/ops/send-alert.mjs inside the container,
# with the Resend key the container already has. This script never reads or
# prints a key. With no key or no OPS_ALERT_EMAIL nothing is sent.
#
# For tests (see scripts/ops/test-daily-model-check.sh):
#   MODEL_CHECK_FIXTURE=<file>      use this file as the check's output
#   MODEL_CHECK_FIXTURE_EXIT=<n>    and this as its exit code
#   MODEL_CHECK_LOCAL=1             run node here, not through `docker exec`
#   MODEL_CHECK_LOG=<file>          log somewhere else
set -uo pipefail

CONTAINER=${RIGHTMIND_CONTAINER:-rightmind_app_1}
LOG=${MODEL_CHECK_LOG:-/root/reports/model-check.log}
TODAY=$(date -u +%Y-%m-%d)
NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)

mkdir -p "$(dirname "$LOG")"

# Run a node script of the repo: in the app container, or here when testing.
run_node() {
  if [ "${MODEL_CHECK_LOCAL:-}" = "1" ]; then
    (cd "$(dirname "$0")/../.." && node "$@")
  else
    # -i so a body can be piped in. Only the recipient is passed; the key is already in the container.
    docker exec -i -e OPS_ALERT_EMAIL="${OPS_ALERT_EMAIL:-}" "$CONTAINER" node "$@"
  fi
}

# ── 1. The check ─────────────────────────────────────────────────────────────
if [ -n "${MODEL_CHECK_FIXTURE:-}" ]; then
  OUTPUT=$(cat "$MODEL_CHECK_FIXTURE")
  CODE=${MODEL_CHECK_FIXTURE_EXIT:-0}
else
  OUTPUT=$(run_node scripts/check-models.mjs 2>&1 </dev/null)
  CODE=$?
  # Anything but the script's own four codes means it did not run (container down, docker error).
  case "$CODE" in 0|1|2|3) ;; *) OUTPUT="could not run the check (exit $CODE): $(printf '%s' "$OUTPUT" | tail -1)"; CODE=3 ;; esac
fi

DEAD=$(printf '%s\n' "$OUTPUT" | awk '$1 == "DEAD" { print $2 }' | paste -sd' ' -)
SUMMARY=$(printf '%s\n' "$OUTPUT" | grep -E '^[0-9]+ models: ' | tail -1)
[ -n "$SUMMARY" ] || SUMMARY=$(printf '%s\n' "$OUTPUT" | tail -1 | cut -c1-200)

# ── 2. Decide whether to email ───────────────────────────────────────────────
SUBJECT=""
case "$CODE" in
  1)
    COUNT=$(printf '%s\n' $DEAD | grep -c .)
    if [ "$COUNT" -eq 1 ]; then SUBJECT="RightMind: model $DEAD is no longer served"
    else SUBJECT="RightMind: $COUNT models are no longer served ($(printf '%s' "$DEAD" | sed 's/ /, /g'))"; fi
    ;;
  3)
    # Third day running: the two most recent earlier days in the log were also exit 3.
    PRIOR=$(grep -E '^[0-9]{4}-[0-9]{2}-[0-9]{2}T' "$LOG" 2>/dev/null | grep -v "^$TODAY" | awk '{ day = substr($1, 1, 10); code[day] = $2 } END { for (d in code) print d, code[d] }' | sort | tail -2 | grep -c ' exit=3$')
    if [ "$PRIOR" -eq 2 ]; then SUBJECT="RightMind: the model check has not been able to run for 3 days"; fi
    ;;
esac

# ── 3. Email, if any ─────────────────────────────────────────────────────────
MAIL="no email"
if [ -n "$SUBJECT" ]; then
  BODY=$(printf '%s\n\n%s\n\n%s\n\n%s\n' \
    "The daily RightMind model check of $TODAY (UTC) reported:" \
    "$OUTPUT" \
    "No action taken. Nothing was changed or deployed. A dead model fails every job that uses it until its pin is replaced: see \"A dead model\" in .claude/skills/rightmind-model-revision/SKILL.md." \
    "Log: $LOG")
  MAIL=$(printf '%s' "$BODY" | run_node scripts/ops/send-alert.mjs "$SUBJECT" 2>&1 | tail -1 | cut -c1-200)
  [ -n "$MAIL" ] || MAIL="[send-alert] produced no output"
fi

# ── 4. Log: one line per run ─────────────────────────────────────────────────
printf '%s exit=%s\t%s\tdead=[%s]\t%s\n' "$NOW" "$CODE" "$SUMMARY" "$DEAD" "$MAIL" >> "$LOG"
tail -1 "$LOG"
exit 0
