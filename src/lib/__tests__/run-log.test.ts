import { describe, it, expect } from "vitest";
import { RunLog, callRecord, parseSources, missingSeatNotice, RUN_NOTES_HEADING } from "../run-log";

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

describe("RunLog: a seat missing from a panel", () => {
  const REPORT = "# Executive Briefing\n\nProceed with a pilot.\n";

  it("puts one fixed line at the very top of the report, marked as added by RightMind", () => {
    const run = new RunLog();
    run.dropSeat("Risk Analyst", 2);

    expect(run.withNotes(REPORT)).toBe(
      "> **Note added by RightMind, not written by the advisors:** Risk Analyst did not answer, so this report was written without that advisor's view.\n\n" +
        REPORT
    );
    expect(run.missingSeats()).toEqual(["Risk Analyst"]);
  });

  it("stores the seat as dropped, with the attempts it took", () => {
    expect(new RunLog().dropSeat("Risk Analyst", 2)).toEqual({ sources: null, attempts: 2, finishReason: "dropped" });
    expect(new RunLog().dropSeat("Risk Analyst", 1).attempts).toBe(1);
  });

  it("keeps the missing seat at the top and cut-short answers at the end", () => {
    const run = new RunLog();
    run.dropSeat("Risk Analyst", 2);
    run.record("Growth Strategist", 1, { finishReason: "length" });
    const out = run.withNotes(REPORT);

    expect(out.startsWith("> **Note added by RightMind")).toBe(true);
    expect(out.indexOf("# Executive Briefing")).toBeLessThan(out.indexOf(RUN_NOTES_HEADING));
    expect(out.trimEnd().endsWith("was written from an incomplete analysis there.")).toBe(true);
  });

  it("names a seat once however often it is dropped, and reads naturally for two", () => {
    const run = new RunLog();
    run.dropSeat("Risk", 2);
    run.dropSeat("Risk", 2);
    expect(run.missingSeats()).toEqual(["Risk"]);
    expect(missingSeatNotice(["Risk", "Ops"])).toContain("Risk and Ops did not answer");
  });
});
