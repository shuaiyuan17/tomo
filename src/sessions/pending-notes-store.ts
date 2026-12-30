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
 * Between an import's commit and the rename of its file: that file's digest,
 * so a crash in between renames without importing again. Cleared after the
 * rename, so a later file is always imported.
 */
const IMPORT_PENDING_KEY = "legacy_pending_notes_import_pending";
/**
 * Set by `tomo db export pending-notes`: the exported file is the truth from
 * then on. The next start imports it if there, else (an older Tomo delivered
 * and deleted it) empties the table. A value starting EXPORT_WRITING_PREFIX
 * means the export never landed and the table is kept.
 */
export const EXPORTED_KEY = "legacy_pending_notes_exported";

export type MoveOutcome = "moved" | "taken" | "gone";

/**
 * The durable half of the pending-notes queue: `pending_notes` rows in Tomo's
 * database; a write or re-key replaces one session's rows in one transaction.
 * The legacy `sessions/_pending_notes.json`, written only by a pre-SQLite Tomo
 * (a rollback), is the newest truth: the daemon (`maintenance`) imports it,
 * replacing the table, and renames it `.migrated-<ts>`; another process that
 * finds it throws and leaves it. An unreadable one is moved aside and the
 * owner told. The database opens lazily; when it cannot, every call throws and
 * the queue keeps notes in memory (`damage()` says why).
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

  /** A writable store uses the shared connection, so its writes can join another store's transaction. */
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

  /** {@link set} with `also` in the same transaction: both commit or neither. */
  setWith(key: string, notes: string[], also: () => void): void {
    if (this.opts.readOnly) throw new Error("Read-only session store");
    const db = this.ready();
    // Outermost only: nested, the commit would not be one, and the caller acts on it.
    if (db.inWriteTransaction()) throw new Error("PendingNotesStore.setWith must not run inside another transaction");
    db.transaction(() => {
      writeNotes(db, key, notes);
      also();
    });
  }

  /** Replace two sessions' notes with `also`, in one transaction: all three commit or none (a note leaving one queue for the other). */
  setBothWith(a: string, aNotes: string[], b: string, bNotes: string[], also: () => void): void {
    if (this.opts.readOnly) throw new Error("Read-only session store");
    const db = this.ready();
    if (db.inWriteTransaction()) throw new Error("PendingNotesStore.setBothWith must not run inside another transaction");
    db.transaction(() => {
      writeNotes(db, a, aNotes);
      writeNotes(db, b, bNotes);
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
      // Moved aside by us, so the table stays the truth. Mark first: a settled
      // mark beside no file would read as every note delivered.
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
   * A rollback export stopped between steps. A staged file with a settled mark
   * is the export: renamed into place and imported. If an older Tomo wrote its
   * own file meanwhile, that is MERGED (true), since the table's notes were never
   * delivered. Any other staged file goes.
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

  /** Marker first, then the file byte for byte. Throws when it cannot move: it must not hide behind an empty-reading table. */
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

  /** Not yet told to the owner; undefined: none. An unreadable marker counts as one naming no file. */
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

/** The EXPORTED_KEY value while the file is not at the legacy path yet: read at the next start as never landed. */
export const EXPORT_WRITING_PREFIX = "writing ";

/** Where a rollback export stages its file before the mark settles and it is renamed into place. */
export function stagedExportPath(out: string): string {
  return `${out}.export-staged`;
}

/**
 * Every note to the legacy file at `out`, fsynced; the table is unchanged.
 * With `mark` (rollback): the snapshot and a "writing" mark commit, the file is
 * staged and fsynced, the mark settles, then the file is renamed to `out`. So
 * `out` never holds an export without its settled mark (it would be imported
 * as an older Tomo's, bringing back delivered notes). A failure before the mark
 * settles takes it back. Refuses while a settled mark is there: it is the one
 * fact that says an older Tomo may have delivered the table's notes.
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

/** The staged file goes only once the mark is undone or "writing": beside a settled mark it is the export. */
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


