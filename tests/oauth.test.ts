import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  OAUTH_STATIC_CLIENT_ID,
  createAuthorizationCode,
  deriveOAuthClientSecret,
  exchangeAuthorizationCode,
  exchangeRefreshToken,
  isValidRedirectUri,
  registerDynamicClient,
  verifyClientRedirect,
  verifyOAuthAccessToken,
} from "@/lib/auth/oauth";

const SECRET = "a".repeat(64);
const OTHER_SECRET = "b".repeat(64);

function pkcePair(verifier = "my-secret-code-verifier-string-1234567890") {
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

describe("stateless OAuth 2.0 flow", () => {
  it("validates redirect URIs (https or localhost only)", () => {
    expect(isValidRedirectUri("https://vertexaisearch.cloud.google.com/oauth-redirect")).toBe(true);
    expect(isValidRedirectUri("https://gemini.google.com/oauth/callback")).toBe(true);
    expect(isValidRedirectUri("http://localhost:8080/callback")).toBe(true);
    expect(isValidRedirectUri("http://127.0.0.1:3001/cb")).toBe(true);
    expect(isValidRedirectUri("http://example.com/callback")).toBe(false);
    expect(isValidRedirectUri("javascript:alert(1)")).toBe(false);
  });

  it("completes static client (kodex-mcp) code + PKCE + refresh flow", () => {
    const clientSecret = deriveOAuthClientSecret(SECRET);
    expect(clientSecret.startsWith("kodex_cs_")).toBe(true);

    const redirectUri = "https://vertexaisearch.cloud.google.com/oauth-redirect";
    expect(verifyClientRedirect(SECRET, OAUTH_STATIC_CLIENT_ID, redirectUri).ok).toBe(true);

    const { verifier, challenge } = pkcePair();
    const code = createAuthorizationCode(SECRET, {
      clientId: OAUTH_STATIC_CLIENT_ID,
      redirectUri,
      codeChallenge: challenge,
      codeChallengeMethod: "S256",
    });

    const exchanged = exchangeAuthorizationCode(SECRET, {
      code,
      clientId: OAUTH_STATIC_CLIENT_ID,
      clientSecret,
      redirectUri,
      codeVerifier: verifier,
    });
    expect(exchanged.ok).toBe(true);
    if (!exchanged.ok) return;

    const verified = verifyOAuthAccessToken(SECRET, exchanged.tokens.access_token);
    expect(verified).toEqual({ clientId: OAUTH_STATIC_CLIENT_ID, scopes: ["kodex:all"] });

    // Refresh token cannot be used as an access token directly.
    expect(verifyOAuthAccessToken(SECRET, exchanged.tokens.refresh_token)).toBeNull();

    // Refresh token rotates cleanly.
    const refreshed = exchangeRefreshToken(SECRET, {
      refreshToken: exchanged.tokens.refresh_token,
      clientId: OAUTH_STATIC_CLIENT_ID,
      clientSecret,
    });
    expect(refreshed.ok).toBe(true);
    if (refreshed.ok) {
      expect(verifyOAuthAccessToken(SECRET, refreshed.tokens.access_token)?.clientId).toBe(
        OAUTH_STATIC_CLIENT_ID,
      );
    }
  });

  it("rejects bad PKCE verifier, wrong client_secret, or mismatched redirect_uri", () => {
    const clientSecret = deriveOAuthClientSecret(SECRET);
    const redirectUri = "https://gemini.google.com/cb";
    const { challenge } = pkcePair("correct-verifier-1234567890");
    const code = createAuthorizationCode(SECRET, {
      clientId: OAUTH_STATIC_CLIENT_ID,
      redirectUri,
      codeChallenge: challenge,
      codeChallengeMethod: "S256",
    });

    expect(
      exchangeAuthorizationCode(SECRET, {
        code,
        clientId: OAUTH_STATIC_CLIENT_ID,
        clientSecret,
        redirectUri,
        codeVerifier: "wrong-verifier",
      }).ok,
    ).toBe(false);

    expect(
      exchangeAuthorizationCode(SECRET, {
        code,
        clientId: OAUTH_STATIC_CLIENT_ID,
        clientSecret: "wrong-secret",
        redirectUri,
        codeVerifier: "correct-verifier-1234567890",
      }).ok,
    ).toBe(false);

    expect(
      exchangeAuthorizationCode(SECRET, {
        code,
        clientId: OAUTH_STATIC_CLIENT_ID,
        clientSecret,
        redirectUri: "https://evil.example/cb",
        codeVerifier: "correct-verifier-1234567890",
      }).ok,
    ).toBe(false);
  });

  it("supports stateless RFC 7591 Dynamic Client Registration", () => {
    const redirectUri = "https://claude.ai/api/mcp/auth_callback";
    const reg = registerDynamicClient(SECRET, {
      client_name: "Claude Web",
      redirect_uris: [redirectUri],
    });
    expect(reg.client_id.startsWith("dyn_v1.")).toBe(true);
    expect(reg.client_secret?.startsWith("kodex_dcs_")).toBe(true);

    expect(verifyClientRedirect(SECRET, reg.client_id, redirectUri).ok).toBe(true);
    expect(verifyClientRedirect(SECRET, reg.client_id, "https://other.example/cb").ok).toBe(false);

    const { verifier, challenge } = pkcePair();
    const code = createAuthorizationCode(SECRET, {
      clientId: reg.client_id,
      redirectUri,
      codeChallenge: challenge,
      codeChallengeMethod: "S256",
    });
    const exchanged = exchangeAuthorizationCode(SECRET, {
      code,
      clientId: reg.client_id,
      clientSecret: reg.client_secret,
      redirectUri,
      codeVerifier: verifier,
    });
    expect(exchanged.ok).toBe(true);
  });

  it("rotating MCP_AUTH_SECRET revokes all OAuth client secrets, codes, and tokens", () => {
    const clientSecret = deriveOAuthClientSecret(SECRET);
    const redirectUri = "https://gemini.google.com/cb";
    const { verifier, challenge } = pkcePair();
    const code = createAuthorizationCode(SECRET, {
      clientId: OAUTH_STATIC_CLIENT_ID,
      redirectUri,
      codeChallenge: challenge,
    });
    const exchanged = exchangeAuthorizationCode(SECRET, {
      code,
      clientId: OAUTH_STATIC_CLIENT_ID,
      clientSecret,
      redirectUri,
      codeVerifier: verifier,
    });
    expect(exchanged.ok).toBe(true);
    if (!exchanged.ok) return;

    expect(deriveOAuthClientSecret(OTHER_SECRET)).not.toBe(clientSecret);
    expect(verifyOAuthAccessToken(OTHER_SECRET, exchanged.tokens.access_token)).toBeNull();
    expect(
      exchangeRefreshToken(OTHER_SECRET, {
        refreshToken: exchanged.tokens.refresh_token,
      }).ok,
    ).toBe(false);
  });
});
