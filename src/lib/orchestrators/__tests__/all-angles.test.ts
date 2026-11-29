import { describe, it, expect, vi, beforeEach } from "vitest";
import type { createFakePrisma } from "./fakes";
import { makeStrategy, modelReply } from "./fakes";
import type { WorkflowType } from "@/lib/types";

const { WORKFLOWS, outcomes, childStub, holder } = vi.hoisted(() => {
  // Filled in by the @/lib/db mock below, so child stubs write to the same fake.
  const holder: { prisma: { advisorJob: { update: (a: { where: { id: string }; data: Record<string, unknown> }) => Promise<unknown> } } | null } = { prisma: null };
  const WORKFLOWS: Record<string, WorkflowType> = {
    "consensus-board": "parallel_aggregate",
    "deep-dive": "manager_worker",
    "stress-tester": "sequential_debate",
    "round-table": "multi_round_consensus",
  };
  /**
   * Each child orchestrator is replaced by a stub that behaves like the real
   * ones: it records DONE or FAILED on its own job and returns normally, or
   * (for "THROW") throws.
   */
  type Outcome = "DONE" | "FAILED" | "THROW";
  const outcomes: Record<Exclude<WorkflowType, "all_angles">, Outcome> = {
    parallel_aggregate: "DONE",
    manager_worker: "DONE",
    sequential_debate: "DONE",
    multi_round_consensus: "DONE",
  };
  function childStub(workflow: Exclude<WorkflowType, "all_angles">) {
    return async ({ jobId }: { jobId: string }) => {
      const outcome = outcomes[workflow];
      if (outcome === "THROW") throw new Error("child blew up");
      await holder.prisma!.advisorJob.update({
        where: { id: jobId },
        data: { status: outcome, report: outcome === "DONE" ? `${workflow} report` : null },
      });
    };
  }
  return { WORKFLOWS, outcomes, childStub, holder };
});

vi.mock("@/lib/db", async () => {
  const { createFakePrisma } = await import("./fakes");
  const fake = createFakePrisma();
  holder.prisma = fake.prisma;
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
  const { makeStrategy } = await import("./fakes");
  return {
    getStrategyById: (id: string) => makeStrategy({ id, workflow: WORKFLOWS[id] }),
  };
});

vi.mock("../parallel-aggregate", () => ({ orchestrateParallelAggregate: childStub("parallel_aggregate") }));
vi.mock("../manager-worker", () => ({ orchestrateManagerWorker: childStub("manager_worker") }));
vi.mock("../sequential-debate", () => ({ orchestrateSequentialDebate: childStub("sequential_debate") }));
vi.mock("../multi-round-consensus", () => ({
  orchestrateMultiRoundConsensus: childStub("multi_round_consensus"),
}));

import * as db from "@/lib/db";
import { callModel } from "@/lib/llm";
import { onJobFailed } from "@/lib/job-complete";
import { orchestrateAllAngles } from "../all-angles";

const fake = (db as unknown as { __fake: ReturnType<typeof createFakePrisma> }).__fake;
const callModelMock = vi.mocked(callModel);
const metaStrategy = makeStrategy({ id: "all-angles", judge: { role: "Meta-Judge", model: "test/meta", color: "#000", systemPrompt: "meta" } });

async function run() {
  const parent = await fake.prisma.advisorJob.create({ data: { status: "PENDING", userId: "u1" } });
  await orchestrateAllAngles({ jobId: parent.id, strategy: metaStrategy, challenge: "Should we expand?" });
  const job = fake.jobs.get(parent.id)!;
  const steps = JSON.parse(String(job.progress)).steps as { agentRole: string; status: string }[];
  return { job, steps };
}

beforeEach(() => {
  fake.reset();
  callModelMock.mockReset();
  callModelMock.mockResolvedValue(modelReply('{"meta_verdict":"GO"}'));
  vi.mocked(onJobFailed).mockClear();
  for (const k of Object.keys(outcomes) as (keyof typeof outcomes)[]) outcomes[k] = "DONE";
});

const metaUserMsg = () => String(callModelMock.mock.calls[0][1].at(-1)!.content);

describe("All Angles meta-judge call settings", () => {
  it("asks for JSON with no temperature", async () => {
    await run();

    expect(callModelMock.mock.calls[0][2]).toEqual({ json: true, max_tokens: 32768, deep: true });
  });
});

describe("All Angles quorum", () => {
  it("runs the meta-judge with no missing-strategy note when all 4 succeed", async () => {
    const { job, steps } = await run();

    expect(job.status).toBe("DONE");
    expect(callModelMock).toHaveBeenCalledTimes(1);
    expect(metaUserMsg()).not.toContain("# Missing Strategies");
    expect(steps.slice(0, 4).every((s) => s.status === "done")).toBe(true);
  });

  it("with 3 of 4: marks the quiet failure as failed and tells the judge which is missing", async () => {
    // The old bug: a child that records FAILED but returns normally was counted as done.
    outcomes.manager_worker = "FAILED";
    const { job, steps } = await run();

    expect(job.status).toBe("DONE");
    expect(callModelMock).toHaveBeenCalledTimes(1);
    expect(metaUserMsg()).toContain("# Missing Strategies");
    expect(metaUserMsg()).toContain("Only 3 of 4 strategies completed");
    expect(metaUserMsg()).toContain("🔬 Deep Dive");
    expect(metaUserMsg()).not.toContain("manager_worker report");
    expect(steps.find((s) => s.agentRole.includes("Deep Dive"))!.status).toBe("failed");
  });

  it("with only 2 of 4 (one quiet failure, one throw): fails without calling the meta-judge", async () => {
    outcomes.manager_worker = "FAILED";
    outcomes.sequential_debate = "THROW";
    const { job, steps } = await run();

    expect(job.status).toBe("FAILED");
    expect(String(job.error)).toMatch(/Only 2\/4/);
    expect(callModelMock).not.toHaveBeenCalled();
    expect(onJobFailed).toHaveBeenCalledTimes(1);
    expect(steps.filter((s) => s.status === "failed").length).toBeGreaterThanOrEqual(2);
  });
});
