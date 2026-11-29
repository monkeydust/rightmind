#!/usr/bin/env python3
"""Export one benchmark job's report for a model-revision comparison.

Writes  <out-dir>/<setup>-<tier>-<strategy>-<jobid8>.md  holding a header (job,
cost, a per-role table of numbers) and, under "## Final report", the report.

It refuses any job whose challenge is not, exactly, one of the files in
benchmarks/. That is the guard that keeps real users' jobs out of an export:
do not weaken it.

Run on the host against a BACKUP of the database, never the live file:

  python3 -I scripts/model-revision/export-report.py \\
      --db /root/backups/rightmind/production-<stamp>.db \\
      --benchmarks benchmarks --out /root/agents/rightmind/handoffs/bakery-compare \\
      --setup swaps3 --note "image 3d3b6491, deployed 2026-11-29 10:34Z" \\
      <job-id> [<job-id> ...]

<setup> is a short name for the roster the job ran on (letters and digits, no
hyphen), the same for every job of that roster. A job id may be the first 8
characters. The database is opened read-only.
"""
import argparse
import pathlib
import re
import sqlite3
import sys


def benchmark_texts(folder):
    texts = {}
    for path in sorted(pathlib.Path(folder).glob("*.md")):
        if path.name.lower() == "readme.md":
            continue
        texts[path.read_text(encoding="utf-8").strip()] = path.name
    return texts


def export(db, benchmarks, out_dir, setup, note, job_ref):
    rows = db.execute(
        "select id, challenge, strategyId, modelTier, status, report, totalCostUsd, totalTokens,"
        " createdAt, completedAt from AdvisorJob where id = ? or id like ?",
        (job_ref, job_ref + "%"),
    ).fetchall()
    if len(rows) != 1:
        raise SystemExit(f"{job_ref}: matches {len(rows)} jobs, expected 1")
    job_id, challenge, strategy, tier, status, report, cost, tokens, created, completed = rows[0]

    benchmark = benchmarks.get((challenge or "").strip())
    if benchmark is None:
        raise SystemExit(f"{job_id[:8]}: its challenge is not a file in the benchmarks folder; not exported")
    if status != "DONE" or not report:
        raise SystemExit(f"{job_id[:8]}: status {status}, no report to export")

    calls = db.execute(
        "select agentRole, agentModel, coalesce(phase, ''), round, promptTokens, completionTokens,"
        " costUsd, durationMs, length(response) from AgentResponse where jobId = ? order by createdAt",
        (job_id,),
    ).fetchall()

    # Prisma stores SQLite DateTime as epoch milliseconds.
    seconds = round((completed - created) / 1000) if isinstance(created, int) and isinstance(completed, int) else None
    lines = [
        f"# {setup} · {tier}-{strategy} · {job_id[:8]}",
        "",
        f"- **Setup:** {setup}" + (f" ({note})" if note else ""),
        f"- **Benchmark:** `{benchmark}`",
        f"- **Job:** `{job_id}` · {tier} · {strategy} · {status}",
        f"- **Cost:** ${cost:.4f} · **Tokens:** {tokens:,} · **Duration:** {seconds if seconds is not None else '?'}s",
        "",
        "| Role | Model | Phase | In | Out | Cost | Time | Chars |",
        "|---|---|---|---|---|---|---|---|",
    ]
    for role, model, phase, rnd, p_in, p_out, c, ms, chars in calls:
        lines.append(f"| {role} | `{model}` | {phase} r{rnd} | {p_in:,} | {p_out:,} | ${c:.4f} | {round(ms / 1000)}s | {chars:,} |")
    # blind-judge.mjs sends only what follows this heading.
    lines += ["", "---", "", "## Final report", "", report.strip(), ""]

    target = pathlib.Path(out_dir) / f"{setup}-{tier}-{strategy}-{job_id[:8]}.md"
    target.write_text("\n".join(lines), encoding="utf-8")
    short = [f"{role} ({chars} chars)" for role, _m, _p, _r, _i, _o, _c, _ms, chars in calls if chars < 1500]
    print(f"wrote {target}" + (f"  WARNING short responses: {', '.join(short)}" if short else ""))


def main():
    parser = argparse.ArgumentParser(description="Export benchmark job reports (read-only).")
    parser.add_argument("--db", required=True)
    parser.add_argument("--benchmarks", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--setup", required=True)
    parser.add_argument("--note", default="")
    parser.add_argument("jobs", nargs="+")
    args = parser.parse_args()

    if not re.fullmatch(r"[a-z0-9]+", args.setup):
        raise SystemExit("--setup must be lower-case letters and digits only (no hyphen)")
    benchmarks = benchmark_texts(args.benchmarks)
    if not benchmarks:
        raise SystemExit(f"no benchmark files in {args.benchmarks}")
    pathlib.Path(args.out).mkdir(parents=True, exist_ok=True)

    db = sqlite3.connect("file:" + args.db + "?mode=ro", uri=True)
    for job in args.jobs:
        export(db, benchmarks, args.out, args.setup, args.note, job)


if __name__ == "__main__":
    sys.exit(main())
