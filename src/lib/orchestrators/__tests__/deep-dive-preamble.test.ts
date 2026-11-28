/**
 * The failure of 2026-11-28 (job e4ab1735), end to end: Deep Dive workers that
 * reply with only the line they wrote before searching. The real callModel
 * runs here; only the network is faked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { createFakePrisma } from "./fakes";
import { makeStrategy, makeAgent } from "./fakes";

vi.mock("@/lib/db", async () => {
  const { createFakePrisma } = await import("./fakes");
  const fake = createFakePrisma();
  return { prisma: fake.prisma, __fake: fake };
});
vi.mock("@/lib/job-complete", () => ({
  onJobComplete: vi.fn(async () => {}),
  onJobFailed: vi.fn(async () => {}),
  recordedSpend: vi.fn(async () => ({})),
}));
vi.mock("@/lib/file-content", () => ({
  buildUserContent: vi.fn(async (msg: string) => msg),
}));

import * as db from "@/lib/db";
import { onJobComplete, onJobFailed } from "@/lib/job-complete";
import { orchestrateManagerWorker } from "../manager-worker";

const fake = (db as unknown as { __fake: ReturnType<typeof createFakePrisma> }).__fake;
const strategy = makeStrategy({
  workflow: "manager_worker",
  agents: ["Manager", "Specialist Worker"].map(makeAgent),
});

const PLAN = JSON.stringify({
  challenge_summary: "s",
  decomposition_rationale: "r",
  sub_tasks: [{ id: 1, title: "Finance", description: "d", expertise_needed: "e", expected_output: "o" }],
});
const PREAMBLE = "I'll ground the model in current UK cost/rates benchmarks before building the tables.";
const ANALYSIS = "## Sub-Task Analysis\n" + "Capital costs, rent and break-even, with sources. ".repeat(40);
const REPORT = "## Executive Summary\n" + "Open the second site in year two. ".repeat(60);

type Sent = { model: string; max_tokens: number; messages: { content: string }[] };
const sent: Sent[] = [];
/** What the worker model replies on each successive attempt. */
let workerReplies: { content: string; finish_reason: string }[] = [];

beforeEach(() => {
  fake.reset();
  sent.length = 0;
  vi.mocked(onJobFailed).mockClear();
  vi.mocked(onJobComplete).mockClear();
  vi.stubEnv("OPENROUTER_API_KEY", "test-key");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as Sent;
      sent.push(body);
      const choice =
        body.model === "test/Manager"
          ? { content: PLAN, finish_reason: "stop" }
          : body.model === "test/judge"
            ? { content: REPORT, finish_reason: "stop" }
            : workerReplies.shift()!;
      return {
        ok: true,
        json: async () => ({
          id: "gen",
          model: body.model,
          choices: [{ message: { content: choice.content }, finish_reason: choice.finish_reason }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20, cost: 0.05 },
        }),
      };
    })
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function run() {
  const job = await fake.prisma.advisorJob.create({ data: { status: "PENDING" } });
  await orchestrateManagerWorker({ jobId: job.id, strategy, challenge: "Should we open a second bakery?" });
  return fake.jobs.get(job.id)!;
}
const callsTo = (model: string) => sent.filter((s) => s.model === model);

describe("Deep Dive worker that returns only its preamble", () => {
  it("fails the job and never reaches the judge when the retry is a preamble too", async () => {
    workerReplies = [
      { content: PREAMBLE, finish_reason: "length" },
      { content: PREAMBLE, finish_reason: "length" },
    ];
    const job = await run();

    expect(job.status).toBe("FAILED");
    expect(String(job.error)).toContain("test/Specialist Worker gave no usable answer in 2 attempts");
    // The second attempt had twice the room.
    expect(callsTo("test/Specialist Worker").map((s) => s.max_tokens)).toEqual([16384, 32768]);
    expect(callsTo("test/judge")).toHaveLength(0);
    expect(fake.responses.some((r) => r.response === PREAMBLE)).toBe(false);
    expect(onJobFailed).toHaveBeenCalledTimes(1);
    expect(onJobComplete).not.toHaveBeenCalled();
  });

  it("gives the judge the real analysis when the retry succeeds, and counts both attempts' cost", async () => {
    workerReplies = [
      { content: PREAMBLE, finish_reason: "length" },
      { content: ANALYSIS, finish_reason: "stop" },
    ];
    const job = await run();

    expect(job.status).toBe("DONE");
    const judgeSaw = callsTo("test/judge")[0].messages.at(-1)!.content;
    expect(judgeSaw).toContain(ANALYSIS);
    expect(judgeSaw).not.toContain(PREAMBLE);

    const worker = fake.responses.find((r) => String(r.agentRole).startsWith("Specialist Worker"))!;
    expect(worker.response).toBe(ANALYSIS);
    expect(worker.costUsd).toBeCloseTo(0.1);
  });
});
