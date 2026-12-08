/**
 * The writes an orchestrator makes to its own job row, guarded so that a job
 * the time limit has stopped stays stopped.
 *
 * An orchestrator is a promise inside the server process. The time limit
 * (time-limit.ts) can only ask it to stop between steps, so it may still be
 * waiting on a model call when its job is marked FAILED, and it will write
 * again when that call returns. A plain update would then turn the FAILED
 * job back into RUNNING, DONE or CANCELLED. These two functions are the only
 * way an orchestrator writes its status.
 *
 * FAILED is final for this reason: only an orchestrator's own last write and
 * the two sweeps (server start, time limit) ever set it.
 */

import { prisma } from "@/lib/db";
import { recordedSpend } from "@/lib/job-complete";

const ACTIVE = ["PENDING", "RUNNING"];

/** Record progress and mark the job RUNNING. Does nothing once the job has ended. */
export async function saveProgress(jobId: string, progress: string): Promise<void> {
  await prisma.advisorJob.updateMany({
    where: { id: jobId, status: { in: ACTIVE } },
    data: { progress, status: "RUNNING" },
  });
}

/**
 * An orchestrator's last write: DONE, FAILED or CANCELLED, with whatever goes
 * with it. Returns false, and changes nothing but the spend, when the job
 * was already FAILED. The caller then drops its result and notifies nobody.
 */
export async function settleJob(jobId: string, data: Record<string, unknown>): Promise<boolean> {
  const saved = await prisma.advisorJob.updateMany({
    where: { id: jobId, status: { not: "FAILED" } },
    data,
  });
  if (saved.count > 0) return true;

  // A call that was in flight when the job was stopped has been billed since.
  const spend = await recordedSpend(jobId);
  await prisma.advisorJob.updateMany({ where: { id: jobId }, data: spend });
  console.error(`[Job ${jobId}] finished after it had been stopped. Its result was not saved; its cost was.`);
  return false;
}

/** The progress JSON with every unfinished step marked failed. Unreadable progress is returned as it is. */
export function freezeProgress(progress: string): string {
  try {
    const p = JSON.parse(progress);
    if (Array.isArray(p.steps)) {
      for (const s of p.steps) {
        if (s.status === "running" || s.status === "pending") s.status = "failed";
      }
    }
    p.currentPhase = "failed";
    return JSON.stringify(p);
  } catch {
    return progress;
  }
}
