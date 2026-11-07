/**
 * Smart Refine markup.
 *
 * The synthesise step returns prose with two kinds of marked span:
 *   [[...]]  detail taken from the user's own Q&A answers (a fact they gave)
 *   {{...}}  an assumption the model filled in (NOT stated by the user)
 *
 * The preview highlights both. When the user accepts the rewrite, answer
 * spans become plain text, but assumptions keep a visible "(assumed)" tag and
 * the challenge gets a note, so downstream agents and judges never treat an
 * invented figure as ground truth.
 */

export type RefineSegment = { kind: "plain" | "answer" | "assumed"; text: string };

const SPAN = /(\[\[[\s\S]*?\]\]|\{\{[\s\S]*?\}\})/g;

export const ASSUMPTION_NOTE =
  'Note: anything marked "(assumed)" was filled in by the refinement assistant, not stated by me. Treat it as an assumption to test, not as a fact.';

/** Remove any stray, unbalanced markers the model may have left behind. */
function stripStray(text: string): string {
  return text.replace(/\[\[|\]\]|\{\{|\}\}/g, "");
}

export function parseRefined(text: string): RefineSegment[] {
  const segments: RefineSegment[] = [];
  for (const part of text.split(SPAN)) {
    if (!part) continue;
    if (part.startsWith("[[") && part.endsWith("]]")) {
      segments.push({ kind: "answer", text: stripStray(part.slice(2, -2)) });
    } else if (part.startsWith("{{") && part.endsWith("}}")) {
      segments.push({ kind: "assumed", text: stripStray(part.slice(2, -2)) });
    } else {
      segments.push({ kind: "plain", text: stripStray(part) });
    }
  }
  return segments;
}

/** The challenge text that is actually sent to the strategies. */
export function finaliseRefined(text: string): string {
  const segments = parseRefined(text);
  const body = segments
    .map((s) => (s.kind === "assumed" && s.text.trim() ? `${s.text} (assumed)` : s.text))
    .join("");
  const hasAssumptions = segments.some((s) => s.kind === "assumed" && s.text.trim());
  return hasAssumptions ? `${body.trimEnd()}\n\n${ASSUMPTION_NOTE}` : body;
}
