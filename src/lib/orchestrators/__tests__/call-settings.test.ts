import { describe, it, expect, vi, beforeEach } from "vitest";
import type { createFakePrisma } from "./fakes";
import { makeStrategy, makeAgent, modelReply } from "./fakes";
import type { StrategyConfig } from "@/lib/types";

vi.mock("@/lib/db", async () => {
  const { createFakePrisma } = await import("./fakes");
  const fake = createFakePrisma();
  return { prisma: fake.prisma, __fake: fake };
});
vi.mock("@/lib/llm", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/llm")>()),
  callModel: vi.fn(),
}));
vi.mock("@/lib/job-complete", () => ({
  onJobComplete: vi.fn(async () => {}),
  onJobFailed: vi.fn(async () => {}),
  recordedSpend: vi.fn(async () => ({})),
}));
vi.mock("@/lib/file-content", () => ({
  buildUserContent: vi.fn(async (msg: string) => msg),
}));

import * as db from "@/lib/db";
import { callModel } from "@/lib/llm";
import { orchestrateParallelAggregate } from "../parallel-aggregate";
import { orchestrateSequentialDebate } from "../sequential-debate";
import { orchestrateManagerWorker } from "../manager-worker";
import { orchestrateMultiRoundConsensus } from "../multi-round-consensus";

const fake = (db as unknown as { __fake: ReturnType<typeof createFakePrisma> }).__fake;
const callModelMock = vi.mocked(callModel);

type Options = NonNullable<Parameters<typeof callModel>[2]>;
type Orchestrator = (o: {
  jobId: string;
  strategy: StrategyConfig;
  challenge: string;
  includeReasoning?: boolean;
}) => Promise<void>;

const PLAN = JSON.stringify({
  challenge_summary: "s",
  decomposition_rationale: "r",
  sub_tasks: [{ id: 1, title: "Market", description: "d", expertise_needed: "e", expected_output: "o" }],
});
// A standing disagreement, so Round Table runs every round.
const STANCE = JSON.stringify({ agree_with: [], disagree_with: ["Beta"], revised_answer: "a", confidence: 0.9 });

// Analyses and reports must be real answers (MIN_ANSWER_CHARS); JSON replies are parsed instead.
const MIN = 1500;
// Judges get the largest room and the model's judge-level thinking.
const JUDGE: Options = { temperature: 0.5, max_tokens: 32768, webSearch: false, deep: true, minChars: MIN };

beforeEach(() => {
  fake.reset();
  callModelMock.mockReset();
  callModelMock.mockImplementation(async (model, _messages, opts) =>
    modelReply(model === "test/Manager" ? PLAN : opts?.json ? STANCE : "ok")
  );
});

/** Runs a job to completion and returns the options of every model call, by model. */
async function optionsByModel(orchestrate: Orchestrator, strategy: StrategyConfig, includeReasoning?: boolean) {
  const job = await fake.prisma.advisorJob.create({ data: { status: "PENDING" } });
  await orchestrate({ jobId: job.id, strategy, challenge: "Should we expand?", includeReasoning });
  expect(fake.jobs.get(job.id)!.status).toBe("DONE");

  const byModel: Record<string, Options[]> = {};
  for (const [model, , opts] of callModelMock.mock.calls) (byModel[model] ??= []).push(opts ?? {});
  return byModel;
}

describe("Consensus Board call settings", () => {
  const strategy = makeStrategy({ workflow: "parallel_aggregate", agents: ["Risk", "Growth"].map(makeAgent) });

  it("agents search the web; the judge does not", async () => {
    const calls = await optionsByModel(orchestrateParallelAggregate, strategy);

    expect(calls["test/Risk"]).toEqual([{ temperature: 0.6, minChars: MIN }]);
    expect(calls["test/Growth"]).toEqual([{ temperature: 0.6, minChars: MIN }]);
    expect(calls["test/judge"]).toEqual([JUDGE]);
  });

  it("passes the user's request for reasoning traces to every call, and nothing else changes", async () => {
    const calls = await optionsByModel(orchestrateParallelAggregate, strategy, true);

    expect(calls["test/Risk"]).toEqual([{ temperature: 0.6, minChars: MIN, includeReasoning: true }]);
    expect(calls["test/judge"]).toEqual([{ ...JUDGE, includeReasoning: true }]);
  });
});

describe("Stress Tester call settings", () => {
  it("every debate turn searches the web; the judge does not", async () => {
    const strategy = makeStrategy({
      workflow: "sequential_debate",
      maxRounds: 2,
      agents: ["Proposer", "Devil's Advocate", "Refiner"].map(makeAgent),
    });
    const calls = await optionsByModel(orchestrateSequentialDebate, strategy);

    for (const role of ["Proposer", "Devil's Advocate", "Refiner"]) {
      expect(calls[`test/${role}`].length).toBeGreaterThan(0);
      for (const opts of calls[`test/${role}`]) {
        expect(opts).not.toHaveProperty("webSearch");
        expect(opts).not.toHaveProperty("json");
        expect(opts.minChars).toBe(MIN);
        expect(opts).not.toHaveProperty("deep");
      }
    }
    // The proposer and refiner write the longest turns; the critic keeps the default room.
    for (const role of ["Proposer", "Refiner"]) {
      expect(calls[`test/${role}`].map((o) => o.max_tokens)).toEqual([20480, 20480]);
    }
    expect(calls["test/Devil's Advocate"].map((o) => o.max_tokens)).toEqual([undefined, undefined]);
    expect(calls["test/judge"]).toEqual([JUDGE]);
  });
});

describe("Deep Dive call settings", () => {
  it("the manager plans in JSON with no temperature; workers search with extra room; the judge does not", async () => {
    const strategy = makeStrategy({
      workflow: "manager_worker",
      agents: ["Manager", "Specialist Worker"].map(makeAgent),
    });
    const calls = await optionsByModel(orchestrateManagerWorker, strategy);

    expect(calls["test/Manager"]).toEqual([{ json: true, max_tokens: 16384 }]);
    // Workers get twice an agent's room: their deliverables are long.
    expect(calls["test/Specialist Worker"]).toEqual([{ temperature: 0.6, max_tokens: 32768, minChars: MIN }]);
    expect(calls["test/judge"]).toEqual([JUDGE]);
  });
});

describe("Round Table call settings", () => {
  it("round 1 is text and later rounds are JSON; the judge does not search", async () => {
    const strategy = makeStrategy({
      workflow: "multi_round_consensus",
      maxRounds: 3,
      consensusThreshold: 0.8,
      agents: ["Alpha", "Beta"].map(makeAgent),
    });
    const calls = await optionsByModel(orchestrateMultiRoundConsensus, strategy);

    for (const role of ["Alpha", "Beta"]) {
      expect(calls[`test/${role}`]).toEqual([
        { temperature: 0.5, minChars: MIN },
        { temperature: 0.5, json: true },
        { temperature: 0.5, json: true },
      ]);
    }
    expect(calls["test/judge"]).toEqual([JUDGE]);
  });
});
