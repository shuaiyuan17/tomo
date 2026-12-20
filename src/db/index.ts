import { closeSync, constants, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, rmSync, statSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { fsyncDirQuietly, isEnoent } from "../fs-utils.js";
import { log } from "../logger.js";
import { fileTimestamp } from "../sessions/transcript-names.js";
import { loadNodeSqlite, type SqliteDatabase, type SqliteStatement, type SqliteValue } from "./sqlite.js";
import { TOMO_DB_MIGRATIONS, type Migration } from "./schema.js";

export type { Migration } from "./schema.js";

/**
 * Tomo's SQLite database for runtime state programs read. Every connection:
 * WAL; `synchronous=FULL` with fullfsync (a macOS fsync does not reach the
 * platter); a busy timeout and `BEGIN IMMEDIATE` writes, so processes queue;
 * forward-only migrations on `user_version`, a newer database refused; a
 * `quick_check` on writable opens. A damaged file is never repaired, emptied
 * or moved by a running process: DbDamagedError, and `tomo db repair` with
 * Tomo stopped.
 */
export const DB_BUSY_TIMEOUT_MS = 5_000;

/** SQLite primary result codes that mean the file itself is damaged. */
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

export class DbSchemaTooNewError extends Error {
  constructor(readonly path: string, readonly found: number, readonly supported: number) {
    super(
      `${path} has schema version ${found}, newer than this Tomo understands (${supported}). `
      + "It was written by a newer Tomo: upgrade again, or export its data with that version (`tomo db export`) before downgrading.",
    );
    this.name = "DbSchemaTooNewError";
  }
}

/** The database file is damaged (corrupt, or not a database). */
export function isCorruptionError(err: unknown): boolean {
  const code = (err as { errcode?: unknown } | null)?.errcode;
  if (typeof code !== "number") return false;
  const primary = code & 0xff;
  return primary === SQLITE_CORRUPT || primary === SQLITE_NOTADB;
}

export interface OpenOptions {
  /** Open for reading only: no PRAGMA writes, no migration. */
  readOnly?: boolean;
  /** Override the schema (tests). Defaults to Tomo's own migrations. */
  migrations?: readonly Migration[];
  /** Read-only opens only: do not refuse a schema newer than this code (`tomo db check`). */
  allowNewerSchema?: boolean;
  /** Busy timeout override (tests that hold a lock on purpose). */
  busyTimeoutMs?: number;
}

export class TomoDb {
  private readonly statements = new Map<string, SqliteStatement>();
  private mode: "none" | "read" | "write" = "none";
  /** Savepoints open inside the write transaction. */
  private depth = 0;
  /** afterCommit hooks waiting for the outermost COMMIT. */
  private committed: Array<() => void> = [];

  constructor(readonly path: string, private readonly db: SqliteDatabase, readonly readOnly: boolean) {}

  private statement(sql: string): SqliteStatement {
    let stmt = this.statements.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.statements.set(sql, stmt);
    }
    return stmt;
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  run(sql: string, ...params: SqliteValue[]): number {
    return Number(this.statement(sql).run(...params).changes);
  }

  get<T = Record<string, unknown>>(sql: string, ...params: SqliteValue[]): T | undefined {
    return this.statement(sql).get(...params) as T | undefined;
  }

  all<T = Record<string, unknown>>(sql: string, ...params: SqliteValue[]): T[] {
    return this.statement(sql).all(...params) as T[];
  }

  /**
   * `BEGIN IMMEDIATE`, so a read inside can never fail to upgrade with BUSY. A
   * throw rolls back and rethrows. Synchronous only. Nested on the same
   * connection: a SAVEPOINT, committing with the outermost; post-commit work
   * goes through {@link afterCommit}.
   */
  transaction<T>(fn: () => T): T {
    if (this.mode === "read") throw new Error("TomoDb.transaction inside a snapshot");
    if (this.mode === "write") return this.savepoint(fn);
    this.db.exec("BEGIN IMMEDIATE");
    this.mode = "write";
    let result: T;
    try {
      result = fn();
      if (result && typeof (result as { then?: unknown }).then === "function") {
        throw new Error("TomoDb.transaction callbacks must be synchronous");
      }
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch (rollbackErr) {
        log.warn({ err: rollbackErr }, "Database rollback failed");
      }
      this.committed = [];
      throw err;
    } finally {
      this.mode = "none";
      this.depth = 0;
    }
    const hooks = this.committed;
    this.committed = [];
    for (const hook of hooks) {
      try { hook(); } catch (err) { log.warn({ err }, "Database after-commit hook failed"); }
    }
    return result;
  }

  private savepoint<T>(fn: () => T): T {
    const name = `tomo_sp_${++this.depth}`;
    const hooksBefore = this.committed.length;
    this.db.exec(`SAVEPOINT ${name}`);
    try {
      const result = fn();
      if (result && typeof (result as { then?: unknown }).then === "function") {
        throw new Error("TomoDb.transaction callbacks must be synchronous");
      }
      this.db.exec(`RELEASE ${name}`);
      return result;
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO ${name}`);
        this.db.exec(`RELEASE ${name}`);
      } catch (rollbackErr) {
        log.warn({ err: rollbackErr }, "Database savepoint rollback failed");
      }
      this.committed.length = hooksBefore;
      throw err;
    } finally {
      this.depth -= 1;
    }
  }

  /** Now outside a transaction, else after the outermost COMMIT (never on rollback). A throwing hook is logged. */
  afterCommit(hook: () => void): void {
    if (this.mode === "write") {
      this.committed.push(hook);
      return;
    }
    try { hook(); } catch (err) { log.warn({ err }, "Database after-commit hook failed"); }
  }

  /** Is a write transaction open on this connection? */
  inWriteTransaction(): boolean {
    return this.mode === "write";
  }

  /** One deferred read snapshot; inside a write transaction it just runs. Synchronous only. */
  snapshot<T>(fn: () => T): T {
    if (this.mode !== "none") return fn();
    this.db.exec("BEGIN");
    this.mode = "read";
    try {
      const result = fn();
      if (result && typeof (result as { then?: unknown }).then === "function") {
        throw new Error("TomoDb.snapshot callbacks must be synchronous");
      }
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch { /* nothing was written */ }
      throw err;
    } finally {
      this.mode = "none";
    }
  }

  /** `PRAGMA quick_check` (or the full `integrity_check`): `["ok"]` when sound. */
  check(full = false): string[] {
    const rows = this.db.prepare(full ? "PRAGMA integrity_check" : "PRAGMA quick_check").all();
    return rows.map((row) => String(Object.values(row)[0]));
  }

  schemaVersion(): number {
    return Number(this.get<{ user_version: number }>("PRAGMA user_version")?.user_version ?? 0);
  }

  /** The only safe copy of a live database; `dest` must not exist. */
  vacuumInto(dest: string): void {
    if (existsSync(dest)) throw new Error(`${dest} already exists`);
    mkdirSync(dirname(dest), { recursive: true });
    this.db.prepare("VACUUM INTO ?").run(dest);
  }

  close(): void {
    this.statements.clear();
    try {
      this.db.close();
    } catch {
      /* already closed */
    }
  }
}

/** The sidecar files SQLite keeps beside a database in WAL (and rollback) mode. */
const DB_SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;

/** Every path that belongs to the database at `path`. */
export function dbFamily(path: string): string[] {
  return [path, ...DB_SIDECAR_SUFFIXES.map((s) => `${path}${s}`)];
}

let durabilityRelaxed = false;

/** Tests only: later connections skip fsync, for tests that model a crash as stopping, not as disk loss. */
export function relaxDurabilityForTests(): void {
  durabilityRelaxed = true;
}

function connect(path: string, opts: OpenOptions): SqliteDatabase {
  const { DatabaseSync } = loadNodeSqlite();
  const db = new DatabaseSync(path, { readOnly: opts.readOnly === true, timeout: opts.busyTimeoutMs ?? DB_BUSY_TIMEOUT_MS });
  try {
    if (!opts.readOnly) {
      // Switching a new file to WAL needs an exclusive lock SQLite does not
      // wait for, so racing first opens would fail "locked": wait here.
      enableWal(db, opts.busyTimeoutMs ?? DB_BUSY_TIMEOUT_MS);
    }
    db.exec(durabilityRelaxed
      ? "PRAGMA synchronous=OFF; PRAGMA foreign_keys=ON"
      : "PRAGMA synchronous=FULL; PRAGMA fullfsync=1; PRAGMA checkpoint_fullfsync=1; PRAGMA foreign_keys=ON");
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

const SQLITE_BUSY = 5;

function isBusyError(err: unknown): boolean {
  const code = (err as { errcode?: unknown } | null)?.errcode;
  return typeof code === "number" && (code & 0xff) === SQLITE_BUSY;
}

/** `PRAGMA journal_mode=WAL`, retried while another connection holds the lock it needs, for up to `timeoutMs`. */
function enableWal(db: SqliteDatabase, timeoutMs: number): void {
  const deadline = Date.now() + timeoutMs;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      db.exec("PRAGMA journal_mode=WAL");
      return;
    } catch (err) {
      if (!isBusyError(err) || Date.now() >= deadline) throw err;
      Atomics.wait(pause, 0, 0, 10);
    }
  }
}

/** Throws (a corruption error) when the open file does not pass `quick_check`. */
function assertSound(db: SqliteDatabase, path: string): void {
  const rows = db.prepare("PRAGMA quick_check").all().map((row) => String(Object.values(row)[0]));
  if (rows.length !== 1 || rows[0] !== "ok") {
    throw Object.assign(new Error(`${path} failed quick_check: ${rows.slice(0, 5).join("; ")}`), { errcode: SQLITE_CORRUPT });
  }
}

function migrate(db: TomoDb, migrations: readonly Migration[]): void {
  const latest = migrations.reduce((max, m) => Math.max(max, m.version), 0);
  const current = db.schemaVersion();
  if (current > latest) throw new DbSchemaTooNewError(db.path, current, latest);
  if (current === latest) return;
  for (const migration of [...migrations].sort((a, b) => a.version - b.version)) {
    db.transaction(() => {
      // Re-read under the write lock: another process may have run it first.
      const now = db.schemaVersion();
      if (now > latest) throw new DbSchemaTooNewError(db.path, now, latest);
      if (now >= migration.version) return;
      migration.up(db);
      db.exec(`PRAGMA user_version = ${migration.version}`);
    });
  }
}

/** Creates it when missing. A damaged file throws DbDamagedError and is left as it is; only {@link repairDb} moves it. */
export function openTomoDb(path: string, opts: OpenOptions = {}): TomoDb {
  const migrations = opts.migrations ?? TOMO_DB_MIGRATIONS;
  if (opts.readOnly) {
    const db = new TomoDb(path, connect(path, opts), true);
    try {
      const latest = migrations.reduce((max, m) => Math.max(max, m.version), 0);
      const found = db.schemaVersion();
      if (!opts.allowNewerSchema && found > latest) throw new DbSchemaTooNewError(path, found, latest);
      return db;
    } catch (err) {
      db.close();
      throw err;
    }
  }

  mkdirSync(dirname(path), { recursive: true });
  // Read-only first: a writable connection to a damaged file can drop its WAL
  // and checkpoint on close. If that check cannot run, the writable open checks.
  let checked = false;
  if (existsSync(path)) {
    let ro: SqliteDatabase | null = null;
    let failure: unknown = null;
    try {
      ro = connect(path, { ...opts, readOnly: true });
      assertSound(ro, path);
      checked = true;
    } catch (err) {
      if (isCorruptionError(err)) failure = err;
    } finally {
      ro?.close();
    }
    if (failure !== null) throw new DbDamagedError(path, failure);
  }
  const raw = connect(path, opts);
  const db = new TomoDb(path, raw, false);
  try {
    if (!checked) assertSound(raw, path);
    migrate(db, migrations);
    return db;
  } catch (err) {
    db.close();
    if (isCorruptionError(err) && !(err instanceof DbDamagedError)) throw new DbDamagedError(path, err);
    throw err;
  }
}

/** The database failed its check. Nothing was changed; `tomo db repair` (Tomo stopped) copies it aside. */
export class DbDamagedError extends Error {
  readonly errcode = SQLITE_CORRUPT;
  constructor(readonly path: string, cause: unknown) {
    super(`${path} is damaged (${(cause as Error)?.message ?? cause}). Stop Tomo and run \`tomo db repair\` to copy it aside and start a fresh one; \`tomo db check\` shows the damage.`, { cause });
    this.name = "DbDamagedError";
  }
}

// --- Shared connections -----------------------------------------------------

/** One writable connection per file per process (reopened if the file changed), so stores share transactions and skip repeated checks. */
const connections = new Map<string, { db: TomoDb; identity: string }>();

/** Which file is at `path` (device, inode, birth time: an inode number alone can be reused), or null when none. */
function fileIdentity(path: string): string | null {
  try {
    const st = statSync(path);
    return `${st.dev}:${st.ino}:${st.birthtimeMs}`;
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
}

/** This process's writable connection to the database at `path` (opened, and migrated, on first use). */
export function sharedTomoDb(path: string): TomoDb {
  const cached = connections.get(path);
  // Never swapped under an open transaction: its writes would go one way and
  // the rest of the transaction's another.
  if (cached && (cached.db.inWriteTransaction() || cached.identity === fileIdentity(path))) return cached.db;
  if (cached) {
    cached.db.close();
    connections.delete(path);
  }
  const db = openTomoDb(path);
  connections.set(path, { db, identity: fileIdentity(path) ?? "" });
  return db;
}

/** Close the shared connections (tests that remove their database). */
export function closeSharedTomoDbs(): void {
  for (const { db } of connections.values()) db.close();
  connections.clear();
}

// --- Repair -----------------------------------------------------------------

/**
 * With Tomo stopped: copy the database and log aside as `<path>.corrupt-<ts>`,
 * fsync, then delete the log before the main file (a stray WAL would replay
 * into the fresh one), and start fresh. A crash before the deletes leaves the
 * originals. Null, touching nothing, when it passes its check.
 */
export function repairDb(path: string): string | null {
  if (!existsSync(path)) return null;
  let failure: unknown = null;
  let ro: SqliteDatabase | null = null;
  try {
    ro = connect(path, { readOnly: true });
    assertSound(ro, path);
  } catch (err) {
    if (!isCorruptionError(err)) throw err;
    failure = err;
  } finally {
    ro?.close();
  }
  if (failure === null) return null;
  const ts = fileTimestamp();
  for (let n = 0; n < 100; n++) {
    const aside = n === 0 ? `${path}.corrupt-${ts}` : `${path}.corrupt-${ts}-${n}`;
    if (dbFamily(aside).some((p) => existsSync(p))) continue;
    const copied: string[] = [];
    try {
      for (const suffix of ["", "-wal", "-journal"]) {
        if (!existsSync(`${path}${suffix}`)) continue;
        copyFileSync(`${path}${suffix}`, `${aside}${suffix}`, constants.COPYFILE_EXCL);
        copied.push(`${aside}${suffix}`);
        fsyncFile(`${aside}${suffix}`);
      }
      fsyncDirQuietly(dirname(path));
    } catch (err) {
      for (const p of copied) rmSync(p, { force: true });
      throw new Error(`Could not copy the damaged database ${path} aside; nothing was changed`, { cause: err });
    }
    for (const suffix of ["-wal", "-journal", "", "-shm"]) {
      try {
        unlinkSync(`${path}${suffix}`);
      } catch (err) {
        if (!isEnoent(err)) throw new Error(`Copied the damaged database to ${aside} but could not remove ${path}${suffix}; run repair again`, { cause: err });
      }
    }
    fsyncDirQuietly(dirname(path));
    log.warn({ err: failure, file: path, aside }, "Damaged database copied aside; a fresh one starts");
    openTomoDb(path).close();
    return aside;
  }
  throw new Error(`No free name to copy the damaged database ${path} aside`);
}

/** fsync a file the copy depends on: an error here aborts the repair. */
function fsyncFile(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
