import { loadNodeSqlite } from "../db/sqlite.js";
import { log } from "../logger.js";
import { isTransientSqliteError } from "./imsg-attachment-lookup.js";

/**
 * Resolves a message GUID to its chat.db `message.service` value: "iMessage",
 * "iMessageLite" (Apple's satellite relay), "SMS", "RCS".
 *
 * The channel admits an owner DM only on an iMessage row (isImessageService)
 * and marks satellite rows. imsg's JSON (through v0.22) exposes no service on
 * message rows, and a chat GUID's prefix is "any;" whatever the service, so
 * the channel reads it straight from chat.db (Tomo already needs Full Disk
 * Access).
 */
export interface ServiceLookup {
  /** chat.db `message.service` for a GUID, or undefined when unknown/unavailable. */
  serviceForGuid(guid: string): string | undefined;
  /** True while chat.db cannot be opened at all (not merely busy): every GUID answers undefined until it can. */
  isUnreadable(): boolean;
  close(): void;
}

/** How long after a failed open the lookup tries chat.db again. */
const REOPEN_INTERVAL_MS = 60_000;

/** chat.db cannot be opened at all: a failure of the store, which says nothing about the row being read. */
export class ChatDbUnreadableError extends Error {
  override readonly name = "ChatDbUnreadableError";
}

// The node:sqlite surface used here, so this file type-checks without @types
// for the experimental built-in.
interface SqliteStatement {
  get(...params: unknown[]): Record<string, unknown> | undefined;
}
interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  close(): void;
}
export interface SqliteModule {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => SqliteDatabase;
}

/**
 * chat.db-backed `ServiceLookup`. Opens the database read-only on first use
 * (lazy, so construction never throws), prepares one statement, and caches
 * found services in a small LRU so a hot chat doesn't re-hit sqlite per
 * message. A GUID not found is not cached: the row may not be visible yet,
 * and its replay must look again. Any failure (no Full Disk Access, missing
 * DB, schema drift) answers `undefined`: the channel retries such a row and
 * never admits it. A busy/locked database is retried on the next call;
 * anything else at most once per REOPEN_INTERVAL_MS, so fixing the cause
 * needs no restart. Once closed it stays closed: a straggling caller must not
 * reopen the handle after channel teardown.
 */
export class ChatDbServiceLookup implements ServiceLookup {
  private db: SqliteDatabase | null = null;
  private stmt: SqliteStatement | null = null;
  /** When the last open failed for a reason other than busy/locked; null while readable. */
  private openFailedAt: number | null = null;
  private closed = false;
  private readonly cache = new Map<string, string>();
  private readonly maxCache: number;
  private readonly loadSqlite: () => SqliteModule;
  private readonly now: () => number;

  constructor(
    private readonly dbPath: string,
    options: { maxCache?: number; loadSqlite?: () => SqliteModule; now?: () => number } = {},
  ) {
    this.maxCache = options.maxCache ?? 512;
    this.now = options.now ?? Date.now;
    // src/db/sqlite.ts loads node:sqlite lazily and without its
    // ExperimentalWarning. Injectable for tests.
    this.loadSqlite = options.loadSqlite ?? (() => loadNodeSqlite() as unknown as SqliteModule);
  }

  private ensureOpen(): void {
    if (this.db || this.closed) return;
    if (this.openFailedAt !== null && this.now() - this.openFailedAt < REOPEN_INTERVAL_MS) return;
    let db: SqliteDatabase | null = null;
    try {
      const { DatabaseSync } = this.loadSqlite();
      db = new DatabaseSync(this.dbPath, { readOnly: true });
      // prepare() before publishing the handle: if it throws, close the db we
      // just opened so the file handle never leaks.
      this.stmt = db.prepare("SELECT service FROM message WHERE guid = ? LIMIT 1");
      this.db = db;
      if (this.openFailedAt !== null) log.info({ dbPath: this.dbPath }, "imsg service lookup: chat.db is readable again");
      this.openFailedAt = null;
    } catch (err) {
      this.stmt = null;
      this.db = null;
      if (db) {
        try { db.close(); } catch { /* ignore */ }
      }
      if (isTransientSqliteError(err)) {
        log.debug({ err, dbPath: this.dbPath }, "imsg satellite service lookup: chat.db busy, will retry on the next call");
        return;
      }
      // Logged once per outage; the retries in it are only debug.
      if (this.openFailedAt === null) log.warn({ err, dbPath: this.dbPath }, "imsg service lookup unavailable (chat.db not readable); trying again every minute");
      else log.debug({ err, dbPath: this.dbPath }, "imsg service lookup: chat.db still not readable");
      this.openFailedAt = this.now();
    }
  }

  isUnreadable(): boolean {
    return this.openFailedAt !== null;
  }

  serviceForGuid(guid: string): string | undefined {
    if (!guid) return undefined;

    const cached = this.cache.get(guid);
    if (cached !== undefined) {
      // Bump recency (Map preserves insertion order → re-insert = most recent).
      this.cache.delete(guid);
      this.cache.set(guid, cached);
      return cached;
    }

    this.ensureOpen();
    if (!this.stmt) return undefined;

    try {
      const row = this.stmt.get(guid);
      const service = typeof row?.service === "string" && row.service ? row.service : undefined;
      if (service) this.remember(guid, service);
      return service;
    } catch (err) {
      log.debug({ err, guid }, "imsg satellite service lookup query failed");
      return undefined;
    }
  }

  private remember(guid: string, service: string): void {
    this.cache.set(guid, service);
    if (this.cache.size > this.maxCache) {
      // Evict the least-recently-used (first inserted) entry.
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
  }

  close(): void {
    this.closed = true;
    if (this.db) {
      try {
        this.db.close();
      } catch {
        /* ignore */
      }
      this.db = null;
      this.stmt = null;
    }
    this.cache.clear();
  }
}
