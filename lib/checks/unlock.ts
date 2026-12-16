import { createHmac, timingSafeEqual } from "node:crypto";
import { MIN_DASHBOARD_PASSWORD_LEN } from "@/lib/config/runtime";

export const UI_COOKIE = "kodex_ui";
const HMAC_MESSAGE = "kodex-dashboard-v1";

/**
 * The dashboard session cookie carries HMAC-SHA256(DASHBOARD_PASSWORD, "kodex-dashboard-v1"),
 * never the password itself and never derived from MCP_AUTH_SECRET.
 *
 * Rotating DASHBOARD_PASSWORD invalidates every existing cookie for free,
 * because the HMAC key changes — no session store, no revocation list.
 * Stealing this cookie never grants access to /api/mcp.
 */
export function unlockCookieValue(dashboardPassword: string): string {
  return createHmac("sha256", dashboardPassword).update(HMAC_MESSAGE).digest("base64url");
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

export function isDashboardConfigured(): boolean {
  const password = process.env.DASHBOARD_PASSWORD;
  return Boolean(password && password.length >= MIN_DASHBOARD_PASSWORD_LEN);
}

/** Fail-closed: returns false when DASHBOARD_PASSWORD is unset, too short, or mismatched. */
export function isUnlocked(cookieValue: string | undefined): boolean {
  const password = process.env.DASHBOARD_PASSWORD;
  if (!password || password.length < MIN_DASHBOARD_PASSWORD_LEN || !cookieValue) return false;
  return constantTimeEqual(cookieValue, unlockCookieValue(password));
}
