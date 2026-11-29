/**
 * Each strategy stores, with every agent response, the pages it read, how many
 * attempts it took and how it finished; and a report built on a cut-short
 * answer says so. The orchestrators are real; callModel is mocked.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { createFakePrisma } from "./fakes";
import { makeStrategy, makeAgent, modelReply } from "./fakes";
import type { StrategyConfig, WorkflowType } from "@/lib/types";

const { WORKFLOWS, ROLES } = vi.hoisted(() => {
  const WORKFLOWS: Record<string, WorkflowType> = {
    "consensus-board": "parallel_aggregate",
    "deep-dive": "manager_worker",
    "stress-tester": "sequential_debate",
    "round-table": "multi_round_consensus",
  };
  const ROLES: Record<string, string[]> = {
    "consensus-board": ["Risk", "Growth"],
    "deep-dive": ["Manager", "Specialist Worker"],
    "stress-tester": ["Proposer", "Devil's Advocate", "Refiner"],
    "round-table": ["Alpha", "Beta"],
  };
  return { WORKFLOWS, ROLES };
});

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
vi.mock("@/lib/strategies", async () => {
  const { makeStrategy, makeAgent } = await import("./fakes");
  return {
    getStrategyById: (id: string) =>
      makeStrategy({ id, workflow: WORKFLOWS[id], maxRounds: 2, consensusThreshold: 0.8, agents: ROLES[id].map(makeAgent) }),
  };
});

import * as db from "@/lib/db";
import { callModel } from "@/lib/llm";
import { orchestrateParallelAggregate } from "../parallel-aggregate";
import { orchestrateSequentialDebate } from "../sequential-debate";
import { orchestrateManagerWorker } from "../manager-worker";
import { orchestrateMultiRoundConsensus } from "../multi-round-consensus";
import { orchestrateAllAngles } from "../all-angles";

const fake = (db as unknown as { __fake: ReturnType<typeof createFakePrisma> }).__fake;
const callModelMock = vi.mocked(callModel);

const PLAN = JSON.stringify({
  challenge_summary: "s",
  decomposition_rationale: "r",
  sub_tasks: [{ id: 1, title: "Finance", description: "d", expertise_needed: "e", expected_output: "o" }],
});
const STANCE = JSON.stringify({ agree_with: [], disagree_with: ["Beta"], revised_answer: "a", confidence: 0.9 });
const REPORT = "# Final report\n\nThe judge's own words.";
const SOURCES = [{ url: "https://www.gov.uk/wage-rates", title: "Minimum wage rates" }];
const NOTE = "\n\n---\n\n## Run notes\n\n_Added by RightMind, not written by the advisors._\n\n";

type Reply = Partial<Awaited<ReturnType<typeof callModel>>>;
/** Extra fields for the reply of a given model, e.g. a cut-short finish. */
let quirks: Record<string, Reply> = {};

beforeEach(() => {
  fake.reset();
  quirks = {};
  callModelMock.mockReset();
  callModelMock.mockImplementation(async (model, _messages, opts) => {
    const content =
      model === "test/judge" ? REPORT : model === "test/Manager" ? PLAN : model === "test/meta" ? '{"meta_verdict":"GO"}' : opts?.json ? STANCE : "An analysis.";
    return { ...modelReply(content), finishReason: "stop", attempts: 1, sources: [], ...quirks[model] };
  });
});

type Orchestrator = (o: { jobId: string; strategy: StrategyConfig; challenge: string }) => Promise<void>;

const strategyFor = (id: string) =>
  makeStrategy({ id, workflow: WORKFLOWS[id], maxRounds: 2, consensusThreshold: 0.8, agents: ROLES[id].map(makeAgent) });

async function run(orchestrate: Orchestrator, strategy: StrategyConfig) {
  const job = await fake.prisma.advisorJob.create({ data: { status: "PENDING", userId: "u1" } });
  await orchestrate({ jobId: job.id, strategy, challenge: "Should we expand?" });
  const done = fake.jobs.get(job.id)!;
  expect(done.status, String(done.error)).toBe("DONE");
  return { report: String(done.report), responses: fake.responses.filter((r) => r.jobId === job.id) };
}

const CASES: [string, Orchestrator, string, string][] = [
  // strategy id, orchestrator, the model to cut short, how the note names it
  ["consensus-board", orchestrateParallelAggregate, "test/Risk", "Risk"],
  ["deep-dive", orchestrateManagerWorker, "test/Specialist Worker", "Specialist Worker — Task 1"],
  ["stress-tester", orchestrateSequentialDebate, "test/Refiner", "Refiner"],
  ["round-table", orchestrateMultiRoundConsensus, "test/Beta", "Beta"],
];

describe.each(CASES)("%s", (id, orchestrate, model, name) => {
  it("leaves the judge's report exactly as written when every answer finished", async () => {
    const { report } = await run(orchestrate, strategyFor(id));

    expect(report).toBe(REPORT);
  });

  it("does not mention a retry in the report", async () => {
    quirks[model] = { attempts: 2 };
    const { report, responses } = await run(orchestrate, strategyFor(id));

    expect(report).toBe(REPORT);
    expect(responses.filter((r) => r.agentModel === model).every((r) => r.attempts === 2)).toBe(true);
  });

  it("adds a run note naming the advisor whose answer was cut short", async () => {
    quirks[model] = { finishReason: "length" };
    const { report } = await run(orchestrate, strategyFor(id));

    expect(report.startsWith(REPORT + NOTE)).toBe(true);
    expect(report).toContain(`- The answer from ${name}`);
    expect(report).not.toContain("This report reached its length limit");
  });

  it("says so when the report itself was cut short", async () => {
    quirks["test/judge"] = { finishReason: "length" };
    const { report } = await run(orchestrate, strategyFor(id));

    expect(report).toBe(
      REPORT + NOTE + "- This report reached its length limit and stops before its intended end.\n"
    );
  });

  it("stores the pages read, the attempts and the finish reason with every response", async () => {
    quirks[model] = { sources: SOURCES, attempts: 2, finishReason: "length" };
    const { responses } = await run(orchestrate, strategyFor(id));

    expect(responses.length).toBeGreaterThan(2);
    for (const r of responses) {
      const quirky = r.agentModel === model;
      expect([r.agentModel, r.sources, r.attempts, r.finishReason]).toEqual(
        quirky ? [model, JSON.stringify(SOURCES), 2, "length"] : [r.agentModel, null, 1, "stop"]
      );
    }
  });
});

describe("round numbers in run notes", () => {
  it("Stress Tester names the round when the cut-short turn is not in the first", async () => {
    let refinerCalls = 0;
    const base = callModelMock.getMockImplementation()!;
    callModelMock.mockImplementation(async (model, messages, opts) => {
      const reply = await base(model, messages, opts);
      return model === "test/Refiner" && ++refinerCalls === 2 ? { ...reply, finishReason: "length" } : reply;
    });
    const { report } = await run(orchestrateSequentialDebate, strategyFor("stress-tester"));

    expect(report).toContain("- The answer from Refiner (round 2) reached its length limit");
    expect(report.match(/The answer from/g)).toHaveLength(1);
  });
});

describe("all-angles", () => {
  it("stores the Meta-Judge's record, and each child's own run note reaches the Meta-Judge", async () => {
    quirks["test/Risk"] = { finishReason: "length" };
    quirks["test/meta"] = { attempts: 2 };
    const meta = makeStrategy({
      id: "all-angles",
      workflow: "all_angles",
      judge: { role: "Meta-Judge", model: "test/meta", color: "#000", systemPrompt: "meta" },
    });
    const { responses } = await run(orchestrateAllAngles, meta);

    expect(responses).toHaveLength(1);
    expect([responses[0].attempts, responses[0].finishReason, responses[0].sources]).toEqual([2, "stop", null]);

    const metaCall = callModelMock.mock.calls.find(([model]) => model === "test/meta")!;
    const input = String(metaCall[1].at(-1)!.content);
    expect(input).toContain("## Run notes");
    expect(input).toContain("- The answer from Risk reached its length limit");
  });
});

describe("consensus-board: the judge is shown the advisors' pages, and the report lists the ones it cites", () => {
  const GOV = { url: "https://www.gov.uk/wage-rates", title: "Minimum wage rates" };
  const BID = { url: "https://harrogatebid.example/footfall", title: "Harrogate footfall" };
  const judgeInput = () => String(callModelMock.mock.calls.find(([model]) => model === "test/judge")![1].at(-1)!.content);

  it("gives the judge exactly the old input when no advisor read a page", async () => {
    await run(orchestrateParallelAggregate, strategyFor("consensus-board"));

    expect(judgeInput()).toBe(
      "# Original Challenge\n\nShould we expand?\n\n---\n\n# Advisory Board Analyses\n\n## Risk\n\nAn analysis.\n\n---\n\n## Growth\n\nAn analysis."
    );
  });

  it("numbers the pages under each analysis and tells the judge how to refer to them", async () => {
    quirks["test/Risk"] = { sources: [GOV, BID] };
    quirks["test/Growth"] = { sources: [BID] };
    await run(orchestrateParallelAggregate, strategyFor("consensus-board"));

    const input = judgeInput();
    expect(input).toContain("## Risk\n\nAn analysis.\n\nPages this advisor read:\n[1] Minimum wage rates\n[2] Harrogate footfall\n\n---\n\n## Growth");
    expect(input).toContain("## Growth\n\nAn analysis.\n\nPages this advisor read:\n[2] Harrogate footfall\n\n---\n\n# How to refer to the pages above");
    expect(input).not.toContain("https://");
  });

  it("adds the cited pages to the report, before any run note", async () => {
    quirks["test/Risk"] = { sources: [GOV, BID], finishReason: "length" };
    quirks["test/judge"] = { content: "# Final report\n\nWages rise [1]." };
    const { report } = await run(orchestrateParallelAggregate, strategyFor("consensus-board"));

    expect(report).toContain("- [1] [Minimum wage rates](https://www.gov.uk/wage-rates)");
    expect(report).not.toContain("harrogatebid");
    expect(report.indexOf("## Pages the advisors read")).toBeLessThan(report.indexOf("## Run notes"));
    expect(report.indexOf("Wages rise [1].")).toBeLessThan(report.indexOf("## Pages the advisors read"));
  });

  it("leaves a report that cites nothing as the judge wrote it", async () => {
    quirks["test/Risk"] = { sources: [GOV] };
    const { report } = await run(orchestrateParallelAggregate, strategyFor("consensus-board"));

    expect(report).toBe(REPORT);
  });
});
