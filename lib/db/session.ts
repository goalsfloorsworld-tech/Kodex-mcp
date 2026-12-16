import { LIMITS } from "@/lib/config/constants";
import { discoverSchema } from "@/lib/db/bootstrap";
import {
  type Ledger, type LedgerEntry, describeStatement, emptyLedger, ledgerHash,
  loadLedger, newSessionId, readCachedLedger, saveLedger, shouldCompact, writeCachedLedger,
} from "@/lib/db/ledger";
import { resolveMode } from "@/lib/db/mode";
import { type Sandbox, buildSandbox, explainPgError } from "@/lib/db/pglite";
import { type Runner, introspectRunner } from "@/lib/db/runner";
import { stagingSql } from "@/lib/db/staging";
import type { GH, RepoRef } from "@/lib/github/client";
import { assertSqlAllowed, classifyStatement, isDestructive, splitStatements } from "@/lib/guards/sql";
import { ToolError } from "@/lib/mcp/errors";

export type SessionContext = {
  mode: "embedded_pglite" | "staging_postgres";
  sessionId: string;
  repoFullName: string;
  ledger: Ledger;
  run: Runner;
  sandbox?: Sandbox;
  bootstrapWarnings: string[];
  bootstrapSource: string;
};

/**
 * Rebuild a session, strictly isolated per target repository.
 *
 * A sandbox session is not a live database; it is
 *   replay( shims + baseline@repo_ref + ledger[0..n] )
 */
export async function openSession(
  gh: GH | null,
  args: { session_id?: string; ref?: string; target?: RepoRef | null },
): Promise<SessionContext> {
  const mode = resolveMode();
  const sessionId = args.session_id?.trim() || newSessionId();
  const target = args.target ?? null;
  const repoFullName = target?.fullName ?? "local";

  // Tier 2 (per-repo warm /tmp cache) -> Tier 1 (target repo orphan branch) -> fresh.
  let ledger = await readCachedLedger(sessionId, repoFullName);
  if (!ledger && gh && target) ledger = await loadLedger(gh, target, sessionId).catch(() => null);

  const ref = args.ref ?? "HEAD";
  let bootstrapWarnings: string[] = [];
  let baselineSql = "";
  let bootstrapSource = "none";

  if (gh && target) {
    const discovered = await discoverSchema(gh, ref, target);
    baselineSql = discovered.sql;
    bootstrapWarnings = discovered.warnings;
    bootstrapSource = discovered.files.length
      ? `${discovered.kind} (${discovered.files.length} file${discovered.files.length === 1 ? "" : "s"})`
      : "none";

    if (!ledger) {
      ledger = emptyLedger(
        sessionId,
        ref,
        { kind: discovered.kind, files: discovered.files, sha: discovered.sha },
        repoFullName,
      );
    } else if (ledger.baseline.sha !== discovered.sha) {
      bootstrapWarnings.push(
        "The repository schema changed since this session started. The baseline was reloaded; your recorded statements were kept.",
      );
      ledger.baseline = { kind: discovered.kind, files: discovered.files, sha: discovered.sha };
    }
  } else if (!ledger) {
    ledger = emptyLedger(sessionId, ref, { kind: "none", files: [], sha: "empty" }, repoFullName);
  }

  if (mode === "staging_postgres") {
    const sql = stagingSql();
    return {
      mode, sessionId, repoFullName, ledger,
      run: introspectRunner.fromPostgres(sql),
      bootstrapWarnings, bootstrapSource,
    };
  }

  const replay = ledger.entries.filter((e) => e.ok && e.kind !== "query").map((e) => e.sql);
  const sandbox = await buildSandbox({
    key: `${repoFullName}:${sessionId}:${ledgerHash(ledger)}`,
    baselineSql,
    replay,
  });

  return {
    mode, sessionId, repoFullName, ledger, sandbox,
    run: introspectRunner.fromSandbox(sandbox),
    bootstrapWarnings, bootstrapSource,
  };
}

export type StatementResult = {
  sql: string;
  status: "ok" | "error";
  kind: string;
  duration_ms: number;
  recorded?: boolean;
  fields?: string[];
  rows?: unknown[];
  row_count?: number;
  error?: { code: string; message: string; position?: number; hint?: string };
  forced_rollback?: boolean;
};

export async function runStatements(
  ctx: SessionContext,
  args: { sql: string; record?: boolean; rollback?: boolean; explain?: boolean; max_rows?: number },
  identifiers: string[],
): Promise<{ statements: StatementResult[]; abortedAfter?: number }> {
  const record = args.record !== false;
  const maxRows = Math.min(args.max_rows ?? 20, LIMITS.SQL_MAX_ROWS);
  const parts = splitStatements(args.sql);

  if (parts.length === 0) {
    throw new ToolError("VALIDATION", "No SQL statements found.", "Pass at least one statement.");
  }

  const results: StatementResult[] = [];
  let abortedAfter: number | undefined;

  for (let i = 0; i < parts.length; i++) {
    const raw = parts[i]!;
    assertSqlAllowed(raw);

    const kind = classifyStatement(raw);
    const forcedRollback =
      ctx.mode === "staging_postgres" && isDestructive(raw) && args.rollback !== false;
    const rollback = args.rollback === true || forcedRollback;

    const sql = args.explain && kind === "query" ? `EXPLAIN (ANALYZE, BUFFERS) ${raw}` : raw;

    const started = Date.now();
    try {
      const res = await ctx.run.exec(sql, { rollback });
      const duration = Date.now() - started;

      const shouldRecord = record && kind !== "query" && !rollback;
      const entry: StatementResult = {
        sql: raw,
        status: "ok",
        kind,
        duration_ms: duration,
        recorded: shouldRecord || undefined,
        forced_rollback: forcedRollback || undefined,
      };
      if (res.rows) {
        entry.fields = res.fields;
        entry.rows = res.rows.slice(0, maxRows);
        entry.row_count = res.rows.length;
      }
      results.push(entry);

      if (shouldRecord) appendToLedger(ctx.ledger, raw, kind, true);
    } catch (e) {
      const info = explainPgError(e, { identifiers });
      results.push({
        sql: raw,
        status: "error",
        kind,
        duration_ms: Date.now() - started,
        error: { code: info.code, message: info.message, position: info.position, hint: info.hint },
      });
      if (record && kind !== "query") appendToLedger(ctx.ledger, raw, kind, false, info);
      abortedAfter = i;
      break;
    }
  }

  return { statements: results, abortedAfter };
}

function appendToLedger(
  ledger: Ledger,
  sql: string,
  kind: string,
  ok: boolean,
  err?: { code: string; message: string },
): void {
  const { op, table } = describeStatement(sql);
  const entry: LedgerEntry = {
    i: ledger.entries.length,
    ts: new Date().toISOString(),
    sql,
    kind: kind as LedgerEntry["kind"],
    table,
    op,
    ok,
    ...(err ? { error: { code: err.code, message: err.message } } : {}),
  };
  ledger.entries.push(entry);
}

export async function persistSession(
  gh: GH | null,
  target: RepoRef | null,
  ctx: SessionContext,
): Promise<string[]> {
  const warnings: string[] = [];

  if (shouldCompact(ctx.ledger)) {
    warnings.push(
      `This session has over ${LIMITS.LEDGER_COMPACT_AT} recorded statements. Call generate_migration_file to checkpoint it, then start a fresh session_id.`,
    );
  }

  await writeCachedLedger(ctx.ledger);

  if (gh && target) {
    try {
      await saveLedger(gh, target, ctx.ledger);
    } catch (e) {
      warnings.push(
        `Could not persist the session ledger to GitHub (${e instanceof Error ? e.message : String(e)}). The session still works on this instance but may not survive a cold start.`,
      );
    }
  }
  return warnings;
}
