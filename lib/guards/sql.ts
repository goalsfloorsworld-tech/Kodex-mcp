import { ALLOWED_EXTENSIONS } from "@/lib/config/constants";
import { ToolError } from "@/lib/mcp/errors";

/**
 * Split SQL into statements, aware of:
 *   - line comments  (-- ...)
 *   - block comments (/* ... *\/), nested
 *   - single quotes with '' escapes
 *   - double-quoted identifiers
 *   - dollar quoting ($$ ... $$ and $tag$ ... $tag$)
 *
 * The dollar-quote case is the one that matters: a naive split on ';' tears
 * every Supabase trigger function in half.
 */
export function splitStatements(sql: string): string[] {
  const out: string[] = [];
  let buf = "";
  let i = 0;
  const n = sql.length;

  while (i < n) {
    const ch = sql[i]!;
    const two = sql.slice(i, i + 2);

    if (two === "--") {
      const nl = sql.indexOf("\n", i);
      const end = nl === -1 ? n : nl;
      buf += sql.slice(i, end);
      i = end;
      continue;
    }
    if (two === "/*") {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (sql.slice(j, j + 2) === "/*") { depth++; j += 2; continue; }
        if (sql.slice(j, j + 2) === "*/") { depth--; j += 2; continue; }
        j++;
      }
      buf += sql.slice(i, j);
      i = j;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let j = i + 1;
      while (j < n) {
        if (sql[j] === quote) {
          if (sql[j + 1] === quote) { j += 2; continue; }
          j++;
          break;
        }
        j++;
      }
      buf += sql.slice(i, j);
      i = j;
      continue;
    }
    if (ch === "$") {
      const m = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(sql.slice(i));
      if (m) {
        const tag = m[0];
        const close = sql.indexOf(tag, i + tag.length);
        const end = close === -1 ? n : close + tag.length;
        buf += sql.slice(i, end);
        i = end;
        continue;
      }
    }
    if (ch === ";") {
      const t = buf.trim();
      if (t) out.push(t);
      buf = "";
      i++;
      continue;
    }
    buf += ch;
    i++;
  }
  const last = buf.trim();
  if (last) out.push(last);
  return out;
}

/** Strip comments and collapse whitespace, for keyword inspection only. */
export function stripForScan(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Statements that are refused in BOTH modes, whatever flags the caller passes. */
const ABSOLUTE_DENY: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bDROP\s+DATABASE\b/i, "DROP DATABASE"],
  [/\bDROP\s+SCHEMA\s+public\b/i, "DROP SCHEMA public"],
  [/\bALTER\s+SYSTEM\b/i, "ALTER SYSTEM"],
  [/\bCREATE\s+SUBSCRIPTION\b/i, "CREATE SUBSCRIPTION"],
  [/\bCOPY\b[\s\S]*\bPROGRAM\b/i, "COPY ... PROGRAM"],
  [/\bpg_read_(binary_)?file\b/i, "pg_read_file"],
  [/\bpg_ls_dir\b/i, "pg_ls_dir"],
  [/\blo_(import|export)\b/i, "large-object file access"],
  [/\bdblink(_connect)?\b/i, "dblink"],
  [/\bpg_(authid|shadow)\b/i, "pg_authid / pg_shadow"],
];

export type SqlKind = "ddl" | "dml" | "query" | "other";

export function classifyStatement(sql: string): SqlKind {
  const s = stripForScan(sql).toUpperCase();
  if (/^(SELECT|WITH|EXPLAIN|SHOW|VALUES|TABLE)\b/.test(s)) return "query";
  if (/^(INSERT|UPDATE|DELETE|MERGE|TRUNCATE|COPY)\b/.test(s)) return "dml";
  if (/^(CREATE|ALTER|DROP|COMMENT|GRANT|REVOKE|DO|SET)\b/.test(s)) return "ddl";
  return "other";
}

/** True for statements that can lose data on a REAL database. */
export function isDestructive(sql: string): boolean {
  const s = stripForScan(sql);
  if (/^\s*DROP\s+(TABLE|COLUMN|SCHEMA|TYPE|INDEX|VIEW|FUNCTION|TRIGGER|POLICY)/i.test(s)) return true;
  if (/^\s*TRUNCATE\b/i.test(s)) return true;
  if (/\bALTER\s+TABLE\b[\s\S]*\bDROP\s+COLUMN\b/i.test(s)) return true;
  if (/^\s*(DELETE\s+FROM|UPDATE)\b/i.test(s) && !/\bWHERE\b/i.test(s)) return true;
  return false;
}

export function assertSqlAllowed(sql: string): void {
  const scan = stripForScan(sql);
  for (const [re, label] of ABSOLUTE_DENY) {
    if (re.test(scan)) {
      throw new ToolError("SQL_ERROR", `Refused: "${label}" is never permitted.`,
        "This statement is blocked by policy in both sandbox and staging modes. Rewrite without it.");
    }
  }
  const ext = /\bCREATE\s+EXTENSION\b(?:\s+IF\s+NOT\s+EXISTS)?\s+"?([A-Za-z0-9_-]+)"?/i.exec(scan);
  if (ext?.[1] && !ALLOWED_EXTENSIONS.has(ext[1].toLowerCase())) {
    throw new ToolError("SQL_ERROR",
      `Refused: extension "${ext[1]}" is not in the sandbox allow-list.`,
      `Allowed: ${[...ALLOWED_EXTENSIONS].join(", ")}. If your production database has this extension, write the migration by hand and skip the sandbox for it.`);
  }
}
