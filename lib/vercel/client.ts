import { env } from "@/lib/config/env";
import { ToolError } from "@/lib/mcp/errors";

const BASE = "https://api.vercel.com";
const PROJECT_CACHE_TTL_MS = 5 * 60 * 1000;

export type VercelProjectMatch = {
  id: string;
  name: string;
  repoFullName: string;
};

type ProjectMapCache = {
  token: string;
  teamId: string;
  expiresAt: number;
  byRepo: Map<string, VercelProjectMatch>;
};

let projectMapCache: ProjectMapCache | null = null;

export function vercelConfigured(): boolean {
  return Boolean(env.KODEX_VERCEL_TOKEN);
}

export function requireVercel(): string {
  const token = env.KODEX_VERCEL_TOKEN;
  if (!token) {
    throw new ToolError(
      "NOT_CONFIGURED",
      "KODEX_VERCEL_TOKEN is not set, so preview tools are unavailable.",
      "Add KODEX_VERCEL_TOKEN in this server's environment variables and redeploy. GitHub and database tools keep working without it.",
    );
  }
  return token;
}

export function invalidateVercelProjectCache(): void {
  projectMapCache = null;
}

export function __resetVercelCacheForTests(): void {
  projectMapCache = null;
}

/**
 * Every Vercel call goes through here, so `teamId` is appended exactly once and
 * in one place. Forgetting it on a team-owned project produces a 404 that reads
 * like a wrong project id and costs an hour.
 */
async function throwIfVercelError(res: Response): Promise<void> {
  if (res.status === 401) {
    throw new ToolError("NOT_CONFIGURED", "Vercel rejected the token (401).",
      "Regenerate KODEX_VERCEL_TOKEN at Vercel -> Account Settings -> Tokens.");
  }
  if (res.status === 403) {
    throw new ToolError("NOT_CONFIGURED", "Vercel returned 403 for this resource.",
      "The token has no access to this project or team. Check KODEX_VERCEL_TEAM_ID.");
  }
  if (res.status === 404) {
    throw new ToolError("NOT_FOUND", "Vercel resource not found (404).",
      "Check the Vercel project / deployment id, and set KODEX_VERCEL_TEAM_ID if the project belongs to a team.");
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
}

function buildVercelUrl(path: string, query?: Record<string, string | number | undefined>): URL {
  const url = new URL(path, BASE);
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
  }
  if (env.KODEX_VERCEL_TEAM_ID) url.searchParams.set("teamId", env.KODEX_VERCEL_TEAM_ID);
  return url;
}

export async function vercelFetch<T>(
  path: string,
  init: {
    method?: "GET" | "POST";
    body?: unknown;
    query?: Record<string, string | number | undefined>;
    deadline?: number;
  } = {},
): Promise<T> {
  const token = requireVercel();
  const url = buildVercelUrl(path, init.query);

  const deadline = init.deadline ?? Date.now() + 20_000;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), Math.max(1_000, deadline - Date.now()));

  try {
    const res = await fetch(url, {
      method: init.method ?? "GET",
      signal: ctl.signal,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });

    await throwIfVercelError(res);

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

/**
 * Bounded NDJSON stream reader for open-ended Vercel endpoints like `/runtime-logs`.
 * Aborts cleanly on `captureMs`, `maxRows`, or `maxBytes` so it never hangs serverless execution.
 */
export async function vercelStreamFetch(
  path: string,
  init: {
    query?: Record<string, string | number | undefined>;
    captureMs?: number;
    maxRows?: number;
    maxBytes?: number;
  } = {},
): Promise<{ rows: Array<Record<string, unknown>>; truncated: boolean; timedOut: boolean }> {
  const token = requireVercel();
  const url = buildVercelUrl(path, init.query);
  const captureMs = Math.min(10_000, Math.max(100, init.captureMs ?? 3_000));
  const maxRows = Math.min(500, Math.max(1, init.maxRows ?? 100));
  const maxBytes = Math.min(2_097_152, Math.max(4_096, init.maxBytes ?? 524_288));

  const ctl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctl.abort();
  }, captureMs);

  const rows: Array<Record<string, unknown>> = [];
  let truncated = false;
  let bytesRead = 0;

  try {
    const res = await fetch(url, {
      method: "GET",
      signal: ctl.signal,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/stream+json, application/x-ndjson, application/json",
      },
    });

    await throwIfVercelError(res);

    const pushLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          rows.push(parsed as Record<string, unknown>);
        }
      } catch {
        // Ignore malformed or partial NDJSON lines on stream cutoff.
      }
    };

    if (!res.body) {
      const text = await res.text();
      for (const line of text.split(/\r?\n/)) {
        pushLine(line);
        if (rows.length >= maxRows) {
          truncated = true;
          break;
        }
      }
      return { rows, truncated, timedOut };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: false });
    let buffer = "";

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          bytesRead += value.byteLength;
          buffer += decoder.decode(value, { stream: true });

          let nlIdx = buffer.indexOf("\n");
          while (nlIdx !== -1) {
            const line = buffer.slice(0, nlIdx);
            buffer = buffer.slice(nlIdx + 1);
            pushLine(line);
            if (rows.length >= maxRows) {
              truncated = true;
              ctl.abort();
              break;
            }
            nlIdx = buffer.indexOf("\n");
          }

          if (rows.length >= maxRows) break;
          if (bytesRead >= maxBytes) {
            truncated = true;
            ctl.abort();
            break;
          }
        }
      }
    } catch (e) {
      // Expected AbortError when captureMs timer, maxRows, or maxBytes stops the stream.
      const isAbort = ctl.signal.aborted || (e instanceof Error && e.name === "AbortError");
      if (!isAbort) throw e;
    } finally {
      await reader.cancel().catch(() => undefined);
    }

    // Only parse a complete trailing line if the stream finished naturally (not aborted mid-chunk).
    if (!ctl.signal.aborted && buffer.trim() && rows.length < maxRows) {
      pushLine(buffer);
    }

    return { rows, truncated, timedOut };
  } catch (e) {
    if (timedOut || (ctl.signal.aborted && rows.length >= 0)) {
      return { rows, truncated, timedOut: true };
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

type RawVercelProject = {
  id?: string;
  name?: string;
  link?: { type?: string; org?: string; repo?: string; repoId?: number | string };
};

export function extractLinkedRepoFullName(link: RawVercelProject["link"]): string | null {
  if (!link || !link.repo) return null;
  if (link.repo.includes("/")) return link.repo;
  if (link.org) return `${link.org}/${link.repo}`;
  return null;
}

/**
 * Fetch and cache (5 min) the lowercase `owner/repo -> VercelProjectMatch` map
 * from `GET /v9/projects?limit=100`.
 */
export async function getVercelRepoProjectMap(
  deadline?: number,
): Promise<Map<string, VercelProjectMatch>> {
  const token = requireVercel();
  const teamId = env.KODEX_VERCEL_TEAM_ID ?? "";
  const now = Date.now();

  if (
    projectMapCache &&
    projectMapCache.token === token &&
    projectMapCache.teamId === teamId &&
    projectMapCache.expiresAt > now
  ) {
    return projectMapCache.byRepo;
  }

  const res = await vercelFetch<{ projects?: RawVercelProject[] }>("/v9/projects", {
    query: { limit: 100 },
    deadline,
  });

  const byRepo = new Map<string, VercelProjectMatch>();
  for (const p of res.projects ?? []) {
    if (!p.id || !p.name) continue;
    const linked = extractLinkedRepoFullName(p.link);
    if (!linked) continue;
    byRepo.set(linked.toLowerCase(), {
      id: p.id,
      name: p.name,
      repoFullName: linked,
    });
  }

  projectMapCache = {
    token,
    teamId,
    expiresAt: now + PROJECT_CACHE_TTL_MS,
    byRepo,
  };
  return byRepo;
}

/**
 * Resolve the Vercel project ID for a GitHub repo (`owner/name`):
 *   1. Explicit `explicitProjectId`
 *   2. Auto-matched linked project from `/v9/projects` (case-insensitive)
 *   3. Optional `KODEX_VERCEL_PROJECT_ID` env fallback
 */
export async function resolveVercelProjectId(
  repo: string,
  explicitProjectId?: string,
  deadline?: number,
): Promise<string> {
  if (explicitProjectId?.trim()) return explicitProjectId.trim();

  if (repo.trim()) {
    const map = await getVercelRepoProjectMap(deadline);
    const match = map.get(repo.trim().toLowerCase());
    if (match) return match.id;
  }

  if (env.KODEX_VERCEL_PROJECT_ID) return env.KODEX_VERCEL_PROJECT_ID;

  throw new ToolError(
    "NOT_FOUND",
    `No Vercel project is linked to "${repo}".`,
    `Connect "${repo}" to a Vercel project in Vercel (or call create_repo with link_vercel: true, or set KODEX_VERCEL_PROJECT_ID as a fallback).`,
  );
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
  });
}
