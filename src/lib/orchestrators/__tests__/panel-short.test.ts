/**
 * A panel finishes one seat short. Consensus Board and Round Table go on when
 * one advisor's model fails and at least three answered; the judge is told
 * which seat is missing, and the report says so at its top. Two lost seats
 * fail the job. Deep Dive and Stress Tester fail on the first, as before.
 * The orchestrators are real; callModel is mocked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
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
import { callModel, ModelCallError } from "@/lib/llm";
import { onJobComplete, onJobFailed } from "@/lib/job-complete";
import { orchestrateParallelAggregate } from "../parallel-aggregate";
import { orchestrateMultiRoundConsensus } from "../multi-round-consensus";
import { orchestrateManagerWorker } from "../manager-worker";
import { orchestrateSequentialDebate } from "../sequential-debate";

const fake = (db as unknown as { __fake: ReturnType<typeof createFakePrisma> }).__fake;
const callModelMock = vi.mocked(callModel);

const PANEL = ["Risk", "Growth", "Ops", "Tech", "Effects"];
const REPORT = "# Final report\n\nThe judge's own words.";
const NOTICE = (who: string) =>
  `> **Note added by RightMind, not written by the advisors:** ${who} did not answer, so this report was written without that advisor's view.\n\n`;
const STANCE = (disagree: string[] = ["Growth"]) =>
  JSON.stringify({ agree_with: [], disagree_with: disagree, revised_answer: "a revised view", confidence: 0.9 });

/** model -> the rounds (1-based call number for that model) on which it throws, and with what */
let failures: Record<string, { onCall: number; error: Error }> = {};
let stance = STANCE();
let errors: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  fake.reset();
  failures = {};
  stance = STANCE();
  vi.mocked(onJobFailed).mockClear();
  vi.mocked(onJobComplete).mockClear();
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const calls: Record<string, number> = {};
  callModelMock.mockReset();
  callModelMock.mockImplementation(async (model, _messages, opts) => {
    calls[model] = (calls[model] ?? 0) + 1;
    const failure = failures[model];
    if (failure && calls[model] >= failure.onCall) throw failure.error;
    const content =
      model === "test/judge"
        ? REPORT
        : model === "test/Manager"
          ? JSON.stringify({ challenge_summary: "s", decomposition_rationale: "r", sub_tasks: [{ id: 1, title: "T", description: "d", expertise_needed: "e", expected_output: "o" }] })
          : opts?.json
            ? stance
            : `The view of ${model}.`;
    return { ...modelReply(content), finishReason: "stop", attempts: 1, sources: [] };
  });
});
afterEach(() => errors.mockRestore());

const noAnswer = (model: string) =>
  new ModelCallError(`${model} gave no usable answer in 2 attempts ($0.0700 billed): 0 chars`, model, 0.07, 9000);
const deadModel = new Error('OpenRouter API error (404): {"error":{"message":"No endpoints found for lab/gone."}}');

const panel = (workflow: StrategyConfig["workflow"], roles = PANEL) =>
  makeStrategy({ workflow, maxRounds: 3, consensusThreshold: 0.8, agents: roles.map(makeAgent) });

type Orchestrator = (o: { jobId: string; strategy: StrategyConfig; challenge: string }) => Promise<void>;
async function run(orchestrate: Orchestrator, strategy: StrategyConfig) {
  const job = await fake.prisma.advisorJob.create({ data: { status: "PENDING", userId: "u1" } });
  await orchestrate({ jobId: job.id, strategy, challenge: "Should we expand?" });
  return { job: fake.jobs.get(job.id)!, responses: fake.responses.filter((r) => r.jobId === job.id) };
}
const callsTo = (model: string) => callModelMock.mock.calls.filter(([m]) => m === model);
const judgeInput = () => String(callsTo("test/judge")[0][1].at(-1)!.content);
const inputOf = (model: string, call: number) => String(callsTo(model)[call - 1][1].at(-1)!.content);

describe("Consensus Board, one seat short", () => {
  const cb = () => panel("parallel_aggregate");

  it("finishes the job when one advisor of five gives no answer", async () => {
    failures["test/Risk"] = { onCall: 1, error: noAnswer("test/Risk") };
    const { job } = await run(orchestrateParallelAggregate, cb());

    expect(job.status).toBe("DONE");
    expect(onJobComplete).toHaveBeenCalledTimes(1);
    expect(onJobFailed).not.toHaveBeenCalled();
  });

  it("says so at the very top of the report, in the fixed wording, and leaves the judge's text below it", async () => {
    failures["test/Risk"] = { onCall: 1, error: noAnswer("test/Risk") };
    const { job } = await run(orchestrateParallelAggregate, cb());

    expect(job.report).toBe(NOTICE("Risk") + REPORT);
  });

  it("tells the judge which seat is missing and not to fill it in, and gives it no text for that seat", async () => {
    failures["test/Risk"] = { onCall: 1, error: noAnswer("test/Risk") };
    await run(orchestrateParallelAggregate, cb());

    const input = judgeInput();
    expect(input).not.toContain("## Risk");
    expect(input).toContain("## Growth\n\nThe view of test/Growth.");
    expect(input.endsWith(
      [
        "# Missing advisor",
        "",
        "- Risk: did not answer. There is no analysis from this advisor above.",
        "",
        "Do not infer, guess or reconstruct what a missing advisor would have said, and do not attribute any view to it.",
        "Do not describe the panel as complete or unanimous. Say once, near the start of your report, which perspective is missing.",
      ].join("\n")
    )).toBe(true);
  });

  it("puts what the failed attempts cost into the job's cost and stores the seat as dropped", async () => {
    failures["test/Risk"] = { onCall: 1, error: noAnswer("test/Risk") };
    const { job, responses } = await run(orchestrateParallelAggregate, cb());

    expect(job.totalCostUsd).toBeCloseTo(0.07);
    expect(job.totalTokens).toBe(9000 + 5 * 2);
    const seat = responses.find((r) => r.agentRole === "Risk")!;
    expect(seat).toMatchObject({ agentModel: "test/Risk", response: "", costUsd: 0.07, tokens: 9000, attempts: 2, finishReason: "dropped", sources: null });
    expect(responses).toHaveLength(6);
  });

  it("logs it as loudly as a failure, with the model and the reason", async () => {
    failures["test/Risk"] = { onCall: 1, error: noAnswer("test/Risk") };
    const { job } = await run(orchestrateParallelAggregate, cb());

    const logged = errors.mock.calls.map((c) => String(c[0]));
    expect(logged).toContain(`[callModel] test/Risk: seat dropped (Risk, job ${job.id}): test/Risk gave no usable answer in 2 attempts ($0.0700 billed): 0 chars`);
    expect(logged.some((l) => l.includes("SEAT DROPPED: Risk (test/Risk)"))).toBe(true);
  });

  it("marks the seat's step as failed, with the reason, in the job's progress", async () => {
    failures["test/Ops"] = { onCall: 1, error: deadModel };
    const { job } = await run(orchestrateParallelAggregate, cb());

    const steps = JSON.parse(String(job.progress)).steps as { agentRole: string; status: string; error?: string }[];
    expect(steps.find((s) => s.agentRole === "Ops")).toMatchObject({ status: "failed" });
    expect(steps.find((s) => s.agentRole === "Ops")!.error).toContain("No endpoints found");
    expect(steps.filter((s) => s.status === "done")).toHaveLength(5);
  });

  it("drops a seat whose model is gone, with one attempt and no cost", async () => {
    failures["test/Ops"] = { onCall: 1, error: deadModel };
    const { job, responses } = await run(orchestrateParallelAggregate, cb());

    expect(job.status).toBe("DONE");
    expect(job.report).toBe(NOTICE("Ops") + REPORT);
    expect(responses.find((r) => r.agentRole === "Ops")).toMatchObject({ attempts: 1, costUsd: 0, finishReason: "dropped" });
  });

  it("fails the job when two advisors give no answer, naming both and why, and never calls the judge", async () => {
    failures["test/Risk"] = { onCall: 1, error: noAnswer("test/Risk") };
    failures["test/Ops"] = { onCall: 1, error: deadModel };
    const { job } = await run(orchestrateParallelAggregate, cb());

    expect(job.status).toBe("FAILED");
    expect(String(job.error)).toContain("2 of 5 advisors did not answer, leaving 3.");
    expect(String(job.error)).toContain("Risk (test/Risk): test/Risk gave no usable answer");
    expect(String(job.error)).toContain("Ops (test/Ops): OpenRouter API error (404)");
    expect(callsTo("test/judge")).toHaveLength(0);
    expect(onJobFailed).toHaveBeenCalledTimes(1);
    expect(onJobComplete).not.toHaveBeenCalled();
  });

  it("goes on with three of four, but not with two of three", async () => {
    failures["test/Risk"] = { onCall: 1, error: noAnswer("test/Risk") };

    const four = await run(orchestrateParallelAggregate, panel("parallel_aggregate", ["Risk", "Growth", "Ops", "Tech"]));
    expect(four.job.status).toBe("DONE");

    const three = await run(orchestrateParallelAggregate, panel("parallel_aggregate", ["Risk", "Growth", "Ops"]));
    expect(three.job.status).toBe("FAILED");
    expect(String(three.job.error)).toContain("1 of 3 advisors did not answer, leaving 2.");
  });

  it("changes nothing when every advisor answers", async () => {
    const { job, responses } = await run(orchestrateParallelAggregate, cb());

    expect(job.report).toBe(REPORT);
    expect(judgeInput()).not.toContain("Missing advisor");
    expect(responses.every((r) => r.finishReason === "stop")).toBe(true);
    expect(errors).not.toHaveBeenCalled();
  });
});

describe("Round Table, one seat short", () => {
  const rt = () => panel("multi_round_consensus");

  it("goes on without a seat lost in round 1: it is not called again and the others are not shown it", async () => {
    failures["test/Risk"] = { onCall: 1, error: noAnswer("test/Risk") };
    const { job } = await run(orchestrateMultiRoundConsensus, rt());

    expect(job.status).toBe("DONE");
    expect(job.report).toBe(NOTICE("Risk") + REPORT);
    expect(callsTo("test/Risk")).toHaveLength(1);
    expect(callsTo("test/Growth")).toHaveLength(3);
    expect(inputOf("test/Growth", 2)).not.toContain("### Risk");
    expect(inputOf("test/Growth", 2)).toContain("### Ops");
    expect(judgeInput()).toContain("- Risk: did not answer. There is no analysis from this advisor above.");
  });

  it("keeps a seat's earlier rounds when it is lost in round 2, and tells the judge when it stopped", async () => {
    failures["test/Tech"] = { onCall: 2, error: noAnswer("test/Tech") };
    const { job, responses } = await run(orchestrateMultiRoundConsensus, rt());

    expect(job.status).toBe("DONE");
    expect(callsTo("test/Tech")).toHaveLength(2);
    const input = judgeInput();
    expect(input).toContain("## Tech\n\nThe view of test/Tech.");
    expect(input).toContain("- Tech: stopped answering in round 2. Its earlier rounds are above; it has no position after that.");
    // Round 3: the others no longer see it.
    expect(inputOf("test/Growth", 3)).not.toContain("### Tech");
    expect(responses.filter((r) => r.agentRole === "Tech").map((r) => [r.round, r.finishReason])).toEqual([
      [1, "stop"],
      [2, "dropped"],
    ]);
    expect(job.totalCostUsd).toBeCloseTo(0.07);
  });

  it("fails the job when a second seat is lost in a later round", async () => {
    failures["test/Risk"] = { onCall: 1, error: noAnswer("test/Risk") };
    failures["test/Tech"] = { onCall: 2, error: deadModel };
    const { job } = await run(orchestrateMultiRoundConsensus, rt());

    expect(job.status).toBe("FAILED");
    expect(String(job.error)).toContain("2 of 5 advisors did not answer, leaving 3.");
    expect(callsTo("test/judge")).toHaveLength(0);
    expect(onJobFailed).toHaveBeenCalledTimes(1);
  });

  it("can still reach consensus among the four who answered", async () => {
    failures["test/Risk"] = { onCall: 1, error: noAnswer("test/Risk") };
    stance = STANCE([]);
    const { job } = await run(orchestrateMultiRoundConsensus, rt());

    expect(job.status).toBe("DONE");
    // Round 1, then round 2 where all four agree: no round 3.
    expect(callsTo("test/Growth")).toHaveLength(2);
    expect(judgeInput()).toContain("stopped early after 2 rounds");
  });

  it("changes nothing when every advisor answers", async () => {
    const { job } = await run(orchestrateMultiRoundConsensus, rt());

    expect(job.report).toBe(REPORT);
    expect(judgeInput()).not.toContain("Missing advisor");
    expect(errors).not.toHaveBeenCalled();
  });
});

describe("Deep Dive and Stress Tester still fail on the first lost seat", () => {
  it("Deep Dive: a worker with no answer fails the job", async () => {
    failures["test/Specialist Worker"] = { onCall: 1, error: noAnswer("test/Specialist Worker") };
    const { job } = await run(orchestrateManagerWorker, panel("manager_worker", ["Manager", "Specialist Worker"]));

    expect(job.status).toBe("FAILED");
    expect(String(job.error)).toContain("test/Specialist Worker gave no usable answer in 2 attempts");
    expect(callsTo("test/judge")).toHaveLength(0);
  });

  it("Stress Tester: a debater with no answer fails the job", async () => {
    failures["test/Devil's Advocate"] = { onCall: 1, error: noAnswer("test/Devil's Advocate") };
    const { job } = await run(orchestrateSequentialDebate, panel("sequential_debate", ["Proposer", "Devil's Advocate", "Refiner"]));

    expect(job.status).toBe("FAILED");
    expect(callsTo("test/judge")).toHaveLength(0);
  });
});
