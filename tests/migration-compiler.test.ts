import { describe, expect, it } from "vitest";
import {
  buildRollback, coalesce, compileMigration, isNonTransactional, isShimOwned,
  makeIdempotent, migrationFilename, normaliseStatement, phaseOf, qualify, sortByPhase,
} from "@/lib/db/migration";
import { describeStatement, emptyLedger, type Ledger, type LedgerEntry } from "@/lib/db/ledger";

function ledgerOf(statements: string[]): Ledger {
  const l = emptyLedger("s_test", "main", { kind: "supabase_migrations", files: ["a.sql"], sha: "abc" });
  l.entries = statements.map((sql, i): LedgerEntry => {
    const { op, table } = describeStatement(sql);
    return { i, ts: new Date().toISOString(), sql, kind: "ddl", op, table, ok: true };
  });
  return l;
}

/* ──────────────────────────────── coalescing ─────────────────────────────── */

describe("coalescing", () => {
  const items = (sqls: string[]) =>
    sqls.map((sql) => {
      const d = describeStatement(sql);
      return { sql: normaliseStatement(sql), op: d.op, table: d.table };
    });

  it("merges several ADD COLUMNs on one table into a single ALTER TABLE", () => {
    const { items: out } = coalesce(items([
      "ALTER TABLE orders ADD COLUMN currency text NOT NULL DEFAULT 'usd'",
      "ALTER TABLE orders ADD COLUMN refunded_at timestamptz",
    ]));
    expect(out).toHaveLength(1);
    expect(out[0]!.sql).toMatch(/ADD COLUMN currency[\s\S]*,\s*ADD COLUMN refunded_at/);
  });

  it("cancels an ADD COLUMN that is dropped again in the same session", () => {
    const { items: out } = coalesce(items([
      "ALTER TABLE orders ADD COLUMN scratch text",
      "ALTER TABLE orders DROP COLUMN scratch",
    ]));
    expect(out).toHaveLength(0);
  });

  it("keeps an ADD COLUMN when a DIFFERENT column is dropped", () => {
    const { items: out } = coalesce(items([
      "ALTER TABLE orders ADD COLUMN keep_me text",
      "ALTER TABLE orders DROP COLUMN other",
    ]));
    expect(out.length).toBeGreaterThan(0);
    expect(out.map((i) => i.sql).join(" ")).toContain("keep_me");
  });

  it("cancels a CREATE TABLE that is dropped again", () => {
    const { items: out } = coalesce(items([
      "CREATE TABLE scratch (id uuid PRIMARY KEY)",
      "ALTER TABLE scratch ADD COLUMN x text",
      "DROP TABLE scratch",
    ]));
    expect(out).toHaveLength(0);
  });

  it("drops exact duplicates, keeping the final definition", () => {
    const { items: out } = coalesce(items([
      "CREATE INDEX idx_a ON orders (a)",
      "CREATE INDEX idx_a ON orders (a)",
    ]));
    expect(out).toHaveLength(1);
  });

  it("does not merge ADD COLUMNs across different tables", () => {
    const { items: out } = coalesce(items([
      "ALTER TABLE orders ADD COLUMN a text",
      "ALTER TABLE users ADD COLUMN b text",
    ]));
    expect(out).toHaveLength(2);
  });
});

/* ───────────────────────────── dependency order ──────────────────────────── */

describe("dependency sorting", () => {
  it("assigns the documented phases", () => {
    expect(phaseOf("CREATE EXTENSION pgcrypto")).toBe(1);
    expect(phaseOf("CREATE SCHEMA app")).toBe(2);
    expect(phaseOf("CREATE TYPE s AS ENUM ('a')")).toBe(3);
    expect(phaseOf("CREATE TABLE t (id int)")).toBe(4);
    expect(phaseOf("ALTER TABLE t ADD COLUMN c text")).toBe(5);
    expect(phaseOf("ALTER TABLE t ADD CONSTRAINT fk FOREIGN KEY (a) REFERENCES u(id)")).toBe(6);
    expect(phaseOf("CREATE INDEX i ON t (c)")).toBe(7);
    expect(phaseOf("CREATE FUNCTION f() RETURNS trigger AS $$ BEGIN END $$ LANGUAGE plpgsql")).toBe(8);
    expect(phaseOf("CREATE TRIGGER tr BEFORE INSERT ON t EXECUTE FUNCTION f()")).toBe(9);
    expect(phaseOf("ALTER TABLE t ENABLE ROW LEVEL SECURITY")).toBe(10);
    expect(phaseOf("CREATE POLICY p ON t FOR SELECT USING (true)")).toBe(11);
    expect(phaseOf("GRANT SELECT ON t TO anon")).toBe(12);
    expect(phaseOf("INSERT INTO t VALUES (1)")).toBe(13);
  });

  it("reorders a shuffled session into dependency-safe phases", () => {
    const sqls = [
      "CREATE POLICY p ON orders FOR SELECT USING (true)",
      "CREATE INDEX idx ON orders (user_id)",
      "CREATE TABLE orders (id uuid PRIMARY KEY, user_id uuid)",
      "ALTER TABLE orders ENABLE ROW LEVEL SECURITY",
      "CREATE TYPE order_status AS ENUM ('pending')",
    ];
    const sorted = sortByPhase(sqls.map((sql) => ({ ...describeStatement(sql), sql })));
    const order = sorted.map((s) => s.sql);
    expect(order[0]).toContain("CREATE TYPE");
    expect(order[1]).toContain("CREATE TABLE");
    expect(order[2]).toContain("CREATE INDEX");
    expect(order[3]).toContain("ROW LEVEL SECURITY");
    expect(order[4]).toContain("CREATE POLICY");
  });

  it("topologically sorts CREATE TABLEs by their foreign keys", () => {
    const sqls = [
      "CREATE TABLE order_items (id uuid PRIMARY KEY, order_id uuid REFERENCES orders(id))",
      "CREATE TABLE orders (id uuid PRIMARY KEY)",
    ];
    const sorted = sortByPhase(sqls.map((sql) => ({ ...describeStatement(sql), sql })));
    expect(sorted[0]!.sql).toContain("CREATE TABLE orders");
    expect(sorted[1]!.sql).toContain("order_items");
  });

  it("does not hang on a foreign-key cycle", () => {
    const sqls = [
      "CREATE TABLE a (id uuid PRIMARY KEY, b_id uuid REFERENCES b(id))",
      "CREATE TABLE b (id uuid PRIMARY KEY, a_id uuid REFERENCES a(id))",
    ];
    const sorted = sortByPhase(sqls.map((sql) => ({ ...describeStatement(sql), sql })));
    expect(sorted).toHaveLength(2);
  });
});

/* ──────────────────────────── idempotency rewrites ───────────────────────── */

describe("idempotency rewrites", () => {
  it("adds IF NOT EXISTS where Postgres supports it", () => {
    expect(makeIdempotent("CREATE TABLE orders (id int)")).toContain("CREATE TABLE IF NOT EXISTS");
    expect(makeIdempotent("CREATE INDEX idx ON t (a)")).toContain("CREATE INDEX IF NOT EXISTS");
    expect(makeIdempotent("CREATE UNIQUE INDEX idx ON t (a)")).toContain("CREATE UNIQUE INDEX IF NOT EXISTS");
    expect(makeIdempotent("ALTER TABLE t ADD COLUMN c text")).toContain("ADD COLUMN IF NOT EXISTS");
    expect(makeIdempotent("CREATE EXTENSION pgcrypto")).toContain("CREATE EXTENSION IF NOT EXISTS");
    expect(makeIdempotent("CREATE SCHEMA app")).toContain("CREATE SCHEMA IF NOT EXISTS");
  });

  it("adds IF NOT EXISTS to EVERY column in a merged ALTER", () => {
    const out = makeIdempotent("ALTER TABLE t ADD COLUMN a text, ADD COLUMN b text");
    expect(out.match(/ADD COLUMN IF NOT EXISTS/g)).toHaveLength(2);
  });

  it("does not double up when the guard is already present", () => {
    const out = makeIdempotent("CREATE TABLE IF NOT EXISTS t (id int)");
    expect(out.match(/IF NOT EXISTS/g)).toHaveLength(1);
  });

  it("wraps CREATE TYPE ... AS ENUM in a duplicate_object handler", () => {
    const out = makeIdempotent("CREATE TYPE order_status AS ENUM ('pending','paid')");
    expect(out).toContain("DO $kodex$");
    expect(out).toContain("EXCEPTION WHEN duplicate_object THEN NULL");
  });

  it("drops-then-creates a policy, because a silently differing policy is a security bug", () => {
    const out = makeIdempotent("CREATE POLICY sel ON orders FOR SELECT TO authenticated USING (auth.uid() = user_id)");
    expect(out).toContain("DROP POLICY IF EXISTS sel ON orders;");
    expect(out).toContain("CREATE POLICY sel ON orders");
  });

  it("drops-then-creates a trigger", () => {
    const out = makeIdempotent("CREATE TRIGGER t1 BEFORE UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION f()");
    expect(out).toContain("DROP TRIGGER IF EXISTS t1 ON orders;");
  });

  it("turns CREATE FUNCTION into CREATE OR REPLACE FUNCTION", () => {
    expect(makeIdempotent("CREATE FUNCTION f() RETURNS int AS $$ SELECT 1 $$ LANGUAGE sql"))
      .toMatch(/^CREATE OR REPLACE FUNCTION/);
  });

  it("wraps ADD CONSTRAINT, which has no IF NOT EXISTS", () => {
    const out = makeIdempotent("ALTER TABLE orders ADD CONSTRAINT fk FOREIGN KEY (user_id) REFERENCES users(id)");
    expect(out).toContain("DO $kodex$");
    expect(out).toContain("duplicate_object");
  });

  it("adds IF EXISTS to drops", () => {
    expect(makeIdempotent("DROP TABLE t")).toContain("DROP TABLE IF EXISTS");
    expect(makeIdempotent("DROP INDEX i")).toContain("DROP INDEX IF EXISTS");
    expect(makeIdempotent("ALTER TABLE t DROP COLUMN c")).toContain("DROP COLUMN IF EXISTS");
  });
});

/* ───────────────────────── transactions and shims ────────────────────────── */

describe("transaction wrapping", () => {
  it("identifies statements that cannot run in a transaction", () => {
    expect(isNonTransactional("CREATE INDEX CONCURRENTLY i ON t (a)")).toBe(true);
    expect(isNonTransactional("DROP INDEX CONCURRENTLY i")).toBe(true);
    expect(isNonTransactional("VACUUM ANALYZE")).toBe(true);
    expect(isNonTransactional("CREATE INDEX i ON t (a)")).toBe(false);
  });

  it("emits CONCURRENTLY statements after COMMIT, with an explanation", () => {
    const out = compileMigration(ledgerOf([
      "CREATE TABLE orders (id uuid PRIMARY KEY)",
      "CREATE INDEX CONCURRENTLY idx ON orders (id)",
    ]), { name: "x" });
    const commitAt = out.sql.indexOf("COMMIT;");
    const concurrentAt = out.sql.indexOf("CONCURRENTLY");
    expect(commitAt).toBeGreaterThan(-1);
    expect(concurrentAt).toBeGreaterThan(commitAt);
    expect(out.sql).toContain("CANNOT run inside a transaction");
  });
});

describe("Supabase shim objects never reach a migration", () => {
  it("recognises shim-owned statements", () => {
    expect(isShimOwned("CREATE SCHEMA IF NOT EXISTS auth")).toBe(true);
    expect(isShimOwned("CREATE TABLE auth.users (id uuid)")).toBe(true);
    expect(isShimOwned("CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid AS $$ SELECT null::uuid $$ LANGUAGE sql")).toBe(true);
    expect(isShimOwned("CREATE ROLE anon")).toBe(true);
    expect(isShimOwned("CREATE TABLE public.orders (id uuid)")).toBe(false);
    // Referencing auth.users from your own table is perfectly fine.
    expect(isShimOwned("CREATE TABLE orders (user_id uuid REFERENCES auth.users(id))")).toBe(false);
  });

  it("excludes them from the compiled output", () => {
    const out = compileMigration(ledgerOf([
      "CREATE SCHEMA IF NOT EXISTS auth",
      "CREATE TABLE auth.users (id uuid PRIMARY KEY)",
      "CREATE TABLE orders (id uuid PRIMARY KEY)",
    ]), { name: "x" });
    expect(out.sql).not.toContain("auth.users (");
    expect(out.sql).toContain("orders");
  });
});

/* ──────────────────────────── end-to-end compile ─────────────────────────── */

describe("compileMigration", () => {
  it("produces the worked example from the plan", () => {
    const out = compileMigration(ledgerOf([
      "ALTER TABLE orders ADD COLUMN currency text NOT NULL DEFAULT 'usd'",
      "CREATE INDEX idx_orders_currency ON orders (currency)",
      "ALTER TABLE orders ADD COLUMN refunded_at timestamptz",
    ]), { name: "orders_currency_and_refunds" });

    // Two ALTERs coalesce into one -> 2 statements, not 3.
    expect(out.statement_count).toBe(2);
    expect(out.sql).toContain("-- Kodex MCP migration");
    expect(out.sql).toContain("HOW TO APPLY");
    expect(out.sql).toContain("BEGIN;");
    expect(out.sql).toContain("COMMIT;");
    expect(out.sql).toContain("ADD COLUMN IF NOT EXISTS currency");
    expect(out.sql).toContain("ADD COLUMN IF NOT EXISTS refunded_at");
    expect(out.sql).toContain("CREATE INDEX IF NOT EXISTS idx_orders_currency");
    expect(out.sql).toContain("public.orders");
  });

  it("appends a commented rollback section", () => {
    const out = compileMigration(ledgerOf(["CREATE TABLE orders (id uuid PRIMARY KEY)"]), {
      name: "x", includeRollback: true,
    });
    expect(out.sql).toContain("ROLLBACK (commented");
    expect(out.sql).toContain("-- DROP TABLE IF EXISTS public.orders;");
  });

  it("omits the rollback section when asked", () => {
    const out = compileMigration(ledgerOf(["CREATE TABLE t (id int)"]), { name: "x", includeRollback: false });
    expect(out.sql).not.toContain("ROLLBACK (commented");
  });

  it("skips failed statements entirely", () => {
    const l = ledgerOf(["ALTER TABLE orders ADD COLUMN good text"]);
    l.entries.push({
      i: 1, ts: new Date().toISOString(),
      sql: "ALTER TABLE orders ADD COLUMN bad timestamptz NOT NULL",
      kind: "ddl", op: "add_column", table: "orders", ok: false,
      error: { code: "23502", message: "contains null values" },
    });
    const out = compileMigration(l, { name: "x" });
    expect(out.sql).toContain("good");
    expect(out.sql).not.toContain("bad");
  });

  it("warns about the dangerous patterns", () => {
    const warn = (sql: string) => compileMigration(ledgerOf([sql]), { name: "x" }).warnings.join(" ");
    expect(warn("ALTER TABLE orders ADD COLUMN x text NOT NULL")).toContain("without a DEFAULT");
    expect(warn("DROP TABLE orders")).toContain("drops data");
    expect(warn("CREATE POLICY p ON orders FOR SELECT USING (true)")).toContain("every row");
    expect(warn("CREATE TABLE orders (id uuid PRIMARY KEY)")).toContain("ROW LEVEL SECURITY");
    expect(warn("CREATE TABLE p (uid uuid REFERENCES auth.users(id))")).toContain("ON DELETE CASCADE");
  });

  it("handles an empty session without producing broken SQL", () => {
    const out = compileMigration(emptyLedger("s", "main", { kind: "none", files: [], sha: "x" }), { name: "x" });
    expect(out.statement_count).toBe(0);
    expect(out.sql).toContain("no schema changes");
  });

  it("can be compiled non-idempotently when asked", () => {
    const out = compileMigration(ledgerOf(["CREATE TABLE t (id int)"]), { name: "x", idempotent: false });
    expect(out.sql).not.toContain("IF NOT EXISTS");
  });
});

describe("helpers", () => {
  it("schema-qualifies bare identifiers", () => {
    expect(qualify("orders")).toBe("public.orders");
    expect(qualify("public.orders")).toBe("public.orders");
    expect(qualify("auth.users")).toBe("auth.users");
  });

  it("builds inverse statements in reverse order", () => {
    const rb = buildRollback([
      { sql: "CREATE TABLE orders (id uuid PRIMARY KEY)", op: "create_table", table: "orders" },
      { sql: "CREATE INDEX idx ON orders (id)", op: "create_index", table: "orders" },
    ]);
    expect(rb[0]).toContain("DROP INDEX IF EXISTS idx");
    expect(rb[1]).toContain("DROP TABLE IF EXISTS public.orders");
  });

  it("names files with a sortable timestamp and a safe slug", () => {
    const f = migrationFilename("Add Orders Currency!");
    expect(f).toMatch(/^\d{8}T\d{6}Z_add_orders_currency\.sql$/);
  });

  it("parses statement targets for coalescing", () => {
    expect(describeStatement("CREATE TABLE public.orders (id int)")).toEqual({ op: "create_table", table: "public.orders" });
    expect(describeStatement("ALTER TABLE orders ADD COLUMN c text").op).toBe("add_column");
    expect(describeStatement("ALTER TABLE orders ENABLE ROW LEVEL SECURITY").op).toBe("enable_rls");
    expect(describeStatement("CREATE POLICY p ON orders FOR SELECT USING (true)")).toEqual({ op: "create_policy", table: "orders" });
    expect(describeStatement('CREATE INDEX i ON "orders" (a)').table).toBe("orders");
  });
});

/**
 * Regression: the migration verifier applies a whole SCRIPT, not one statement.
 * The extended query protocol refuses more than one command per prepared
 * statement, so the runner needs a separate execScript path.
 */
describe("multi-statement scripts", () => {
  it("the Runner interface exposes execScript alongside exec", async () => {
    const { readFile } = await import("node:fs/promises");
    const runner = await readFile("lib/db/runner.ts", "utf8");
    expect(runner).toContain("execScript(sql: string): Promise<void>");
    expect(runner).toContain("cannot insert multiple commands into a prepared statement");
    expect(runner).toContain("await db.exec(sql)");
    expect(runner).toContain(".simple()");

    const tools = await readFile("lib/tools/db-tools.ts", "utf8");
    expect(tools).toContain("await run.execScript(body)");
    expect(tools).not.toContain("await run.exec(body)");
  });

  it("a compiled migration really does contain several statements", () => {
    const out = compileMigration(ledgerOf([
      "CREATE TABLE orders (id uuid PRIMARY KEY)",
      "CREATE INDEX idx_orders_id ON orders (id)",
    ]), { name: "x" });
    const runnable = out.sql.replace(/^--.*$/gm, "").trim();
    expect(runnable.split(";").filter((s) => s.trim()).length).toBeGreaterThan(2);
  });
});
