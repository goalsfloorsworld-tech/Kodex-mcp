import type { Sandbox } from "@/lib/db/pglite";

export type TableDigest = {
  name: string;
  columns: string;
  indexes?: string[];
  rls?: boolean;
  policies?: string[];
  row_estimate?: number;
};

export type SchemaDigest = {
  schema: string;
  tables: TableDigest[];
  enums?: Record<string, string[]>;
  functions?: string[];
  warnings: string[];
  identifiers: string[];
};

export type IncludeKey =
  | "columns" | "indexes" | "constraints" | "policies" | "functions" | "enums" | "row_counts";

type Runner = {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
};

export function sandboxRunner(db: Sandbox): Runner {
  return { query: (sql, params) => db.query(sql, params) as Promise<{ rows: never[] }> };
}

/**
 * Compact, DDL-ish rendering rather than nested JSON: roughly 40% fewer tokens
 * for the same information, and far easier for a model to scan.
 */
export async function introspect(
  run: Runner,
  opts: { schema?: string; tables?: string[]; include?: IncludeKey[] } = {},
): Promise<SchemaDigest> {
  const schema = opts.schema ?? "public";
  const include = new Set<IncludeKey>(opts.include ?? ["columns", "constraints", "enums"]);
  const warnings: string[] = [];
  const identifiers: string[] = [];

  const tableRows = await run.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = $1 AND table_type = 'BASE TABLE'
      ORDER BY table_name`,
    [schema],
  );
  let names = tableRows.rows.map((r) => r.table_name);
  identifiers.push(...names);
  if (opts.tables?.length) {
    const want = new Set(opts.tables.map((t) => t.replace(/^public\./, "")));
    names = names.filter((n) => want.has(n));
  }

  const cols = await run.query<{
    table_name: string; column_name: string; data_type: string; udt_name: string;
    is_nullable: string; column_default: string | null;
  }>(
    `SELECT table_name, column_name, data_type, udt_name, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_schema = $1
      ORDER BY table_name, ordinal_position`,
    [schema],
  );
  for (const c of cols.rows) identifiers.push(c.column_name);

  const pks = await run.query<{ table_name: string; column_name: string; contype: string; conname: string; def: string }>(
    `SELECT cl.relname AS table_name,
            '' AS column_name,
            c.contype::text AS contype,
            c.conname       AS conname,
            pg_get_constraintdef(c.oid) AS def
       FROM pg_constraint c
       JOIN pg_class cl ON cl.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = cl.relnamespace
      WHERE n.nspname = $1`,
    [schema],
  ).catch(() => ({ rows: [] as Array<{ table_name: string; column_name: string; contype: string; conname: string; def: string }> }));

  const idx = include.has("indexes")
    ? await run.query<{ tablename: string; indexname: string; indexdef: string }>(
        `SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = $1`,
        [schema],
      ).catch(() => ({ rows: [] as Array<{ tablename: string; indexname: string; indexdef: string }> }))
    : { rows: [] as Array<{ tablename: string; indexname: string; indexdef: string }> };

  const rls = await run.query<{ relname: string; relrowsecurity: boolean }>(
    `SELECT cl.relname, cl.relrowsecurity
       FROM pg_class cl JOIN pg_namespace n ON n.oid = cl.relnamespace
      WHERE n.nspname = $1 AND cl.relkind = 'r'`,
    [schema],
  ).catch(() => ({ rows: [] as Array<{ relname: string; relrowsecurity: boolean }> }));
  const rlsMap = new Map(rls.rows.map((r) => [r.relname, r.relrowsecurity]));

  const policies = include.has("policies")
    ? await run.query<{ tablename: string; policyname: string; cmd: string; roles: string; qual: string | null }>(
        `SELECT tablename, policyname, cmd, roles::text AS roles, qual::text AS qual
           FROM pg_policies WHERE schemaname = $1`,
        [schema],
      ).catch(() => ({ rows: [] as Array<{ tablename: string; policyname: string; cmd: string; roles: string; qual: string | null }> }))
    : { rows: [] as Array<{ tablename: string; policyname: string; cmd: string; roles: string; qual: string | null }> };

  const tables: TableDigest[] = names.map((name) => {
    const myCols = cols.rows.filter((c) => c.table_name === name);
    const myCons = pks.rows.filter((c) => c.table_name === name);

    const rendered = myCols.map((c) => {
      const type = c.data_type === "USER-DEFINED" ? c.udt_name : c.data_type;
      const bits = [`${c.column_name} ${type}`];
      const isPk = myCons.some((k) => k.contype === "p" && k.def.includes(`(${c.column_name})`));
      if (isPk) bits.push("PK");
      if (c.is_nullable === "NO" && !isPk) bits.push("NOT NULL");
      if (c.column_default) bits.push(`default ${c.column_default}`);
      const fk = myCons.find((k) => k.contype === "f" && k.def.includes(`(${c.column_name})`));
      if (fk) bits.push(fk.def.replace(/^FOREIGN KEY\s*\([^)]*\)\s*/i, "-> "));
      const ck = myCons.find((k) => k.contype === "c" && k.def.includes(c.column_name));
      if (ck) bits.push(ck.def);
      return bits.join(" ");
    }).join(" | ");

    const digest: TableDigest = { name, columns: rendered };

    if (include.has("indexes")) {
      const mine = idx.rows.filter((i) => i.tablename === name)
        .map((i) => `${i.indexname} ${i.indexdef.replace(/^.*USING \w+ /, "")}`);
      if (mine.length) digest.indexes = mine;
    }
    const sec = rlsMap.get(name);
    if (sec !== undefined) digest.rls = sec;
    if (include.has("policies")) {
      const mine = policies.rows.filter((p) => p.tablename === name)
        .map((p) => `${p.policyname}: ${p.cmd} TO ${p.roles}${p.qual ? ` USING (${p.qual})` : ""}`);
      if (mine.length) digest.policies = mine;
    }
    return digest;
  });

  for (const t of tables) {
    if (t.rls === false) {
      warnings.push(`Table "${t.name}" has RLS disabled. On Supabase, PostgREST exposes it to anyone with the anon key.`);
    }
  }

  let enums: Record<string, string[]> | undefined;
  if (include.has("enums")) {
    const e = await run.query<{ typname: string; label: string }>(
      `SELECT t.typname, e.enumlabel AS label
         FROM pg_type t
         JOIN pg_enum e ON e.enumtypid = t.oid
         JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE n.nspname = $1
        ORDER BY t.typname, e.enumsortorder`,
      [schema],
    ).catch(() => ({ rows: [] as Array<{ typname: string; label: string }> }));
    if (e.rows.length) {
      enums = {};
      for (const row of e.rows) {
        (enums[row.typname] ??= []).push(row.label);
      }
    }
  }

  let functions: string[] | undefined;
  if (include.has("functions")) {
    const f = await run.query<{ proname: string; result: string }>(
      `SELECT p.proname, pg_get_function_result(p.oid) AS result
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = $1`,
      [schema],
    ).catch(() => ({ rows: [] as Array<{ proname: string; result: string }> }));
    if (f.rows.length) functions = f.rows.map((r) => `${r.proname}() RETURNS ${r.result}`);
  }

  if (include.has("row_counts")) {
    const counts = await run.query<{ relname: string; n: number }>(
      `SELECT cl.relname, cl.reltuples::bigint AS n
         FROM pg_class cl JOIN pg_namespace ns ON ns.oid = cl.relnamespace
        WHERE ns.nspname = $1 AND cl.relkind = 'r'`,
      [schema],
    ).catch(() => ({ rows: [] as Array<{ relname: string; n: number }> }));
    const m = new Map(counts.rows.map((r) => [r.relname, Number(r.n)]));
    for (const t of tables) {
      const n = m.get(t.name);
      if (n !== undefined && n >= 0) t.row_estimate = n;
    }
  }

  return { schema, tables, enums, functions, warnings, identifiers: [...new Set(identifiers)] };
}
