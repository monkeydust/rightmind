/**
 * Email surface for the assistant: decides whether an inbound email may be
 * answered, hands it to receiveMessage(), and sends the reply in-thread.
 *
 * Inbound mail is a public attack surface. Nothing is fetched, stored or sent
 * for a sender who is not a registered user, and nothing is ever sent to
 * anyone but the sender.
 */

import { prisma } from "@/lib/db";
import { markDelivered, receiveMessage } from "./receive";

export const EMAIL_RATE_LIMIT_PER_HOUR = 20;

export interface InboundEmail {
  id: string;
  from: string;
  subject: string;
  text: string | null;
  html: string | null;
  headers: Record<string, string> | null;
  messageId: string;
}

export interface OutboundReply {
  to: string;
  subject: string;
  text: string;
  inReplyTo: string;
  references: string[];
  idempotencyKey: string;
}

export interface EmailChannelDeps {
  /** Addresses RightMind itself sends from; mail from them is never answered. */
  ownAddresses: string[];
  fetchEmail(id: string): Promise<InboundEmail>;
  sendReply(reply: OutboundReply): Promise<void>;
}

export type IgnoreReason =
  | "unknown-sender"
  | "own-address"
  | "automated"
  | "dmarc-fail"
  | "rate-limited";

export type InboundResult =
  | { outcome: "replied"; conversationId: string }
  | { outcome: "duplicate" }
  | { outcome: "ignored"; reason: IgnoreReason };

/** The address in a From value. A display name that looks like an address is ignored. */
export function parseAddress(value: string): string | null {
  const angle = value.match(/<([^<>]*)>\s*$/);
  const address = (angle ? angle[1] : value).trim().toLowerCase();
  return /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/.test(address) ? address : null;
}

function header(headers: Record<string, string> | null, name: string): string | undefined {
  if (!headers) return undefined;
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key === undefined ? undefined : headers[key];
}

/** Auto-replies, bounces and bulk mail (RFC 3834). Answering these causes mail loops. */
export function isAutomated(headers: Record<string, string> | null): boolean {
  const autoSubmitted = header(headers, "auto-submitted")?.trim().toLowerCase();
  if (autoSubmitted && autoSubmitted !== "no") return true;
  const precedence = header(headers, "precedence")?.trim().toLowerCase();
  if (precedence && ["bulk", "junk", "list", "auto_reply"].includes(precedence)) return true;
  return ["x-autoreply", "x-autorespond", "list-id", "list-unsubscribe"].some(
    (name) => header(headers, name) !== undefined
  );
}

export function dmarcFailed(headers: Record<string, string> | null): boolean {
  const results = header(headers, "authentication-results");
  return results !== undefined && /\bdmarc=fail\b/i.test(results);
}

function messageIds(value: string | undefined): string[] {
  return value?.match(/<[^<>\s]+>/g) ?? [];
}

function normaliseMessageId(id: string): string {
  const trimmed = id.trim();
  return trimmed.startsWith("<") ? trimmed : `<${trimmed}>`;
}

export function replySubject(subject: string): string {
  const trimmed = subject.trim();
  if (!trimmed) return "Re: your message";
  return /^re:/i.test(trimmed) ? trimmed : `Re: ${trimmed}`;
}

function htmlToText(html: string): string {
  return html
    .replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function bodyText(email: Pick<InboundEmail, "text" | "html">): string {
  const text = email.text?.trim();
  if (text) return text;
  return email.html ? htmlToText(email.html) : "";
}

async function emailsInLastHour(userId: string): Promise<number> {
  return prisma.assistantMessage.count({
    where: {
      role: "user",
      channel: "email",
      createdAt: { gte: new Date(Date.now() - 60 * 60 * 1000) },
      conversation: { userId },
    },
  });
}

const ignored = (reason: IgnoreReason): InboundResult => ({ outcome: "ignored", reason });

export async function handleInboundEmail(
  event: { emailId: string; from: string },
  deps: EmailChannelDeps
): Promise<InboundResult> {
  const sender = parseAddress(event.from);
  if (!sender) return ignored("unknown-sender");
  if (deps.ownAddresses.includes(sender)) return ignored("own-address");

  const user = await prisma.user.findUnique({ where: { email: sender }, select: { id: true } });
  if (!user) return ignored("unknown-sender");

  const email = await deps.fetchEmail(event.emailId);
  if (parseAddress(email.from) !== sender) return ignored("unknown-sender");
  if (isAutomated(email.headers)) return ignored("automated");
  if (dmarcFailed(email.headers)) return ignored("dmarc-fail");

  // A redelivery of a message we already hold is not new traffic.
  const held = await prisma.assistantMessage.findUnique({
    where: { externalId: email.id },
    select: { id: true },
  });
  if (!held && (await emailsInLastHour(user.id)) >= EMAIL_RATE_LIMIT_PER_HOUR) {
    return ignored("rate-limited");
  }

  const messageId = normaliseMessageId(email.messageId);
  const references = [
    ...messageIds(header(email.headers, "references")),
    ...messageIds(header(email.headers, "in-reply-to")),
  ];

  const reply = await receiveMessage({
    userId: user.id,
    channel: "email",
    text: bodyText(email),
    subject: email.subject,
    externalId: email.id,
    emailMessageId: messageId,
    emailReferences: references,
  });
  if (reply.delivered) return { outcome: "duplicate" };

  await deps.sendReply({
    to: sender,
    subject: replySubject(email.subject),
    text: reply.text,
    inReplyTo: messageId,
    references: [...new Set([...references, messageId])],
    idempotencyKey: `assistant-reply-${reply.replyId}`,
  });
  await markDelivered(reply.replyId);

  return { outcome: "replied", conversationId: reply.conversationId };
}
