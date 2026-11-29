import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { sendAlert, buildEmail, FROM_ADDRESS } from "../../../scripts/ops/send-alert.mjs";

const KEY = "re_test_DO_NOT_PRINT";
const fakeClient = (result: { error?: unknown } = {}) => {
  const send = vi.fn(async () => result);
  return { send, makeClient: vi.fn(() => ({ emails: { send } })) };
};
const SUBJECT = "RightMind: model lab/gone-model-1 is no longer served";
const BODY = "DEAD  lab/gone-model-1  0 endpoints\n\nNo action taken.";

describe("scripts/ops/send-alert.mjs", () => {
  it("sends nothing and does not build a mail client when the Resend key is blank", async () => {
    for (const AUTH_RESEND_KEY of [undefined, "", "   "]) {
      const { send, makeClient } = fakeClient();
      const outcome = await sendAlert({ env: { AUTH_RESEND_KEY, OPS_ALERT_EMAIL: "owner@example.org" }, subject: SUBJECT, body: BODY, makeClient });

      expect(outcome).toEqual({ sent: false, message: "not sent: no Resend key (AUTH_RESEND_KEY is blank)" });
      expect(makeClient).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    }
  });

  it("sends nothing when no recipient is set on the host", async () => {
    const { send, makeClient } = fakeClient();
    const outcome = await sendAlert({ env: { AUTH_RESEND_KEY: KEY }, subject: SUBJECT, body: BODY, makeClient });

    expect(outcome.sent).toBe(false);
    expect(outcome.message).toContain("no recipient");
    expect(send).not.toHaveBeenCalled();
  });

  it("sends the subject and the listing as plain text, from the app's own sender address", async () => {
    const { send, makeClient } = fakeClient();
    const outcome = await sendAlert({ env: { AUTH_RESEND_KEY: KEY, OPS_ALERT_EMAIL: " owner@example.org " }, subject: SUBJECT, body: BODY, makeClient });

    expect(outcome).toEqual({ sent: true, message: "sent" });
    expect(makeClient).toHaveBeenCalledWith(KEY);
    expect(send).toHaveBeenCalledWith({ from: FROM_ADDRESS, to: "owner@example.org", subject: SUBJECT, text: BODY });
  });

  it("uses the same sender address as src/lib/email.ts", () => {
    const appEmail = fs.readFileSync(path.join(process.cwd(), "src/lib/email.ts"), "utf8");

    expect(appEmail).toContain(`const FROM_ADDRESS = "${FROM_ADDRESS}";`);
  });

  it("reports a refusal by the mail service, without the key", async () => {
    const { makeClient } = fakeClient({ error: { name: "validation_error", message: "You can only send testing emails to your own address" } });
    const outcome = await sendAlert({ env: { AUTH_RESEND_KEY: KEY, OPS_ALERT_EMAIL: "owner@example.org" }, subject: SUBJECT, body: BODY, makeClient });

    expect(outcome.sent).toBe(false);
    expect(outcome.message).toContain("the mail service refused it");
    expect(outcome.message).not.toContain(KEY);
  });

  it("never puts the key in the email or in what it reports", async () => {
    const { send, makeClient } = fakeClient();
    const outcome = await sendAlert({ env: { AUTH_RESEND_KEY: KEY, OPS_ALERT_EMAIL: "owner@example.org" }, subject: SUBJECT, body: BODY, makeClient });

    expect(JSON.stringify([outcome, send.mock.calls])).not.toContain(KEY);
  });

  it("keeps the subject on one line and caps a runaway body", () => {
    const email = buildEmail("owner@example.org", "  RightMind:\n model x\tis gone  ", "x".repeat(50000));

    expect(email.subject).toBe("RightMind: model x is gone");
    expect(email.text).toHaveLength(20000);
  });
});
