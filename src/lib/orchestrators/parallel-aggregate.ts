/**
 * Parallel-Aggregate orchestrator (Consensus Board strategy).
 *
 * Phase 1: All agents analyse the challenge in parallel (independent perspectives)
 * Phase 2: Judge synthesises all agent outputs into a single executive briefing
 */

import { prisma } from "@/lib/db";
import { callModel, MIN_ANSWER_CHARS, JUDGE_MAX_TOKENS } from "@/lib/llm";
import { RunLog } from "@/lib/run-log";
import { SourceBook } from "@/lib/source-book";
import { droppedSeat, logDroppedSeat, missingSeatsForJudge, panelCanContinue, tooManyDropped, type DroppedSeat } from "./panel";
import { isJobCancelled, clearCancellation } from "@/lib/cancellation";
import { onJobComplete, onJobFailed, recordedSpend } from "@/lib/job-complete";
import { buildUserContent } from "@/lib/file-content";
import { getModelForRole, resolveModelForRole, resolveTierModel } from "@/lib/model-tier";
import type { StrategyConfig, AgentStepProgress, FileAttachment, ModelTier, Source } from "@/lib/types";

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

export async function orchestrateParallelAggregate({
  jobId,
  strategy,
  challenge,
  promptOverrides,
  includeReasoning,
  file,
  modelTier = "premium",
}: OrchestrationOptions): Promise<void> {
  const judgeRole = strategy.judge.role;

  // Build initial step list: all agents + judge
  const agentSteps: AgentStepProgress[] = strategy.agents.map((a) => ({
    agentRole: a.role,
    agentModel: getModelForRole(strategy, a.role, modelTier),
    status: "pending" as const,
  }));

  const judgeStep: AgentStepProgress = {
    agentRole: judgeRole,
    agentModel: resolveModelForRole(strategy, judgeRole, modelTier, file),
    status: "pending",
  };

  const allSteps = [...agentSteps, judgeStep];

  try {
    // ───────────────────────────────────────────────────────────────────────
    // PHASE 1: All agents analyse in parallel
    // ───────────────────────────────────────────────────────────────────────
    let totalCostUsd = 0;
    // Sources, retries and cut-short answers of this job's calls.
    const run = new RunLog();
    let totalTokens = 0;

    console.log(`[Job ${jobId}] Consensus Board: ${strategy.agents.length} agents running in parallel...`);
    await updateProgress(jobId, "analyse", allSteps);

    type Answered = { role: string; content: string; sources?: Source[] };
    type Lost = { role: string; dropped: DroppedSeat };
    const settled = await Promise.all(
      strategy.agents.map(async (agent, idx): Promise<Answered | Lost> => {
        // Mark running
        agentSteps[idx].status = "running";
        agentSteps[idx].startedAt = new Date().toISOString();
        await updateProgress(jobId, "analyse", [...agentSteps, judgeStep]);

        const prompt = getPrompt(strategy, agent.role, promptOverrides);
        const model = resolveTierModel(agent, modelTier, file);
        let response: Awaited<ReturnType<typeof callModel>>;
        try {
          response = await callModel(
            model,
            [
              { role: "system", content: prompt },
              { role: "user", content: await buildUserContent(challenge, file) },
            ],
            { temperature: 0.6, minChars: MIN_ANSWER_CHARS, includeReasoning }
          );
        } catch (error) {
          // This advisor gave no answer. Record the seat as dropped, with what
          // its attempts cost, and let the others finish. Whether the panel can
          // go on without it is decided once every seat has settled.
          const seat = droppedSeat(agent.role, model, 1, error);
          logDroppedSeat(jobId, seat);
          await prisma.agentResponse.create({
            data: {
              jobId,
              agentRole: agent.role,
              agentModel: model,
              round: 1,
              phase: "analyse",
              prompt,
              response: "",
              tokens: seat.tokens,
              costUsd: seat.billedUsd,
              ...run.dropSeat(agent.role, seat.attempts),
            },
          });
          totalCostUsd += seat.billedUsd;
          totalTokens += seat.tokens;
          agentSteps[idx].status = "failed";
          agentSteps[idx].error = seat.reason;
          agentSteps[idx].completedAt = new Date().toISOString();
          await updateProgress(jobId, "analyse", [...agentSteps, judgeStep]);
          return { role: agent.role, dropped: seat };
        }

        // Save
        await prisma.agentResponse.create({
          data: {
            jobId,
            agentRole: agent.role,
            agentModel: model,
            round: 1,
            phase: "analyse",
            prompt,
            response: response.content,
            reasoning: response.reasoning || null,
            tokens: response.usage.total_tokens,
            promptTokens: response.usage.prompt_tokens,
            completionTokens: response.usage.completion_tokens,
            costUsd: response.usage.costUsd,
            durationMs: response._durationMs || 0,
            ...run.record(agent.role, 1, response),
          },
        });

        totalCostUsd += response.usage.costUsd;
        totalTokens += response.usage.total_tokens;

        // Mark done
        agentSteps[idx].status = "done";
        agentSteps[idx].completedAt = new Date().toISOString();
        await updateProgress(jobId, "analyse", [...agentSteps, judgeStep]);

        console.log(`[Job ${jobId}] ${agent.role} done.`);
        return { role: agent.role, content: response.content, sources: response.sources };
      })
    );

    // One seat may be missing; more than that, or fewer than three answers, fails the job.
    const dropped: DroppedSeat[] = settled.flatMap((r) => ("dropped" in r ? [r.dropped] : []));
    if (dropped.length > 0 && !panelCanContinue(strategy.agents.length, dropped.length)) {
      throw tooManyDropped(strategy.agents.length, dropped);
    }
    const agentResults = settled.flatMap((r) => ("dropped" in r ? [] : [r]));

    // ───────────────────────────────────────────────────────────────────────
    // PHASE 2: Judge synthesises all outputs
    // ───────────────────────────────────────────────────────────────────────
    if (isJobCancelled(jobId)) throw new Error("Job cancelled by user");

    console.log(`[Job ${jobId}] Consensus Board: Judge synthesising...`);
    judgeStep.status = "running";
    judgeStep.startedAt = new Date().toISOString();
    await updateProgress(jobId, "synthesise", [...agentSteps, judgeStep]);

    const judgePrompt = getPrompt(strategy, judgeRole, promptOverrides);

    // The judge does not search. It is shown the pages each advisor read, numbered
    // across the panel, so it can mark which claims rest on which page.
    const pages = new SourceBook();
    for (const r of agentResults) pages.add(r.role, r.sources);

    const advisorOutputs = agentResults
      .map((r) => [`## ${r.role}\n\n${r.content}`, pages.forJudge(r.role)].filter(Boolean).join("\n\n"))
      .join("\n\n---\n\n");

    const judgeUserMessage = [
      `# Original Challenge\n\n${challenge}`,
      `# Advisory Board Analyses\n\n${advisorOutputs}`,
      pages.instruction(),
      missingSeatsForJudge(dropped),
    ]
      .filter(Boolean)
      .join("\n\n---\n\n");

    const judgeResponse = await callModel(
      resolveModelForRole(strategy, judgeRole, modelTier, file),
      [
        { role: "system", content: judgePrompt },
        { role: "user", content: await buildUserContent(judgeUserMessage, file) },
      ],
      { temperature: 0.5, max_tokens: JUDGE_MAX_TOKENS, webSearch: false, deep: true, minChars: MIN_ANSWER_CHARS, includeReasoning }
    );

    await prisma.agentResponse.create({
      data: {
        jobId,
        agentRole: judgeRole,
        agentModel: resolveModelForRole(strategy, judgeRole, modelTier, file),
        round: 1,
        phase: "synthesise",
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

    judgeStep.status = "done";
    judgeStep.completedAt = new Date().toISOString();

    // ─── DONE ─────────────────────────────────────────────────────────────
    await prisma.advisorJob.update({
      where: { id: jobId },
      data: {
        status: "DONE",
        // A cut-short answer anywhere in the run is stated at the end of the report.
        report: run.withNotes(pages.withSources(judgeResponse.content)),
        completedAt: new Date(),
        totalCostUsd,
        totalTokens,
        progress: JSON.stringify({ currentPhase: "done", steps: [...agentSteps, judgeStep] }),
      },
    });

    console.log(`[Job ${jobId}] ✅ Consensus Board complete.`);
    clearCancellation(jobId);
    await onJobComplete(jobId);
  } catch (error) {
    const cancelled = isJobCancelled(jobId);
    clearCancellation(jobId);
    const spend = await recordedSpend(jobId);

    if (cancelled) {
      console.log(`[Job ${jobId}] 🛑 Consensus Board cancelled by user.`);
      await prisma.advisorJob.update({
        where: { id: jobId },
        data: {
          status: "CANCELLED",
          ...spend,
          progress: JSON.stringify({
            currentPhase: "cancelled",
            steps: allSteps.map((s) =>
              s.status === "running" ? { ...s, status: "cancelled" } : s
            ),
          }),
        },
      });
    } else {
      console.error(`[Job ${jobId}] ❌ Consensus Board failed:`, error);
      await prisma.advisorJob.update({
        where: { id: jobId },
        data: {
          status: "FAILED",
          ...spend,
          error: error instanceof Error ? error.message : String(error),
          progress: JSON.stringify({
            currentPhase: "failed",
            steps: allSteps.map((s) =>
              s.status === "running" ? { ...s, status: "failed" } : s
            ),
          }),
        },
      });
      await onJobFailed(jobId);
    }
  }
}
