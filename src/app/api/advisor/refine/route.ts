/**
 * POST /api/advisor/refine
 *
 * Two-step challenge refinement:
 *   step: "questions"   → generates clarifying questions from a rough challenge
 *   step: "synthesise"  → weaves original + answers into a rich challenge
 */

import { callModel } from "@/lib/llm";
import type { LLMMessage } from "@/lib/types";
import { auth } from "@/auth";
import { prisma } from "@/lib/db";

const MODEL = "google/gemini-3.1-flash-lite";

const QUESTIONS_SYSTEM = `You are a strategic challenge analyst. The user has given you a rough description of a problem they face. Your job is to generate 4-6 clarifying questions that will help turn their vague description into a rich, specific challenge statement.

RULES:
- Questions should extract CONCRETE DATA: numbers, locations, timelines, constraints, trade-offs
- Each question must have pre-defined options — the user should never need to type
- Use question types: "multi" (pick one or more), "yesno", or "scale" (ordered options)
- Questions should be CONTEXTUAL — adapt to what the user wrote, don't ask generic questions
- If the user already provided specific data (numbers, locations, etc.), do NOT ask about it again
- Limit to 4-6 questions — enough to enrich, not so many it feels like a form
- Options should cover realistic scenarios for the user's specific domain
- For "multi" questions, set multiSelect:true when multiple answers make sense

Respond with ONLY valid JSON (no markdown, no backticks):
{
  "questions": [
    {
      "id": "q1",
      "question": "...",
      "type": "multi",
      "options": ["...", "..."],
      "multiSelect": false
    }
  ]
}`;

const SYNTHESISE_SYSTEM = `You are a strategic problem statement writer. You have a user's rough challenge description and their answers to clarifying questions. Some questions may have been skipped — that's fine, just work with what you have. Downstream advisors will treat everything you write as the user's own facts unless you mark it, so never present a guess as something the user said.

RULES:
- Write in FIRST PERSON from the user's perspective
- Weave the answers naturally into prose — don't make it sound like a form was filled out
- Keep the user's facts at the precision they gave them. If they said revenue is £100-250k, write "£100-250k", not a made-up exact figure
- Surface the tensions and trade-offs that the challenge and answers imply, so it is genuinely debatable
- End with a clear question or decision that advisory strategies can address
- Keep it to 1-2 paragraphs, ~100-200 words
- Make it sound like a real person describing a real problem, not a corporate brief
- For skipped questions, leave those aspects out, or add a clearly marked assumption only if the problem makes no sense without it
- IMPORTANT — two kinds of marking. Content from the original challenge is never wrapped.
  - Wrap detail that came directly from the user's Q&A answers in [[double square brackets]].
  - Wrap anything the user did NOT state — an inferred figure, an assumed constraint, a tension or fact you added — in {{double curly braces}}. Use these sparingly; when in doubt, leave the detail out rather than assume it.
- CLASSIFY the problem into one of 4 types: Decision (choosing between paths), Strategy (how to execute a goal), Diagnosis (finding root causes), or Exploration (mapping unknown territory).
- RECOMMEND a strategy:
  - Decision -> "stress-tester"
  - Strategy -> "deep-dive"
  - Diagnosis -> "round-table"
  - Exploration -> "all-angles" (or consensus-board for simpler exploration)

Respond with ONLY valid JSON (no markdown, no backticks):
{ 
  "refined": "I run a bakery [[in Bristol with 3 staff]]. Revenue is [[£100-250k]] and {{margins are tight}}...",
  "category": "Decision",
  "recommended_strategy": "stress-tester",
  "rationale": "Because you are weighing two specific options, an adversarial debate will highlight the hidden risks in your preferred path."
}`;

/** Strip markdown fences that models sometimes wrap around JSON */
function safeParseJSON(raw: string) {
  let s = raw.trim();
  // Remove ```json ... ``` or ``` ... ```
  s = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/,"");
  return JSON.parse(s);
}

/** Call model and parse JSON, retrying once on failure */
async function callAndParse(
  messages: LLMMessage[],
  opts: { temperature: number; max_tokens: number; apiKey?: string }
) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await callModel(MODEL, messages, {
      ...opts,
      json: true,
    });
    try {
      return safeParseJSON(res.content);
    } catch (e) {
      console.warn(`JSON parse failed (attempt ${attempt + 1}):`, (e as Error).message, "| Raw:", res.content.slice(0, 200));
      if (attempt === 1) throw e; // give up after 2nd try
    }
  }
}

export async function POST(request: Request) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return Response.json({ error: "Not authenticated" }, { status: 401 });
    }

    // Use the user's own API key if they have one (BYOK)
    const user = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: { openRouterKey: true },
    });
    const apiKey = user?.openRouterKey || undefined;

    const body = await request.json();
    const { step, challenge } = body;

    if (!challenge?.trim()) {
      return Response.json({ error: "Challenge is required" }, { status: 400 });
    }

    if (step === "questions") {
      const parsed = await callAndParse(
        [
          { role: "system", content: QUESTIONS_SYSTEM },
          { role: "user", content: challenge.trim() },
        ],
        { temperature: 0.7, max_tokens: 3000, apiKey }
      );
      return Response.json(parsed);

    } else if (step === "synthesise") {
      const { answers } = body;

      // Build context from answers
      const answeredParts = (answers || [])
        .filter((a: { selected?: string[] }) => a.selected?.length)
        .map((a: { question?: string; selected: string[]; detail?: string }) =>
          `Q: ${a.question || "?"}\nA: ${a.selected.join(", ")}${a.detail ? ` (${a.detail})` : ""}`
        )
        .join("\n\n");

      const userMsg = answeredParts
        ? `Original challenge:\n${challenge.trim()}\n\nClarifying answers:\n${answeredParts}`
        : challenge.trim();

      const parsed = await callAndParse(
        [
          { role: "system", content: SYNTHESISE_SYSTEM },
          { role: "user", content: userMsg },
        ],
        { temperature: 0.6, max_tokens: 3000, apiKey }
      );
      return Response.json(parsed);

    } else {
      return Response.json(
        { error: "Invalid step. Use 'questions' or 'synthesise'" },
        { status: 400 }
      );
    }
  } catch (error) {
    console.error("Refine error:", error);
    return Response.json(
      { error: "Refinement failed" },
      { status: 500 }
    );
  }
}
