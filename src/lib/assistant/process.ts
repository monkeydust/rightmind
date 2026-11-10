import type { IncomingMessage } from "./types";

/**
 * The assistant's one processing step. Every surface ends up here, so this is
 * where the agent grows. For now it only acknowledges receipt.
 */
export async function processMessage(msg: IncomingMessage): Promise<string> {
  const label = (msg.subject?.trim() || msg.text.trim().split("\n")[0] || "").slice(0, 120);
  return [
    label ? `RightMind received your message "${label}".` : "RightMind received your message.",
    "This is an automatic acknowledgement. Nothing has been analysed or acted on yet.",
  ].join("\n\n");
}
