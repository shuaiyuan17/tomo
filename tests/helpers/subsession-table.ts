import { dirname, join } from "node:path";
import { TERMINAL_STATUSES, type SubsessionStatus } from "../../src/agent/subsessions/types.js";
import { sharedTomoDb, type TomoDb } from "../../src/db/index.js";

/**
 * The sub-session table in the shape of its legacy JSON file, read from and
 * written to its rows in tomo.db (src/agent/subsessions/store.ts). `path` is
 * the store's path (the legacy file's, beside the database). Rows are read and written raw,
 * bypassing the store's parser, so a test can still plant a record in the
 * shape an older Tomo left it.
 */

function dbOf(path: string): TomoDb {
  return sharedTomoDb(join(dirname(path), "tomo.db"));
}

/** The table, as the old file's JSON (records exactly as stored). */
export function readTableFile(path: string): any {
  const db = dbOf(path);
  const state = db.get<{ next_id: number; untrusted: string | null }>("SELECT next_id, untrusted FROM subsessions_state WHERE one = 1");
  const tasks = db.all<{ record: string }>("SELECT record FROM subsessions ORDER BY seq").map((r) => JSON.parse(r.record) as unknown);
  return { version: 1, nextId: state?.next_id ?? 1, tasks, ...(state?.untrusted ? { untrusted: JSON.parse(state.untrusted) as unknown } : {}) };
}

/** Replace the table's rows with `table` (the old file's JSON), as stored, unparsed. */
export function writeTableFile(path: string, table: any): void {
  const db = dbOf(path);
  db.transaction(() => {
    db.run("DELETE FROM subsessions");
    for (const task of table.tasks as Array<{ id: string }>) db.run("INSERT INTO subsessions (id, record) VALUES (?, ?)", task.id, JSON.stringify(task));
    db.run("INSERT INTO subsessions_state (one, next_id, untrusted) VALUES (1, ?, ?) ON CONFLICT (one) DO UPDATE SET next_id = excluded.next_id, untrusted = excluded.untrusted",
      table.nextId, table.untrusted ? JSON.stringify(table.untrusted) : null);
  });
}

/** The database forgets its table, and that it ever imported one: as before this version's first start. */
export function forgetTable(path: string): void {
  const db = dbOf(path);
  db.transaction(() => {
    db.run("DELETE FROM subsessions");
    db.run("DELETE FROM subsessions_state");
    db.run("DELETE FROM meta WHERE key LIKE 'legacy_subsessions_%'");
  });
}

/**
 * Leave the table as an import of the old file's `.bak` once left it (the
 * import itself is gone, rows it marked remain): marked untrusted
 * ("recovered", the owner not told yet) and every open task `restored`. A
 * test then sees how a start treats such a table. `_primary` is ignored: it
 * was the content the lost file had.
 */
export function loseTableToBackup(path: string, _primary?: string): void {
  const table = readTableFile(path) as { tasks: Array<{ status: string; restored?: boolean }>; untrusted?: unknown };
  for (const task of table.tasks) if (!TERMINAL_STATUSES.has(task.status as SubsessionStatus)) task.restored = true;
  table.untrusted = { since: Date.now(), reason: "recovered" };
  writeTableFile(path, table);
}
