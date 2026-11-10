/**
 * POST /api/assistant/messages
 *
 * The website's way into the assistant. It calls the same receiveMessage()
 * as the email webhook (/api/assistant/email), so both surfaces share one
 * conversation log and one processing step.
 *
 * Body: { text: string, conversationId?: string }
 */

import { auth } from "@/auth";
import { markDelivered, receiveMessage } from "@/lib/assistant/receive";
import { ConversationNotFoundError } from "@/lib/assistant/types";

export async function POST(request: Request) {
  const session = await auth();
  if (!session?.user?.id) {
    return Response.json({ error: "Not authenticated" }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  if (!text) {
    return Response.json({ error: "text is required" }, { status: 400 });
  }
  const conversationId =
    typeof body?.conversationId === "string" ? body.conversationId : undefined;

  try {
    const reply = await receiveMessage({
      userId: session.user.id,
      channel: "web",
      text,
      conversationId,
    });
    await markDelivered(reply.replyId);
    return Response.json({
      conversationId: reply.conversationId,
      messageId: reply.userMessageId,
      reply: { id: reply.replyId, text: reply.text },
    });
  } catch (error) {
    if (error instanceof ConversationNotFoundError) {
      return Response.json({ error: "Conversation not found" }, { status: 404 });
    }
    console.error("[Assistant] message failed:", error);
    return Response.json({ error: "Assistant failed" }, { status: 500 });
  }
}
