/**
 * OpenRouter LLM client.
 *
 * Thin wrapper around the OpenRouter chat completions API.
 * All model calls go through this single function.
 */

import type { LLMMessage, LLMResponse, ModelTier, Source } from "./types";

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
 * Thinking effort for each pinned model. Thinking and the answer share
 * max_tokens, and OpenRouter sizes thinking as a share of it (high about 80%,
 * medium 50%, low 20%), so more room also allows more thinking.
 *
 * normal: every call unless the caller asks for `deep`. Sized so the answer
 *    keeps half the room on a call that searches: at high and 8,192 tokens,
 *    Opus 5.5, DeepSeek V4.1 Flash and MiniMax M3.1 Flash were cut off or
 *    returned nothing (paid runs, 2026-11-29).
 * deep: judges, which do not search and run in one step. The one measured
 *    judge call at high used under half its allowance.
 * least: the lowest level the model accepts, for the one retry after a reply
 *    ran out of room before the answer.
 * null: the model offers no effort levels, so nothing is sent.
 *
 * Hy4 runs with thinking off. With it on, at any level and with up to four
 * times the room, it spent the whole budget thinking and wrote no answer
 * (7 measured calls, 2026-11-28; Hy3 did the same).
 */
type Effort = { normal: ReasoningEffort; least: ReasoningEffort; deep?: ReasoningEffort };

const MODEL_EFFORT: Record<string, Effort | null> = {
  "anthropic/claude-fable-5.2": { normal: "medium", deep: "high", least: "low" },
  "anthropic/claude-opus-5.5": { normal: "medium", deep: "high", least: "low" },
  "google/gemini-4-neon": { normal: "medium", deep: "high", least: "low" },
  "openai/gpt-6.2-astra": { normal: "medium", deep: "high", least: "low" },
  "openai/gpt-6.2-sol": { normal: "medium", least: "low" },
  "google/gemini-4-hydrogen": { normal: "medium", least: "low" },
  "google/gemini-3.5-flash-lite": { normal: "minimal", least: "minimal" },
  // No medium level exists. At high it left the answer too little room in 7 of 11 calls.
  "deepseek/deepseek-v4.1-flash-1017": { normal: "low", least: "none" },
  "x-ai/grok-4.3": { normal: "low", least: "none" },
  // Its own default is max, about 95% of max_tokens.
  "minimax/minimax-m3.1-flash": { normal: "medium", least: "low" },
  "tencent/hy4": { normal: "none", least: "none" },
  "z-ai/glm-5.2": { normal: "high", least: "none" },
  "moonshotai/kimi-k2.6": null,
  "xiaomi/mimo-v2.6-pro": null,
};

/** undefined for a model with no entry. A test keeps every pinned model in the table. */
export function effortFor(model: string, deep = false): ReasoningEffort | null | undefined {
  const entry = MODEL_EFFORT[model];
  if (!entry) return entry;
  return (deep && entry.deep) || entry.normal;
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

/**
 * Room for thinking plus the answer, per step of a search. Sized from the
 * largest answer measured in each kind of seat on 2026-11-29, plus half again,
 * doubled because `normal` effort may give half the room to thinking.
 */
/** Panel analyses and Round Table rounds: largest answer about 4,800 tokens. */
export const DEFAULT_MAX_TOKENS = 16384;
/** Stress Tester proposer and refiner: largest answer about 5,700 tokens. */
export const DEBATE_MAX_TOKENS = 20480;
/** Deep Dive workers: largest answer 13,927 tokens. */
export const WORKER_MAX_TOKENS = 32768;
/** Judges and the Meta-Judge: largest answer 7,980 tokens, at `deep` effort. */
export const JUDGE_MAX_TOKENS = 32768;

/**
 * A model that needs more than the caller's room. DeepSeek V4.1 Flash wrote
 * answers of up to 7,658 tokens and ran out at 8,192 in 7 of 11 calls.
 * Applied only to calls that ask for DEFAULT_MAX_TOKENS or more, so a small
 * call (Refine) keeps its own limit.
 */
const MODEL_MIN_TOKENS: Record<string, number> = {
  "deepseek/deepseek-v4.1-flash-1017": 24576,
};

/** A retry after running out of room doubles max_tokens, up to this. */
const MAX_RETRY_TOKENS = 65536;

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/**
 * What every model is told about the date. Without it a model that does not
 * search has to guess the year, and "next spring" in a challenge means nothing:
 * four of seven Dragon benchmark reports planned for a spring that had passed
 * (2026-11-29, /root/reports/rightmind-bakery-compare.md).
 *
 * UTC, and the day only. A time of day would change every request and defeat
 * prompt caching; the day changes once in 24 hours.
 */
export function todayLine(now: Date = new Date()): string {
  const iso = now.toISOString().slice(0, 10);
  const long = `${now.getUTCDate()} ${MONTHS[now.getUTCMonth()]} ${now.getUTCFullYear()}`;
  return `Today's date is ${long} (${iso}, UTC). Work out "this year", "next spring" and any other relative date from it.`;
}

/**
 * The messages with today's date added to the system prompt. It goes at the
 * END of the system prompt, so the long fixed part before it stays the same
 * from one day to the next. A call with no system message gets one.
 */
function withToday(messages: LLMMessage[]): LLMMessage[] {
  const today = todayLine();
  const at = messages.findIndex((m) => m.role === "system");
  if (at === -1) return [{ role: "system", content: today }, ...messages];

  const system = messages[at];
  const content =
    typeof system.content === "string"
      ? `${system.content.trimEnd()}\n\n${today}`
      : [...system.content, { type: "text" as const, text: today }];
  return messages.map((m, i) => (i === at ? { ...m, content } : m));
}

/** Most pages kept from one call. One measured call returned 50. */
export const MAX_SOURCES_PER_CALL = 15;
const MAX_SOURCE_TITLE_CHARS = 200;

/**
 * The pages a search returned, from the `url_citation` annotations OpenRouter
 * attaches to the message. The answer text itself usually carries no links.
 * Web addresses only, each once, in the order given.
 */
function sourcesFrom(annotations: unknown): Source[] {
  if (!Array.isArray(annotations)) return [];
  const seen = new Set<string>();
  const sources: Source[] = [];
  for (const annotation of annotations) {
    const citation = (annotation as { url_citation?: { url?: unknown; title?: unknown } } | null)?.url_citation;
    const url = typeof citation?.url === "string" ? citation.url.trim() : "";
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    const title = typeof citation?.title === "string" ? citation.title.replace(/\s+/g, " ").trim() : "";
    sources.push({ url, title: (title || url).slice(0, MAX_SOURCE_TITLE_CHARS) });
    if (sources.length === MAX_SOURCES_PER_CALL) break;
  }
  return sources;
}

/**
 * A call that was made twice and still gave no answer. Both attempts were
 * billed; the amounts are carried here so a caller that goes on without the
 * answer can still account for them.
 */
export class ModelCallError extends Error {
  constructor(
    message: string,
    readonly model: string,
    readonly billedUsd: number,
    readonly tokens: number
  ) {
    super(message);
    this.name = "ModelCallError";
  }
}

type ModelReply = LLMResponse & { _durationMs: number; _reasoningTokens?: number; _searches?: number };

/** Gateway statuses that mean "try again": the request never reached a working provider. */
const TRANSIENT_STATUSES = new Set([502, 503, 504]);

/**
 * A failure worth one more try: OpenRouter answered 502, 503 or 504, or the
 * connection failed before a reply arrived. A 4xx is never one of these: the
 * same request would be refused again.
 */
class TransientError extends Error {
  /** @param what short and safe to log, e.g. "HTTP 504" */
  constructor(message: string, readonly what: string) {
    super(message);
    this.name = "TransientError";
  }
}

/** How long to wait before the one retry of a transient failure: 2 to 5 seconds. */
export function transientBackoffMs(): number {
  return 2000 + Math.floor(Math.random() * 3001);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Why a reply cannot be used as an answer, or null if it can. */
function noAnswer(reply: ModelReply, minChars: number): string | null {
  const chars = reply.content.trim().length;
  const reason = reply.finishReason ? `finish_reason "${reply.finishReason}"` : "no finish_reason";
  if (reply.finishReason && NO_ANSWER_REASONS.has(reply.finishReason)) return `${reason}, ${chars} chars`;
  if (chars < minChars) return `${chars} chars where at least ${minChars} are expected, ${reason}`;
  return null;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function send(
  apiKey: string,
  model: string,
  body: Record<string, unknown>
): Promise<ModelReply> {
  const startTime = Date.now();

  let res: Response;
  try {
    res = await fetch(OPENROUTER_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://rightmind.app",
        "X-Title": "RightMind Advisory Platform",
      },
      body: JSON.stringify(body),
    });
  } catch (error) {
    // fetch rejects only when no response arrived: DNS, connection reset, socket closed.
    throw new TransientError(`OpenRouter network error: ${messageOf(error)}`, "network error");
  }

  if (!res.ok) {
    const errorBody = await res.text().catch(() => "");
    const message = `OpenRouter API error (${res.status}): ${errorBody}`;
    if (TRANSIENT_STATUSES.has(res.status)) throw new TransientError(message, `HTTP ${res.status}`);
    throw new Error(message);
  }

  let data;
  try {
    data = await res.json();
  } catch (error) {
    // A 200 whose body broke off or is not JSON: the connection failed mid-reply.
    throw new TransientError(`OpenRouter network error: reply could not be read: ${messageOf(error)}`, "network error");
  }
  const durationMs = Date.now() - startTime;

  if (data.error) {
    const errorMsg = data.error.message || JSON.stringify(data.error);
    // OpenRouter can report a provider's gateway failure inside a 200 reply.
    if (TRANSIENT_STATUSES.has(Number(data.error.code))) {
      throw new TransientError(`OpenRouter Error (${data.error.code}): ${errorMsg}`, `error ${data.error.code}`);
    }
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
    sources: sourcesFrom(choice?.message?.annotations),
    usage: {
      prompt_tokens: data.usage?.prompt_tokens ?? 0,
      completion_tokens: data.usage?.completion_tokens ?? 0,
      total_tokens: data.usage?.total_tokens ?? 0,
      costUsd: typeof data.usage?.cost === "number" ? data.usage.cost : 0,
    },
    _durationMs: durationMs,
    _reasoningTokens: data.usage?.completion_tokens_details?.reasoning_tokens,
    _searches: data.usage?.server_tool_use_details?.web_search_requests,
  };
}

/**
 * What a reply used, for the log. Budgets are sized from these lines: the
 * database keeps output tokens but not how many of them were thinking.
 */
function used(reply: ModelReply, maxTokens: number): string {
  const part = (label: string, value: number | undefined) => (value === undefined ? "" : `, ${label} ${value}`);
  return (
    `${reply.usage.completion_tokens} output tokens${part("thinking", reply._reasoningTokens)}` +
    `${part("searches", reply._searches)}, max_tokens ${maxTokens}, ${reply.content.trim().length} chars, ` +
    `finish_reason "${reply.finishReason ?? "none"}"`
  );
}

/**
 * One model call. A reply that is empty, ends on a tool call or an error, or
 * is shorter than `minChars` is not an answer: the call is made once more, and
 * if that fails too it throws. It never returns such a reply as a success.
 *
 * A transient failure (HTTP 502, 503 or 504, or a network error) is also
 * tried once more, after 2 to 5 seconds. The two kinds of retry share one
 * allowance: a call is sent at most twice, whatever goes wrong.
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
    /** Use the model's `deep` effort. For judges: no search, one step, JUDGE_MAX_TOKENS. */
    deep?: boolean;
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
  const asked = options?.max_tokens ?? DEFAULT_MAX_TOKENS;
  const maxTokens = asked >= DEFAULT_MAX_TOKENS ? Math.max(asked, MODEL_MIN_TOKENS[model] ?? 0) : asked;

  const body: Record<string, unknown> = {
    model,
    // Every model call is told today's date, here and nowhere else.
    messages: withToday(messages),
    // Thinking counts against this too. See DEFAULT_MAX_TOKENS.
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
    body.reasoning = reasoningField((options?.deep && effort.deep) || effort.normal, includeTrace);
  }

  const minChars = options?.minChars ?? 1;
  // `sends` counts requests made. Two is the limit, shared by both kinds of retry.
  let sends = 1;
  let first: ModelReply;
  try {
    first = await send(apiKey, model, body);
  } catch (error) {
    if (!(error instanceof TransientError)) throw error;
    const waitMs = transientBackoffMs();
    console.warn(`[callModel] ${model}: ${error.what}. Retrying once after ${(waitMs / 1000).toFixed(1)}s.`);
    await sleep(waitMs);
    sends = 2;
    try {
      first = await send(apiKey, model, body);
    } catch (again) {
      if (!(again instanceof TransientError)) throw again;
      throw new ModelCallError(`${model} failed in 2 attempts ($0.0000 billed): ${again.message}`, model, 0, 0);
    }
  }
  let reply: ModelReply = { ...first, attempts: sends };
  let roomUsed = maxTokens;
  const problem = noAnswer(first, minChars);
  console.log(`[callModel] ${model}: ${sends === 2 ? "retry: " : ""}${used(first, maxTokens)}`);

  if (problem && sends === 2) {
    // The one retry went on the transient failure. No third request.
    throw new ModelCallError(
      `${model} gave no usable answer in 2 attempts ($${first.usage.costUsd.toFixed(4)} billed): ${problem}`,
      model,
      first.usage.costUsd,
      first.usage.total_tokens
    );
  }

  if (problem) {
    console.warn(`[callModel] ${model}: ${problem}. Retrying once.`);
    // Out of room before the answer: the same request would run out again.
    // More room alone was measured not to help a model that thinks to fill it,
    // so the retry also drops to the model's least thinking.
    const outOfRoom = first.finishReason === "length";
    if (outOfRoom) roomUsed = Math.max(maxTokens, Math.min(maxTokens * 2, MAX_RETRY_TOKENS));
    const retryBody = outOfRoom
      ? {
          ...body,
          max_tokens: roomUsed,
          ...(effort ? { reasoning: reasoningField(effort.least, includeTrace) } : {}),
        }
      : body;
    let second: ModelReply;
    try {
      second = await send(apiKey, model, retryBody);
    } catch (error) {
      // The first attempt was billed. Carry it, so a caller that goes on can account for it.
      throw new ModelCallError(
        `${model} gave no usable answer in 2 attempts ($${first.usage.costUsd.toFixed(4)} billed): ${problem}; then ${messageOf(error)}`,
        model,
        first.usage.costUsd,
        first.usage.total_tokens
      );
    }
    console.log(`[callModel] ${model}: retry: ${used(second, roomUsed)}`);
    const billed = first.usage.costUsd + second.usage.costUsd;
    const stillWrong = noAnswer(second, minChars);
    if (stillWrong) {
      throw new ModelCallError(
        `${model} gave no usable answer in 2 attempts ($${billed.toFixed(4)} billed): ${stillWrong}`,
        model,
        billed,
        first.usage.total_tokens + second.usage.total_tokens
      );
    }
    // Both attempts were billed.
    reply = {
      ...second,
      attempts: 2,
      usage: {
        prompt_tokens: first.usage.prompt_tokens + second.usage.prompt_tokens,
        completion_tokens: first.usage.completion_tokens + second.usage.completion_tokens,
        total_tokens: first.usage.total_tokens + second.usage.total_tokens,
        costUsd: billed,
      },
      _durationMs: first._durationMs + second._durationMs,
      _reasoningTokens: second._reasoningTokens,
      _searches: second._searches,
    };
  }

  if (reply.finishReason === "length") {
    console.warn(
      `[callModel] ${model}: answer cut off at max_tokens (${reply.content.length} chars kept).`
    );
  }
  return reply;
}

