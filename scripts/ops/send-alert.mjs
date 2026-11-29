#!/usr/bin/env node
/**
 * Send one plain-text operations email, from inside the app container.
 *
 *   echo "<body>" | node scripts/ops/send-alert.mjs "<subject>"
 *
 * It uses what the app's own email code uses (src/lib/email.ts): the `resend`
 * package, the key in AUTH_RESEND_KEY and the same sender address. That file
 * is TypeScript inside the Next.js build and cannot be run on its own, so the
 * few lines needed are repeated here; a test keeps the sender address equal.
 *
 * The recipient is OPS_ALERT_EMAIL. It is set on the host by whoever installs
 * the cron jobs and is never written in this repository.
 *
 * With no key, or no recipient, it sends nothing, says so and exits 0: a
 * missing key must never turn a scheduled check into an error.
 * It never prints the key.
 */

import { pathToFileURL } from "node:url";

export const FROM_ADDRESS = "RightMind <onboarding@resend.dev>";
const MAX_SUBJECT_CHARS = 200;
const MAX_BODY_CHARS = 20000;

/** @returns {{ from: string, to: string, subject: string, text: string }} */
export function buildEmail(to, subject, body) {
  return {
    from: FROM_ADDRESS,
    to,
    subject: subject.replace(/\s+/g, " ").trim().slice(0, MAX_SUBJECT_CHARS),
    text: body.slice(0, MAX_BODY_CHARS),
  };
}

/**
 * @param {{ env: Record<string, string | undefined>, subject: string, body: string,
 *           makeClient: (key: string) => { emails: { send: (email: object) => Promise<{ error?: unknown }> } } }} input
 * @returns {Promise<{ sent: boolean, message: string }>}
 */
export async function sendAlert({ env, subject, body, makeClient }) {
  const key = (env.AUTH_RESEND_KEY || "").trim();
  const to = (env.OPS_ALERT_EMAIL || "").trim();
  if (!key) return { sent: false, message: "not sent: no Resend key (AUTH_RESEND_KEY is blank)" };
  if (!to) return { sent: false, message: "not sent: no recipient (OPS_ALERT_EMAIL is blank)" };
  if (!subject.trim()) return { sent: false, message: "not sent: no subject" };

  const result = await makeClient(key).emails.send(buildEmail(to, subject, body));
  if (result?.error) {
    // Resend reports failures in the result. Its message may quote the request, never the key.
    return { sent: false, message: `not sent: the mail service refused it (${JSON.stringify(result.error).slice(0, 300)})` };
  }
  return { sent: true, message: "sent" };
}

async function readStdin() {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { Resend } = await import("resend");
    const outcome = await sendAlert({
      env: process.env,
      subject: process.argv[2] || "",
      body: await readStdin(),
      makeClient: (key) => new Resend(key),
    });
    console.log(`[send-alert] ${outcome.message}`);
    process.exit(0);
  } catch (err) {
    // Never the key: only the error's own message.
    console.log(`[send-alert] not sent: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
