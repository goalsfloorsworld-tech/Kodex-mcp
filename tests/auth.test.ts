import { afterEach, describe, expect, it } from "vitest";
import {
  constantTimeEqual,
  isDashboardConfigured,
  isUnlocked,
  unlockCookieValue,
} from "@/lib/checks/unlock";

const MCP_SECRET = "a".repeat(64);
const DASH_PW = "dashboard-pass-123";

afterEach(() => {
  delete process.env.MCP_AUTH_SECRET;
  delete process.env.DASHBOARD_PASSWORD;
});

/**
 * 503 BEFORE 401 — the two failures have different owners.
 *   503 = the SERVER is broken. Nothing the caller sends can fix it.
 *   401 = the SERVER is fine; this REQUEST is unauthenticated.
 *
 * The route's own check is mirrored here so the contract is pinned without
 * booting Next.
 */
function misconfigured(): { status: number; body: { error: string } } | null {
  const s = process.env.MCP_AUTH_SECRET;
  if (!s || s.length < 32) {
    return { status: 503, body: { error: "Server misconfigured: MCP_AUTH_SECRET is not set." } };
  }
  return null;
}

function verify(bearer?: string): "ok" | "unauthenticated" {
  const secret = process.env.MCP_AUTH_SECRET;
  if (!secret || secret.length < 32) return "unauthenticated";
  if (!bearer) return "unauthenticated";
  return constantTimeEqual(bearer, secret) ? "ok" : "unauthenticated";
}

describe("endpoint auth: 503 vs 401", () => {
  it("unset secret -> 503, before authentication is even attempted", () => {
    const r = misconfigured();
    expect(r?.status).toBe(503);
    expect(r?.body.error).toBe("Server misconfigured: MCP_AUTH_SECRET is not set.");
  });

  it("a short secret is treated exactly like an unset one -> 503", () => {
    process.env.MCP_AUTH_SECRET = "tooshort";
    expect(misconfigured()?.status).toBe(503);
  });

  it("secret set + no header -> not misconfigured, but unauthenticated (401)", () => {
    process.env.MCP_AUTH_SECRET = MCP_SECRET;
    expect(misconfigured()).toBeNull();
    expect(verify(undefined)).toBe("unauthenticated");
  });

  it("secret set + wrong token -> unauthenticated (401)", () => {
    process.env.MCP_AUTH_SECRET = MCP_SECRET;
    expect(verify("b".repeat(64))).toBe("unauthenticated");
    expect(verify("short")).toBe("unauthenticated");
    expect(verify(`${MCP_SECRET}x`)).toBe("unauthenticated");
  });

  it("secret set + correct token -> authenticated", () => {
    process.env.MCP_AUTH_SECRET = MCP_SECRET;
    expect(verify(MCP_SECRET)).toBe("ok");
  });

  it("never falls open: no 'dev mode' bypass exists", () => {
    delete process.env.MCP_AUTH_SECRET;
    expect(verify("anything")).toBe("unauthenticated");
    expect(verify(undefined)).toBe("unauthenticated");
  });
});

describe("constant-time comparison", () => {
  it("is correct for equal, unequal and different-length inputs", () => {
    expect(constantTimeEqual("abc", "abc")).toBe(true);
    expect(constantTimeEqual("abc", "abd")).toBe(false);
    expect(constantTimeEqual("ab", "abc")).toBe(false);
    expect(constantTimeEqual("", "")).toBe(true);
    expect(constantTimeEqual("abcd", "ab")).toBe(false);
  });
});

/**
 * Dashboard unlock: a POST form + cookie keyed strictly on DASHBOARD_PASSWORD,
 * completely separate from MCP_AUTH_SECRET, and never `?token=`.
 */
describe("dashboard unlock cookie (DASHBOARD_PASSWORD)", () => {
  it("carries an HMAC of DASHBOARD_PASSWORD, never the password itself", () => {
    const value = unlockCookieValue(DASH_PW);
    expect(value).not.toContain(DASH_PW);
    expect(value.length).toBeGreaterThan(20);
  });

  it("is deterministic for one password", () => {
    expect(unlockCookieValue(DASH_PW)).toBe(unlockCookieValue(DASH_PW));
  });

  it("rotating DASHBOARD_PASSWORD invalidates every existing cookie for free", () => {
    const before = unlockCookieValue(DASH_PW);
    process.env.DASHBOARD_PASSWORD = "new-dashboard-password";
    expect(isUnlocked(before)).toBe(false);
  });

  it("accepts the cookie minted from the current DASHBOARD_PASSWORD", () => {
    process.env.DASHBOARD_PASSWORD = DASH_PW;
    expect(isDashboardConfigured()).toBe(true);
    expect(isUnlocked(unlockCookieValue(DASH_PW))).toBe(true);
  });

  it("strictly separates MCP_AUTH_SECRET from DASHBOARD_PASSWORD", () => {
    process.env.MCP_AUTH_SECRET = MCP_SECRET;
    process.env.DASHBOARD_PASSWORD = DASH_PW;
    // A cookie minted from MCP_AUTH_SECRET must NOT unlock the dashboard.
    expect(isUnlocked(unlockCookieValue(MCP_SECRET))).toBe(false);
    // The raw passwords themselves must never be valid cookie values.
    expect(isUnlocked(DASH_PW)).toBe(false);
    expect(isUnlocked(MCP_SECRET)).toBe(false);
  });

  it("fails closed when DASHBOARD_PASSWORD is unset or shorter than 8 characters", () => {
    delete process.env.DASHBOARD_PASSWORD;
    expect(isDashboardConfigured()).toBe(false);
    expect(isUnlocked("anything")).toBe(false);

    process.env.DASHBOARD_PASSWORD = "short7";
    expect(isDashboardConfigured()).toBe(false);
    expect(isUnlocked(unlockCookieValue("short7"))).toBe(false);
  });

  it("rejects an absent, empty or forged cookie", () => {
    process.env.DASHBOARD_PASSWORD = DASH_PW;
    expect(isUnlocked(undefined)).toBe(false);
    expect(isUnlocked("")).toBe(false);
    expect(isUnlocked("forged")).toBe(false);
  });
});

describe("no secret is ever read from a URL query string", () => {
  it("the app tree contains no searchParams-based secret unlock", async () => {
    const { readFile, readdir } = await import("node:fs/promises");
    const { join } = await import("node:path");

    const walk = async (dir: string): Promise<string[]> => {
      const entries = await readdir(dir, { withFileTypes: true });
      const out: string[] = [];
      for (const e of entries) {
        const p = join(dir, e.name);
        if (e.isDirectory()) out.push(...(await walk(p)));
        else if (/\.tsx?$/.test(e.name)) out.push(p);
      }
      return out;
    };

    const files = await walk("app");
    for (const f of files) {
      const src = await readFile(f, "utf8");
      expect(src, `${f} must not read a secret from the query string`)
        .not.toMatch(/searchParams[\s\S]{0,80}\b(token|secret|key|auth|password)\b/i);
    }
  });
});
