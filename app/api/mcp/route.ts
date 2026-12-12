import type { AuthInfo } from "@modelcontextprotocol/server";
import { createMcpHandler, withMcpAuth } from "mcp-handler";
import { timingSafeEqual } from "node:crypto";
import { env } from "@/lib/config/env";
import { SERVER_INSTRUCTIONS, registerAllTools } from "@/lib/mcp/register";

// Vercel route-segment config. `maxDuration` is NO LONGER a createMcpHandler
// option in mcp-handler 2.x — it was removed. It is set here instead.
export const runtime = "nodejs";
export const maxDuration = 300;
export const dynamic = "force-dynamic";

const handler = createMcpHandler(registerAllTools, {
  serverInfo: { name: "kodex-mcp", version: "1.0.0" },
  verboseLogs: env.VERBOSE,
  maxSubscriptions: 0, // this server exposes no subscriptions or listen streams
  instructions: SERVER_INSTRUCTIONS,
});

const verifyToken = async (
  _req: Request,
  bearerToken?: string,
): Promise<AuthInfo | undefined> => {
  const secret = process.env.MCP_AUTH_SECRET;
  if (!secret || secret.length < 32) return undefined; // handled as 503 upstream
  if (!bearerToken) return undefined;

  const a = Buffer.from(bearerToken);
  const b = Buffer.from(secret);
  if (a.length !== b.length) return undefined;
  if (!timingSafeEqual(a, b)) return undefined;

  return { token: bearerToken, scopes: ["kodex:all"], clientId: "owner" };
};

const authed = withMcpAuth(handler, verifyToken, {
  // MUST be true. requiredScopes alone still lets through requests where
  // verifyToken returns undefined — a silent full bypass.
  required: true,
  requiredScopes: ["kodex:all"],
  resourceMetadataPath: "/.well-known/oauth-protected-resource",
});

/**
 * 503 BEFORE 401 — the two failures have different owners.
 *   503 = the SERVER is broken. Nothing the caller sends can fix it.
 *   401 = the SERVER is fine; this REQUEST is unauthenticated.
 * Collapsing them into 401 sends the operator debugging their client config
 * while the real fault is a missing environment variable.
 */
function misconfigured(): Response | null {
  const secret = process.env.MCP_AUTH_SECRET;
  if (!secret || secret.length < 32) {
    return Response.json(
      { error: "Server misconfigured: MCP_AUTH_SECRET is not set." },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
  return null;
}

const guarded = async (req: Request): Promise<Response> => {
  const bad = misconfigured();
  if (bad) return bad;
  return authed(req);
};

export { guarded as GET, guarded as POST };
