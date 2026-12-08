/** An API key's scope: stored as "full" or "read", and anything else counts as read. */
import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@/lib/db", async () => {
  const { createFakeApiDb } = await import("@/lib/mcp/__tests__/fakes");
  const fake = createFakeApiDb();
  return { prisma: fake.prisma, __fake: fake };
});

import * as db from "@/lib/db";
import type { createFakeApiDb } from "@/lib/mcp/__tests__/fakes";
import { authenticateApiRequest, keyScopeOf, readOnlyKeyResponse } from "../api-auth";

const fake = (db as unknown as { __fake: ReturnType<typeof createFakeApiDb> }).__fake;
const withKey = (key: string) => new Request("https://mind.example/api/v1/strategies", { headers: { Authorization: `Bearer ${key}` } });

beforeEach(() => fake.reset());

describe("keyScopeOf", () => {
  it('is "full" only for exactly "full"', () => {
    expect(keyScopeOf("full")).toBe("full");
  });

  it.each(["read", "", "FULL", "Full", " full", "write", "admin", null, undefined, 1, true])(
    "treats %j as read, so an unknown value can never start a job",
    (stored) => {
      expect(keyScopeOf(stored)).toBe("read");
    }
  );
});

describe("authenticateApiRequest", () => {
  it("returns the user with the key's scope", async () => {
    const full = await authenticateApiRequest(withKey(fake.addUser("u1")));
    const read = await authenticateApiRequest(withKey(fake.addUser("u2", "sk-or-test", "read")));

    expect([full?.id, full?.keyScope]).toEqual(["u1", "full"]);
    expect([read?.id, read?.keyScope]).toEqual(["u2", "read"]);
  });

  it("gives a key whose stored scope is missing or unknown read access only", async () => {
    const missing = await authenticateApiRequest(withKey(fake.addUser("u1", "sk-or-test", null)));
    const unknown = await authenticateApiRequest(withKey(fake.addUser("u2", "sk-or-test", "everything")));

    expect([missing?.keyScope, unknown?.keyScope]).toEqual(["read", "read"]);
  });

  it("still returns null without a valid key", async () => {
    expect(await authenticateApiRequest(withKey("rm_live_wrong"))).toBeNull();
    expect(await authenticateApiRequest(new Request("https://mind.example/"))).toBeNull();
  });
});

describe("readOnlyKeyResponse", () => {
  it("is a 403 whose error is read_only_key", async () => {
    const res = readOnlyKeyResponse();
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "read_only_key" });
  });
});
