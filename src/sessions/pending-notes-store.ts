import { existsSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { DbDamagedError, openTomoDb, sharedTomoDb, type TomoDb } from "../db/index.js";
import { deleteMeta, digestOf, metaValue, setMeta } from "../db/legacy.js";
import { fsyncDirQuietly, isEnoent, writeJsonAtomicSync } from "../fs-utils.js";
import { log } from "../logger.js";
import { fileTimestamp } from "./transcript-names.js";

/** The pre-SQLite notes file, and what a rollback export writes. */
interface PendingNotesFile {
  version: 1;
  notes: Record<string, string[]>;
}

/** The pre-SQLite file, in the sessions directory. Imported once, then renamed. */
export const LEGACY_PENDING_NOTES_FILENAME = "_pending_notes.json";
const LEGACY_MARKER_FILENAME = "_pending_notes.quarantined.json";
/**
 * `meta` row, present only between an import's commit and the rename of the
 * file it imported: that file's digest. A crash in between leaves the file
 * and this row, and the next start renames the file without importing it
 * again. Cleared once the file is renamed, so a later file (after a rollback)
 * is always imported, whatever its bytes.
 */
const IMPORT_PENDING_KEY = "legacy_pending_notes_import_pending";
/**
 * `meta` row set by `tomo db export pending-notes`: from then on the exported
 * file is the truth. The next start imports it if it is there (a rollback
 * called off, or an older Tomo that left notes); if it is gone (an older Tomo
 * delivered every note and deleted it) the table is emptied, so nothing is
 * delivered twice. While the value starts with EXPORT_WRITING_PREFIX, a
 * missing file means the export never landed and the table is kept (see
 * exportPendingNotesToFile).
 */
export const EXPORTED_KEY = "legacy_pending_notes_exported";

export type MoveOutcome = "moved" | "taken" | "gone";

/**
 * The durable half of the pending-notes queue (src/agent/pending-notes-queue.ts):
 * one row per note in Tomo's database, `pending_notes(session_key, position, note)`.
 * A write replaces one session's rows in one transaction, so it never touches
 * another session's notes; a re-key moves the rows in one transaction too.
 *
 * The legacy file `sessions/_pending_notes.json`, found on first use, is
 * imported in one transaction and renamed to `.migrated-<ts>`. Only a
 * pre-SQLite Tomo writes it (e.g. after a rollback), so it is the newest truth
 * and replaces the table. Its digest (IMPORT_PENDING_KEY) keeps a crash before
 * the rename from importing it twice; EXPORTED_KEY covers the rollback export.
 * A file that will not read is moved aside unchanged (`.corrupt-<ts>`, marker
 * first) and the owner told. Tomo never writes that file except through
 * `tomo db export pending-notes`.
 *
 * The database opens lazily, on the first note read or write, so a store that
 * never touches notes (`tomo status`) never opens it. Only a store built with
 * `maintenance` (the daemon's) imports the legacy file; another process that
 * finds it not yet imported throws and leaves it for the daemon.
 *
 * When the database cannot be opened, every call throws and the queue keeps
 * notes in memory. A damaged database is left as it is (see src/db);
 * `damage()` says why, so the daemon can tell the owner to run
 * `tomo db repair`.
 */
export class PendingNotesStore {
  private db: TomoDb | null = null;
  private unreadable: unknown = null;
  /** The last open failed because the database is damaged (cleared by a good open). */
  private damaged: DbDamagedError | null = null;
  /** Told after the unreadable old notes file was moved aside (a marker already names it). */
  onQuarantined?: (aside: string) => void;

  constructor(
    private readonly sessionsDir: string,
    readonly dbPath: string,
    private readonly opts: { readOnly: boolean; maintenance: boolean; move: (from: string, to: string) => MoveOutcome },
  ) {}

  private get legacyPath(): string {
    return join(this.sessionsDir, LEGACY_PENDING_NOTES_FILENAME);
  }

  private get legacyMarkerPath(): string {
    return join(this.sessionsDir, LEGACY_MARKER_FILENAME);
  }

  /**
   * The open database, imported and ready. Throws when it cannot be. A
   * writable store uses this process's shared connection (sharedTomoDb), so
   * its writes can join another store's transaction (a sub-session report's
   * note and its delivered mark commit together).
   */
  private ready(): TomoDb {
    let db: TomoDb;
    try {
      if (this.opts.readOnly) {
        if (this.db) return this.db;
        db = openTomoDb(this.dbPath, { readOnly: true });
      } else {
        db = sharedTomoDb(this.dbPath);
        if (db === this.db) return db;
        // The import moves the old file once its rows are in: never inside
        // another transaction, which could still roll those rows back.
        if (db.inWriteTransaction()) throw new Error("The pending notes store is first used inside another database transaction; it is opened on its own first");
      }
    } catch (err) {
      if (err instanceof DbDamagedError) this.damaged = err;
      throw err;
    }
    this.damaged = null;
    try {
      if (this.opts.maintenance && !this.opts.readOnly) this.importLegacy(db);
      else if (!this.opts.readOnly && existsSync(this.legacyPath)) {
        throw new Error(`${this.legacyPath} has not been imported into the database yet; Tomo imports it when it starts`);
      }
    } catch (err) {
      if (this.opts.readOnly) db.close();
      throw err;
    }
    this.db = db;
    return db;
  }

  /** Why the database could not be opened, when it is damaged (null: it is not, or not known yet). */
  damage(): DbDamagedError | null {
    return this.damaged;
  }

  /** Is the database usable? Throws when not (a re-key checks before it moves anything). */
  assertReady(): void {
    if (this.opts.readOnly && !existsSync(this.dbPath)) return;
    this.ready();
  }

  get(key: string): string[] {
    if (this.opts.readOnly && !this.db && !existsSync(this.dbPath)) return [];
    return this.ready()
      .all<{ note: string }>("SELECT note FROM pending_notes WHERE session_key = ? ORDER BY position", key)
      .map((row) => row.note);
  }

  /** Replace one session's notes (an empty list removes them), in one transaction. */
  set(key: string, notes: string[]): void {
    this.setWith(key, notes, () => {});
  }

  /**
   * {@link set}, with `also` in the same transaction: its writes to the same
   * database (another store on this process's shared connection) commit with
   * the notes, or neither does. Anything `also` throws rolls both back.
   */
  setWith(key: string, notes: string[], also: () => void): void {
    if (this.opts.readOnly) throw new Error("Read-only session store");
    const db = this.ready();
    // Outermost only: inside another transaction a commit here would not be
    // one, and the caller acts on it (the queue keeps the note, the delivery
    // wakes the owning session).
    if (db.inWriteTransaction()) throw new Error("PendingNotesStore.setWith must not run inside another transaction");
    db.transaction(() => {
      writeNotes(db, key, notes);
      also();
    });
  }

  /** `oldKey`'s notes go after `newKey`'s, under `newKey`, in one transaction. */
  rekey(oldKey: string, newKey: string): void {
    if (this.opts.readOnly) throw new Error("Read-only session store");
    if (oldKey === newKey) return;
    const db = this.ready();
    db.transaction(() => {
      const moved = readNotes(db, oldKey);
      if (moved.length === 0) return;
      writeNotes(db, newKey, [...readNotes(db, newKey), ...moved]);
      writeNotes(db, oldKey, []);
    });
  }

  /** Every session's notes (export, tests). */
  all(): Record<string, string[]> {
    return readAllNotes(this.ready());
  }

  close(): void {
    // The shared connection is the process's, not this store's.
    if (this.opts.readOnly) this.db?.close();
    this.db = null;
  }

  // --- Legacy file import ---

  private importLegacy(db: TomoDb): void {
    const merge = this.finishStagedExport(db);
    // Read inside the write transaction: what is imported is what the file
    // held while nobody else could write the table.
    const outcome = db.transaction((): { notes: Record<string, string[]>; displaced: number } | "none" | "unlanded" | "consumed" | "unreadable" | "pending" => {
      let raw: Buffer;
      try {
        raw = readFileSync(this.legacyPath);
      } catch (err) {
        if (isEnoent(err)) {
          const mark = metaValue(db, EXPORTED_KEY);
          if (mark === undefined) return "none";
          if (mark.startsWith(EXPORT_WRITING_PREFIX)) {
            // The export's file never reached the legacy path: the table is still the truth.
            deleteMeta(db, EXPORTED_KEY);
            return "unlanded";
          }
          db.run("DELETE FROM pending_notes");
          deleteMeta(db, EXPORTED_KEY);
          return "consumed";
        }
        this.unreadable = err;
        return "unreadable";
      }
      let notes: Record<string, string[]>;
      try {
        notes = parsePendingNotesFile(raw);
      } catch (err) {
        this.unreadable = err;
        return "unreadable";
      }
      const digest = digestOf(raw);
      if (metaValue(db, IMPORT_PENDING_KEY) === digest) return "pending";
      const displaced = merge ? 0 : Number(db.get<{ n: number }>("SELECT count(*) AS n FROM pending_notes")?.n ?? 0);
      if (merge) {
        // The older Tomo never saw the export (it was still staged): the
        // table's notes were never delivered, and the file's came after them.
        for (const [key, list] of Object.entries(notes)) writeNotes(db, key, [...readNotes(db, key), ...list]);
      } else {
        db.run("DELETE FROM pending_notes");
        for (const [key, list] of Object.entries(notes)) writeNotes(db, key, list);
      }
      setMeta(db, IMPORT_PENDING_KEY, digest);
      deleteMeta(db, EXPORTED_KEY);
      return { notes, displaced };
    });
    // Committed: a staged export merged above is in the table now.
    if (typeof outcome === "object" || outcome === "pending") this.removeStaged();
    if (outcome === "none") return;
    if (outcome === "unlanded") {
      log.warn({ file: this.legacyPath }, "A pending notes rollback export never wrote its file; the notes stay in the database");
      return;
    }
    if (outcome === "consumed") {
      log.info("The exported pending notes file is gone (an older Tomo delivered its notes): the table was emptied");
      return;
    }
    if (outcome === "unreadable") {
      // Moved aside by us, not consumed by an older Tomo: the table stays the
      // truth. The mark goes first: a settled one beside no file would read,
      // at the next start, as every note delivered.
      deleteMeta(db, EXPORTED_KEY);
      this.quarantineLegacy(this.unreadable);
      this.removeStaged();
      return;
    }
    if (typeof outcome === "object") {
      const { notes } = outcome;
      const count = Object.values(notes).reduce((n, list) => n + list.length, 0);
      log.info({ file: this.legacyPath, sessions: Object.keys(notes).length, notes: count }, "Imported the pending notes file into the database");
      if (outcome.displaced > 0) {
        log.warn({ displaced: outcome.displaced }, "The imported pending notes file replaced notes already in the database (it was written after them, by an older Tomo)");
      }
    }
    // After the commit: a crash before this leaves the file, whose digest now matches.
    const ts = fileTimestamp();
    for (let n = 0; n < 100; n++) {
      const to = n === 0 ? `${this.legacyPath}.migrated-${ts}` : `${this.legacyPath}.migrated-${ts}-${n}`;
      let moved: MoveOutcome;
      try {
        moved = this.opts.move(this.legacyPath, to);
      } catch (err) {
        log.warn({ err, file: this.legacyPath }, "Imported the pending notes file but could not rename it; will retry next start");
        return;
      }
      if (moved === "taken") continue;
      deleteMeta(db, IMPORT_PENDING_KEY);
      return;
    }
  }

  /**
   * A rollback export stopped between its steps (see exportPendingNotesToFile).
   * A staged file whose mark settled is the export: with nothing at the legacy
   * path it is renamed into place and imported like one. With a file there
   * too, an older Tomo started without seeing the export and wrote its own:
   * that file is MERGED into the table (returns true) instead of replacing
   * it, since the table's notes, the export's, were never delivered. Any
   * other staged file never reached the legacy path and goes (its notes are
   * the table's).
   */
  private finishStagedExport(db: TomoDb): boolean {
    const staged = stagedExportPath(this.legacyPath);
    const mark = metaValue(db, EXPORTED_KEY);
    const settled = mark !== undefined && !mark.startsWith(EXPORT_WRITING_PREFIX);
    if (!existsSync(staged)) {
      // An export file reaches the legacy path only once its mark settles:
      // a file there beside a "writing" mark is an older Tomo's own.
      if (mark !== undefined && !settled && existsSync(this.legacyPath)) {
        log.warn({ file: this.legacyPath }, "An older Tomo wrote its own pending notes file after a rollback export that never landed; merging it into the database");
        return true;
      }
      return false;
    }
    if (settled && !existsSync(this.legacyPath)) {
      renameSync(staged, this.legacyPath);
      log.warn({ file: this.legacyPath }, "Finished a pending notes rollback export that stopped before its file was in place");
      return false;
    }
    if (settled) {
      log.warn({ file: this.legacyPath }, "An older Tomo wrote its own pending notes file while the rollback export was still staged; merging it into the database");
      // The staged file goes once the import commits (with the mark), or stays for the next start.
      this.stagedToRemove = staged;
      return true;
    }
    // Never published (the mark is "writing", or gone): its notes are the table's.
    unlinkSync(staged);
    if (mark !== undefined && existsSync(this.legacyPath)) {
      log.warn({ file: this.legacyPath }, "An older Tomo wrote its own pending notes file after a rollback export that never landed; merging it into the database");
      return true;
    }
    return false;
  }

  private stagedToRemove: string | null = null;

  private removeStaged(): void {
    if (this.stagedToRemove === null) return;
    try { unlinkSync(this.stagedToRemove); } catch (err) { if (!isEnoent(err)) log.warn({ err }, "Could not remove the staged pending notes export"); }
    this.stagedToRemove = null;
  }

  /**
   * Move the unreadable legacy file aside, byte for byte, as
   * `_pending_notes.json.corrupt-<ts>`, the marker naming it on disk first.
   * Throws when it cannot be moved: it must not be lost behind a database
   * that reads as empty.
   */
  private quarantineLegacy(cause: unknown): void {
    const path = this.legacyPath;
    const ts = fileTimestamp();
    for (let n = 0; n < 100; n++) {
      const aside = n === 0 ? `${path}.corrupt-${ts}` : `${path}.corrupt-${ts}-${n}`;
      const before = this.readMarker();
      let outcome: MoveOutcome | undefined;
      try {
        // A marker that will not read is left as it is: its notice names the
        // asides by pattern, this one included.
        if (before !== null) writeJsonAtomicSync(this.legacyMarkerPath, { asides: [...(before ?? []), aside] }, { fsync: true });
        outcome = this.opts.move(path, aside);
      } finally {
        if (outcome !== "moved" && before !== null) {
          try {
            if (before === undefined) unlinkSync(this.legacyMarkerPath);
            else writeJsonAtomicSync(this.legacyMarkerPath, { asides: before }, { fsync: true });
          } catch (err) {
            if (!isEnoent(err)) log.warn({ err }, "Could not restore the pending notes quarantine marker");
          }
        }
      }
      if (outcome === "taken") continue;
      if (outcome === "gone") return;
      log.error({ err: cause, file: path, aside }, "Pending notes file could not be read; moved it aside unchanged (its notes were not imported)");
      this.tell(aside);
      return;
    }
    throw new Error("No free name to move the pending notes file aside", { cause });
  }

  private tell(aside: string): void {
    try {
      this.onQuarantined?.(aside);
    } catch (err) {
      log.warn({ err }, "Pending notes quarantine listener failed");
    }
  }

  // --- Quarantine marker (the unreadable legacy file's) ---

  /**
   * Old notes files moved aside because they would not read, that the owner
   * has not been told about yet; undefined: none. A marker that will not read
   * counts as one naming no file (the notice then names them by pattern).
   */
  quarantined(): string[] | undefined {
    const marker = this.readMarker();
    return marker === null ? [] : marker;
  }

  /** The marker's asides; undefined: no marker; null: a marker that will not read. */
  private readMarker(): string[] | undefined | null {
    let raw: string;
    try {
      raw = readFileSync(this.legacyMarkerPath, "utf-8");
    } catch (err) {
      return isEnoent(err) ? undefined : null;
    }
    try {
      const asides = (JSON.parse(raw) as { asides?: unknown }).asides;
      return Array.isArray(asides) ? asides.filter((a): a is string => typeof a === "string") : null;
    } catch {
      return null;
    }
  }

  /** The owner was told about `asides`: they leave the marker, which goes once empty. */
  clearQuarantined(asides: string[]): void {
    const before = this.readMarker();
    if (before === undefined) return;
    // A marker that will not read goes only after the notice that named its
    // asides by pattern (it names no file); one that named files did not cover it.
    if (before === null && asides.length > 0) return;
    const left = (before ?? []).filter((a) => !asides.includes(a));
    try {
      if (left.length > 0) writeJsonAtomicSync(this.legacyMarkerPath, { asides: left }, { fsync: true });
      else unlinkSync(this.legacyMarkerPath);
    } catch (err) {
      if (!isEnoent(err)) log.warn({ err }, "Could not update the pending notes quarantine marker");
    }
  }
}

function readNotes(db: TomoDb, key: string): string[] {
  return db.all<{ note: string }>("SELECT note FROM pending_notes WHERE session_key = ? ORDER BY position", key).map((r) => r.note);
}

function writeNotes(db: TomoDb, key: string, notes: string[]): void {
  db.run("DELETE FROM pending_notes WHERE session_key = ?", key);
  notes.forEach((note, i) => {
    db.run("INSERT INTO pending_notes (session_key, position, note) VALUES (?, ?, ?)", key, i, note);
  });
}

function readAllNotes(db: TomoDb): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const row of db.all<{ session_key: string; note: string }>("SELECT session_key, note FROM pending_notes ORDER BY session_key, position")) {
    (out[row.session_key] ??= []).push(row.note);
  }
  return out;
}

/** Parse the legacy file; throws for anything but `{ notes: { key: string[] } }` in valid UTF-8. */
export function parsePendingNotesFile(raw: Buffer): Record<string, string[]> {
  const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)) as Partial<PendingNotesFile> | null;
  const notes = data?.notes;
  if (!notes || typeof notes !== "object" || Array.isArray(notes)
    || !Object.values(notes).every((v) => Array.isArray(v) && v.every((n) => typeof n === "string"))) {
    throw new Error("not a pending notes file");
  }
  return notes;
}

/**
 * Prefix of the EXPORTED_KEY value while a rollback export is between its
 * mark and its file: the mark and the snapshot are committed, the file is not
 * at the legacy path yet (at most staged beside it). The next start reads that
 * as an export that never landed: the table stays the truth. Any other value
 * (a timestamp) is a settled export.
 */
export const EXPORT_WRITING_PREFIX = "writing ";

/** Where a rollback export stages its file before the mark settles and it is renamed into place. */
export function stagedExportPath(out: string): string {
  return `${out}.export-staged`;
}

/**
 * Write every note to the legacy file at `out`, fsynced. The table itself is
 * not changed, so an export can be repeated. Returns how many notes were
 * written.
 *
 * With `mark` (the rollback path, to the file the older Tomo reads) the
 * export is recorded in `meta` (EXPORTED_KEY), the mark committed BEFORE any
 * file reaches `out` (the order the cron export uses):
 *
 * 1. the snapshot and a "writing" mark commit together;
 * 2. the file is written, fsynced, to a staged path beside `out`;
 * 3. the mark settles (a timestamp);
 * 4. the staged file is renamed to `out`.
 *
 * So `out` never holds an export without its settled mark (a file without it
 * would be imported at the next start as one an older Tomo wrote, bringing
 * back notes delivered since), and a settled mark without `out` is either the
 * staged file still waiting (the next start imports it) or an older Tomo that
 * delivered every note and deleted the file (the next start empties the
 * table). A failure before step 3 takes the mark back; one it cannot take
 * back stays "writing", which the next start reads as "never landed".
 *
 * Refuses while a settled mark is there: a second export would overwrite the
 * one fact that says an older Tomo may have delivered the table's notes.
 */
export function exportPendingNotesToFile(db: TomoDb, out: string, opts: { mark: boolean }): number {
  const count = (notes: Record<string, string[]>): number => Object.values(notes).reduce((n, list) => n + list.length, 0);
  if (!opts.mark) {
    const notes = readAllNotes(db);
    writeJsonAtomicSync(out, { version: 1, notes } satisfies PendingNotesFile, { fsync: true });
    return count(notes);
  }
  const at = new Date().toISOString();
  const notes = db.transaction(() => {
    const prev = metaValue(db, EXPORTED_KEY);
    if (prev !== undefined && !prev.startsWith(EXPORT_WRITING_PREFIX)) {
      throw new Error("The notes were already exported for a rollback, and that export is not settled yet. "
        + "Start this Tomo once (it imports the exported file, or, when it is gone, takes it that an older Tomo delivered every note), then export again.");
    }
    setMeta(db, EXPORTED_KEY, `${EXPORT_WRITING_PREFIX}${at}`);
    return readAllNotes(db);
  });
  const staged = stagedExportPath(out);
  try {
    writeJsonAtomicSync(staged, { version: 1, notes } satisfies PendingNotesFile, { fsync: true });
    db.run("UPDATE meta SET value = ? WHERE key = ?", at, EXPORTED_KEY);
  } catch (err) {
    takeBack(db, staged);
    throw err;
  }
  try {
    renameSync(staged, out);
  } catch (err) {
    // Settled, but not in place: undo both, or the next start imports the staged file.
    takeBack(db, staged);
    throw err;
  }
  fsyncDirQuietly(dirname(out));
  return count(notes);
}

/**
 * Best effort: undo the mark, then remove the staged file, but only once the
 * mark is undone or back to "writing". A staged file beside a settled mark is
 * the export (the next start imports it); removing it with the mark left
 * settled would read, at the next start, as an older Tomo that delivered every
 * note.
 */
function takeBack(db: TomoDb, staged: string): void {
  let undone = false;
  try {
    deleteMeta(db, EXPORTED_KEY);
    undone = true;
  } catch {
    try {
      db.run("UPDATE meta SET value = ? WHERE key = ?", `${EXPORT_WRITING_PREFIX}${new Date().toISOString()}`, EXPORTED_KEY);
      undone = true;
    } catch { /* the staged file stays, for the next start to import */ }
  }
  if (undone) {
    try { unlinkSync(staged); } catch { /* the next start removes it */ }
  }
}


