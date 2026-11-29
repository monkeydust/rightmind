/**
 * All Angles orchestrator (ensemble meta-strategy).
 *
 * Creates 4 child jobs (one per strategy), runs them in parallel via
 * their native orchestrators, polls for completion, then feeds all 4
 * final reports into a Meta-Judge that produces cross-strategy analysis.
 */

import { prisma } from "@/lib/db";
import { callModel, parseJSON, JUDGE_MAX_TOKENS } from "@/lib/llm";
import { RunLog } from "@/lib/run-log";
import { isJobCancelled, clearCancellation } from "@/lib/cancellation";
import { onJobComplete, onJobFailed, recordedSpend } from "@/lib/job-complete";
import { buildUserContent } from "@/lib/file-content";
import { resolveTierModel } from "@/lib/model-tier";
import { getStrategyById } from "@/lib/strategies";
import { orchestrateParallelAggregate } from "./parallel-aggregate";
import { orchestrateSequentialDebate } from "./sequential-debate";
import { orchestrateManagerWorker } from "./manager-worker";
import { orchestrateMultiRoundConsensus } from "./multi-round-consensus";
import type { StrategyConfig, AgentStepProgress, FileAttachment, ModelTier } from "@/lib/types";

interface OrchestrationOptions {
  jobId: string;
  strategy: StrategyConfig;
  challenge: string;
  promptOverrides?: Record<string, string>;
  includeReasoning?: boolean;
  file?: FileAttachment;
  modelTier?: ModelTier;
}

const CHILD_STRATEGIES = [
  "consensus-board",
  "deep-dive",
  "stress-tester",
  "round-table",
] as const;

const STRATEGY_LABELS: Record<string, string> = {
  "consensus-board": "🏛️ Consensus Board",
  "deep-dive": "🔬 Deep Dive",
  "stress-tester": "⚔️ Stress Tester",
  "round-table": "🤝 Round Table",
};

// ─── Helpers ────────────────────────────────────────────────────────────────

async function updateProgress(
  jobId: string,
  phase: string,
  steps: AgentStepProgress[]
) {
  await prisma.advisorJob.update({
    where: { id: jobId },
    data: {
      progress: JSON.stringify({ currentPhase: phase, steps }),
      status: "RUNNING",
    },
  });
}

function getOrchestrator(workflow: string) {
  switch (workflow) {
    case "parallel_aggregate": return orchestrateParallelAggregate;
    case "manager_worker": return orchestrateManagerWorker;
    case "sequential_debate": return orchestrateSequentialDebate;
    case "multi_round_consensus": return orchestrateMultiRoundConsensus;
    default: throw new Error(`Unknown workflow: ${workflow}`);
  }
}

// ─── Main Orchestrator ──────────────────────────────────────────────────────

export async function orchestrateAllAngles({
  jobId,
  strategy,
  challenge,
  promptOverrides,
  includeReasoning,
  file,
  modelTier = "premium",
}: OrchestrationOptions): Promise<void> {
  const judgeRole = strategy.judge.role;
  // Resolved once: tier pin applied, file-swap applied. Used for the progress
  // step, the actual call, and the stored transcript row so all three agree.
  const metaJudgeModel = resolveTierModel(strategy.judge, modelTier, file);

  // Build steps: one per child strategy + meta-judge
  const steps: AgentStepProgress[] = [
    ...CHILD_STRATEGIES.map((sid) => ({
      agentRole: STRATEGY_LABELS[sid],
      agentModel: "multi-agent",
      status: "pending" as const,
    })),
    {
      agentRole: "🔮 Meta-Judge",
      agentModel: metaJudgeModel,
      status: "pending" as const,
    },
  ];

  try {
    let totalCostUsd = 0;
    // Sources, retries and cut-short answers of this job's calls.
    const run = new RunLog();
    let totalTokens = 0;

    await updateProgress(jobId, "launching", steps);

    // ───────────────────────────────────────────────────────────────────────
    // PHASE 1: Create child jobs and launch all 4 strategies in parallel
    // ───────────────────────────────────────────────────────────────────────
    console.log(`[Job ${jobId}] All Angles: Launching 4 strategies in parallel...`);
    if (isJobCancelled(jobId)) throw new Error("Job cancelled by user");

    const childJobIds: string[] = [];

    // Get parent job's userId to assign to child jobs
    const parentJob = await prisma.advisorJob.findUnique({
      where: { id: jobId },
      select: { userId: true },
    });

    // Create all child jobs first (sequential — fast DB writes)
    for (let idx = 0; idx < CHILD_STRATEGIES.length; idx++) {
      const strategyId = CHILD_STRATEGIES[idx];
      const childJob = await prisma.advisorJob.create({
        data: {
          userId: parentJob?.userId,
          challenge,
          strategyId,
          executionMode: "instant",
          modelTier,
          status: "PENDING",
          progress: JSON.stringify([]),
          parentJobId: jobId,
        },
      });
      childJobIds[idx] = childJob.id;
    }

    // Mark ALL strategies as running in one write — so the UI shows them all active immediately
    const now = new Date().toISOString();
    for (const step of steps.slice(0, CHILD_STRATEGIES.length)) {
      step.status = "running";
      step.startedAt = now;
    }
    await updateProgress(jobId, "running", steps);

    // Now launch all orchestrators in parallel
    await Promise.all(
      CHILD_STRATEGIES.map(async (strategyId, idx) => {
        const childStrategy = getStrategyById(strategyId);
        if (!childStrategy) throw new Error(`Strategy not found: ${strategyId}`);

        // Launch the child orchestrator
        const orchestrate = getOrchestrator(childStrategy.workflow);
        try {
          await orchestrate({
            jobId: childJobIds[idx],
            strategy: childStrategy,
            challenge,
            promptOverrides,
            includeReasoning,
            file,
            modelTier,
          });
        } catch (err) {
          console.error(`[All Angles] ${strategyId} threw:`, err);
        }
        // Child orchestrators catch their own errors and record FAILED/CANCELLED
        // on the child job instead of throwing, so a normal return does NOT mean
        // success. The child job's stored status is the source of truth.
        const child = await prisma.advisorJob.findUnique({
          where: { id: childJobIds[idx] },
          select: { status: true, report: true },
        });
        const succeeded = child?.status === "DONE" && !!child.report;
        steps[idx].status = succeeded ? "done" : "failed";
        steps[idx].completedAt = new Date().toISOString();
        if (succeeded) console.log(`[Job ${jobId}] ${STRATEGY_LABELS[strategyId]} done.`);
        else console.error(`[All Angles] ${strategyId} did not complete (status: ${child?.status ?? "missing"}).`);

        await updateProgress(jobId, "running", steps);
      })
    );

    // ───────────────────────────────────────────────────────────────────────
    // Check: at least 3 of 4 must succeed
    // ───────────────────────────────────────────────────────────────────────
    const successCount = steps.slice(0, 4).filter((s) => s.status === "done").length;
    if (successCount < 3) {
      throw new Error(
        `Only ${successCount}/4 strategies completed. Need at least 3 for meaningful meta-analysis.`
      );
    }

    // ───────────────────────────────────────────────────────────────────────
    // PHASE 2: Collect reports from child jobs
    // ───────────────────────────────────────────────────────────────────────
    const childJobs = await prisma.advisorJob.findMany({
      where: { id: { in: childJobIds } },
      select: { id: true, strategyId: true, status: true, report: true },
    });

    const strategyReports = childJobs
      .filter((j) => j.status === "DONE" && j.report)
      .map((j) => ({
        strategyId: j.strategyId,
        label: STRATEGY_LABELS[j.strategyId] || j.strategyId,
        report: j.report!,
      }));

    if (strategyReports.length < 3) {
      throw new Error(
        `Only ${strategyReports.length}/4 strategy reports available. Need at least 3 for meaningful meta-analysis.`
      );
    }

    console.log(`[Job ${jobId}] All Angles: ${strategyReports.length} reports collected. Running Meta-Judge...`);

    // ───────────────────────────────────────────────────────────────────────
    // PHASE 3: Meta-Judge cross-strategy synthesis
    // ───────────────────────────────────────────────────────────────────────
    if (isJobCancelled(jobId)) throw new Error("Job cancelled by user");
    const metaIdx = steps.length - 1;
    steps[metaIdx].status = "running";
    steps[metaIdx].startedAt = new Date().toISOString();
    await updateProgress(jobId, "meta-synthesis", steps);

    const judgePrompt = strategy.judge.systemPrompt;

    const reportsText = strategyReports
      .map((r) => `# ${r.label} Report\n\n${r.report}`)
      .join("\n\n===\n\n");

    // The judge prompt assumes four reports. If only three arrived, say so
    // explicitly so the judge doesn't invent a verdict for the missing one.
    const missing = CHILD_STRATEGIES.filter(
      (sid) => !strategyReports.some((r) => r.strategyId === sid)
    ).map((sid) => STRATEGY_LABELS[sid]);
    const missingNote = missing.length
      ? `\n\n===\n\n# Missing Strategies\n\nOnly ${strategyReports.length} of ${CHILD_STRATEGIES.length} strategies completed. These did NOT produce a report: ${missing.join(", ")}. Do not include them in strategy_verdicts or key_dimensions, do not infer what they would have concluded, and compute alignment over the ${strategyReports.length} strategies that did report.`
      : "";

    const judgeUserMsg = `# Original Challenge\n\n${challenge}\n\n===\n\n# Strategy Reports\n\n${reportsText}${missingNote}`;

    const judgeResponse = await callModel(
      metaJudgeModel,
      [
        { role: "system", content: judgePrompt },
        { role: "user", content: await buildUserContent(judgeUserMsg, file) },
      ],
      { json: true, max_tokens: JUDGE_MAX_TOKENS, deep: true, includeReasoning }
    );

    // Save meta-judge response
    await prisma.agentResponse.create({
      data: {
        jobId,
        agentRole: judgeRole,
        agentModel: metaJudgeModel,
        round: 1,
        phase: "meta-synthesis",
        prompt: judgePrompt,
        response: judgeResponse.content,
        reasoning: judgeResponse.reasoning || null,
        tokens: judgeResponse.usage.total_tokens,
        promptTokens: judgeResponse.usage.prompt_tokens,
        completionTokens: judgeResponse.usage.completion_tokens,
        costUsd: judgeResponse.usage.costUsd,
        durationMs: judgeResponse._durationMs || 0,
        ...run.record(judgeRole, 1, judgeResponse),
      },
    });

    totalCostUsd += judgeResponse.usage.costUsd;
    totalTokens += judgeResponse.usage.total_tokens;

    // Sum child job costs from the DB
    const childCosts = await prisma.advisorJob.aggregate({
      where: { id: { in: childJobIds } },
      _sum: { totalCostUsd: true, totalTokens: true },
    });
    totalCostUsd += childCosts._sum.totalCostUsd ?? 0;
    totalTokens += childCosts._sum.totalTokens ?? 0;

    steps[metaIdx].status = "done";
    steps[metaIdx].completedAt = new Date().toISOString();

    // ───────────────────────────────────────────────────────────────────────
    // DONE: Store the JSON meta-synthesis as the report
    // Also store child job IDs for the frontend to look up
    // ───────────────────────────────────────────────────────────────────────
    const reportPayload = JSON.stringify({
      _type: "all-angles",
      childJobIds: childJobIds,
      metaSynthesis: parseJSON(judgeResponse.content),
    });

    await prisma.advisorJob.update({
      where: { id: jobId },
      data: {
        status: "DONE",
        report: reportPayload,
        completedAt: new Date(),
        totalCostUsd,
        totalTokens,
        progress: JSON.stringify({ currentPhase: "done", steps }),
      },
    });

    console.log(`[Job ${jobId}] ✅ All Angles complete.`);
    clearCancellation(jobId);
    await onJobComplete(jobId);
  } catch (error) {
    const cancelled = isJobCancelled(jobId);
    clearCancellation(jobId);
    const status = cancelled ? "CANCELLED" : "FAILED";
    const spend = await recordedSpend(jobId);
    const phase = cancelled ? "cancelled" : "failed";
    if (cancelled) console.log(`[Job ${jobId}] 🛑 All Angles cancelled.`);
    else console.error(`[Job ${jobId}] ❌ All Angles failed:`, error);
    await prisma.advisorJob.update({
      where: { id: jobId },
      data: {
        status,
        ...spend,
        error: cancelled ? undefined : (error instanceof Error ? error.message : String(error)),
        progress: JSON.stringify({
          currentPhase: phase,
          steps: steps.map((s) =>
            s.status === "running" ? { ...s, status: phase } : s
          ),
        }),
      },
    });

    if (!cancelled) {
      await onJobFailed(jobId);
    }
  }
}
