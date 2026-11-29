import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assess,
  collectModelIds,
  exitCode,
  EXIT,
  fetchEndpoints,
  run,
} from "../../../scripts/check-models.mjs";
import { resolveModel } from "../llm";
import { getAllStrategies } from "../strategies";

const REPO = process.cwd();

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeRepo(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "check-models-"));
  roots.push(root);
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return root;
}

const LLM = `const FILE_MODEL_SWAPS = {
  premium: {
    "lab/text-only": "lab/vision",
    "lab/unpinned": "lab/never-used",
  },
};
export async function callModel(model: string) {}
`;

const BOARD = `---
id: "board"
workflow: "parallel_aggregate"
agents:
  - role: "Analyst"
    model: "lab/text-only"
    dragonModel: "cheap/one"
    systemPrompt: |
      Pick a model: "not/collected"
judge:
  role: "Chair"
  model: "lab/judge"
---
Body with model: "body/ignored"
`;

const TABLE = `---
id: "table"
workflow: "multi_round_consensus"
maxRounds: 3
agents:
  - role: "Voice"
    model: "lab/text-only"
judge:
  role: "Aggregator"
  model: "lab/judge"
---
`;

const ROUTE = `const MODEL = "fast/refiner";
await callModel(MODEL, messages, { json: true });
await callModel(pickTierModel(agent, tier), messages);
`;

function small() {
  return makeRepo({
    "src/lib/llm.ts": LLM,
    "src/strategies/board.md": BOARD,
    "src/strategies/table.md": TABLE,
    "src/app/api/refine/route.ts": ROUTE,
    "src/lib/__tests__/skip.test.ts": `await callModel("test/only", []);`,
  });
}

const endpoint = (provider: string, json = true) => ({
  provider_name: provider,
  supported_parameters: [...(json ? ["response_format"] : []), "max_tokens", "reasoning", "tools"],
});

const reply = (endpoints: unknown[]) =>
  ({ ok: true, status: 200, json: async () => ({ data: { endpoints } }) }) as Response;

describe("collectModelIds", () => {
  it("reads IDs from strategies, the file-swap table and callModel constants", () => {
    const { models, problems } = collectModelIds(small());

    expect(problems).toEqual([]);
    expect(models.map((m) => m.id)).toEqual([
      "cheap/one",
      "fast/refiner",
      "lab/judge",
      "lab/text-only",
      "lab/vision",
    ]);
  });

  it("records where each ID is pinned", () => {
    const { models } = collectModelIds(small());
    const textOnly = models.find((m) => m.id === "lab/text-only")!;

    expect(textOnly.uses).toEqual([
      { file: "src/strategies/board.md", line: 6, where: "board: Analyst (premium)", needsJson: false },
      { file: "src/strategies/table.md", line: 7, where: "table: Voice (premium)", needsJson: true },
    ]);
  });

  it("marks the roles that send JSON, and the swap that stands in for one", () => {
    const { models } = collectModelIds(small());
    const needsJson = Object.fromEntries(models.map((m) => [m.id, m.needsJson]));

    expect(needsJson).toEqual({
      "cheap/one": false,
      "fast/refiner": true,
      "lab/judge": false,
      "lab/text-only": true,
      "lab/vision": true,
    });
  });

  it("reports a callModel constant it cannot resolve", () => {
    const root = makeRepo({
      "src/lib/llm.ts": LLM,
      "src/strategies/board.md": BOARD,
      "src/app/api/x/route.ts": `import { MODEL } from "./models";\nawait callModel(MODEL, []);\n`,
    });

    expect(collectModelIds(root).problems).toEqual([
      { file: "src/app/api/x/route.ts", line: 2, message: "callModel(MODEL): no string constant MODEL in this file" },
    ]);
  });

  it("reads every constant inside a tier-aware call", () => {
    const root = makeRepo({
      "src/lib/llm.ts": LLM,
      "src/strategies/board.md": BOARD,
      "src/app/api/follow-up/route.ts": [
        `const FOLLOW_UP_MODEL = "fast/premium";`,
        `const FOLLOW_UP_DRAGON_MODEL = "fast/dragon";`,
        `await callModel(`,
        `  pickTierModel({ model: FOLLOW_UP_MODEL, dragonModel: FOLLOW_UP_DRAGON_MODEL }, tier),`,
        `  messages,`,
        `  { max_tokens: 100 }`,
        `);`,
      ].join("\n"),
    });
    const { models, problems } = collectModelIds(root);
    const fromRoute = models.filter((m) => m.uses.some((u) => u.file.endsWith("route.ts")));

    expect(problems).toEqual([]);
    expect(fromRoute.map((m) => [m.id, m.uses[0].line, m.needsJson])).toEqual([
      ["fast/dragon", 3, false],
      ["fast/premium", 3, false],
    ]);
  });

  it("reports a missing swap table", () => {
    const root = makeRepo({ "src/lib/llm.ts": "export {};\n", "src/strategies/board.md": BOARD });

    expect(collectModelIds(root).problems).toEqual([
      { file: "src/lib/llm.ts", line: 1, message: "FILE_MODEL_SWAPS not found" },
    ]);
  });
});

describe("collectModelIds on this repo", () => {
  const { models, problems } = collectModelIds(REPO);
  const ids = new Set(models.map((m) => m.id));

  it("finds every model the strategy loader finds, and nothing else from the strategies", () => {
    const expected = new Set<string>();
    for (const s of getAllStrategies()) {
      for (const cfg of [...s.agents, s.judge]) {
        expected.add(cfg.model);
        if (cfg.dragonModel) expected.add(cfg.dragonModel);
      }
    }
    const fromStrategies = new Set(
      models.filter((m) => m.uses.some((u) => u.file.startsWith("src/strategies/"))).map((m) => m.id)
    );

    expect(problems).toEqual([]);
    expect([...fromStrategies].sort()).toEqual([...expected].sort());
  });

  it("finds every model a file attachment can swap in", () => {
    for (const s of getAllStrategies()) {
      for (const cfg of [...s.agents, s.judge]) {
        expect(ids).toContain(resolveModel(cfg.model, true, "premium"));
        if (cfg.dragonModel) expect(ids).toContain(resolveModel(cfg.dragonModel, true, "dragon"));
      }
    }
  });

  it("finds the refine and follow-up models", () => {
    const routes = models.flatMap((m) => m.uses).filter((u) => u.file.startsWith("src/app/api/"));

    // The follow-up route has one model per tier.
    expect(routes.map((u) => u.file).sort()).toEqual([
      "src/app/api/advisor/jobs/[id]/follow-up/refine/route.ts",
      "src/app/api/advisor/jobs/[id]/follow-up/route.ts",
      "src/app/api/advisor/jobs/[id]/follow-up/route.ts",
      "src/app/api/advisor/refine/route.ts",
      "src/app/api/v1/refine/route.ts",
    ]);
    expect(routes.filter((u) => u.needsJson)).toHaveLength(3);
  });

  it("knows the Deep Dive manager, Round Table voices and Meta-Judge need JSON", () => {
    const jsonRoles = models
      .flatMap((m) => m.uses)
      .filter((u) => u.needsJson && u.file.startsWith("src/strategies/"))
      .map((u) => u.where.replace(/ \((premium|dragon)\)$/, ""));

    expect([...new Set(jsonRoles)].sort()).toEqual([
      "all-angles: Meta-Judge",
      "deep-dive: Manager",
      "round-table: Contrarian",
      "round-table: Financial Analyst",
      "round-table: Human Factors Analyst",
      "round-table: Industry Expert",
      "round-table: Market Strategist",
    ]);
  });
});

describe("fetchEndpoints", () => {
  it("asks the public endpoints API for the ID, with no key", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(reply([endpoint("A")]));

    const result = await fetchEndpoints("lab/model-1.5", { fetchImpl });

    expect(result).toEqual({ status: "found", endpoints: [endpoint("A")] });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://openrouter.ai/api/v1/models/lab/model-1.5/endpoints");
    expect(init).not.toHaveProperty("headers");
  });

  it("treats 404 as a missing model without retrying", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 404 } as Response);

    expect(await fetchEndpoints("lab/gone", { fetchImpl })).toEqual({ status: "missing" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("retries a server error, then gives up as unchecked", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 503 } as Response);

    const result = await fetchEndpoints("lab/model", { fetchImpl, delaysMs: [0, 0] });

    expect(result).toEqual({ status: "error", detail: "HTTP 503 (3 attempts)" });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("recovers when a retry succeeds", async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new Error("socket hang up"))
      .mockResolvedValue(reply([]));

    expect(await fetchEndpoints("lab/model", { fetchImpl, delaysMs: [0, 0] })).toEqual({
      status: "found",
      endpoints: [],
    });
  });
});

describe("assess", () => {
  const model = (needsJson = false) => ({
    id: "lab/model",
    needsJson,
    uses: [{ file: "src/strategies/board.md", line: 6, where: "board: Analyst (premium)", needsJson }],
  });

  it("passes a model with several providers", () => {
    const verdict = assess(model(), { status: "found", endpoints: [endpoint("A"), endpoint("B", false)] });

    expect(verdict).toEqual({
      level: "OK",
      line: "OK    lab/model  2 endpoints, 2 providers, json 1/2, 1 use",
    });
  });

  it("fails a model with no endpoints and says where it is pinned", () => {
    const verdict = assess(model(), { status: "found", endpoints: [] });

    expect(verdict.level).toBe("DEAD");
    expect(verdict.line).toBe("DEAD  lab/model  0 endpoints; 1 use: src/strategies/board.md:6");
  });

  it("fails a model OpenRouter does not know", () => {
    expect(assess(model(), { status: "missing" }).line).toBe(
      "DEAD  lab/model  not found on OpenRouter; 1 use: src/strategies/board.md:6"
    );
  });

  it("warns when one provider serves every endpoint", () => {
    const verdict = assess(model(), { status: "found", endpoints: [endpoint("A"), endpoint("A")] });

    expect(verdict.level).toBe("WARN");
    expect(verdict.line).toContain("single provider (A)");
  });

  it("fails a model whose role sends JSON when no endpoint can serve a JSON call", () => {
    const endpoints = [endpoint("A", false), endpoint("B", false)];
    const verdict = assess(model(true), { status: "found", endpoints });

    expect(verdict.level).toBe("DEAD");
    expect(verdict.line).toContain(
      "json 0/2 (needed), 1 use; no endpoint can serve a JSON call (response_format, max_tokens, reasoning): src/strategies/board.md:6"
    );
    expect(assess(model(false), { status: "found", endpoints }).level).toBe("OK");
  });

  it("counts an endpoint for JSON only if it lists every parameter a JSON call sends", () => {
    const noReasoning = { provider_name: "B", supported_parameters: ["response_format", "max_tokens"] };

    expect(assess(model(true), { status: "found", endpoints: [endpoint("A"), noReasoning] }).line).toContain(
      "json 1/2 (needed)"
    );
  });

  it("warns when only one provider can serve the JSON calls", () => {
    const endpoints = [endpoint("A"), endpoint("B", false)];
    const verdict = assess(model(true), { status: "found", endpoints });

    expect(verdict.level).toBe("WARN");
    expect(verdict.line).toContain("single provider for JSON calls (A)");
    expect(assess(model(false), { status: "found", endpoints }).level).toBe("OK");
  });

  it("does not call a model dead when the check itself failed", () => {
    expect(assess(model(), { status: "error", detail: "HTTP 503 (3 attempts)" }).level).toBe("ERROR");
  });
});

describe("exit code", () => {
  it("ranks dead above unchecked above warnings", () => {
    expect(exitCode(["OK", "OK"])).toBe(EXIT.OK);
    expect(exitCode(["OK", "WARN"])).toBe(EXIT.WARN);
    expect(exitCode(["WARN", "ERROR"])).toBe(EXIT.UNCHECKED);
    expect(exitCode(["OK"], 1)).toBe(EXIT.UNCHECKED);
    expect(exitCode(["WARN", "ERROR", "DEAD"], 1)).toBe(EXIT.DEAD);
  });
});

describe("run", () => {
  it("prints one line per ID and exits 1 when a pinned model has no endpoints", async () => {
    const fetchImpl = vi.fn(async (url: string) =>
      url.includes("lab/text-only") ? reply([]) : reply([endpoint("A"), endpoint("B")])
    );

    const { lines, code, summary } = await run(small(), { fetchImpl });

    expect(lines).toHaveLength(5);
    expect(lines.filter((l) => l.startsWith("DEAD"))).toEqual([
      "DEAD  lab/text-only  0 endpoints; 2 uses: src/strategies/board.md:6, src/strategies/table.md:7",
    ]);
    expect(code).toBe(1);
    expect(summary).toBe("5 models: 4 ok, 0 warn, 1 dead, 0 not checked");
  });

  it("exits 0 when everything is served", async () => {
    const fetchImpl = vi.fn(async () => reply([endpoint("A"), endpoint("B")]));

    expect((await run(small(), { fetchImpl })).code).toBe(0);
  });
});
