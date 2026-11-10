/**
 * The single entry point to the assistant. The website and the email webhook
 * are thin adapters that both call receiveMessage().
 *
 * The user's message is stored before it is processed, so a crash or a
 * redelivered webhook picks up where it stopped instead of answering twice.
 */

import { prisma } from "@/lib/db";
import { processMessage } from "./process";
import { ConversationNotFoundError, type AssistantReply, type IncomingMessage } from "./types";

export const MAX_MESSAGE_CHARS = 100_000;

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === "P2002";
}

async function findConversationId(msg: IncomingMessage): Promise<string | null> {
  if (msg.conversationId) {
    const own = await prisma.assistantConversation.findFirst({
      where: { id: msg.conversationId, userId: msg.userId },
      select: { id: true },
    });
    if (!own) throw new ConversationNotFoundError();
    return own.id;
  }
  if (msg.emailReferences?.length) {
    const earlier = await prisma.assistantMessage.findFirst({
      where: {
        emailMessageId: { in: msg.emailReferences },
        conversation: { userId: msg.userId },
      },
      orderBy: { createdAt: "desc" },
      select: { conversationId: true },
    });
    if (earlier) return earlier.conversationId;
  }
  return null;
}

export async function receiveMessage(msg: IncomingMessage): Promise<AssistantReply> {
  const text = msg.text.slice(0, MAX_MESSAGE_CHARS);
  const byExternalId = () =>
    msg.externalId
      ? prisma.assistantMessage.findUnique({ where: { externalId: msg.externalId } })
      : Promise.resolve(null);

  let userMessage = await byExternalId();
  const duplicate = userMessage !== null;

  if (!userMessage) {
    const conversationId = await findConversationId(msg);
    try {
      userMessage = await prisma.assistantMessage.create({
        data: {
          role: "user",
          channel: msg.channel,
          text,
          externalId: msg.externalId ?? null,
          emailMessageId: msg.emailMessageId ?? null,
          conversation: conversationId
            ? { connect: { id: conversationId } }
            : {
                create: {
                  userId: msg.userId,
                  channel: msg.channel,
                  subject: msg.subject?.slice(0, 300) ?? null,
                },
              },
        },
      });
    } catch (err) {
      // A concurrent delivery of the same message stored it first.
      if (!isUniqueViolation(err)) throw err;
      userMessage = await byExternalId();
      if (!userMessage) throw err;
    }
  }

  const inbound = userMessage;
  const byReplyTo = () =>
    prisma.assistantMessage.findUnique({ where: { replyToId: inbound.id } });

  let reply = await byReplyTo();
  if (!reply) {
    const replyText = await processMessage({ ...msg, text });
    try {
      reply = await prisma.assistantMessage.create({
        data: {
          role: "assistant",
          channel: msg.channel,
          text: replyText,
          replyToId: inbound.id,
          conversation: { connect: { id: inbound.conversationId } },
        },
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      reply = await byReplyTo();
      if (!reply) throw err;
    }
    await prisma.assistantConversation.update({
      where: { id: inbound.conversationId },
      data: { updatedAt: new Date() },
    });
  }

  return {
    conversationId: inbound.conversationId,
    userMessageId: inbound.id,
    replyId: reply.id,
    text: reply.text,
    duplicate,
    delivered: reply.deliveredAt != null,
  };
}

/** Each surface calls this once it has handed the reply to the user. */
export async function markDelivered(replyId: string): Promise<void> {
  await prisma.assistantMessage.update({
    where: { id: replyId },
    data: { deliveredAt: new Date() },
  });
}
