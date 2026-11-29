/**
 * Manager-Worker orchestrator (Deep Dive strategy).
 *
 * Phase 1: Manager decomposes the challenge into 3-5 sub-tasks (JSON output)
 * Phase 2: Specialist Worker executes each sub-task in parallel
 * Phase 3: Manager reviews all worker outputs → final comprehensive report
 */

import { prisma } from "@/lib/db";
import { callModel, parseJSON, MIN_ANSWER_CHARS, WORKER_MAX_TOKENS, JUDGE_MAX_TOKENS } from "@/lib/llm";
import { RunLog } from "@/lib/run-log";
import { isJobCancelled, clearCancellation } from "@/lib/cancellation";
import { onJobComplete, onJobFailed, recordedSpend } from "@/lib/job-complete";
import { buildUserContent } from "@/lib/file-content";
import { resolveModelForRole } from "@/lib/model-tier";
import type {
  StrategyConfig,
  AgentStepProgress,
  ManagerDecomposition,
  FileAttachment,
  ModelTier,
} from "@/lib/types";

interface OrchestrationOptions {
  jobId: string;
  strategy: StrategyConfig;
  challenge: string;
  promptOverrides?: Record<string, string>;
  includeReasoning?: boolean;
  file?: FileAttachment;
  modelTier?: ModelTier;
}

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

function getPrompt(
  strategy: StrategyConfig,
  role: string,
  overrides?: Record<string, string>
): string {
  if (overrides?.[role]) return overrides[role];

  const agent = strategy.agents.find((a) => a.role === role);
  if (agent) return agent.systemPrompt;

  if (strategy.judge.role === role) return strategy.judge.systemPrompt;

  throw new Error(`No prompt found for role: ${role}`);
}

// ─── Main Orchestrator ──────────────────────────────────────────────────────

export async function orchestrateManagerWorker({
  jobId,
  strategy,
  challenge,
  promptOverrides,
  includeReasoning,
  file,
  modelTier = "premium",
}: OrchestrationOptions): Promise<void> {
  const managerRole = "Manager";
  const workerRole = "Specialist Worker";
  const judgeRole = strategy.judge.role;
  const maxSubTasks = strategy.maxSubTasks ?? 5;

  const steps: AgentStepProgress[] = [
    { agentRole: managerRole, agentModel: resolveModelForRole(strategy, managerRole, modelTier, file), status: "pending" },
    { agentRole: workerRole, agentModel: resolveModelForRole(strategy, workerRole, modelTier, file), status: "pending" },
    { agentRole: judgeRole, agentModel: resolveModelForRole(strategy, judgeRole, modelTier, file), status: "pending" },
  ];

  try {
    let totalCostUsd = 0;
    // Sources, retries and cut-short answers of this job's calls.
    const run = new RunLog();
    let totalTokens = 0;

    // ───────────────────────────────────────────────────────────────────────
    // PHASE 1: Manager decomposes the challenge
    // ───────────────────────────────────────────────────────────────────────
    console.log(`[Job ${jobId}] Phase 1: Manager decomposing challenge...`);
    steps[0].status = "running";
    steps[0].startedAt = new Date().toISOString();
    await updateProgress(jobId, "decompose", steps);

    const managerPrompt = getPrompt(strategy, managerRole, promptOverrides);
    const managerModel = resolveModelForRole(strategy, managerRole, modelTier, file);
    const managerMessages = [
      { role: "system" as const, content: managerPrompt },
      { role: "user" as const, content: await buildUserContent(challenge, file) },
    ];

    // Retry loop: if the model returns truncated/invalid JSON, try once more
    let managerResponse;
    let decomposition: ManagerDecomposition | undefined;

    for (let attempt = 0; attempt < 2; attempt++) {
      managerResponse = await callModel(
        managerModel,
        managerMessages,
        { json: true, max_tokens: 16384, includeReasoning }
      );

      try {
        decomposition = parseJSON(managerResponse.content);
        break; // Success — exit retry loop
      } catch {
        console.warn(`[Job ${jobId}] Manager JSON parse failed (attempt ${attempt + 1}/2). Response length: ${managerResponse.content.length} chars`);
        if (attempt === 1) {
          throw new Error(
            `Manager returned invalid JSON after 2 attempts. Response length: ${managerResponse.content.length} chars`
          );
        }
      }
    }

    if (!decomposition) {
      throw new Error("Manager decomposition failed unexpectedly.");
    }

    // Save the manager response
    await prisma.agentResponse.create({
      data: {
        jobId,
        agentRole: managerRole,
        agentModel: managerModel,
        round: 1,
        phase: "decompose",
        prompt: managerPrompt,
        response: managerResponse!.content,
        reasoning: managerResponse!.reasoning || null,
        tokens: managerResponse!.usage.total_tokens,
        promptTokens: managerResponse!.usage.prompt_tokens,
        completionTokens: managerResponse!.usage.completion_tokens,
        costUsd: managerResponse!.usage.costUsd,
        durationMs: managerResponse!._durationMs || 0,
        ...run.record(managerRole, 1, managerResponse!),
      },
    });

    totalCostUsd += managerResponse!.usage.costUsd;
    totalTokens += managerResponse!.usage.total_tokens;

    if (!decomposition.sub_tasks || decomposition.sub_tasks.length === 0) {
      throw new Error("Manager produced zero sub-tasks.");
    }

    // Cap at maxSubTasks
    const subTasks = decomposition.sub_tasks.slice(0, maxSubTasks);

    steps[0].status = "done";
    steps[0].completedAt = new Date().toISOString();
    console.log(
      `[Job ${jobId}] Phase 1 complete: ${subTasks.length} sub-tasks. Summary: ${decomposition.challenge_summary}`
    );

    // Update steps to include individual worker tasks
    const workerSteps: AgentStepProgress[] = subTasks.map((t) => ({
      agentRole: `${workerRole} — ${t.title}`,
      agentModel: resolveModelForRole(strategy, workerRole, modelTier, file),
      status: "pending" as const,
    }));

    const fullSteps = [steps[0], ...workerSteps, steps[2]];
    await updateProgress(jobId, "execute", fullSteps);

    // ───────────────────────────────────────────────────────────────────────
    // PHASE 2: Workers execute sub-tasks in parallel
    if (isJobCancelled(jobId)) throw new Error("Job cancelled by user");
    // ───────────────────────────────────────────────────────────────────────
    console.log(`[Job ${jobId}] Phase 2: Executing ${subTasks.length} sub-tasks in parallel...`);

    const workerPrompt = getPrompt(strategy, workerRole, promptOverrides);
    const workerModel = resolveModelForRole(strategy, workerRole, modelTier, file);

    const workerResults = await Promise.all(
      subTasks.map(async (task, idx) => {
        // Mark this worker as running
        workerSteps[idx].status = "running";
        workerSteps[idx].startedAt = new Date().toISOString();
        const currentSteps = [steps[0], ...workerSteps, steps[2]];
        await updateProgress(jobId, "execute", currentSteps);

        const taskPromptForWorker = `## Sub-Task ${task.id}: ${task.title}\n\n${task.description}\n\n**Expertise needed:** ${task.expertise_needed}\n**Expected output:** ${task.expected_output}`;

        const workerResponse = await callModel(
          workerModel,
          [
            { role: "system", content: workerPrompt },
            { role: "user", content: await buildUserContent(taskPromptForWorker, file) },
          ],
          { temperature: 0.6, max_tokens: WORKER_MAX_TOKENS, minChars: MIN_ANSWER_CHARS, includeReasoning }
        );

        // Save worker response
        await prisma.agentResponse.create({
          data: {
            jobId,
            agentRole: `${workerRole} — Task ${task.id}`,
            agentModel: workerModel,
            round: 1,
            phase: "execute",
            prompt: `${workerPrompt}\n\n---\n\n${taskPromptForWorker}`,
            response: workerResponse.content,
            reasoning: workerResponse.reasoning || null,
            tokens: workerResponse.usage.total_tokens,
            promptTokens: workerResponse.usage.prompt_tokens,
            completionTokens: workerResponse.usage.completion_tokens,
            costUsd: workerResponse.usage.costUsd,
            durationMs: workerResponse._durationMs || 0,
            ...run.record(`${workerRole} — Task ${task.id}`, 1, workerResponse),
          },
        });

        totalCostUsd += workerResponse.usage.costUsd;
        totalTokens += workerResponse.usage.total_tokens;

        // Mark done
        workerSteps[idx].status = "done";
        workerSteps[idx].completedAt = new Date().toISOString();
        const updatedSteps = [steps[0], ...workerSteps, steps[2]];
        await updateProgress(jobId, "execute", updatedSteps);

        console.log(`[Job ${jobId}] Worker ${idx + 1}/${subTasks.length} done: "${task.title}"`);
        return { task, response: workerResponse.content };
      })
    );

    // ───────────────────────────────────────────────────────────────────────
    // PHASE 3: Manager review (Judge)
    if (isJobCancelled(jobId)) throw new Error("Job cancelled by user");
    // ───────────────────────────────────────────────────────────────────────
    console.log(`[Job ${jobId}] Phase 3: Manager reviewing all worker outputs...`);
    const judgeIdx = fullSteps.length - 1;
    fullSteps[judgeIdx].status = "running";
    fullSteps[judgeIdx].startedAt = new Date().toISOString();
    await updateProgress(jobId, "review", fullSteps);

    const judgePrompt = getPrompt(strategy, judgeRole, promptOverrides);

    // Build the context for the judge: original challenge + all worker outputs
    const workerOutputs = workerResults
      .map(
        (r) =>
          `## Sub-Task ${r.task.id}: ${r.task.title}\n\n**Expertise:** ${r.task.expertise_needed}\n\n### Specialist Output:\n${r.response}`
      )
      .join("\n\n---\n\n");

    const judgeUserMessage = `# Original Challenge\n\n${challenge}\n\n---\n\n# Manager's Decomposition\n\n**Summary:** ${decomposition.challenge_summary}\n**Rationale:** ${decomposition.decomposition_rationale}\n\n---\n\n# Specialist Worker Outputs\n\n${workerOutputs}`;

    const judgeResponse = await callModel(
      resolveModelForRole(strategy, judgeRole, modelTier, file),
      [
        { role: "system", content: judgePrompt },
        { role: "user", content: await buildUserContent(judgeUserMessage, file) },
      ],
      { temperature: 0.5, max_tokens: JUDGE_MAX_TOKENS, webSearch: false, deep: true, minChars: MIN_ANSWER_CHARS, includeReasoning }
    );

    // Save the judge response
    await prisma.agentResponse.create({
      data: {
        jobId,
        agentRole: judgeRole,
        agentModel: resolveModelForRole(strategy, judgeRole, modelTier, file),
        round: 1,
        phase: "review",
        prompt: judgePrompt,
        response: judgeResponse.content,
        reasoning: judgeResponse.reasoning || null,
        tokens: judgeResponse.usage.total_tokens,
        promptTokens: judgeResponse.usage.prompt_tokens,
        completionTokens: judgeResponse.usage.completion_tokens,
        costUsd: judgeResponse.usage.costUsd,
        durationMs: judgeResponse._durationMs || 0,
        ...run.record(judgeRole, 1, judgeResponse, { finalReport: true }),
      },
    });

    totalCostUsd += judgeResponse.usage.costUsd;
    totalTokens += judgeResponse.usage.total_tokens;

    fullSteps[judgeIdx].status = "done";
    fullSteps[judgeIdx].completedAt = new Date().toISOString();

    // ───────────────────────────────────────────────────────────────────────
    // DONE: Update job with final report
    // ───────────────────────────────────────────────────────────────────────
    await prisma.advisorJob.update({
      where: { id: jobId },
      data: {
        status: "DONE",
        // A cut-short answer anywhere in the run is stated at the end of the report.
        report: run.withNotes(judgeResponse.content),
        completedAt: new Date(),
        totalCostUsd,
        totalTokens,
        progress: JSON.stringify({ currentPhase: "done", steps: fullSteps }),
      },
    });

    console.log(`[Job ${jobId}] ✅ Complete.`);
    clearCancellation(jobId);
    await onJobComplete(jobId);
  } catch (error) {
    const cancelled = isJobCancelled(jobId);
    clearCancellation(jobId);
    const status = cancelled ? "CANCELLED" : "FAILED";
    const spend = await recordedSpend(jobId);
    const phase = cancelled ? "cancelled" : "failed";
    if (cancelled) console.log(`[Job ${jobId}] 🛑 Cancelled by user.`);
    else console.error(`[Job ${jobId}] ❌ Failed:`, error);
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
