import { describe, it, expect, vi } from "vitest";

const { send, constructed } = vi.hoisted(() => {
  process.env.AUTH_RESEND_KEY = "";
  process.env.RESEND_WEBHOOK_SECRET = "whsec_" + Buffer.from("smoke-test").toString("base64");
  return { send: vi.fn(), constructed: vi.fn() };
});

vi.mock("resend", () => ({
  Resend: class {
    emails = { send };
    constructor() {
      constructed();
    }
  },
}));
vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/assistant/email-channel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/assistant/email-channel")>()),
  handleInboundEmail: vi.fn(),
}));

import { handleInboundEmail } from "@/lib/assistant/email-channel";
import { POST } from "@/app/api/assistant/email/route";
import { assistantEmailConfigured, sendAssistantReply } from "../email";

describe("with a blank Resend key", () => {
  it("sends nothing and does not throw", async () => {
    await expect(
      sendAssistantReply({
        to: "jo@example.com",
        subject: "Re: Lease renewal",
        text: "RightMind received your message.",
        inReplyTo: "<m1@mail.example>",
        references: ["<m1@mail.example>"],
        idempotencyKey: "assistant-reply-msg-2",
      })
    ).resolves.toBeUndefined();

    expect(constructed).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps the email surface off even though a webhook secret is set", () => {
    expect(assistantEmailConfigured()).toBe(false);
  });

  it("refuses the webhook before anything is processed", async () => {
    const res = await POST(
      new Request("https://mind.example/api/assistant/email", { method: "POST", body: "{}" })
    );

    expect(res.status).toBe(503);
    expect(handleInboundEmail).not.toHaveBeenCalled();
  });
});
