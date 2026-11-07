import { describe, it, expect, vi, beforeEach } from "vitest";
import type { createFakePrisma } from "./fakes";
import { makeStrategy, makeAgent, modelReply } from "./fakes";

vi.mock("@/lib/db", async () => {
  const { createFakePrisma } = await import("./fakes");
  const fake = createFakePrisma();
  return { prisma: fake.prisma, __fake: fake };
});
vi.mock("@/lib/llm", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/llm")>()),
  callModel: vi.fn(),
}));
vi.mock("@/lib/job-complete", () => ({
  onJobComplete: vi.fn(async () => {}),
  onJobFailed: vi.fn(async () => {}),
  recordedSpend: vi.fn(async () => ({})),
}));
vi.mock("@/lib/file-content", () => ({
  buildUserContent: vi.fn(async (msg: string) => msg),
}));

import * as db from "@/lib/db";
import { callModel } from "@/lib/llm";
import { orchestrateMultiRoundConsensus } from "../multi-round-consensus";

const fake = (db as unknown as { __fake: ReturnType<typeof createFakePrisma> }).__fake;
const callModelMock = vi.mocked(callModel);

const AGENTS = ["Alpha", "Beta", "Gamma"];
const strategy = makeStrategy({
  workflow: "multi_round_consensus",
  maxRounds: 3,
  consensusThreshold: 0.8,
  agents: AGENTS.map(makeAgent),
});

type Stance = { disagree?: string[]; confidence?: number; raw?: string };
type Call = { model: string; user: string; json: boolean };

/**
 * Script the model: round 1 returns "<role>-round1-analysis"; JSON rounds
 * return whatever `stance(role, round)` says; the judge returns "REPORT".
 */
function scriptModel(stance: (role: string, round: number) => Stance) {
  const calls: Call[] = [];
  const roundOf = new Map<string, number>();
  callModelMock.mockImplementation(async (model, messages, opts) => {
    const user = String(messages[messages.length - 1].content);
    calls.push({ model, user, json: !!opts?.json });
    if (model === "test/judge") return modelReply("REPORT");
    const role = model.replace("test/", "");
    const round = (roundOf.get(role) ?? 0) + 1;
    roundOf.set(role, round);
    if (round === 1) return modelReply(`${role}-round${round}-analysis`);
    const s = stance(role, round);
    if (s.raw !== undefined) return modelReply(s.raw);
    return modelReply(
      JSON.stringify({
        agree_with: [],
        disagree_with: s.disagree ?? [],
        revised_answer: `${role}-round${round}-analysis`,
        confidence: s.confidence,
      })
    );
  });
  return calls;
}

async function run() {
  const job = await fake.prisma.advisorJob.create({ data: { status: "PENDING" } });
  await orchestrateMultiRoundConsensus({ jobId: job.id, strategy, challenge: "Should we expand?" });
  return fake.jobs.get(job.id)!;
}

const judgeMsg = (calls: Call[]) => calls.find((c) => c.model === "test/judge")!.user;

beforeEach(() => {
  fake.reset();
  callModelMock.mockReset();
});

describe("Round Table early stop", () => {
  it("stops after round 2 when every agent agrees and is confident", async () => {
    const calls = scriptModel(() => ({ disagree: [], confidence: 0.9 }));
    const job = await run();

    expect(job.status).toBe("DONE");
    expect(calls).toHaveLength(AGENTS.length * 2 + 1); // 2 rounds + judge
    expect(judgeMsg(calls)).toContain("stopped early after 2 rounds");
  });

  it("does NOT stop when agents are confident but still disagree (the old bug)", async () => {
    const calls = scriptModel(() => ({ disagree: ["Beta: wrong about pricing"], confidence: 0.95 }));
    const job = await run();

    expect(job.status).toBe("DONE");
    expect(calls).toHaveLength(AGENTS.length * 3 + 1); // all 3 rounds + judge
    expect(judgeMsg(calls)).toContain("still listed open disagreements");
  });

  it("does NOT stop when one reply is unparseable, instead of imputing 0.5", async () => {
    const calls = scriptModel((role) =>
      // Old code imputed 0.5 here: (1 + 1 + 0.5) / 3 = 0.83 >= 0.8, so it stopped early.
      role === "Gamma" ? { raw: "sorry, not JSON" } : { disagree: [], confidence: 1 }
    );
    await run();

    expect(calls).toHaveLength(AGENTS.length * 3 + 1);
  });

  it("does NOT stop when a confidence is missing", async () => {
    const calls = scriptModel((role) =>
      role === "Beta" ? { disagree: [] } : { disagree: [], confidence: 1 }
    );
    await run();

    expect(calls).toHaveLength(AGENTS.length * 3 + 1);
  });
});

describe("Round Table agents see their own previous position", () => {
  it("shows each agent its own prior answer, and its confidence from round 2 on", async () => {
    const calls = scriptModel(() => ({ disagree: ["someone: disagree"], confidence: 0.4 }));
    await run();

    const alpha = calls.filter((c) => c.model === "test/Alpha");
    const [, r2, r3] = alpha.map((c) => c.user);

    expect(r2).toContain("# Your Own Previous Analysis (Round 1)");
    expect(r2).toContain("Alpha-round1-analysis");
    expect(r2).toContain("Round 1 is unscored");

    expect(r3).toContain("# Your Own Previous Analysis (Round 2)");
    expect(r3).toContain("Your confidence last round: 0.40");
    expect(r3).toContain("Alpha-round2-analysis");

    // The peer section still lists the others, not the agent itself.
    const peers = r2.split("# Other Agents' Analyses")[1];
    expect(peers).toContain("### Beta");
    expect(peers).not.toContain("### Alpha");
  });
});
