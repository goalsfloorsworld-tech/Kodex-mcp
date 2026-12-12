import { SANDBOX_LOADABLE_EXTENSIONS } from "@/lib/config/constants";
import { SUPABASE_SHIM_SQL } from "@/lib/db/shims";
import { ToolError } from "@/lib/mcp/errors";

/** Structural type so this module does not force a top-level PGlite import. */
export type Sandbox = {
  exec(sql: string): Promise<unknown>;
  query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[]; fields?: Array<{ name: string }>; affectedRows?: number }>;
  close?(): Promise<void>;
};

type CacheEntry = { key: string; db: Sandbox };
let cached: CacheEntry | null = null;

/**
 * Contrib extensions PGlite ships as separate entry points, loaded only when the
 * schema asks for them. `vector` is deliberately absent: it is not part of
 * PGlite's contrib bundle, so a schema using it falls back to the neutralised
 * baseline path with a warning rather than failing to boot.
 */
const EXT_LOADERS: Record<string, () => Promise<Record<string, unknown>>> = {
  pg_trgm: () => import("@electric-sql/pglite/contrib/pg_trgm"),
  citext: () => import("@electric-sql/pglite/contrib/citext"),
  "uuid-ossp": () => import("@electric-sql/pglite/contrib/uuid_ossp"),
  pgcrypto: () => import("@electric-sql/pglite/contrib/pgcrypto"),
  hstore: () => import("@electric-sql/pglite/contrib/hstore"),
  btree_gin: () => import("@electric-sql/pglite/contrib/btree_gin"),
  btree_gist: () => import("@electric-sql/pglite/contrib/btree_gist"),
  unaccent: () => import("@electric-sql/pglite/contrib/unaccent"),
};

export function neededExtensions(sql: string): string[] {
  const out = new Set<string>();
  for (const m of sql.matchAll(/CREATE\s+EXTENSION\s+(?:IF\s+NOT\s+EXISTS\s+)?"?([A-Za-z0-9_-]+)"?/gi)) {
    const name = m[1]?.toLowerCase();
    if (name && SANDBOX_LOADABLE_EXTENSIONS.has(name) && EXT_LOADERS[name]) out.add(name);
  }
  // pgcrypto is always wanted: gen_random_uuid() appears in nearly every schema.
  out.add("pgcrypto");
  return [...out];
}

/**
 * Build a sandbox by REPLAY, not by resuming a connection.
 *
 * In-memory, never a /tmp dataDir: /tmp is per-instance, so a dataDir would be
 * present on some calls and absent on others — worse than never. Determinism is
 * worth more than the occasional 300ms.
 */
export async function buildSandbox(opts: {
  key: string;
  baselineSql: string;
  replay: string[];
}): Promise<Sandbox> {
  if (cached && cached.key === opts.key) return cached.db;

  // Lazy import: GitHub and Vercel tools must never pay the WASM boot cost.
  const mod = (await import("@electric-sql/pglite").catch((e) => {
    throw new ToolError(
      "UPSTREAM_ERROR",
      `PGlite failed to load: ${e instanceof Error ? e.message : String(e)}`,
      "On Vercel this usually means the WASM was not traced into the function bundle. Check outputFileTracingIncludes in next.config.ts.",
    );
  })) as typeof import("@electric-sql/pglite");

  const extNames = neededExtensions(opts.baselineSql + opts.replay.join(";"));
  const extensions: Record<string, unknown> = {};
  for (const name of extNames) {
    const loader = EXT_LOADERS[name];
    if (!loader) continue;
    try {
      const m = await loader();
      const key = name.replace(/-/g, "_");
      const ext = m[key] ?? m[name] ?? Object.values(m)[0];
      if (ext) extensions[key] = ext;
    } catch {
      /* an extension we cannot load is a missing nicety, not a failure */
    }
  }

  let db: Sandbox;
  try {
    const create = mod.PGlite.create as (opts?: unknown) => Promise<unknown>;
    db = (await create({ extensions })) as Sandbox;
  } catch (e) {
    throw new ToolError(
      "UPSTREAM_ERROR",
      `PGlite failed to start: ${e instanceof Error ? e.message : String(e)}`,
      "Run the sandbox self-test on the dashboard. If it fails there too, the WASM is not bundled correctly.",
    );
  }

  await db.exec("SET statement_timeout = '10s';");
  await db.exec(SUPABASE_SHIM_SQL);

  if (opts.baselineSql.trim()) {
    try {
      await db.exec(opts.baselineSql);
    } catch (e) {
      // A baseline that will not load is a warning, not a failure: the model can
      // still create what it needs from scratch.
      await db.exec("SELECT 1;").catch(() => undefined);
      throw new ToolError(
        "SQL_ERROR",
        `The repository schema failed to load into the sandbox: ${e instanceof Error ? e.message : String(e)}`,
        "Set SCHEMA_SOURCE to point at loadable SQL, or create the tables you need with test_sql_query.",
      );
    }
  }

  for (const stmt of opts.replay) {
    await db.exec(stmt).catch(() => undefined); // already-validated statements
  }

  cached = { key: opts.key, db };
  return db;
}

export function __resetSandboxForTests(): void {
  cached = null;
}

export type PgErrorInfo = {
  code: string;
  message: string;
  position?: number;
  hint?: string;
  detail?: string;
};

/** SQLSTATE -> a short, actionable sentence. Kills most model retry loops. */
export function explainPgError(
  err: unknown,
  context: { identifiers?: string[] } = {},
): PgErrorInfo {
  const e = err as { code?: string; message?: string; position?: string | number; hint?: string; detail?: string };
  const code = String(e?.code ?? "XX000");
  const message = String(e?.message ?? err);
  const position = e?.position !== undefined ? Number(e.position) : undefined;
  let hint = e?.hint;

  const near = /at or near "([^"]+)"/.exec(message)?.[1];
  const missing = /relation "([^"]+)" does not exist|column "([^"]+)" does not exist|type "([^"]+)" does not exist/.exec(message);
  const target = missing?.[1] ?? missing?.[2] ?? missing?.[3] ?? near;

  const suggest = target && context.identifiers?.length
    ? closest(target, context.identifiers)
    : undefined;

  if (!hint) {
    switch (code) {
      case "42601":
        hint = near && RESERVED.has(near.toLowerCase())
          ? `"${near}" is a reserved keyword. Quote it as "${near}"${suggest ? `, or you may have meant "${suggest}"` : ""}.`
          : `Syntax error${near ? ` near "${near}"` : ""}. Check for a missing comma, parenthesis or keyword.`;
        break;
      case "42P01":
        hint = `Table does not exist${suggest ? `. Closest existing table: "${suggest}"` : ". Call inspect_db_schema to list the real tables."}`;
        break;
      case "42703":
        hint = `Column does not exist${suggest ? `. Closest existing column: "${suggest}"` : ". Call inspect_db_schema to list the real columns."}`;
        break;
      case "42P07":
        hint = "This object already exists. Add IF NOT EXISTS, or drop it first.";
        break;
      case "23505":
        hint = "A unique constraint was violated. Existing rows already hold this value.";
        break;
      case "23503":
        hint = "A foreign key constraint was violated. The referenced row does not exist.";
        break;
      case "23502":
        hint = "NOT NULL without a DEFAULT fails on a table that already has rows. Add a DEFAULT, or backfill first and set NOT NULL afterwards.";
        break;
      case "42704":
        hint = "An object referenced here does not exist. If it is an extension or a Supabase-managed object, the sandbox may not provide it.";
        break;
      case "0A000":
        hint = "Postgres does not support this operation in the current context (often: inside a transaction).";
        break;
    }
  }

  return { code, message, position, hint, detail: e?.detail };
}

const RESERVED = new Set([
  "order", "user", "table", "select", "from", "where", "group", "limit", "offset",
  "default", "check", "column", "constraint", "primary", "references", "grant", "all",
  "desc", "asc", "case", "when", "then", "end", "join", "union", "window", "collation",
]);

export function closest(target: string, pool: readonly string[]): string | undefined {
  let best: string | undefined;
  let bestD = Number.POSITIVE_INFINITY;
  for (const c of pool) {
    const d = levenshtein(target.toLowerCase(), c.toLowerCase());
    if (d < bestD) { bestD = d; best = c; }
  }
  return bestD <= Math.max(2, Math.floor(target.length / 3)) ? best : undefined;
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const prev = new Array<number>(b.length + 1);
  const cur = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(cur[j - 1]! + 1, prev[j]! + 1, prev[j - 1]! + cost);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = cur[j]!;
  }
  return prev[b.length]!;
}
