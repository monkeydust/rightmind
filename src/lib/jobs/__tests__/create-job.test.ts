/** The question length limits: one for the website, a smaller one for MCP and /api/v1. */
import { describe, it, expect, afterEach, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));

import {
  checkJobInput,
  maxChallengeChars,
  maxApiChallengeChars,
  DEFAULT_MAX_CHALLENGE_CHARS,
  DEFAULT_MAX_API_CHALLENGE_CHARS,
} from "../create-job";

afterEach(() => {
  delete process.env.MAX_CHALLENGE_CHARS;
  delete process.env.MAX_API_CHALLENGE_CHARS;
});

describe("question length limits", () => {
  it("default to 200,000 characters on the website and 20,000 through MCP and the API", () => {
    expect([maxChallengeChars(), maxApiChallengeChars()]).toEqual([200_000, 20_000]);
    expect([DEFAULT_MAX_CHALLENGE_CHARS, DEFAULT_MAX_API_CHALLENGE_CHARS]).toEqual([200_000, 20_000]);
  });

  it("are set separately from the environment", () => {
    process.env.MAX_CHALLENGE_CHARS = "500";
    expect([maxChallengeChars(), maxApiChallengeChars()]).toEqual([500, 20_000]);
    process.env.MAX_API_CHALLENGE_CHARS = "50";
    expect([maxChallengeChars(), maxApiChallengeChars()]).toEqual([500, 50]);
  });

  it.each(["", "  ", "0", "-5", "1.5", "lots", "20k"])("ignore the setting %j and keep the default", (value) => {
    process.env.MAX_CHALLENGE_CHARS = value;
    process.env.MAX_API_CHALLENGE_CHARS = value;
    expect([maxChallengeChars(), maxApiChallengeChars()]).toEqual([200_000, 20_000]);
  });
});

describe("checkJobInput", () => {
  it("accepts a question of exactly the limit and refuses one character more, saying how long it was", () => {
    expect(checkJobInput("consensus-board", "x".repeat(100), 100)).toMatchObject({ ok: true });
    expect(checkJobInput("consensus-board", "x".repeat(101), 100)).toEqual({
      ok: false,
      reason: "challenge_too_long",
      chars: 101,
    });
  });

  it("measures the question after trimming, as it will be stored", () => {
    const padded = "   " + "x".repeat(100) + "\n\n";
    expect(checkJobInput("consensus-board", padded, 100)).toMatchObject({ ok: true, challenge: "x".repeat(100) });
  });

  it("reports an empty question before a long one, and a long one before a bad strategy", () => {
    expect(checkJobInput("nope", "   ", 5)).toEqual({ ok: false, reason: "challenge_required" });
    expect(checkJobInput("nope", "x".repeat(6), 5)).toMatchObject({ reason: "challenge_too_long" });
    expect(checkJobInput("nope", "x".repeat(5), 5)).toEqual({ ok: false, reason: "unknown_strategy" });
  });
});
