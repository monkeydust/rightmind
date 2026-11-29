/**
 * Job creation shared by POST /api/v1/jobs and the MCP server: check the
 * input, store the job, start its orchestrator in the background.
 */

import { prisma } from "@/lib/db";
import { getStrategyById } from "@/lib/strategies";
import { orchestrateManagerWorker } from "@/lib/orchestrators/manager-worker";
import { orchestrateParallelAggregate } from "@/lib/orchestrators/parallel-aggregate";
import { orchestrateSequentialDebate } from "@/lib/orchestrators/sequential-debate";
import { orchestrateMultiRoundConsensus } from "@/lib/orchestrators/multi-round-consensus";
import { orchestrateAllAngles } from "@/lib/orchestrators/all-angles";
import type { FileAttachment, ModelTier, StrategyConfig } from "@/lib/types";

export type JobRejection = "challenge_required" | "strategy_required" | "unknown_strategy";

export type CheckedJobInput =
  | { ok: true; strategy: StrategyConfig; challenge: string }
  | { ok: false; reason: JobRejection };

/** The challenge is checked first, as v1 always has. */
export function checkJobInput(strategyId: unknown, challenge: unknown): CheckedJobInput {
  if (!challenge || typeof challenge !== "string" || !challenge.trim()) {
    return { ok: false, reason: "challenge_required" };
  }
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
}

export type CreateJobResult =
  | { ok: true; jobId: string; status: "PENDING" }
  | { ok: false; reason: JobRejection };

export async function createJob(input: NewJob): Promise<CreateJobResult> {
  const checked = checkJobInput(input.strategyId, input.challenge);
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
