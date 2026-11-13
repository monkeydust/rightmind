/**
 * Email surface for the assistant: decides whether an inbound email may be
 * answered, hands it to receiveMessage(), and sends the reply in-thread.
 *
 * Inbound mail is a public attack surface. Nothing is fetched, stored or sent
 * for a sender who is not a registered user, and nothing is ever sent to
 * anyone but the sender. An email is stored and processed only when the
 * receiving server confirmed (DMARC pass) that it came from the sender's domain.
 */

import { prisma } from "@/lib/db";
import { markDelivered, receiveMessage } from "./receive";

export const EMAIL_RATE_LIMIT_PER_HOUR = 20;
export const UNVERIFIED_NOTICES_PER_DAY = 3;

const VERDICTS = ["pass", "fail", "gray", "processing_failed", "unknown"] as const;
export type AuthVerdict = (typeof VERDICTS)[number];

/** SPF, DKIM and DMARC results as computed by the receiving mail server. */
export interface EmailAuthentication {
  spf: AuthVerdict;
  dkim: AuthVerdict;
  dmarc: AuthVerdict;
}

export interface InboundEmail {
  id: string;
  from: string;
  subject: string;
  text: string | null;
  html: string | null;
  headers: Record<string, string> | null;
  messageId: string;
  /** Null when the provider reported no results. */
  authentication: EmailAuthentication | null;
}

export interface OutboundReply {
  to: string;
  subject: string;
  text: string;
  /** Message-ID being answered. Absent on a notice, which is not threaded. */
  inReplyTo?: string;
  references?: string[];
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
  | "auth-fail"
  | "unverified"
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

/** Reads the provider's `authentication` object. Anything unrecognised becomes "unknown". */
export function parseAuthentication(value: unknown): EmailAuthentication | null {
  if (typeof value !== "object" || value === null) return null;
  const verdict = (v: unknown): AuthVerdict => VERDICTS.find((known) => known === v) ?? "unknown";
  const { spf, dkim, dmarc } = value as Record<string, unknown>;
  return { spf: verdict(spf), dkim: verdict(dkim), dmarc: verdict(dmarc) };
}

/**
 * Only DMARC ties a result to the From address: SPF checks the envelope sender
 * and DKIM whichever domain signed. The Authentication-Results header is never
 * read, because the sender can write one.
 */
export function senderVerified(authentication: EmailAuthentication | null): boolean {
  return authentication?.dmarc === "pass";
}

/** A From header may list several mailboxes; the verdict then covers an unknown one of them. */
function namesAnotherAddress(fromHeader: string | undefined, sender: string): boolean {
  const addresses = fromHeader?.toLowerCase().match(/[^\s@<>"',;:()]+@[^\s@<>"',;:()]+/g) ?? [];
  return addresses.some((address) => address !== sender);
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

/** A genuine signed email can be re-sent by anyone holding a copy, and still passes DKIM. */
async function alreadyReceived(userId: string, messageId: string): Promise<boolean> {
  if (messageId === "<>") return false;
  const earlier = await prisma.assistantMessage.findFirst({
    where: { emailMessageId: messageId, conversation: { userId } },
    select: { id: true },
  });
  return earlier !== null;
}

// Held in memory: a restart forgets it, which at worst allows a few extra notices.
const noticesSent = new Map<string, number[]>();

/**
 * Tells the user their email was ignored. The text is fixed and unthreaded, so
 * nothing from a forged email is ever passed on to the person it imitates.
 */
async function sendUnverifiedNotice(
  userId: string,
  to: string,
  emailId: string,
  deps: EmailChannelDeps
): Promise<void> {
  const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
  const recent = (noticesSent.get(userId) ?? []).filter((at) => at > dayAgo);
  noticesSent.set(userId, recent);
  if (recent.length >= UNVERIFIED_NOTICES_PER_DAY) return;

  await deps.sendReply({
    to,
    subject: "RightMind could not verify your email",
    text:
      "RightMind received an email that says it is from this address, but could not " +
      "confirm that it really came from you. The email was ignored. Nothing was " +
      "stored or acted on.\n\n" +
      "If you did not send it, you don't need to do anything.\n\n" +
      `This is an automatic message. RightMind sends at most ${UNVERIFIED_NOTICES_PER_DAY} of these a day.`,
    idempotencyKey: `assistant-notice-${emailId}`,
  });
  recent.push(Date.now());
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
  if (namesAnotherAddress(header(email.headers, "from"), sender)) return ignored("unknown-sender");
  if (isAutomated(email.headers)) return ignored("automated");

  const auth = email.authentication;
  console.log(
    `[Assistant email] ${email.id}: authentication ` +
      (auth ? `spf=${auth.spf} dkim=${auth.dkim} dmarc=${auth.dmarc}` : "missing")
  );
  if (auth?.dmarc === "fail") return ignored("auth-fail");
  if (!senderVerified(auth)) {
    await sendUnverifiedNotice(user.id, sender, email.id, deps);
    return ignored("unverified");
  }

  const messageId = normaliseMessageId(email.messageId);

  // A redelivery of a message we already hold is not new traffic.
  const held = await prisma.assistantMessage.findUnique({
    where: { externalId: email.id },
    select: { id: true },
  });
  if (!held) {
    if (await alreadyReceived(user.id, messageId)) return { outcome: "duplicate" };
    if ((await emailsInLastHour(user.id)) >= EMAIL_RATE_LIMIT_PER_HOUR) {
      return ignored("rate-limited");
    }
  }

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
