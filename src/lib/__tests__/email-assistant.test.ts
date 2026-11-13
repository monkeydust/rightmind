import { describe, it, expect, vi, beforeEach } from "vitest";

const { send, get } = vi.hoisted(() => {
  process.env.AUTH_RESEND_KEY = "re_test";
  return { send: vi.fn(), get: vi.fn() };
});

vi.mock("resend", () => ({
  Resend: class {
    emails = { send, receiving: { get } };
  },
}));
vi.mock("@/lib/db", () => ({ prisma: {} }));

import { assistantOwnAddresses, fetchReceivedEmail, sendAssistantReply } from "../email";

const reply = {
  to: "jo@example.com",
  subject: "Re: Lease renewal",
  text: "RightMind received your message.",
  inReplyTo: "<m1@mail.example>",
  references: ["<m0@mail.example>", "<m1@mail.example>"],
  idempotencyKey: "assistant-reply-msg-2",
};

beforeEach(() => {
  send.mockReset();
  send.mockResolvedValue({ data: { id: "sent_1" }, error: null });
  delete process.env.ASSISTANT_EMAIL_FROM;
  delete process.env.ASSISTANT_EMAIL_REPLY_TO;
});

describe("sendAssistantReply", () => {
  it("marks the reply as automatic and threads it under the user's email", async () => {
    await sendAssistantReply(reply);

    const [email, options] = send.mock.calls[0];
    expect(email.to).toBe("jo@example.com");
    expect(email.headers).toEqual({
      "In-Reply-To": "<m1@mail.example>",
      References: "<m0@mail.example> <m1@mail.example>",
      "Auto-Submitted": "auto-replied",
    });
    expect(options).toEqual({ idempotencyKey: "assistant-reply-msg-2" });
    expect(email).not.toHaveProperty("cc");
    expect(email).not.toHaveProperty("bcc");
  });

  it("uses the configured From and Reply-To addresses", async () => {
    process.env.ASSISTANT_EMAIL_FROM = "RightMind <assistant@mind.example>";
    process.env.ASSISTANT_EMAIL_REPLY_TO = "inbox@mind.example";

    await sendAssistantReply(reply);

    expect(send.mock.calls[0][0]).toMatchObject({
      from: "RightMind <assistant@mind.example>",
      replyTo: "inbox@mind.example",
    });
    expect(assistantOwnAddresses()).toEqual(
      expect.arrayContaining(["assistant@mind.example", "inbox@mind.example"])
    );
  });

  it("throws when Resend refuses the email, so the webhook is retried", async () => {
    send.mockResolvedValue({ data: null, error: { message: "domain not verified" } });

    await expect(sendAssistantReply(reply)).rejects.toThrow("domain not verified");
  });

  it("sends a notice unthreaded, still marked as automatic", async () => {
    await sendAssistantReply({
      to: "jo@example.com",
      subject: "RightMind could not verify your email",
      text: "The email was ignored.",
      idempotencyKey: "assistant-notice-em_1",
    });

    expect(send.mock.calls[0][0].headers).toEqual({ "Auto-Submitted": "auto-replied" });
  });
});

describe("fetchReceivedEmail", () => {
  const received = {
    id: "em_1",
    from: "jo@example.com",
    subject: "Lease renewal",
    text: "Should I renew the lease?",
    html: null,
    headers: { from: "Jo <jo@example.com>" },
    message_id: "<m1@mail.example>",
  };

  it("passes on the receiving server's authentication results", async () => {
    get.mockResolvedValue({
      data: { ...received, authentication: { spf: "pass", dkim: "gray", dmarc: "pass" } },
      error: null,
    });

    await expect(fetchReceivedEmail("em_1")).resolves.toMatchObject({
      id: "em_1",
      messageId: "<m1@mail.example>",
      authentication: { spf: "pass", dkim: "gray", dmarc: "pass" },
    });
    expect(get).toHaveBeenCalledWith("em_1");
  });

  it("reports no authentication when the API leaves it out or sends null", async () => {
    get.mockResolvedValue({ data: received, error: null });
    expect((await fetchReceivedEmail("em_1")).authentication).toBeNull();

    get.mockResolvedValue({ data: { ...received, authentication: null }, error: null });
    expect((await fetchReceivedEmail("em_1")).authentication).toBeNull();
  });
});
