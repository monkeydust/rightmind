#!/bin/bash
# Tests for daily-model-check.sh. No network, no email, no docker: the check's
# output comes from fixtures and the sender runs here with no Resend key.
#
# Needs bash and node. On the host (which has no node), run it in a container:
#   docker run --rm --memory=1500m -v "$PWD":/app:ro -w /app node:20-bookworm bash scripts/ops/test-daily-model-check.sh
set -uo pipefail
cd "$(dirname "$0")/../.."
T=$(mktemp -d)
FAILED=0
export MODEL_CHECK_LOCAL=1
unset AUTH_RESEND_KEY OPS_ALERT_EMAIL

run() { # run <log> <fixture> <exit> [seat log fixture] ; prints the log line written
  MODEL_CHECK_LOG="$1" MODEL_CHECK_FIXTURE="scripts/ops/fixtures/$2" MODEL_CHECK_FIXTURE_EXIT="$3" \
    SEAT_LOG_FIXTURE="${4:+scripts/ops/fixtures/$4}" bash scripts/ops/daily-model-check.sh
}
expect() { # expect <name> <text> <pattern>
  if printf '%s' "$2" | grep -q -E -- "$3"; then echo "ok   $1"; else echo "FAIL $1"; echo "     wanted: $3"; echo "     got:    $2"; FAILED=1; fi
}
refuse() { # refuse <name> <text> <pattern>
  if printf '%s' "$2" | grep -q -E -- "$3"; then echo "FAIL $1"; echo "     must not contain: $3"; echo "     got: $2"; FAILED=1; else echo "ok   $1"; fi
}
days_ago() { date -u -d "$1 days ago" +%Y-%m-%dT06:00:00Z; }

# 1. A dead model with no Resend key: logged, an email is attempted, nothing is sent.
LINE=$(run "$T/a.log" check-dead.txt 1)
expect "dead model: logged as exit 1"            "$LINE" ' exit=1	'
expect "dead model: the dead ID is named"        "$LINE" 'dead=\[lab/gone-model-1\]'
expect "dead model: the summary line is kept"    "$LINE" '14 models: 12 ok, 1 warn, 1 dead'
expect "dead model, no key: nothing is sent"     "$LINE" 'not sent: no Resend key'

# 2. A key but no recipient: still nothing sent, and the key is never printed.
LINE=$(AUTH_RESEND_KEY=re_test_DO_NOT_PRINT run "$T/b.log" check-dead.txt 1)
expect "no recipient: nothing is sent"           "$LINE" 'not sent: no recipient'
refuse "the key is never printed"                "$LINE$(cat "$T/b.log")" 're_test_DO_NOT_PRINT'

# 3. All served, and warnings only: logged, no email.
LINE=$(run "$T/c.log" check-dead.txt 0)
expect "exit 0: no email"                        "$LINE" 'exit=0	.*	no email$'
LINE=$(run "$T/c.log" check-dead.txt 2)
expect "exit 2 (warnings): no email"             "$LINE" 'exit=2	.*	no email$'
expect "one line per run"                        "$(wc -l < "$T/c.log")" '^2$'

# 4. Could not check: quiet on days 1 and 2, an email is attempted on day 3.
LINE=$(run "$T/d.log" check-unreachable.txt 3)
expect "unreachable, day 1: no email"            "$LINE" 'exit=3	.*	no email$'
printf '%s exit=3\tx\tdead=[]\tno email\n' "$(days_ago 1)" > "$T/e.log"
LINE=$(run "$T/e.log" check-unreachable.txt 3)
expect "unreachable, day 2: no email"            "$LINE" 'exit=3	.*	no email$'
printf '%s exit=3\tx\tdead=[]\tno email\n%s exit=3\tx\tdead=[]\tno email\n' "$(days_ago 2)" "$(days_ago 1)" > "$T/f.log"
LINE=$(run "$T/f.log" check-unreachable.txt 3)
expect "unreachable, day 3: an email is attempted" "$LINE" 'not sent: no Resend key'
printf '%s exit=3\tx\tdead=[]\tno email\n%s exit=0\tx\tdead=[]\tno email\n' "$(days_ago 2)" "$(days_ago 1)" > "$T/g.log"
LINE=$(run "$T/g.log" check-unreachable.txt 3)
expect "a good day in between resets the count"  "$LINE" 'exit=3	.*	no email$'

# 5. The script itself always exits 0, so cron does not mail on a dead model twice.
MODEL_CHECK_LOG="$T/h.log" MODEL_CHECK_FIXTURE=scripts/ops/fixtures/check-dead.txt MODEL_CHECK_FIXTURE_EXIT=1 bash scripts/ops/daily-model-check.sh >/dev/null
expect "the script exits 0 whatever the check found" "$?" '^0$'

# 6. Seats dropped from panels: one is logged only; two seats, or two jobs, email.
LINE=$(run "$T/i.log" check-dead.txt 0 seats-none.txt)
expect "no dropped seat: empty count, no email"  "$LINE" 'dropped=\[\]	no email$'
LINE=$(run "$T/i.log" check-dead.txt 0 seats-one.txt)
expect "one dropped seat: counted"               "$LINE" 'dropped=\[lab/model-a=1/1\]'
expect "one dropped seat: no email"              "$LINE" '	no email$'
LINE=$(run "$T/i.log" check-dead.txt 0 seats-two-jobs.txt)
expect "two jobs: counted per model as seats/jobs" "$LINE" 'dropped=\[lab/model-a=2/2 lab/model-b=1/1\]'
expect "two jobs: an email is attempted"         "$LINE" 'not sent: no Resend key'
LINE=$(run "$T/i.log" check-dead.txt 0 seats-two-in-one-job.txt)
expect "two seats in one job: counted"           "$LINE" 'dropped=\[lab/model-a=2/1\]'
expect "two seats in one job: an email is attempted" "$LINE" 'not sent: no Resend key'
LINE=$(run "$T/i.log" check-dead.txt 0 seats-two-models.txt)
expect "a reason with brackets does not break the count" "$LINE" 'dropped=\[lab/model-a=2/2 lab/model-b=2/2\]'

# 7. A dead model and dropped seats on the same day: two emails, one log line.
LINE=$(run "$T/j.log" check-dead.txt 1 seats-two-jobs.txt)
expect "dead and dropped: both emails are attempted" "$LINE" 'not sent: no Resend key.*; seats: .*not sent: no Resend key'
expect "dead and dropped: one line"              "$(wc -l < "$T/j.log")" '^1$'

# 8. What the email says. A stand-in for node records the subject and the body.
mkdir "$T/bin"
printf '#!/bin/bash\n{ echo "SUBJECT: $2"; cat; } >> "%s"\necho "[send-alert] recorded"\n' "$T/sent.txt" > "$T/bin/node"
chmod +x "$T/bin/node"
LINE=$(PATH="$T/bin:$PATH" run "$T/l.log" check-dead.txt 0 seats-two-jobs.txt)
SENT=$(cat "$T/sent.txt")
expect "one model: the subject names it and its count" "$SENT" '^SUBJECT: RightMind: model lab/model-a dropped 2 panel seats in 24 hours$'
expect "the body gives seats and jobs"           "$SENT" 'lab/model-a: 2 seats in 2 jobs'
refuse "a model below the limit is not in the email" "$SENT" 'lab/model-b'
expect "the body says nothing was done"          "$SENT" 'No action taken'
refuse "the body carries no reason text from the log" "$SENT" 'upstream error'
: > "$T/sent.txt"
LINE=$(PATH="$T/bin:$PATH" run "$T/l.log" check-dead.txt 0 seats-two-models.txt)
expect "two models: the subject counts them"     "$(cat "$T/sent.txt")" '^SUBJECT: RightMind: 2 models dropped panel seats in 24 hours$'
: > "$T/sent.txt"
LINE=$(PATH="$T/bin:$PATH" run "$T/l.log" check-dead.txt 0 seats-one.txt)
expect "one seat: nothing is handed to the sender" "$(wc -c < "$T/sent.txt")" '^0$'

LINE=$(AUTH_RESEND_KEY=re_test_DO_NOT_PRINT run "$T/k.log" check-dead.txt 0 seats-two-jobs.txt)
expect "dropped, no recipient: nothing is sent"  "$LINE" 'not sent: no recipient'
refuse "dropped: the key is never printed"       "$LINE$(cat "$T/k.log")" 're_test_DO_NOT_PRINT'

rm -r "$T"
if [ "$FAILED" -eq 0 ]; then echo "ALL PASSED"; else echo "SOME FAILED"; fi
exit "$FAILED"
