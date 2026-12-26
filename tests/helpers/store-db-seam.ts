import type { SqliteDatabase, SqliteModule, SqliteStatement, SqliteValue } from "../../src/db/sqlite.js";
import { fsSeam } from "./rewrite-fs-seam.js";

/**
 * The SQLite half of the store harness's seam (`docs/store-invariants.md`).
 * A test file mocks `src/db/sqlite.js` with `seamSqlite`; every statement a
 * connection runs then passes through the fs seam (`rewrite-fs-seam.ts`) as a
 * point named `sql.<verb>:<table>` (`sql.begin:db`, `sql.update:cron_jobs`,
 * `sql.commit:db`...), in the same per-actor order as the actor's fs calls, so
 * a plan kills before or after it, or fails it with `SQLITE_BUSY`,
 * `SQLITE_IOERR` or `SQLITE_FULL`, like any other point.
 *
 * A kill leaves the transaction open on the connection, as a dead process
 * leaves its journal: the harness then closes the connections
 * (`closeSharedTomoDbs`), and SQLite rolls back what was not committed, which
 * is what the next process finds.
 */

function verbOf(sql: string): string {
  const head = sql.trimStart().slice(0, 16).toUpperCase();
  if (head.startsWith("BEGIN")) return "begin";
  if (head.startsWith("COMMIT") || head.startsWith("END")) return "commit";
  if (head.startsWith("ROLLBACK")) return "rollback";
  if (head.startsWith("SAVEPOINT") || head.startsWith("RELEASE")) return "savepoint";
  if (head.startsWith("PRAGMA")) return "pragma";
  if (head.startsWith("SELECT") || head.startsWith("WITH")) return "select";
  if (head.startsWith("INSERT")) return "insert";
  if (head.startsWith("UPDATE")) return "update";
  if (head.startsWith("DELETE")) return "delete";
  return "exec";
}

function tableOf(sql: string): string {
  const m = /\b(?:FROM|INTO|UPDATE)\s+([a-z_]+)/i.exec(sql);
  return m ? m[1]! : "db";
}

function wrapStatement(stmt: SqliteStatement, sql: string): SqliteStatement {
  const seam = fsSeam();
  const verb = verbOf(sql);
  const op = verb === "pragma" ? "sql.pragma" : verb === "select" ? "sql.select" : `sql.${verb}`;
  const role = tableOf(sql);
  return {
    run: (...params: SqliteValue[]) => seam.call(op, role, () => stmt.run(...params)),
    get: (...params: SqliteValue[]) => seam.call(verb === "pragma" ? op : "sql.select", role, () => stmt.get(...params)),
    all: (...params: SqliteValue[]) => seam.call(verb === "pragma" ? op : "sql.select", role, () => stmt.all(...params)),
  };
}

function wrapModule(real: SqliteModule): SqliteModule {
  const seam = fsSeam();
  const Real = real.DatabaseSync;
  class SeamDatabase implements SqliteDatabase {
    private readonly inner: SqliteDatabase;
    constructor(path: string, options?: { readOnly?: boolean; timeout?: number; open?: boolean }) {
      this.inner = seam.call("sql.open", "db", () => new Real(path, options));
    }
    exec(sql: string): void {
      const verb = verbOf(sql);
      seam.call(`sql.${verb}`, tableOf(sql), () => this.inner.exec(sql));
    }
    prepare(sql: string): SqliteStatement {
      return wrapStatement(this.inner.prepare(sql), sql);
    }
    close(): void {
      // Not a point: a dead process's connections close too (the harness does it).
      this.inner.close();
    }
    get isOpen(): boolean | undefined {
      return this.inner.isOpen;
    }
  }
  return { DatabaseSync: SeamDatabase };
}

/** The `src/db/sqlite.js` mock: the real module, its connections' statements routed through the seam. */
export function seamSqlite<T extends { loadNodeSqlite: () => SqliteModule }>(real: T): T {
  let wrapped: SqliteModule | null = null;
  return { ...real, loadNodeSqlite: () => (wrapped ??= wrapModule(real.loadNodeSqlite())) };
}
