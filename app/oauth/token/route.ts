import { exchangeAuthorizationCode, exchangeRefreshToken } from "@/lib/auth/oauth";
import { resolveRuntimeConfig } from "@/lib/config/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Cache-Control": "no-store",
  Pragma: "no-cache",
};

export async function OPTIONS(): Promise<Response> {
  return new Response(null, { status: 204, headers: CORS });
}

function parseBasicAuth(header: string | null): { clientId?: string; clientSecret?: string } {
  if (!header || !/^Basic\s+/i.test(header)) return {};
  try {
    const raw = Buffer.from(header.replace(/^Basic\s+/i, "").trim(), "base64").toString("utf8");
    const idx = raw.indexOf(":");
    if (idx < 0) return {};
    return {
      clientId: decodeURIComponent(raw.slice(0, idx)),
      clientSecret: decodeURIComponent(raw.slice(idx + 1)),
    };
  } catch {
    return {};
  }
}

async function parseTokenBody(req: Request): Promise<Record<string, string>> {
  const ct = (req.headers.get("content-type") ?? "").toLowerCase();
  const text = await req.text();
  if (ct.includes("application/json")) {
    try {
      const json = JSON.parse(text) as Record<string, unknown>;
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(json)) {
        if (typeof v === "string") out[k] = v;
      }
      return out;
    } catch {
      return {};
    }
  }
  const params = new URLSearchParams(text);
  const out: Record<string, string> = {};
  for (const [k, v] of params.entries()) out[k] = v;
  return out;
}

export async function POST(req: Request): Promise<Response> {
  const config = resolveRuntimeConfig();
  if (!config.capabilities.mcpAuthConfigured || !config.mcpAuthSecret) {
    return Response.json(
      { error: "server_error", error_description: "MCP_AUTH_SECRET is not configured." },
      { status: 503, headers: CORS },
    );
  }

  const body = await parseTokenBody(req);
  const basic = parseBasicAuth(req.headers.get("authorization"));
  const clientId = body.client_id ?? basic.clientId;
  const clientSecret = body.client_secret ?? basic.clientSecret;
  const grantType = body.grant_type;

  if (grantType === "authorization_code") {
    if (!body.code) {
      return Response.json(
        { error: "invalid_request", error_description: "Missing code." },
        { status: 400, headers: CORS },
      );
    }
    const result = exchangeAuthorizationCode(config.mcpAuthSecret, {
      code: body.code,
      clientId,
      clientSecret,
      redirectUri: body.redirect_uri,
      codeVerifier: body.code_verifier,
    });
    if (!result.ok) {
      return Response.json(
        { error: result.error, error_description: result.description },
        { status: result.error === "invalid_client" ? 401 : 400, headers: CORS },
      );
    }
    return Response.json(result.tokens, { status: 200, headers: CORS });
  }

  if (grantType === "refresh_token") {
    if (!body.refresh_token) {
      return Response.json(
        { error: "invalid_request", error_description: "Missing refresh_token." },
        { status: 400, headers: CORS },
      );
    }
    const result = exchangeRefreshToken(config.mcpAuthSecret, {
      refreshToken: body.refresh_token,
      clientId,
      clientSecret,
    });
    if (!result.ok) {
      return Response.json(
        { error: result.error, error_description: result.description },
        { status: result.error === "invalid_client" ? 401 : 400, headers: CORS },
      );
    }
    return Response.json(result.tokens, { status: 200, headers: CORS });
  }

  return Response.json(
    { error: "unsupported_grant_type", error_description: "Supported: authorization_code, refresh_token." },
    { status: 400, headers: CORS },
  );
}
