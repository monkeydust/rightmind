import { describe, it, expect, vi, beforeEach } from "vitest";

const send = vi.hoisted(() => {
  process.env.AUTH_RESEND_KEY = "re_test";
  return vi.fn();
});

vi.mock("resend", () => ({
  Resend: class {
    emails = { send };
  },
}));
vi.mock("@/lib/db", () => ({ prisma: {} }));

import { assistantOwnAddresses, sendAssistantReply } from "../email";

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
});
