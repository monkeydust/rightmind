/**
 * What happened on each model call of one job, beyond the answer itself:
 * the pages it read, whether it needed its retry, and whether the answer that
 * was kept had been cut short.
 *
 * Two uses. The facts are stored with each agent response, for the job page.
 * And a report written from a cut-short answer says so, in a "Run notes"
 * section that this file writes. Before this, a report could be built on an
 * incomplete analysis with nothing to tell the reader.
 */
import type { LLMResponse, Source } from "./types";

/** Columns added to AgentResponse for this. */
export interface CallRecord {
  /** JSON array of { url, title }, or null when the call read nothing. */
  sources: string | null;
  /** 1, or 2 when the first reply was not an answer and the call was made again. */
  attempts: number;
  finishReason: string | null;
}

type Reply = Pick<LLMResponse, "sources" | "attempts" | "finishReason">;

export function callRecord(reply: Reply): CallRecord {
  return {
    sources: reply.sources && reply.sources.length > 0 ? JSON.stringify(reply.sources) : null,
    attempts: reply.attempts ?? 1,
    finishReason: reply.finishReason ?? null,
  };
}

/** The stored `sources` column back as a list. Anything unexpected is dropped, never thrown. */
export function parseSources(stored: string | null | undefined): Source[] {
  if (!stored) return [];
  try {
    const parsed: unknown = JSON.parse(stored);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (s): s is Source =>
        typeof s === "object" && s !== null && typeof s.url === "string" && typeof s.title === "string" && /^https?:\/\//i.test(s.url)
    );
  } catch {
    return [];
  }
}

export const RUN_NOTES_HEADING = "## Run notes";

/** Stored as an agent response's finishReason when its seat was dropped from a panel. */
export const DROPPED = "dropped";

/** The line put at the very top of a report written with a seat missing. */
export function missingSeatNotice(roles: string[]): string {
  const who = roles.length === 1 ? roles[0] : `${roles.slice(0, -1).join(", ")} and ${roles.at(-1)}`;
  return `> **Note added by RightMind, not written by the advisors:** ${who} did not answer, so this report was written without that advisor's view.`;
}

/** One job's calls. Make one per orchestrator run. */
export class RunLog {
  private cutShort: string[] = [];
  private reportCutShort = false;
  private missing: string[] = [];

  /** A seat that gave no answer and was left out. Returns the columns to store for it. */
  dropSeat(role: string, attempts: number): CallRecord {
    if (!this.missing.includes(role)) this.missing.push(role);
    return { sources: null, attempts, finishReason: DROPPED };
  }

  /** Roles left out of this run, in the order they were lost. */
  missingSeats(): string[] {
    return [...this.missing];
  }

  /**
   * Remember a call and return the columns to store with it.
   * @param role  as shown to the user, e.g. "Risk Analyst"
   * @param round the workflow round, shown when it is not the first
   * @param options.finalReport this reply IS the report the user reads
   */
  record(role: string, round: number, reply: Reply, options: { finalReport?: boolean } = {}): CallRecord {
    // "length" is OpenRouter's finish_reason for an answer stopped at max_tokens.
    if (reply.finishReason === "length") {
      if (options.finalReport) this.reportCutShort = true;
      else this.cutShort.push(round > 1 ? `${role} (round ${round})` : role);
    }
    return callRecord(reply);
  }

  /** One sentence per thing the reader should know. Empty when the run was clean. */
  notes(): string[] {
    const notes: string[] = [];
    if (this.reportCutShort) {
      notes.push("This report reached its length limit and stops before its intended end.");
    }
    for (const who of this.cutShort) {
      notes.push(`The answer from ${who} reached its length limit and was cut short, so the report above was written from an incomplete analysis there.`);
    }
    return notes;
  }

  /**
   * The report as the user gets it. A clean run returns it unchanged, byte for
   * byte. A missing seat is stated at the very top, where it cannot be missed.
   * Cut-short answers are listed in a section at the end. Both are marked as
   * written by the app, so they cannot be mistaken for the advisors' words.
   */
  withNotes(report: string): string {
    const top = this.missing.length > 0 ? `${missingSeatNotice(this.missing)}\n\n` : "";
    const notes = this.notes();
    if (notes.length === 0) return top + report;
    return [
      top + report.trimEnd(),
      "",
      "---",
      "",
      RUN_NOTES_HEADING,
      "",
      "_Added by RightMind, not written by the advisors._",
      "",
      ...notes.map((n) => `- ${n}`),
      "",
    ].join("\n");
  }
}
