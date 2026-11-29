/**
 * A stored report as readable markdown.
 *
 * Four strategies store markdown already. All Angles stores a JSON envelope
 * holding the meta-judge's structured synthesis, which is laid out here.
 * Everything in a report is model output: it is formatted, never interpreted.
 */

const STRATEGY_NAMES: Record<string, string> = {
  "consensus-board": "Consensus Board",
  "deep-dive": "Deep Dive",
  "stress-tester": "Stress Tester",
  "round-table": "Round Table",
};

type Fields = Record<string, unknown>;

const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** One line of text from whatever the model put in a field. */
function line(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (value === null || value === undefined) return "";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (isFields(value)) {
    const text = value.point ?? value.text ?? value.description ?? value.summary;
    if (typeof text === "string") return text.trim();
  }
  return JSON.stringify(value);
}

const cell = (value: unknown) => line(value).replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");

function bullets(title: string, items: unknown): string[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  return [`## ${title}`, "", ...items.map((item) => `- ${line(item)}`), ""];
}

function allAnglesMarkdown(meta: Fields): string {
  const out: string[] = [`# All Angles verdict: ${line(meta.meta_verdict) || "not stated"}`, ""];
  if (meta.meta_verdict_rationale) out.push(line(meta.meta_verdict_rationale), "");
  if (meta.alignment_label || meta.alignment_score !== undefined) {
    const score = typeof meta.alignment_score === "number" ? ` (${meta.alignment_score})` : "";
    out.push(`**Alignment between the four strategies:** ${line(meta.alignment_label) || "not stated"}${score}`, "");
  }

  if (Array.isArray(meta.strategy_verdicts) && meta.strategy_verdicts.length > 0) {
    out.push("## Strategy verdicts", "", "| Strategy | Verdict | In one line |", "|---|---|---|");
    for (const verdict of meta.strategy_verdicts.filter(isFields)) {
      const name = verdict.strategy_name ?? STRATEGY_NAMES[String(verdict.strategy_id)] ?? verdict.strategy_id;
      out.push(`| ${cell(name)} | ${cell(verdict.verdict)} | ${cell(verdict.one_liner)} |`);
    }
    out.push("");
  }

  if (Array.isArray(meta.key_dimensions) && meta.key_dimensions.length > 0) {
    out.push("## Key decisions", "");
    for (const dimension of meta.key_dimensions.filter(isFields)) {
      out.push(`### ${line(dimension.question)}`, "");
      if (isFields(dimension.positions)) {
        for (const [strategyId, position] of Object.entries(dimension.positions)) {
          const name = STRATEGY_NAMES[strategyId] ?? strategyId;
          const stance = isFields(position) ? line(position.stance) : line(position);
          const reason = isFields(position) && position.reason ? `: ${line(position.reason)}` : "";
          out.push(`- **${name}** — ${stance}${reason}`);
        }
        out.push("");
      }
    }
  }

  out.push(
    ...bullets("Where the strategies agree", meta.convergence_points),
    ...bullets("Where they differ", meta.divergence_points),
    ...bullets("Blind spots", meta.blind_spots)
  );
  if (meta.meta_recommendation) out.push("## Recommendation", "", line(meta.meta_recommendation), "");
  return out.join("\n").trimEnd();
}

/**
 * @returns the report as markdown, plus the structured synthesis when the
 * report is an All Angles one.
 */
export function reportAsMarkdown(report: string): { markdown: string; structured?: unknown } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(report);
  } catch {
    return { markdown: report };
  }
  if (isFields(parsed) && parsed._type === "all-angles" && isFields(parsed.metaSynthesis)) {
    return { markdown: allAnglesMarkdown(parsed.metaSynthesis), structured: parsed.metaSynthesis };
  }
  // JSON of some other shape: hand it over as it is.
  return { markdown: report };
}
