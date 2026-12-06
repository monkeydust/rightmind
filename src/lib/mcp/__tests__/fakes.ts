/**
 * An in-memory stand-in for the three Prisma tables the API-key routes use:
 * jobs, API keys and users. Only the calls those routes make exist.
 */
import { hashApiKey } from "@/lib/api-keys";

type Row = Record<string, unknown>;
type Where = Record<string, unknown>;

function fieldMatches(value: unknown, condition: unknown): boolean {
  if (condition === null || typeof condition !== "object" || condition instanceof Date) {
    return value === condition || (value === undefined && condition === null);
  }
  const c = condition as { in?: unknown[]; gte?: Date };
  if (c.in) return c.in.includes(value);
  if (c.gte) return value instanceof Date && value.getTime() >= c.gte.getTime();
  throw new Error(`fake prisma: unsupported condition ${JSON.stringify(condition)}`);
}

function matches(row: Row, where: Where = {}): boolean {
  return Object.entries(where).every(([key, condition]) =>
    key === "OR"
      ? (condition as Where[]).some((alternative) => matches(row, alternative))
      : fieldMatches(row[key], condition)
  );
}

const newestFirst = (a: Row, b: Row) => (b.createdAt as Date).getTime() - (a.createdAt as Date).getTime();

export function createFakeApiDb() {
  const jobs: Row[] = [];
  const users: Row[] = [];
  const apiKeys: Row[] = [];
  let nextId = 1;

  const prisma = {
    advisorJob: {
      async create({ data }: { data: Row }) {
        const row: Row = {
          id: `job-${nextId++}`,
          modelTier: "premium",
          status: "PENDING",
          progress: "[]",
          report: null,
          error: null,
          parentJobId: null,
          totalCostUsd: 0,
          completedAt: null,
          createdAt: new Date(),
          ...data,
        };
        jobs.push(row);
        return row;
      },
      async update({ where, data }: { where: { id: string }; data: Row }) {
        const row = jobs.find((j) => j.id === where.id);
        if (!row) throw new Error(`fake prisma: no job ${where.id}`);
        return Object.assign(row, data);
      },
      async findFirst({ where }: { where?: Where }) {
        return jobs.filter((j) => matches(j, where)).sort(newestFirst)[0] ?? null;
      },
      async findMany({ where, take }: { where?: Where; take?: number }) {
        return jobs.filter((j) => matches(j, where)).sort(newestFirst).slice(0, take);
      },
      async count({ where }: { where?: Where }) {
        return jobs.filter((j) => matches(j, where)).length;
      },
    },
    apiKey: {
      async findUnique({ where }: { where: { keyHash: string } }) {
        const key = apiKeys.find((k) => k.keyHash === where.keyHash);
        return key ? { ...key, user: users.find((u) => u.id === key.userId) } : null;
      },
      async update() {
        return {};
      },
    },
  };

  /** Adds a user with an API key (full access unless a scope is given) and returns the plain key to send as a Bearer token. */
  function addUser(id: string, openRouterKey: string | null = "sk-or-test", scope: unknown = "full"): string {
    const plainKey = `rm_live_${id}_key`;
    users.push({ id, openRouterKey });
    apiKeys.push({ id: `key-${id}`, userId: id, keyHash: hashApiKey(plainKey), scope });
    return plainKey;
  }

  function reset() {
    jobs.length = 0;
    users.length = 0;
    apiKeys.length = 0;
    nextId = 1;
  }

  return { prisma, jobs, addUser, reset };
}
