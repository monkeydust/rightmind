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

export type ReasoningEffort = "minimal" | "low" | "medium" | "high";

/**
 * Thinking effort sent with each pinned model. Thinking and the answer share
 * max_tokens. Each value is the model's own default on 2026-11-28, so sending
 * it changes nothing today but stops a later default from deciding.
 * The one exception is MiniMax M3.1 Flash, whose default is "max": OpenRouter
 * sizes that at about 95% of max_tokens, and "high" at about 80%.
 * null: the model offers no effort levels, so it is left alone.
 */
const MODEL_EFFORT: Record<string, ReasoningEffort | null> = {
  "anthropic/claude-opus-5.5": "high",
  "openai/gpt-6.2-sol": "medium",
  "google/gemini-4-hydrogen": "medium",
  "google/gemini-4-neon": "medium",
  "google/gemini-3.5-flash-lite": "minimal",
  "deepseek/deepseek-v4.1-flash-1017": "high",
  "x-ai/grok-4.3": "low",
  "minimax/minimax-m3.1-flash": "high",
  "tencent/hy4": "high",
  "z-ai/glm-5.2": "high",
  "moonshotai/kimi-k2.6": null,
  "xiaomi/mimo-v2.6-pro": null,
};

/** undefined for a model with no entry. A test keeps every pinned model in the table. */
export function effortFor(model: string): ReasoningEffort | null | undefined {
  return MODEL_EFFORT[model];
}

export function resolveModel(
  model: string,
  hasFile: boolean,
  tier: ModelTier = "premium"
): string {
  if (!hasFile) return model;
  return FILE_MODEL_SWAPS[tier][model] ?? model;
}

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
  }
): Promise<LLMResponse & { _durationMs: number }> {
  const apiKey = options?.apiKey || process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    throw new Error("No OpenRouter API key available. Please add your API key in Settings.");
  }

  const startTime = Date.now();

  // JSON mode and web search are MUTUALLY EXCLUSIVE on OpenRouter.
  // Web search is on by default for non-JSON calls.
  const useJson = options?.json === true;
  const useWebSearch = !useJson && options?.webSearch !== false;

  const body: Record<string, unknown> = {
    model,
    messages,
    // Headroom for reasoning models that count thinking against max_tokens.
    // Judges override this with 16384.
    max_tokens: options?.max_tokens ?? 8192,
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
  if (effort) {
    body.reasoning = {
      effort,
      ...(options?.includeReasoning ? {} : { exclude: true }),
    };
  }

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

  const choice = data.choices?.[0];
  if (!choice?.message?.content) {
    throw new Error(
      `OpenRouter returned no content. Response: ${JSON.stringify(data)}`
    );
  }

  // Extract reasoning from the response (OpenRouter unified field)
  const reasoning = choice.message.reasoning || undefined;

  return {
    id: data.id || "unknown",
    model: data.model || model,
    content: choice.message.content,
    reasoning,
    usage: {
      prompt_tokens: data.usage?.prompt_tokens ?? 0,
      completion_tokens: data.usage?.completion_tokens ?? 0,
      total_tokens: data.usage?.total_tokens ?? 0,
      costUsd: typeof data.usage?.cost === "number" ? data.usage.cost : 0,
    },
    _durationMs: durationMs,
  };
}

