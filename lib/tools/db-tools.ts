import { z } from "zod";
import { LIMITS } from "@/lib/config/constants";
import { env } from "@/lib/config/env";
import { commitMultipleFiles } from "@/lib/github/commit";
import { ghClient } from "@/lib/github/client";
import { introspect } from "@/lib/db/introspect";
import { compileMigration, migrationFilename } from "@/lib/db/migration";
import { openSession, persistSession, runStatements } from "@/lib/db/session";
import { buildSandbox } from "@/lib/db/pglite";
import { discoverSchema } from "@/lib/db/bootstrap";
import { introspectRunner } from "@/lib/db/runner";
import { ToolError } from "@/lib/mcp/errors";
import { resolveIdentity } from "@/lib/mcp/identity";
import { failFrom, ok } from "@/lib/mcp/respond";

function gh() {
  try {
    return ghClient();
  } catch {
    return null; // DB tools degrade to an in-memory-only session.
  }
}

export const inspectDbSchemaTool = {
  name: "inspect_db_schema",
  config: {
    title: "Inspect DB Schema",
    description:
      "Compact picture of the database the app uses. Call BEFORE writing any SQL, once per task. Returns a session_id: reuse it for every later database call.",
    inputSchema: z.object({
      session_id: z.string().optional().describe("Omit on the first call; reuse the returned id."),
      tables: z.array(z.string()).max(30).optional().describe("Only these tables. Omit for all."),
      include: z.array(z.enum([
        "columns", "indexes", "constraints", "policies", "functions", "enums", "row_counts",
      ])).default(["columns", "constraints", "enums"])
        .describe("'policies' for Supabase RLS; 'row_counts' needs a staging database."),
      schema: z.string().default("public"),
      ref: z.string().optional().describe("Git ref for the baseline schema."),
    }),
  },
  handler: async (args: {
    session_id?: string; tables?: string[];
    include?: Array<"columns" | "indexes" | "constraints" | "policies" | "functions" | "enums" | "row_counts">;
    schema?: string; ref?: string;
  }) => {
    try {
      const client = gh();
      const ctx = await openSession(client, { session_id: args.session_id, ref: args.ref });
      const digest = await introspect(ctx.run, {
        schema: args.schema,
        tables: args.tables,
        include: args.include,
      });
      const warnings = [...ctx.bootstrapWarnings, ...digest.warnings];

      return ok({
        mode: ctx.mode,
        session_id: ctx.sessionId,
        source: `${ctx.bootstrapSource}${ctx.ledger.entries.length ? ` + ${ctx.ledger.entries.filter((e) => e.ok).length} session statements` : ""}`,
        schema: digest.schema,
        tables: digest.tables,
        enums: digest.enums,
        functions: digest.functions,
        warnings,
        next_step: `Use test_sql_query with session_id='${ctx.sessionId}' to try DDL safely.`,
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
      "Run SQL against a throwaway sandbox and get the real Postgres answer. Iterate freely: nothing here touches production. Recorded DDL becomes your migration; errors carry a SQLSTATE and a hint.",
    inputSchema: z.object({
      sql: z.string().min(1).max(50_000)
        .describe("Statements, semicolon-separated. Dollar-quoted bodies are handled."),
      session_id: z.string().optional().describe("Reuse the id from inspect_db_schema."),
      record: z.boolean().default(true).describe("Append DDL to the migration ledger."),
      rollback: z.boolean().default(false)
        .describe("Wrap in a transaction and ROLLBACK. Forced for destructive statements on staging."),
      explain: z.boolean().default(false).describe("EXPLAIN (ANALYZE, BUFFERS) a SELECT."),
      max_rows: z.number().int().min(1).max(LIMITS.SQL_MAX_ROWS).default(20),
      ref: z.string().optional().describe("Git ref for the baseline schema."),
    }),
  },
  handler: async (args: {
    sql: string; session_id?: string; record?: boolean; rollback?: boolean;
    explain?: boolean; max_rows?: number; ref?: string;
  }) => {
    try {
      const client = gh();
      const ctx = await openSession(client, { session_id: args.session_id, ref: args.ref });

      let identifiers: string[] = [];
      try {
        identifiers = (await introspect(ctx.run, { include: ["columns"] })).identifiers;
      } catch {
        /* a hint is a nicety, not a requirement */
      }

      const { statements, abortedAfter } = await runStatements(ctx, args, identifiers);
      const persistWarnings = await persistSession(client, ctx);

      const recorded = ctx.ledger.entries.filter((e) => e.ok).length;
      const anyError = statements.some((s) => s.status === "error");

      return ok({
        session_id: ctx.sessionId,
        mode: ctx.mode,
        statements,
        aborted_after: abortedAfter,
        ledger_size: recorded,
        warnings: [...ctx.bootstrapWarnings, ...persistWarnings],
        next_step: anyError
          ? "Fix the statement and call test_sql_query again. Nothing failing was recorded."
          : `When the schema is right, call generate_migration_file with session_id='${ctx.sessionId}'.`,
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
      "Compile the session's recorded DDL into one clean, ordered, idempotent migration.sql, written to ai/<ai_name>/db/. Verified by applying it twice to a fresh sandbox.",
    inputSchema: z.object({
      session_id: z.string().describe("The session whose ledger becomes the migration."),
      name: z.string().min(2).max(60).describe("Slug, e.g. 'add_orders_currency'."),
      ai_name: z.string().max(32).optional().describe("Override the detected AI identity."),
      idempotent: z.boolean().default(true).describe("Add IF NOT EXISTS / IF EXISTS guards."),
      include_rollback: z.boolean().default(true).describe("Append a commented rollback section."),
      commit_to_branch: z.string().optional().describe("Also commit the file to this branch."),
      path: z.string().optional().describe("Override the output path."),
      ref: z.string().optional(),
    }),
  },
  handler: async (
    args: {
      session_id: string; name: string; ai_name?: string; idempotent?: boolean;
      include_rollback?: boolean; commit_to_branch?: string; path?: string; ref?: string;
    },
    ctx?: unknown,
  ) => {
    try {
      const client = gh();
      const identity = resolveIdentity(args.ai_name, ctx);
      const session = await openSession(client, { session_id: args.session_id, ref: args.ref });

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

      const verification = await verifyMigration(client, session.ledger.repo_ref ?? "HEAD", compiled.sql);

      const filename = migrationFilename(args.name);
      const primary = args.path ?? `${identity.dbDir}${filename}`;
      const alsoWritten: string[] = [];
      if (!args.path && env.MIGRATIONS_DIR) alsoWritten.push(`${env.MIGRATIONS_DIR}/${filename}`);

      let committed: Record<string, unknown> | undefined;
      if (args.commit_to_branch && client) {
        const files = [primary, ...alsoWritten].map((p) => ({ path: p, content: compiled.sql }));
        const result = await commitMultipleFiles(client, {
          branch: args.commit_to_branch,
          message: `chore(db): ${args.name} migration`,
          files,
        }, { aiName: identity.name, workspaceRoot: env.AI_WORKSPACE_DIR });
        committed = { branch: result.branch, commit_sha: result.commit_sha };
      }

      return ok({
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
 * A second apply that errors means idempotency is broken.
 */
async function verifyMigration(
  client: ReturnType<typeof gh>,
  ref: string,
  sql: string,
): Promise<{ verified: boolean; detail: Record<string, string>; warnings: string[] }> {
  const warnings: string[] = [];
  try {
    const baseline = client ? (await discoverSchema(client, ref)).sql : "";
    const db = await buildSandbox({ key: `verify:${Date.now()}`, baselineSql: baseline, replay: [] });
    const run = introspectRunner.fromSandbox(db);

    // Strip the header and the commented rollback section, leaving runnable SQL.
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
