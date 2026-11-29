/**
 * A panel strategy (Consensus Board, Round Table) can finish one seat short.
 *
 * When one advisor's model fails, the job used to fail with it, and the user
 * got nothing for what the other four had already cost. Now the panel goes on
 * if only one seat is lost and at least three advisors answered. The judge is
 * told which seat is missing and told not to fill it in, and the report says
 * so at its top.
 *
 * Deep Dive and Stress Tester do not do this: a missing worker is a missing
 * section, and a missing debater breaks the chain. They fail as before.
 */
import { ModelCallError } from "@/lib/llm";

/** At most this many seats may be lost. */
export const MAX_SEATS_DROPPED = 1;
/** And at least this many advisors must have answered. */
export const MIN_SEATS_ANSWERED = 3;

export function panelCanContinue(seats: number, dropped: number): boolean {
  return dropped <= MAX_SEATS_DROPPED && seats - dropped >= MIN_SEATS_ANSWERED;
}

export interface DroppedSeat {
  role: string;
  model: string;
  reason: string;
  /** Money and tokens the failed attempts used. Billed even though nothing came back. */
  billedUsd: number;
  tokens: number;
  attempts: number;
  /** Round Table: the round in which the seat was lost. */
  round: number;
}

/** What a failed model call cost and why it failed, from whatever was thrown. */
export function droppedSeat(role: string, model: string, round: number, error: unknown): DroppedSeat {
  const known = error instanceof ModelCallError;
  return {
    role,
    model,
    round,
    reason: (error instanceof Error ? error.message : String(error)).slice(0, 500),
    billedUsd: known ? error.billedUsd : 0,
    tokens: known ? error.tokens : 0,
    attempts: known ? 2 : 1,
  };
}

/**
 * Said as loudly as a failed job. The first line has the same shape as
 * callModel's own log lines, so the monthly review can count dropped seats
 * per model with one search of the log.
 */
export function logDroppedSeat(jobId: string, seat: DroppedSeat): void {
  console.error(`[callModel] ${seat.model}: seat dropped (${seat.role}, job ${jobId}): ${seat.reason}`);
  console.error(`[Job ${jobId}] ❌ SEAT DROPPED: ${seat.role} (${seat.model}) did not answer. The panel continues without it.`);
}

/** The error a job fails with when too many seats are lost. Names every reason. */
export function tooManyDropped(seats: number, dropped: DroppedSeat[]): Error {
  const answered = seats - dropped.length;
  const detail = dropped.map((d) => `${d.role} (${d.model}): ${d.reason}`).join("; ");
  return new Error(
    `${dropped.length} of ${seats} advisors did not answer, leaving ${answered}. ` +
      `A panel continues with one seat missing and at least ${MIN_SEATS_ANSWERED} answers. ${detail}`
  );
}

/**
 * What the judge is told, at the end of its input, about seats that are
 * missing. Empty when the panel is complete, so a normal run's input is
 * unchanged.
 */
export function missingSeatsForJudge(dropped: DroppedSeat[]): string {
  if (dropped.length === 0) return "";
  const lines = dropped.map((d) =>
    d.round > 1
      ? `- ${d.role}: stopped answering in round ${d.round}. Its earlier rounds are above; it has no position after that.`
      : `- ${d.role}: did not answer. There is no analysis from this advisor above.`
  );
  return [
    "# Missing advisor",
    "",
    ...lines,
    "",
    "Do not infer, guess or reconstruct what a missing advisor would have said, and do not attribute any view to it.",
    "Do not describe the panel as complete or unanimous. Say once, near the start of your report, which perspective is missing.",
  ].join("\n");
}
