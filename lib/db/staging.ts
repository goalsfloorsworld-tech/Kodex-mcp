import postgres from "postgres";
import { env } from "@/lib/config/env";
import { productionSuspicion } from "@/lib/db/mode";
import { ToolError } from "@/lib/mcp/errors";

type Sql = ReturnType<typeof postgres>;
let cached: { url: string; sql: Sql } | null = null;

export function stagingSql(): Sql {
  const url = env.STAGING_DB_URL;
  if (!url) {
    throw new ToolError("NOT_CONFIGURED", "STAGING_DB_URL is not set.",
      "Leave it unset to use the embedded PGlite sandbox, or point it at a THROWAWAY database.");
  }

  const suspicion = productionSuspicion(url);
  if (suspicion && !env.STAGING_DB_ACKNOWLEDGED) {
    throw new ToolError(
      "NOT_CONFIGURED",
      `Refusing to use STAGING_DB_URL: ${suspicion}.`,
      "Point STAGING_DB_URL at a throwaway database. If this really is a disposable database, set STAGING_DB_ACKNOWLEDGED=true and redeploy.",
    );
  }

  if (cached?.url === url) return cached.sql;

  const sql = postgres(url, {
    max: 1,                 // one connection per serverless instance
    idle_timeout: 20,
    connect_timeout: 10,
    prepare: false,         // REQUIRED for Supabase's pgBouncer transaction pooler
    onnotice: () => {},
    connection: {
      statement_timeout: 10_000,
      idle_in_transaction_session_timeout: 15_000,
      application_name: "kodex-mcp",
    },
  });

  cached = { url, sql };
  return sql;
}

export async function stagingPing(): Promise<{ version: string; database: string }> {
  const sql = stagingSql();
  const rows = await sql<Array<{ version: string; database: string }>>`
    SELECT version() AS version, current_database() AS database
  `;
  const row = rows[0];
  return { version: row?.version ?? "unknown", database: row?.database ?? "unknown" };
}

export function __resetStagingForTests(): void {
  cached = null;
}
