import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  callModel,
  ModelCallError,
  transientBackoffMs,
  todayLine,
  effortFor,
  MIN_ANSWER_CHARS,
  DEFAULT_MAX_TOKENS,
  DEBATE_MAX_TOKENS,
  WORKER_MAX_TOKENS,
  JUDGE_MAX_TOKENS,
} from "../llm";
import { collectModelIds, JSON_CALL_PARAMS } from "../../../scripts/check-models.mjs";

const fetchMock = vi.fn();
const messages = [{ role: "user" as const, content: "hi" }];
const OPUS = "anthropic/claude-opus-5.5";

/** The request body of the one call made, as OpenRouter would receive it. */
async function bodyOf(options: Parameters<typeof callModel>[2], model = "lab/model") {
  await callModel(model, messages, { apiKey: "test-key", ...options });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  return JSON.parse(fetchMock.mock.calls[0][1].body) as Record<string, unknown>;
}

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({
    ok: true,
    json: async () => ({ id: "gen-1", model: "lab/model", choices: [{ message: { content: "ok" } }] }),
  });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("callModel: a reply that is not an answer", () => {
  const HY4 = "tencent/hy4";
  const PREAMBLE = "I'll research current UK benchmarks before building the financial model.";
  const ANSWER = "## Sub-Task Analysis\n" + "Rent, rates and staffing, with sources. ".repeat(40);

  const reply = (content: string, finish_reason: string, cost = 0.1) => ({
    ok: true,
    json: async () => ({
      id: "gen-1",
      model: HY4,
      choices: [{ message: { content }, finish_reason }],
      usage: { prompt_tokens: 1000, completion_tokens: 9000, total_tokens: 10000, cost },
    }),
  });
  const sent = () => fetchMock.mock.calls.map((c) => JSON.parse(c[1].body));
  const sentMaxTokens = () => sent().map((body) => body.max_tokens);
  const ask = (options: Parameters<typeof callModel>[2] = {}, model = HY4) =>
    callModel(model, messages, { apiKey: "test-key", ...options });

  it("retries a preamble that ran out of room with twice the room and the least thinking", async () => {
    fetchMock.mockResolvedValueOnce(reply(PREAMBLE, "length", 0.09)).mockResolvedValueOnce(reply(ANSWER, "stop", 0.11));

    const result = await ask({ minChars: MIN_ANSWER_CHARS }, OPUS);

    expect(result.content).toBe(ANSWER);
    expect(sent().map((body) => [body.max_tokens, body.reasoning])).toEqual([
      [16384, { effort: "medium", exclude: true }],
      [32768, { effort: "low", exclude: true }],
    ]);
    // Both attempts were billed, so both are counted.
    expect(result.usage.costUsd).toBeCloseTo(0.2);
    expect(result.usage.total_tokens).toBe(20000);
  });

  it("fails, naming the model and the money spent, when the retry is a preamble too", async () => {
    fetchMock.mockResolvedValue(reply(PREAMBLE, "length", 0.09));

    await expect(ask({ minChars: MIN_ANSWER_CHARS })).rejects.toThrow(
      `tencent/hy4 gave no usable answer in 2 attempts ($0.1800 billed): ${PREAMBLE.length} chars where at least 1500 are expected, finish_reason "length"`
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rejects a short reply even when the model says it finished", async () => {
    fetchMock.mockResolvedValue(reply(PREAMBLE, "stop"));

    await expect(ask({ minChars: MIN_ANSWER_CHARS })).rejects.toThrow("gave no usable answer");
    expect(sentMaxTokens()).toEqual([16384, 16384]);
  });

  it("retries a reply that stopped on a tool call, however much text came before it", async () => {
    fetchMock.mockResolvedValueOnce(reply(ANSWER, "tool_calls")).mockResolvedValueOnce(reply(ANSWER, "stop"));

    expect((await ask({ minChars: MIN_ANSWER_CHARS })).finishReason).toBe("stop");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("treats an empty reply the same way, with or without a minimum", async () => {
    fetchMock.mockResolvedValue(reply("", "length"));

    await expect(ask()).rejects.toThrow("0 chars where at least 1 are expected");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps a long answer that was cut off, and reports that it was", async () => {
    fetchMock.mockResolvedValue(reply(ANSWER, "length"));

    const result = await ask({ minChars: MIN_ANSWER_CHARS });

    expect(result.content).toBe(ANSWER);
    expect(result.finishReason).toBe("length");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("accepts a short reply where no minimum is asked for, such as a follow-up", async () => {
    fetchMock.mockResolvedValue(reply("Yes.", "stop"));

    expect((await ask()).content).toBe("Yes.");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("callModel: a transient failure", () => {
  const ANSWER = "## Analysis\n" + "Rent, rates and staffing, with sources. ".repeat(40);
  const ok = (content: string, finish_reason = "stop", cost = 0.1) => ({
    ok: true,
    json: async () => ({
      id: "gen-1",
      model: "lab/model",
      choices: [{ message: { content }, finish_reason }],
      usage: { prompt_tokens: 1000, completion_tokens: 9000, total_tokens: 10000, cost },
    }),
  });
  const http = (status: number, text = '{"error":{"message":"The operation was aborted"}}') => ({
    ok: false,
    status,
    text: async () => text,
  });
  const bodies = () => fetchMock.mock.calls.map((c) => c[1].body);

  /** Run a call to its end, letting the backoff pass. Resolves to the reply or the error. */
  async function settle(options: Parameters<typeof callModel>[2] = {}, model = "lab/model") {
    const outcome = callModel(model, messages, { apiKey: "test-key", ...options }).then(
      (reply) => ({ reply, error: undefined }),
      (error: Error) => ({ reply: undefined, error })
    );
    await vi.advanceTimersByTimeAsync(5000);
    return outcome;
  }

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([502, 503, 504])("retries HTTP %i once with the same request, and returns the answer", async (status) => {
    fetchMock.mockResolvedValueOnce(http(status)).mockResolvedValueOnce(ok(ANSWER));

    const { reply } = await settle({ minChars: MIN_ANSWER_CHARS });

    expect(reply?.content).toBe(ANSWER);
    expect(reply?.attempts).toBe(2);
    expect(reply?.usage.costUsd).toBeCloseTo(0.1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(bodies()[1]).toBe(bodies()[0]);
  });

  it("retries a network error once", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValueOnce(ok(ANSWER));

    const { reply } = await settle();

    expect(reply?.content).toBe(ANSWER);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries a reply whose body broke off, and a gateway error reported inside a 200", async () => {
    fetchMock
      .mockResolvedValueOnce({ ok: true, json: async () => { throw new SyntaxError("Unexpected end of JSON input"); } })
      .mockResolvedValueOnce(ok(ANSWER));
    expect((await settle()).reply?.content).toBe(ANSWER);

    fetchMock
      .mockResolvedValueOnce({ ok: true, json: async () => ({ error: { code: 502, message: "Provider returned error" } }) })
      .mockResolvedValueOnce(ok(ANSWER));
    expect((await settle()).reply?.content).toBe(ANSWER);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("waits 2 to 5 seconds before the retry, and not at all before a first attempt", async () => {
    for (const [random, waitMs] of [[0, 2000], [0.5, 3500], [0.9999999, 5000]] as const) {
      vi.spyOn(Math, "random").mockReturnValue(random);
      expect(transientBackoffMs()).toBe(waitMs);
    }
    vi.spyOn(Math, "random").mockReturnValue(0);
    fetchMock.mockResolvedValueOnce(http(504)).mockResolvedValueOnce(ok(ANSWER));

    const pending = callModel("lab/model", messages, { apiKey: "test-key" });
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([400, 401, 402, 403, 404, 408, 429, 500])("does not retry HTTP %i", async (status) => {
    fetchMock.mockResolvedValue(http(status, "refused"));

    const { error } = await settle();

    expect(error?.message).toBe(`OpenRouter API error (${status}): refused`);
    expect(error).not.toBeInstanceOf(ModelCallError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry an error reported inside a 200 that is not a gateway failure", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ error: { code: 400, message: "bad request" } }) });

    expect((await settle()).error?.message).toBe("OpenRouter Error: bad request");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stops after two attempts when the retry fails the same way, and keeps the error text", async () => {
    fetchMock.mockResolvedValue(http(504));

    const { error } = await settle();

    expect(error).toBeInstanceOf(ModelCallError);
    expect(error?.message).toBe(
      'lab/model failed in 2 attempts ($0.0000 billed): OpenRouter API error (504): {"error":{"message":"The operation was aborted"}}'
    );
    expect((error as ModelCallError).billedUsd).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("gives up with the 4xx as it is when the retry is refused", async () => {
    fetchMock.mockResolvedValueOnce(http(503)).mockResolvedValueOnce(http(404, "No endpoints found"));

    expect((await settle()).error?.message).toBe("OpenRouter API error (404): No endpoints found");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry again when the retry of a 504 comes back with no answer: two attempts in all", async () => {
    fetchMock.mockResolvedValueOnce(http(504)).mockResolvedValue(ok("", "length", 0.09));

    const { error } = await settle({ minChars: MIN_ANSWER_CHARS });

    expect(error).toBeInstanceOf(ModelCallError);
    expect(error?.message).toContain("lab/model gave no usable answer in 2 attempts ($0.0900 billed): ");
    expect((error as ModelCallError).billedUsd).toBeCloseTo(0.09);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry again when the retry of an empty reply hits a 504, and still reports what was billed", async () => {
    fetchMock.mockResolvedValueOnce(ok("", "length", 0.09)).mockResolvedValue(http(504));

    const { error } = await settle();

    expect(error).toBeInstanceOf(ModelCallError);
    expect(error?.message).toContain("gave no usable answer in 2 attempts ($0.0900 billed)");
    expect(error?.message).toContain("then OpenRouter API error (504)");
    expect((error as ModelCallError).billedUsd).toBeCloseTo(0.09);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("logs the retry with the model and the status, and nothing from the error body", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(http(504, "body text that stays out of the log")).mockResolvedValueOnce(ok(ANSWER));

    await settle();

    expect(warn.mock.calls.map((c) => c[0])).toEqual(["[callModel] lab/model: HTTP 504. Retrying once after 2.0s."]);
  });
});

describe("callModel: JSON calls", () => {
  it("only go to providers that support every parameter sent", async () => {
    const body = await bodyOf({ json: true });

    expect(body.provider).toEqual({ data_collection: "deny", require_parameters: true });
    expect(body.response_format).toEqual({ type: "json_object" });
  });

  it("send no temperature, which Anthropic and OpenAI endpoints do not list", async () => {
    const body = await bodyOf({ json: true, temperature: 0.4 });

    expect(body).not.toHaveProperty("temperature");
  });

  it("send exactly the parameters the model check requires of an endpoint", async () => {
    const body = await bodyOf({ json: true, temperature: 0.4, max_tokens: 3000 }, OPUS);
    const routing = ["model", "messages", "provider"];

    expect(Object.keys(body).filter((k) => !routing.includes(k)).sort()).toEqual([...JSON_CALL_PARAMS].sort());
  });

  it("never search the web", async () => {
    expect(await bodyOf({ json: true, webSearch: true })).not.toHaveProperty("tools");
  });
});

describe("callModel: text calls", () => {
  it("keep temperature and web search, and accept any provider that keeps data private", async () => {
    const body = await bodyOf({ temperature: 0.6 });

    expect(body.provider).toEqual({ data_collection: "deny" });
    expect(body.temperature).toBe(0.6);
    expect(body.tools).toEqual([{ type: "openrouter:web_search" }]);
    expect(body).not.toHaveProperty("response_format");
  });

  it("drop the search tool when webSearch is false", async () => {
    expect(await bodyOf({ webSearch: false })).not.toHaveProperty("tools");
  });
});

describe("reasoning effort", () => {
  const pinned = collectModelIds(process.cwd()).models.map((m) => m.id);

  it("is decided for every model pinned in this repo", () => {
    expect(pinned.length).toBeGreaterThan(0);
    expect(pinned.filter((id) => effortFor(id) === undefined)).toEqual([]);
  });

  it("is sent with the model, with the trace left out by default", async () => {
    expect((await bodyOf({}, OPUS)).reasoning).toEqual({ effort: "medium", exclude: true });
  });

  it("does not change when traces are asked for; only the trace comes back", async () => {
    expect((await bodyOf({ includeReasoning: true }, OPUS)).reasoning).toEqual({ effort: "medium" });
  });

  it.each([
    "anthropic/claude-fable-5.2",
    "anthropic/claude-opus-5.5",
    "google/gemini-4-neon",
    "openai/gpt-6.2-astra",
  ])("%s thinks at medium on an ordinary call and at high as a judge", async (model) => {
    expect((await bodyOf({}, model)).reasoning).toEqual({ effort: "medium", exclude: true });
    fetchMock.mockClear();
    expect((await bodyOf({ deep: true }, model)).reasoning).toEqual({ effort: "high", exclude: true });
  });

  it("gives a model with no judge level its normal one when a judge call asks", async () => {
    expect(effortFor("z-ai/glm-5.2", true)).toBe("high");
    expect(effortFor("openai/gpt-6.2-sol", true)).toBe("medium");
    expect((await bodyOf({ deep: true }, "tencent/hy4")).reasoning).toEqual({ effort: "none" });
  });

  it("keeps DeepSeek V4.1 Flash at low: at high it left the answer no room", async () => {
    expect((await bodyOf({}, "deepseek/deepseek-v4.1-flash-1017")).reasoning).toEqual({ effort: "low", exclude: true });
  });

  it("calls Hy4 with thinking off, the only setting that produced an answer when measured", async () => {
    expect((await bodyOf({}, "tencent/hy4")).reasoning).toEqual({ effort: "none" });
  });

  it("keeps MiniMax M3.1 Flash off its own default of max", async () => {
    expect((await bodyOf({}, "minimax/minimax-m3.1-flash")).reasoning).toEqual({ effort: "medium", exclude: true });
  });

  it("is not sent to a model that has no effort levels, or to one with no entry", async () => {
    expect(effortFor("moonshotai/kimi-k2.6")).toBeNull();
    expect(await bodyOf({ includeReasoning: true }, "moonshotai/kimi-k2.6")).not.toHaveProperty("reasoning");
    fetchMock.mockClear();
    expect(await bodyOf({})).not.toHaveProperty("reasoning");
  });
});

describe("callModel: room for thinking and the answer", () => {
  const DEEPSEEK = "deepseek/deepseek-v4.1-flash-1017";

  it("gives a call 16,384 tokens unless the caller says otherwise", async () => {
    expect(DEFAULT_MAX_TOKENS).toBe(16384);
    expect((await bodyOf({})).max_tokens).toBe(16384);
    fetchMock.mockClear();
    expect((await bodyOf({ max_tokens: 3000 })).max_tokens).toBe(3000);
  });

  it("sizes the named seats from the answers measured in them", () => {
    expect([DEBATE_MAX_TOKENS, WORKER_MAX_TOKENS, JUDGE_MAX_TOKENS]).toEqual([20480, 32768, 32768]);
  });

  it("gives DeepSeek V4.1 Flash at least 24,576, but leaves a small call alone", async () => {
    expect((await bodyOf({}, DEEPSEEK)).max_tokens).toBe(24576);
    fetchMock.mockClear();
    expect((await bodyOf({ max_tokens: JUDGE_MAX_TOKENS }, DEEPSEEK)).max_tokens).toBe(32768);
    fetchMock.mockClear();
    expect((await bodyOf({ max_tokens: 3000 }, DEEPSEEK)).max_tokens).toBe(3000);
  });

  it("doubles a judge's room on the retry, and stops doubling at 65,536", async () => {
    const cutOff = {
      ok: true,
      json: async () => ({ id: "g", model: "m", choices: [{ message: { content: "" }, finish_reason: "length" }] }),
    };
    fetchMock.mockResolvedValue(cutOff);

    await expect(callModel("lab/model", messages, { apiKey: "k", max_tokens: JUDGE_MAX_TOKENS })).rejects.toThrow();
    await expect(callModel("lab/model", messages, { apiKey: "k", max_tokens: 50000 })).rejects.toThrow();

    const sent = fetchMock.mock.calls.map((c) => JSON.parse(c[1].body).max_tokens);
    expect(sent).toEqual([32768, 65536, 50000, 65536]);
  });

  it("logs what every reply used, with thinking tokens and searches when OpenRouter reports them", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        id: "g",
        model: "m",
        choices: [{ message: { content: "An answer." }, finish_reason: "stop" }],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 5000,
          total_tokens: 5100,
          completion_tokens_details: { reasoning_tokens: 4200 },
          server_tool_use_details: { web_search_requests: 3 },
        },
      }),
    });

    await callModel("lab/model", messages, { apiKey: "k" });

    expect(log).toHaveBeenCalledWith(
      '[callModel] lab/model: 5000 output tokens, thinking 4200, searches 3, max_tokens 16384, 10 chars, finish_reason "stop"'
    );
    log.mockRestore();
  });
});

describe("callModel: every model is told today's date", () => {
  type Message = { role: string; content: string | { type: string; text?: string }[] };
  const LINE =
    'Today\'s date is 29 November 2026 (2026-11-29, UTC). Work out "this year", "next spring" and any other relative date from it.';

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-29T23:59:30Z"));
  });
  afterEach(() => vi.useRealTimers());

  const sentMessages = async (input: Parameters<typeof callModel>[1], options: Parameters<typeof callModel>[2] = {}) => {
    await callModel("lab/model", input, { apiKey: "test-key", ...options });
    return JSON.parse(fetchMock.mock.calls.at(-1)![1].body).messages as Message[];
  };

  it("at the end of the system prompt, leaving the prompt and the user's message as they were", async () => {
    const out = await sentMessages([
      { role: "system", content: "You are a meticulous Risk Analyst.\n" },
      { role: "user", content: "Should we open next spring?" },
    ]);

    expect(out).toEqual([
      { role: "system", content: `You are a meticulous Risk Analyst.\n\n${LINE}` },
      { role: "user", content: "Should we open next spring?" },
    ]);
  });

  it("in UTC, with the day and no time of day", async () => {
    expect(todayLine(new Date("2027-01-01T00:00:01Z"))).toContain("1 January 2027 (2027-01-01, UTC)");
    expect(todayLine(new Date("2026-12-31T23:59:59Z"))).toContain("31 December 2026 (2026-12-31, UTC)");
    expect(todayLine()).toBe(LINE);
    expect(LINE).not.toMatch(/\d:\d\d/);
  });

  it("is the same text all day, so a cached prompt stays valid", async () => {
    const morning = await sentMessages([{ role: "system", content: "P" }]);
    vi.setSystemTime(new Date("2026-11-29T00:00:00Z"));
    const midnight = await sentMessages([{ role: "system", content: "P" }]);

    expect(midnight).toEqual(morning);
  });

  it("as a system message of its own when the call has none", async () => {
    const out = await sentMessages(messages);

    expect(out).toEqual([{ role: "system", content: LINE }, ...messages]);
  });

  it("on JSON calls and on judge calls too", async () => {
    for (const options of [{ json: true }, { webSearch: false, deep: true }]) {
      const out = await sentMessages([{ role: "system", content: "P" }], options);
      expect(out[0].content).toBe(`P\n\n${LINE}`);
    }
  });

  it("as a text part when the system prompt is made of parts", async () => {
    const out = await sentMessages([{ role: "system", content: [{ type: "text", text: "P" }] }]);

    expect(out[0].content).toEqual([{ type: "text", text: "P" }, { type: "text", text: LINE }]);
  });

  it("without changing the caller's own messages", async () => {
    const input = [{ role: "system" as const, content: "P" }];
    await sentMessages(input);

    expect(input).toEqual([{ role: "system", content: "P" }]);
  });

  it("and the retry carries the same line", async () => {
    fetchMock
      .mockResolvedValueOnce({ ok: true, json: async () => ({ choices: [{ message: { content: "" }, finish_reason: "length" }] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }) });
    await callModel("lab/model", [{ role: "system", content: "P" }], { apiKey: "test-key" });

    const bodies = fetchMock.mock.calls.map((c) => JSON.parse(c[1].body).messages[0].content);
    expect(bodies).toEqual([`P\n\n${LINE}`, `P\n\n${LINE}`]);
  });
});

describe("callModel: the pages a search returned, and how many attempts it took", () => {
  const cite = (url: unknown, title?: unknown) => ({ type: "url_citation", url_citation: { url, title, content: "page text" } });
  const reply = (content: string, finish_reason: string, annotations?: unknown) => ({
    ok: true,
    json: async () => ({ id: "g", model: "m", choices: [{ message: { content, annotations }, finish_reason }] }),
  });
  const ask = (options: Parameters<typeof callModel>[2] = {}) =>
    callModel("lab/model", messages, { apiKey: "test-key", ...options });

  it("keeps each page's address and title, once, in the order given, and none of the page text", async () => {
    fetchMock.mockResolvedValue(
      reply("An answer.", "stop", [
        cite("https://www.gov.uk/wage-rates", "  Minimum wage\n rates  "),
        cite("https://example.org/a", "A"),
        cite("https://www.gov.uk/wage-rates", "Minimum wage rates, again"),
        { type: "something_else" },
        null,
      ])
    );

    const result = await ask();

    expect(result.sources).toEqual([
      { url: "https://www.gov.uk/wage-rates", title: "Minimum wage rates" },
      { url: "https://example.org/a", title: "A" },
    ]);
    expect(JSON.stringify(result.sources)).not.toContain("page text");
  });

  it("drops anything that is not a web address and uses the address when there is no title", async () => {
    fetchMock.mockResolvedValue(
      reply("An answer.", "stop", [
        cite("javascript:alert(1)", "bad"),
        cite("ftp://files.example/x", "bad"),
        cite(42, "bad"),
        cite("https://untitled.example/page"),
        cite("https://long.example", "t".repeat(500)),
      ])
    );

    const { sources } = await ask();

    expect(sources!.map((s) => s.url)).toEqual(["https://untitled.example/page", "https://long.example"]);
    expect(sources![0].title).toBe("https://untitled.example/page");
    expect(sources![1].title).toHaveLength(200);
  });

  it("keeps at most 15 pages from one call", async () => {
    const fifty = Array.from({ length: 50 }, (_, i) => cite(`https://example.org/${i}`, `Page ${i}`));
    fetchMock.mockResolvedValue(reply("An answer.", "stop", fifty));

    const { sources } = await ask();

    expect(sources).toHaveLength(15);
    expect(sources![14].url).toBe("https://example.org/14");
  });

  it("has no pages for a call that did not search", async () => {
    fetchMock.mockResolvedValue(reply("An answer.", "stop"));

    expect((await ask({ webSearch: false })).sources).toEqual([]);
  });

  it("reports one attempt for a first-time answer", async () => {
    fetchMock.mockResolvedValue(reply("An answer.", "stop"));

    expect((await ask()).attempts).toBe(1);
  });

  it("reports two attempts after a retry, with the pages of the reply that was kept", async () => {
    fetchMock
      .mockResolvedValueOnce(reply("", "length", [cite("https://first.example", "First attempt")]))
      .mockResolvedValueOnce(reply("An answer.", "stop", [cite("https://second.example", "Second attempt")]));

    const result = await ask();

    expect(result.attempts).toBe(2);
    expect(result.sources).toEqual([{ url: "https://second.example", title: "Second attempt" }]);
  });
});
