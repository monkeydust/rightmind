/**
 * The job time limit. A job still PENDING or RUNNING longer than
 * JOB_MAX_MINUTES after it was created is stopped and marked FAILED.
 *
 * Without it a job whose model call never returns runs for ever: there is no
 * timeout on the call itself, and the only other sweep runs at server start.
 *
 * The sweep runs inside the server process (started from instrumentation.ts)
 * because that is where the orchestrators run: cancelJob() reaches them only
 * there.
 */

import { prisma } from "@/lib/db";
import { cancelJob } from "@/lib/cancellation";
import { onJobFailed, recordedSpend } from "@/lib/job-complete";
import { freezeProgress } from "@/lib/jobs/job-state";

export const DEFAULT_JOB_MAX_MINUTES = 60;
export const SWEEP_EVERY_MS = 5 * 60 * 1000;

const ACTIVE = ["PENDING", "RUNNING"];

/**
 * How long a job may run, in minutes. JOB_MAX_MINUTES in the environment
 * replaces the default; a value that is not a whole number of 1 or more is
 * ignored. The default is well above the longest strategy's estimate (All
 * Angles, up to 35 minutes).
 */
export function jobMaxMinutes(): number {
  const raw = process.env.JOB_MAX_MINUTES;
  const minutes = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  return Number.isInteger(minutes) && minutes >= 1 ? minutes : DEFAULT_JOB_MAX_MINUTES;
}

export function timeLimitError(minutes: number): string {
  return `Stopped: ran longer than ${minutes} minutes.`;
}

type Overdue = { id: string; parentJobId: string | null; strategyId: string; progress: string };

/**
 * Stop every job that has run past the limit. Returns how many were stopped.
 *
 * An All Angles parent takes its running children with it, whatever their
 * age. Children are stopped first, so the parent's recorded spend includes
 * theirs.
 */
export async function stopOverdueJobs(now: Date = new Date()): Promise<number> {
  const minutes = jobMaxMinutes();
  const select = { id: true, parentJobId: true, strategyId: true, progress: true };

  const overdue: Overdue[] = await prisma.advisorJob.findMany({
    where: { status: { in: ACTIVE }, createdAt: { lt: new Date(now.getTime() - minutes * 60_000) } },
    select,
  });
  if (overdue.length === 0) return 0;

  const children: Overdue[] = await prisma.advisorJob.findMany({
    where: { status: { in: ACTIVE }, parentJobId: { in: overdue.map((job) => job.id) } },
    select,
  });

  const byId = new Map<string, Overdue>();
  for (const job of [...children, ...overdue]) byId.set(job.id, job);
  const ordered = [...byId.values()].sort((a, b) => Number(!!b.parentJobId) - Number(!!a.parentJobId));

  let stopped = 0;
  for (const job of ordered) {
    // Ask the orchestrator to stop at its next step. It cannot be interrupted mid-call.
    cancelJob(job.id);
    const spend = await recordedSpend(job.id);
    // Only if it is still running: an orchestrator that finished a moment ago keeps its result.
    const saved = await prisma.advisorJob.updateMany({
      where: { id: job.id, status: { in: ACTIVE } },
      data: { status: "FAILED", error: timeLimitError(minutes), progress: freezeProgress(job.progress), ...spend },
    });
    if (saved.count === 0) continue;
    stopped++;
    console.error(
      `[time-limit] Job ${job.id} (${job.strategyId}) stopped: ran longer than ${minutes} minutes. Marked FAILED.`
    );
    // Webhook and failure email, as for any failed job. Does nothing for a child job.
    await onJobFailed(job.id);
  }
  return stopped;
}

/** Start the sweep, once per server process. */
export function startTimeLimitSweep(): void {
  const state = globalThis as { __rightmindTimeLimitSweep?: ReturnType<typeof setInterval> };
  if (state.__rightmindTimeLimitSweep) return;
  state.__rightmindTimeLimitSweep = setInterval(() => {
    stopOverdueJobs().catch((err) => console.error("[time-limit] sweep failed:", err));
  }, SWEEP_EVERY_MS);
  // The sweep must never keep the process alive on its own.
  state.__rightmindTimeLimitSweep.unref?.();
}
