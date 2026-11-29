import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { reportAsMarkdown } from "../report";

/**
 * scripts/model-revision/export-report.py lays an All Angles report out for the
 * blind judge. It must match what a reader of the app sees, which is
 * reportAsMarkdown. This test keeps the Python copy in step with it.
 */
const root = process.cwd();
const script = path.join(root, "scripts/model-revision/export-report.py");
const fixture = path.join(root, "scripts/model-revision/fixtures/all-angles-report.json");

function python3Available(): boolean {
  try {
    execFileSync("python3", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const render = (file: string) => execFileSync("python3", ["-I", script, "--render", file], { encoding: "utf8" });

describe.skipIf(!python3Available())("export-report.py lays out reports as the app does", () => {
  it("an All Angles envelope, including awkward field shapes", () => {
    const stored = fs.readFileSync(fixture, "utf8");
    const app = reportAsMarkdown(stored).markdown;

    expect(app).toContain("# All Angles verdict: MODIFY");
    expect(render(fixture)).toBe(app);
  });

  it("a markdown report passes through untouched", () => {
    const file = path.join(root, "benchmarks/README.md");
    expect(render(file)).toBe(reportAsMarkdown(fs.readFileSync(file, "utf8")).markdown);
  });
});
