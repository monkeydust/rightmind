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
import { cancelJob } from "@/lib/cancellation";
import { onJobFailed, onJobComplete } from "@/lib/job-complete";
import { orchestrateParallelAggregate } from "../parallel-aggregate";

const fake = (db as unknown as { __fake: ReturnType<typeof createFakePrisma> }).__fake;
const callModelMock = vi.mocked(callModel);
const strategy = makeStrategy({
  workflow: "parallel_aggregate",
  maxRounds: 2,
  agents: ["Risk", "Growth"].map(makeAgent),
});

async function run(beforeRun?: (jobId: string) => void) {
  const job = await fake.prisma.advisorJob.create({ data: { status: "PENDING" } });
  beforeRun?.(job.id);
  await orchestrateParallelAggregate({ jobId: job.id, strategy, challenge: "Should we expand?" });
  return fake.jobs.get(job.id)!;
}

beforeEach(() => {
  fake.reset();
  callModelMock.mockReset();
  callModelMock.mockResolvedValue(modelReply("ok"));
  vi.mocked(onJobFailed).mockClear();
  vi.mocked(onJobComplete).mockClear();
});

describe("Consensus Board failure notification", () => {
  it("calls onJobFailed once when a model call fails", async () => {
    callModelMock.mockRejectedValue(new Error("provider down"));
    const job = await run();

    expect(job.status).toBe("FAILED");
    expect(String(job.error)).toContain("provider down");
    expect(onJobFailed).toHaveBeenCalledTimes(1);
    expect(onJobFailed).toHaveBeenCalledWith(job.id);
    expect(onJobComplete).not.toHaveBeenCalled();
  });

  it("does not call onJobFailed when the user cancelled the job", async () => {
    const job = await run((id) => cancelJob(id));

    expect(job.status).toBe("CANCELLED");
    expect(onJobFailed).not.toHaveBeenCalled();
    expect(onJobComplete).not.toHaveBeenCalled();
  });
});
