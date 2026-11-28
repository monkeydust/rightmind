import { describe, it, expect } from "vitest";
import { resolveModel } from "../llm";
import { resolveModelForRole, resolveTierModel } from "../model-tier";
import { getStrategyById } from "../strategies";
import type { FileAttachment } from "../types";

const file: FileAttachment = {
  fileName: "plan.pdf",
  fileData: "data:application/pdf;base64,AA==",
  mimeType: "application/pdf",
};
const R1 = "deepseek/deepseek-r1-0528";

describe("file swap for text-only models", () => {
  it("leaves the model alone when no file is attached", () => {
    expect(resolveModel(R1, false, "premium")).toBe(R1);
    expect(resolveModel(R1, false, "dragon")).toBe(R1);
  });

  it("swaps the same model differently per tier", () => {
    expect(resolveModel(R1, true, "premium")).toBe("google/gemini-3.1-pro-preview");
    expect(resolveModel(R1, true, "dragon")).toBe("minimax/minimax-m3");
  });

  it("keeps a premium model that already reads files", () => {
    expect(resolveModel("anthropic/claude-opus-5", true, "premium")).toBe("anthropic/claude-opus-5");
  });

  it("passes the job's tier through from a role config", () => {
    const cfg = { model: R1, dragonModel: "tencent/hy3" };
    expect(resolveTierModel(cfg, "premium", file)).toBe("google/gemini-3.1-pro-preview");
    expect(resolveTierModel(cfg, "dragon", file)).toBe("minimax/minimax-m3");
    expect(resolveTierModel(cfg, "dragon")).toBe("tencent/hy3");
  });
});

describe("premium roles that were pinned to the removed deepseek-r1", () => {
  const cases = [
    ["consensus-board", "Technical Feasibility Assessor"],
    ["round-table", "Human Factors Analyst"],
  ] as const;

  it.each(cases)("%s: %s runs on a served model, and on Gemini with a file", (id, role) => {
    const strategy = getStrategyById(id)!;
    expect(resolveModelForRole(strategy, role, "premium")).toBe(R1);
    expect(resolveModelForRole(strategy, role, "premium", file)).toBe("google/gemini-3.1-pro-preview");
  });
});
