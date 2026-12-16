import type { AuthInfo } from "@modelcontextprotocol/server";
import { createMcpHandler, metadataCorsOptionsRequestHandler, withMcpAuth } from "mcp-handler";
import { verifyOAuthAccessToken } from "@/lib/auth/oauth";
import { constantTimeEqual } from "@/lib/checks/unlock";
import { env } from "@/lib/config/env";
import { type RuntimeConfig, resolveRuntimeConfig } from "@/lib/config/runtime";
import { buildServerInstructions, registerTools } from "@/lib/mcp/register";

// Vercel route-segment config. `maxDuration` is NO LONGER a createMcpHandler
// option in mcp-handler 2.x — it was removed. It is set here instead.
export const runtime = "nodejs";
export const maxDuration = 300;
export const dynamic = "force-dynamic";

function verifyTokenFor(config: RuntimeConfig) {
  return async (_req: Request, bearerToken?: string): Promise<AuthInfo | undefined> => {
    const secret = config.mcpAuthSecret;
    if (!config.capabilities.mcpAuthConfigured || !secret) return undefined;
    if (!bearerToken) return undefined;

    // 1) Static bearer secret (Claude Code, Cursor, Gemini CLI, VS Code, curl)
    if (constantTimeEqual(bearerToken, secret)) {
      return { token: bearerToken, scopes: ["kodex:all"], clientId: "owner" };
    }

    // 2) Signed OAuth 2.0 access token (Gemini Web, Claude Web, Custom Connectors)
    const oauth = verifyOAuthAccessToken(secret, bearerToken);
    if (oauth) {
      return { token: bearerToken, scopes: oauth.scopes, clientId: oauth.clientId };
    }

    return undefined;
  };
}

/**
 * 503 BEFORE 401 — the two failures have different owners.
 *   503 = the SERVER is broken. Nothing the caller sends can fix it.
 *   401 = the SERVER is fine; this REQUEST is unauthenticated.
 */
function misconfigured(config: RuntimeConfig): Response | null {
  if (!config.capabilities.mcpAuthConfigured) {
    return Response.json(
      { error: "Server misconfigured: MCP_AUTH_SECRET is not set." },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
  return null;
}

function requestOriginFromReq(req: Request): string {
  const forwardedHost = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
  const forwardedProto = req.headers.get("x-forwarded-proto");
  if (forwardedHost) {
    const proto = forwardedProto ?? (forwardedHost.startsWith("localhost") ? "http" : "https");
    return `${proto}://${forwardedHost}`;
  }
  try {
    return new URL(req.url).origin;
  } catch {
    return "";
  }
}

const guarded = async (req: Request): Promise<Response> => {
  const config = resolveRuntimeConfig();
  const bad = misconfigured(config);
  if (bad) return bad;

  const requestOrigin = requestOriginFromReq(req);

  // Build per request so tools/list and instructions reflect the active integrations.
  const handler = createMcpHandler(
    (server) => {
      registerTools(server, config, { requestOrigin });
    },
    {
      serverInfo: { name: "kodex-mcp", version: "1.0.0" },
      verboseLogs: env.VERBOSE,
      maxSubscriptions: 0, // this server exposes no subscriptions or listen streams
      instructions: buildServerInstructions(config),
    },
  );

  const authed = withMcpAuth(handler, verifyTokenFor(config), {
    // MUST be true. requiredScopes alone still lets through requests where
    // verifyToken returns undefined — a silent full bypass.
    required: true,
    requiredScopes: ["kodex:all"],
    resourceMetadataPath: "/.well-known/oauth-protected-resource",
  });

  return authed(req);
};

const corsOptions = metadataCorsOptionsRequestHandler();
export { guarded as GET, guarded as POST, corsOptions as OPTIONS };
