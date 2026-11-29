import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@/lib/db", async () => {
  const { createFakeApiDb } = await import("@/lib/mcp/__tests__/fakes");
  const fake = createFakeApiDb();
  return { prisma: fake.prisma, __fake: fake };
});
vi.mock("@/lib/orchestrators/manager-worker", () => ({ orchestrateManagerWorker: vi.fn(async () => {}) }));
vi.mock("@/lib/orchestrators/parallel-aggregate", () => ({ orchestrateParallelAggregate: vi.fn(async () => {}) }));
vi.mock("@/lib/orchestrators/sequential-debate", () => ({ orchestrateSequentialDebate: vi.fn(async () => {}) }));
vi.mock("@/lib/orchestrators/multi-round-consensus", () => ({ orchestrateMultiRoundConsensus: vi.fn(async () => {}) }));
vi.mock("@/lib/orchestrators/all-angles", () => ({ orchestrateAllAngles: vi.fn(async () => {}) }));
vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("unexpected network call in a test"); }));

import * as db from "@/lib/db";
import type { createFakeApiDb } from "@/lib/mcp/__tests__/fakes";
import { POST } from "../route";

const fake = (db as unknown as { __fake: ReturnType<typeof createFakeApiDb> }).__fake;
const PROTOCOL = "2025-06-18";
let key: string;
let nextId = 1;

/** A JSON-RPC request as Hermes sends it over Streamable HTTP. */
function rpc(method: string, params: unknown = {}, token: string | null = key) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL,
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return POST(
    new Request("https://mind.example/api/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
    })
  );
}

/** The JSON-RPC reply, whether sent as JSON or as a one-message event stream. */
async function reply(res: Response) {
  const text = await res.text();
  if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) return JSON.parse(text);
  const data = text
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim())
    .filter(Boolean);
  return JSON.parse(data[data.length - 1]);
}

async function callTool(name: string, args: Record<string, unknown>, token: string | null = key) {
  const res = await rpc("tools/call", { name, arguments: args }, token);
  expect(res.status).toBe(200);
  return (await reply(res)).result as {
    content: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
}

beforeEach(() => {
  fake.reset();
  key = fake.addUser("u1");
});

describe("POST /api/mcp auth", () => {
  it("answers 401 with a JSON-RPC error without a key", async () => {
    const res = await rpc("tools/list", {}, null);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toMatch(/^Bearer/);
    const body = await res.json();
    expect(body).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32001 } });
  });

  it("answers 401 with a wrong key, and does not echo the key", async () => {
    const res = await rpc("tools/list", {}, "rm_live_not_a_real_key");
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain("rm_live_not_a_real_key");
    expect((await rpc("tools/list", {}, "sk-other-format")).status).toBe(401);
  });
});

describe("POST /api/mcp protocol", () => {
  it("initializes as the rightmind server with tools", async () => {
    const res = await rpc("initialize", {
      protocolVersion: PROTOCOL,
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    });
    expect(res.status).toBe(200);
    const { result } = await reply(res);
    expect(result.serverInfo.name).toBe("rightmind");
    expect(result.capabilities.tools).toBeDefined();
  });

  it("lists exactly the four rightmind tools with their schemas and hints", async () => {
    const { result } = await reply(await rpc("tools/list"));
    const tools = Object.fromEntries(
      (result.tools as { name: string; inputSchema: { properties: Record<string, unknown>; required?: string[] }; annotations: Record<string, boolean>; description: string }[]).map((t) => [t.name, t])
    );
    expect(Object.keys(tools).sort()).toEqual([
      "rightmind_get_job",
      "rightmind_list_jobs",
      "rightmind_list_strategies",
      "rightmind_start_job",
    ]);

    const start = tools.rightmind_start_job;
    expect(Object.keys(start.inputSchema.properties).sort()).toEqual(["challenge", "strategy_id", "tier", "wait"]);
    expect(start.inputSchema.required?.sort()).toEqual(["challenge", "strategy_id"]);
    expect(start.inputSchema.properties.tier).toMatchObject({ enum: ["dragon", "premium"], default: "dragon" });
    expect(start.annotations).toMatchObject({ readOnlyHint: false, openWorldHint: true, idempotentHint: false });
    expect(start.description).toMatch(/COSTS MONEY/);
    // Both limits are stated where a client decides whether to call.
    expect(start.description).toContain("10 jobs in total, of which at most 3 on the premium tier");
    expect(tools.rightmind_list_strategies.description).toContain("10 jobs in total, of which at most 3 on the premium tier");
    expect(start.description).toMatch(/minutes/);

    expect(tools.rightmind_get_job.inputSchema.properties.wait_seconds).toMatchObject({ maximum: 85, default: 85 });
    expect(tools.rightmind_get_job.inputSchema.required).toEqual(["job_id"]);
    expect(tools.rightmind_list_jobs.inputSchema.properties.limit).toMatchObject({ default: 10 });
    expect(tools.rightmind_list_strategies.annotations.readOnlyHint).toBe(true);
  });

  it("lists the strategies with time and rough cost per tier", async () => {
    const result = await callTool("rightmind_list_strategies", {});
    expect(result.isError).toBeFalsy();
    const strategies = result.structuredContent?.strategies as Record<string, unknown>[];
    expect(strategies.map((s) => s.id)).toEqual(
      expect.arrayContaining(["consensus-board", "deep-dive", "stress-tester", "round-table", "all-angles"])
    );
    for (const s of strategies) {
      expect(s).toHaveProperty("best_for");
      expect(s.typical_time).toBeTruthy();
      expect(s.rough_cost).toMatchObject({ premium: expect.any(String), dragon: expect.any(String) });
    }
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
  });

  it("start_job without an OpenRouter key is a clean tool error, and starts nothing", async () => {
    const noByok = fake.addUser("u2", null);
    const result = await callTool(
      "rightmind_start_job",
      { strategy_id: "consensus-board", challenge: "Should we?" },
      noByok
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent?.error_type).toBe("no_openrouter_key");
    expect(fake.jobs).toHaveLength(0);
  });

  it("start_job with wait=false returns the job id, and get_job collects the report", async () => {
    const started = await callTool("rightmind_start_job", {
      strategy_id: "consensus-board",
      challenge: "Should we?",
      wait: false,
    });
    expect(started.isError).toBeFalsy();
    expect(started.structuredContent).toMatchObject({ status: "PENDING", tier: "dragon", still_running: true });
    const jobId = started.structuredContent?.job_id as string;

    Object.assign(fake.jobs[0], { status: "DONE", report: "## Verdict\nYes.", completedAt: new Date() });
    const done = await callTool("rightmind_get_job", { job_id: jobId, wait_seconds: 0 });
    expect(done.isError).toBeFalsy();
    expect(done.structuredContent?.status).toBe("DONE");
    expect(done.content[1]).toEqual({ type: "text", text: "## Verdict\nYes." });

    const other = fake.addUser("u3");
    const hidden = await callTool("rightmind_get_job", { job_id: jobId, wait_seconds: 0 }, other);
    expect(hidden.isError).toBe(true);
    expect(JSON.stringify(hidden)).not.toContain("Verdict");
  });

  it("returns bad arguments as a tool error, not an HTTP error", async () => {
    const res = await rpc("tools/call", { name: "rightmind_get_job", arguments: { wait_seconds: 5 } });
    expect(res.status).toBe(200);
    expect((await reply(res)).result.isError).toBe(true);
  });

  it("turns a database failure inside a tool into a tool error", async () => {
    const spy = vi.spyOn(fake.prisma.advisorJob, "findMany").mockRejectedValueOnce(new Error("disk I/O error"));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await callTool("rightmind_list_jobs", {});
    expect(result.isError).toBe(true);
    expect(result.structuredContent?.error_type).toBe("internal_error");
    spy.mockRestore();
    errors.mockRestore();
  });
});
