import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { callModel, effortFor } from "../llm";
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
    expect((await bodyOf({}, OPUS)).reasoning).toEqual({ effort: "high", exclude: true });
  });

  it("does not change when traces are asked for; only the trace comes back", async () => {
    expect((await bodyOf({ includeReasoning: true }, OPUS)).reasoning).toEqual({ effort: "high" });
  });

  it("keeps MiniMax M3.1 Flash off its own default of max", async () => {
    expect((await bodyOf({}, "minimax/minimax-m3.1-flash")).reasoning).toEqual({ effort: "high", exclude: true });
  });

  it("is not sent to a model that has no effort levels, or to one with no entry", async () => {
    expect(effortFor("moonshotai/kimi-k2.6")).toBeNull();
    expect(await bodyOf({ includeReasoning: true }, "moonshotai/kimi-k2.6")).not.toHaveProperty("reasoning");
    fetchMock.mockClear();
    expect(await bodyOf({})).not.toHaveProperty("reasoning");
  });
});
