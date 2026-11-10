/**
 * POST /api/assistant/email
 *
 * Resend's "email.received" webhook: the email surface of the assistant.
 * Unsigned or wrongly signed requests are rejected before anything is read.
 * A 5xx makes Resend deliver the event again; redeliveries are safe.
 */

import { handleInboundEmail } from "@/lib/assistant/email-channel";
import {
  assistantEmailConfigured,
  assistantOwnAddresses,
  fetchReceivedEmail,
  sendAssistantReply,
  verifyInboundWebhook,
} from "@/lib/email";

export async function POST(request: Request) {
  if (!assistantEmailConfigured()) {
    return Response.json({ error: "Email channel is not configured" }, { status: 503 });
  }

  const payload = await request.text();
  let event: ReturnType<typeof verifyInboundWebhook>;
  try {
    event = verifyInboundWebhook(payload, request.headers);
  } catch {
    return Response.json({ error: "Invalid signature" }, { status: 401 });
  }

  if (event.type !== "email.received") {
    return Response.json({ ok: true, outcome: "ignored" });
  }

  try {
    const result = await handleInboundEmail(
      { emailId: event.data.email_id, from: event.data.from },
      {
        ownAddresses: assistantOwnAddresses(),
        fetchEmail: fetchReceivedEmail,
        sendReply: sendAssistantReply,
      }
    );
    console.log(
      `[Assistant email] ${event.data.email_id}: ${result.outcome}` +
        (result.outcome === "ignored" ? ` (${result.reason})` : "")
    );
    return Response.json({ ok: true, outcome: result.outcome });
  } catch (error) {
    console.error(`[Assistant email] ${event.data.email_id} failed:`, error);
    return Response.json({ error: "Processing failed" }, { status: 500 });
  }
}
