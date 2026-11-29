/**
 * POST /api/v1/jobs now creates its job through src/lib/jobs/create-job.ts,
 * which the MCP server shares. These tests pin the v1 request and response
 * to what the route returned before that move.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@/lib/db", async () => {
  const { createFakeApiDb } = await import("@/lib/mcp/__tests__/fakes");
  const fake = createFakeApiDb();
  return { prisma: fake.prisma, __fake: fake };
});
vi.mock("@/lib/orchestrators/manager-worker", () => ({ orchestrateManagerWorker: vi.fn(async () => {}) }));
vi.mock("@/lib/orchestrators/parallel-aggregate", () => ({ orchestrateParallelAggregate: vi.fn(async () => {}) }));
vi.mock("@/lib/orchestrators/sequential-debate", () => ({ orchestrateSequentialDebate: vi.fn(async () => {}) }));
vi.mock("@/lib/orchestrators/multi-round-consensus", () => ({ orchestrateMultiRoundConsensus: vi.fn(async () => {}) }));
vi.mock("@/lib/orchestrators/all-angles", () => ({ orchestrateAllAngles: vi.fn(async () => {}) }));
vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("unexpected network call in a test"); }));

import * as db from "@/lib/db";
import { orchestrateManagerWorker } from "@/lib/orchestrators/manager-worker";
import { orchestrateParallelAggregate } from "@/lib/orchestrators/parallel-aggregate";
import { getStrategyById } from "@/lib/strategies";
import type { createFakeApiDb } from "@/lib/mcp/__tests__/fakes";
import { POST } from "../route";

const fake = (db as unknown as { __fake: ReturnType<typeof createFakeApiDb> }).__fake;
let key: string;

function post(body: unknown, token: string | null = key) {
  return POST(
    new Request("https://mind.example/api/v1/jobs", {
      method: "POST",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      body: JSON.stringify(body),
    })
  );
}

beforeEach(() => {
  fake.reset();
  vi.mocked(orchestrateParallelAggregate).mockClear();
  vi.mocked(orchestrateManagerWorker).mockClear();
  key = fake.addUser("u1");
});

describe("POST /api/v1/jobs (unchanged behaviour)", () => {
  it("returns 202 with job_id and PENDING, stores the same row, and starts the orchestrator", async () => {
    const res = await post({
      strategy_id: "consensus-board",
      challenge: "  Should we raise prices?  ",
      include_reasoning: true,
      webhook_url: "https://hooks.example/done",
      webhook_secret: "s3",
    });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ job_id: "job-1", status: "PENDING" });

    expect(fake.jobs).toHaveLength(1);
    expect(fake.jobs[0]).toMatchObject({
      userId: "u1",
      challenge: "Should we raise prices?",
      fileName: null,
      strategyId: "consensus-board",
      executionMode: "instant",
      modelTier: "premium", // the column's default, which v1 always got
      status: "PENDING",
      progress: "[]",
      webhookUrl: "https://hooks.example/done",
      webhookSecret: "s3",
    });

    expect(orchestrateParallelAggregate).toHaveBeenCalledTimes(1);
    expect(vi.mocked(orchestrateParallelAggregate).mock.calls[0][0]).toEqual({
      jobId: "job-1",
      strategy: getStrategyById("consensus-board"),
      challenge: "Should we raise prices?",
      includeReasoning: true,
      file: undefined,
      modelTier: "premium", // the orchestrators' own default when v1 passed none
    });
  });

  it("passes a file attachment through and stores its name", async () => {
    const file = { file_data: "data:application/pdf;base64,AA==", file_name: "plan.pdf", mime_type: "application/pdf" };
    const res = await post({ strategy_id: "deep-dive", challenge: "Review this", file });
    expect(res.status).toBe(202);
    expect(fake.jobs[0]).toMatchObject({ fileName: "plan.pdf", webhookUrl: null, webhookSecret: null });
    expect(vi.mocked(orchestrateManagerWorker).mock.calls[0][0]).toMatchObject({
      includeReasoning: false,
      file: { fileData: file.file_data, fileName: "plan.pdf", mimeType: "application/pdf" },
    });
  });

  it("keeps the same 400 errors, checking the challenge first", async () => {
    const cases: [unknown, string][] = [
      [{ strategy_id: "consensus-board" }, "Challenge text is required"],
      [{ strategy_id: "consensus-board", challenge: "   " }, "Challenge text is required"],
      [{}, "Challenge text is required"],
      [{ challenge: "Hi" }, "strategy_id is required"],
      [{ challenge: "Hi", strategy_id: 7 }, "strategy_id is required"],
      [{ challenge: "Hi", strategy_id: "nope" }, 'Unknown strategy: "nope"'],
    ];
    for (const [body, error] of cases) {
      const res = await post(body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error });
    }
    expect(fake.jobs).toHaveLength(0);
  });

  it("keeps 401 without a valid key and 403 without an OpenRouter key", async () => {
    const none = await post({ strategy_id: "consensus-board", challenge: "Hi" }, null);
    expect(none.status).toBe(401);
    expect(await none.json()).toEqual({ error: "Unauthorized. Invalid or missing API key." });
    expect((await post({ strategy_id: "consensus-board", challenge: "Hi" }, "rm_live_wrong")).status).toBe(401);

    const noByok = fake.addUser("u2", null);
    const res = await post({ strategy_id: "consensus-board", challenge: "Hi" }, noByok);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "No OpenRouter API key configured for this user." });
    expect(fake.jobs).toHaveLength(0);
  });

  it("is not subject to the MCP duplicate guard or daily cap", async () => {
    process.env.MCP_DAILY_JOB_LIMIT = "1";
    try {
      await post({ strategy_id: "consensus-board", challenge: "Same" });
      await post({ strategy_id: "consensus-board", challenge: "Same" });
      expect(fake.jobs).toHaveLength(2);
    } finally {
      delete process.env.MCP_DAILY_JOB_LIMIT;
    }
  });
});
