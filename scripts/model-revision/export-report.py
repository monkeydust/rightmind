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

An All Angles job stores a JSON envelope, not markdown. It is laid out here the
way the app lays it out for a reader (src/lib/mcp/report.ts, reportAsMarkdown).
A test keeps the two in step. To see the layout of a stored report on its own:

  python3 -I scripts/model-revision/export-report.py --render <file>
"""
import argparse
import json
import pathlib
import re
import sqlite3
import sys

STRATEGY_NAMES = {
    "consensus-board": "Consensus Board",
    "deep-dive": "Deep Dive",
    "stress-tester": "Stress Tester",
    "round-table": "Round Table",
}


def _truthy(value):
    """JavaScript truthiness, which report.ts relies on."""
    if value is None or value is False or value == "":
        return False
    if isinstance(value, (int, float)) and not isinstance(value, bool) and value == 0:
        return False
    return True


def _number(value):
    """A number as JavaScript prints it: 1.0 is "1"."""
    return str(int(value)) if isinstance(value, float) and value.is_integer() else str(value)


def _line(value):
    """One line of text from whatever the model put in a field."""
    if isinstance(value, str):
        return value.strip()
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return _number(value)
    if isinstance(value, dict):
        for key in ("point", "text", "description", "summary"):
            if value.get(key) is not None:
                if isinstance(value[key], str):
                    return value[key].strip()
                break
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _cell(value):
    return re.sub(r"\s*\n\s*", " ", _line(value).replace("|", "\\|"))


def _bullets(title, items):
    if not isinstance(items, list) or not items:
        return []
    return [f"## {title}", ""] + [f"- {_line(item)}" for item in items] + [""]


def all_angles_markdown(meta):
    out = [f"# All Angles verdict: {_line(meta.get('meta_verdict')) or 'not stated'}", ""]
    if _truthy(meta.get("meta_verdict_rationale")):
        out += [_line(meta["meta_verdict_rationale"]), ""]
    if _truthy(meta.get("alignment_label")) or "alignment_score" in meta:
        score = meta.get("alignment_score")
        shown = f" ({_number(score)})" if isinstance(score, (int, float)) and not isinstance(score, bool) else ""
        out += [f"**Alignment between the four strategies:** {_line(meta.get('alignment_label')) or 'not stated'}{shown}", ""]

    verdicts = meta.get("strategy_verdicts")
    if isinstance(verdicts, list) and verdicts:
        out += ["## Strategy verdicts", "", "| Strategy | Verdict | In one line |", "|---|---|---|"]
        for verdict in (v for v in verdicts if isinstance(v, dict)):
            name = verdict.get("strategy_name")
            if name is None:
                name = STRATEGY_NAMES.get(str(verdict.get("strategy_id")), verdict.get("strategy_id"))
            out.append(f"| {_cell(name)} | {_cell(verdict.get('verdict'))} | {_cell(verdict.get('one_liner'))} |")
        out.append("")

    dimensions = meta.get("key_dimensions")
    if isinstance(dimensions, list) and dimensions:
        out += ["## Key decisions", ""]
        for dimension in (d for d in dimensions if isinstance(d, dict)):
            out += [f"### {_line(dimension.get('question'))}", ""]
            positions = dimension.get("positions")
            if isinstance(positions, dict):
                for strategy_id, position in positions.items():
                    name = STRATEGY_NAMES.get(strategy_id, strategy_id)
                    is_fields = isinstance(position, dict)
                    stance = _line(position.get("stance")) if is_fields else _line(position)
                    reason = f": {_line(position['reason'])}" if is_fields and _truthy(position.get("reason")) else ""
                    out.append(f"- **{name}** — {stance}{reason}")
                out.append("")

    out += _bullets("Where the strategies agree", meta.get("convergence_points"))
    out += _bullets("Where they differ", meta.get("divergence_points"))
    out += _bullets("Blind spots", meta.get("blind_spots"))
    if _truthy(meta.get("meta_recommendation")):
        out += ["## Recommendation", "", _line(meta["meta_recommendation"]), ""]
    return "\n".join(out).rstrip()


def report_as_markdown(report):
    """The stored report as a reader sees it. Markdown reports pass through."""
    try:
        parsed = json.loads(report)
    except ValueError:
        return report
    if isinstance(parsed, dict) and parsed.get("_type") == "all-angles" and isinstance(parsed.get("metaSynthesis"), dict):
        return all_angles_markdown(parsed["metaSynthesis"])
    return report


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
    lines += ["", "---", "", "## Final report", "", report_as_markdown(report).strip(), ""]

    target = pathlib.Path(out_dir) / f"{setup}-{tier}-{strategy}-{job_id[:8]}.md"
    target.write_text("\n".join(lines), encoding="utf-8")
    short = [f"{role} ({chars} chars)" for role, _m, _p, _r, _i, _o, _c, _ms, chars in calls if chars < 1500]
    print(f"wrote {target}" + (f"  WARNING short responses: {', '.join(short)}" if short else ""))


def main():
    if len(sys.argv) == 3 and sys.argv[1] == "--render":
        sys.stdout.write(report_as_markdown(pathlib.Path(sys.argv[2]).read_text(encoding="utf-8")))
        return 0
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
