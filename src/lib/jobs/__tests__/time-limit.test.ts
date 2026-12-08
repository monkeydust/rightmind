/**
 * The job time limit. The sweep and the orchestrators are real; the database
 * is the in-memory fake and callModel is mocked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { createFakePrisma } from "@/lib/orchestrators/__tests__/fakes";
import { makeStrategy, makeAgent, modelReply } from "@/lib/orchestrators/__tests__/fakes";

vi.mock("@/lib/db", async () => {
  const { createFakePrisma } = await import("@/lib/orchestrators/__tests__/fakes");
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
  recordedSpend: vi.fn(async () => ({ totalCostUsd: 0.42, totalTokens: 9000 })),
}));
vi.mock("@/lib/file-content", () => ({ buildUserContent: vi.fn(async (msg: string) => msg) }));

import * as db from "@/lib/db";
import { callModel } from "@/lib/llm";
import { onJobComplete, onJobFailed } from "@/lib/job-complete";
import { isJobCancelled, clearCancellation } from "@/lib/cancellation";
import { orchestrateParallelAggregate } from "@/lib/orchestrators/parallel-aggregate";
import { orchestrateSequentialDebate } from "@/lib/orchestrators/sequential-debate";
import { saveProgress, settleJob, freezeProgress } from "../job-state";
import { jobMaxMinutes, stopOverdueJobs, startTimeLimitSweep, timeLimitError, SWEEP_EVERY_MS } from "../time-limit";

const fake = (db as unknown as { __fake: ReturnType<typeof createFakePrisma> }).__fake;
const NOW = new Date("2026-12-06T12:00:00Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);
const RUNNING_STEPS = JSON.stringify({
  currentPhase: "analyse",
  steps: [{ role: "Risk", status: "done" }, { role: "Growth", status: "running" }, { role: "Judge", status: "pending" }],
});

async function addJob(data: Record<string, unknown>) {
  const job = await fake.prisma.advisorJob.create({
    data: { status: "RUNNING", strategyId: "consensus-board", parentJobId: null, progress: RUNNING_STEPS, createdAt: minutesAgo(5), ...data },
  });
  return job.id;
}
const job = (id: string) => fake.jobs.get(id)!;

let errors: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fake.reset();
  vi.mocked(onJobFailed).mockClear();
  vi.mocked(onJobComplete).mockClear();
  vi.mocked(callModel).mockReset();
  delete process.env.JOB_MAX_MINUTES;
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  for (const id of fake.jobs.keys()) clearCancellation(id);
  vi.restoreAllMocks();
});

describe("jobMaxMinutes", () => {
  it("is 60 minutes unless JOB_MAX_MINUTES says otherwise", () => {
    expect(jobMaxMinutes()).toBe(60);
    process.env.JOB_MAX_MINUTES = "90";
    expect(jobMaxMinutes()).toBe(90);
  });

  it.each(["", "0", "-1", "2.5", "an hour"])("ignores the setting %j", (value) => {
    process.env.JOB_MAX_MINUTES = value;
    expect(jobMaxMinutes()).toBe(60);
  });
});

describe("stopOverdueJobs", () => {
  it("fails a job older than the limit, with the reason, its spend and its progress frozen", async () => {
    const id = await addJob({ createdAt: minutesAgo(61) });

    expect(await stopOverdueJobs(NOW)).toBe(1);

    expect(job(id)).toMatchObject({
      status: "FAILED",
      error: "Stopped: ran longer than 60 minutes.",
      totalCostUsd: 0.42,
      totalTokens: 9000,
    });
    expect(JSON.parse(String(job(id).progress))).toEqual({
      currentPhase: "failed",
      steps: [{ role: "Risk", status: "done" }, { role: "Growth", status: "failed" }, { role: "Judge", status: "failed" }],
    });
  });

  it("asks the orchestrator to stop, says so in the error log with the job and strategy, and reports the failure", async () => {
    const id = await addJob({ createdAt: minutesAgo(75), strategyId: "deep-dive" });

    await stopOverdueJobs(NOW);

    expect(isJobCancelled(id)).toBe(true);
    expect(errors.mock.calls.map((c) => String(c[0]))).toEqual([
      `[time-limit] Job ${id} (deep-dive) stopped: ran longer than 60 minutes. Marked FAILED.`,
    ]);
    expect(onJobFailed).toHaveBeenCalledWith(id);
  });

  it("stops PENDING jobs too, and leaves alone anything inside the limit or already finished", async () => {
    const pending = await addJob({ status: "PENDING", createdAt: minutesAgo(200) });
    const young = await addJob({ createdAt: minutesAgo(59) });
    const done = await addJob({ status: "DONE", createdAt: minutesAgo(500) });
    const cancelled = await addJob({ status: "CANCELLED", createdAt: minutesAgo(500) });
    const failed = await addJob({ status: "FAILED", error: "earlier", createdAt: minutesAgo(500) });

    expect(await stopOverdueJobs(NOW)).toBe(1);

    expect(job(pending).status).toBe("FAILED");
    expect([job(young).status, job(done).status, job(cancelled).status]).toEqual(["RUNNING", "DONE", "CANCELLED"]);
    expect(job(failed).error).toBe("earlier");
    expect(isJobCancelled(young)).toBe(false);
  });

  it("follows JOB_MAX_MINUTES", async () => {
    process.env.JOB_MAX_MINUTES = "10";
    const id = await addJob({ createdAt: minutesAgo(11) });

    await stopOverdueJobs(NOW);

    expect(job(id).error).toBe(timeLimitError(10));
  });

  it("stops an All Angles parent's running children with it, children first, whatever their age", async () => {
    const parent = await addJob({ strategyId: "all-angles", createdAt: minutesAgo(61) });
    const child = await addJob({ parentJobId: parent, strategyId: "deep-dive", createdAt: minutesAgo(20) });
    const finishedChild = await addJob({ parentJobId: parent, status: "DONE", createdAt: minutesAgo(50) });
    const order: string[] = [];
    const update = fake.prisma.advisorJob.updateMany;
    vi.spyOn(fake.prisma.advisorJob, "updateMany").mockImplementation(async (args) => {
      order.push(String(args.where.id));
      return update(args);
    });

    expect(await stopOverdueJobs(NOW)).toBe(2);

    expect(order).toEqual([child, parent]);
    expect([job(child).status, job(parent).status, job(finishedChild).status]).toEqual(["FAILED", "FAILED", "DONE"]);
    expect(isJobCancelled(child)).toBe(true);
  });

  it("does not overwrite a job that finished between the search and the write", async () => {
    const id = await addJob({ createdAt: minutesAgo(61) });
    const find = fake.prisma.advisorJob.findMany;
    vi.spyOn(fake.prisma.advisorJob, "findMany").mockImplementationOnce(async (args) => {
      const found = await find(args);
      fake.jobs.set(id, { ...job(id), status: "DONE", report: "The report." });
      return found;
    });

    expect(await stopOverdueJobs(NOW)).toBe(0);

    expect(job(id)).toMatchObject({ status: "DONE", report: "The report." });
    expect(job(id).error).toBeUndefined();
    expect(onJobFailed).not.toHaveBeenCalled();
  });

  it("does nothing, and reads nothing more, when no job is overdue", async () => {
    await addJob({});
    const find = vi.spyOn(fake.prisma.advisorJob, "findMany");

    expect(await stopOverdueJobs(NOW)).toBe(0);
    expect(find).toHaveBeenCalledTimes(1);
  });
});

describe("the sweep's timer", () => {
  it("runs every 5 minutes, and is started only once however often it is asked", async () => {
    vi.useFakeTimers({ now: NOW });
    try {
      const id = await addJob({ createdAt: minutesAgo(58) });
      startTimeLimitSweep();
      startTimeLimitSweep();
      expect(SWEEP_EVERY_MS).toBe(300_000);

      await vi.advanceTimersByTimeAsync(SWEEP_EVERY_MS - 1);
      expect(job(id).status).toBe("RUNNING");
      await vi.advanceTimersByTimeAsync(1);
      // 63 minutes old at the first sweep.
      expect(job(id).status).toBe("FAILED");
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      clearInterval((globalThis as { __rightmindTimeLimitSweep?: ReturnType<typeof setInterval> }).__rightmindTimeLimitSweep);
      delete (globalThis as { __rightmindTimeLimitSweep?: unknown }).__rightmindTimeLimitSweep;
      vi.useRealTimers();
    }
  });
});

describe("an orchestrator's writes after its job was stopped", () => {
  it("saveProgress does not turn a stopped job back into RUNNING", async () => {
    const id = await addJob({ status: "FAILED", error: timeLimitError(60), progress: "frozen" });

    await saveProgress(id, "later progress");

    expect(job(id)).toMatchObject({ status: "FAILED", progress: "frozen" });
  });

  it("saveProgress still marks a PENDING job RUNNING", async () => {
    const id = await addJob({ status: "PENDING" });

    await saveProgress(id, "p");

    expect(job(id)).toMatchObject({ status: "RUNNING", progress: "p" });
  });

  it("settleJob refuses to replace FAILED, keeps the error, and brings the spend up to date", async () => {
    const id = await addJob({ status: "FAILED", error: timeLimitError(60), totalCostUsd: 0.1 });

    const saved = await settleJob(id, { status: "DONE", report: "A late report." });

    expect(saved).toBe(false);
    expect(job(id)).toMatchObject({ status: "FAILED", error: timeLimitError(60), totalCostUsd: 0.42 });
    expect(job(id).report).toBeUndefined();
  });

  it("settleJob writes the result of a job that was not stopped, a cancelled one included", async () => {
    const running = await addJob({});
    const cancelled = await addJob({ status: "CANCELLED" });

    expect(await settleJob(running, { status: "DONE" })).toBe(true);
    expect(await settleJob(cancelled, { status: "CANCELLED", totalCostUsd: 1 })).toBe(true);
    expect([job(running).status, job(cancelled).totalCostUsd]).toEqual(["DONE", 1]);
  });

  it("freezeProgress leaves unreadable progress as it is", () => {
    expect(freezeProgress("not json")).toBe("not json");
  });
});

describe("a job stopped by the time limit while its orchestrator is still working", () => {
  const strategy = (workflow: "parallel_aggregate" | "sequential_debate", roles: string[]) =>
    makeStrategy({ id: workflow, workflow, maxRounds: 1, agents: roles.map(makeAgent) });

  /** Start a job 61 minutes old, and run the sweep while the named model's call is in flight. */
  async function runWithSweepDuring(model: string, orchestrate: (o: { jobId: string }) => Promise<void>) {
    const id = await addJob({ status: "PENDING", userId: "u1", createdAt: minutesAgo(61) });
    let swept = false;
    vi.mocked(callModel).mockImplementation(async (called) => {
      if (called === model && !swept) {
        swept = true;
        await stopOverdueJobs(NOW);
      }
      return { ...modelReply("# Final report\n\nThe judge's own words."), finishReason: "stop", attempts: 1, sources: [] };
    });
    await orchestrate({ jobId: id });
    expect(swept).toBe(true);
    return id;
  }

  it("stays FAILED when the judge's call returns afterwards: the late report is not saved", async () => {
    const id = await runWithSweepDuring("test/judge", ({ jobId }) =>
      orchestrateParallelAggregate({ jobId, strategy: strategy("parallel_aggregate", ["Risk", "Growth"]), challenge: "Should we?" })
    );

    expect(job(id)).toMatchObject({ status: "FAILED", error: "Stopped: ran longer than 60 minutes." });
    expect(job(id).report).toBeUndefined();
    expect(onJobComplete).not.toHaveBeenCalled();
    expect(onJobFailed).toHaveBeenCalledTimes(1);
    // The orchestrator cleared its own flag on the way out.
    expect(isJobCancelled(id)).toBe(false);
  });

  it("stays FAILED, not CANCELLED, when the orchestrator stops at its next check", async () => {
    const id = await runWithSweepDuring("test/Proposer", ({ jobId }) =>
      orchestrateSequentialDebate({
        jobId,
        strategy: strategy("sequential_debate", ["Proposer", "Devil's Advocate", "Refiner"]),
        challenge: "Should we?",
      })
    );

    expect(job(id)).toMatchObject({ status: "FAILED", error: "Stopped: ran longer than 60 minutes." });
    expect(JSON.parse(String(job(id).progress)).currentPhase).toBe("failed");
    // Stress Tester checks for a stop once per round, so the round in progress finishes
    // (and is billed) and the judge is never called.
    expect(vi.mocked(callModel).mock.calls.map((c) => c[0])).toEqual(["test/Proposer", "test/Devil's Advocate", "test/Refiner"]);
    expect(onJobFailed).toHaveBeenCalledTimes(1);
  });

  it("finishes normally when the limit is not reached", async () => {
    const id = await addJob({ status: "PENDING", userId: "u1" });
    vi.mocked(callModel).mockImplementation(async () => ({
      ...modelReply("# Final report\n\nThe judge's own words."), finishReason: "stop", attempts: 1, sources: [],
    }));

    await orchestrateParallelAggregate({ jobId: id, strategy: strategy("parallel_aggregate", ["Risk", "Growth"]), challenge: "Should we?" });
    await stopOverdueJobs(NOW);

    expect(job(id).status).toBe("DONE");
    expect(onJobComplete).toHaveBeenCalledWith(id);
  });
});
