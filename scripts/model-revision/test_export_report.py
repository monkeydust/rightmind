#!/usr/bin/env python3
"""Tests for export-report.py. Run:  python3 scripts/model-revision/test_export_report.py

The layout itself is checked against the app's reportAsMarkdown by
src/lib/mcp/__tests__/export-report-layout.test.ts. These tests cover what that
one cannot: the database side, and above all the refusal of non-benchmark jobs.
"""
import contextlib
import importlib.util
import io
import json
import pathlib
import sqlite3
import sys
import tempfile
import unittest

# Loading the script must not leave a __pycache__ folder beside it.
sys.dont_write_bytecode = True

HERE = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("export_report", HERE / "export-report.py")
export_report = importlib.util.module_from_spec(spec)
spec.loader.exec_module(export_report)

BENCHMARK = "Should our synthetic bakery open a second shop?"
ENVELOPE = (HERE / "fixtures" / "all-angles-report.json").read_text(encoding="utf-8")


class ExportReport(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = pathlib.Path(self.tmp.name)
        self.out = root / "out"
        self.out.mkdir()
        (root / "benchmarks").mkdir()
        (root / "benchmarks" / "bakery.md").write_text(BENCHMARK + "\n", encoding="utf-8")
        (root / "benchmarks" / "README.md").write_text("A real user question", encoding="utf-8")
        self.benchmarks = export_report.benchmark_texts(root / "benchmarks")

        self.db = sqlite3.connect(root / "t.db")
        self.db.executescript(
            """
            create table AdvisorJob(id text primary key, challenge text, strategyId text, modelTier text,
              status text, report text, totalCostUsd real, totalTokens int, createdAt int, completedAt int,
              parentJobId text);
            create table AgentResponse(id text, jobId text, agentRole text, agentModel text, round int,
              phase text, prompt text, response text, reasoning text, promptTokens int,
              completionTokens int, costUsd real, durationMs int, createdAt int);
            """
        )

    def tearDown(self):
        self.db.close()
        self.tmp.cleanup()

    def job(self, job_id, challenge, strategy="consensus-board", status="DONE", report="# Report\n\nBody."):
        self.db.execute(
            "insert into AdvisorJob values (?,?,?,?,?,?,?,?,?,?,NULL)",
            (job_id, challenge, strategy, "premium", status, report, 1.25, 1000, 1000, 61000),
        )

    def export(self, ref):
        with contextlib.redirect_stdout(io.StringIO()) as printed:
            export_report.export(self.db, self.benchmarks, self.out, "swaps9", "a note", ref)
        return printed.getvalue()

    def test_a_benchmark_job_is_exported_under_the_final_report_heading(self):
        self.job("aaaaaaaa-1", BENCHMARK)
        self.export("aaaaaaaa")
        text = (self.out / "swaps9-premium-consensus-board-aaaaaaaa.md").read_text(encoding="utf-8")
        self.assertIn("- **Benchmark:** `bakery.md`", text)
        self.assertIn("**Duration:** 60s", text)
        self.assertTrue(text.endswith("## Final report\n\n# Report\n\nBody.\n"))

    def test_a_job_with_any_other_challenge_is_refused_and_nothing_is_written(self):
        self.job("bbbbbbbb-1", "A real user question")
        self.job("cccccccc-1", BENCHMARK + " And one more thing.")
        for ref in ("bbbbbbbb", "cccccccc"):
            with self.assertRaises(SystemExit) as refused:
                self.export(ref)
            self.assertIn("not a file in the benchmarks folder", str(refused.exception))
        self.assertEqual(list(self.out.iterdir()), [])

    def test_the_readme_in_the_benchmarks_folder_is_not_a_benchmark(self):
        self.assertEqual(list(self.benchmarks.values()), ["bakery.md"])

    def test_an_unfinished_or_ambiguous_job_is_refused(self):
        self.job("dddddddd-1", BENCHMARK, status="RUNNING", report=None)
        self.job("eeee1111-1", BENCHMARK)
        self.job("eeee2222-1", BENCHMARK)
        for ref in ("dddddddd", "eeee", "ffffffff"):
            with self.assertRaises(SystemExit):
                self.export(ref)
        self.assertEqual(list(self.out.iterdir()), [])

    def test_an_all_angles_job_is_laid_out_not_dumped_as_json(self):
        self.job("ffffffff-1", BENCHMARK, strategy="all-angles", report=ENVELOPE)
        self.export("ffffffff")
        text = (self.out / "swaps9-premium-all-angles-ffffffff.md").read_text(encoding="utf-8")
        body = text.split("\n## Final report\n\n", 1)[1]
        self.assertTrue(body.startswith("# All Angles verdict: MODIFY\n"))
        self.assertIn("| Consensus Board | MODIFY | Drop the spring lease \\| audit Leeds then pilot |", body)
        self.assertIn("- **Round Table** — against\n", body)
        self.assertNotIn('"_type"', body)
        self.assertNotIn("metaSynthesis", body)

    def test_a_short_role_response_is_flagged(self):
        self.job("abababab-1", BENCHMARK)
        self.db.execute(
            "insert into AgentResponse values ('r','abababab-1','Worker','lab/m',1,'execute','p',?,NULL,10,8636,0.03,164000,2000)",
            ("x" * 164,),
        )
        self.assertIn("WARNING short responses: Worker (164 chars)", self.export("abababab"))

    def test_json_that_is_not_an_all_angles_envelope_passes_through(self):
        other = json.dumps({"_type": "something-else", "metaSynthesis": {}})
        self.assertEqual(export_report.report_as_markdown(other), other)
        self.assertEqual(export_report.report_as_markdown("# Plain"), "# Plain")


if __name__ == "__main__":
    unittest.main()
