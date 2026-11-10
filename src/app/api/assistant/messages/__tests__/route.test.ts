import { describe, it, expect, vi, beforeEach, type Mock } from "vitest";
import type { createFakeAssistantDb } from "@/lib/assistant/__tests__/fakes";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/db", async () => {
  const { createFakeAssistantDb } = await import("@/lib/assistant/__tests__/fakes");
  const fake = createFakeAssistantDb();
  return { prisma: fake.prisma, __fake: fake };
});

import * as db from "@/lib/db";
import { auth } from "@/auth";
import { POST } from "../route";

const fake = (db as unknown as { __fake: ReturnType<typeof createFakeAssistantDb> }).__fake;
const authMock = auth as unknown as Mock;

function post(body: unknown) {
  return POST(
    new Request("https://mind.example/api/assistant/messages", {
      method: "POST",
      body: JSON.stringify(body),
    })
  );
}

beforeEach(() => {
  fake.reset();
  authMock.mockResolvedValue({ user: { id: "u1" } });
});

describe("POST /api/assistant/messages", () => {
  it("rejects a visitor who is not signed in", async () => {
    authMock.mockResolvedValue(null);
    const res = await post({ text: "Hello" });

    expect(res.status).toBe(401);
    expect(fake.messages).toHaveLength(0);
  });

  it("rejects an empty message", async () => {
    const res = await post({ text: "   " });

    expect(res.status).toBe(400);
    expect(fake.messages).toHaveLength(0);
  });

  it("returns the assistant's reply and continues the same conversation", async () => {
    const first = await (await post({ text: "Compare two suppliers" })).json();
    const second = await (await post({ text: "And a third", conversationId: first.conversationId })).json();

    expect(first.reply.text).toContain("received your message");
    expect(second.conversationId).toBe(first.conversationId);
    expect(fake.messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(fake.messages.filter((m) => m.role === "assistant").every((m) => m.deliveredAt)).toBe(true);
  });

  it("does not let one user post into another user's conversation", async () => {
    const theirs = await (await post({ text: "Private" })).json();
    authMock.mockResolvedValue({ user: { id: "u2" } });

    const res = await post({ text: "Let me in", conversationId: theirs.conversationId });

    expect(res.status).toBe(404);
    expect(fake.messages).toHaveLength(2);
  });
});
