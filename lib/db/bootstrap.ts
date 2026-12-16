import { createHash } from "node:crypto";
import { LIMITS } from "@/lib/config/constants";
import { env } from "@/lib/config/env";
import { type GH, type RepoRef, pMap, requireRepo } from "@/lib/github/client";
import { globToRegExp } from "@/lib/github/tree";

export type SchemaSource = {
  kind: "supabase_migrations" | "supabase_schema" | "prisma_migrations" | "prisma_schema"
      | "drizzle" | "generic_sql" | "explicit" | "none";
  files: string[];
  sql: string;
  sha: string;
  fidelity: "exact" | "approximate" | "empty";
  warnings: string[];
};

type Probe = {
  kind: SchemaSource["kind"];
  match: (p: string) => boolean;
  sort?: (a: string, b: string) => number;
};

const PROBES: Probe[] = [
  { kind: "supabase_migrations", match: (p) => /^supabase\/migrations\/.+\.sql$/.test(p) },
  { kind: "supabase_schema", match: (p) => /^supabase\/schema\.sql$/.test(p) },
  { kind: "prisma_migrations", match: (p) => /^prisma\/migrations\/.+\/migration\.sql$/.test(p) },
  { kind: "drizzle", match: (p) => /^drizzle\/.+\.sql$/.test(p) },
  { kind: "generic_sql", match: (p) => /^(db|sql|database|migrations)\/.*\.sql$/.test(p) },
  { kind: "generic_sql", match: (p) => /^schema\.sql$/.test(p) },
  { kind: "prisma_schema", match: (p) => /^prisma\/schema\.prisma$/.test(p) },
];

export async function discoverSchema(gh: GH, ref: string, target?: RepoRef): Promise<SchemaSource> {
  const { owner, repo } = target ?? requireRepo();
  const warnings: string[] = [];

  let paths: string[] = [];
  try {
    const head = await gh.rest.repos.getCommit({ owner, repo, ref });
    const tree = await gh.rest.git.getTree({
      owner, repo, tree_sha: head.data.sha, recursive: "1",
    });
    paths = (tree.data.tree ?? [])
      .filter((t) => t.type === "blob" && typeof t.path === "string")
      .map((t) => t.path as string);
  } catch {
    return empty(["Could not read the repository tree; starting with an empty database."]);
  }

  let kind: SchemaSource["kind"] = "none";
  let files: string[] = [];

  if (env.SCHEMA_SOURCE) {
    const re = globToRegExp(env.SCHEMA_SOURCE);
    files = paths.filter((p) => p === env.SCHEMA_SOURCE || re.test(p)).sort();
    if (files.length) kind = "explicit";
    else warnings.push(`SCHEMA_SOURCE="${env.SCHEMA_SOURCE}" matched no files; falling back to auto-detection.`);
  }

  if (!files.length) {
    for (const probe of PROBES) {
      const hits = paths.filter(probe.match).sort(probe.sort ?? ((a, b) => a.localeCompare(b)));
      if (hits.length) { kind = probe.kind; files = hits; break; }
    }
  }

  if (!files.length) {
    return empty([
      "No schema file was detected in the repository. The sandbox starts empty — create your tables with test_sql_query, or set SCHEMA_SOURCE.",
    ]);
  }

  if (files.length > LIMITS.SCHEMA_MAX_FILES) {
    warnings.push(`Found ${files.length} schema files; using the most recent ${LIMITS.SCHEMA_MAX_FILES}.`);
    files = files.slice(-LIMITS.SCHEMA_MAX_FILES);
  }

  const settled = await pMap(files, async (path) => {
    const res = await gh.rest.repos.getContent({ owner, repo, path, ref });
    const d = res.data as { content?: string; encoding?: string };
    if (!d.content || d.encoding !== "base64") return "";
    return Buffer.from(d.content, "base64").toString("utf8");
  }, 6);

  const parts: string[] = [];
  let bytes = 0;
  for (const r of settled) {
    if (r.status !== "fulfilled" || !r.value) continue;
    bytes += Buffer.byteLength(r.value, "utf8");
    if (bytes > LIMITS.SCHEMA_MAX_BYTES) {
      warnings.push("Schema exceeded the 2MB budget; later files were skipped.");
      break;
    }
    parts.push(r.value);
  }

  let sql = parts.join("\n\n");
  let fidelity: SchemaSource["fidelity"] = "exact";

  if (kind === "prisma_schema") {
    const translated = translatePrisma(sql);
    sql = translated.sql;
    fidelity = "approximate";
    warnings.push(
      "This repository has prisma/schema.prisma but no SQL migrations. The schema was translated approximately; composite keys, native type attributes and Unsupported() fields may be missing.",
      ...translated.warnings,
    );
  }

  // Extensions PGlite cannot provide are neutralised for the BASELINE replay only.
  // The user's own statements are never rewritten: real Supabase does have them.
  const { sql: safeSql, removed } = neutraliseExtensions(sql);
  if (removed.length) {
    warnings.push(
      `Extensions not available in the sandbox were skipped while loading the baseline: ${removed.join(", ")}. Your own migration statements are unaffected.`,
    );
  }

  return {
    kind,
    files,
    sql: safeSql,
    sha: createHash("sha256").update(safeSql).digest("hex").slice(0, 16),
    fidelity,
    warnings,
  };
}

function empty(warnings: string[]): SchemaSource {
  return { kind: "none", files: [], sql: "", sha: "empty", fidelity: "empty", warnings };
}

import { SANDBOX_LOADABLE_EXTENSIONS } from "@/lib/config/constants";

export function neutraliseExtensions(sql: string): { sql: string; removed: string[] } {
  const removed: string[] = [];
  const out = sql.replace(
    /^[ \t]*CREATE\s+EXTENSION\s+(?:IF\s+NOT\s+EXISTS\s+)?"?([A-Za-z0-9_-]+)"?[^;]*;/gim,
    (match, name: string) => {
      if (SANDBOX_LOADABLE_EXTENSIONS.has(name.toLowerCase())) return match;
      removed.push(name);
      return `-- [kodex] skipped in sandbox: ${match.trim().replace(/\n/g, " ")}`;
    },
  );
  return { sql: out, removed: [...new Set(removed)] };
}

/* ──────────────────────── minimal Prisma -> SQL translator ───────────────── */

const SCALARS: Record<string, string> = {
  String: "text", Int: "integer", BigInt: "bigint", Float: "double precision",
  Decimal: "numeric", Boolean: "boolean", DateTime: "timestamptz", Json: "jsonb",
  Bytes: "bytea",
};

export function translatePrisma(schema: string): { sql: string; warnings: string[] } {
  const warnings: string[] = [];
  const out: string[] = [];

  for (const m of schema.matchAll(/enum\s+(\w+)\s*\{([^}]*)\}/g)) {
    const name = m[1]!;
    const values = (m[2] ?? "").split(/\r?\n/).map((l) => l.trim())
      .filter((l) => l && !l.startsWith("//") && !l.startsWith("@"));
    if (values.length) {
      out.push(`CREATE TYPE "${name}" AS ENUM (${values.map((v) => `'${v}'`).join(", ")});`);
    }
  }

  for (const m of schema.matchAll(/model\s+(\w+)\s*\{([\s\S]*?)\n\}/g)) {
    const model = m[1]!;
    const body = m[2] ?? "";
    const lines = body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

    let tableName = model.toLowerCase();
    const cols: string[] = [];
    const extras: string[] = [];

    for (const line of lines) {
      if (line.startsWith("//")) continue;
      const mapTable = /^@@map\("([^"]+)"\)/.exec(line);
      if (mapTable) { tableName = mapTable[1]!; continue; }
      if (line.startsWith("@@index")) continue;
      if (line.startsWith("@@")) {
        if (line.startsWith("@@id") || line.startsWith("@@unique")) {
          warnings.push(`${model}: composite ${line.slice(0, 20)} was not translated.`);
        }
        continue;
      }

      const f = /^(\w+)\s+(\w+)(\[\])?(\?)?(.*)$/.exec(line);
      if (!f) continue;
      const [, fname, ftype, isList, optional, rest = ""] = f;
      if (isList) continue;                       // relation arrays have no column
      if (/@relation/.test(rest) && !SCALARS[ftype!]) continue;
      if (!SCALARS[ftype!] && !schema.includes(`enum ${ftype}`)) continue;

      const colName = /@map\("([^"]+)"\)/.exec(rest)?.[1] ?? fname!;
      const pgType = SCALARS[ftype!] ?? `"${ftype}"`;
      const parts = [`  "${colName}" ${pgType}`];
      if (!optional) parts.push("NOT NULL");
      if (/@id\b/.test(rest)) parts.push("PRIMARY KEY");
      if (/@unique\b/.test(rest)) parts.push("UNIQUE");
      if (/@default\(now\(\)\)/.test(rest)) parts.push("DEFAULT now()");
      else if (/@default\((uuid|cuid)\(\)\)/.test(rest)) parts.push("DEFAULT gen_random_uuid()");
      else if (/@default\(autoincrement\(\)\)/.test(rest)) parts.push("GENERATED BY DEFAULT AS IDENTITY");
      else {
        const def = /@default\(([^)]+)\)/.exec(rest)?.[1];
        if (def) parts.push(`DEFAULT ${/^(true|false|\d+(\.\d+)?)$/.test(def) ? def : `'${def.replace(/^"|"$/g, "")}'`}`);
      }
      cols.push(parts.join(" "));
    }

    if (cols.length) {
      out.push(`CREATE TABLE IF NOT EXISTS "${tableName}" (\n${cols.join(",\n")}\n);`);
      out.push(...extras);
    }
  }

  if (out.length === 0) {
    warnings.push("Prisma translation produced no tables. Paste your schema SQL into test_sql_query to seed the sandbox.");
  }
  return { sql: out.join("\n\n"), warnings };
}
