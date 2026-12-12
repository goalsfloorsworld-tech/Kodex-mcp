import type postgres from "postgres";
import type { Sandbox } from "@/lib/db/pglite";

export type ExecResult = {
  rows?: unknown[];
  fields?: string[];
  affected?: number;
};

export type Runner = {
  /** Run ONE statement. `rollback` wraps it in BEGIN ... ROLLBACK. */
  exec(sql: string, opts?: { rollback?: boolean }): Promise<ExecResult>;
  /**
   * Run a MULTI-statement script. Separate from `exec` because the extended
   * query protocol refuses more than one command per prepared statement —
   * "cannot insert multiple commands into a prepared statement".
   */
  execScript(sql: string): Promise<void>;
  /** Parameterised read, used by introspection. */
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
};

function fromSandbox(db: Sandbox): Runner {
  return {
    async exec(sql, opts) {
      if (opts?.rollback) {
        await db.exec("BEGIN;");
        try {
          const res = await db.query(sql);
          return shape(res);
        } finally {
          await db.exec("ROLLBACK;").catch(() => undefined);
        }
      }
      const res = await db.query(sql);
      return shape(res);
    },
    async execScript(sql) {
      await db.exec(sql); // PGlite's exec() runs a whole script
    },
    async query(sql, params) {
      const res = await db.query(sql, params);
      return { rows: (res.rows ?? []) as never[] };
    },
  };
}

function shape(res: { rows?: unknown[]; fields?: Array<{ name: string }>; affectedRows?: number }): ExecResult {
  const rows = res.rows ?? [];
  return {
    rows: rows.length || res.fields?.length ? rows : undefined,
    fields: res.fields?.map((f) => f.name),
    affected: res.affectedRows,
  };
}

function fromPostgres(sql: ReturnType<typeof postgres>): Runner {
  return {
    async exec(statement, opts) {
      // Every call is wrapped. No autocommit against a real database.
      if (opts?.rollback) {
        let captured: ExecResult = {};
        try {
          await sql.begin(async (tx) => {
            const rows = await tx.unsafe(statement);
            captured = { rows: [...rows], fields: columnsOf(rows) };
            throw new RollbackSignal();
          });
        } catch (e) {
          if (!(e instanceof RollbackSignal)) throw e;
        }
        return captured;
      }
      const result = await sql.begin(async (tx) => {
        const rows = await tx.unsafe(statement);
        return { rows: [...rows], fields: columnsOf(rows) } satisfies ExecResult;
      });
      return result as ExecResult;
    },
    async execScript(script) {
      // .simple() selects the simple query protocol, which allows several
      // commands in one round trip.
      await sql.unsafe(script).simple();
    },
    async query(statement, params) {
      const rows = params?.length
        ? await sql.unsafe(statement, params as never[])
        : await sql.unsafe(statement);
      return { rows: [...rows] as never[] };
    },
  };
}

class RollbackSignal extends Error {
  constructor() {
    super("kodex:rollback");
    this.name = "RollbackSignal";
  }
}

function columnsOf(rows: unknown): string[] | undefined {
  const r = rows as { columns?: Array<{ name: string }> };
  return r?.columns?.map((c) => c.name);
}

export const introspectRunner = { fromSandbox, fromPostgres };
