# 04 — Database Sandbox & Migrations

The hardest part of this project. Everything else is API orchestration; this is where serverless statelessness actually hurts.

**Goal:** the AI can iterate on schema changes as if it had a real Postgres, and the human ends up with one reviewed `migration.sql` — without production ever being touched by a machine.

---

## 1. Mode selection

```ts
// lib/db/mode.ts
export type DbMode = "embedded_pglite" | "staging_postgres" | "unavailable";

export function resolveMode(): DbMode {
  if (process.env.STAGING_DB_URL) return "staging_postgres";
  return "embedded_pglite";   // always available; zero config
}
```

| | **Mode A — Embedded sandbox** | **Mode B — Staging database** |
|---|---|---|
| Config | none | `STAGING_DB_URL` |
| Engine | `@electric-sql/pglite` 0.6.3 (Postgres 17 compiled to WASM), in-memory | real Postgres (2nd free Supabase project, or a Neon branch) |
| Data | schema only, empty tables (optionally seeded) | real-ish test data |
| Durability | ledger-replay (§3) | the database itself |
| Preview URL usefulness | app builds and renders, DB calls return empty | **the preview URL is fully functional** |
| Extensions | `pgvector`, `uuid-ossp`, `pg_trgm`, `citext`, … via PGlite extension packages | whatever the host offers |
| Supabase-specific (`auth.uid()`, `auth.users`, `storage.*`) | **shimmed** (§2.4) | genuinely present on a Supabase staging project |
| Cost | free | free tier, but a second project to create |
| Latency per call | ~400“800 ms cold WASM boot + replay | ~40“120 ms network |

Mode A is the default because the 1-click promise is the product. Mode B is the upgrade for anyone who wants the preview URL to actually work, and the README pitches it as "10 extra minutes, massively better previews".

---

## 2. Mode A — the embedded PGlite sandbox

### 2.1 Instantiation

```ts
// lib/db/pglite.ts
import type { PGlite } from "@electric-sql/pglite";

let cached: { db: PGlite; sessionId: string; ledgerHash: string } | null = null;

export async function getSandbox(sessionId: string, ledgerHash: string) {
  // Warm invocation on the same instance with an unchanged ledger -> reuse.
  if (cached && cached.sessionId === sessionId && cached.ledgerHash === ledgerHash) {
    return cached.db;
  }
  // Lazy import: GitHub/Vercel tools must never pay the WASM cost.
  const { PGlite } = await import("@electric-sql/pglite");
  const db = await new PGlite();            // in-memory; NOT dataDir (/tmp is per-instance)
  await db.exec(`SET statement_timeout = '10s';`);
  cached = { db, sessionId, ledgerHash };
  return db;
}
```

Why **in-memory** and not `new PGlite("/tmp/kodex/s_x")`:
- `/tmp` is per-instance. Two consecutive tool calls routinely land on different instances, so a `/tmp` dataDir would be a *lie* — present sometimes, absent others, which is worse than never.
- `/tmp` survives only until the instance is recycled (minutes to hours, unpredictable).
- In-memory + replay is deterministic. Determinism is worth more than the 300 ms we would occasionally save.

`/tmp` *is* used, but only as an opportunistic cache (§3.5), where a miss costs nothing but time.

### 2.2 Bootstrapping the baseline schema from the repo

On a cache miss, the sandbox is built from the repo, in this discovery order. First match wins; the chosen source is reported in every DB tool response so the model knows what it is looking at.

| Priority | Source | Detection | Handling |
|---|---|---|---|
| 0 | `SCHEMA_SOURCE` env var | explicit | read that exact path (file or glob) |
| 1 | `supabase/migrations/*.sql` | dir exists | sort lexicographically (Supabase timestamps sort correctly), concatenate, execute in order |
| 2 | `supabase/schema.sql` | file exists | execute |
| 3 | `prisma/migrations/*/migration.sql` | dir exists | sort by folder name, concatenate |
| 4 | `drizzle/*.sql` or `drizzle/meta/_journal.json` | exists | follow journal order if present, else lexicographic |
| 5 | `db/schema.sql`, `schema.sql`, `sql/schema.sql`, `migrations/*.sql` | exists | execute |
| 6 | `prisma/schema.prisma` **only** | exists | ⚠️ see §2.3 |
| 7 | nothing found | — | empty DB + a `warnings` entry telling the model to create tables from scratch |

```ts
// lib/db/bootstrap.ts  (sketch)
export async function discoverSchemaSources(gh: GH, ref: string): Promise<SchemaSource> {
  if (env.SCHEMA_SOURCE) return readGlob(gh, ref, env.SCHEMA_SOURCE);
  const tree = await cachedTree(gh, ref);                   // reuses scan_repo_structure's tree
  for (const probe of PROBES) {                              // ordered list above
    const hits = tree.filter(probe.match).sort(probe.sort);
    if (hits.length) return { kind: probe.kind, files: hits.slice(0, 50) };
  }
  return { kind: "none", files: [] };
}
```

Guards: at most **50** schema files, **2 MB** total. Beyond that we take the newest 50 and warn — a repo with 200 migrations does not need all of them replayed for the model to reason about the current shape, and the per-call budget matters more.

### 2.3 Prisma-only repos (the honest limitation)

`schema.prisma` is not SQL. Translating it properly means running `prisma migrate diff`, which needs the Prisma engine binary — too large and too slow for a serverless function.

**What we do instead,** in priority order:
1. If `prisma/migrations/**/migration.sql` exists → use those (this is the common case; Prisma writes SQL).
2. Else, run a **minimal built-in translator** covering the 80 % case: `model` → `CREATE TABLE`, scalar types (`String`→`text`, `Int`→`integer`, `BigInt`→`bigint`, `Float`→`double precision`, `Decimal`→`numeric`, `Boolean`→`boolean`, `DateTime`→`timestamptz`, `Json`→`jsonb`, `Bytes`→`bytea`), `@id`→PK, `@unique`→UNIQUE, `@default(now())`→`DEFAULT now()`, `@default(uuid())`→`DEFAULT gen_random_uuid()`, `@relation`→FK, `enum`→`CREATE TYPE … AS ENUM`, `@@index`→`CREATE INDEX`, `@@map`/`@map`→ table/column renames.
3. Report `"bootstrap_fidelity": "approximate"` and list what was skipped (`@@id` composite keys beyond 2 columns, `Unsupported()`, native type attributes, multi-schema).
4. If translation fails outright, return an empty DB plus a `warnings` entry: *"Prisma-only repo and translation failed. Paste your schema SQL into test_sql_query to seed the sandbox, or set SCHEMA_SOURCE."*

This is documented in the README as a known limitation rather than hidden. Prisma users who want full fidelity should commit SQL migrations (which Prisma does by default anyway).

### 2.4 Supabase shims

A migration that references `auth.uid()` or `auth.users` will fail on bare PGlite. Before replaying the baseline we inject a **shim prelude**:

```sql
-- lib/db/shims/supabase.sql  (executed before any repo schema)
CREATE SCHEMA IF NOT EXISTS auth;
CREATE SCHEMA IF NOT EXISTS storage;
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto;        -- gen_random_uuid()

CREATE TABLE IF NOT EXISTS auth.users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text UNIQUE,
  raw_user_meta_data jsonb DEFAULT '{}'::jsonb,
  created_at    timestamptz DEFAULT now()
);

CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid
  LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
CREATE OR REPLACE FUNCTION auth.role() RETURNS text
  LANGUAGE sql STABLE AS $$ SELECT coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), 'anon') $$;
CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb
  LANGUAGE sql STABLE AS $$ SELECT coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb) $$;

DO $$ BEGIN CREATE ROLE anon;           EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE authenticated;  EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE service_role;   EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS storage.buckets (
  id text PRIMARY KEY, name text NOT NULL, public boolean DEFAULT false,
  created_at timestamptz DEFAULT now()
);
CREATE TABLE IF NOT EXISTS storage.objects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bucket_id text REFERENCES storage.buckets(id),
  name text, owner uuid, metadata jsonb, created_at timestamptz DEFAULT now()
);
```

**Critical rule:** the shim prelude is never written into `migration.sql`. The ledger records only statements the user issued, and the compiler strips anything whose target is `auth.*`, `storage.*`, or `extensions.*` unless the user explicitly wrote it. Shipping a migration that tries to `CREATE TABLE auth.users` into real Supabase would be a disaster.

### 2.5 Extensions

PGlite ships extensions as separate imports. Load on demand by scanning the baseline SQL for `CREATE EXTENSION`:

```ts
const EXT_MAP = {
  vector:     () => import("@electric-sql/pglite/vector"),
  pg_trgm:    () => import("@electric-sql/pglite/contrib/pg_trgm"),
  citext:     () => import("@electric-sql/pglite/contrib/citext"),
  "uuid-ossp":() => import("@electric-sql/pglite/contrib/uuid_ossp"),
  pgcrypto:   () => import("@electric-sql/pglite/contrib/pgcrypto"),
  hstore:     () => import("@electric-sql/pglite/contrib/hstore"),
  btree_gin:  () => import("@electric-sql/pglite/contrib/btree_gin"),
};
```
Unknown extensions (`pg_cron`, `pgsodium`, `http`, `postgis`, `wrappers`) are **neutralised**: the `CREATE EXTENSION` line is commented out of the *baseline* replay only, and a warning is emitted. The statement is left untouched in the user's own ledger/migration, because the real Supabase does have it. This is the difference between "the sandbox is approximate" and "the migration is wrong".

---

## 3. Surviving statelessness: the session ledger

This is the central mechanism. Read it carefully — every DB guarantee depends on it.

### 3.1 The model

A sandbox session is **not** a live database. It is:

```
sandbox_state  =  replay( supabase_shims
                        + baseline_schema_from_repo@ref
                        + ledger[0..n] )
```

The ledger is an append-only list of the statements the AI has run with `record:true`. Reconstruct the state by replaying it. Deterministic, portable across instances, and — the payoff — **the ledger is already the migration**. `generate_migration_file` is a pure function of the ledger.

### 3.2 Ledger shape

```ts
type LedgerEntry = {
  i: number;                  // ordinal
  ts: string;                 // ISO
  sql: string;                // normalised single statement
  kind: "ddl" | "dml" | "query";
  table?: string;             // parsed target, for coalescing
  op?: "create_table" | "add_column" | "drop_column" | "create_index"
     | "create_policy" | "enable_rls" | "create_type" | "create_function"
     | "create_trigger" | "add_constraint" | "insert" | "update" | "other";
  ok: boolean;                // failed statements are recorded but excluded from replay+migration
  error?: { code: string; message: string };
};

type Ledger = {
  v: 1;
  session_id: string;         // "s_" + 6 chars base36
  created_at: string;
  repo_ref: string;           // branch/SHA the baseline was read from — invalidates on change
  baseline: { kind: string; files: string[]; sha: string };  // sha = hash of concatenated baseline SQL
  entries: LedgerEntry[];
};
```

### 3.3 Where the ledger lives — three tiers

| Tier | Store | Lifetime | Why |
|---|---|---|---|
| **1 — Durable (source of truth)** | A JSON file in the **repo itself**, on the preview branch: `.kodex/sessions/<session_id>.json` | until deleted | GitHub is already an authenticated dependency. **Zero extra configuration** — no Redis, no Blob, no KV. Survives instance death, region change, and redeploys of the MCP server. Visible and auditable by the human. |
| **2 — Warm cache** | `/tmp/kodex/<session_id>.json` + `/tmp/kodex/<session_id>.tar.gz` (a `db.dumpDataDir()` snapshot) | instance lifetime | Skips both the GitHub round trip and the replay on a warm hit. Pure optimisation. |
| **3 — Client echo** | `session_id` in every tool's args/returns | the conversation | The model carries the handle; the server carries the data. |

**Tier 1 details.** The ledger is committed with the Contents API (`PUT /repos/{o}/{r}/contents/.kodex/sessions/{id}.json`), one tiny commit per `test_sql_query` with `record:true`.

**Every automated ledger commit message ends with `[skip ci]`:**

```
chore(kodex): sandbox ledger s_8fj2k #3 [skip ci]
```

Vercel's Git integration honours `[skip ci]` (as do GitHub Actions and most CI providers), so ledger writes never queue a build. On Hobby that matters twice over: builds are serialised, and a ledger build could cancel the *real* preview build the model is waiting on. This is belt-and-braces with the orphan-branch decision below — the orphan branch is not deployed at all, and `[skip ci]` covers the fallback path where the ledger lands on the preview branch.

Costs:
- ~1 extra GitHub call per recorded statement (~200 ms). Acceptable.
- Commit noise on the preview branch. Mitigated by: (a) messages prefixed `chore(kodex): sandbox ledger` so they are obviously machine noise; (b) `.kodex/` is added to the PR body's "ignore these" note; (c) `generate_migration_file` offers `cleanup:true` to delete the directory in the final commit; (d) if the preview branch is squash-merged (the default), the noise never reaches `main`.
- ⚠️ **It would trigger a Vercel build per ledger commit** if the ledger lived on a deployed branch. Solved twice: `[skip ci]` in the message (above) and the orphan branch (below). A third, optional belt for users with unusual CI — add to the *app's* `vercel.json`:
  ```json
  { "ignoreCommand": "git diff --quiet HEAD^ HEAD -- . ':(exclude).kodex'" }
  ```
  Or write the ledger to a **dedicated orphan branch** `kodex/sessions` instead of the preview branch — which is the **recommended default**: the ledger branch is never deployed, never merged, and never pollutes the PR diff.

**Decision: ledger lives on an orphan branch `kodex/sessions`.** The preview branch stays clean and no build is triggered. If orphan creation fails, the ledger falls back to `.kodex/` on the working branch, where `[skip ci]` keeps it quiet.

**Orphan creation is isolated.** Creating an orphan branch is the one place in this codebase that legitimately commits with `parents: []` and **no `base_tree`** — the exact shape that, used anywhere else, would wipe a repository (`05-…md` §2.2). It therefore lives in a single dedicated, non-exported-by-default helper:

```ts
// lib/github/branch.ts

/** The ONLY branch this helper may create. Not a parameter — a constant. */
const LEDGER_BRANCH = "kodex/sessions";

/**
 * Create the orphan ledger branch. parents:[] and no base_tree are correct here
 * and ONLY here: the branch has no history and must share no tree with the repo.
 * lib/github/commit.ts keeps its hard base_tree invariant for every normal commit.
 */
export async function ensureLedgerBranch(gh: GH, owner: string, repo: string): Promise<void> {
  try {
    await gh.rest.git.getRef({ owner, repo, ref: `heads/${LEDGER_BRANCH}` });
    return;                                        // already there
  } catch (e) { if (status(e) !== 404) throw e; }

  // Empty tree -> root commit with NO parents -> new ref. Touches nothing else.
  const tree   = await gh.rest.git.createTree({ owner, repo, tree: [] });
  const commit = await gh.rest.git.createCommit({
    owner, repo,
    message: "chore(kodex): initialise sandbox ledger branch [skip ci]",
    tree: tree.data.sha,
    parents: [],                                   // orphan, by design
  });
  await gh.rest.git.createRef({
    owner, repo, ref: `refs/heads/${LEDGER_BRANCH}`, sha: commit.data.sha,
  });
}
```

`ensureLedgerBranch` takes no branch argument, so it cannot be aimed at anything else, and `assertBranchAllowed` is never consulted because the name is a compile-time constant. `tests/guards.test.ts` asserts that `commit.ts` still throws when `base_tree` is absent, and that `branch.ts` is the only module that calls `createCommit` with an empty `parents` array.

### 3.4 Lifecycle

```
test_sql_query(sql, session_id?)
  │
  ├─ no session_id? → mint "s_" + base36(random)          [new session]
  │
  ├─ Tier 2 hit (/tmp, matching ledgerHash)?
  │     └─ yes → loadDataDir(tarball) → run new stmt → done        (~60 ms)
  │
  ├─ Tier 1 fetch: GET contents .kodex/sessions/<id>.json on kodex/sessions
  │     ├─ 404 → new ledger with baseline discovered from repo_ref
  │     └─ 200 → parse; if repo_ref changed → mark stale, re-bootstrap, keep entries
  │
  ├─ Rebuild: new PGlite() → shims → baseline → replay entries where ok===true
  ├─ Execute the new statement(s) with statement_timeout=10s
  ├─ Append to ledger (ok or error) if record:true
  ├─ Tier 1 write-back (PUT contents, with the file's blob sha for optimistic concurrency)
  └─ Tier 2 write-back (dumpDataDir → /tmp), fire-and-forget, failures ignored
```

### 3.5 Replay cost and the compaction rule

Replay is O(n) in ledger length. Measured target: **< 15 ms per DDL statement** on PGlite.

| Ledger size | Cold total (WASM boot + baseline + replay) | Warm (/tmp hit) |
|---|---|---|
| 0 | ~550 ms | ~15 ms |
| 10 | ~700 ms | ~15 ms |
| 50 | ~1.1 s | ~15 ms |
| 200 | ~2.8 s | ~15 ms |

At **> 60 entries** the server auto-compacts: it runs `generate_migration_file`'s coalescing pass internally, replaces the entries with the compacted set, and records `compacted_at`. Sessions longer than that are pathological anyway; this keeps the worst case bounded.

**Hard deadline:** DB tools abort at 25 s and return `TIMEOUT` with `"fix": "Call generate_migration_file to checkpoint this session, then start a fresh session_id."`

### 3.6 Why not the alternatives

| Alternative | Why rejected |
|---|---|
| Vercel Blob / KV / Upstash Redis | Breaks zero-config. An extra signup, an extra env var, an extra failure mode, and a free-tier that can lapse. The ledger is < 20 KB — GitHub is plenty. |
| `/tmp` only | Non-deterministic. Session silently vanishes between calls; the model sees its own DDL disappear and loops. |
| Client carries the whole ledger in args | Costs 200“2,000 tokens per call, grows without bound, and the model will eventually truncate or mangle it. |
| Keep PGlite alive in module scope only | Works only while the same instance is reused. Correct on warm, catastrophic on cold, and indistinguishable to the caller. |
| `dumpDataDir` tarball → GitHub | Tarball is 1“8 MB; blows the body limit and the commit size. The ledger is the compact representation. |

---

## 4. Mode B — the staging database

### 4.1 Setup (README instructions)

1. Create a **second**, throwaway Supabase project (or a Neon branch, or a Railway PG).
2. Copy the schema into it: Supabase Dashboard → SQL Editor → paste production's schema dump, **or** run your repo's `supabase/migrations/*.sql` in order.
3. Settings → Database → **Connection string** → *Transaction pooler* (port **6543**) → set as `STAGING_DB_URL`.
4. **Critically:** also point the *app's* Vercel **Preview** environment at this staging DB (`SUPABASE_URL` / `DATABASE_URL` set with scope = Preview only). Now the preview URL runs against test data.

```
Production env  → prod Supabase    (Vercel scope: Production)
Preview env     → staging Supabase (Vercel scope: Preview)  ← and STAGING_DB_URL here
```
This separation is the whole reason Mode B makes previews useful.

### 4.2 Connection

```ts
// lib/db/staging.ts
import postgres from "postgres";

let sql: ReturnType<typeof postgres> | null = null;

export function staging() {
  if (sql) return sql;                       // module-scope reuse on warm instances
  sql = postgres(env.STAGING_DB_URL!, {
    max: 1,                                  // serverless: one connection per instance
    idle_timeout: 20,
    connect_timeout: 10,
    prepare: false,                          // REQUIRED for pgBouncer transaction pooling
    ssl: "require",
    connection: {
      statement_timeout: 10_000,
      idle_in_transaction_session_timeout: 15_000,
      application_name: "kodex-mcp",
    },
  });
  return sql;
}
```

`prepare: false` is not optional — Supabase's transaction pooler on 6543 does not support prepared statements, and omitting it produces confusing intermittent failures.

### 4.3 Safety rules unique to Mode B

A staging DB is real and can be damaged. Rules enforced in `guards/sql.ts`:

1. **Connection-string sanity check** at startup: refuse if the host matches the app's production Supabase ref (compared against `NEXT_PUBLIC_SUPABASE_URL` if the repo exposes one), or if it contains `prod`/`production` in the database name, unless `STAGING_DB_ACKNOWLEDGED=true` is set. Surfaced on the dashboard as a ⚠️ row.
2. **Default to rollback** for `DROP TABLE`, `TRUNCATE`, `DELETE`/`UPDATE` without `WHERE`, `ALTER TABLE … DROP COLUMN`. The response explicitly says: *"Run with rollback:false to actually apply this to staging."*
3. **Every call is wrapped** — either `BEGIN … COMMIT` or `BEGIN … ROLLBACK`. No autocommit.
4. **Absolute deny-list** regardless of flags: `DROP DATABASE`, `ALTER SYSTEM`, `COPY … FROM PROGRAM`, `pg_read_file`, `pg_ls_dir`, `CREATE SUBSCRIPTION`, `dblink`, anything touching `pg_authid`.
5. **Read-only role, recommended.** The README suggests creating a dedicated `kodex` role with `GRANT USAGE, CREATE ON SCHEMA public` but no superuser, and connecting as that. Defence in depth.
6. The ledger still records DDL, so `generate_migration_file` works identically. Mode B changes *where statements execute*, not how migrations are produced.

### 4.4 Mode B introspection extras

Because the DB is real, `inspect_db_schema` can additionally return (when `include` asks):
- `row_counts` from `pg_class.reltuples` (fast estimate, never `COUNT(*)` on a big table)
- actual index sizes via `pg_relation_size`
- `pg_stat_user_tables.seq_scan` vs `idx_scan`, which lets the model spot a missing index
- real RLS policies from `pg_policies`, including Supabase-managed ones

---

## 5. The migration compiler

`lib/db/migration.ts`. Input: a `Ledger`. Output: a string.

### 5.1 Pipeline

```
ledger.entries
  → filter(ok === true && kind !== "query")
  → filter(not targeting auth.* / storage.* / extensions.* unless user-authored)
  → normalise()        strip comments, collapse ws, canonical keyword case
  → coalesce()         merge + cancel (§5.2)
  → topoSort()         dependency phases (§5.3)
  → idempotent()       rewrite rules (§5.4)
  → transactionWrap()  BEGIN/COMMIT + non-transactional tail (§5.5)
  → header()           provenance block
  → verify()           apply twice to a fresh sandbox (§5.6)
```

### 5.2 Coalescing rules

| Pattern in ledger | Emitted |
|---|---|
| `ADD COLUMN a` then `ADD COLUMN b` on the same table | one `ALTER TABLE t ADD COLUMN a …, ADD COLUMN b …` |
| `ADD COLUMN c` then `DROP COLUMN c` (same session) | nothing (cancelled) |
| `ADD COLUMN c text` then `ALTER COLUMN c SET NOT NULL` | one `ADD COLUMN c text NOT NULL` |
| `CREATE TABLE t` then `ALTER TABLE t ADD COLUMN c` | folded into the `CREATE TABLE` |
| `CREATE TABLE t` then `DROP TABLE t` | nothing |
| `CREATE INDEX i` twice (same def) | once |
| `CREATE POLICY p` then `DROP POLICY p` then `CREATE POLICY p` | the final definition only |
| `INSERT` seed data | kept, moved to the end, wrapped in `ON CONFLICT DO NOTHING` where a PK/unique is detectable |

Coalescing is what turns 23 exploratory statements into a 6-statement migration a human will actually read.

### 5.3 Dependency phases (emission order)

```
 1. CREATE EXTENSION
 2. CREATE SCHEMA
 3. CREATE TYPE / ENUM           (+ ALTER TYPE ADD VALUE -> non-tx tail)
 4. CREATE TABLE                 (FK-topologically sorted among themselves)
 5. ALTER TABLE ... ADD COLUMN
 6. ALTER TABLE ... ALTER COLUMN / constraints / FKs
 7. CREATE INDEX                 (CONCURRENTLY -> non-tx tail)
 8. CREATE FUNCTION / PROCEDURE
 9. CREATE TRIGGER
10. ALTER TABLE ... ENABLE ROW LEVEL SECURITY
11. CREATE POLICY
12. GRANT / REVOKE
13. INSERT / UPDATE  (data backfills)
14. COMMENT ON
```

FK ordering inside phase 4 uses a topological sort over `REFERENCES` targets; a cycle is broken by emitting the tables without FKs first and adding the cyclic FKs as `ALTER TABLE … ADD CONSTRAINT` in phase 6, with a comment explaining why.

### 5.4 Idempotency rewrites

(The table in `03-…md` §11 is the authoritative list.) Two rules deserve emphasis:

**Enums** — `CREATE TYPE` has no `IF NOT EXISTS`:
```sql
DO $$ BEGIN
  CREATE TYPE public.order_status AS ENUM ('pending','paid','refunded');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
```

**Policies** — `CREATE POLICY` has no `IF NOT EXISTS`, and silently differing policies are a security bug:
```sql
DROP POLICY IF EXISTS orders_select_own ON public.orders;
CREATE POLICY orders_select_own ON public.orders
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);
```
Drop-then-create is correct here because the migration is the source of truth for that policy.

**Schema qualification.** Every unqualified identifier is rewritten to `public.x`. Supabase's SQL Editor runs with a `search_path` that is usually right but not guaranteed; qualifying removes a whole class of "it worked in the sandbox" failures.

### 5.5 Transaction wrapping

```sql
BEGIN;
  -- phases 1..14, except the exclusions below
COMMIT;

-- ─── Statements that CANNOT run inside a transaction ───
-- Run these separately, one at a time:
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_orders_created ON public.orders (created_at);
```
Exclusions: `CREATE INDEX CONCURRENTLY`, `DROP INDEX CONCURRENTLY`, `VACUUM`, `REINDEX CONCURRENTLY`, `ALTER TYPE … ADD VALUE` (safe in a transaction on PG 12+, so only excluded when the detected target version is older), `CREATE DATABASE`.

### 5.6 Verification (`verified: true` is earned, not claimed)

```
1. fresh = new PGlite + shims + baseline(repo@ref)       // NOT the session's end state
2. apply(fresh, generated_sql)      -> must succeed      → fresh_apply: "ok"
3. apply(fresh, generated_sql)      -> must succeed      → second_apply: "ok (no-op)"
4. diff(introspect(fresh), introspect(session_db))       → must be empty
```

Step 4 is the one that catches real bugs: it proves the *compiled, reordered, coalesced* migration produces the same schema as the sequence of statements the AI actually ran. If it does not, we return `verified:false` plus the structural diff, and the model gets a chance to fix it before a human ever sees the file.

### 5.7 Warnings the compiler emits

| Condition | Warning |
|---|---|
| `ADD COLUMN … NOT NULL` without `DEFAULT` on a table that may have rows | "Will fail if the table is non-empty. Add a DEFAULT or backfill first." |
| `DROP COLUMN` / `DROP TABLE` | "Destructive and irreversible on production. Confirm with the user before running." |
| New table without `ENABLE ROW LEVEL SECURITY` in a Supabase repo | "Supabase exposes tables via PostgREST. Without RLS this table is readable by anyone with the anon key." |
| `CREATE POLICY … USING (true)` | "This policy grants access to every row. Confirm this is intended." |
| Index on a column already covered by a PK/unique prefix | "Redundant index; consider dropping." |
| `ALTER TABLE … ADD CONSTRAINT … FOREIGN KEY` on a large table | "Takes an ACCESS EXCLUSIVE lock. Consider NOT VALID + VALIDATE CONSTRAINT." |
| References `auth.users` without `ON DELETE CASCADE` | "Deleting a user will fail with an FK violation." |

These go straight into the PR body, so the human reviewing sees them next to the SQL.

### 5.8 Output destination

**Primary destination is always `ai/<ai_name>/db/`.** Every generated migration is written there first, so a human (or another assistant) can see at a glance which AI authored which migration:

```
ai/claude/db/20261211T143000_add_orders_currency.sql
ai/gemini/db/20261210T090000_add_auth_triggers.sql
```

**Secondary destination**, written *in addition* when — and only when — `MIGRATIONS_DIR` is explicitly set in the environment: `${MIGRATIONS_DIR}/<ts>_<slug>.sql`. Teams that already run the Supabase CLI set `MIGRATIONS_DIR=supabase/migrations` and get both copies in one commit; everyone else gets exactly one file and no surprise writes into a directory the CLI manages.

The explicit `path` argument overrides both.

Filename: `<YYYYMMDDHHmmss>_<slug>.sql` (Supabase CLI convention — compatible with `supabase db push` / `supabase migration repair` if the user later adopts the CLI).

---

## 6. End-to-end DB example

```
AI → inspect_db_schema()
     ← mode: embedded_pglite, session_id: s_8fj2k,
       source: "supabase/migrations/*.sql (3 files)",
       tables: [users, orders, order_items]

AI → test_sql_query({session_id:"s_8fj2k", sql:"ALTER TABLE orders ADD COLUMN currency text NOT NULL DEFAULT 'usd'"})
     ← ok, ledger_size: 1

AI → test_sql_query({session_id:"s_8fj2k", sql:"CREATE INDEX idx_orders_currency ON orders(currency)"})
     ← ok, ledger_size: 2

AI → test_sql_query({session_id:"s_8fj2k", sql:"ALTER TABLE orders ADD COLUMN refunded_at timestamptz NOT NULL"})
     ← error 23502: column "refunded_at" contains null values
       hint: "NOT NULL without DEFAULT fails on a non-empty table. Add DEFAULT now() or drop NOT NULL."
       (not recorded)

AI → test_sql_query({session_id:"s_8fj2k", sql:"ALTER TABLE orders ADD COLUMN refunded_at timestamptz"})
     ← ok, ledger_size: 3

AI → generate_migration_file({session_id:"s_8fj2k", name:"orders_currency_and_refunds",
                              commit_to_branch:"claude/add-billing"})
     ← verified: true,
       path: supabase/migrations/20261211T143000_orders_currency_and_refunds.sql,
       statement_count: 3   ← the two ALTERs coalesced into one
       warnings: ["New column on a Supabase-exposed table; confirm RLS still restricts access."]
```

The failed statement never reaches the migration. The two successful `ALTER TABLE`s coalesce into one. The human gets 3 clean statements instead of 4 noisy ones, and never ran anything against production.
