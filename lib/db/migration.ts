import type { Ledger, LedgerEntry } from "@/lib/db/ledger";
import { SHIM_OWNED_SCHEMAS } from "@/lib/db/shims";
import { stripForScan } from "@/lib/guards/sql";

export type CompiledMigration = {
  sql: string;
  statement_count: number;
  statements: string[];
  non_transactional: string[];
  warnings: string[];
};

/* ───────────────────────────── 1. normalise ──────────────────────────────── */

export function normaliseStatement(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/;+$/, "");
}

/**
 * Statements that CREATE or ALTER a Supabase-owned object must never reach a
 * migration: shipping `CREATE TABLE auth.users` into real Supabase would be a
 * disaster.
 *
 * The qualifier must be the statement's TARGET, not merely present somewhere in
 * it. `CREATE TABLE orders (user_id uuid REFERENCES auth.users(id))` is a
 * perfectly normal user table and MUST survive into the migration.
 */
export function isShimOwned(sql: string): boolean {
  const s = stripForScan(sql);

  // Roles are global, never schema-scoped, and always shim-owned here.
  if (/^CREATE\s+ROLE\b/i.test(s)) return true;
  if (/^DO\s+\$[\w]*\$\s*BEGIN\s+CREATE\s+ROLE\b/i.test(s)) return true;

  const schemas = SHIM_OWNED_SCHEMAS.join("|");

  // CREATE/ALTER/DROP SCHEMA auth
  if (new RegExp(`^(CREATE|ALTER|DROP)\\s+SCHEMA\\s+(IF\\s+(NOT\\s+)?EXISTS\\s+)?"?(${schemas})"?\\b`, "i").test(s)) {
    return true;
  }

  // CREATE [OR REPLACE] <kind> [IF (NOT) EXISTS] auth.<name>
  const kinds = "TABLE|VIEW|MATERIALIZED\\s+VIEW|FUNCTION|PROCEDURE|TYPE|INDEX|TRIGGER|SEQUENCE";
  const target = new RegExp(
    `^(CREATE|ALTER|DROP)\\s+(OR\\s+REPLACE\\s+)?(${kinds})\\s+(IF\\s+(NOT\\s+)?EXISTS\\s+)?(ONLY\\s+)?"?(${schemas})"?\\.`,
    "i",
  );
  return target.test(s);
}

/* ───────────────────────────── 2. coalesce ───────────────────────────────── */

type Item = { sql: string; op: LedgerEntry["op"]; table?: string };

export function coalesce(items: Item[]): { items: Item[]; warnings: string[] } {
  const warnings: string[] = [];
  let work = [...items];

  // a) ADD COLUMN x later DROP COLUMN x  -> both disappear
  for (let i = 0; i < work.length; i++) {
    const a = work[i]!;
    if (a.op !== "add_column") continue;
    const col = columnOf(a.sql, "ADD");
    if (!col) continue;
    const j = work.findIndex(
      (b, k) => k > i && b.op === "drop_column" && b.table === a.table && columnOf(b.sql, "DROP") === col,
    );
    if (j > -1) {
      work[i] = { ...a, sql: "" };
      work[j] = { ...work[j]!, sql: "" };
    }
  }

  // b) CREATE TABLE t later DROP TABLE t -> both disappear
  for (let i = 0; i < work.length; i++) {
    const a = work[i]!;
    if (a.op !== "create_table" || !a.table) continue;
    const j = work.findIndex((b, k) => k > i && b.op === "drop_table" && b.table === a.table);
    if (j > -1) {
      for (let k = i; k <= j; k++) {
        if (work[k]!.table === a.table) work[k] = { ...work[k]!, sql: "" };
      }
    }
  }

  work = work.filter((w) => w.sql);

  // c) merge consecutive-per-table ADD COLUMNs into one ALTER TABLE
  const merged: Item[] = [];
  const addsByTable = new Map<string, { index: number; cols: string[] }>();

  for (const item of work) {
    if (item.op === "add_column" && item.table) {
      const clause = addClause(item.sql);
      if (clause) {
        const bucket = addsByTable.get(item.table);
        if (bucket) {
          bucket.cols.push(clause);
          continue;
        }
        addsByTable.set(item.table, { index: merged.length, cols: [clause] });
        merged.push(item);
        continue;
      }
    }
    merged.push(item);
  }

  for (const [table, bucket] of addsByTable) {
    if (bucket.cols.length <= 1) continue;
    merged[bucket.index] = {
      op: "add_column",
      table,
      sql: `ALTER TABLE ${qualify(table)} ${bucket.cols.map((c) => `ADD COLUMN ${c}`).join(", ")}`,
    };
    warnings.push(`Merged ${bucket.cols.length} ADD COLUMN statements on "${table}" into one ALTER TABLE.`);
  }

  // d) drop exact duplicates, keeping the LAST occurrence (a redefinition wins)
  const seen = new Set<string>();
  const deduped: Item[] = [];
  for (let i = merged.length - 1; i >= 0; i--) {
    const key = merged[i]!.sql.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.unshift(merged[i]!);
  }

  return { items: deduped, warnings };
}

function columnOf(sql: string, verb: "ADD" | "DROP"): string | undefined {
  const re = new RegExp(`${verb}\\s+COLUMN\\s+(?:IF\\s+(?:NOT\\s+)?EXISTS\\s+)?("[^"]+"|[A-Za-z_][\\w$]*)`, "i");
  const m = re.exec(sql);
  return m?.[1]?.replace(/^"|"$/g, "");
}

function addClause(sql: string): string | undefined {
  const m = /ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?(.+)$/i.exec(sql.trim());
  return m?.[1]?.trim();
}

/* ───────────────────────── 3. dependency phases ──────────────────────────── */

const PHASES: ReadonlyArray<{ n: number; test: RegExp }> = [
  { n: 1, test: /^CREATE\s+EXTENSION\b/i },
  { n: 2, test: /^CREATE\s+SCHEMA\b/i },
  { n: 3, test: /^(CREATE\s+TYPE|ALTER\s+TYPE)\b/i },
  { n: 4, test: /^CREATE\s+TABLE\b/i },
  { n: 5, test: /^ALTER\s+TABLE\b[\s\S]*\bADD\s+COLUMN\b/i },
  { n: 6, test: /^ALTER\s+TABLE\b[\s\S]*\b(ALTER\s+COLUMN|ADD\s+CONSTRAINT|DROP\s+CONSTRAINT|DROP\s+COLUMN)\b/i },
  { n: 7, test: /^CREATE\s+(UNIQUE\s+)?INDEX\b/i },
  { n: 8, test: /^CREATE\s+(OR\s+REPLACE\s+)?(FUNCTION|PROCEDURE)\b/i },
  { n: 9, test: /^(CREATE|DROP)\s+TRIGGER\b/i },
  { n: 10, test: /^ALTER\s+TABLE\b[\s\S]*\bROW\s+LEVEL\s+SECURITY\b/i },
  { n: 11, test: /^(CREATE|DROP)\s+POLICY\b/i },
  { n: 12, test: /^(GRANT|REVOKE)\b/i },
  { n: 13, test: /^(INSERT|UPDATE|DELETE)\b/i },
  { n: 14, test: /^COMMENT\s+ON\b/i },
];

export function phaseOf(sql: string): number {
  const s = sql.trim();
  for (const p of PHASES) if (p.test.test(s)) return p.n;
  if (/^DROP\s+TABLE\b/i.test(s)) return 4;
  return 6;
}

export function sortByPhase(items: Item[]): Item[] {
  const withIndex = items.map((item, i) => ({ item, i, phase: phaseOf(item.sql) }));
  withIndex.sort((a, b) => (a.phase - b.phase) || (a.i - b.i));

  const result = withIndex.map((w) => w.item);
  return topoSortCreateTables(result);
}

/** FK-aware ordering inside the CREATE TABLE phase. */
function topoSortCreateTables(items: Item[]): Item[] {
  const creates = items.filter((i) => /^CREATE\s+TABLE\b/i.test(i.sql));
  if (creates.length < 2) return items;

  const names = new Map<string, Item>();
  for (const c of creates) if (c.table) names.set(c.table.replace(/^public\./, ""), c);

  const deps = new Map<string, Set<string>>();
  for (const [name, item] of names) {
    const refs = new Set<string>();
    for (const m of item.sql.matchAll(/REFERENCES\s+("?[\w$]+"?(?:\.("?[\w$]+"?))?)/gi)) {
      const target = (m[2] ?? m[1] ?? "").replace(/"/g, "").replace(/^public\./, "");
      if (target && target !== name && names.has(target)) refs.add(target);
    }
    deps.set(name, refs);
  }

  const ordered: Item[] = [];
  const done = new Set<string>();
  const visit = (name: string, stack: Set<string>) => {
    if (done.has(name) || stack.has(name)) return; // cycle: emit as-is
    stack.add(name);
    for (const d of deps.get(name) ?? []) visit(d, stack);
    stack.delete(name);
    done.add(name);
    const item = names.get(name);
    if (item) ordered.push(item);
  };
  for (const name of names.keys()) visit(name, new Set());

  const out: Item[] = [];
  let injected = false;
  for (const item of items) {
    if (/^CREATE\s+TABLE\b/i.test(item.sql)) {
      if (!injected) { out.push(...ordered); injected = true; }
      continue;
    }
    out.push(item);
  }
  return out;
}

/* ──────────────────────── 4. idempotency rewrites ────────────────────────── */

export function qualify(table: string): string {
  const t = table.replace(/"/g, "");
  return t.includes(".") ? t : `public.${t}`;
}

export function makeIdempotent(sql: string): string {
  let s = sql.trim();

  // CREATE TABLE -> IF NOT EXISTS
  s = s.replace(/^CREATE\s+TABLE\s+(?!IF\s+NOT\s+EXISTS)/i, "CREATE TABLE IF NOT EXISTS ");
  // CREATE INDEX -> IF NOT EXISTS (also handles CONCURRENTLY / UNIQUE)
  s = s.replace(
    /^CREATE\s+(UNIQUE\s+)?INDEX\s+(CONCURRENTLY\s+)?(?!IF\s+NOT\s+EXISTS)/i,
    (_m, u = "", c = "") => `CREATE ${u}INDEX ${c}IF NOT EXISTS `,
  );
  // ADD COLUMN -> IF NOT EXISTS (every occurrence in a merged ALTER)
  s = s.replace(/ADD\s+COLUMN\s+(?!IF\s+NOT\s+EXISTS)/gi, "ADD COLUMN IF NOT EXISTS ");
  // DROP COLUMN / DROP TABLE / DROP INDEX -> IF EXISTS
  s = s.replace(/DROP\s+COLUMN\s+(?!IF\s+EXISTS)/gi, "DROP COLUMN IF EXISTS ");
  s = s.replace(/^DROP\s+TABLE\s+(?!IF\s+EXISTS)/i, "DROP TABLE IF EXISTS ");
  s = s.replace(/^DROP\s+INDEX\s+(?!IF\s+EXISTS)/i, "DROP INDEX IF EXISTS ");
  // CREATE FUNCTION -> CREATE OR REPLACE
  s = s.replace(/^CREATE\s+FUNCTION\b/i, "CREATE OR REPLACE FUNCTION");

  // CREATE TYPE ... AS ENUM has no IF NOT EXISTS.
  const enumM = /^CREATE\s+TYPE\s+(\S+)\s+AS\s+ENUM\s*\(([\s\S]*)\)$/i.exec(s);
  if (enumM) {
    return `DO $kodex$ BEGIN\n  CREATE TYPE ${enumM[1]} AS ENUM (${enumM[2]});\nEXCEPTION WHEN duplicate_object THEN NULL;\nEND $kodex$`;
  }

  // CREATE POLICY has no IF NOT EXISTS, and a silently differing policy is a
  // security bug. Drop-then-create is correct: the migration owns the policy.
  const polM = /^CREATE\s+POLICY\s+("?[\w$]+"?)\s+ON\s+(\S+)/i.exec(s);
  if (polM) {
    return `DROP POLICY IF EXISTS ${polM[1]} ON ${polM[2]};\n${s}`;
  }

  // CREATE TRIGGER likewise.
  const trgM = /^CREATE\s+TRIGGER\s+("?[\w$]+"?)[\s\S]*?\bON\s+(\S+)/i.exec(s);
  if (trgM) {
    return `DROP TRIGGER IF EXISTS ${trgM[1]} ON ${trgM[2]};\n${s}`;
  }

  // ADD CONSTRAINT has no IF NOT EXISTS.
  const conM = /^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(\S+)\s+ADD\s+CONSTRAINT\b/i.exec(s);
  if (conM) {
    return `DO $kodex$ BEGIN\n  ${s};\nEXCEPTION WHEN duplicate_object THEN NULL; WHEN duplicate_table THEN NULL;\nEND $kodex$`;
  }

  // CREATE EXTENSION -> IF NOT EXISTS
  s = s.replace(/^CREATE\s+EXTENSION\s+(?!IF\s+NOT\s+EXISTS)/i, "CREATE EXTENSION IF NOT EXISTS ");
  // CREATE SCHEMA -> IF NOT EXISTS
  s = s.replace(/^CREATE\s+SCHEMA\s+(?!IF\s+NOT\s+EXISTS)/i, "CREATE SCHEMA IF NOT EXISTS ");

  return s;
}

/** Schema-qualify bare table names so a surprising search_path cannot bite. */
export function qualifyStatement(sql: string): string {
  return sql
    .replace(/\b(ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?)(?!public\.|auth\.|storage\.|extensions\.)("?[A-Za-z_][\w$]*"?)(\s)/gi,
      (_m, head, name, tail) => `${head}public.${name}${tail}`)
    .replace(/\b(CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?)(?!public\.|auth\.|storage\.|extensions\.)("?[A-Za-z_][\w$]*"?)(\s*\()/gi,
      (_m, head, name, tail) => `${head}public.${name}${tail}`)
    .replace(/\b(ON\s+)(?!public\.|auth\.|storage\.|extensions\.|CONFLICT\b|DELETE\b|UPDATE\b)("?[A-Za-z_][\w$]*"?)(\s*(?:\(|FOR\b|USING\b|TO\b|$))/gi,
      (_m, head, name, tail) => `${head}public.${name}${tail}`);
}

/* ──────────────────────── 5. transaction wrapping ────────────────────────── */

export function isNonTransactional(sql: string): boolean {
  return /\bCONCURRENTLY\b/i.test(sql) || /^(VACUUM|REINDEX|CREATE\s+DATABASE)\b/i.test(sql.trim());
}

/* ───────────────────────────── 6. warnings ───────────────────────────────── */

export function statementWarnings(sql: string): string[] {
  const out: string[] = [];
  const s = stripForScan(sql);

  if (/ADD\s+COLUMN[^,;]*\bNOT\s+NULL\b/i.test(s) && !/\bDEFAULT\b/i.test(s)) {
    out.push("ADD COLUMN ... NOT NULL without a DEFAULT fails if the table already has rows. Add a DEFAULT, or backfill then set NOT NULL.");
  }
  if (/^DROP\s+(TABLE|COLUMN)/i.test(s) || /DROP\s+COLUMN/i.test(s)) {
    out.push("This migration drops data. It is irreversible on production — confirm with the user before they run it.");
  }
  if (/CREATE\s+POLICY[\s\S]*USING\s*\(\s*true\s*\)/i.test(s)) {
    out.push("A policy with USING (true) grants access to every row. Confirm that is intended.");
  }
  if (/^CREATE\s+TABLE\b/i.test(s)) {
    out.push("New table: on Supabase, remember to ENABLE ROW LEVEL SECURITY and add policies, or it is readable with the anon key.");
  }
  if (/ADD\s+CONSTRAINT[\s\S]*FOREIGN\s+KEY/i.test(s) && !/NOT\s+VALID/i.test(s)) {
    out.push("Adding a FOREIGN KEY takes an ACCESS EXCLUSIVE lock. On a large table, consider ADD CONSTRAINT ... NOT VALID followed by VALIDATE CONSTRAINT.");
  }
  if (/REFERENCES\s+auth\.users/i.test(s) && !/ON\s+DELETE/i.test(s)) {
    out.push("A foreign key to auth.users without ON DELETE CASCADE will block user deletion.");
  }
  return out;
}

/* ──────────────────────────── the compiler ───────────────────────────────── */

export function compileMigration(
  ledger: Ledger,
  opts: { idempotent?: boolean; includeRollback?: boolean; name: string },
): CompiledMigration {
  const idempotent = opts.idempotent !== false;
  const warnings: string[] = [];

  const source: Item[] = ledger.entries
    .filter((e) => e.ok && e.kind !== "query")
    .map((e) => ({ sql: normaliseStatement(e.sql), op: e.op, table: e.table }))
    .filter((e) => e.sql.length > 0)
    .filter((e) => {
      if (isShimOwned(e.sql)) {
        warnings.push("A statement targeting auth.*/storage.* was excluded: those objects are managed by Supabase.");
        return false;
      }
      return true;
    });

  const { items: coalesced, warnings: coWarn } = coalesce(source);
  warnings.push(...coWarn);

  const ordered = sortByPhase(coalesced);

  const transactional: string[] = [];
  const nonTransactional: string[] = [];

  for (const item of ordered) {
    let sql = qualifyStatement(item.sql);
    warnings.push(...statementWarnings(sql));
    if (idempotent) sql = makeIdempotent(sql);
    if (isNonTransactional(sql)) nonTransactional.push(`${sql};`);
    else transactional.push(`${sql};`);
  }

  const header = [
    "-- Kodex MCP migration",
    `-- generated: ${new Date().toISOString()}`,
    `-- session:   ${ledger.session_id}`,
    `-- baseline:  ${ledger.baseline.kind}${ledger.baseline.files.length ? ` (${ledger.baseline.files.length} file${ledger.baseline.files.length === 1 ? "" : "s"})` : ""}`,
    `-- name:      ${opts.name}`,
    "--",
    "-- HOW TO APPLY: open Supabase -> SQL Editor -> paste -> Run.",
    "-- Review it first. This file was generated from statements proven in a sandbox,",
    "-- but only you know what data lives in production.",
    "",
  ].join("\n");

  const body: string[] = [];
  if (transactional.length) {
    body.push("BEGIN;", "", ...transactional.map(indent), "", "COMMIT;");
  }
  if (nonTransactional.length) {
    body.push(
      "",
      "-- ─── Statements that CANNOT run inside a transaction ───",
      "-- Run these separately, one at a time:",
      ...nonTransactional,
    );
  }
  if (!transactional.length && !nonTransactional.length) {
    body.push("-- (no schema changes were recorded in this session)");
  }

  if (opts.includeRollback !== false) {
    const inverse = buildRollback(ordered);
    if (inverse.length) {
      body.push(
        "",
        "-- ─── ROLLBACK (commented; run manually if you need to undo this) ───",
        "-- BEGIN;",
        ...inverse.map((l) => `-- ${l}`),
        "-- COMMIT;",
      );
    }
  }

  const sql = `${header}${body.join("\n")}\n`;
  return {
    sql,
    statement_count: transactional.length + nonTransactional.length,
    statements: [...transactional, ...nonTransactional],
    non_transactional: nonTransactional,
    warnings: [...new Set(warnings)],
  };
}

function indent(s: string): string {
  return s.split("\n").map((l) => (l ? `  ${l}` : l)).join("\n");
}

export function buildRollback(items: Item[]): string[] {
  const out: string[] = [];
  for (const item of [...items].reverse()) {
    const s = item.sql;
    let m = /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(\S+?)\s*\(/i.exec(s);
    if (m) { out.push(`DROP TABLE IF EXISTS ${qualify(m[1]!)};`); continue; }

    m = /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(\S+)/i.exec(s);
    if (m) { out.push(`DROP INDEX IF EXISTS ${m[1]};`); continue; }

    if (item.op === "add_column" && item.table) {
      for (const c of s.matchAll(/ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?("?[\w$]+"?)/gi)) {
        out.push(`ALTER TABLE ${qualify(item.table)} DROP COLUMN IF EXISTS ${c[1]};`);
      }
      continue;
    }

    m = /^CREATE\s+POLICY\s+("?[\w$]+"?)\s+ON\s+(\S+)/i.exec(s);
    if (m) { out.push(`DROP POLICY IF EXISTS ${m[1]} ON ${m[2]};`); continue; }

    m = /^CREATE\s+TYPE\s+(\S+)\s+AS\s+ENUM/i.exec(s);
    if (m) { out.push(`DROP TYPE IF EXISTS ${m[1]};`); continue; }
  }
  return out;
}

export function migrationFilename(name: string): string {
  const ts = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z").replace("T", "T");
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 60);
  return `${ts}_${slug || "migration"}.sql`;
}
