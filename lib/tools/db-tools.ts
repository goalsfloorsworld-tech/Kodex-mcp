import { z } from "zod";
import { LIMITS } from "@/lib/config/constants";
import { env } from "@/lib/config/env";
import { discoverSchema } from "@/lib/db/bootstrap";
import { introspect } from "@/lib/db/introspect";
import { compileMigration, migrationFilename } from "@/lib/db/migration";
import { buildSandbox } from "@/lib/db/pglite";
import { introspectRunner } from "@/lib/db/runner";
import { openSession, persistSession, runStatements } from "@/lib/db/session";
import { type GH, type RepoRef, ghClient, resolveTargetRepo } from "@/lib/github/client";
import { commitMultipleFiles } from "@/lib/github/commit";
import { ToolError } from "@/lib/mcp/errors";
import { resolveIdentity } from "@/lib/mcp/identity";
import { failFrom, ok } from "@/lib/mcp/respond";

async function resolveDbContext(argsRepo?: string): Promise<{ gh: GH | null; target: RepoRef | null }> {
  if (!env.GITHUB_TOKEN) return { gh: null, target: null };
  const client = ghClient();
  if (argsRepo?.trim() || env.GITHUB_REPO || !env.STAGING_DB_URL) {
    const target = await resolveTargetRepo(argsRepo, client);
    return { gh: client, target };
  }
  // When STAGING_DB_URL is set and no repo was passed, auto-select if there's 1 repo; otherwise stay staging-only.
  try {
    const target = await resolveTargetRepo(undefined, client);
    return { gh: client, target };
  } catch {
    return { gh: null, target: null };
  }
}

export const inspectDbSchemaTool = {
  name: "inspect_db_schema",
  config: {
    title: "Inspect DB Schema",
    description:
      "Compact picture of the database the app uses. Call BEFORE writing SQL. Returns a session_id to reuse.",
    inputSchema: z.object({
      repo: z.string().optional().describe("Target repo 'owner/name' whose schema + session ledger to use."),
      session_id: z.string().optional().describe("Omit on first call; reuse returned id."),
      tables: z.array(z.string()).max(30).optional().describe("Only these tables. Omit for all."),
      include: z.array(z.enum([
        "columns", "indexes", "constraints", "policies", "functions", "enums", "row_counts",
      ])).default(["columns", "constraints", "enums"])
        .describe("'policies' for Supabase RLS; 'row_counts' needs a staging database."),
      schema: z.string().default("public"),
      ref: z.string().optional().describe("Git ref for baseline schema."),
    }),
  },
  handler: async (args: {
    repo?: string; session_id?: string; tables?: string[];
    include?: Array<"columns" | "indexes" | "constraints" | "policies" | "functions" | "enums" | "row_counts">;
    schema?: string; ref?: string;
  }) => {
    try {
      const { gh, target } = await resolveDbContext(args.repo);
      const ctx = await openSession(gh, { session_id: args.session_id, ref: args.ref, target });
      const digest = await introspect(ctx.run, {
        schema: args.schema,
        tables: args.tables,
        include: args.include,
      });
      const warnings = [...ctx.bootstrapWarnings, ...digest.warnings];

      return ok({
        repo: target?.fullName,
        mode: ctx.mode,
        session_id: ctx.sessionId,
        source: `${ctx.bootstrapSource}${ctx.ledger.entries.length ? ` + ${ctx.ledger.entries.filter((e) => e.ok).length} session statements` : ""}`,
        schema: digest.schema,
        tables: digest.tables,
        enums: digest.enums,
        functions: digest.functions,
        warnings,
        next_step: `Use test_sql_query with session_id='${ctx.sessionId}'${target ? ` and repo='${target.fullName}'` : ""} to try DDL safely.`,
      });
    } catch (e) {
      return failFrom(e, "inspect_db_schema");
    }
  },
};

export const testSqlQueryTool = {
  name: "test_sql_query",
  config: {
    title: "Test SQL Query",
    description:
      "Run SQL against a throwaway sandbox and get the real Postgres answer. Recorded DDL becomes your migration.",
    inputSchema: z.object({
      repo: z.string().optional().describe("Target repo 'owner/name' for schema + ledger isolation."),
      sql: z.string().min(1).max(50_000)
        .describe("Statements, semicolon-separated. Dollar-quoted bodies supported."),
      session_id: z.string().optional().describe("Reuse id from inspect_db_schema."),
      record: z.boolean().default(true).describe("Append DDL to migration ledger."),
      rollback: z.boolean().default(false)
        .describe("Wrap in transaction and ROLLBACK. Forced for destructive SQL on staging."),
      explain: z.boolean().default(false).describe("EXPLAIN (ANALYZE, BUFFERS) a SELECT."),
      max_rows: z.number().int().min(1).max(LIMITS.SQL_MAX_ROWS).default(20),
      ref: z.string().optional().describe("Git ref for baseline schema."),
    }),
  },
  handler: async (args: {
    repo?: string; sql: string; session_id?: string; record?: boolean; rollback?: boolean;
    explain?: boolean; max_rows?: number; ref?: string;
  }) => {
    try {
      const { gh, target } = await resolveDbContext(args.repo);
      const ctx = await openSession(gh, { session_id: args.session_id, ref: args.ref, target });

      let identifiers: string[] = [];
      try {
        identifiers = (await introspect(ctx.run, { include: ["columns"] })).identifiers;
      } catch {
        /* a hint is a nicety, not a requirement */
      }

      const prevEntries = ctx.ledger.entries.length;
      const { statements, abortedAfter } = await runStatements(ctx, args, identifiers);
      const persistWarnings =
        ctx.ledger.entries.length > prevEntries ? await persistSession(gh, target, ctx) : [];

      const recorded = ctx.ledger.entries.filter((e) => e.ok).length;
      const anyError = statements.some((s) => s.status === "error");

      return ok({
        repo: target?.fullName,
        session_id: ctx.sessionId,
        mode: ctx.mode,
        statements,
        aborted_after: abortedAfter,
        ledger_size: recorded,
        warnings: [...ctx.bootstrapWarnings, ...persistWarnings],
        next_step: anyError
          ? "Fix the statement and call test_sql_query again. Nothing failing was recorded."
          : `When the schema is right, call generate_migration_file with session_id='${ctx.sessionId}'${target ? ` and repo='${target.fullName}'` : ""}.`,
      });
    } catch (e) {
      return failFrom(e, "test_sql_query");
    }
  },
};

export const generateMigrationFileTool = {
  name: "generate_migration_file",
  config: {
    title: "Generate Migration File",
    description:
      "Compile recorded DDL into one clean, idempotent migration.sql in ai/<ai_name>/db/. Verified by double-apply.",
    inputSchema: z.object({
      repo: z.string().optional().describe("Target repo 'owner/name' whose session ledger to compile."),
      session_id: z.string().describe("The session whose ledger becomes the migration."),
      name: z.string().min(2).max(60).describe("Slug, e.g. 'add_orders_currency'."),
      ai_name: z.string().max(32).optional().describe("Override detected AI identity."),
      idempotent: z.boolean().default(true).describe("Add IF NOT EXISTS / IF EXISTS guards."),
      include_rollback: z.boolean().default(true).describe("Append commented rollback section."),
      commit_to_branch: z.string().optional().describe("Also commit the file to this branch."),
      path: z.string().optional().describe("Override output path."),
      ref: z.string().optional(),
    }),
  },
  handler: async (
    args: {
      repo?: string; session_id: string; name: string; ai_name?: string; idempotent?: boolean;
      include_rollback?: boolean; commit_to_branch?: string; path?: string; ref?: string;
    },
    ctx?: unknown,
  ) => {
    try {
      const { gh, target } = await resolveDbContext(args.repo);
      const identity = resolveIdentity(args.ai_name, ctx);
      const session = await openSession(gh, { session_id: args.session_id, ref: args.ref, target });

      if (session.ledger.entries.filter((e) => e.ok && e.kind !== "query").length === 0) {
        throw new ToolError("VALIDATION",
          `Session ${args.session_id} has no recorded schema changes.`,
          "Run your DDL with test_sql_query (record defaults to true) before generating a migration.");
      }

      const compiled = compileMigration(session.ledger, {
        idempotent: args.idempotent,
        includeRollback: args.include_rollback,
        name: args.name,
      });

      const verification = await verifyMigration(gh, target, session.ledger.repo_ref ?? "HEAD", compiled.sql);

      const filename = migrationFilename(args.name);
      const primary = args.path ?? `${identity.dbDir}${filename}`;
      const alsoWritten: string[] = [];
      if (!args.path && env.MIGRATIONS_DIR) alsoWritten.push(`${env.MIGRATIONS_DIR}/${filename}`);

      let committed: Record<string, unknown> | undefined;
      if (args.commit_to_branch) {
        if (!gh || !target) {
          throw new ToolError(
            "NOT_CONFIGURED",
            "Cannot commit migration: GitHub repository is not available.",
            "Pass repo: 'owner/name' (with GITHUB_TOKEN set) or omit commit_to_branch to receive the SQL directly.",
          );
        }
        const files = [primary, ...alsoWritten].map((p) => ({ path: p, content: compiled.sql }));
        const result = await commitMultipleFiles(gh, {
          repo: target.fullName,
          branch: args.commit_to_branch,
          message: `chore(db): ${args.name} migration`,
          files,
        }, { aiName: identity.name, workspaceRoot: env.AI_WORKSPACE_DIR });
        committed = { branch: result.branch, commit_sha: result.commit_sha };
      }

      return ok({
        repo: target?.fullName,
        filename,
        path: primary,
        also_written: alsoWritten,
        ai_name: identity.name,
        statement_count: compiled.statement_count,
        bytes: Buffer.byteLength(compiled.sql, "utf8"),
        idempotent: args.idempotent !== false,
        verified: verification.verified,
        verification: verification.detail,
        committed,
        sql: compiled.sql,
        warnings: [...compiled.warnings, ...verification.warnings],
        next_step: args.commit_to_branch
          ? "Tell the user to run this file in the Supabase SQL Editor AFTER merging the PR."
          : `Include this file in your next commit (path: ${primary}), then tell the user to run it in the Supabase SQL Editor after merging.`,
      });
    } catch (e) {
      return failFrom(e, "generate_migration_file");
    }
  },
};

/**
 * `verified: true` is earned, not claimed: apply the compiled migration to a
 * FRESH sandbox seeded with the original baseline, then apply it a second time.
 */
async function verifyMigration(
  client: GH | null,
  target: RepoRef | null,
  ref: string,
  sql: string,
): Promise<{ verified: boolean; detail: Record<string, string>; warnings: string[] }> {
  const warnings: string[] = [];
  const repoKey = target?.fullName ?? "local";
  try {
    const baseline = client && target ? (await discoverSchema(client, ref, target)).sql : "";
    const db = await buildSandbox({ key: `verify:${repoKey}:${Date.now()}`, baselineSql: baseline, replay: [] });
    const run = introspectRunner.fromSandbox(db);

    const body = sql.replace(/^--.*$/gm, "").trim();
    try {
      await run.execScript(body);
    } catch (e) {
      return {
        verified: false,
        detail: { fresh_apply: `failed: ${e instanceof Error ? e.message : String(e)}` },
        warnings: ["The generated migration failed to apply to a fresh sandbox. Review it before running it anywhere."],
      };
    }
    try {
      await run.execScript(body);
    } catch (e) {
      return {
        verified: false,
        detail: { fresh_apply: "ok", second_apply: `failed: ${e instanceof Error ? e.message : String(e)}` },
        warnings: ["The migration is not idempotent: a second run fails. Safe to run once, but re-running will error."],
      };
    }
    return {
      verified: true,
      detail: { fresh_apply: "ok", second_apply: "ok (no-op)" },
      warnings,
    };
  } catch (e) {
    return {
      verified: false,
      detail: { verification: `skipped: ${e instanceof Error ? e.message : String(e)}` },
      warnings: ["Verification could not run; the SQL is unverified. Read it carefully before applying."],
    };
  }
}
