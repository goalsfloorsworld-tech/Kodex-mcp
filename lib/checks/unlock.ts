import { createHmac, timingSafeEqual } from "node:crypto";

export const UI_COOKIE = "kodex_ui";
const HMAC_MESSAGE = "kodex-ui-v1";

/**
 * The cookie carries HMAC-SHA256(secret, "kodex-ui-v1"), never the secret.
 * Stealing the cookie unlocks the dashboard; it does not yield a token that
 * works against /api/mcp. Rotating MCP_AUTH_SECRET invalidates every cookie for
 * free, because the HMAC key changed — no session store, no revocation list.
 */
export function unlockCookieValue(secret: string): string {
  return createHmac("sha256", secret).update(HMAC_MESSAGE).digest("base64url");
}

/** Constant-time compare that does not branch on length before comparing. */
export function constantTimeEqual(supplied: string, actual: string): boolean {
  const a = Buffer.from(supplied);
  const b = Buffer.from(actual);
  const sameLength = a.length === b.length;
  // Always run a comparison so timing does not depend on the length check.
  const equal = timingSafeEqual(sameLength ? a : b, b);
  return sameLength && equal;
}

export function isUnlocked(cookieValue: string | undefined): boolean {
  const secret = process.env.MCP_AUTH_SECRET;
  if (!secret || secret.length < 32 || !cookieValue) return false;
  return constantTimeEqual(cookieValue, unlockCookieValue(secret));
}
