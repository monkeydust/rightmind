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
    expect(Object.keys(start.inputSchema.properties).sort()).toEqual(["challenge", "challenge_job_id", "strategy_id", "tier", "wait"]);
    // challenge is optional now: challenge_job_id can stand in for it.
    expect(start.inputSchema.required?.sort()).toEqual(["strategy_id"]);
    for (const word of ["challenge_job_id", "job_not_found", "job_not_done", "DONE", "belongs to this account"]) {
      expect(start.description).toContain(word);
    }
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

describe("POST /api/mcp with a read-only key", () => {
  let readKey: string;
  beforeEach(() => {
    readKey = fake.addUser("reader", "sk-or-test", "read");
  });

  it("lists exactly the three read tools: rightmind_start_job is not offered", async () => {
    const { result } = await reply(await rpc("tools/list", {}, readKey));
    const tools = result.tools as { name: string; description: string; annotations: { readOnlyHint: boolean } }[];

    expect(tools.map((t) => t.name).sort()).toEqual(["rightmind_get_job", "rightmind_list_jobs", "rightmind_list_strategies"]);
    expect(tools.every((t) => t.annotations.readOnlyHint)).toBe(true);
    // No description sends the calling model looking for a tool it was not given.
    expect(JSON.stringify(tools)).not.toContain("rightmind_start_job");
    expect(tools.find((t) => t.name === "rightmind_list_strategies")?.description).toContain("read-only");
  });

  it("refuses a direct call to rightmind_start_job cleanly, and starts nothing", async () => {
    const res = await rpc(
      "tools/call",
      { name: "rightmind_start_job", arguments: { strategy_id: "consensus-board", challenge: "Should we?" } },
      readKey
    );

    expect(res.status).toBe(200);
    const body = await reply(res);
    // Either a JSON-RPC error or a tool error, never a result that started something.
    expect(body.error ?? (body.result.isError ? body.result : undefined)).toBeTruthy();
    expect(JSON.stringify(body)).toMatch(/rightmind_start_job|read_only_key/);
    expect(fake.jobs).toHaveLength(0);
  });

  it("can still list strategies, list jobs and read a job of its own account", async () => {
    fake.jobs.push({
      id: "job-77", userId: "reader", strategyId: "consensus-board", modelTier: "dragon", status: "DONE",
      challenge: "Should we?", report: "## Verdict\nYes.", progress: "[]", error: null, parentJobId: null,
      totalCostUsd: 0.2, createdAt: new Date(), completedAt: new Date(),
    });

    expect((await callTool("rightmind_list_strategies", {}, readKey)).isError).toBeFalsy();
    const listed = await callTool("rightmind_list_jobs", {}, readKey);
    expect(JSON.stringify(listed.structuredContent)).toContain("job-77");
    const job = await callTool("rightmind_get_job", { job_id: "job-77", wait_seconds: 0 }, readKey);
    expect(job.content[1]).toEqual({ type: "text", text: "## Verdict\nYes." });
  });

  it("treats a key with an unknown stored scope the same way", async () => {
    const odd = fake.addUser("odd", "sk-or-test", "write");
    const { result } = await reply(await rpc("tools/list", {}, odd));

    expect((result.tools as { name: string }[]).map((t) => t.name)).not.toContain("rightmind_start_job");
  });

  it("leaves a full key with all four tools", async () => {
    const { result } = await reply(await rpc("tools/list"));

    expect(result.tools).toHaveLength(4);
  });
});

describe("POST /api/mcp question length", () => {
  it("states the 20,000-character limit where a client decides whether to call", async () => {
    const { result } = await reply(await rpc("tools/list"));
    const start = (result.tools as { name: string; description: string; inputSchema: { properties: { challenge: { description: string } } } }[])
      .find((t) => t.name === "rightmind_start_job")!;

    expect(start.description).toContain("at most 20,000 characters");
    expect(start.description).toContain("challenge_too_long");
    expect(start.inputSchema.properties.challenge.description).toContain("At most 20,000 characters");
  });

  it("refuses a 20,001-character challenge with the limit and the length received, and starts nothing", async () => {
    const result = await callTool("rightmind_start_job", { strategy_id: "consensus-board", challenge: "x".repeat(20_001), wait: false });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      status: "error",
      error_type: "challenge_too_long",
      max_chars: 20_000,
      received_chars: 20_001,
    });
    expect(String(result.structuredContent?.message)).toContain("No job was started");
    expect(fake.jobs).toHaveLength(0);
  });

  it("accepts a challenge of exactly 20,000 characters", async () => {
    const result = await callTool("rightmind_start_job", { strategy_id: "consensus-board", challenge: "x".repeat(20_000), wait: false });

    expect(result.isError).toBeFalsy();
    expect(fake.jobs).toHaveLength(1);
  });
});

describe("POST /api/mcp challenge_job_id", () => {
  async function finishedJob(userId: string) {
    const job = await fake.prisma.advisorJob.create({
      data: { userId, strategyId: "deep-dive", modelTier: "dragon", challenge: "Open a second shop?", status: "DONE", report: "Yes, in spring.", completedAt: new Date("2026-12-02T00:05:00Z") },
    });
    return job.id as string;
  }

  it("starts a job that challenges the caller's earlier job, without a challenge argument", async () => {
    const earlier = await finishedJob("u1");
    const res = await callTool("rightmind_start_job", { strategy_id: "consensus-board", challenge_job_id: earlier, wait: false });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ status: "PENDING", challenged_job_id: earlier, tier: "dragon" });
    const stored = fake.jobs.find((j) => j.id === res.structuredContent?.job_id);
    expect(String(stored?.challenge)).toMatch(/^Challenge an earlier RightMind analysis\. /);
    expect(String(stored?.challenge)).toContain("Yes, in spring.");

    const again = await callTool("rightmind_start_job", { strategy_id: "consensus-board", challenge_job_id: earlier, wait: false });
    expect(again.structuredContent?.job_id).toBe(res.structuredContent?.job_id);
    expect(fake.jobs).toHaveLength(2);
  });

  it("answers tool errors for another account's job and for no challenge at all, and starts nothing", async () => {
    fake.addUser("u2");
    const theirs = await finishedJob("u2");
    const notMine = await callTool("rightmind_start_job", { strategy_id: "consensus-board", challenge_job_id: theirs, wait: false });
    expect(notMine.isError).toBe(true);
    expect(notMine.structuredContent).toMatchObject({ error_type: "job_not_found" });
    expect(JSON.stringify(notMine)).not.toContain("Yes, in spring.");

    const nothing = await callTool("rightmind_start_job", { strategy_id: "consensus-board", wait: false });
    expect(nothing.isError).toBe(true);
    expect(nothing.structuredContent).toMatchObject({ error_type: "invalid_input" });
    expect(fake.jobs).toHaveLength(1);
  });
});
