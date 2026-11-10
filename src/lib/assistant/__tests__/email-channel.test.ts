import { describe, it, expect, vi, beforeEach } from "vitest";
import type { createFakeAssistantDb } from "./fakes";

vi.mock("@/lib/db", async () => {
  const { createFakeAssistantDb } = await import("./fakes");
  const fake = createFakeAssistantDb();
  return { prisma: fake.prisma, __fake: fake };
});

import * as db from "@/lib/db";
import {
  EMAIL_RATE_LIMIT_PER_HOUR,
  bodyText,
  handleInboundEmail,
  parseAddress,
  replySubject,
  type InboundEmail,
  type OutboundReply,
} from "../email-channel";

const fake = (db as unknown as { __fake: ReturnType<typeof createFakeAssistantDb> }).__fake;

function inbound(overrides: Partial<InboundEmail> = {}): InboundEmail {
  return {
    id: "em_1",
    from: "Jo <jo@example.com>",
    subject: "Lease renewal",
    text: "Should I renew the lease?",
    html: null,
    headers: {},
    messageId: "<m1@mail.example>",
    ...overrides,
  };
}

function setup(email: InboundEmail = inbound()) {
  const fetchEmail = vi.fn(async () => email);
  const sendReply = vi.fn(async (reply: OutboundReply) => void reply);
  const deps = { ownAddresses: ["assistant@mind.example"], fetchEmail, sendReply };
  const deliver = () => handleInboundEmail({ emailId: email.id, from: email.from }, deps);
  return { fetchEmail, sendReply, deliver };
}

beforeEach(() => {
  fake.reset();
  fake.addUser("jo@example.com");
});

describe("handleInboundEmail: who gets an answer", () => {
  it("acknowledges a registered user in the same thread, and writes only to them", async () => {
    const { sendReply, deliver } = setup(
      inbound({ headers: { References: "<m0@mail.example>" } })
    );

    await expect(deliver()).resolves.toMatchObject({ outcome: "replied" });

    expect(sendReply).toHaveBeenCalledTimes(1);
    const sent = sendReply.mock.calls[0][0];
    expect(sent.to).toBe("jo@example.com");
    expect(sent.subject).toBe("Re: Lease renewal");
    expect(sent.inReplyTo).toBe("<m1@mail.example>");
    expect(sent.references).toEqual(["<m0@mail.example>", "<m1@mail.example>"]);
    expect(sent.text).toContain("received your message");
    expect(fake.messages.find((m) => m.role === "assistant")?.deliveredAt).toBeInstanceOf(Date);
  });

  it("drops an unknown sender silently: nothing fetched, stored or sent", async () => {
    const { fetchEmail, sendReply, deliver } = setup(inbound({ from: "stranger@elsewhere.com" }));

    await expect(deliver()).resolves.toEqual({ outcome: "ignored", reason: "unknown-sender" });

    expect(fetchEmail).not.toHaveBeenCalled();
    expect(sendReply).not.toHaveBeenCalled();
    expect(fake.messages).toHaveLength(0);
  });

  it("is not fooled by a registered address used as the display name", async () => {
    const { sendReply, deliver } = setup(
      inbound({ from: '"jo@example.com" <attacker@elsewhere.com>' })
    );

    await expect(deliver()).resolves.toEqual({ outcome: "ignored", reason: "unknown-sender" });
    expect(sendReply).not.toHaveBeenCalled();
  });

  it("drops mail whose stored From differs from the one the webhook announced", async () => {
    const email = inbound({ from: "attacker@elsewhere.com" });
    const fetchEmail = vi.fn(async () => email);
    const sendReply = vi.fn(async () => {});

    const result = await handleInboundEmail(
      { emailId: "em_1", from: "jo@example.com" },
      { ownAddresses: [], fetchEmail, sendReply }
    );

    expect(result).toEqual({ outcome: "ignored", reason: "unknown-sender" });
    expect(sendReply).not.toHaveBeenCalled();
  });

  it("drops mail that failed DMARC", async () => {
    const { sendReply, deliver } = setup(
      inbound({ headers: { "Authentication-Results": "mx.example; spf=fail; dmarc=fail header.from=example.com" } })
    );

    await expect(deliver()).resolves.toEqual({ outcome: "ignored", reason: "dmarc-fail" });
    expect(sendReply).not.toHaveBeenCalled();
    expect(fake.messages).toHaveLength(0);
  });
});

describe("handleInboundEmail: loop protection", () => {
  it.each([
    ["an auto-reply", { "Auto-Submitted": "auto-replied" }],
    ["an auto-generated message", { "auto-submitted": "auto-generated" }],
    ["bulk mail", { Precedence: "bulk" }],
    ["a mailing list", { "List-Id": "<news.example.com>" }],
    ["an autoresponder", { "X-Autoreply": "yes" }],
  ])("never answers %s", async (_name, headers) => {
    const { sendReply, deliver } = setup(inbound({ headers }));

    await expect(deliver()).resolves.toEqual({ outcome: "ignored", reason: "automated" });
    expect(sendReply).not.toHaveBeenCalled();
    expect(fake.messages).toHaveLength(0);
  });

  it("answers mail explicitly marked as not automatic", async () => {
    const { deliver } = setup(inbound({ headers: { "Auto-Submitted": "no" } }));

    await expect(deliver()).resolves.toMatchObject({ outcome: "replied" });
  });

  it("never answers its own address, even if that address is a registered user", async () => {
    fake.addUser("assistant@mind.example");
    const { fetchEmail, sendReply, deliver } = setup(
      inbound({ from: "RightMind <assistant@mind.example>" })
    );

    await expect(deliver()).resolves.toEqual({ outcome: "ignored", reason: "own-address" });
    expect(fetchEmail).not.toHaveBeenCalled();
    expect(sendReply).not.toHaveBeenCalled();
  });
});

describe("handleInboundEmail: rate limit", () => {
  it(`stops answering a sender after ${EMAIL_RATE_LIMIT_PER_HOUR} emails in an hour`, async () => {
    const send = async (n: number) => setup(inbound({ id: `em_${n}`, messageId: `<m${n}@mail.example>` }));

    for (let n = 1; n <= EMAIL_RATE_LIMIT_PER_HOUR; n++) {
      await expect((await send(n)).deliver()).resolves.toMatchObject({ outcome: "replied" });
    }
    const over = await send(EMAIL_RATE_LIMIT_PER_HOUR + 1);

    await expect(over.deliver()).resolves.toEqual({ outcome: "ignored", reason: "rate-limited" });
    expect(over.sendReply).not.toHaveBeenCalled();
    expect(fake.messages.filter((m) => m.role === "user")).toHaveLength(EMAIL_RATE_LIMIT_PER_HOUR);
  });

  it("counts each sender separately and forgets emails older than an hour", async () => {
    fake.addUser("sam@example.com");
    for (let n = 1; n <= EMAIL_RATE_LIMIT_PER_HOUR; n++) {
      await setup(inbound({ id: `em_${n}`, messageId: `<m${n}@mail.example>` })).deliver();
    }

    const other = setup(inbound({ id: "em_sam", from: "sam@example.com", messageId: "<s1@mail.example>" }));
    await expect(other.deliver()).resolves.toMatchObject({ outcome: "replied" });

    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fake.messages.forEach((m) => (m.createdAt = twoHoursAgo));
    const later = setup(inbound({ id: "em_later", messageId: "<later@mail.example>" }));
    await expect(later.deliver()).resolves.toMatchObject({ outcome: "replied" });
  });
});

describe("handleInboundEmail: redelivery", () => {
  it("answers once when the webhook is delivered twice", async () => {
    const { sendReply, deliver } = setup();

    await deliver();
    await expect(deliver()).resolves.toEqual({ outcome: "duplicate" });

    expect(sendReply).toHaveBeenCalledTimes(1);
    expect(fake.messages).toHaveLength(2);
  });

  it("retries a failed send with the same idempotency key and no second stored reply", async () => {
    const { sendReply, deliver } = setup();
    sendReply.mockRejectedValueOnce(new Error("Resend is down"));

    await expect(deliver()).rejects.toThrow("Resend is down");
    await expect(deliver()).resolves.toMatchObject({ outcome: "replied" });

    expect(sendReply).toHaveBeenCalledTimes(2);
    expect(sendReply.mock.calls[0][0].idempotencyKey).toBe(sendReply.mock.calls[1][0].idempotencyKey);
    expect(fake.messages.filter((m) => m.role === "assistant")).toHaveLength(1);
  });
});

describe("email helpers", () => {
  it("parses the address out of a From value", () => {
    expect(parseAddress("Jo Bloggs <Jo@Example.com>")).toBe("jo@example.com");
    expect(parseAddress("jo@example.com")).toBe("jo@example.com");
    expect(parseAddress("not an address")).toBeNull();
    expect(parseAddress("<>")).toBeNull();
  });

  it("prefixes the subject once", () => {
    expect(replySubject("Lease renewal")).toBe("Re: Lease renewal");
    expect(replySubject("RE: Lease renewal")).toBe("RE: Lease renewal");
    expect(replySubject("  ")).toBe("Re: your message");
  });

  it("falls back to the HTML body when there is no text part", () => {
    expect(
      bodyText({ text: " ", html: "<style>p{}</style><p>Fish &amp; chips</p><p>&lt;soon&gt;</p>" })
    ).toBe("Fish & chips\n<soon>");
  });
});
