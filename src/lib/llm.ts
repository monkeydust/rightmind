/**
 * OpenRouter LLM client.
 *
 * Thin wrapper around the OpenRouter chat completions API.
 * All model calls go through this single function.
 */

import type { LLMMessage, LLMResponse, ModelTier } from "./types";

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";

/**
 * Parse JSON from an LLM response, stripping markdown code fences if present.
 * Models sometimes return ```json ... ``` even with response_format: json_object.
 * Also attempts to recover truncated JSON (when model hits max_tokens).
 */
export function parseJSON<T = unknown>(raw: string): T {
  let cleaned = raw.trim();
  // Strip ```json ... ``` or ``` ... ``` wrappers
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```(?:json)?\s*\n?/, "").replace(/\n?```\s*$/, "");
  }
  try {
    return JSON.parse(cleaned);
  } catch (firstError) {
    // ── Pass 1: structural repairs ──────────────────────────────
    let repaired = cleaned;

    // Fix missing colon between key and value: "key""value" → "key": "value"
    // Pattern: a closing quote, optional whitespace, then opening quote of value
    // (not preceded by colon, comma, brace, or bracket)
    repaired = repaired.replace(/(?<=\w)"(\s*)"(?![:,}\]])/g, '": "');

    try {
      return JSON.parse(repaired);
    } catch {
      // Continue to pass 2
    }

    // ── Pass 2: truncation recovery ────────────────────────────
    // If cut mid-string, close the string
    const quotes = (repaired.match(/"/g) || []).length;
    if (quotes % 2 !== 0) {
      repaired = repaired.replace(/[^"]*$/, '"');
    }
    // Close any open brackets/braces
    const opens: string[] = [];
    let inStr = false;
    let escape = false;
    for (const ch of repaired) {
      if (escape) { escape = false; continue; }
      if (ch === "\\") { escape = true; continue; }
      if (ch === '"') { inStr = !inStr; continue; }
      if (inStr) continue;
      if (ch === "{") opens.push("}");
      else if (ch === "[") opens.push("]");
      else if (ch === "}" || ch === "]") opens.pop();
    }
    // Remove any trailing comma before closing
    repaired = repaired.replace(/,\s*$/, "");
    repaired += opens.reverse().join("");

    try {
      console.warn(`[parseJSON] Recovered malformed JSON (${raw.length} chars)`);
      return JSON.parse(repaired);
    } catch {
      // Recovery failed, throw original error
      throw firstError;
    }
  }
}

/**
 * When a file is attached, swap a text-only model for one that reads images,
 * so every agent can see the document. Keyed by tier so a Dragon job stays
 * on Dragon-priced models. Every premium pin reads images, so that side is empty.
 */
const FILE_MODEL_SWAPS: Record<ModelTier, Record<string, string>> = {
  premium: {},
  dragon: {
    "z-ai/glm-5.2": "minimax/minimax-m3.1-flash",
  },
};

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high";

/**
 * Thinking effort for each pinned model: [normal, least]. Thinking and the
 * answer share max_tokens, so a model that thinks without limit never answers.
 *
 * normal: the model's own default on 2026-11-28, with two exceptions.
 *  - Hy4 runs with thinking off. With it on, at any level and with up to four
 *    times the room, it spent the whole budget thinking and wrote no answer
 *    (7 measured calls, 2026-11-28; Hy3 did the same).
 *  - MiniMax M3.1 Flash defaults to "max", about 95% of max_tokens; "high" is about 80%.
 * least: the lowest level the model accepts. Used for the one retry after a
 *    reply ran out of room before the answer.
 * null: the model offers no effort levels, so nothing is sent.
 */
const MODEL_EFFORT: Record<string, [ReasoningEffort, ReasoningEffort] | null> = {
  "anthropic/claude-opus-5.5": ["high", "low"],
  "openai/gpt-6.2-sol": ["medium", "low"],
  "google/gemini-4-hydrogen": ["medium", "low"],
  "google/gemini-4-neon": ["medium", "low"],
  "google/gemini-3.5-flash-lite": ["minimal", "minimal"],
  "deepseek/deepseek-v4.1-flash-1017": ["high", "none"],
  "x-ai/grok-4.3": ["low", "none"],
  "minimax/minimax-m3.1-flash": ["high", "low"],
  "tencent/hy4": ["none", "none"],
  "z-ai/glm-5.2": ["high", "none"],
  "moonshotai/kimi-k2.6": null,
  "xiaomi/mimo-v2.6-pro": null,
};

/** undefined for a model with no entry. A test keeps every pinned model in the table. */
export function effortFor(model: string): ReasoningEffort | null | undefined {
  const entry = MODEL_EFFORT[model];
  return entry ? entry[0] : entry;
}

/** The `reasoning` field of a request. With thinking off there is no trace to leave out. */
function reasoningField(effort: ReasoningEffort, includeTrace: boolean) {
  return effort === "none" || includeTrace ? { effort } : { effort, exclude: true };
}

export function resolveModel(
  model: string,
  hasFile: boolean,
  tier: ModelTier = "premium"
): string {
  if (!hasFile) return model;
  return FILE_MODEL_SWAPS[tier][model] ?? model;
}

/**
 * An analysis or a report is never this short. A reply under it is what a
 * model writes between searches ("I'll research ... before building ..."),
 * a stub, or a refusal. Measured on 2026-11-28: between-search text ran from
 * 85 to 692 characters; the shortest real agent answer was 2,914.
 */
export const MIN_ANSWER_CHARS = 1500;

/** finish_reason values that mean the model never got to write its answer. */
const NO_ANSWER_REASONS = new Set(["tool_calls", "error", "content_filter"]);

/** A retry after running out of room doubles max_tokens, up to this. */
const MAX_RETRY_TOKENS = 32768;

/** Deep Dive workers write long deliverables: one was cut off at 8,192 with thinking off. */
export const WORKER_MAX_TOKENS = 16384;

type ModelReply = LLMResponse & { _durationMs: number };

/** Why a reply cannot be used as an answer, or null if it can. */
function noAnswer(reply: ModelReply, minChars: number): string | null {
  const chars = reply.content.trim().length;
  const reason = reply.finishReason ? `finish_reason "${reply.finishReason}"` : "no finish_reason";
  if (reply.finishReason && NO_ANSWER_REASONS.has(reply.finishReason)) return `${reason}, ${chars} chars`;
  if (chars < minChars) return `${chars} chars where at least ${minChars} are expected, ${reason}`;
  return null;
}

async function send(
  apiKey: string,
  model: string,
  body: Record<string, unknown>
): Promise<ModelReply> {
  const startTime = Date.now();

  const res = await fetch(OPENROUTER_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "HTTP-Referer": "https://rightmind.app",
      "X-Title": "RightMind Advisory Platform",
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errorBody = await res.text();
    throw new Error(
      `OpenRouter API error (${res.status}): ${errorBody}`
    );
  }

  const data = await res.json();
  const durationMs = Date.now() - startTime;

  if (data.error) {
    const errorMsg = data.error.message || JSON.stringify(data.error);
    throw new Error(`OpenRouter Error: ${errorMsg}`);
  }

  // With web search, OpenRouter runs the search loop and returns one message.
  // Its content can hold text the model wrote between searches, so non-empty
  // content does not prove there is an answer. callModel() checks.
  const choice = data.choices?.[0];
  const content = typeof choice?.message?.content === "string" ? choice.message.content : "";

  return {
    id: data.id || "unknown",
    model: data.model || model,
    content,
    // Extract reasoning from the response (OpenRouter unified field)
    reasoning: choice?.message?.reasoning || undefined,
    finishReason: choice?.finish_reason || undefined,
    usage: {
      prompt_tokens: data.usage?.prompt_tokens ?? 0,
      completion_tokens: data.usage?.completion_tokens ?? 0,
      total_tokens: data.usage?.total_tokens ?? 0,
      costUsd: typeof data.usage?.cost === "number" ? data.usage.cost : 0,
    },
    _durationMs: durationMs,
  };
}

/**
 * One model call. A reply that is empty, ends on a tool call or an error, or
 * is shorter than `minChars` is not an answer: the call is made once more, and
 * if that fails too it throws. It never returns such a reply as a success.
 */
export async function callModel(
  model: string,
  messages: LLMMessage[],
  options?: {
    /** Not sent on JSON calls (see below) */
    temperature?: number;
    max_tokens?: number;
    /** Optional JSON mode — instructs the model to respond with valid JSON */
    json?: boolean;
    /** Enable OpenRouter web search — model can fetch live internet data */
    webSearch?: boolean;
    /** Per-user API key (BYOK) — falls back to env OPENROUTER_API_KEY */
    apiKey?: string;
    /** Return the thinking trace with the answer. Thinking is billed either way. */
    includeReasoning?: boolean;
    /** Shortest reply that counts as an answer (default 1). Analyses and reports pass MIN_ANSWER_CHARS. */
    minChars?: number;
  }
): Promise<ModelReply> {
  const apiKey = options?.apiKey || process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    throw new Error("No OpenRouter API key available. Please add your API key in Settings.");
  }

  // JSON mode and web search are MUTUALLY EXCLUSIVE on OpenRouter.
  // Web search is on by default for non-JSON calls.
  const useJson = options?.json === true;
  const useWebSearch = !useJson && options?.webSearch !== false;
  const maxTokens = options?.max_tokens ?? 8192;

  const body: Record<string, unknown> = {
    model,
    messages,
    // Headroom for reasoning models that count thinking against max_tokens.
    // Judges override this with 16384.
    max_tokens: maxTokens,
    provider: {
      // Privacy: only providers that don't collect/train on data
      data_collection: "deny",
      // A provider without JSON mode would otherwise take the call and
      // ignore response_format.
      ...(useJson ? { require_parameters: true } : {}),
    },
  };

  // require_parameters drops every provider that lacks any parameter in the
  // request, and no Anthropic or OpenAI endpoint lists temperature. So a JSON
  // call sends only what scripts/check-models.mjs checks (JSON_CALL_PARAMS).
  if (!useJson) {
    body.temperature = options?.temperature ?? 0.7;
  }

  // Use free Cloudflare AI for PDF parsing (avoid Mistral OCR costs)
  // Only add the plugin if any message contains a file attachment
  const hasFile = messages.some(
    (m) => Array.isArray(m.content) && m.content.some((p) => p.type === "file")
  );
  if (hasFile) {
    body.plugins = [
      { id: "file-parser", pdf: { engine: "cloudflare-ai" } },
    ];
  }

  if (useJson) {
    body.response_format = { type: "json_object" };
  }

  if (useWebSearch) {
    body.tools = [{ type: "openrouter:web_search" }];
  }

  const effort = MODEL_EFFORT[model];
  const includeTrace = options?.includeReasoning === true;
  if (effort) {
    body.reasoning = reasoningField(effort[0], includeTrace);
  }

  const minChars = options?.minChars ?? 1;
  const first = await send(apiKey, model, body);
  let reply = first;
  const problem = noAnswer(first, minChars);

  if (problem) {
    console.warn(`[callModel] ${model}: ${problem}. Retrying once.`);
    // Out of room before the answer: the same request would run out again.
    // More room alone was measured not to help a model that thinks to fill it,
    // so the retry also drops to the model's least thinking.
    const retryBody =
      first.finishReason === "length"
        ? {
            ...body,
            max_tokens: Math.max(maxTokens, Math.min(maxTokens * 2, MAX_RETRY_TOKENS)),
            ...(effort ? { reasoning: reasoningField(effort[1], includeTrace) } : {}),
          }
        : body;
    const second = await send(apiKey, model, retryBody);
    const billed = first.usage.costUsd + second.usage.costUsd;
    const stillWrong = noAnswer(second, minChars);
    if (stillWrong) {
      throw new Error(
        `${model} gave no usable answer in 2 attempts ($${billed.toFixed(4)} billed): ${stillWrong}`
      );
    }
    // Both attempts were billed.
    reply = {
      ...second,
      usage: {
        prompt_tokens: first.usage.prompt_tokens + second.usage.prompt_tokens,
        completion_tokens: first.usage.completion_tokens + second.usage.completion_tokens,
        total_tokens: first.usage.total_tokens + second.usage.total_tokens,
        costUsd: billed,
      },
      _durationMs: first._durationMs + second._durationMs,
    };
  }

  if (reply.finishReason === "length") {
    console.warn(
      `[callModel] ${model}: answer cut off at max_tokens (${reply.content.length} chars kept).`
    );
  }
  return reply;
}

