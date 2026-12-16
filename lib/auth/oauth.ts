import { createHash, createHmac } from "node:crypto";
import { constantTimeEqual } from "@/lib/checks/unlock";

export const OAUTH_STATIC_CLIENT_ID = "kodex-mcp";
export const OAUTH_SCOPE = "kodex:all";

const CODE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const ACCESS_TTL_S = 30 * 24 * 60 * 60; // 30 days
const REFRESH_TTL_S = 90 * 24 * 60 * 60; // 90 days

function sign(secret: string, message: string): string {
  return createHmac("sha256", secret).update(message).digest("base64url");
}

function encodeSigned<T extends object>(secret: string, prefix: string, payload: T): string {
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = sign(secret, `${prefix}.${body}`);
  return `${prefix}.${body}.${sig}`;
}

function decodeSigned<T>(secret: string, prefix: string, token: string): T | null {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== prefix) return null;
  const body = parts[1];
  const sig = parts[2];
  if (!body || !sig) return null;
  const expected = sign(secret, `${prefix}.${body}`);
  if (!constantTimeEqual(sig, expected)) return null;
  try {
    return JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as T;
  } catch {
    return null;
  }
}

/** Deterministic OAuth client_secret derived from MCP_AUTH_SECRET (rotating MCP_AUTH_SECRET revokes it). */
export function deriveOAuthClientSecret(mcpAuthSecret: string): string {
  const digest = createHmac("sha256", mcpAuthSecret)
    .update("kodex-oauth-client-secret-v1")
    .digest("hex")
    .slice(0, 32);
  return `kodex_cs_${digest}`;
}

/** Stateless dynamic client registration secret derived for a dynamically registered client_id. */
export function deriveDynamicClientSecret(mcpAuthSecret: string, clientId: string): string {
  const digest = createHmac("sha256", mcpAuthSecret)
    .update(`kodex-dyn-cs-v1:${clientId}`)
    .digest("hex")
    .slice(0, 32);
  return `kodex_dcs_${digest}`;
}

type DynamicClientPayload = {
  v: 1;
  ruris: string[];
  name?: string;
  iat: number;
};

export function isValidRedirectUri(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol === "https:") return true;
    if (u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1")) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function registerDynamicClient(
  mcpAuthSecret: string,
  input: { redirect_uris: string[]; client_name?: string; token_endpoint_auth_method?: string },
): {
  client_id: string;
  client_secret?: string;
  client_id_issued_at: number;
  client_secret_expires_at: number;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: string;
  client_name?: string;
} {
  const iat = Math.floor(Date.now() / 1000);
  const clientId = encodeSigned<DynamicClientPayload>(mcpAuthSecret, "dyn_v1", {
    v: 1,
    ruris: input.redirect_uris,
    ...(input.client_name ? { name: input.client_name.slice(0, 80) } : {}),
    iat,
  });

  const authMethod = input.token_endpoint_auth_method ?? "client_secret_post";
  const clientSecret =
    authMethod === "none" ? undefined : deriveDynamicClientSecret(mcpAuthSecret, clientId);

  return {
    client_id: clientId,
    ...(clientSecret ? { client_secret: clientSecret } : {}),
    client_id_issued_at: iat,
    client_secret_expires_at: 0,
    redirect_uris: input.redirect_uris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: authMethod,
    ...(input.client_name ? { client_name: input.client_name } : {}),
  };
}

export function verifyClientRedirect(
  mcpAuthSecret: string,
  clientId: string,
  redirectUri: string,
): { ok: true; clientName?: string } | { ok: false; error: string } {
  if (!isValidRedirectUri(redirectUri)) {
    return { ok: false, error: "redirect_uri must be a valid https:// (or localhost) URL." };
  }
  if (clientId.startsWith("dyn_v1.")) {
    const payload = decodeSigned<DynamicClientPayload>(mcpAuthSecret, "dyn_v1", clientId);
    if (!payload || !Array.isArray(payload.ruris)) {
      return { ok: false, error: "Unknown or invalid dynamically registered client_id." };
    }
    if (!payload.ruris.includes(redirectUri)) {
      return { ok: false, error: "redirect_uri does not match the registered client_id." };
    }
    return { ok: true, clientName: payload.name };
  }
  if (clientId === OAUTH_STATIC_CLIENT_ID) {
    return { ok: true, clientName: "Kodex Connected App" };
  }
  return { ok: false, error: `Unknown client_id "${clientId}". Use "${OAUTH_STATIC_CLIENT_ID}" or dynamic client registration.` };
}

export function verifyClientSecret(
  mcpAuthSecret: string,
  clientId: string,
  suppliedSecret: string | undefined,
): boolean {
  if (!suppliedSecret) return false;
  if (clientId === OAUTH_STATIC_CLIENT_ID) {
    return constantTimeEqual(suppliedSecret, deriveOAuthClientSecret(mcpAuthSecret));
  }
  if (clientId.startsWith("dyn_v1.")) {
    return constantTimeEqual(suppliedSecret, deriveDynamicClientSecret(mcpAuthSecret, clientId));
  }
  return false;
}

type AuthCodePayload = {
  v: 1;
  cid: string;
  ruri: string;
  cc?: string;
  ccm?: string;
  exp: number;
};

export function createAuthorizationCode(
  mcpAuthSecret: string,
  opts: {
    clientId: string;
    redirectUri: string;
    codeChallenge?: string;
    codeChallengeMethod?: string;
  },
): string {
  return encodeSigned<AuthCodePayload>(mcpAuthSecret, "kodex_code_v1", {
    v: 1,
    cid: opts.clientId,
    ruri: opts.redirectUri,
    ...(opts.codeChallenge ? { cc: opts.codeChallenge, ccm: opts.codeChallengeMethod ?? "S256" } : {}),
    exp: Date.now() + CODE_TTL_MS,
  });
}

export function verifyPkceS256(verifier: string, challenge: string): boolean {
  const computed = createHash("sha256").update(verifier).digest("base64url");
  return constantTimeEqual(computed, challenge);
}

type TokenPayload = {
  v: 1;
  kind: "access" | "refresh";
  cid: string;
  scope: string;
  exp: number;
};

export function mintOAuthTokens(
  mcpAuthSecret: string,
  clientId: string,
): {
  access_token: string;
  refresh_token: string;
  token_type: "Bearer";
  expires_in: number;
  scope: string;
} {
  const nowSec = Math.floor(Date.now() / 1000);
  const accessToken = encodeSigned<TokenPayload>(mcpAuthSecret, "kodex_oauth_v1", {
    v: 1,
    kind: "access",
    cid: clientId,
    scope: OAUTH_SCOPE,
    exp: nowSec + ACCESS_TTL_S,
  });
  const refreshToken = encodeSigned<TokenPayload>(mcpAuthSecret, "kodex_rt_v1", {
    v: 1,
    kind: "refresh",
    cid: clientId,
    scope: OAUTH_SCOPE,
    exp: nowSec + REFRESH_TTL_S,
  });
  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    token_type: "Bearer",
    expires_in: ACCESS_TTL_S,
    scope: OAUTH_SCOPE,
  };
}

export function exchangeAuthorizationCode(
  mcpAuthSecret: string,
  params: {
    code: string;
    clientId?: string;
    clientSecret?: string;
    redirectUri?: string;
    codeVerifier?: string;
  },
):
  | {
      ok: true;
      tokens: ReturnType<typeof mintOAuthTokens>;
    }
  | { ok: false; error: string; description: string } {
  const payload = decodeSigned<AuthCodePayload>(mcpAuthSecret, "kodex_code_v1", params.code);
  if (!payload || payload.v !== 1) {
    return { ok: false, error: "invalid_grant", description: "Invalid authorization code." };
  }
  if (Date.now() > payload.exp) {
    return { ok: false, error: "invalid_grant", description: "Authorization code has expired." };
  }
  if (params.clientId && params.clientId !== payload.cid) {
    return { ok: false, error: "invalid_grant", description: "client_id mismatch." };
  }
  if (params.redirectUri && params.redirectUri !== payload.ruri) {
    return { ok: false, error: "invalid_grant", description: "redirect_uri mismatch." };
  }

  // Verify PKCE if a challenge was bound to the authorization code.
  if (payload.cc) {
    if (!params.codeVerifier) {
      return { ok: false, error: "invalid_grant", description: "Missing code_verifier for PKCE." };
    }
    if ((payload.ccm ?? "S256").toUpperCase() !== "S256") {
      return { ok: false, error: "invalid_grant", description: "Unsupported code_challenge_method." };
    }
    if (!verifyPkceS256(params.codeVerifier, payload.cc)) {
      return { ok: false, error: "invalid_grant", description: "PKCE code_verifier verification failed." };
    }
  } else if (!verifyClientSecret(mcpAuthSecret, payload.cid, params.clientSecret)) {
    // Require client_secret whenever PKCE was not used.
    return { ok: false, error: "invalid_client", description: "Invalid client_secret." };
  }

  // If client_secret was supplied alongside PKCE, validate it too.
  if (params.clientSecret && !verifyClientSecret(mcpAuthSecret, payload.cid, params.clientSecret)) {
    return { ok: false, error: "invalid_client", description: "Invalid client_secret." };
  }

  return { ok: true, tokens: mintOAuthTokens(mcpAuthSecret, payload.cid) };
}

export function exchangeRefreshToken(
  mcpAuthSecret: string,
  params: {
    refreshToken: string;
    clientId?: string;
    clientSecret?: string;
  },
):
  | { ok: true; tokens: ReturnType<typeof mintOAuthTokens> }
  | { ok: false; error: string; description: string } {
  const payload = decodeSigned<TokenPayload>(mcpAuthSecret, "kodex_rt_v1", params.refreshToken);
  if (!payload || payload.v !== 1 || payload.kind !== "refresh") {
    return { ok: false, error: "invalid_grant", description: "Invalid refresh token." };
  }
  if (Math.floor(Date.now() / 1000) > payload.exp) {
    return { ok: false, error: "invalid_grant", description: "Refresh token has expired." };
  }
  if (params.clientId && params.clientId !== payload.cid) {
    return { ok: false, error: "invalid_grant", description: "client_id mismatch." };
  }
  if (params.clientSecret && !verifyClientSecret(mcpAuthSecret, payload.cid, params.clientSecret)) {
    return { ok: false, error: "invalid_client", description: "Invalid client_secret." };
  }
  return { ok: true, tokens: mintOAuthTokens(mcpAuthSecret, payload.cid) };
}

export function verifyOAuthAccessToken(
  mcpAuthSecret: string,
  token: string,
): { clientId: string; scopes: string[] } | null {
  const payload = decodeSigned<TokenPayload>(mcpAuthSecret, "kodex_oauth_v1", token);
  if (!payload || payload.v !== 1 || payload.kind !== "access") return null;
  if (Math.floor(Date.now() / 1000) > payload.exp) return null;
  return { clientId: payload.cid, scopes: [payload.scope || OAUTH_SCOPE] };
}
