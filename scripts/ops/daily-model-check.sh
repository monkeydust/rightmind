#!/bin/bash
# Daily check that every pinned model is still served on OpenRouter.
#
# Runs `node scripts/check-models.mjs` inside the app container (free: no API
# key, no completion call), appends one dated line to the log, and emails the
# owner when a model is dead. It changes nothing: no pin, no deploy.
#
# It also counts the seats dropped from panels in the last 24 hours, from the
# app log (`[callModel] <model>: seat dropped (<role>, job <id>): <reason>`).
# One dropped seat is logged only. A model that dropped 2 or more seats, or
# dropped seats in 2 or more different jobs, gets its own email: such a model
# is failing in production while every job still finishes.
#
#   exit 0  all served             -> log
#   exit 1  a pinned model is dead -> log and email
#   exit 2  warnings only          -> log
#   exit 3  could not check        -> log; email from the 3rd day running, daily until it works
#
# Cron (UTC). Not installed as of 2026-11-29 (the owner declined); run by hand until it is:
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
#   SEAT_LOG_FIXTURE=<file>         use this file as the last 24 hours of app log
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

# ── 3. Seats dropped from panels in the last 24 hours ────────────────────────
# DROPPED is "model=seats/jobs" per model, or "unknown" when the log could not be read.
if [ -n "${SEAT_LOG_FIXTURE:-}" ]; then
  SEATLOG=$(cat "$SEAT_LOG_FIXTURE"); SEATLOG_OK=$?
elif [ "${MODEL_CHECK_LOCAL:-}" = "1" ]; then
  SEATLOG=""; SEATLOG_OK=0
else
  SEATLOG=$(docker logs --since 24h "$CONTAINER" 2>&1); SEATLOG_OK=$?
fi
# One line per model: "<model> <seats> <jobs>". Only the model and the job ID are read from a line.
SEATS=$(printf '%s\n' "$SEATLOG" | awk '
  {
    at = index($0, "[callModel] "); if (!at) next
    rest = substr($0, at + 12)
    mark = index(rest, ": seat dropped ("); if (!mark) next
    model = substr(rest, 1, mark - 1); if (model == "" || model ~ /[ \t]/) next
    rest = substr(rest, mark)
    # The first ", job <id>): " after the role. A role may hold brackets; a reason may hold anything.
    if (!match(rest, /, job [A-Za-z0-9_-]+\): /)) next
    job = substr(rest, RSTART + 6, RLENGTH - 9)
    seats[model]++
    if (!((model, job) in seen)) { seen[model, job] = 1; jobs[model]++ }
  }
  END { for (m in seats) print m, seats[m], jobs[m] }' | sort)
if [ "$SEATLOG_OK" -ne 0 ]; then DROPPED="unknown"
else DROPPED=$(printf '%s\n' "$SEATS" | awk 'NF == 3 { printf "%s%s=%s/%s", sep, $1, $2, $3; sep = " " }'); fi
FAILING=$(printf '%s\n' "$SEATS" | awk 'NF == 3 && ($2 >= 2 || $3 >= 2)')

SEAT_SUBJECT=""
if [ -n "$FAILING" ]; then
  COUNT=$(printf '%s\n' "$FAILING" | grep -c .)
  if [ "$COUNT" -eq 1 ]; then
    SEAT_SUBJECT="RightMind: model $(printf '%s' "$FAILING" | awk '{ print $1 }') dropped $(printf '%s' "$FAILING" | awk '{ print $2 }') panel seats in 24 hours"
  else SEAT_SUBJECT="RightMind: $COUNT models dropped panel seats in 24 hours"; fi
fi

# ── 4. Email, if any ─────────────────────────────────────────────────────────
MAIL="no email"
send() { # send <subject>   (body on stdin) ; prints the sender's last line
  local out
  out=$(run_node scripts/ops/send-alert.mjs "$1" 2>&1 | tail -1 | cut -c1-200)
  printf '%s' "${out:-[send-alert] produced no output}"
}
if [ -n "$SUBJECT" ]; then
  BODY=$(printf '%s\n\n%s\n\n%s\n\n%s\n' \
    "The daily RightMind model check of $TODAY (UTC) reported:" \
    "$OUTPUT" \
    "No action taken. Nothing was changed or deployed. A dead model fails every job that uses it until its pin is replaced: see \"A dead model\" in .claude/skills/rightmind-model-revision/SKILL.md." \
    "Log: $LOG")
  MAIL=$(printf '%s' "$BODY" | send "$SUBJECT")
fi
if [ -n "$SEAT_SUBJECT" ]; then
  BODY=$(printf '%s\n\n%s\n\n%s\n\n%s\n\n%s\n' \
    "In the 24 hours to $NOW, these models were dropped from Consensus Board or Round Table panels:" \
    "$(printf '%s\n' "$FAILING" | awk '{ printf "  %s: %s seats in %s job%s\n", $1, $2, $3, ($3 == 1 ? "" : "s") }')" \
    "Each of those jobs finished one advisor short and says so at the top of its report. A model that keeps dropping seats is failing while jobs still succeed, so nothing else will report it." \
    "No action taken. Nothing was changed or deployed. The reason for each drop is in the app log: docker logs --since 24h $CONTAINER 2>&1 | grep 'seat dropped'. To replace the model, see .claude/skills/rightmind-model-revision/SKILL.md." \
    "Log: $LOG")
  SEAT_MAIL=$(printf '%s' "$BODY" | send "$SEAT_SUBJECT")
  if [ "$MAIL" = "no email" ]; then MAIL="$SEAT_MAIL"; else MAIL="$MAIL; seats: $SEAT_MAIL"; fi
fi

# ── 5. Log: one line per run ─────────────────────────────────────────────────
printf '%s exit=%s\t%s\tdead=[%s]\tdropped=[%s]\t%s\n' "$NOW" "$CODE" "$SUMMARY" "$DEAD" "$DROPPED" "$MAIL" >> "$LOG"
tail -1 "$LOG"
exit 0
