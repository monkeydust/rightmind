/** The website's form: the shared input check, with the website's own length limit. */
import { describe, it, expect, beforeEach, vi } from "vitest";

const { jobs } = vi.hoisted(() => ({ jobs: [] as Record<string, unknown>[] }));

vi.mock("@/auth", () => ({ auth: vi.fn(async () => ({ user: { id: "u1" } })) }));
vi.mock("@/lib/db", () => ({
  prisma: {
    user: { findUnique: async () => ({ openRouterKey: "sk-or-test" }) },
    advisorJob: {
      async create({ data }: { data: Record<string, unknown> }) {
        const row = { id: `job-${jobs.length + 1}`, ...data };
        jobs.push(row);
        return row;
      },
    },
  },
}));
vi.mock("@/lib/orchestrators/manager-worker", () => ({ orchestrateManagerWorker: vi.fn(async () => {}) }));
vi.mock("@/lib/orchestrators/parallel-aggregate", () => ({ orchestrateParallelAggregate: vi.fn(async () => {}) }));
vi.mock("@/lib/orchestrators/sequential-debate", () => ({ orchestrateSequentialDebate: vi.fn(async () => {}) }));
vi.mock("@/lib/orchestrators/multi-round-consensus", () => ({ orchestrateMultiRoundConsensus: vi.fn(async () => {}) }));
vi.mock("@/lib/orchestrators/all-angles", () => ({ orchestrateAllAngles: vi.fn(async () => {}) }));

import { orchestrateParallelAggregate } from "@/lib/orchestrators/parallel-aggregate";
import { POST } from "../route";

const submit = (body: unknown) =>
  POST(new Request("https://mind.example/api/advisor/submit", { method: "POST", body: JSON.stringify(body) }));
const FORM = { strategyId: "consensus-board", executionMode: "instant", challenge: "Should we raise prices?" };

beforeEach(() => {
  jobs.length = 0;
  vi.mocked(orchestrateParallelAggregate).mockClear();
});

describe("POST /api/advisor/submit", () => {
  it("stores the trimmed question and starts the orchestrator, as before", async () => {
    const res = await submit({ ...FORM, challenge: "  Should we raise prices?  " });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ jobId: "job-1", status: "PENDING" });
    expect(jobs[0]).toMatchObject({ challenge: "Should we raise prices?", strategyId: "consensus-board", modelTier: "premium" });
    expect(orchestrateParallelAggregate).toHaveBeenCalledTimes(1);
  });

  it("accepts a question longer than the API's 20,000 characters: the website's limit is 200,000", async () => {
    expect((await submit({ ...FORM, challenge: "x".repeat(20_001) })).status).toBe(200);
    expect((await submit({ ...FORM, challenge: "x".repeat(200_000) })).status).toBe(200);
    expect(jobs).toHaveLength(2);
  });

  it("refuses 200,001 characters with a sentence the form can show, and starts nothing", async () => {
    const res = await submit({ ...FORM, challenge: "x".repeat(200_001) });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "Your question is 200,001 characters long. The limit is 200,000. Shorten it, or attach the detail as a file.",
      reason: "challenge_too_long",
    });
    expect(jobs).toHaveLength(0);
    expect(orchestrateParallelAggregate).not.toHaveBeenCalled();
  });

  it("follows MAX_CHALLENGE_CHARS and not the API's setting", async () => {
    process.env.MAX_CHALLENGE_CHARS = "10";
    process.env.MAX_API_CHALLENGE_CHARS = "1000";
    try {
      expect((await submit({ ...FORM, challenge: "x".repeat(11) })).status).toBe(400);
      expect((await submit({ ...FORM, challenge: "x".repeat(10) })).status).toBe(200);
    } finally {
      delete process.env.MAX_CHALLENGE_CHARS;
      delete process.env.MAX_API_CHALLENGE_CHARS;
    }
  });

  it("keeps the earlier messages for a missing question, a missing strategy and an unknown one", async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ ...FORM, challenge: "   " }, "Challenge text is required"],
      [{ ...FORM, strategyId: "" }, "Strategy selection is required"],
      [{ ...FORM, strategyId: "nope" }, 'Unknown strategy: "nope"'],
    ];
    for (const [body, error] of cases) {
      const res = await submit(body);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe(error);
    }
    expect(jobs).toHaveLength(0);
  });
});
