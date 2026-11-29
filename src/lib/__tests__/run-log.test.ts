import { describe, it, expect } from "vitest";
import { RunLog, callRecord, parseSources, RUN_NOTES_HEADING } from "../run-log";

const SOURCES = [
  { url: "https://www.gov.uk/national-minimum-wage-rates", title: "National Minimum Wage rates" },
  { url: "https://example.org/harrogate", title: "Harrogate footfall" },
];

describe("callRecord: what is stored with each agent response", () => {
  it("keeps the pages read, the attempts and the finish reason", () => {
    expect(callRecord({ sources: SOURCES, attempts: 2, finishReason: "length" })).toEqual({
      sources: JSON.stringify(SOURCES),
      attempts: 2,
      finishReason: "length",
    });
  });

  it("stores nothing for sources when the call read no pages, and one attempt by default", () => {
    expect(callRecord({})).toEqual({ sources: null, attempts: 1, finishReason: null });
    expect(callRecord({ sources: [] }).sources).toBeNull();
  });
});

describe("parseSources: the stored column back as a list", () => {
  it("round-trips what callRecord stored", () => {
    expect(parseSources(callRecord({ sources: SOURCES }).sources)).toEqual(SOURCES);
  });

  it("returns an empty list for nothing, for broken JSON and for JSON of another shape", () => {
    for (const stored of [null, undefined, "", "not json", '{"url":"https://a.example"}', "[1, null, \"x\"]"]) {
      expect(parseSources(stored)).toEqual([]);
    }
  });

  it("drops anything that is not a web address, such as a script link", () => {
    const stored = JSON.stringify([
      { url: "javascript:alert(1)", title: "bad" },
      { url: "data:text/html,x", title: "bad" },
      { url: "https://ok.example", title: "ok" },
      { url: "https://no-title.example" },
    ]);
    expect(parseSources(stored)).toEqual([{ url: "https://ok.example", title: "ok" }]);
  });
});

describe("RunLog: the report says when it was built on a cut-short answer", () => {
  const REPORT = "# Executive Briefing\n\nProceed with a pilot.\n";

  it("returns a clean run's report unchanged, byte for byte", () => {
    const run = new RunLog();
    run.record("Risk Analyst", 1, { finishReason: "stop", attempts: 1 });
    run.record("Growth Strategist", 1, { finishReason: "stop", attempts: 2 });
    run.record("Judge", 1, { finishReason: "stop" }, { finalReport: true });

    expect(run.notes()).toEqual([]);
    expect(run.withNotes(REPORT)).toBe(REPORT);
  });

  it("does not put a retry in the report: the retried call gave a full answer", () => {
    const run = new RunLog();
    run.record("Risk Analyst", 1, { finishReason: "stop", attempts: 2 });

    expect(run.withNotes(REPORT)).toBe(REPORT);
  });

  it("names each advisor whose answer was cut short, with the round when it is not the first", () => {
    const run = new RunLog();
    run.record("Risk Analyst", 1, { finishReason: "length" });
    run.record("Contrarian", 3, { finishReason: "length" });
    run.record("Growth Strategist", 1, { finishReason: "stop" });

    expect(run.withNotes(REPORT)).toBe(
      [
        "# Executive Briefing",
        "",
        "Proceed with a pilot.",
        "",
        "---",
        "",
        "## Run notes",
        "",
        "_Added by RightMind, not written by the advisors._",
        "",
        "- The answer from Risk Analyst reached its length limit and was cut short, so the report above was written from an incomplete analysis there.",
        "- The answer from Contrarian (round 3) reached its length limit and was cut short, so the report above was written from an incomplete analysis there.",
        "",
      ].join("\n")
    );
  });

  it("says first when the report itself was cut short", () => {
    const run = new RunLog();
    run.record("Risk Analyst", 1, { finishReason: "length" });
    run.record("Judge", 1, { finishReason: "length" }, { finalReport: true });

    expect(run.notes()[0]).toBe("This report reached its length limit and stops before its intended end.");
    expect(run.notes()).toHaveLength(2);
    expect(run.withNotes(REPORT)).toContain(RUN_NOTES_HEADING);
  });

  it("returns the columns to store, whatever the outcome", () => {
    const run = new RunLog();
    expect(run.record("Risk Analyst", 1, { sources: SOURCES, attempts: 2, finishReason: "length" })).toEqual({
      sources: JSON.stringify(SOURCES),
      attempts: 2,
      finishReason: "length",
    });
  });
});
