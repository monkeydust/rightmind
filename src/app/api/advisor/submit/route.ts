/**
 * POST /api/advisor/submit
 *
 * Accepts a challenge submission, creates an AdvisorJob in the database,
 * and kicks off the appropriate orchestrator in the background.
 */

import { prisma } from "@/lib/db";
import { auth } from "@/auth";
import { checkJobInput, maxChallengeChars } from "@/lib/jobs/create-job";
import { orchestrateManagerWorker } from "@/lib/orchestrators/manager-worker";
import { orchestrateParallelAggregate } from "@/lib/orchestrators/parallel-aggregate";
import { orchestrateSequentialDebate } from "@/lib/orchestrators/sequential-debate";
import { orchestrateMultiRoundConsensus } from "@/lib/orchestrators/multi-round-consensus";
import { orchestrateAllAngles } from "@/lib/orchestrators/all-angles";

import type { FileAttachment } from "@/lib/types";

interface SubmitRequest {
  challenge: string;
  strategyId: string;
  executionMode: "instant" | "overnight";
  modelTier?: "premium" | "dragon";
  promptOverrides?: Record<string, string>;
  includeReasoning?: boolean;
  /** Base64 data URL of an uploaded file (e.g. "data:application/pdf;base64,...") */
  fileData?: string;
  /** Original filename */
  fileName?: string;
  /** MIME type of the uploaded file */
  mimeType?: string;
}

export async function POST(request: Request) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return Response.json({ error: "Not authenticated" }, { status: 401 });
    }

    // Check the user has an API key before allowing job submission
    const user = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: { openRouterKey: true },
    });

    if (!user?.openRouterKey) {
      return Response.json(
        { error: "No OpenRouter API key configured. Please add your key in Settings before running a job." },
        { status: 403 }
      );
    }

    const body: SubmitRequest = await request.json();

    // The same check as /api/v1 and MCP. `error` is the sentence the form shows.
    const checked = checkJobInput(body.strategyId, body.challenge, maxChallengeChars());
    if (!checked.ok) {
      const error =
        checked.reason === "challenge_too_long"
          ? `Your question is ${checked.chars.toLocaleString("en-GB")} characters long. The limit is ` +
            `${maxChallengeChars().toLocaleString("en-GB")}. Shorten it, or attach the detail as a file.`
          : {
              challenge_required: "Challenge text is required",
              strategy_required: "Strategy selection is required",
              unknown_strategy: `Unknown strategy: "${body.strategyId}"`,
            }[checked.reason];
      return Response.json({ error, reason: checked.reason }, { status: 400 });
    }
    const { strategy } = checked;

    // Create the job in the database
    const job = await prisma.advisorJob.create({
      data: {
        userId: session.user.id,
        challenge: body.challenge.trim(),
        fileName: body.fileName || null,
        strategyId: body.strategyId,
        executionMode: "instant",
        modelTier: body.modelTier === "dragon" ? "dragon" : "premium",
        status: "PENDING",
        progress: JSON.stringify([]),
      },
    });

    // Build file attachment if present
    const fileAttachment: FileAttachment | undefined =
      body.fileData && body.fileName && body.mimeType
        ? { fileData: body.fileData, fileName: body.fileName, mimeType: body.mimeType }
        : undefined;

    // Fire-and-forget: kick off the orchestrator
    const orchestrationOpts = {
      jobId: job.id,
      strategy,
      challenge: body.challenge.trim(),
      promptOverrides: body.promptOverrides,
      includeReasoning: body.includeReasoning,
      file: fileAttachment,
      modelTier: body.modelTier === "dragon" ? ("dragon" as const) : ("premium" as const),
    };

    // Route to the correct orchestrator based on workflow type
    switch (strategy.workflow) {
      case "manager_worker":
        orchestrateManagerWorker(orchestrationOpts).catch((err) =>
          console.error(`[Orchestrator] manager_worker failed for job ${job.id}:`, err)
        );
        break;
      case "parallel_aggregate":
        orchestrateParallelAggregate(orchestrationOpts).catch((err) =>
          console.error(`[Orchestrator] parallel_aggregate failed for job ${job.id}:`, err)
        );
        break;
      case "sequential_debate":
        orchestrateSequentialDebate(orchestrationOpts).catch((err) =>
          console.error(`[Orchestrator] sequential_debate failed for job ${job.id}:`, err)
        );
        break;
      case "multi_round_consensus":
        orchestrateMultiRoundConsensus(orchestrationOpts).catch((err) =>
          console.error(`[Orchestrator] multi_round_consensus failed for job ${job.id}:`, err)
        );
        break;
      case "all_angles":
        orchestrateAllAngles(orchestrationOpts).catch((err) =>
          console.error(`[Orchestrator] all_angles failed for job ${job.id}:`, err)
        );
        break;
      default:
        await prisma.advisorJob.update({
          where: { id: job.id },
          data: {
            status: "FAILED",
            error: `Orchestrator for workflow "${strategy.workflow}" is not yet implemented.`,
          },
        });
        break;
    }

    return Response.json({
      jobId: job.id,
      status: "PENDING",
      message: "Job created. Analysis starting now.",
    });
  } catch (error) {
    console.error("Failed to submit job:", error);
    return Response.json(
      { error: "Failed to submit challenge" },
      { status: 500 }
    );
  }
}
