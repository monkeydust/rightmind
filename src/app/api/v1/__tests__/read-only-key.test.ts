/**
 * A read-only API key on /api/v1: every GET works as with a full key, and
 * every request that would start or change something is refused with 403
 * before anything is read from the body, stored or sent to a model.
 */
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
vi.mock("@/lib/llm", () => ({ callModel: vi.fn(async () => ({ content: '{"questions":[]}' })) }));
vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("unexpected network call in a test"); }));

import * as db from "@/lib/db";
import { callModel } from "@/lib/llm";
import { orchestrateParallelAggregate } from "@/lib/orchestrators/parallel-aggregate";
import type { createFakeApiDb } from "@/lib/mcp/__tests__/fakes";
import { POST as postJob } from "../jobs/route";
import { POST as postRefine } from "../refine/route";
import { GET as getStrategies } from "../strategies/route";

const fake = (db as unknown as { __fake: ReturnType<typeof createFakeApiDb> }).__fake;
let fullKey: string;
let readKey: string;

const request = (path: string, key: string, body?: unknown) =>
  new Request(`https://mind.example/api/v1/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${key}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const JOB = { strategy_id: "consensus-board", challenge: "Should we raise prices?" };

beforeEach(() => {
  fake.reset();
  vi.mocked(callModel).mockClear();
  vi.mocked(orchestrateParallelAggregate).mockClear();
  fullKey = fake.addUser("u1");
  readKey = fake.addUser("u2", "sk-or-test", "read");
});

describe("a read-only key on /api/v1", () => {
  it("cannot start a job: 403 read_only_key, nothing stored, no orchestrator started", async () => {
    const res = await postJob(request("jobs", readKey, JOB));

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "read_only_key" });
    expect(fake.jobs).toHaveLength(0);
    expect(orchestrateParallelAggregate).not.toHaveBeenCalled();
  });

  it("is refused before the body is read, so a malformed body gets the same 403", async () => {
    const res = await postJob(
      new Request("https://mind.example/api/v1/jobs", { method: "POST", headers: { Authorization: `Bearer ${readKey}` }, body: "{not json" })
    );

    expect(res.status).toBe(403);
  });

  it("is refused even when the account has no OpenRouter key, with the same reason", async () => {
    const res = await postJob(request("jobs", fake.addUser("u3", null, "read"), JOB));

    expect(await res.json()).toMatchObject({ error: "read_only_key" });
  });

  it("cannot refine a challenge, which would run a paid model call", async () => {
    const res = await postRefine(request("refine", readKey, { step: "questions", challenge: "Should we?" }));

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "read_only_key" });
    expect(callModel).not.toHaveBeenCalled();
  });

  it("can list the strategies exactly as a full key can", async () => {
    const read = await getStrategies(request("strategies", readKey));
    const full = await getStrategies(request("strategies", fullKey));

    expect(read.status).toBe(200);
    expect(await read.json()).toEqual(await full.json());
  });

  it("is treated as read-only when its stored scope is not a known value", async () => {
    const res = await postJob(request("jobs", fake.addUser("u4", "sk-or-test", "write"), JOB));

    expect(res.status).toBe(403);
    expect(fake.jobs).toHaveLength(0);
  });
});

describe("a full key on /api/v1", () => {
  it("starts jobs and refines as before", async () => {
    const job = await postJob(request("jobs", fullKey, JOB));
    const refine = await postRefine(request("refine", fullKey, { step: "questions", challenge: "Should we?" }));

    expect(job.status).toBe(202);
    expect(refine.status).toBe(200);
    expect(fake.jobs).toHaveLength(1);
  });
});

describe("the question length limit on POST /api/v1/jobs", () => {
  it("accepts 20,000 characters and refuses 20,001 with the reason, the limit and the length received", async () => {
    const ok = await postJob(request("jobs", fullKey, { ...JOB, challenge: "x".repeat(20_000) }));
    const tooLong = await postJob(request("jobs", fullKey, { ...JOB, challenge: "x".repeat(20_001) }));

    expect(ok.status).toBe(202);
    expect(tooLong.status).toBe(400);
    expect(await tooLong.json()).toEqual({
      error: "challenge_too_long",
      message: "The challenge is 20001 characters; the limit is 20000. No job was started.",
      max_chars: 20_000,
      received_chars: 20_001,
    });
    expect(fake.jobs).toHaveLength(1);
  });

  it("follows MAX_API_CHALLENGE_CHARS and not the website's setting", async () => {
    process.env.MAX_API_CHALLENGE_CHARS = "10";
    process.env.MAX_CHALLENGE_CHARS = "1000";
    try {
      const res = await postJob(request("jobs", fullKey, { ...JOB, challenge: "x".repeat(11) }));
      expect(await res.json()).toMatchObject({ error: "challenge_too_long", max_chars: 10, received_chars: 11 });
    } finally {
      delete process.env.MAX_API_CHALLENGE_CHARS;
      delete process.env.MAX_CHALLENGE_CHARS;
    }
  });
});
