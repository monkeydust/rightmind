/**
 * What the RightMind MCP tools do. No MCP types here: each function takes the
 * authenticated caller and plain arguments, and returns a ToolResult that
 * server.ts turns into an MCP reply.
 *
 * Nothing is kept in memory between calls except a per-user lock. Waits poll
 * the database, so a job started by one call can be collected by another.
 */

import { prisma } from "@/lib/db";
import { checkJobInput, createJob, maxApiChallengeChars, maxChallengeChars } from "@/lib/jobs/create-job";
import { getAllStrategies } from "@/lib/strategies";
import type { ModelTier } from "@/lib/types";
import { buildChallengeQuestion } from "./challenge-job";
import { reportAsMarkdown } from "./report";

/** The client (Hermes) gives a tool call 120 seconds, so stop waiting well before that. */
export const MAX_WAIT_SECONDS = 85;
const POLL_INTERVAL_MS = 2_000;
/** A repeat of the same request inside this window returns the first job. */
const DUPLICATE_WINDOW_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DAILY_LIMIT = 10;
/** Premium costs several times more per job (a measured All Angles: $6.43 against $1.61). */
const DEFAULT_DAILY_PREMIUM_LIMIT = 3;
const FINISHED = new Set(["DONE", "FAILED", "CANCELLED"]);

/**
 * Measured Dragon runs: Consensus Board $0.06 (2026-07-30) and $0.32, Deep Dive
 * $0.53 (both 2026-11-28), All Angles $0.53 (2026-07-30). Premium was 7 to 14
 * times dearer on the two strategies run on both.
 */
const DRAGON_COST = "Roughly 7 to 14 times cheaper than premium. Measured runs cost $0.06 to $0.53.";

export interface Caller {
  id: string;
  openRouterKey: string | null;
  /** The API key is read-only: it may list and read, and never start a job. */
  readOnly?: boolean;
}

export interface ToolResult {
  isError: boolean;
  /** Facts about the call, for the first text block and the structured content. */
  summary: Record<string, unknown>;
  /** A finished job's report: model output, passed on as data with nothing added. */
  report?: { markdown: string; structured?: unknown };
}

function toolError(errorType: string, message: string): ToolResult {
  return { isError: true, summary: { status: "error", error_type: errorType, message } };
}

/** A whole number of 0 or more from the environment, or the default. */
function limitFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  const limit = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  return Number.isInteger(limit) && limit >= 0 ? limit : fallback;
}

/** Jobs of either tier a user may have in 24 hours before MCP stops starting more. */
export function dailyJobLimit(): number {
  return limitFromEnv("MCP_DAILY_JOB_LIMIT", DEFAULT_DAILY_LIMIT);
}

/** Premium jobs within that. Both limits must have room for a premium job to start. */
export function dailyPremiumLimit(): number {
  return limitFromEnv("MCP_DAILY_PREMIUM_LIMIT", DEFAULT_DAILY_PREMIUM_LIMIT);
}

/** The two limits, as the tools state them. */
export function limitsSentence(): string {
  return (
    `Limits for jobs started through MCP, per account in any 24 hours: ${dailyJobLimit()} jobs in total, ` +
    `of which at most ${dailyPremiumLimit()} on the premium tier. Jobs started on the website count towards both.`
  );
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// One start_job at a time per user, so two identical calls arriving together
// cannot both pass the duplicate check and start two paid jobs.
const startQueue = new Map<string, Promise<unknown>>();
async function oneAtATime<T>(userId: string, work: () => Promise<T>): Promise<T> {
  const before = startQueue.get(userId) ?? Promise.resolve();
  const run = before.then(work, work);
  const settled = run.catch(() => undefined);
  startQueue.set(userId, settled);
  try {
    return await run;
  } finally {
    if (startQueue.get(userId) === settled) startQueue.delete(userId);
  }
}

// ─── Reading jobs ───────────────────────────────────────────────────────────

const JOB_FIELDS = {
  id: true,
  strategyId: true,
  modelTier: true,
  status: true,
  progress: true,
  report: true,
  error: true,
  totalCostUsd: true,
  createdAt: true,
  completedAt: true,
} as const;

type JobRow = {
  id: string;
  strategyId: string;
  modelTier: string;
  status: string;
  progress: string;
  report: string | null;
  error: string | null;
  totalCostUsd: number;
  createdAt: Date;
  completedAt: Date | null;
};

/** The caller's own job, or null. Someone else's job is the same as no job. */
function loadJob(userId: string, jobId: string): Promise<JobRow | null> {
  return prisma.advisorJob.findFirst({ where: { id: jobId, userId }, select: JOB_FIELDS });
}

/** Polls until the job finishes or the time is up, and returns it as it then is. */
async function waitForJob(userId: string, jobId: string, waitMs: number): Promise<JobRow | null> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const job = await loadJob(userId, jobId);
    const left = deadline - Date.now();
    if (!job || FINISHED.has(job.status) || left <= 0) return job;
    await sleep(Math.min(POLL_INTERVAL_MS, left));
  }
}

function progressOf(raw: string) {
  let parsed: { currentPhase?: unknown; steps?: unknown } = {};
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value)) parsed = value;
  } catch {
    // not JSON: report no progress
  }
  const steps = Array.isArray(parsed.steps) ? parsed.steps : [];
  return {
    current_phase: typeof parsed.currentPhase === "string" ? parsed.currentPhase : null,
    steps: steps.map((s: { agentRole?: unknown; status?: unknown }) => ({
      agent_role: s?.agentRole ?? null,
      status: s?.status ?? null,
    })),
  };
}

function describeJob(job: JobRow, note?: string, challengedJobId?: string): ToolResult {
  const facts: Record<string, unknown> = {
    job_id: job.id,
    ...(challengedJobId ? { challenged_job_id: challengedJobId } : {}),
    status: job.status,
    strategy_id: job.strategyId,
    tier: job.modelTier,
    created_at: job.createdAt.toISOString(),
    cost_usd: Number(job.totalCostUsd.toFixed(4)),
    ...(note ? { note } : {}),
  };

  if (job.status === "DONE") {
    return {
      isError: false,
      summary: { ...facts, completed_at: job.completedAt?.toISOString() ?? null },
      report: reportAsMarkdown(job.report ?? ""),
    };
  }
  if (job.status === "FAILED") {
    return {
      isError: true,
      summary: {
        ...facts,
        error: job.error ?? "The job failed without recording why.",
        message:
          "This job failed and produced no report. The cost shown is what its model calls had spent. " +
          "Starting the same request again within 10 minutes returns this failed job; after that it starts a new paid job.",
      },
    };
  }
  if (job.status === "CANCELLED") {
    return { isError: false, summary: { ...facts, message: "This job was cancelled and has no report." } };
  }
  return {
    isError: false,
    summary: {
      ...facts,
      still_running: true,
      progress: progressOf(job.progress),
      message:
        `The job is still running. Call rightmind_get_job with job_id "${job.id}" to wait for it. ` +
        "That only waits for this job; it never starts or pays for another.",
    },
  };
}

// ─── Tools ──────────────────────────────────────────────────────────────────

export function listStrategies(): ToolResult {
  return {
    isError: false,
    summary: {
      default_tier: "dragon",
      daily_limits: {
        jobs: dailyJobLimit(),
        premium_jobs: dailyPremiumLimit(),
        note: "Per account, in any 24 hours, for jobs started through MCP. Jobs started on the website count towards both.",
      },
      strategies: getAllStrategies().map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description,
        best_for: s.bestFor,
        typical_time: s.estimatedLatency?.instant ?? null,
        rough_cost: { premium: s.estimatedCost?.instant ?? null, dragon: DRAGON_COST },
      })),
    },
  };
}

function tooLong(what: string, chars: number, limit: number, advice: string): ToolResult {
  return {
    isError: true,
    summary: {
      status: "error",
      error_type: "challenge_too_long",
      message: `${what} is ${chars} characters; the limit is ${limit}. No job was started. ${advice}`,
      max_chars: limit,
      received_chars: chars,
    },
  };
}

/**
 * The question for a job that challenges an earlier one: the caller's own
 * finished job, laid out in the fixed template with the caller's text, if
 * any, as an extra instruction. Someone else's job is the same as no job.
 */
async function challengeQuestion(
  caller: Caller,
  earlierJobId: string,
  extra: string
): Promise<{ question: string } | { refused: ToolResult }> {
  const earlier = await prisma.advisorJob.findFirst({
    where: { id: earlierJobId, userId: caller.id },
    select: { id: true, strategyId: true, modelTier: true, status: true, challenge: true, report: true, createdAt: true, completedAt: true },
  });
  if (!earlier) {
    return {
      refused: toolError(
        "job_not_found",
        `No job with id "${earlierJobId}" belongs to this account, so there is nothing to challenge. No job was started. ` +
          "rightmind_list_jobs shows the account's recent jobs."
      ),
    };
  }
  if (earlier.status !== "DONE" || !earlier.report?.trim()) {
    const why =
      earlier.status === "DONE"
        ? "its status is DONE but it has no stored report"
        : `its status is ${earlier.status}`;
    return {
      refused: {
        isError: true,
        summary: {
          status: "error",
          error_type: "job_not_done",
          message:
            `Job ${earlier.id} cannot be challenged: ${why}. Only a finished job with a report can be. No job was started. ` +
            (FINISHED.has(earlier.status)
              ? "Choose another job."
              : "Wait for it with rightmind_get_job, then call again."),
          challenged_job_id: earlier.id,
          challenged_job_status: earlier.status,
        },
      },
    };
  }
  return { question: buildChallengeQuestion({ ...earlier, report: earlier.report }, extra) };
}

export async function startJob(
  caller: Caller,
  args: { strategy_id: string; challenge?: string; challenge_job_id?: string; tier: ModelTier; wait: boolean }
): Promise<ToolResult> {
  // A read key is never offered this tool. This is the second lock, should it be reached anyway.
  if (caller.readOnly) {
    return toolError(
      "read_only_key",
      "This RightMind API key is read-only, so it cannot start jobs. No job was started. " +
        "The user must create a key with full access in RightMind under Settings."
    );
  }

  if (!caller.openRouterKey) {
    return toolError(
      "no_openrouter_key",
      "This RightMind account has no OpenRouter API key, so it cannot run jobs. No job was started. " +
        "The user must add a key in RightMind under Settings."
    );
  }

  const ownText = typeof args.challenge === "string" ? args.challenge.trim() : "";
  const earlierJobId = typeof args.challenge_job_id === "string" ? args.challenge_job_id.trim() : "";
  if (!ownText && !earlierJobId) {
    return toolError(
      "invalid_input",
      "challenge is empty and no challenge_job_id was given. No job was started. Pass the question or decision to " +
        "analyse, or the job_id of a finished job to challenge."
    );
  }

  // What the caller wrote is held to the API's limit, with or without an earlier job.
  const apiLimit = maxApiChallengeChars();
  if (ownText.length > apiLimit) {
    return tooLong(
      "challenge",
      ownText.length,
      apiLimit,
      "Shorten it to the question and the context the models need, then call again."
    );
  }

  let question = ownText;
  // A question built here holds a whole report, so it gets the website's limit.
  let questionLimit = apiLimit;
  if (earlierJobId) {
    const built = await challengeQuestion(caller, earlierJobId, ownText);
    if ("refused" in built) return built.refused;
    question = built.question;
    questionLimit = maxChallengeChars();
  }

  const checked = checkJobInput(args.strategy_id, question, questionLimit);
  if (!checked.ok) {
    if (checked.reason === "challenge_required") {
      return toolError("invalid_input", "challenge is empty. No job was started. Pass the question or decision to analyse.");
    }
    if (checked.reason === "challenge_too_long") {
      return tooLong(
        `The question built from job ${earlierJobId} (its original question, its report and your challenge)`,
        checked.chars,
        questionLimit,
        "That job is too long to challenge this way; no shorter call will work."
      );
    }
    const ids = getAllStrategies().map((s) => s.id).join(", ");
    return toolError(
      "unknown_strategy",
      `"${args.strategy_id}" is not a strategy. No job was started. Use one of: ${ids}. ` +
        "rightmind_list_strategies describes each one."
    );
  }
  const { strategy, challenge } = checked;
  const tier: ModelTier = args.tier === "premium" ? "premium" : "dragon";

  type Started =
    | { jobId: string; reused: boolean }
    | { hit: "jobs" | "premium"; limit: number; used: number; premiumLimit: number; premiumUsed: number | null };
  const started = await oneAtATime(caller.id, async (): Promise<Started> => {
    const now = Date.now();
    const sameRequest = await prisma.advisorJob.findFirst({
      where: {
        userId: caller.id,
        strategyId: strategy.id,
        modelTier: tier,
        challenge,
        parentJobId: null,
        OR: [
          { status: { in: ["PENDING", "RUNNING"] } },
          { createdAt: { gte: new Date(now - DUPLICATE_WINDOW_MS) } },
        ],
      },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    if (sameRequest) return { jobId: sameRequest.id, reused: true };

    const since = new Date(now - DAY_MS);
    const limit = dailyJobLimit();
    const premiumLimit = dailyPremiumLimit();
    const used = await prisma.advisorJob.count({
      where: { userId: caller.id, parentJobId: null, createdAt: { gte: since } },
    });
    if (used >= limit) return { hit: "jobs", limit, used, premiumLimit, premiumUsed: null };

    // Premium has its own, smaller allowance inside the total.
    if (tier === "premium") {
      const premiumUsed = await prisma.advisorJob.count({
        where: { userId: caller.id, parentJobId: null, modelTier: "premium", createdAt: { gte: since } },
      });
      if (premiumUsed >= premiumLimit) return { hit: "premium", limit, used, premiumLimit, premiumUsed };
    }

    const created = await createJob({
      userId: caller.id,
      strategyId: strategy.id,
      challenge,
      modelTier: tier,
      maxChars: questionLimit,
    });
    if (!created.ok) throw new Error(`createJob rejected a checked request: ${created.reason}`);
    return { jobId: created.jobId, reused: false };
  });

  if (!("jobId" in started)) {
    const readOnly = "Finished jobs can still be read with rightmind_get_job and rightmind_list_jobs.";
    if (started.hit === "premium") {
      return toolError(
        "daily_premium_limit_reached",
        `The premium limit was hit: this account has started ${started.premiumUsed} premium jobs in the last 24 hours ` +
          `and the limit for premium jobs started through MCP is ${started.premiumLimit}. No job was started and ` +
          `nothing was charged. The total limit still has room (${started.used} of ${started.limit} jobs used), so the ` +
          'same request with tier "dragon" can run now; ask the user before switching tier. ' +
          `Do not retry premium today. ${readOnly}`
      );
    }
    return toolError(
      "daily_limit_reached",
      `The total limit was hit: this account has started ${started.used} jobs in the last 24 hours and the limit ` +
        `for jobs started through MCP is ${started.limit}, on any tier. No job was started and nothing was charged. ` +
        `Do not retry today; tell the user. ${readOnly}`
    );
  }

  const job = await waitForJob(caller.id, started.jobId, args.wait ? MAX_WAIT_SECONDS * 1000 : 0);
  if (!job) return toolError("job_not_found", `Job ${started.jobId} was started but can no longer be found.`);
  return describeJob(
    job,
    started.reused
      ? "An identical request was already made in the last 10 minutes or is still running. This is that job; no new job was started."
      : undefined,
    earlierJobId || undefined
  );
}

export async function getJob(
  caller: Caller,
  args: { job_id: string; wait_seconds: number }
): Promise<ToolResult> {
  const seconds = Number.isFinite(args.wait_seconds) ? args.wait_seconds : MAX_WAIT_SECONDS;
  const waitMs = Math.min(Math.max(seconds, 0), MAX_WAIT_SECONDS) * 1000;
  const job = await waitForJob(caller.id, args.job_id, waitMs);
  if (!job) {
    return toolError(
      "job_not_found",
      `No job with id "${args.job_id}" belongs to this account. rightmind_list_jobs shows the account's recent jobs.`
    );
  }
  return describeJob(job);
}

export async function listJobs(caller: Caller, args: { limit: number }): Promise<ToolResult> {
  const limit = Math.min(Math.max(Math.trunc(args.limit) || 10, 1), 50);
  const jobs = await prisma.advisorJob.findMany({
    where: { userId: caller.id, parentJobId: null },
    orderBy: { createdAt: "desc" },
    take: limit,
    select: {
      id: true,
      strategyId: true,
      modelTier: true,
      status: true,
      createdAt: true,
      totalCostUsd: true,
      challenge: true,
    },
  });
  return {
    isError: false,
    summary: {
      jobs: jobs.map((j) => ({
        job_id: j.id,
        strategy_id: j.strategyId,
        tier: j.modelTier,
        status: j.status,
        created_at: j.createdAt.toISOString(),
        cost_usd: Number(j.totalCostUsd.toFixed(4)),
        challenge: j.challenge.length > 100 ? `${j.challenge.slice(0, 100)}…` : j.challenge,
      })),
    },
  };
}
