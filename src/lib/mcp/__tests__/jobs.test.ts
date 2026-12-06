import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// In-memory database, orchestrators that do nothing, and no network: free and offline.
vi.mock("@/lib/db", async () => {
  const { createFakeApiDb } = await import("./fakes");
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
import { orchestrateParallelAggregate } from "@/lib/orchestrators/parallel-aggregate";
import type { createFakeApiDb } from "./fakes";
import { dailyJobLimit, dailyPremiumLimit, getJob, limitsSentence, listJobs, listStrategies, startJob } from "../jobs";

const fake = (db as unknown as { __fake: ReturnType<typeof createFakeApiDb> }).__fake;
const alice = { id: "alice", openRouterKey: "sk-or-alice" };
const bob = { id: "bob", openRouterKey: "sk-or-bob" };
const request = { strategy_id: "consensus-board", challenge: "Should we open a second shop?", tier: "dragon" as const, wait: false };

beforeEach(() => {
  fake.reset();
  vi.mocked(orchestrateParallelAggregate).mockClear();
  delete process.env.MCP_DAILY_JOB_LIMIT;
  delete process.env.MCP_DAILY_PREMIUM_LIMIT;
});
afterEach(() => {
  vi.useRealTimers();
});

describe("rightmind_start_job", () => {
  it("refuses an account with no OpenRouter key and starts nothing", async () => {
    const res = await startJob({ id: "alice", openRouterKey: null }, request);
    expect(res.isError).toBe(true);
    expect(res.summary.error_type).toBe("no_openrouter_key");
    expect(fake.jobs).toHaveLength(0);
  });

  it("refuses a read-only caller before anything else, and starts nothing", async () => {
    const res = await startJob({ ...alice, readOnly: true }, request);
    expect(res.isError).toBe(true);
    expect(res.summary.error_type).toBe("read_only_key");
    expect(String(res.summary.message)).toContain("No job was started");
    // The same answer with no OpenRouter key: the key's scope is checked first.
    expect((await startJob({ id: "alice", openRouterKey: null, readOnly: true }, request)).summary.error_type).toBe("read_only_key");
    expect(fake.jobs).toHaveLength(0);
  });

  it("refuses a challenge over the API's length limit, without using up the daily allowance", async () => {
    process.env.MAX_API_CHALLENGE_CHARS = "50";
    try {
      const res = await startJob(alice, { ...request, challenge: "x".repeat(51) });
      expect(res.summary).toMatchObject({ error_type: "challenge_too_long", max_chars: 50, received_chars: 51 });
      expect(fake.jobs).toHaveLength(0);
      expect((await startJob(alice, { ...request, challenge: "x".repeat(50) })).isError).toBe(false);
    } finally {
      delete process.env.MAX_API_CHALLENGE_CHARS;
    }
  });

  it("rejects an unknown strategy and an empty challenge as tool errors", async () => {
    const bad = await startJob(alice, { ...request, strategy_id: "nope" });
    expect(bad.isError).toBe(true);
    expect(bad.summary.error_type).toBe("unknown_strategy");
    expect(String(bad.summary.message)).toContain("consensus-board");
    const empty = await startJob(alice, { ...request, challenge: "   " });
    expect(empty.summary.error_type).toBe("invalid_input");
    expect(fake.jobs).toHaveLength(0);
  });

  it("starts a dragon job by default and runs its orchestrator", async () => {
    const res = await startJob(alice, request);
    expect(res.isError).toBe(false);
    expect(res.summary).toMatchObject({ job_id: "job-1", status: "PENDING", tier: "dragon", still_running: true });
    expect(fake.jobs[0]).toMatchObject({ userId: "alice", strategyId: "consensus-board", modelTier: "dragon", status: "PENDING" });
    expect(orchestrateParallelAggregate).toHaveBeenCalledTimes(1);
    expect(vi.mocked(orchestrateParallelAggregate).mock.calls[0][0]).toMatchObject({ jobId: "job-1", modelTier: "dragon" });
  });

  it("returns the same job for a repeat request instead of paying twice", async () => {
    const first = await startJob(alice, request);
    const second = await startJob(alice, { ...request, challenge: `  ${request.challenge} ` });
    expect(second.summary.job_id).toBe(first.summary.job_id);
    expect(second.summary.note).toMatch(/no new job was started/);
    expect(fake.jobs).toHaveLength(1);
    expect(orchestrateParallelAggregate).toHaveBeenCalledTimes(1);
  });

  it("returns the running job even after the 10-minute window", async () => {
    vi.useFakeTimers();
    await startJob(alice, request);
    fake.jobs[0].status = "RUNNING";
    vi.advanceTimersByTime(30 * 60 * 1000);
    const again = await startJob(alice, request);
    expect(again.summary.job_id).toBe("job-1");
    expect(fake.jobs).toHaveLength(1);
  });

  it("starts a new job once a finished one is older than 10 minutes", async () => {
    vi.useFakeTimers();
    await startJob(alice, request);
    fake.jobs[0].status = "DONE";
    vi.advanceTimersByTime(11 * 60 * 1000);
    const again = await startJob(alice, request);
    expect(again.summary.job_id).toBe("job-2");
  });

  it("treats a different tier, strategy, challenge or user as a new request", async () => {
    await startJob(alice, request);
    await startJob(alice, { ...request, tier: "premium" });
    await startJob(alice, { ...request, strategy_id: "deep-dive" });
    await startJob(alice, { ...request, challenge: "Something else" });
    await startJob(bob, request);
    expect(fake.jobs).toHaveLength(5);
  });

  it("lets only one of two simultaneous identical calls start a job", async () => {
    const [a, b] = await Promise.all([startJob(alice, request), startJob(alice, request)]);
    expect(a.summary.job_id).toBe(b.summary.job_id);
    expect(fake.jobs).toHaveLength(1);
  });

  it("stops at the daily cap, counted from the database", async () => {
    process.env.MCP_DAILY_JOB_LIMIT = "2";
    await startJob(alice, { ...request, challenge: "one" });
    await startJob(alice, { ...request, challenge: "two" });
    const third = await startJob(alice, { ...request, challenge: "three" });
    expect(third.isError).toBe(true);
    expect(third.summary.error_type).toBe("daily_limit_reached");
    expect(fake.jobs).toHaveLength(2);
    // A repeat of an existing request is still answered, and is free.
    const repeat = await startJob(alice, { ...request, challenge: "two" });
    expect(repeat.isError).toBe(false);
    // Another user has their own allowance.
    expect((await startJob(bob, request)).isError).toBe(false);
  });

  it("counts jobs made elsewhere (e.g. the website) and frees up after 24 hours", async () => {
    vi.useFakeTimers();
    process.env.MCP_DAILY_JOB_LIMIT = "1";
    await fake.prisma.advisorJob.create({ data: { userId: "alice", strategyId: "deep-dive", challenge: "web", parentJobId: null } });
    expect((await startJob(alice, request)).summary.error_type).toBe("daily_limit_reached");
    vi.advanceTimersByTime(24 * 60 * 60 * 1000 + 1);
    expect((await startJob(alice, request)).isError).toBe(false);
  });

  it("does not count All Angles child jobs against the cap", async () => {
    process.env.MCP_DAILY_JOB_LIMIT = "1";
    await fake.prisma.advisorJob.create({ data: { userId: "alice", strategyId: "deep-dive", challenge: "x", parentJobId: "p" } });
    expect((await startJob(alice, request)).isError).toBe(false);
  });

  it("waits for the job when wait is true", async () => {
    vi.useFakeTimers();
    const pending = startJob(alice, { ...request, wait: true });
    for (let i = 0; i < 100 && fake.jobs.length === 0; i++) await Promise.resolve();
    Object.assign(fake.jobs[0], { status: "DONE", report: "# Verdict\nGo ahead.", completedAt: new Date() });
    await vi.advanceTimersByTimeAsync(2_000);
    const res = await pending;
    expect(res.summary.status).toBe("DONE");
    expect(res.report?.markdown).toBe("# Verdict\nGo ahead.");
  });
});

describe("the premium limit", () => {
  const premium = { ...request, tier: "premium" as const };

  it("stops the fourth premium job in 24 hours by default, and says which limit it was", async () => {
    for (const challenge of ["one", "two", "three"]) {
      expect((await startJob(alice, { ...premium, challenge })).isError).toBe(false);
    }
    const fourth = await startJob(alice, { ...premium, challenge: "four" });

    expect(fourth.isError).toBe(true);
    expect(fourth.summary.error_type).toBe("daily_premium_limit_reached");
    expect(String(fourth.summary.message)).toContain("The premium limit was hit");
    expect(String(fourth.summary.message)).toContain("started 3 premium jobs");
    expect(String(fourth.summary.message)).toContain("limit for premium jobs started through MCP is 3");
    expect(String(fourth.summary.message)).toContain("3 of 10 jobs used");
    expect(fake.jobs).toHaveLength(3);
    expect(orchestrateParallelAggregate).toHaveBeenCalledTimes(3);
  });

  it("still lets a Dragon job start when premium is used up", async () => {
    process.env.MCP_DAILY_PREMIUM_LIMIT = "1";
    await startJob(alice, { ...premium, challenge: "one" });
    expect((await startJob(alice, { ...premium, challenge: "two" })).summary.error_type).toBe("daily_premium_limit_reached");

    const dragon = await startJob(alice, { ...request, challenge: "two" });
    expect(dragon.isError).toBe(false);
    expect(dragon.summary.tier).toBe("dragon");
  });

  it("does not count Dragon jobs against it", async () => {
    process.env.MCP_DAILY_PREMIUM_LIMIT = "1";
    for (const challenge of ["a", "b", "c"]) await startJob(alice, { ...request, challenge });

    expect((await startJob(alice, { ...premium, challenge: "d" })).isError).toBe(false);
  });

  it("applies on top of the total limit, which is named when it is the one hit", async () => {
    process.env.MCP_DAILY_JOB_LIMIT = "2";
    await startJob(alice, { ...request, challenge: "a" });
    await startJob(alice, { ...premium, challenge: "b" });

    const third = await startJob(alice, { ...premium, challenge: "c" });
    expect(third.summary.error_type).toBe("daily_limit_reached");
    expect(String(third.summary.message)).toContain("The total limit was hit");
    expect(String(third.summary.message)).not.toContain("premium");
  });

  it("counts premium jobs made on the website, not All Angles children, and frees up after 24 hours", async () => {
    vi.useFakeTimers();
    process.env.MCP_DAILY_PREMIUM_LIMIT = "1";
    await fake.prisma.advisorJob.create({ data: { userId: "alice", strategyId: "deep-dive", challenge: "child", modelTier: "premium", parentJobId: "p" } });
    await fake.prisma.advisorJob.create({ data: { userId: "bob", strategyId: "deep-dive", challenge: "bob's", modelTier: "premium", parentJobId: null } });
    expect((await startJob(alice, { ...premium, challenge: "first" })).isError).toBe(false);

    await fake.prisma.advisorJob.create({ data: { userId: "bob", strategyId: "deep-dive", challenge: "web", modelTier: "premium", parentJobId: null } });
    expect((await startJob(bob, premium)).summary.error_type).toBe("daily_premium_limit_reached");

    vi.advanceTimersByTime(24 * 60 * 60 * 1000 + 1);
    expect((await startJob(bob, premium)).isError).toBe(false);
  });

  it("answers a repeat of an existing premium request without counting it", async () => {
    process.env.MCP_DAILY_PREMIUM_LIMIT = "1";
    const first = await startJob(alice, premium);
    const repeat = await startJob(alice, premium);

    expect(repeat.isError).toBe(false);
    expect(repeat.summary.job_id).toBe(first.summary.job_id);
    expect(fake.jobs).toHaveLength(1);
  });

  it("can be set to 0 to switch premium off through MCP", async () => {
    process.env.MCP_DAILY_PREMIUM_LIMIT = "0";

    expect((await startJob(alice, premium)).summary.error_type).toBe("daily_premium_limit_reached");
    expect((await startJob(alice, request)).isError).toBe(false);
  });

  it("defaults to 3 and ignores nonsense", () => {
    expect(dailyPremiumLimit()).toBe(3);
    for (const bad of ["abc", "-1", "1.5", " "]) {
      process.env.MCP_DAILY_PREMIUM_LIMIT = bad;
      expect(dailyPremiumLimit()).toBe(3);
    }
    process.env.MCP_DAILY_PREMIUM_LIMIT = "7";
    expect(dailyPremiumLimit()).toBe(7);
  });

  it("is stated, with the total, wherever the tools describe the limits", () => {
    process.env.MCP_DAILY_JOB_LIMIT = "12";
    process.env.MCP_DAILY_PREMIUM_LIMIT = "4";

    expect(limitsSentence()).toContain("12 jobs in total, of which at most 4 on the premium tier");
    expect(listStrategies().summary.daily_limits).toMatchObject({ jobs: 12, premium_jobs: 4 });
  });
});

describe("dailyJobLimit", () => {
  it("defaults to 10 and ignores nonsense", () => {
    expect(dailyJobLimit()).toBe(10);
    process.env.MCP_DAILY_JOB_LIMIT = "abc";
    expect(dailyJobLimit()).toBe(10);
    process.env.MCP_DAILY_JOB_LIMIT = "-1";
    expect(dailyJobLimit()).toBe(10);
    process.env.MCP_DAILY_JOB_LIMIT = "0";
    expect(dailyJobLimit()).toBe(0);
    process.env.MCP_DAILY_JOB_LIMIT = "25";
    expect(dailyJobLimit()).toBe(25);
  });
});

describe("rightmind_get_job", () => {
  async function aliceJob(fields: Record<string, unknown> = {}) {
    return fake.prisma.advisorJob.create({
      data: { userId: "alice", strategyId: "deep-dive", modelTier: "dragon", challenge: "c", ...fields },
    });
  }

  it("returns a finished report straight away", async () => {
    const job = await aliceJob({ status: "DONE", report: "Report text", totalCostUsd: 0.123456, completedAt: new Date() });
    const res = await getJob(alice, { job_id: job.id as string, wait_seconds: 85 });
    expect(res.isError).toBe(false);
    expect(res.summary).toMatchObject({ status: "DONE", cost_usd: 0.1235 });
    expect(res.report?.markdown).toBe("Report text");
  });

  it("waits, polling the database, until the job is DONE", async () => {
    vi.useFakeTimers();
    const job = await aliceJob({ status: "RUNNING" });
    const pending = getJob(alice, { job_id: job.id as string, wait_seconds: 85 });
    await vi.advanceTimersByTimeAsync(10_000);
    Object.assign(fake.jobs[0], { status: "DONE", report: "Done now" });
    await vi.advanceTimersByTimeAsync(2_000);
    const res = await pending;
    expect(res.summary.status).toBe("DONE");
    expect(res.report?.markdown).toBe("Done now");
  });

  it("reports a FAILED job as a tool error with its error", async () => {
    vi.useFakeTimers();
    const job = await aliceJob({ status: "RUNNING" });
    const pending = getJob(alice, { job_id: job.id as string, wait_seconds: 85 });
    await vi.advanceTimersByTimeAsync(4_000);
    Object.assign(fake.jobs[0], { status: "FAILED", error: "Server restarted while this job was running." });
    await vi.advanceTimersByTimeAsync(2_000);
    const res = await pending;
    expect(res.isError).toBe(true);
    expect(res.summary).toMatchObject({ status: "FAILED", error: "Server restarted while this job was running." });
    expect(res.report).toBeUndefined();
  });

  it("returns still_running with progress after the wait", async () => {
    vi.useFakeTimers();
    const progress = JSON.stringify({ currentPhase: "Judging", steps: [{ agentRole: "Judge", status: "running", extra: 1 }] });
    const job = await aliceJob({ status: "RUNNING", progress });
    let settled = false;
    const pending = getJob(alice, { job_id: job.id as string, wait_seconds: 30 }).then((r) => {
      settled = true;
      return r;
    });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    const res = await pending;
    expect(res.isError).toBe(false);
    expect(res.summary).toMatchObject({
      status: "RUNNING",
      still_running: true,
      progress: { current_phase: "Judging", steps: [{ agent_role: "Judge", status: "running" }] },
    });
  });

  it("never waits longer than 85 seconds", async () => {
    vi.useFakeTimers();
    const job = await aliceJob({ status: "RUNNING" });
    let settled = false;
    const pending = getJob(alice, { job_id: job.id as string, wait_seconds: 600 }).then((r) => {
      settled = true;
      return r;
    });
    await vi.advanceTimersByTimeAsync(86_000);
    expect(settled).toBe(true);
    expect((await pending).summary.still_running).toBe(true);
  });

  it("does not show another user's job", async () => {
    const job = await aliceJob({ status: "DONE", report: "secret" });
    const res = await getJob(bob, { job_id: job.id as string, wait_seconds: 0 });
    expect(res.isError).toBe(true);
    expect(res.summary.error_type).toBe("job_not_found");
    expect(JSON.stringify(res)).not.toContain("secret");
  });
});

describe("rightmind_list_jobs", () => {
  it("lists only the caller's own jobs, newest first, with the challenge cut to 100 characters", async () => {
    vi.useFakeTimers();
    await fake.prisma.advisorJob.create({ data: { userId: "alice", strategyId: "deep-dive", challenge: "x".repeat(150) } });
    vi.advanceTimersByTime(1000);
    await fake.prisma.advisorJob.create({ data: { userId: "alice", strategyId: "round-table", challenge: "short" } });
    await fake.prisma.advisorJob.create({ data: { userId: "bob", strategyId: "round-table", challenge: "bob's" } });
    const res = await listJobs(alice, { limit: 10 });
    const jobs = res.summary.jobs as { strategy_id: string; challenge: string }[];
    expect(jobs.map((j) => j.strategy_id)).toEqual(["round-table", "deep-dive"]);
    expect(jobs[1].challenge).toBe(`${"x".repeat(100)}…`);
    expect((await listJobs(alice, { limit: 1 })).summary.jobs).toHaveLength(1);
  });
});
