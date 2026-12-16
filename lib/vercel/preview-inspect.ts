import { env } from "@/lib/config/env";
import { pMap } from "@/lib/github/client";
import { redactString } from "@/lib/guards/redact";
import { ToolError } from "@/lib/mcp/errors";
import { findDeployment, getDeployment, resolveProjectForCall, type VercelDeployment } from "@/lib/vercel/deployments";

const MAX_ROUTES = 8;
const ROUTE_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 65_536; // 64 KB cap for error-marker detection

const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

const ERROR_MARKERS: Array<{ label: string; re: RegExp }> = [
  { label: "FUNCTION_INVOCATION_FAILED", re: /FUNCTION_INVOCATION_FAILED/ },
  { label: "__next_error__", re: /__next_error__/ },
  {
    label: "Next.js client-side exception",
    re: /Application error:\s*a client-side exception/i,
  },
  { label: "NEXT_NOT_FOUND", re: /NEXT_NOT_FOUND/ },
  { label: "Next.js error Digest", re: /\bDigest:\s*[0-9a-zA-Z_-]+/ },
];

export type InspectPreviewUrlArgs = {
  repo?: string;
  deployment_id?: string;
  commit_sha?: string;
  branch?: string;
  routes?: string[];
  method?: "GET" | "HEAD";
};

export type RouteCheckResult = {
  route: string;
  status: number;
  ok: boolean;
  duration_ms: number;
  redirect_to?: string;
  error_detected?: string;
  excerpt?: string;
  protection_blocked?: boolean;
};

/**
 * Strict SSRF hostname validator for deployment.url.
 * Allows clean `.vercel.app` or verified non-IP public domains without ports, paths, or credentials.
 */
export function validatePreviewHostname(rawUrl: string | null | undefined): string {
  const host = (rawUrl ?? "").trim().toLowerCase();
  if (!host) {
    throw new ToolError("NOT_FOUND", "Deployment has no live preview URL yet.");
  }
  if (/[\s/@:\\?#[\]]/.test(host)) {
    throw new ToolError("VALIDATION", `Rejected unsafe preview host "${host}" (SSRF protection).`);
  }
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    IPV4_RE.test(host) ||
    !HOSTNAME_RE.test(host)
  ) {
    throw new ToolError("VALIDATION", `Rejected non-public or IP preview host "${host}" (SSRF protection).`);
  }
  return host;
}

export function validatePreviewRoutes(routes: readonly string[] | undefined, host: string): string[] {
  const rawList = routes && routes.length > 0 ? routes : ["/"];
  if (rawList.length > MAX_ROUTES) {
    throw new ToolError("VALIDATION", `Too many routes (${rawList.length}; max ${MAX_ROUTES}).`);
  }

  const expectedOrigin = `https://${host}`;
  return rawList.map((route) => {
    if (typeof route !== "string" || !route.startsWith("/")) {
      throw new ToolError(
        "VALIDATION",
        `Invalid route "${String(route)}": every route must start with "/".`,
      );
    }
    if (route.startsWith("//") || route.startsWith("/\\") || /[\r\n\0]/.test(route) || route.includes("://")) {
      throw new ToolError(
        "VALIDATION",
        `Invalid route "${route}": protocol-relative paths, schemes, and control characters are rejected.`,
      );
    }
    let parsed: URL;
    try {
      parsed = new URL(route, expectedOrigin);
    } catch {
      throw new ToolError("VALIDATION", `Malformed route "${route}".`);
    }
    if (parsed.origin !== expectedOrigin) {
      throw new ToolError("VALIDATION", `Route "${route}" resolved outside verified preview origin.`);
    }
    return parsed.pathname + parsed.search;
  });
}

async function readHeadText(res: Response): Promise<string> {
  if (!res.body) {
    const text = await res.text().catch(() => "");
    return text.slice(0, MAX_BODY_BYTES);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let bytes = 0;
  let out = "";
  try {
    while (bytes < MAX_BODY_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        const remaining = MAX_BODY_BYTES - bytes;
        const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
        bytes += slice.byteLength;
        out += decoder.decode(slice, { stream: true });
      }
    }
    out += decoder.decode();
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return out;
}

function detectBodyError(bodyText: string): { marker: string; excerpt: string } | null {
  for (const m of ERROR_MARKERS) {
    const match = m.re.exec(bodyText);
    if (match) {
      const start = Math.max(0, match.index - 80);
      const end = Math.min(bodyText.length, match.index + 240);
      const snippet = redactString(bodyText.slice(start, end).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
      return { marker: m.label, excerpt: snippet.slice(0, 300) };
    }
  }
  return null;
}

function depIdOf(d: VercelDeployment): string | undefined {
  return d.uid ?? d.id;
}

export async function inspectPreviewUrl(args: InspectPreviewUrlArgs): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 25_000;
  const method = args.method ?? "GET";

  const projectId = await resolveProjectForCall({ repo: args.repo }, deadline);

  let dep: VercelDeployment | null = null;
  if (args.deployment_id?.trim()) {
    dep = await getDeployment(args.deployment_id.trim(), deadline);
    if (!dep.projectId || dep.projectId !== projectId) {
      throw new ToolError(
        "VALIDATION",
        `Deployment "${args.deployment_id}" does not belong to resolved Vercel project "${projectId}" (SSRF protection).`,
        "Pass matching repo and deployment_id, or omit deployment_id to auto-resolve.",
      );
    }
  } else {
    const { chosen, supersededReady } = await findDeployment({
      projectId,
      commit_sha: args.commit_sha,
      branch: args.branch,
      deadline,
    });
    dep = supersededReady ?? chosen;
    if (!dep) {
      throw new ToolError(
        "NOT_FOUND",
        "No matching Vercel deployment found for this repo/branch/commit.",
        "Call get_preview_deployment first or pass deployment_id.",
      );
    }
    if (dep.projectId && dep.projectId !== projectId) {
      throw new ToolError(
        "VALIDATION",
        `Deployment project "${dep.projectId}" does not match expected project "${projectId}" (SSRF protection).`,
      );
    }
  }

  const host = validatePreviewHostname(dep.url);
  const routes = validatePreviewRoutes(args.routes, host);
  const bypass = env.KODEX_VERCEL_PROTECTION_BYPASS;

  const headers: Record<string, string> = {
    Accept: "text/html,application/json;q=0.9,*/*;q=0.8",
  };
  if (bypass) {
    headers["x-vercel-protection-bypass"] = bypass;
  }

  const settled = await pMap(
    routes,
    async (route): Promise<RouteCheckResult> => {
      const targetUrl = `https://${host}${route}`;
      const started = Date.now();
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), ROUTE_TIMEOUT_MS);

      try {
        const res = await fetch(targetUrl, {
          method,
          headers,
          redirect: "manual",
          signal: ctl.signal,
        });
        const duration_ms = Date.now() - started;
        const location = res.headers.get("location");
        const isSsoRedirect = Boolean(location && location.includes("vercel.com/sso-api"));

        let error_detected: string | undefined;
        let excerpt: string | undefined;

        if (method === "GET" && (res.status < 300 || res.status >= 400)) {
          const text = await readHeadText(res);
          const detected = detectBodyError(text);
          if (detected) {
            error_detected = detected.marker;
            excerpt = detected.excerpt;
          } else if (res.status >= 500 && text.trim()) {
            excerpt = redactString(text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()).slice(0, 300);
          }
        }

        if (!error_detected && res.status >= 500) {
          error_detected = `HTTP ${res.status}`;
        }

        const protectionBlocked = res.status === 401 || isSsoRedirect;
        const routeOk = res.status >= 200 && res.status < 400 && !error_detected && !isSsoRedirect;

        return {
          route,
          status: res.status,
          ok: routeOk,
          duration_ms,
          ...(location ? { redirect_to: redactString(location) } : {}),
          ...(error_detected ? { error_detected } : {}),
          ...(excerpt ? { excerpt } : {}),
          ...(protectionBlocked ? { protection_blocked: true } : {}),
        };
      } catch (e) {
        const duration_ms = Date.now() - started;
        const msg = e instanceof Error ? e.message : String(e);
        return {
          route,
          status: 0,
          ok: false,
          duration_ms,
          error_detected: ctl.signal.aborted ? `Timeout after ${ROUTE_TIMEOUT_MS}ms` : redactString(msg).slice(0, 200),
        };
      } finally {
        clearTimeout(timer);
      }
    },
    4,
  );

  const results: RouteCheckResult[] = settled.map((s, idx) =>
    s.status === "fulfilled"
      ? s.value
      : {
          route: routes[idx] ?? "/",
          status: 0,
          ok: false,
          duration_ms: 0,
          error_detected: redactString(String(s.reason)).slice(0, 200),
        },
  );

  const allOk = results.every((r) => r.ok);
  const anyProtectionBlocked = results.some((r) => r.protection_blocked);

  return {
    project_id: projectId,
    deployment_id: depIdOf(dep) ?? null,
    preview_url: `https://${host}`,
    state: dep.readyState ?? dep.state ?? null,
    method,
    all_ok: allOk,
    results,
    ...(anyProtectionBlocked && !bypass
      ? {
          hint: "Preview returned Vercel Authentication/SSO protection. Set KODEX_VERCEL_PROTECTION_BYPASS in env to inspect protected previews.",
        }
      : {}),
  };
}
