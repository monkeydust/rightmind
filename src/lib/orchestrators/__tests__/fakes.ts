/**
 * Minimal in-memory stand-ins for Prisma and the model call, so orchestrator
 * tests run offline and free. Only the methods the orchestrators use exist.
 */
import type { StrategyConfig, AgentConfig, LLMResponse } from "@/lib/types";

type Row = Record<string, unknown> & { id: string };

export function createFakePrisma() {
  const jobs = new Map<string, Row>();
  const responses: Row[] = [];
  let nextId = 1;

  const prisma = {
    advisorJob: {
      async create({ data }: { data: Record<string, unknown> }) {
        const row = { id: `job-${nextId++}`, ...data } as Row;
        jobs.set(row.id, row);
        return row;
      },
      async update({ where, data }: { where: { id: string }; data: Record<string, unknown> }) {
        const row = { ...(jobs.get(where.id) ?? { id: where.id }), ...data } as Row;
        jobs.set(where.id, row);
        return row;
      },
      async findUnique({ where }: { where: { id: string } }) {
        return jobs.get(where.id) ?? null;
      },
      async findMany({ where }: { where: { id: { in: string[] } } }) {
        return where.id.in.map((id) => jobs.get(id)).filter(Boolean) as Row[];
      },
      async aggregate({ where }: { where: { id: { in: string[] } } }) {
        const rows = where.id.in.map((id) => jobs.get(id)).filter(Boolean) as Row[];
        const sum = (k: string) => rows.reduce((a, r) => a + (Number(r[k]) || 0), 0);
        return { _sum: { totalCostUsd: sum("totalCostUsd"), totalTokens: sum("totalTokens") } };
      },
    },
    agentResponse: {
      async create({ data }: { data: Record<string, unknown> }) {
        const row = { id: `resp-${nextId++}`, ...data } as Row;
        responses.push(row);
        return row;
      },
    },
  };

  function reset() {
    jobs.clear();
    responses.length = 0;
    nextId = 1;
  }

  return { prisma, jobs, responses, reset };
}

/** Shape returned by the real callModel. */
export function modelReply(content: string): LLMResponse & { _durationMs: number } {
  return {
    id: "test",
    model: "test",
    content,
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, costUsd: 0 },
    _durationMs: 1,
  };
}

function agent(role: string): AgentConfig {
  return { role, model: `test/${role}`, color: "#000", systemPrompt: `You are ${role}.` };
}

export function makeStrategy(overrides: Partial<StrategyConfig> = {}): StrategyConfig {
  return {
    id: "test",
    name: "Test",
    icon: "",
    description: "",
    bestFor: "",
    workflow: "multi_round_consensus",
    estimatedCost: { instant: "", overnight: "" },
    estimatedLatency: { instant: "", overnight: "" },
    arxivPapers: [],
    agents: [],
    judge: { role: "Judge", model: "test/judge", color: "#000", systemPrompt: "You are the judge." },
    content: "",
    ...overrides,
  };
}

export const makeAgent = agent;
