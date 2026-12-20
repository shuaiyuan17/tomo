import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { isEnoent, writeJsonAtomicSync } from "../fs-utils.js";
import { isRecord } from "../is-record.js";
import { log } from "../logger.js";

/**
 * A `{ version: 1, <field>: { <key>: <row> } }` file that the daemon reads
 * once at start and rewrites whole after each change (`pauses.json`,
 * `summons.json`).
 *
 * ONE WRITER. Only the daemon opens these files, and the pid file keeps it to
 * one, so the rewrite takes no lock: the caller's map is the newest state there
 * is. A CLI or web writer would need the registry's pattern (lock, fresh read,
 * mutate, write) first.
 *
 * UNREADABLE IS NOT EMPTY. Only ENOENT reads as "nothing there". A file that
 * exists and cannot be read or parsed loads as no rows, and every `save` is
 * refused until the next start, so the file stays as it was for the owner to
 * repair: it may hold a pause or a summon nobody else records. A single row of
 * the wrong shape does not make the file unreadable; it is left out of the map
 * and written back verbatim.
 */
export class KeyedJsonFile<T> {
  private unreadable = false;
  private refusalLogged = false;
  /** Rows of a readable file that are not `T`, carried through every rewrite. */
  private unparsed: Record<string, unknown> = {};

  constructor(
    private readonly path: string | null,
    private readonly field: string,
    private readonly isRow: (value: unknown) => value is T,
  ) {}

  /** The file exists and could not be read: what it holds is unknown. */
  isUnreadable(): boolean {
    return this.unreadable;
  }

  load(): Map<string, T> {
    const rows = new Map<string, T>();
    if (!this.path) return rows;
    let text: string;
    try {
      text = readFileSync(this.path, "utf-8");
    } catch (err) {
      if (isEnoent(err)) return rows;
      return this.markUnreadable(err, rows);
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch (err) {
      return this.markUnreadable(err, rows);
    }
    const stored = isRecord(data) ? data[this.field] : undefined;
    if (!isRecord(stored)) return this.markUnreadable(new Error(`missing or malformed \`${this.field}\` object`), rows);
    for (const [key, row] of Object.entries(stored)) {
      if (this.isRow(row)) rows.set(key, row);
      else this.unparsed[key] = row;
    }
    if (Object.keys(this.unparsed).length > 0) {
      log.warn({ file: this.path, keys: Object.keys(this.unparsed) }, "Ignoring rows of the wrong shape; they are kept in the file as they are");
    }
    return rows;
  }

  /** Write `rows` (plus the rows that did not parse), or refuse while the file is unreadable. A failed write is logged and waits for the next change. */
  save(rows: ReadonlyMap<string, T>): void {
    if (!this.path) return;
    if (this.unreadable) {
      if (!this.refusalLogged) {
        this.refusalLogged = true;
        log.warn({ file: this.path }, "Not saving: the file could not be read at start and is kept as it is; changes hold until the daemon restarts");
      }
      return;
    }
    // A key the caller has written replaces its unparsed row for good.
    for (const key of rows.keys()) delete this.unparsed[key];
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      writeJsonAtomicSync(this.path, { version: 1, [this.field]: { ...this.unparsed, ...Object.fromEntries(rows) } });
    } catch (err) {
      log.warn({ err, file: this.path }, "Could not save the file");
    }
  }

  private markUnreadable(err: unknown, rows: Map<string, T>): Map<string, T> {
    this.unreadable = true;
    log.error({ err, file: this.path }, "Could not read the file; nothing in it applies until it is repaired and the daemon restarts, and it is not overwritten");
    return rows;
  }
}
