import { prisma } from "@/lib/db";
import { auth } from "@/auth";
import { generateApiKey } from "@/lib/api-keys";
import { keyScopeOf } from "@/lib/api-auth";

export async function GET() {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return Response.json({ error: "Not authenticated" }, { status: 401 });
    }

    const keys = await prisma.apiKey.findMany({
      where: { userId: session.user.id },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        name: true,
        prefix: true,
        lastUsedAt: true,
        createdAt: true,
        scope: true,
      },
    });

    return Response.json({ keys: keys.map((key) => ({ ...key, scope: keyScopeOf(key.scope) })) });
  } catch (error) {
    console.error("Failed to fetch API keys:", error);
    return Response.json({ error: "Internal Server Error" }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return Response.json({ error: "Not authenticated" }, { status: 401 });
    }

    const { name, scope: requestedScope } = await request.json();
    if (!name || typeof name !== "string" || name.trim().length === 0) {
      return Response.json({ error: "Invalid key name" }, { status: 400 });
    }
    // The scope is chosen here and never changed: to change it, revoke the key and make a new one.
    const scope = requestedScope === undefined ? "full" : requestedScope;
    if (scope !== "full" && scope !== "read") {
      return Response.json({ error: 'Invalid scope. Use "full" or "read".' }, { status: 400 });
    }

    const { plainKey, keyHash, prefix } = generateApiKey();

    const newKey = await prisma.apiKey.create({
      data: {
        userId: session.user.id,
        name: name.trim(),
        keyHash,
        prefix,
        scope,
      },
    });

    // We only return the plainKey ONCE. It is never retrievable again.
    return Response.json({
      id: newKey.id,
      name: newKey.name,
      prefix: newKey.prefix,
      plainKey, 
      scope: keyScopeOf(newKey.scope),
      createdAt: newKey.createdAt,
    });
  } catch (error) {
    console.error("Failed to create API key:", error);
    return Response.json({ error: "Internal Server Error" }, { status: 500 });
  }
}
