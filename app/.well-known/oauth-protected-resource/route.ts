import { generateProtectedResourceMetadata, getPublicOrigin, metadataCorsOptionsRequestHandler } from "mcp-handler";
import { OAUTH_SCOPE } from "@/lib/auth/oauth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * RFC 9728 Protected Resource Metadata.
 *
 * Points OAuth-capable MCP clients (e.g. Gemini Web, Claude Web) to this
 * deployment's built-in stateless OAuth 2.0 authorization server, while CLI
 * clients continue authenticating directly via static Bearer MCP_AUTH_SECRET.
 */
export async function GET(req: Request): Promise<Response> {
  const origin = getPublicOrigin(req);
  const metadata = generateProtectedResourceMetadata({
    authServerUrls: [origin],
    resourceUrl: `${origin}/api/mcp`,
    additionalMetadata: {
      scopes_supported: [OAUTH_SCOPE],
      bearer_methods_supported: ["header"],
    },
  });

  return Response.json(metadata, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "*",
      "Cache-Control": "no-store",
    },
  });
}

const corsHandler = metadataCorsOptionsRequestHandler();
export { corsHandler as OPTIONS };
