import { sharedTomoDb } from "../db/index.js";
import { log } from "../logger.js";
import { ownerActionsNote, type OwnerAction, type OwnerActionRow } from "./note.js";

/** Far more than a person does between two turns; past it the oldest go. */
const MAX_ROWS = 1_000;

/** The note a turn takes. Exactly one of its three ends is called, when that turn is over. */
export interface LiveNote {
  text: string;
  /** The model had it. */
  settle(): void;
  /** It never reached the model. */
  restore(): void;
  /** The model may have had it. */
  interrupted(): void;
}

/**
 * The owner's actions in the app, one row each in Tomo's database, written by
 * the process that carried them out (the web process, or the daemon for what
 * goes through it) and kept until a turn of the owner's session has read them.
 * Merged into one note only when a turn takes it, so an undo after a restart
 * still cancels. Never throws: the owner's action has already happened.
 */
export class OwnerActionLog {
  /** A turn holds a note now. One at a time: two could end in either order and leave the older half standing. */
  private held = false;
  /** Read by a turn, but their delete failed: not told again. */
  private readonly told = new Set<number>();

  constructor(private readonly dbPath: string | undefined, private readonly now: () => number = Date.now) {}

  record(...actions: OwnerAction[]): void {
    const changes = actions.filter((action) => action.before !== action.after);
    if (!this.dbPath || changes.length === 0) return;
    try {
      const db = sharedTomoDb(this.dbPath);
      const at = this.now();
      db.transaction(() => {
        for (const action of changes) db.run("INSERT INTO owner_actions (at, action) VALUES (?, ?)", at, JSON.stringify(action));
        db.run("DELETE FROM owner_actions WHERE id <= (SELECT id FROM owner_actions ORDER BY id DESC LIMIT 1 OFFSET ?)", MAX_ROWS);
      });
    } catch (err) {
      log.warn({ err, kinds: changes.map((action) => action.kind) }, "Could not record what the owner did in the app; Tomo will not be told of it");
    }
  }

  /** What a turn has not read yet, as one note. Undefined when there is nothing to tell, or another turn holds it. */
  take(): LiveNote | undefined {
    if (!this.dbPath || this.held) return undefined;
    try {
      const rows = this.unread();
      if (rows.length === 0) return undefined;
      const text = ownerActionsNote(rows);
      const ids = rows.map((row) => row.id);
      if (text === undefined) { this.forget(ids); return undefined; }
      const fresh = rows.filter((row) => !row.handed).map((row) => row.id);
      // Before the turn runs: a crash in it must find them marked. Unmarked, an undo would cancel what the turn read, so it waits.
      if (!this.mark(fresh, true)) return undefined;
      this.held = true;
      return {
        text,
        settle: () => { this.held = false; this.forget(ids); },
        restore: () => { this.held = false; this.mark(fresh, false); },
        interrupted: () => { this.held = false; },
      };
    } catch (err) {
      log.warn({ err }, "Could not read what the owner did in the app; Tomo is told at a later turn");
      return undefined;
    }
  }

  private unread(): OwnerActionRow[] {
    return sharedTomoDb(this.dbPath!)
      .all<{ id: number; at: number; handed: number; action: string }>("SELECT id, at, handed, action FROM owner_actions ORDER BY id")
      .filter((row) => !this.told.has(row.id))
      .map((row) => ({ id: row.id, at: row.at, handed: row.handed !== 0, action: JSON.parse(row.action) as OwnerAction }));
  }

  private mark(ids: readonly number[], handed: boolean): boolean {
    return this.write("mark", (run) => { for (const id of ids) run("UPDATE owner_actions SET handed = ? WHERE id = ?", handed ? 1 : 0, id); });
  }

  private forget(ids: readonly number[]): void {
    if (!this.write("remove", (run) => { for (const id of ids) run("DELETE FROM owner_actions WHERE id = ?", id); })) for (const id of ids) this.told.add(id);
  }

  private write(what: string, fn: (run: (sql: string, ...params: number[]) => void) => void): boolean {
    try {
      const db = sharedTomoDb(this.dbPath!);
      db.transaction(() => { fn((sql, ...params) => { db.run(sql, ...params); }); });
      return true;
    } catch (err) {
      log.warn({ err, what }, "Could not update the owner's recorded actions");
      return false;
    }
  }
}
