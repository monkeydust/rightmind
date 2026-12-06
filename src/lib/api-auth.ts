import { prisma } from "@/lib/db";
import { hashApiKey } from "@/lib/api-keys";
import type { User } from "@/generated/prisma/client";

/** What an API key may do. "read": list and read only. "full": also start jobs. */
export type KeyScope = "full" | "read";

/**
 * The stored scope as one of the two known values. Anything that is not
 * exactly "full" is treated as "read", so a value this code does not know
 * can never start a job.
 */
export function keyScopeOf(stored: unknown): KeyScope {
  return stored === "full" ? "full" : "read";
}

/** The account an API key belongs to, and what that key may do. */
export type ApiCaller = User & { keyScope: KeyScope };

/** The refusal every /api/v1 route gives a read key that tries to start or change something. */
export function readOnlyKeyResponse(): Response {
  return Response.json(
    {
      error: "read_only_key",
      message: "This API key is read-only. Nothing was started or changed. Use a key with full access.",
    },
    { status: 403 }
  );
}

/**
 * Authenticates an incoming API request using a Bearer token (API Key).
 * Returns the user and the key's scope if successful, or null if invalid.
 */
export async function authenticateApiRequest(request: Request): Promise<ApiCaller | null> {
  const authHeader = request.headers.get("Authorization");
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return null;
  }

  const plainKey = authHeader.split(" ")[1];
  if (!plainKey || !plainKey.startsWith("rm_live_")) {
    return null;
  }

  const keyHash = hashApiKey(plainKey);

  // Look up the key in the database
  const apiKey = await prisma.apiKey.findUnique({
    where: { keyHash },
    include: { user: true },
  });

  if (!apiKey) {
    return null;
  }

  // Update lastUsedAt in the background
  prisma.apiKey.update({
    where: { id: apiKey.id },
    data: { lastUsedAt: new Date() },
  }).catch((err) => console.error("Failed to update API key lastUsedAt:", err));

  return { ...apiKey.user, keyScope: keyScopeOf(apiKey.scope) };
}
