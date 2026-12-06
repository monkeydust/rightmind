/** Settings → API keys: the scope is chosen when a key is created, and shown in the list. */
import { describe, it, expect, beforeEach, vi } from "vitest";

const { keys, session } = vi.hoisted(() => ({
  keys: [] as Record<string, unknown>[],
  session: { user: { id: "u1" } as { id: string } | undefined },
}));

vi.mock("@/auth", () => ({ auth: vi.fn(async () => (session.user ? { user: session.user } : null)) }));
vi.mock("@/lib/db", () => ({
  prisma: {
    apiKey: {
      async create({ data }: { data: Record<string, unknown> }) {
        // The column's own default, as the database applies it.
        const row = { id: `key-${keys.length + 1}`, createdAt: new Date(), lastUsedAt: null, scope: "full", ...data };
        keys.push(row);
        return row;
      },
      async findMany({ where }: { where: { userId: string } }) {
        return keys.filter((k) => k.userId === where.userId);
      },
    },
  },
}));

import { GET, POST } from "../route";

const create = (body: unknown) =>
  POST(new Request("https://mind.example/api/advisor/apikeys", { method: "POST", body: JSON.stringify(body) }));

beforeEach(() => {
  keys.length = 0;
  session.user = { id: "u1" };
});

describe("POST /api/advisor/apikeys", () => {
  it("creates a full-access key when no scope is given, as before", async () => {
    const res = await create({ name: "Bot" });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ name: "Bot", scope: "full", plainKey: expect.stringMatching(/^rm_live_/) });
    expect(keys[0].scope).toBe("full");
  });

  it("creates a read-only key when asked", async () => {
    const res = await create({ name: "Dashboard", scope: "read" });

    expect(await res.json()).toMatchObject({ scope: "read" });
    expect(keys[0].scope).toBe("read");
  });

  it.each(["write", "", "READ", null, 1, ["read"]])("refuses the scope %j and creates nothing", async (scope) => {
    const res = await create({ name: "Bot", scope });

    expect(res.status).toBe(400);
    expect(keys).toHaveLength(0);
  });

  it("still needs a name and a signed-in user", async () => {
    expect((await create({ scope: "read" })).status).toBe(400);
    session.user = undefined;
    expect((await create({ name: "Bot" })).status).toBe(401);
    expect(keys).toHaveLength(0);
  });
});

describe("GET /api/advisor/apikeys", () => {
  it("lists each key with its scope, and never the key or its hash", async () => {
    await create({ name: "Bot" });
    await create({ name: "Dashboard", scope: "read" });

    const body = await (await GET()).json();

    expect(body.keys.map((k: { name: string; scope: string }) => [k.name, k.scope])).toEqual([
      ["Bot", "full"],
      ["Dashboard", "read"],
    ]);
  });

  it("shows a key with an unknown stored scope as read-only, which is how it is treated", async () => {
    keys.push({ id: "key-9", userId: "u1", name: "Odd", prefix: "rm_live_x", scope: "everything", createdAt: new Date() });

    const body = await (await GET()).json();

    expect(body.keys[0].scope).toBe("read");
  });
});
