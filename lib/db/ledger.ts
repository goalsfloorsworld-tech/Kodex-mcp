import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LEDGER_BRANCH, LIMITS, SKIP_CI } from "@/lib/config/constants";
import { env } from "@/lib/config/env";
import { ensureLedgerBranch } from "@/lib/github/branch";
import { type GH, type RepoRef } from "@/lib/github/client";
import type { SqlKind } from "@/lib/guards/sql";
import { httpStatus } from "@/lib/mcp/errors";

export type LedgerOp =
  | "create_table" | "add_column" | "drop_column" | "drop_table" | "create_index"
  | "create_policy" | "drop_policy" | "enable_rls" | "create_type" | "create_function"
  | "create_trigger" | "add_constraint" | "create_extension" | "insert" | "update" | "other";

export type LedgerEntry = {
  i: number;
  ts: string;
  sql: string;
  kind: SqlKind;
  table?: string;
  op: LedgerOp;
  ok: boolean;
  error?: { code: string; message: string };
};

export type Ledger = {
  v: 1;
  session_id: string;
  created_at: string;
  repo_full_name: string;
  repo_ref: string;
  baseline: { kind: string; files: string[]; sha: string };
  entries: LedgerEntry[];
  compacted_at?: string;
};

export function newSessionId(): string {
  return `s_${Math.random().toString(36).slice(2, 8)}`;
}

export function repoNamespaceSlug(repoFullName = "local"): string {
  return repoFullName.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "__") || "local";
}

export function ledgerPath(sessionId: string, repoFullName = "local"): string {
  return `.kodex/sessions/${repoNamespaceSlug(repoFullName)}/${sessionId}.json`;
}

export function ledgerHash(l: Ledger): string {
  return createHash("sha256")
    .update(l.repo_full_name)
    .update(l.baseline.sha)
    .update(String(l.entries.filter((e) => e.ok).length))
    .update(l.entries.filter((e) => e.ok).map((e) => e.sql).join(";"))
    .digest("hex")
    .slice(0, 16);
}

export function emptyLedger(
  sessionId: string,
  repoRef: string,
  baseline: Ledger["baseline"],
  repoFullName = "local",
): Ledger {
  return {
    v: 1,
    session_id: sessionId,
    created_at: new Date().toISOString(),
    repo_full_name: repoFullName,
    repo_ref: repoRef,
    baseline,
    entries: [],
  };
}

/** Parse a statement's target table and operation, for coalescing later. */
export function describeStatement(sql: string): { op: LedgerOp; table?: string } {
  const s = sql.replace(/\s+/g, " ").trim();
  const ident = "(?:\"[^\"]+\"|[A-Za-z_][\\w$]*)(?:\\.(?:\"[^\"]+\"|[A-Za-z_][\\w$]*))?";

  const m = (re: RegExp) => re.exec(s);

  let r = m(new RegExp(`^CREATE\\s+(?:OR\\s+REPLACE\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${ident})`, "i"));
  if (r) return { op: "create_table", table: unquote(r[1]!) };

  r = m(new RegExp(`^ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?(${ident})`, "i"));
  if (r) {
    const table = unquote(r[1]!);
    if (/\bENABLE\s+ROW\s+LEVEL\s+SECURITY\b/i.test(s)) return { op: "enable_rls", table };
    if (/\bADD\s+COLUMN\b/i.test(s)) return { op: "add_column", table };
    if (/\bDROP\s+COLUMN\b/i.test(s)) return { op: "drop_column", table };
    if (/\bADD\s+CONSTRAINT\b/i.test(s)) return { op: "add_constraint", table };
    return { op: "other", table };
  }

  r = m(new RegExp(`^DROP\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(${ident})`, "i"));
  if (r) return { op: "drop_table", table: unquote(r[1]!) };

  r = m(new RegExp(`^CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(?:CONCURRENTLY\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?(${ident})`, "i"));
  if (r) return { op: "create_index", table: tableOfIndex(s) };

  r = m(new RegExp(`^CREATE\\s+POLICY\\s+(${ident})\\s+ON\\s+(${ident})`, "i"));
  if (r) return { op: "create_policy", table: unquote(r[2]!) };

  r = m(new RegExp(`^DROP\\s+POLICY\\s+(?:IF\\s+EXISTS\\s+)?(${ident})\\s+ON\\s+(${ident})`, "i"));
  if (r) return { op: "drop_policy", table: unquote(r[2]!) };

  if (/^CREATE\s+(OR\s+REPLACE\s+)?FUNCTION\b/i.test(s)) return { op: "create_function" };
  if (/^CREATE\s+(OR\s+REPLACE\s+)?TRIGGER\b/i.test(s)) return { op: "create_trigger" };
  if (/^CREATE\s+TYPE\b/i.test(s)) return { op: "create_type" };
  if (/^CREATE\s+EXTENSION\b/i.test(s)) return { op: "create_extension" };
  if (/^INSERT\s+INTO\b/i.test(s)) return { op: "insert", table: unquote(m(new RegExp(`^INSERT\\s+INTO\\s+(${ident})`, "i"))?.[1] ?? "") || undefined };
  if (/^UPDATE\b/i.test(s)) return { op: "update", table: unquote(m(new RegExp(`^UPDATE\\s+(${ident})`, "i"))?.[1] ?? "") || undefined };

  return { op: "other" };
}

function tableOfIndex(s: string): string | undefined {
  const r = /\bON\s+(?:ONLY\s+)?("[^"]+"|[A-Za-z_][\w$]*(?:\.(?:"[^"]+"|[A-Za-z_][\w$]*))?)/i.exec(s);
  return r ? unquote(r[1]!) : undefined;
}

export function unquote(id: string): string {
  return id.split(".").map((p) => p.replace(/^"|"$/g, "")).join(".");
}

/* ───────────────────────── persistence (tier 1: GitHub) ──────────────────── */

type StoredFile = { sha: string; content: string };

async function readLedgerFile(gh: GH, target: RepoRef, path: string): Promise<StoredFile | null> {
  const { owner, repo } = target;
  try {
    const res = await gh.rest.repos.getContent({ owner, repo, path, ref: LEDGER_BRANCH });
    const d = res.data as { sha?: string; content?: string; encoding?: string };
    if (!d.sha || !d.content) return null;
    return { sha: d.sha, content: Buffer.from(d.content, "base64").toString("utf8") };
  } catch (e) {
    if (httpStatus(e) === 404) return null;
    throw e;
  }
}

export async function loadLedger(gh: GH, target: RepoRef, sessionId: string): Promise<Ledger | null> {
  try {
    const file = await readLedgerFile(gh, target, ledgerPath(sessionId, target.fullName));
    if (!file) return null;
    const parsed = JSON.parse(file.content) as Ledger;
    if (parsed?.v !== 1) return null;
    if (parsed.repo_full_name && parsed.repo_full_name.toLowerCase() !== target.fullName.toLowerCase()) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Persist the ledger to the orphan `kodex/sessions` branch of the target repo.
 *
 * Every automated commit message ends with [skip ci] so Vercel and GitHub
 * Actions never build ledger noise.
 */
export async function saveLedger(gh: GH, target: RepoRef, ledger: Ledger): Promise<void> {
  const { owner, repo } = target;
  await ensureLedgerBranch(gh, target);

  const path = ledgerPath(ledger.session_id, target.fullName);
  const existing = await readLedgerFile(gh, target, path).catch(() => null);
  const content = Buffer.from(JSON.stringify(ledger, null, 1), "utf8").toString("base64");

  await gh.rest.repos.createOrUpdateFileContents({
    owner,
    repo,
    path,
    branch: LEDGER_BRANCH,
    message: `chore(kodex): sandbox ledger ${ledger.session_id} #${ledger.entries.length} ${SKIP_CI}`,
    content,
    ...(existing?.sha ? { sha: existing.sha } : {}),
  });
}

/* ───────────────────────── tier 2: /tmp warm cache ───────────────────────── */

const CACHE_DIR = join(tmpdir(), "kodex");

export function cacheFilePath(sessionId: string, repoFullName = "local"): string {
  return join(CACHE_DIR, repoNamespaceSlug(repoFullName), `${sessionId}.json`);
}

export async function readCachedLedger(
  sessionId: string,
  repoFullName = "local",
): Promise<Ledger | null> {
  try {
    const raw = await readFile(cacheFilePath(sessionId, repoFullName), "utf8");
    const parsed = JSON.parse(raw) as Ledger;
    if (parsed?.v !== 1) return null;
    if (parsed.repo_full_name && parsed.repo_full_name.toLowerCase() !== repoFullName.toLowerCase()) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/** Fire-and-forget. A cache miss costs time, never correctness. */
export async function writeCachedLedger(ledger: Ledger): Promise<void> {
  try {
    const file = cacheFilePath(ledger.session_id, ledger.repo_full_name);
    await mkdir(join(CACHE_DIR, repoNamespaceSlug(ledger.repo_full_name)), { recursive: true });
    await writeFile(file, JSON.stringify(ledger), "utf8");
  } catch {
    /* ignore */
  }
}

export function shouldCompact(ledger: Ledger): boolean {
  return ledger.entries.filter((e) => e.ok).length > LIMITS.LEDGER_COMPACT_AT;
}

export const LEDGER_BRANCH_NAME = LEDGER_BRANCH;
export const LEDGER_ENABLED = () => Boolean(env.GITHUB_TOKEN);
