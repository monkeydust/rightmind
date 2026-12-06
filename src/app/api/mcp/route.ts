import { createMcpHandler } from "@modelcontextprotocol/server";
import { authenticateApiRequest } from "@/lib/api-auth";
import { createRightmindMcpServer } from "@/lib/mcp/server";

// Remote MCP endpoint: POST /api/mcp (Streamable HTTP transport, stateless).
//
// Auth: the same v1 API key, "Authorization: Bearer rm_live_...", checked by
// the same code as /api/v1. Without a valid key the reply is 401 with a
// JSON-RPC error, before any MCP code runs. The key is never logged.
// A key's scope ("full" or "read") decides which tools the caller is offered.
//
// Stateless: each request gets a fresh server bound to the caller and nothing
// is remembered between requests; jobs live in the database. Only POST is
// exported, so Next.js answers GET and DELETE (used only by servers that keep
// sessions) with 405.

export const dynamic = "force-dynamic";

function jsonRpcError(status: number, code: number, message: string): Response {
  return Response.json(
    { jsonrpc: "2.0", error: { code, message }, id: null },
    { status, headers: status === 401 ? { "WWW-Authenticate": 'Bearer realm="rightmind"' } : undefined }
  );
}

export async function POST(request: Request): Promise<Response> {
  let user: Awaited<ReturnType<typeof authenticateApiRequest>>;
  try {
    user = await authenticateApiRequest(request);
  } catch (err) {
    console.error("MCP auth lookup failed:", err instanceof Error ? err.message : err);
    return jsonRpcError(503, -32603, "RightMind could not check the API key. Try again shortly.");
  }
  if (!user) {
    return jsonRpcError(401, -32001, "Unauthorized. Send a RightMind API key as Authorization: Bearer rm_live_...");
  }

  // A read key gets a server with no rightmind_start_job at all: see createRightmindMcpServer.
  const caller = { id: user.id, openRouterKey: user.openRouterKey, readOnly: user.keyScope !== "full" };
  const handler = createMcpHandler(() => createRightmindMcpServer(caller), {
    onerror: (err) => console.error("MCP transport error:", err.message),
  });
  return handler.fetch(request);
}
