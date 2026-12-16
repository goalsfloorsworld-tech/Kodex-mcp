import { LIMITS } from "@/lib/config/constants";
import { env } from "@/lib/config/env";
import { redactString } from "@/lib/guards/redact";
import { ToolError } from "@/lib/mcp/errors";
import { vercelStreamFetch } from "@/lib/vercel/client";
import { findDeployment, getDeployment, resolveProjectForCall, type VercelDeployment } from "@/lib/vercel/deployments";
import { stripAnsi } from "@/lib/vercel/logs";

const HOBBY_PLAN_NOTE =
  "Vercel Hobby retains runtime logs for ~1 hour and captures live stream invocations. If empty, call inspect_preview_url to hit the route first, then re-run get_runtime_logs.";

export type GetRuntimeLogsArgs = {
  repo?: string;
  deployment_id?: string;
  commit_sha?: string;
  branch?: string;
  level?: "error" | "all";
  since_minutes?: number;
  path_filter?: string;
  max_entries?: number;
  /** Optional internal override for tests. */
  capture_ms?: number;
};

type ParsedRuntimeEntry = {
  timestamp_ms: number | null;
  level: string;
  message: string;
  path?: string;
  method?: string;
  status_code?: number;
  source?: string;
};

export type RuntimeLogEntry = {
  timestamp: string | null;
  level: string;
  message: string;
  count: number;
  path?: string;
  method?: string;
  status_code?: number;
  source?: string;
};

function depIdOf(d: VercelDeployment): string | undefined {
  return d.uid ?? d.id;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function asNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function normaliseEntry(raw: Record<string, unknown>): ParsedRuntimeEntry {
  const proxy = asRecord(raw.proxy);

  const rawTs = asNumber(raw.timestampInMs) ?? asNumber(raw.timestamp) ?? asNumber(raw.created);
  const timestamp_ms = rawTs === undefined ? null : rawTs < 1e12 ? rawTs * 1000 : rawTs;

  const status_code =
    asNumber(raw.responseStatusCode) ?? asNumber(raw.statusCode) ?? asNumber(proxy?.statusCode);
  const path = asString(raw.requestPath) ?? asString(raw.path) ?? asString(proxy?.path);
  const method = asString(raw.requestMethod) ?? asString(raw.method) ?? asString(proxy?.method);
  const source = asString(raw.source) ?? asString(raw.type);

  const rawLevel = asString(raw.level)?.toLowerCase();
  const rawType = asString(raw.type)?.toLowerCase();
  let level = rawLevel ?? "info";
  if (!rawLevel) {
    if (rawType === "stderr" || rawType === "fatal") level = "error";
    else if (status_code !== undefined && status_code >= 500) level = "error";
    else if (status_code !== undefined && status_code >= 400) level = "warning";
  }

  const rawMessage = asString(raw.message) ?? asString(raw.text) ?? asString(raw.msg) ?? "";
  const cleaned = redactString(stripAnsi(rawMessage).replace(/\s+/g, " ").trim());
  const message =
    cleaned.length > LIMITS.LOG_LINE_MAX_CHARS
      ? cleaned.slice(0, LIMITS.LOG_LINE_MAX_CHARS - 1) + "…"
      : cleaned;

  return {
    timestamp_ms,
    level,
    message,
    ...(path ? { path: redactString(path) } : {}),
    ...(method ? { method } : {}),
    ...(status_code !== undefined ? { status_code } : {}),
    ...(source ? { source } : {}),
  };
}

function isErrorEntry(e: ParsedRuntimeEntry): boolean {
  if (e.level === "error" || e.level === "fatal") return true;
  if (e.status_code !== undefined && e.status_code >= 500) return true;
  return false;
}

export async function getRuntimeLogs(args: GetRuntimeLogsArgs): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 20_000;
  const levelFilter = args.level ?? "error";
  const sinceMinutes = Math.min(60, Math.max(1, args.since_minutes ?? 15));
  const maxEntries = Math.min(100, Math.max(1, args.max_entries ?? 30));
  const pathFilter = args.path_filter?.trim().toLowerCase();

  let projectId: string;
  let deploymentId: string;
  let deploymentUrl: string | undefined;

  if (args.deployment_id?.trim()) {
    const dep = await getDeployment(args.deployment_id.trim(), deadline);
    deploymentId = depIdOf(dep) ?? args.deployment_id.trim();
    deploymentUrl = dep.url ? `https://${dep.url}` : undefined;

    if (args.repo?.trim()) {
      projectId = await resolveProjectForCall({ repo: args.repo }, deadline);
      if (dep.projectId && dep.projectId !== projectId) {
        throw new ToolError(
          "VALIDATION",
          `Deployment "${deploymentId}" does not belong to the Vercel project for "${args.repo}".`,
          "Pass matching repo and deployment_id, or omit deployment_id to auto-resolve.",
        );
      }
    } else if (dep.projectId) {
      projectId = dep.projectId;
    } else if (env.GITHUB_TOKEN || env.KODEX_VERCEL_PROJECT_ID) {
      projectId = await resolveProjectForCall({}, deadline);
    } else {
      throw new ToolError(
        "VALIDATION",
        "Could not determine Vercel projectId for runtime logs.",
        "Pass repo: 'owner/name' alongside deployment_id.",
      );
    }
  } else {
    projectId = await resolveProjectForCall({ repo: args.repo }, deadline);
    const { chosen, supersededReady } = await findDeployment({
      projectId,
      commit_sha: args.commit_sha,
      branch: args.branch,
      deadline,
    });
    const dep = supersededReady ?? chosen;
    if (!dep || !depIdOf(dep)) {
      throw new ToolError(
        "NOT_FOUND",
        "No matching Vercel deployment found to read runtime logs from.",
        "Wait for get_preview_deployment to finish building, or pass deployment_id explicitly.",
      );
    }
    deploymentId = depIdOf(dep)!;
    deploymentUrl = dep.url ? `https://${dep.url}` : undefined;
  }

  const streamPath = `/v1/projects/${encodeURIComponent(projectId)}/deployments/${encodeURIComponent(deploymentId)}/runtime-logs`;
  const { rows, truncated, timedOut } = await vercelStreamFetch(streamPath, {
    captureMs: args.capture_ms ?? 3_000,
    maxRows: 200,
  });

  const cutoffMs = Date.now() - sinceMinutes * 60_000;
  const deduped = new Map<string, RuntimeLogEntry & { sortTs: number }>();

  for (const row of rows) {
    const parsed = normaliseEntry(row);
    if (!parsed.message && parsed.status_code === undefined) continue;
    if (parsed.timestamp_ms !== null && parsed.timestamp_ms < cutoffMs) continue;
    if (levelFilter === "error" && !isErrorEntry(parsed)) continue;
    if (pathFilter) {
      const hay = `${parsed.path ?? ""} ${parsed.message}`.toLowerCase();
      if (!hay.includes(pathFilter)) continue;
    }

    const key = `${parsed.level}|${parsed.status_code ?? ""}|${parsed.path ?? ""}|${parsed.message}`;
    const existing = deduped.get(key);
    const tsMs = parsed.timestamp_ms ?? 0;
    if (existing) {
      existing.count += 1;
      if (tsMs > existing.sortTs) {
        existing.sortTs = tsMs;
        existing.timestamp = new Date(tsMs).toISOString();
      }
    } else {
      deduped.set(key, {
        timestamp: parsed.timestamp_ms !== null ? new Date(parsed.timestamp_ms).toISOString() : null,
        level: parsed.level,
        message: parsed.message || `HTTP ${parsed.status_code ?? "error"}`,
        count: 1,
        ...(parsed.path ? { path: parsed.path } : {}),
        ...(parsed.method ? { method: parsed.method } : {}),
        ...(parsed.status_code !== undefined ? { status_code: parsed.status_code } : {}),
        ...(parsed.source ? { source: parsed.source } : {}),
        sortTs: tsMs,
      });
    }
  }

  const entries: RuntimeLogEntry[] = [...deduped.values()]
    .sort((a, b) => b.sortTs - a.sortTs)
    .slice(0, maxEntries)
    .map(({ sortTs: _sortTs, ...rest }) => rest);

  return {
    project_id: projectId,
    deployment_id: deploymentId,
    ...(deploymentUrl ? { deployment_url: deploymentUrl } : {}),
    level: levelFilter,
    since_minutes: sinceMinutes,
    raw_rows_read: rows.length,
    entries,
    stream_timed_out: timedOut,
    truncated: truncated || deduped.size > maxEntries,
    plan_note: HOBBY_PLAN_NOTE,
  };
}
