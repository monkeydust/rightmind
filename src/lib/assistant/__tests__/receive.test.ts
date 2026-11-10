import { describe, it, expect, vi, beforeEach } from "vitest";
import type { createFakeAssistantDb } from "./fakes";

vi.mock("@/lib/db", async () => {
  const { createFakeAssistantDb } = await import("./fakes");
  const fake = createFakeAssistantDb();
  return { prisma: fake.prisma, __fake: fake };
});

import * as db from "@/lib/db";
import { receiveMessage } from "../receive";
import { ConversationNotFoundError } from "../types";

const fake = (db as unknown as { __fake: ReturnType<typeof createFakeAssistantDb> }).__fake;

beforeEach(() => fake.reset());

describe("receiveMessage", () => {
  it("stores the message and an acknowledgement in a new conversation", async () => {
    const reply = await receiveMessage({
      userId: "u1",
      channel: "email",
      text: "Should I renew the lease?",
      subject: "Lease renewal",
    });

    expect(reply.duplicate).toBe(false);
    expect(reply.delivered).toBe(false);
    expect(reply.text).toContain('received your message "Lease renewal"');
    expect(fake.conversations.get(reply.conversationId)).toMatchObject({
      userId: "u1",
      channel: "email",
      subject: "Lease renewal",
    });
    expect(fake.messages.map((m) => [m.role, m.conversationId])).toEqual([
      ["user", reply.conversationId],
      ["assistant", reply.conversationId],
    ]);
  });

  it("gives the website and email the same answer to the same message", async () => {
    const web = await receiveMessage({ userId: "u1", channel: "web", text: "Compare two suppliers" });
    const email = await receiveMessage({ userId: "u1", channel: "email", text: "Compare two suppliers" });

    expect(web.text).toBe(email.text);
  });

  it("does not process a redelivered message twice", async () => {
    const msg = { userId: "u1", channel: "email" as const, text: "Hello", externalId: "em_1" };
    const first = await receiveMessage(msg);
    const second = await receiveMessage(msg);

    expect(second.duplicate).toBe(true);
    expect(second.replyId).toBe(first.replyId);
    expect(fake.messages).toHaveLength(2);
    expect(fake.conversations.size).toBe(1);
  });

  it("answers a message that was stored but never answered", async () => {
    await fake.prisma.assistantMessage.create({
      data: {
        role: "user",
        channel: "email",
        text: "Hello",
        externalId: "em_1",
        conversation: { create: { userId: "u1", channel: "email" } },
      },
    });

    const reply = await receiveMessage({ userId: "u1", channel: "email", text: "Hello", externalId: "em_1" });

    expect(reply.duplicate).toBe(true);
    expect(fake.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  it("puts an email reply into the conversation it refers to", async () => {
    const first = await receiveMessage({
      userId: "u1",
      channel: "email",
      text: "Hello",
      emailMessageId: "<m1@mail.example>",
    });
    const followUp = await receiveMessage({
      userId: "u1",
      channel: "email",
      text: "One more thing",
      emailMessageId: "<m2@mail.example>",
      emailReferences: ["<other@mail.example>", "<m1@mail.example>"],
    });

    expect(followUp.conversationId).toBe(first.conversationId);
    expect(fake.conversations.size).toBe(1);
  });

  it("does not join another user's conversation through a guessed Message-ID", async () => {
    const theirs = await receiveMessage({
      userId: "u1",
      channel: "email",
      text: "Private",
      emailMessageId: "<m1@mail.example>",
    });
    const mine = await receiveMessage({
      userId: "u2",
      channel: "email",
      text: "Let me in",
      emailReferences: ["<m1@mail.example>"],
    });

    expect(mine.conversationId).not.toBe(theirs.conversationId);
  });

  it("refuses a conversation id that belongs to someone else", async () => {
    const theirs = await receiveMessage({ userId: "u1", channel: "web", text: "Private" });

    await expect(
      receiveMessage({ userId: "u2", channel: "web", text: "Let me in", conversationId: theirs.conversationId })
    ).rejects.toBeInstanceOf(ConversationNotFoundError);
    expect(fake.messages).toHaveLength(2);
  });
});
