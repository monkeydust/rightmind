/**
 * Job creation shared by POST /api/v1/jobs and the MCP server: check the
 * input, store the job, start its orchestrator in the background. The
 * website's form (/api/advisor/submit) stores its own job and shares only
 * checkJobInput.
 */

import { prisma } from "@/lib/db";
import { getStrategyById } from "@/lib/strategies";
import { orchestrateManagerWorker } from "@/lib/orchestrators/manager-worker";
import { orchestrateParallelAggregate } from "@/lib/orchestrators/parallel-aggregate";
import { orchestrateSequentialDebate } from "@/lib/orchestrators/sequential-debate";
import { orchestrateMultiRoundConsensus } from "@/lib/orchestrators/multi-round-consensus";
import { orchestrateAllAngles } from "@/lib/orchestrators/all-angles";
import type { FileAttachment, ModelTier, StrategyConfig } from "@/lib/types";

export type JobRejection = "challenge_required" | "challenge_too_long" | "strategy_required" | "unknown_strategy";

/** `chars` is the length received, given only with "challenge_too_long". */
export type JobRefusal =
  | { ok: false; reason: "challenge_too_long"; chars: number }
  | { ok: false; reason: Exclude<JobRejection, "challenge_too_long"> };

export type CheckedJobInput = { ok: true; strategy: StrategyConfig; challenge: string } | JobRefusal;

export const DEFAULT_MAX_CHALLENGE_CHARS = 200_000;
export const DEFAULT_MAX_API_CHALLENGE_CHARS = 20_000;

/** A whole number of 1 or more from the environment, or the default. */
function charsFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  const limit = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  return Number.isInteger(limit) && limit >= 1 ? limit : fallback;
}

/**
 * The longest question the website's form may submit, in characters, after
 * trimming. MAX_CHALLENGE_CHARS replaces the default. The default is above
 * every question the site had been given when the limit was added (the
 * longest was 165,457). An attached file is not counted: this is the typed
 * text only.
 */
export function maxChallengeChars(): number {
  return charsFromEnv("MAX_CHALLENGE_CHARS", DEFAULT_MAX_CHALLENGE_CHARS);
}

/**
 * The longest question MCP and /api/v1 may submit. MAX_API_CHALLENGE_CHARS
 * replaces the default. It is smaller than the website's on purpose: an
 * agent should send a distilled question, not a transcript.
 */
export function maxApiChallengeChars(): number {
  return charsFromEnv("MAX_API_CHALLENGE_CHARS", DEFAULT_MAX_API_CHALLENGE_CHARS);
}

/**
 * The one check every way of starting a job goes through: the website's
 * form, POST /api/v1/jobs and MCP. The caller passes the length limit of its
 * own door. The challenge is checked first, as v1 always has.
 */
export function checkJobInput(strategyId: unknown, challenge: unknown, maxChars: number): CheckedJobInput {
  if (!challenge || typeof challenge !== "string" || !challenge.trim()) {
    return { ok: false, reason: "challenge_required" };
  }
  const chars = challenge.trim().length;
  if (chars > maxChars) return { ok: false, reason: "challenge_too_long", chars };
  if (!strategyId || typeof strategyId !== "string") {
    return { ok: false, reason: "strategy_required" };
  }
  const strategy = getStrategyById(strategyId);
  if (!strategy) return { ok: false, reason: "unknown_strategy" };
  return { ok: true, strategy, challenge: challenge.trim() };
}

export interface NewJob {
  userId: string;
  strategyId: unknown;
  challenge: unknown;
  /** Defaults to "premium", the table's own default. */
  modelTier?: ModelTier;
  includeReasoning?: boolean;
  webhookUrl?: string | null;
  webhookSecret?: string | null;
  file?: FileAttachment;
  /**
   * The length limit to apply instead of the API's. Only for a question the
   * server built itself (MCP's challenge_job_id), whose caller-written part
   * has already been held to the API's limit.
   */
  maxChars?: number;
}

export type CreateJobResult = { ok: true; jobId: string; status: "PENDING" } | JobRefusal;

export async function createJob(input: NewJob): Promise<CreateJobResult> {
  // createJob is the API's door (v1 and MCP), so it applies the API's limit unless told otherwise.
  const checked = checkJobInput(input.strategyId, input.challenge, input.maxChars ?? maxApiChallengeChars());
  if (!checked.ok) return checked;
  const { strategy, challenge } = checked;
  const modelTier: ModelTier = input.modelTier === "dragon" ? "dragon" : "premium";

  const job = await prisma.advisorJob.create({
    data: {
      userId: input.userId,
      challenge,
      fileName: input.file?.fileName || null,
      strategyId: strategy.id,
      executionMode: "instant",
      modelTier,
      status: "PENDING",
      progress: JSON.stringify([]),
      webhookUrl: input.webhookUrl || null,
      webhookSecret: input.webhookSecret || null,
    },
  });

  const opts = {
    jobId: job.id,
    strategy,
    challenge,
    includeReasoning: !!input.includeReasoning,
    file: input.file,
    modelTier,
  };

  // Fire and forget: the orchestrator records its own failure on the job.
  switch (strategy.workflow) {
    case "manager_worker":
      orchestrateManagerWorker(opts).catch((err) => console.error(err));
      break;
    case "parallel_aggregate":
      orchestrateParallelAggregate(opts).catch((err) => console.error(err));
      break;
    case "sequential_debate":
      orchestrateSequentialDebate(opts).catch((err) => console.error(err));
      break;
    case "multi_round_consensus":
      orchestrateMultiRoundConsensus(opts).catch((err) => console.error(err));
      break;
    case "all_angles":
      orchestrateAllAngles(opts).catch((err) => console.error(err));
      break;
    default:
      await prisma.advisorJob.update({
        where: { id: job.id },
        data: { status: "FAILED", error: "Orchestrator not implemented." },
      });
      break;
  }

  return { ok: true, jobId: job.id, status: "PENDING" };
}
