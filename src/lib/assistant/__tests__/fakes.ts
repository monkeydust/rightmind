/**
 * In-memory stand-in for the Prisma calls the assistant makes, including the
 * two unique constraints its retry safety relies on.
 */

type Row = Record<string, unknown> & { id: string };
type MessageRow = Row & { conversationId: string; createdAt: Date };

interface MessageData {
  conversation: { connect?: { id: string }; create?: Record<string, unknown> };
  [field: string]: unknown;
}

export function createFakeAssistantDb() {
  const users: { id: string; email: string }[] = [];
  const conversations = new Map<string, Row>();
  const messages: MessageRow[] = [];
  let nextId = 1;

  const uniqueViolation = () =>
    Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
  const ownerOf = (m: MessageRow) => conversations.get(m.conversationId)?.userId;

  const prisma = {
    user: {
      async findUnique({ where }: { where: { email: string } }) {
        return users.find((u) => u.email === where.email) ?? null;
      },
    },
    assistantConversation: {
      async findFirst({ where }: { where: { id: string; userId: string } }) {
        const row = conversations.get(where.id);
        return row && row.userId === where.userId ? row : null;
      },
      async update({ where, data }: { where: { id: string }; data: Record<string, unknown> }) {
        const row = { ...conversations.get(where.id)!, ...data };
        conversations.set(where.id, row);
        return row;
      },
    },
    assistantMessage: {
      async findUnique({ where }: { where: Record<string, string> }) {
        const [key, value] = Object.entries(where)[0];
        return messages.find((m) => m[key] === value) ?? null;
      },
      async findFirst({
        where,
      }: {
        where: { emailMessageId: string | { in: string[] }; conversation: { userId: string } };
      }) {
        const wanted =
          typeof where.emailMessageId === "string" ? [where.emailMessageId] : where.emailMessageId.in;
        const matches = messages.filter(
          (m) =>
            wanted.includes(m.emailMessageId as string) && ownerOf(m) === where.conversation.userId
        );
        return matches[matches.length - 1] ?? null;
      },
      async create({ data }: { data: MessageData }) {
        const { conversation, ...fields } = data;
        for (const key of ["externalId", "replyToId"]) {
          if (fields[key] != null && messages.some((m) => m[key] === fields[key])) {
            throw uniqueViolation();
          }
        }
        let conversationId = conversation.connect?.id;
        if (!conversationId) {
          conversationId = `conv-${nextId++}`;
          conversations.set(conversationId, { id: conversationId, ...conversation.create });
        }
        const row: MessageRow = {
          id: `msg-${nextId++}`,
          externalId: null,
          emailMessageId: null,
          replyToId: null,
          deliveredAt: null,
          createdAt: new Date(),
          ...fields,
          conversationId,
        };
        messages.push(row);
        return row;
      },
      async update({ where, data }: { where: { id: string }; data: Record<string, unknown> }) {
        const row = messages.find((m) => m.id === where.id)!;
        Object.assign(row, data);
        return row;
      },
      async count({
        where,
      }: {
        where: {
          role: string;
          channel: string;
          createdAt: { gte: Date };
          conversation: { userId: string };
        };
      }) {
        return messages.filter(
          (m) =>
            m.role === where.role &&
            m.channel === where.channel &&
            m.createdAt >= where.createdAt.gte &&
            ownerOf(m) === where.conversation.userId
        ).length;
      },
    },
  };

  function addUser(email: string) {
    const user = { id: `user-${nextId++}`, email };
    users.push(user);
    return user;
  }

  // Ids keep counting across resets, so anything the code under test remembers
  // per user (the notice limit) cannot carry over from one test to the next.
  function reset() {
    users.length = 0;
    conversations.clear();
    messages.length = 0;
  }

  return { prisma, users, conversations, messages, addUser, reset };
}
