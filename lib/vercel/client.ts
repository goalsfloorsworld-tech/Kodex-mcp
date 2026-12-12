import { env } from "@/lib/config/env";
import { ToolError } from "@/lib/mcp/errors";

const BASE = "https://api.vercel.com";

export function vercelConfigured(): boolean {
  return Boolean(env.VERCEL_TOKEN);
}

export function requireVercel(): string {
  const token = env.VERCEL_TOKEN;
  if (!token) {
    throw new ToolError(
      "NOT_CONFIGURED",
      "VERCEL_TOKEN is not set, so preview tools are unavailable.",
      "Add VERCEL_TOKEN and VERCEL_PROJECT_ID in this server's environment variables and redeploy. GitHub and database tools keep working without them.",
    );
  }
  return token;
}

export function requireProjectId(): string {
  const id = env.VERCEL_PROJECT_ID;
  if (!id) {
    throw new ToolError(
      "NOT_CONFIGURED",
      "VERCEL_PROJECT_ID is not set.",
      "Find it at Vercel -> your app's project -> Settings -> General -> Project ID.",
    );
  }
  return id;
}

/**
 * Every Vercel call goes through here, so `teamId` is appended exactly once and
 * in one place. Forgetting it on a team-owned project produces a 404 that reads
 * like a wrong project id and costs an hour.
 */
export async function vercelFetch<T>(
  path: string,
  init: { query?: Record<string, string | number | undefined>; deadline?: number } = {},
): Promise<T> {
  const token = requireVercel();
  const url = new URL(path, BASE);

  for (const [k, v] of Object.entries(init.query ?? {})) {
    if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
  }
  if (env.VERCEL_TEAM_ID) url.searchParams.set("teamId", env.VERCEL_TEAM_ID);

  const deadline = init.deadline ?? Date.now() + 20_000;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), Math.max(1_000, deadline - Date.now()));

  try {
    const res = await fetch(url, {
      signal: ctl.signal,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    });

    if (res.status === 401) {
      throw new ToolError("NOT_CONFIGURED", "Vercel rejected the token (401).",
        "Regenerate VERCEL_TOKEN at Vercel -> Account Settings -> Tokens.");
    }
    if (res.status === 403) {
      throw new ToolError("NOT_CONFIGURED", "Vercel returned 403 for this resource.",
        "The token has no access to this project or team. Check VERCEL_TEAM_ID.");
    }
    if (res.status === 404) {
      throw new ToolError("NOT_FOUND", "Vercel resource not found (404).",
        "Check VERCEL_PROJECT_ID, and set VERCEL_TEAM_ID if the project belongs to a team.");
    }
    if (res.status === 429) {
      const retry = res.headers.get("retry-after") ?? "60";
      throw new ToolError("RATE_LIMITED", "Vercel rate limit reached.", `Retry after ${retry}s.`);
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new ToolError("UPSTREAM_ERROR", `Vercel ${res.status}: ${body.slice(0, 400)}`,
        "Transient; retry once.");
    }

    const text = await res.text();
    if (!text) return {} as T;
    // The events endpoint can answer application/stream+json (NDJSON).
    const ct = res.headers.get("content-type") ?? "";
    if (ct.includes("stream+json") || (text.startsWith("{") && text.includes("}\n{"))) {
      const rows = text.split("\n").map((l) => l.trim()).filter(Boolean)
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter((v) => v !== null);
      return rows as unknown as T;
    }
    return JSON.parse(text) as T;
  } finally {
    clearTimeout(timer);
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
  });
}
