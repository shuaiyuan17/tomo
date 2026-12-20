import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadNodeSqlite, type SqliteDatabase } from "./sqlite.js";

/**
 * The one lock the daemon (for its lifetime) and maintenance commands share:
 * a pid check is not enough, as launchd can respawn the daemon mid-repair.
 * Holding it is `BEGIN EXCLUSIVE` on a scratch SQLite file, a kernel record
 * lock that dies with the process, so it is never stale. In `~/.tomo`, not
 * `data/`, which a restore swaps. One holder per process.
 */
const MAINTENANCE_LOCK_FILENAME = "tomo.lock";

export function maintenanceLockPath(tomoHome: string): string {
  return join(tomoHome, MAINTENANCE_LOCK_FILENAME);
}

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

export interface MaintenanceLock {
  readonly path: string;
  /** Let go of the lock. Idempotent. Exiting the process releases it too. */
  release(): void;
}

/** A strong reference: a collected connection closes and drops the lock. */
const held = new Set<SqliteDatabase>();

function isBusy(err: unknown): boolean {
  const code = (err as { errcode?: unknown } | null)?.errcode;
  if (typeof code !== "number") return false;
  const primary = code & 0xff;
  return primary === SQLITE_BUSY || primary === SQLITE_LOCKED;
}

/** Null when still held after `waitMs`; other failures throw. */
export function acquireMaintenanceLock(path: string, opts: { waitMs?: number } = {}): MaintenanceLock | null {
  mkdirSync(dirname(path), { recursive: true });
  const { DatabaseSync } = loadNodeSqlite();
  let db: SqliteDatabase | null = new DatabaseSync(path, { timeout: Math.max(0, opts.waitMs ?? 0) });
  try {
    db.exec("BEGIN EXCLUSIVE");
  } catch (err) {
    db.close();
    if (isBusy(err)) return null;
    throw err;
  }
  held.add(db);
  return {
    path,
    release() {
      if (!db) return;
      const conn = db;
      db = null;
      held.delete(conn);
      try {
        conn.exec("ROLLBACK");
      } catch {
        /* closing releases it anyway */
      }
      conn.close();
    },
  };
}

/** `signInOpen`: an OpenCode ChatGPT sign-in may hold it, and is named. */
export function maintenanceLockBusyMessage(path: string, signInOpen = false): string {
  if (signInOpen) {
    return `A ChatGPT sign-in (\`tomo login openai\`) is open, or Tomo is running, or another maintenance command is (${path} is locked). Let the sign-in finish (or press Ctrl-C in it), or stop Tomo first (\`tomo stop\`), or wait for the other command to finish.`;
  }
  return `Tomo is running, or another maintenance command is (${path} is locked). Stop Tomo first (\`tomo stop\`), or wait for the other command to finish.`;
}
