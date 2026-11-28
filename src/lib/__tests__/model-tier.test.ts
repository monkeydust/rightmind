import { describe, it, expect } from "vitest";
import { resolveModel } from "../llm";
import { getModelForRole, resolveModelForRole, resolveTierModel } from "../model-tier";
import { getAllStrategies } from "../strategies";
import type { FileAttachment, ModelTier } from "../types";

const file: FileAttachment = {
  fileName: "chart.png",
  fileData: "data:image/png;base64,AA==",
  mimeType: "image/png",
};
const GLM = "z-ai/glm-5.2";
const OPUS = "anthropic/claude-opus-5.5";
const READS_IMAGES = "minimax/minimax-m3.1-flash";

describe("file swap for text-only models", () => {
  it("leaves the model alone when no file is attached", () => {
    expect(resolveModel(GLM, false, "premium")).toBe(GLM);
    expect(resolveModel(GLM, false, "dragon")).toBe(GLM);
  });

  it("swaps the text-only Dragon judge for a model that reads images", () => {
    expect(resolveModel(GLM, true, "dragon")).toBe(READS_IMAGES);
  });

  it("swaps nothing on premium", () => {
    expect(resolveModel(OPUS, true, "premium")).toBe(OPUS);
    expect(resolveModel(GLM, true, "premium")).toBe(GLM);
  });

  it("passes the job's tier through from a role config", () => {
    const cfg = { model: OPUS, dragonModel: GLM };
    expect(resolveTierModel(cfg, "premium", file)).toBe(OPUS);
    expect(resolveTierModel(cfg, "dragon", file)).toBe(READS_IMAGES);
    expect(resolveTierModel(cfg, "dragon")).toBe(GLM);
  });
});

describe("file swap on this repo's rosters", () => {
  const roles = getAllStrategies().flatMap((strategy) =>
    [...strategy.agents, strategy.judge].map((cfg) => ({ strategy, role: cfg.role }))
  );
  const swapped = (tier: ModelTier) =>
    roles
      .map(({ strategy, role }) => ({
        pinned: getModelForRole(strategy, role, tier),
        used: resolveModelForRole(strategy, role, tier, file),
      }))
      .filter(({ pinned, used }) => pinned !== used);

  it("keeps every premium role on its own model", () => {
    expect(swapped("premium")).toEqual([]);
  });

  it("on Dragon swaps only GLM-5.2, the judge of all five strategies", () => {
    expect(swapped("dragon")).toEqual(Array(5).fill({ pinned: GLM, used: READS_IMAGES }));
  });
});
