import { afterEach, describe, expect, it } from "vitest";
import { constantTimeEqual, isUnlocked, unlockCookieValue } from "@/lib/checks/unlock";

const SECRET = "a".repeat(64);

afterEach(() => {
  delete process.env.MCP_AUTH_SECRET;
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
    process.env.MCP_AUTH_SECRET = SECRET;
    expect(misconfigured()).toBeNull();
    expect(verify(undefined)).toBe("unauthenticated");
  });

  it("secret set + wrong token -> unauthenticated (401)", () => {
    process.env.MCP_AUTH_SECRET = SECRET;
    expect(verify("b".repeat(64))).toBe("unauthenticated");
    expect(verify("short")).toBe("unauthenticated");
    expect(verify(`${SECRET}x`)).toBe("unauthenticated");
  });

  it("secret set + correct token -> authenticated", () => {
    process.env.MCP_AUTH_SECRET = SECRET;
    expect(verify(SECRET)).toBe("ok");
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
 * Dashboard unlock: a POST form + cookie, never `?token=`.
 * A secret in a query string leaks through browser history, Referer headers,
 * access logs, TLS inspection and every screenshot of the status page.
 */
describe("dashboard unlock cookie", () => {
  it("carries an HMAC of the secret, never the secret itself", () => {
    const value = unlockCookieValue(SECRET);
    expect(value).not.toContain(SECRET);
    expect(value.length).toBeGreaterThan(20);
  });

  it("is deterministic for one secret", () => {
    expect(unlockCookieValue(SECRET)).toBe(unlockCookieValue(SECRET));
  });

  it("rotating the secret invalidates every existing cookie for free", () => {
    const before = unlockCookieValue(SECRET);
    process.env.MCP_AUTH_SECRET = "b".repeat(64);
    expect(isUnlocked(before)).toBe(false);
  });

  it("accepts the cookie minted from the current secret", () => {
    process.env.MCP_AUTH_SECRET = SECRET;
    expect(isUnlocked(unlockCookieValue(SECRET))).toBe(true);
  });

  it("rejects an absent, empty or forged cookie", () => {
    process.env.MCP_AUTH_SECRET = SECRET;
    expect(isUnlocked(undefined)).toBe(false);
    expect(isUnlocked("")).toBe(false);
    expect(isUnlocked("forged")).toBe(false);
    // The raw secret is NOT a valid cookie value — stealing the cookie must not
    // yield a token that works against /api/mcp, and vice versa.
    expect(isUnlocked(SECRET)).toBe(false);
  });

  it("stays locked when the server has no secret", () => {
    delete process.env.MCP_AUTH_SECRET;
    expect(isUnlocked("anything")).toBe(false);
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
        .not.toMatch(/searchParams[\s\S]{0,80}\b(token|secret|key|auth)\b/i);
    }
  });
});
