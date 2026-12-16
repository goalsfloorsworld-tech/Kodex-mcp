import { isValidRedirectUri, registerDynamicClient } from "@/lib/auth/oauth";
import { resolveRuntimeConfig } from "@/lib/config/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Cache-Control": "no-store",
};

export async function OPTIONS(): Promise<Response> {
  return new Response(null, { status: 204, headers: CORS });
}

/** RFC 7591 stateless Dynamic Client Registration for MCP OAuth clients. */
export async function POST(req: Request): Promise<Response> {
  const config = resolveRuntimeConfig();
  if (!config.capabilities.mcpAuthConfigured || !config.mcpAuthSecret) {
    return Response.json(
      { error: "server_error", error_description: "MCP_AUTH_SECRET is not configured." },
      { status: 503, headers: CORS },
    );
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return Response.json(
      { error: "invalid_client_metadata", error_description: "Invalid JSON body." },
      { status: 400, headers: CORS },
    );
  }

  const rawRedirects = body.redirect_uris;
  if (!Array.isArray(rawRedirects) || rawRedirects.length === 0) {
    return Response.json(
      { error: "invalid_redirect_uri", error_description: "redirect_uris must be a non-empty array." },
      { status: 400, headers: CORS },
    );
  }

  const redirectUris = rawRedirects.filter((u): u is string => typeof u === "string");
  if (redirectUris.length !== rawRedirects.length || !redirectUris.every(isValidRedirectUri)) {
    return Response.json(
      {
        error: "invalid_redirect_uri",
        error_description: "Every redirect_uri must be a valid https:// (or localhost) URL.",
      },
      { status: 400, headers: CORS },
    );
  }

  const clientName = typeof body.client_name === "string" ? body.client_name : undefined;
  const authMethod =
    typeof body.token_endpoint_auth_method === "string" ? body.token_endpoint_auth_method : undefined;

  const client = registerDynamicClient(config.mcpAuthSecret, {
    redirect_uris: redirectUris,
    client_name: clientName,
    token_endpoint_auth_method: authMethod,
  });

  return Response.json(client, { status: 201, headers: CORS });
}
