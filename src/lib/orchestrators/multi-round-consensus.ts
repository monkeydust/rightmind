/**
 * Multi-Round Consensus orchestrator (Round Table strategy).
 *
 * Round 1: All agents independently analyse the challenge
 * Round 2+: Each agent sees all others' previous outputs and responds with
 *           structured agree/disagree + revised_answer + confidence
 * Final:   Judge aggregates using confidence-weighted synthesis
 *
 * Consensus threshold: if avg confidence ≥ threshold, stop early.
 */

import { prisma } from "@/lib/db";
import { callModel, parseJSON, MIN_ANSWER_CHARS, JUDGE_MAX_TOKENS } from "@/lib/llm";
import { RunLog } from "@/lib/run-log";
import { droppedSeat, logDroppedSeat, missingSeatsForJudge, panelCanContinue, tooManyDropped, type DroppedSeat } from "./panel";
import { isJobCancelled, clearCancellation } from "@/lib/cancellation";
import { onJobComplete, onJobFailed, recordedSpend } from "@/lib/job-complete";
import { buildUserContent } from "@/lib/file-content";
import { getModelForRole, resolveModelForRole, resolveTierModel } from "@/lib/model-tier";
import type { StrategyConfig, AgentStepProgress, RoundTableResponse, FileAttachment, ModelTier } from "@/lib/types";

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
  steps: AgentStepProgress[],
  round?: number,
  totalRounds?: number
) {
  await prisma.advisorJob.update({
    where: { id: jobId },
    data: {
      progress: JSON.stringify({
        currentPhase: phase,
        currentRound: round,
        totalRounds,
        steps,
      }),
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

export async function orchestrateMultiRoundConsensus({
  jobId,
  strategy,
  challenge,
  promptOverrides,
  includeReasoning,
  file,
  modelTier = "premium",
}: OrchestrationOptions): Promise<void> {
  const maxRounds = strategy.maxRounds ?? 3;
  const consensusThreshold = strategy.consensusThreshold ?? 0.8;
  const judgeRole = strategy.judge.role;
  const agents = strategy.agents;

  // Build the full step list for UI (all rounds + judge)
  const allSteps: AgentStepProgress[] = [];
  for (let r = 1; r <= maxRounds; r++) {
    for (const agent of agents) {
      allSteps.push({
        agentRole: `${agent.role} (Round ${r})`,
        agentModel: getModelForRole(strategy, agent.role, modelTier),
        status: "pending",
      });
    }
  }
  const judgeStep: AgentStepProgress = {
    agentRole: judgeRole,
    agentModel: resolveModelForRole(strategy, judgeRole, modelTier, file),
    status: "pending",
  };
  allSteps.push(judgeStep);

  try {
    let totalCostUsd = 0;
    // Sources, retries and cut-short answers of this job's calls.
    const run = new RunLog();
    let totalTokens = 0;

    // Track each agent's latest output per round
    const roundOutputs: Map<string, string>[] = [];
    // Track per-agent confidence scores (ConfMAD: confidence-modulated belief updates)
    const confidenceScores: Map<string, number>[] = [];
    const allRoundData: string[] = [];
    let consensusReached = false;
    let roundsCompleted = 0;
    // Seats whose model failed. A dropped seat sits out the rest of the discussion.
    const dropped: DroppedSeat[] = [];
    const isDropped = (role: string) => dropped.some((d) => d.role === role);

    for (let round = 1; round <= maxRounds; round++) {
      console.log(`[Job ${jobId}] Round Table: Round ${round}/${maxRounds}`);
      if (isJobCancelled(jobId)) throw new Error("Job cancelled by user");
      const stepOffset = (round - 1) * agents.length;
      const roundMap = new Map<string, string>();
      const confidenceMap = new Map<string, number>();
      const confidences: number[] = [];
      const disagreementCounts = new Map<string, number>();

      // Who is still at the table when this round starts.
      const seated = agents.filter((a) => !isDropped(a.role));

      const agentPromises = agents.map(async (agent, idx) => {
        const stepIdx = stepOffset + idx;
        if (isDropped(agent.role)) {
          allSteps[stepIdx].status = "failed";
          allSteps[stepIdx].error = "This advisor stopped answering in an earlier round.";
          return null;
        }
        allSteps[stepIdx].status = "running";
        allSteps[stepIdx].startedAt = new Date().toISOString();
        await updateProgress(jobId, `round-${round}`, allSteps, round, maxRounds);

        const prompt = getPrompt(strategy, agent.role, promptOverrides);

        let userMsg: string;

        if (round === 1) {
          // Round 1: independent analysis (no JSON structure required)
          userMsg = challenge;
        } else {
          // Round 2+: show all other agents' previous outputs WITH confidence scores
          const prevRound = roundOutputs[round - 2]; // 0-indexed
          const prevConfidences = confidenceScores[round - 2];
          // The debate rules below depend on the agent's OWN previous position
          // and confidence, so show them explicitly.
          const ownConf = prevConfidences?.get(agent.role);
          const ownConfLabel =
            ownConf != null
              ? `Your confidence last round: ${ownConf.toFixed(2)}`
              : `You did not give a confidence score last round (Round 1 is unscored). Treat your starting confidence as moderate.`;
          const ownOutput = `# Your Own Previous Analysis (Round ${round - 1})\n\n${ownConfLabel}\n\n${prevRound.get(agent.role) || "(no response)"}`;
          const otherOutputs = seated
            .filter((a) => a.role !== agent.role)
            .map((a) => {
              const conf = prevConfidences?.get(a.role);
              const confLabel = conf != null ? ` (confidence: ${conf.toFixed(2)})` : "";
              return `### ${a.role}${confLabel}\n\n${prevRound.get(a.role) || "(no response)"}`;
            })
            .join("\n\n---\n\n");

          userMsg = `# Original Challenge\n\n${challenge}\n\n---\n\n${ownOutput}\n\n---\n\n# Other Agents' Analyses (Round ${round - 1})\n\nNote: Each agent's confidence score (0.0–1.0) is shown next to their name.\n\nIMPORTANT — Confidence-weighted debate rules:\n- If YOUR confidence from the previous round was HIGH (≥0.8), you should RESIST changing your position unless presented with compelling new evidence or logic you hadn't considered. Don't cave to social pressure.\n- If YOUR confidence was LOW (<0.6), you should be MORE OPEN to revising your position based on high-confidence arguments from others.\n- A high-confidence disagreement from another agent deserves serious engagement. A low-confidence agreement from another agent should not reinforce your view — it may be uninformed agreement.\n- When you agree with another agent, explicitly state whether you agree for the SAME reasons or DIFFERENT reasons. Same-answer-different-reasoning is a flag, not a consensus.\n\n${otherOutputs}\n\n---\n\nRespond with your structured agree/disagree assessment as valid JSON.`;
        }

        const model = resolveTierModel(agent, modelTier, file);
        let response: Awaited<ReturnType<typeof callModel>>;
        try {
          response = await callModel(
            model,
            [
              { role: "system", content: prompt },
              { role: "user", content: await buildUserContent(userMsg, file) },
            ],
            {
              temperature: 0.5,
              ...(round > 1 ? { json: true } : { minChars: MIN_ANSWER_CHARS }),
              includeReasoning,
            }
          );
        } catch (error) {
          // This advisor gave no answer this round. Drop the seat, keep what its
          // attempts cost, and let the others finish the round.
          const seat = droppedSeat(agent.role, model, round, error);
          dropped.push(seat);
          logDroppedSeat(jobId, seat);
          await prisma.agentResponse.create({
            data: {
              jobId,
              agentRole: agent.role,
              agentModel: model,
              round,
              phase: `round-${round}`,
              prompt,
              response: "",
              tokens: seat.tokens,
              costUsd: seat.billedUsd,
              ...run.dropSeat(agent.role, seat.attempts),
            },
          });
          totalCostUsd += seat.billedUsd;
          totalTokens += seat.tokens;
          allSteps[stepIdx].status = "failed";
          allSteps[stepIdx].error = seat.reason;
          allSteps[stepIdx].completedAt = new Date().toISOString();
          await updateProgress(jobId, `round-${round}`, allSteps, round, maxRounds);
          return null;
        }

        // Save response
        await prisma.agentResponse.create({
          data: {
            jobId,
            agentRole: agent.role,
            agentModel: resolveTierModel(agent, modelTier, file),
            round,
            phase: `round-${round}`,
            prompt,
            response: response.content,
            reasoning: response.reasoning || null,
            tokens: response.usage.total_tokens,
            promptTokens: response.usage.prompt_tokens,
            completionTokens: response.usage.completion_tokens,
            costUsd: response.usage.costUsd,
            durationMs: response._durationMs || 0,
            ...run.record(agent.role, round, response),
          },
        });

        totalCostUsd += response.usage.costUsd;
        totalTokens += response.usage.total_tokens;

        // Extract confidence for rounds 2+ (they return JSON)
        if (round > 1) {
          try {
            const parsed: RoundTableResponse = parseJSON(response.content);
            const conf =
              typeof parsed.confidence === "number" && Number.isFinite(parsed.confidence)
                ? Math.min(1, Math.max(0, parsed.confidence))
                : null;
            // Missing confidence is recorded as missing — never imputed —
            // so it can't push the round toward (or away from) consensus.
            if (conf != null) {
              confidences.push(conf);
              confidenceMap.set(agent.role, conf);
            }
            const disagreements = Array.isArray(parsed.disagree_with)
              ? parsed.disagree_with.filter((d) => typeof d === "string" && d.trim().length > 0)
              : [];
            disagreementCounts.set(agent.role, disagreements.length);
            roundMap.set(agent.role, parsed.revised_answer || response.content);
          } catch {
            // Unparseable: keep the raw text, but record no confidence and no
            // stance — this agent counts as "unknown" for the consensus check.
            roundMap.set(agent.role, response.content);
          }
        } else {
          roundMap.set(agent.role, response.content);
        }

        allSteps[stepIdx].status = "done";
        allSteps[stepIdx].completedAt = new Date().toISOString();
        await updateProgress(jobId, `round-${round}`, allSteps, round, maxRounds);

        console.log(`[Job ${jobId}] ${agent.role} (R${round}) done.`);
        return { role: agent.role, content: response.content };
      });

      const roundResults = (await Promise.all(agentPromises)).filter((r) => r !== null);
      // One seat may be missing; more than that, or fewer than three answers, fails the job.
      if (dropped.length > 0 && !panelCanContinue(agents.length, dropped.length)) {
        throw tooManyDropped(agents.length, dropped);
      }
      const answering = agents.length - dropped.length;
      roundOutputs.push(roundMap);
      confidenceScores.push(confidenceMap);
      roundsCompleted = round;

      // Format for judge
      allRoundData.push(
        `# Round ${round}\n\n${roundResults.map((r) => `## ${r.role}\n\n${r.content}`).join("\n\n---\n\n")}`
      );

      // Check consensus (only for rounds 2+).
      // Consensus means AGREEMENT, not confidence: five agents confidently
      // holding opposite positions is not consensus. Stop early only when
      // every agent returned a parseable stance and a confidence, none of them
      // still lists a disagreement, and mean confidence clears the threshold.
      if (round > 1) {
        const allReported =
          disagreementCounts.size === answering && confidences.length === answering;
        const totalDisagreements = [...disagreementCounts.values()].reduce((a, b) => a + b, 0);
        const avgConfidence = confidences.length
          ? confidences.reduce((a, b) => a + b, 0) / confidences.length
          : 0;
        console.log(
          `[Job ${jobId}] Round ${round}: ${disagreementCounts.size}/${answering} stances parsed, ` +
            `${totalDisagreements} open disagreements, avg confidence ${avgConfidence.toFixed(2)} (threshold: ${consensusThreshold})`
        );

        if (allReported && totalDisagreements === 0 && avgConfidence >= consensusThreshold) {
          console.log(`[Job ${jobId}] Consensus reached! Skipping remaining rounds.`);
          consensusReached = true;

          // Mark remaining rounds as skipped
          for (let futureStep = stepOffset + agents.length; futureStep < allSteps.length - 1; futureStep++) {
            allSteps[futureStep].status = "done";
            allSteps[futureStep].completedAt = new Date().toISOString();
          }
          break;
        }
      }
    }

    // ───────────────────────────────────────────────────────────────────────
    // FINAL: Judge aggregates all rounds
    // ───────────────────────────────────────────────────────────────────────
    if (isJobCancelled(jobId)) throw new Error("Job cancelled by user");
    console.log(`[Job ${jobId}] Round Table: Judge aggregating ${roundsCompleted} rounds...`);
    const judgeIdx = allSteps.length - 1;
    allSteps[judgeIdx].status = "running";
    allSteps[judgeIdx].startedAt = new Date().toISOString();
    await updateProgress(jobId, "aggregate", allSteps);

    const judgePrompt = getPrompt(strategy, judgeRole, promptOverrides);

    const consensusNote = consensusReached
      ? `\n\n**Note:** The discussion stopped early after ${roundsCompleted} rounds because no agent listed any remaining disagreement and mean confidence was at least ${consensusThreshold}.`
      : `\n\n**Note:** The full ${roundsCompleted} rounds completed and agents still listed open disagreements (or some responses could not be parsed). Do not describe this as a consensus unless the content shows one.`;

    const missing = missingSeatsForJudge(dropped);
    const judgeUserMsg =
      `# Original Challenge\n\n${challenge}\n\n---\n\n${allRoundData.join("\n\n---\n\n")}${consensusNote}` +
      (missing ? `\n\n---\n\n${missing}` : "");

    const judgeResponse = await callModel(
      resolveModelForRole(strategy, judgeRole, modelTier, file),
      [
        { role: "system", content: judgePrompt },
        { role: "user", content: await buildUserContent(judgeUserMsg, file) },
      ],
      { temperature: 0.5, max_tokens: JUDGE_MAX_TOKENS, webSearch: false, deep: true, minChars: MIN_ANSWER_CHARS, includeReasoning }
    );

    await prisma.agentResponse.create({
      data: {
        jobId,
        agentRole: judgeRole,
        agentModel: resolveModelForRole(strategy, judgeRole, modelTier, file),
        round: roundsCompleted,
        phase: "aggregate",
        prompt: judgePrompt,
        response: judgeResponse.content,
        reasoning: judgeResponse.reasoning || null,
        tokens: judgeResponse.usage.total_tokens,
        promptTokens: judgeResponse.usage.prompt_tokens,
        completionTokens: judgeResponse.usage.completion_tokens,
        costUsd: judgeResponse.usage.costUsd,
        durationMs: judgeResponse._durationMs || 0,
        ...run.record(judgeRole, roundsCompleted, judgeResponse, { finalReport: true }),
      },
    });

    totalCostUsd += judgeResponse.usage.costUsd;
    totalTokens += judgeResponse.usage.total_tokens;

    allSteps[judgeIdx].status = "done";
    allSteps[judgeIdx].completedAt = new Date().toISOString();

    // ─── DONE ─────────────────────────────────────────────────────────────
    await prisma.advisorJob.update({
      where: { id: jobId },
      data: {
        status: "DONE",
        // A cut-short answer anywhere in the run is stated at the end of the report.
        report: run.withNotes(judgeResponse.content),
        completedAt: new Date(),
        totalCostUsd,
        totalTokens,
        progress: JSON.stringify({ currentPhase: "done", steps: allSteps }),
      },
    });

    console.log(`[Job ${jobId}] ✅ Round Table complete (${roundsCompleted} rounds, consensus: ${consensusReached}).`);
    clearCancellation(jobId);
    await onJobComplete(jobId);
  } catch (error) {
    const cancelled = isJobCancelled(jobId);
    clearCancellation(jobId);
    const status = cancelled ? "CANCELLED" : "FAILED";
    const spend = await recordedSpend(jobId);
    const phase = cancelled ? "cancelled" : "failed";
    if (cancelled) console.log(`[Job ${jobId}] 🛑 Round Table cancelled.`);
    else console.error(`[Job ${jobId}] ❌ Round Table failed:`, error);
    await prisma.advisorJob.update({
      where: { id: jobId },
      data: {
        status,
        ...spend,
        error: cancelled ? undefined : (error instanceof Error ? error.message : String(error)),
        progress: JSON.stringify({
          currentPhase: phase,
          steps: allSteps.map((s) =>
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
