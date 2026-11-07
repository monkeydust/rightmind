import { describe, it, expect } from "vitest";
import { parseRefined, finaliseRefined, ASSUMPTION_NOTE } from "../refine-markup";

describe("parseRefined", () => {
  it("splits plain text, answer spans and assumption spans", () => {
    expect(parseRefined("I run a bakery [[in Bristol]] making {{about £180,000}} a year.")).toEqual([
      { kind: "plain", text: "I run a bakery " },
      { kind: "answer", text: "in Bristol" },
      { kind: "plain", text: " making " },
      { kind: "assumed", text: "about £180,000" },
      { kind: "plain", text: " a year." },
    ]);
  });
});

describe("finaliseRefined", () => {
  it("keeps assumptions visibly tagged instead of stripping them into facts (the bug)", () => {
    const out = finaliseRefined("Revenue is {{about £180,000}} and I have [[3 staff]].");

    expect(out).toContain("about £180,000 (assumed)");
    expect(out).toContain("I have 3 staff.");
    expect(out.endsWith(ASSUMPTION_NOTE)).toBe(true);
    expect(out).not.toMatch(/\[\[|\]\]|\{\{|\}\}/);
  });

  it("adds no note when nothing was assumed", () => {
    expect(finaliseRefined("I run a bakery [[in Bristol]].")).toBe("I run a bakery in Bristol.");
  });

  it("leaves text with no markup unchanged", () => {
    expect(finaliseRefined("Should we open a second shop?")).toBe("Should we open a second shop?");
  });

  it("removes stray unbalanced markers and ignores empty assumption spans", () => {
    expect(finaliseRefined("A [[broken span and {{}} here")).toBe("A broken span and  here");
  });

  it("handles assumption spans that cross a line break", () => {
    expect(finaliseRefined("We {{expect\ngrowth}}.")).toContain("expect\ngrowth (assumed).");
  });
});
