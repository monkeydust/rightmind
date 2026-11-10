import { describe, it, expect, vi, beforeEach } from "vitest";
import { createHmac } from "node:crypto";

const SECRET = vi.hoisted(() => {
  const secret = "whsec_" + Buffer.from("rightmind-test-signing-key").toString("base64");
  process.env.AUTH_RESEND_KEY = "re_test";
  process.env.RESEND_WEBHOOK_SECRET = secret;
  return secret;
});

vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/assistant/email-channel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/assistant/email-channel")>()),
  handleInboundEmail: vi.fn(),
}));

import { handleInboundEmail } from "@/lib/assistant/email-channel";
import { POST } from "../route";

const handler = vi.mocked(handleInboundEmail);

const received = JSON.stringify({
  type: "email.received",
  created_at: "2026-11-10T10:00:00.000Z",
  data: { email_id: "em_1", from: "Jo <jo@example.com>", to: ["assistant@mind.example"], subject: "Hi" },
});

function sign(payload: string, opts: { secret?: string; ageSeconds?: number } = {}) {
  const id = "msg_1";
  const timestamp = String(Math.floor(Date.now() / 1000) - (opts.ageSeconds ?? 0));
  const key = Buffer.from((opts.secret ?? SECRET).slice("whsec_".length), "base64");
  const signature = createHmac("sha256", key).update(`${id}.${timestamp}.${payload}`).digest("base64");
  return { "svix-id": id, "svix-timestamp": timestamp, "svix-signature": `v1,${signature}` };
}

function post(body: string, headers: Record<string, string> = {}) {
  return POST(new Request("https://mind.example/api/assistant/email", { method: "POST", body, headers }));
}

beforeEach(() => {
  handler.mockReset();
  handler.mockResolvedValue({ outcome: "replied", conversationId: "c1" });
  process.env.RESEND_WEBHOOK_SECRET = SECRET;
});

describe("POST /api/assistant/email: signature", () => {
  it("accepts a correctly signed email.received event", async () => {
    const res = await post(received, sign(received));

    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0]).toEqual({ emailId: "em_1", from: "Jo <jo@example.com>" });
  });

  it("rejects an unsigned request", async () => {
    const res = await post(received);

    expect(res.status).toBe(401);
    expect(handler).not.toHaveBeenCalled();
  });

  it("rejects a signature made with a different secret", async () => {
    const other = "whsec_" + Buffer.from("someone-elses-key").toString("base64");
    const res = await post(received, sign(received, { secret: other }));

    expect(res.status).toBe(401);
    expect(handler).not.toHaveBeenCalled();
  });

  it("rejects a body that was changed after signing", async () => {
    const tampered = received.replace("jo@example.com", "attacker@elsewhere.com");
    const res = await post(tampered, sign(received));

    expect(res.status).toBe(401);
    expect(handler).not.toHaveBeenCalled();
  });

  it("rejects a replayed request with an old timestamp", async () => {
    const res = await post(received, sign(received, { ageSeconds: 60 * 60 }));

    expect(res.status).toBe(401);
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses everything when no signing secret is configured", async () => {
    delete process.env.RESEND_WEBHOOK_SECRET;
    const res = await post(received, sign(received));

    expect(res.status).toBe(503);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("POST /api/assistant/email: handling", () => {
  it("acknowledges other signed event types without processing them", async () => {
    const delivered = JSON.stringify({ type: "email.delivered", created_at: "x", data: { email_id: "em_2" } });
    const res = await post(delivered, sign(delivered));

    expect(res.status).toBe(200);
    expect(handler).not.toHaveBeenCalled();
  });

  it("returns 500 when processing fails, so Resend delivers the event again", async () => {
    handler.mockRejectedValue(new Error("database is locked"));
    const res = await post(received, sign(received));

    expect(res.status).toBe(500);
  });

  it("does not tell the caller why an email was ignored", async () => {
    handler.mockResolvedValue({ outcome: "ignored", reason: "unknown-sender" });
    const res = await post(received, sign(received));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, outcome: "ignored" });
  });
});
