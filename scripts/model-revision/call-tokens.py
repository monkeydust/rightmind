#!/usr/bin/env python3
"""Per-call token numbers for the given jobs, for sizing output budgets.

Prints one tab-separated row per model call: job, strategy, tier, role, model,
round, phase, prompt and completion tokens, response and reasoning lengths,
duration and cost. Numbers only: no prompt, response, reasoning or challenge
text ever leaves the database.

Run on the host against a BACKUP, never the live file:

  python3 -I scripts/model-revision/call-tokens.py \\
      /root/backups/rightmind/production-<stamp>.db <job-id> [<job-id> ...] > tokens.tsv

A job id may be the first 8 characters. The children of an All Angles job are
included with it. The database is opened read-only.

Reading the numbers:
- A call that searched the web reports the SUM of its steps, so completion
  tokens above max_tokens are normal.
- A call that was retried stores the sum of both attempts and the second reply.
- Thinking tokens are not stored. They are in the app log:
  docker logs rightmind_app_1 2>&1 | grep '\\[callModel\\]'
"""
import sqlite3
import sys


def main():
    if len(sys.argv) < 3:
        raise SystemExit(__doc__)
    db = sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True)

    job_ids = []
    for ref in sys.argv[2:]:
        found = [r[0] for r in db.execute("select id from AdvisorJob where id = ? or id like ?", (ref, ref + "%"))]
        if len(found) != 1:
            raise SystemExit(f"{ref}: matches {len(found)} jobs, expected 1")
        job_ids.append(found[0])

    marks = ",".join("?" * len(job_ids))
    rows = db.execute(
        f"""
        select substr(j.id, 1, 8), j.strategyId, j.modelTier, r.agentRole, r.agentModel,
               r.round, coalesce(r.phase, ''), r.promptTokens, r.completionTokens,
               length(r.response), coalesce(length(r.reasoning), 0),
               r.durationMs, round(r.costUsd, 4)
        from AgentResponse r join AdvisorJob j on j.id = r.jobId
        where j.id in ({marks}) or j.parentJobId in ({marks})
        order by j.createdAt, j.id, r.createdAt
        """,
        job_ids + job_ids,
    ).fetchall()

    print("job\tstrategy\ttier\trole\tmodel\tround\tphase\tprompt_tok\tcompletion_tok"
          "\tresponse_chars\treasoning_chars\tduration_ms\tcost_usd")
    for row in rows:
        print("\t".join(str(v) for v in row))
    print(f"# {len(rows)} rows from {len(job_ids)} jobs", file=sys.stderr)


if __name__ == "__main__":
    sys.exit(main())
