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

run() { # run <log> <fixture> <exit> ; prints the log line written
  MODEL_CHECK_LOG="$1" MODEL_CHECK_FIXTURE="scripts/ops/fixtures/$2" MODEL_CHECK_FIXTURE_EXIT="$3" \
    bash scripts/ops/daily-model-check.sh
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

rm -r "$T"
if [ "$FAILED" -eq 0 ]; then echo "ALL PASSED"; else echo "SOME FAILED"; fi
exit "$FAILED"
