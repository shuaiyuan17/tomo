import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { isEnoent, writeJsonAtomicSync } from "../fs-utils.js";
import { isRecord } from "../is-record.js";
import { log } from "../logger.js";

/**
 * A `{ version: 1, <field>: { <key>: <row> } }` file the daemon reads once and
 * rewrites whole after each change. No lock: only the daemon writes it (a CLI
 * writer would need the registry's lock-and-reread). A file that exists and
 * will not read loads as no rows and refuses every `save` until the next
 * start; a bad row is left out of the map and written back verbatim. A
 * change whose write failed stays in memory, is written with the next change,
 * and the store's message path asks for it again (`retryUnsaved`) at most
 * once per `UNSAVED_RETRY_MS`, never in a loop.
 */
const UNSAVED_RETRY_MS = 60_000;

export type UnsavedReason = "unreadable" | "failed";

export class KeyedJsonFile<T> {
  private unreadable = false;
  private refusalLogged = false;
  /** The rows in memory differ from the file: the last save failed or was refused. */
  private unsaved = false;
  private lastFailedAt = 0;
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

  /** A change this process holds is not in the file: it lasts only until the daemon restarts. */
  hasUnsaved(): boolean {
    return this.unsaved;
  }

  /** Why a change is not in the file: `unreadable` is for the whole run (nothing is written over a file that could not be read); `failed` is retried. */
  unsavedReason(): UnsavedReason | undefined {
    if (!this.unsaved) return undefined;
    return this.unreadable ? "unreadable" : "failed";
  }

  /** Write `rows` (plus the rows that did not parse), or refuse while the file is unreadable. A failed write is logged and kept for `retryUnsaved` or the next change. */
  save(rows: ReadonlyMap<string, T>, now = Date.now()): void {
    if (!this.path) return;
    if (this.unreadable) {
      this.unsaved = true;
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
      // fsync: a power loss after an unsynced rename can leave 0 bytes, which reads as unreadable at the next start.
      writeJsonAtomicSync(this.path, { version: 1, [this.field]: { ...this.unparsed, ...Object.fromEntries(rows) } }, { fsync: true });
      this.unsaved = false;
    } catch (err) {
      this.unsaved = true;
      this.lastFailedAt = now;
      log.warn({ err, file: this.path }, "Could not save the file; the change holds in memory and is written again later");
    }
  }

  /** Write again a change whose save failed, once `UNSAVED_RETRY_MS` has passed since that failure. */
  retryUnsaved(rows: ReadonlyMap<string, T>, now = Date.now()): void {
    if (!this.unsaved || this.unreadable || now - this.lastFailedAt < UNSAVED_RETRY_MS) return;
    this.save(rows, now);
  }

  private markUnreadable(err: unknown, rows: Map<string, T>): Map<string, T> {
    this.unreadable = true;
    log.error({ err, file: this.path }, "Could not read the file; nothing in it applies until it is repaired and the daemon restarts, and it is not overwritten");
    return rows;
  }
}
