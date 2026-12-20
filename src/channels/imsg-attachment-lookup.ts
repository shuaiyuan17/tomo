import { loadNodeSqlite } from "../db/sqlite.js";
import { homedir } from "node:os";
import { join } from "node:path";
import { log } from "../logger.js";

/**
 * Re-reads a message's attachment rows from chat.db: a still-downloading
 * attachment can arrive with no path, and imsg has no RPC to re-fetch it.
 */
export interface AttachmentRow {
  /** Absolute path (chat.db's `~/…` expanded), or "" while still unset. */
  path: string;
  transferName: string;
  mimeType: string;
  /** chat.db `attachment.transfer_state`, or null when absent. See {@link TRANSFER_STATE_COMPLETE}. */
  transferState: number | null;
}

/** Observed: 5 has its file, 0 is not downloaded. 6 (IMCore's error state) is the only failure; anything else is "not yet". */
export const TRANSFER_STATE_COMPLETE = 5;
export const TRANSFER_STATE_FAILED = 6;

export interface AttachmentLookup {
  /** Attachment rows for a message GUID, in chat.db order. Empty when unknown/unavailable. */
  attachmentsForMessage(messageGuid: string): AttachmentRow[];
  close(): void;
}

export const NULL_ATTACHMENT_LOOKUP: AttachmentLookup = {
  attachmentsForMessage: () => [],
  close: () => {},
};

interface SqliteStatement {
  all(...params: unknown[]): Array<Record<string, unknown>>;
}
interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  close(): void;
}
interface SqliteModule {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => SqliteDatabase;
}

const ATTACHMENTS_SQL = `
  SELECT a.filename AS filename, a.transfer_name AS transfer_name, a.mime_type AS mime_type,
         a.transfer_state AS transfer_state
  FROM message m
  JOIN message_attachment_join j ON j.message_id = m.ROWID
  JOIN attachment a ON a.ROWID = j.attachment_id
  WHERE m.guid = ?
  ORDER BY a.ROWID`;

/** Expand chat.db's `~/Library/…` form. */
export function expandChatDbPath(filename: string): string {
  if (filename === "~") return homedir();
  if (filename.startsWith("~/")) return join(homedir(), filename.slice(2));
  return filename;
}

/** Busy or locked: Messages writes chat.db constantly, so one such failure must not disable the lookup. */
const TRANSIENT_SQLITE_CODES = new Set([5 /* SQLITE_BUSY */, 6 /* SQLITE_LOCKED */]);

export function isTransientSqliteError(err: unknown): boolean {
  const e = err as { errcode?: unknown; message?: unknown } | null;
  if (typeof e?.errcode === "number" && TRANSIENT_SQLITE_CODES.has(e.errcode & 0xff)) return true;
  return typeof e?.message === "string" && /database is (locked|busy)|SQLITE_(BUSY|LOCKED)/i.test(e.message);
}

/**
 * Read-only, lazy, no cache (the point is to see the row change). Any failure
 * is "no rows" for that call; busy/locked retries, anything else disables it,
 * logged once. Once closed it stays closed.
 */
export class ChatDbAttachmentLookup implements AttachmentLookup {
  private db: SqliteDatabase | null = null;
  private stmt: SqliteStatement | null = null;
  private failed = false;
  private closed = false;

  constructor(private readonly dbPath: string, private readonly loadSqlite: () => SqliteModule = () => loadNodeSqlite() as unknown as SqliteModule) {}

  private ensureOpen(): void {
    if (this.db || this.failed || this.closed) return;
    let db: SqliteDatabase | null = null;
    try {
      const { DatabaseSync } = this.loadSqlite();
      db = new DatabaseSync(this.dbPath, { readOnly: true });
      this.stmt = db.prepare(ATTACHMENTS_SQL);
      this.db = db;
    } catch (err) {
      this.stmt = null;
      this.db = null;
      if (db) {
        try { db.close(); } catch { /* ignore */ }
      }
      if (isTransientSqliteError(err)) {
        log.debug({ err, dbPath: this.dbPath }, "imsg attachment lookup: chat.db busy, will retry on the next call");
        return;
      }
      this.failed = true;
      log.warn({ err, dbPath: this.dbPath }, "imsg attachment lookup unavailable (chat.db not readable); falling back to file-size checks");
    }
  }

  attachmentsForMessage(messageGuid: string): AttachmentRow[] {
    if (!messageGuid) return [];
    this.ensureOpen();
    if (!this.stmt) return [];
    try {
      return this.stmt.all(messageGuid).map((row) => ({
        path: typeof row.filename === "string" && row.filename ? expandChatDbPath(row.filename) : "",
        transferName: typeof row.transfer_name === "string" ? row.transfer_name : "",
        mimeType: typeof row.mime_type === "string" ? row.mime_type : "",
        transferState: typeof row.transfer_state === "number" ? row.transfer_state
          : typeof row.transfer_state === "bigint" ? Number(row.transfer_state) : null,
      }));
    } catch (err) {
      log.debug({ err, messageGuid }, "imsg attachment lookup query failed");
      return [];
    }
  }

  close(): void {
    this.closed = true;
    if (this.db) {
      try { this.db.close(); } catch { /* ignore */ }
    }
    this.db = null;
    this.stmt = null;
  }
}
