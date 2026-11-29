/**
 * Every model call of every strategy is told today's date. The real callModel
 * and the real orchestrators run here; only the network is faked. All Angles
 * runs its four real children, so one job covers every kind of call there is:
 * agents, workers, JSON rounds, judges and the Meta-Judge.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { createFakePrisma } from "./fakes";
import { makeStrategy, makeAgent } from "./fakes";
import type { StrategyConfig, WorkflowType } from "@/lib/types";

const { STRATEGIES } = vi.hoisted(() => {
  const STRATEGIES: Record<string, { workflow: WorkflowType; roles: string[]; maxRounds?: number }> = {
    "consensus-board": { workflow: "parallel_aggregate", roles: ["Risk", "Growth"] },
    "deep-dive": { workflow: "manager_worker", roles: ["Manager", "Specialist Worker"] },
    "stress-tester": { workflow: "sequential_debate", roles: ["Proposer", "Devil's Advocate", "Refiner"], maxRounds: 2 },
    "round-table": { workflow: "multi_round_consensus", roles: ["Alpha", "Beta"], maxRounds: 3 },
  };
  return { STRATEGIES };
});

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
vi.mock("@/lib/strategies", async () => {
  const { makeStrategy, makeAgent } = await import("./fakes");
  return {
    getStrategyById: (id: string) =>
      makeStrategy({
        id,
        workflow: STRATEGIES[id].workflow,
        maxRounds: STRATEGIES[id].maxRounds,
        consensusThreshold: 0.8,
        agents: STRATEGIES[id].roles.map(makeAgent),
      }),
  };
});

import * as db from "@/lib/db";
import { todayLine } from "@/lib/llm";
import { orchestrateParallelAggregate } from "../parallel-aggregate";
import { orchestrateSequentialDebate } from "../sequential-debate";
import { orchestrateManagerWorker } from "../manager-worker";
import { orchestrateMultiRoundConsensus } from "../multi-round-consensus";
import { orchestrateAllAngles } from "../all-angles";

const fake = (db as unknown as { __fake: ReturnType<typeof createFakePrisma> }).__fake;

const PLAN = JSON.stringify({
  challenge_summary: "s",
  decomposition_rationale: "r",
  sub_tasks: [{ id: 1, title: "Finance", description: "d", expertise_needed: "e", expected_output: "o" }],
});
// A standing disagreement, so Round Table runs every round.
const STANCE = JSON.stringify({ agree_with: [], disagree_with: ["Beta"], revised_answer: "a", confidence: 0.9 });
const META = JSON.stringify({ meta_verdict: "MODIFY" });
const ANALYSIS = "## Analysis\n" + "Capital, rent and break-even, each with its source. ".repeat(40);

type Sent = { model: string; response_format?: unknown; messages: { role: string; content: string }[] };
const sent: Sent[] = [];

beforeEach(() => {
  fake.reset();
  sent.length = 0;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-29T10:00:00Z"));
  vi.stubEnv("OPENROUTER_API_KEY", "test-key");
  for (const method of ["log", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as Sent;
      sent.push(body);
      const content = !body.response_format
        ? ANALYSIS
        : body.model === "test/Manager"
          ? PLAN
          : body.model === "test/meta"
            ? META
            : STANCE;
      return {
        ok: true,
        json: async () => ({
          id: "gen",
          model: body.model,
          choices: [{ message: { content }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20, cost: 0.01 },
        }),
      };
    })
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const TODAY = 'Today\'s date is 29 November 2026 (2026-11-29, UTC).';

/** Every request made carries the date once, at the end of its system prompt. */
function expectEveryCallDated() {
  for (const body of sent) {
    const system = body.messages.filter((m) => m.role === "system");
    expect(system, `${body.model} has one system message`).toHaveLength(1);
    expect(system[0].content.endsWith(todayLine()), `${body.model} ends with the date`).toBe(true);
    expect(system[0].content.split(TODAY), `${body.model} has the date once`).toHaveLength(2);
    // The role's own prompt is still there, in front of it.
    expect(system[0].content.length).toBeGreaterThan(todayLine().length);
  }
}

function strategyFor(id: string): StrategyConfig {
  return makeStrategy({
    id,
    workflow: STRATEGIES[id].workflow,
    maxRounds: STRATEGIES[id].maxRounds,
    consensusThreshold: 0.8,
    agents: STRATEGIES[id].roles.map(makeAgent),
  });
}

async function run(
  orchestrate: (o: { jobId: string; strategy: StrategyConfig; challenge: string }) => Promise<void>,
  strategy: StrategyConfig
) {
  const job = await fake.prisma.advisorJob.create({ data: { status: "PENDING", userId: "u1" } });
  await orchestrate({ jobId: job.id, strategy, challenge: "Should we open a second shop next spring?" });
  expect(fake.jobs.get(job.id)!.status, String(fake.jobs.get(job.id)!.error)).toBe("DONE");
  return sent.map((s) => s.model);
}

describe("today's date reaches every model call", () => {
  it("Consensus Board: both agents and the judge", async () => {
    const models = await run(orchestrateParallelAggregate, strategyFor("consensus-board"));

    expect(models.sort()).toEqual(["test/Growth", "test/Risk", "test/judge"]);
    expectEveryCallDated();
  });

  it("Deep Dive: the manager's JSON plan, the worker and the judge", async () => {
    const models = await run(orchestrateManagerWorker, strategyFor("deep-dive"));

    expect(models).toEqual(["test/Manager", "test/Specialist Worker", "test/judge"]);
    expect(sent[0].response_format).toEqual({ type: "json_object" });
    expectEveryCallDated();
  });

  it("Stress Tester: every turn of both rounds and the judge", async () => {
    const models = await run(orchestrateSequentialDebate, strategyFor("stress-tester"));

    expect(models).toHaveLength(7);
    expectEveryCallDated();
  });

  it("Round Table: the text round, both JSON rounds and the judge", async () => {
    const models = await run(orchestrateMultiRoundConsensus, strategyFor("round-table"));

    expect(models).toHaveLength(7);
    expect(sent.filter((s) => s.response_format)).toHaveLength(4);
    expectEveryCallDated();
  });

  it("All Angles: its four children and the Meta-Judge", async () => {
    const meta = makeStrategy({
      id: "all-angles",
      workflow: "all_angles",
      judge: { role: "Meta-Judge", model: "test/meta", color: "#000", systemPrompt: "You are the Meta-Judge." },
    });
    const models = await run(orchestrateAllAngles, meta);

    // 3 + 3 + 7 + 7 child calls, then the Meta-Judge.
    expect(models).toHaveLength(21);
    expect(models.at(-1)).toBe("test/meta");
    expectEveryCallDated();
  });
});
