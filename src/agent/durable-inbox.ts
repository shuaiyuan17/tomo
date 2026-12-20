import { existsSync, readdirSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { DocumentAttachment, ImageAttachment, IncomingMessage } from "../channels/types.js";
import { sharedTomoDb, type TomoDb } from "../db/index.js";
import { deleteMeta, digestOf, metaValue, setMeta } from "../db/legacy.js";
import { fsyncDirQuietly, isEnoent, writeFileAtomicSync } from "../fs-utils.js";
import { isRawJsonlLine, parseJsonl } from "../jsonl.js";
import { log } from "../logger.js";
import type { SessionResolution } from "../router.js";
import { fileTimestamp } from "../sessions/transcript-names.js";

/**
 * Durable inbound inbox.
 *
 * Between "the channel handed over a message" and "a turn has consumed it" a
 * message is otherwise only in memory (the InboundBatcher's Map, the
 * `queuedInbound` records, the SessionQueue's promise chain). The channels
 * acknowledge it at that same moment (imsg commits its rowid cursor when the
 * hand-off resolves, and grammY confirms a Telegram update before Tomo's
 * middleware runs), so a daemon that dies before the turn starts would lose
 * the message in both directions at once: never answered, never redelivered.
 * The graceful paths (stop(), uncaughtException) record such messages in the
 * transcript as "not processed"; a SIGKILL, an OOM, a power cut or a native
 * crash records nothing.
 *
 * The inbox closes that gap with one row per message in the `inbox` table of
 * Tomo's database (`tomo.db`), committed before custody is returned to the
 * channel. Its status moves one way:
 *
 *   received — accepted; the row carries everything needed to re-dispatch it
 *              (a group's message waiting for the owner's session stays here)
 *   started  — a turn (or a steer into one) began consuming it
 *   done     — consumed, or deliberately dropped / recorded; kept (without the
 *              message) only so a redelivery is deduped, then pruned
 *
 * `received` rows are re-dispatched on the next daemon start; `started` rows
 * are not (the turn may already have run tools or sent replies, and re-running
 * it risks doing that twice): the agent tells the session instead. Dedup is on
 * (channel, chatId, provider message id), which is what makes
 * persist-before-ack safe: a channel that redelivers a message whose ack never
 * got committed finds it already known.
 *
 * The table shares this process's connection with the pending
 * notes and the sub-session table (see sharedTomoDb), so a write here called
 * inside another store's transaction joins it: "this message is done" and
 * "the note that now carries it" commit together, or neither does.
 *
 * The pre-database log, `data/inbox.jsonl` (append-only), is imported on
 * first use: replayed, merged into the table in one
 * transaction (forward only: received < started < done), then renamed to
 * `inbox.jsonl.migrated-<ts>`. After a rollback (`tomo db export inbox`) the
 * file the older Tomo left replaces the table instead (see importLegacy).
 *
 * Accepted limit: a `start` that cannot be written twice in a row
 * leaves the row `received` on disk (it is `unreplayable` in memory, and
 * written as started at the next write that lands). A crash in that window
 * replays a message whose turn may already have replied: the at-least-once
 * side, raised loudly when it happens (see markStarted).
 */

type InboxStatus = "received" | "started";

/** An attachment as persisted: never the bytes, only where to find them again. */
interface PersistedImage {
  mediaType: string;
  savedPath?: string;
  isSticker?: boolean;
  conversionFailed?: boolean;
}

interface PersistedDocument {
  mediaType: string;
  filename?: string;
  savedPath?: string;
}

export type PersistedMessage = Omit<IncomingMessage, "images" | "documents"> & {
  images?: PersistedImage[];
  documents?: PersistedDocument[];
};

export interface InboxRecord {
  /** Dedup key: see {@link DurableInbox.idFor}. */
  id: string;
  channel: string;
  /** Receipt-time resolution, so a replay routes exactly where the original would have. */
  resolution: SessionResolution;
  message: PersistedMessage;
  /** When the agent took custody (not the provider timestamp). */
  receivedAt: number;
  /** A group's message waiting for the owner's session, since when ({@link DurableInbox.markWaiting}). Its user entry is in the transcript already: a replay must not write it again. */
  waitingSince?: number;
  /** Its user entry is in the transcript, at `recordedSeq` when known ({@link DurableInbox.markRecorded}): a replay must not write it again. */
  userRecorded?: boolean;
  recordedSeq?: number;
  /** How many starts dispatched it again ({@link DurableInbox.countReplays}). */
  replays?: number;
  status: InboxStatus;
  startedAt?: number;
  /**
   * The started turn was cut short by a `tomo restart` it ran itself, with
   * that restart's reason. Only words the note after the restart; the record
   * is otherwise an ordinary interrupted one.
   */
  selfRestart?: { reason?: string };
  /**
   * In memory only: the `start` mark could not be written, so the row may
   * still say `received`. The record is treated as started everywhere in
   * this process (never handed to a replay, written as started by the next
   * write that lands): see {@link DurableInbox.markStarted}.
   */
  unreplayable?: boolean;
}

/** What a row's `record` column holds: the record without its status. */
type StoredRecord = Omit<InboxRecord, "status" | "startedAt" | "selfRestart" | "unreplayable">;

export type AcceptResult =
  | { status: "accepted"; id: string }
  /** Already known (pending or consumed): the caller must not dispatch it again. */
  | { status: "duplicate"; id: string }
  /**
   * Not on disk. `closed`: the inbox was closed (shutdown); the ordinary
   * refusal path applies. `failed`: the write itself failed, which is an
   * ingress fault the caller must surface (see InboundDispatcher.enqueueMessage).
   */
  | { status: "unpersisted"; reason: "closed" | "failed" };

/** A write the inbox makes, as named to the test fault seam. */
export type InboxWrite = "accept" | "recorded" | "waiting" | "replay" | "start" | "selfRestart" | "done";

export interface DurableInboxOptions {
  /** Tomo's database (`RuntimePaths.dbPath`). */
  dbPath: string;
  /** The pre-database log (`data/inbox.jsonl`), imported on first use. Default: `inbox.jsonl` beside the database. */
  legacyPath?: string;
  /** How long a consumed message's id is remembered for dedup. Default 7 days. */
  dedupRetentionMs?: number;
  /** Hard cap on remembered consumed ids (newest kept). Default 10 000. */
  maxSeen?: number;
  /** Consumed marks between two prunes of old dedup ids. Default 500. */
  pruneEvery?: number;
  /**
   * Inspect without owning: no import of the old file, no prune, no writes.
   * For a reader other than the daemon (a status command, a test).
   */
  readOnly?: boolean;
  now?: () => number;
  /** Test seam: called inside each write's transaction, before it writes; a throw is a failed write. */
  fault?: (write: InboxWrite, ids: readonly string[]) => void;
}

const DEFAULT_DEDUP_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_SEEN = 10_000;
const DEFAULT_PRUNE_EVERY = 500;

/** `meta` row: the digest of the last old log file imported (so it is never imported twice). */
export const INBOX_IMPORTED_KEY = "legacy_inbox_imported";

/** `meta` row: when a rollback export was written (see exportInboxToFile). Cleared by the import of its file. */
const INBOX_EXPORTED_KEY = "legacy_inbox_exported";

/** The old log's file name, in `data/`. */
export const LEGACY_INBOX_FILENAME = "inbox.jsonl";

/** Strip attachment bytes; keep what a replay needs to reload them. */
export function persistableMessage(message: IncomingMessage): PersistedMessage {
  const { images, documents, ...rest } = message;
  const out: PersistedMessage = { ...rest };
  if (images && images.length > 0) {
    out.images = images.map((img) => ({
      mediaType: img.mediaType,
      ...(img.savedPath ? { savedPath: img.savedPath } : {}),
      ...(img.isSticker ? { isSticker: true } : {}),
      ...(img.conversionFailed ? { conversionFailed: true } : {}),
    }));
  }
  if (documents && documents.length > 0) {
    out.documents = documents.map((doc) => ({
      mediaType: doc.mediaType,
      ...(doc.filename ? { filename: doc.filename } : {}),
      ...(doc.savedPath ? { savedPath: doc.savedPath } : {}),
    }));
  }
  return out;
}

/**
 * Transcript marker for an inbox message too old to answer when the daemon
 * came back (see `inboxReplayMaxAgeMinutes`), or whose channel is gone. Same
 * shape as SHUTDOWN_NOT_PROCESSED, so it reads as a visible non-answer.
 */
export const INBOX_STALE_NOT_PROCESSED = "[not processed — received before a restart and too old to answer]";

/** Note appended to a replayed message whose attachment bytes are gone. */
export const ATTACHMENT_NOT_RESTORED = "[an attachment sent with this message could not be restored after Tomo restarted]";

/**
 * Rebuild an IncomingMessage from its persisted form. Attachments come back
 * from their saved copies; one that was never saved (or has since gone) is
 * dropped with a note in the text, so the model knows something was there.
 */
export function restoreMessage(persisted: PersistedMessage): IncomingMessage {
  const { images, documents, ...rest } = persisted;
  const message: IncomingMessage = { ...rest };
  let lost = 0;
  const readB64 = (path: string | undefined): string | undefined => {
    if (!path) return undefined;
    try {
      return readFileSync(path).toString("base64");
    } catch (err) {
      if (!isEnoent(err)) log.warn({ err, path }, "A saved attachment could not be read back for a replayed message");
      return undefined;
    }
  };
  if (images && images.length > 0) {
    const restored: ImageAttachment[] = [];
    for (const img of images) {
      const data = readB64(img.savedPath);
      if (data === undefined) { lost++; continue; }
      restored.push({ ...img, data });
    }
    if (restored.length > 0) message.images = restored;
  }
  if (documents && documents.length > 0) {
    const restored: DocumentAttachment[] = [];
    for (const doc of documents) {
      const data = readB64(doc.savedPath);
      if (data === undefined) { lost++; continue; }
      restored.push({ ...doc, data });
    }
    if (restored.length > 0) message.documents = restored;
  }
  if (lost > 0) {
    message.text = message.text ? `${message.text}\n${ATTACHMENT_NOT_RESTORED}` : ATTACHMENT_NOT_RESTORED;
  }
  return message;
}

/** How far along a row is: a merge never moves one back. */
const RANK = { received: 0, started: 1, done: 2 } as const;
type RowStatus = keyof typeof RANK;

interface Row {
  id: string;
  status: RowStatus;
  received_at: number;
  started_at: number | null;
  done_at: number | null;
  self_restart: string | null;
  record: string | null;
}

/** One message as the old log, or a row, describes it (for the merge). */
interface LegacyInboxMessage {
  id: string;
  status: RowStatus;
  at: number;
  record?: StoredRecord;
  startedAt?: number;
  selfRestart?: { reason?: string };
}

const ROW_COLUMNS = "id, status, received_at, started_at, done_at, self_restart, record";

/** What a row's `record` column holds of a record (no status fields). */
function storedPart(rec: StoredRecord): StoredRecord {
  return { id: rec.id, channel: rec.channel, resolution: rec.resolution, message: rec.message, receivedAt: rec.receivedAt, ...(rec.waitingSince !== undefined ? { waitingSince: rec.waitingSince } : {}) };
}

function rowToRecord(row: Row): InboxRecord | undefined {
  if (row.status === "done" || row.record === null) return undefined;
  const base = JSON.parse(row.record) as StoredRecord;
  const rec: InboxRecord = { ...base, id: row.id, receivedAt: row.received_at, status: row.status };
  if (row.status === "started" && row.started_at !== null) rec.startedAt = row.started_at;
  if (row.status === "started" && row.self_restart !== null) rec.selfRestart = JSON.parse(row.self_restart) as { reason?: string };
  return rec;
}

/**
 * Write what `msg` says about one message, moving the row forward only
 * (received < started < done): a consumed message is never brought back, and
 * the same input merged twice changes nothing.
 */
function mergeRow(db: TomoDb, msg: LegacyInboxMessage): void {
  const cur = db.get<Row>(`SELECT ${ROW_COLUMNS} FROM inbox WHERE id = ?`, msg.id);
  const selfRestart = msg.status === "started" && msg.selfRestart ? JSON.stringify(msg.selfRestart) : null;
  if (!cur) {
    if (msg.status === "done") {
      db.run("INSERT INTO inbox (id, status, received_at, done_at) VALUES (?, 'done', ?, ?)", msg.id, msg.at, msg.at);
    } else if (msg.record) {
      db.run(
        "INSERT INTO inbox (id, status, received_at, started_at, self_restart, record) VALUES (?, ?, ?, ?, ?, ?)",
        msg.id, msg.status, msg.record.receivedAt, msg.status === "started" ? (msg.startedAt ?? msg.record.receivedAt) : null,
        selfRestart, JSON.stringify(msg.record),
      );
    }
    return;
  }
  if (RANK[msg.status] > RANK[cur.status]) {
    if (msg.status === "done") {
      db.run("UPDATE inbox SET status = 'done', done_at = ?, record = NULL, self_restart = NULL WHERE id = ?", msg.at, msg.id);
    } else {
      db.run("UPDATE inbox SET status = 'started', started_at = ?, self_restart = ? WHERE id = ?", msg.startedAt ?? msg.at, selfRestart, msg.id);
    }
  } else if (msg.status === "started" && cur.status === "started" && selfRestart !== null && cur.self_restart === null) {
    db.run("UPDATE inbox SET self_restart = ? WHERE id = ?", selfRestart, msg.id);
  }
}

// --- The old log -------------------------------------------------------------

type RecvLine = { op: "recv"; v: 1; rec: StoredRecord };
type MarkLine = { op: "start" | "done" | "seen"; id: string; at: number };
type SelfRestartLine = { op: "selfRestart"; id: string; at: number; reason?: string };
type LogLine = RecvLine | MarkLine | SelfRestartLine;

/**
 * Replay the old append-only log (`inbox.jsonl`) into what it says about each
 * message, the way the log-based inbox loaded it. Lines that do not parse (a
 * torn tail) are counted and skipped: the file itself is kept aside.
 */
function replayLegacyInboxLog(text: string, now: () => number = Date.now): { messages: LegacyInboxMessage[]; unreadable: number } {
  const live = new Map<string, LegacyInboxMessage>();
  const seen = new Map<string, number>();
  let unreadable = 0;
  for (const line of parseJsonl<LogLine>(text, { preserveUnparseable: true })) {
    if (isRawJsonlLine(line) || typeof line !== "object" || line === null) {
      unreadable++;
      continue;
    }
    switch (line.op) {
      case "recv": {
        const rec = line.rec;
        if (!rec || typeof rec.id !== "string" || !rec.message || !rec.resolution) continue;
        if (live.has(rec.id) || seen.has(rec.id)) continue;
        live.set(rec.id, { id: rec.id, status: "received", at: rec.receivedAt, record: storedPart(rec) });
        continue;
      }
      case "start": {
        const msg = live.get(line.id);
        if (msg) { msg.status = "started"; msg.startedAt = line.at; }
        continue;
      }
      case "selfRestart": {
        const msg = live.get(line.id);
        if (msg && msg.status === "started") msg.selfRestart = typeof line.reason === "string" ? { reason: line.reason } : {};
        continue;
      }
      case "done":
      case "seen": {
        live.delete(line.id);
        seen.delete(line.id);
        seen.set(line.id, typeof line.at === "number" ? line.at : now());
        continue;
      }
      default:
        continue;
    }
  }
  const messages: LegacyInboxMessage[] = [...seen].map(([id, at]) => ({ id, status: "done" as const, at }));
  messages.push(...live.values());
  return { messages, unreadable };
}

/** Temp-file name a compaction of the old log left behind (`inbox.jsonl.<pid>.<uuid>.tmp`). */
function isCompactionTemp(path: string, name: string): boolean {
  return name.startsWith(`${basename(path)}.`) && name.endsWith(".tmp");
}

/** Where a rollback export is written before it is published (see exportInboxToFile). */
function stagedExportPath(path: string): string {
  return `${path}.export-staged`;
}

/** A free `<path>.migrated-<ts>[-n]`. */
function asideName(path: string): string {
  const ts = fileTimestamp();
  for (let n = 0; n < 100; n++) {
    const to = n === 0 ? `${path}.migrated-${ts}` : `${path}.migrated-${ts}-${n}`;
    if (!existsSync(to)) return to;
  }
  throw new Error(`no free name to move ${path} aside`);
}

/**
 * `tomo db export inbox`: write the table back as the old log, for a
 * rollback to a Tomo that reads `inbox.jsonl`. Consumed ids become `seen`
 * tombstones (oldest consumed first, the order the old log keeps them in);
 * waiting and started messages their `recv` (+ `start`, `selfRestart`) lines.
 *
 * With `mark` (the rollback file) that is recorded in `meta` once the file is in place: the
 * next start of this version then takes the file as the truth (the older
 * Tomo continued from it) and replaces the table with it (see importLegacy).
 * Nothing else in the database changes. Returns how many messages were still
 * waiting or started.
 */
export function exportInboxToFile(db: TomoDb, out: string, opts: { mark?: boolean } = {}): number {
  const rows = db.snapshot(() => ({
    done: db.all<Row>(`SELECT ${ROW_COLUMNS} FROM inbox WHERE status = 'done' ORDER BY done_at, seq`),
    live: db.all<Row>(`SELECT ${ROW_COLUMNS} FROM inbox WHERE status != 'done' ORDER BY received_at, seq`),
  }));
  const lines: LogLine[] = rows.done.map((row) => ({ op: "seen", id: row.id, at: row.done_at ?? row.received_at }));
  let live = 0;
  for (const row of rows.live) {
    const rec = rowToRecord(row);
    if (!rec) continue;
    live++;
    const { startedAt, selfRestart } = rec;
    lines.push({ op: "recv", v: 1, rec: storedPart(rec) });
    if (rec.status === "started") lines.push({ op: "start", id: rec.id, at: startedAt ?? rec.receivedAt });
    if (rec.status === "started" && selfRestart) lines.push({ op: "selfRestart", id: rec.id, at: startedAt ?? rec.receivedAt, ...selfRestart });
  }
  const body = lines.map((l) => `${JSON.stringify(l)}\n`).join("");
  if (!opts.mark) {
    writeFileAtomicSync(out, body, { fsync: true });
    return live;
  }
  // Staged, marked, then published, so the file an older Tomo reads never
  // exists without the mark: a crash before the mark leaves only the staged
  // file (nobody reads it; the next start removes it); one after it leaves
  // the mark without the file, which the next start of this version drops
  // (the table is kept, see importLegacy).
  const staged = stagedExportPath(out);
  writeFileAtomicSync(staged, body, { fsync: true });
  try {
    setMeta(db, INBOX_EXPORTED_KEY, new Date().toISOString());
  } catch (err) {
    try { unlinkSync(staged); } catch { /* removed at the next start */ }
    throw err;
  }
  try {
    renameSync(staged, out);
  } catch (err) {
    try { deleteMeta(db, INBOX_EXPORTED_KEY); } catch { /* dropped at the next start: no file */ }
    try { unlinkSync(staged); } catch { /* removed at the next start */ }
    throw err;
  }
  fsyncDirQuietly(dirname(out));
  return live;
}

// --- The inbox -----------------------------------------------------------------

export class DurableInbox {
  readonly dbPath: string;
  readonly legacyPath: string;
  private readonly db: TomoDb;
  private closed: boolean;
  /**
   * `start` marks that could not be written (id → when the turn started):
   * started for every purpose in this process, written by the next write
   * that lands (see markStarted).
   */
  private readonly unwrittenStarts = new Map<string, number>();
  private donesSincePrune = 0;
  /**
   * The old log is still there, not imported (it could not be read, or the
   * import failed). Until it is, no dedup id is pruned: a message it holds as
   * waiting may have been consumed here since, and the tombstone is what
   * keeps the import from bringing it back.
   */
  private legacyPending = false;
  private readonly dedupRetentionMs: number;
  private readonly maxSeen: number;
  private readonly pruneEvery: number;
  private readonly now: () => number;
  private readonly fault: DurableInboxOptions["fault"];

  /** Opens (and migrates) the database: throws when it cannot be used (DbDamagedError, …). */
  constructor(opts: DurableInboxOptions) {
    this.dbPath = opts.dbPath;
    this.legacyPath = opts.legacyPath ?? join(dirname(opts.dbPath), LEGACY_INBOX_FILENAME);
    this.dedupRetentionMs = opts.dedupRetentionMs ?? DEFAULT_DEDUP_RETENTION_MS;
    this.maxSeen = opts.maxSeen ?? DEFAULT_MAX_SEEN;
    this.pruneEvery = opts.pruneEvery ?? DEFAULT_PRUNE_EVERY;
    this.now = opts.now ?? Date.now;
    this.fault = opts.fault;
    this.closed = opts.readOnly ?? false;
    this.db = sharedTomoDb(this.dbPath);
    if (!this.closed) {
      this.importLegacy();
      this.prune();
    }
  }

  /**
   * Dedup key. Provider message ids are only unique per chat on Telegram, and
   * an iMessage attachment follow-up shares its original's GUID (`inboxKey`
   * tells them apart; see IncomingMessage.inboxKey).
   */
  static idFor(channel: string, chatId: string, messageId: string, inboxKey?: string): string {
    return JSON.stringify(inboxKey ? [channel, chatId, messageId, inboxKey] : [channel, chatId, messageId]);
  }

  /** Is this message already known, pending or consumed? Throws when the table cannot be read. */
  has(id: string): boolean {
    return this.db.get("SELECT 1 AS one FROM inbox WHERE id = ?", id) !== undefined;
  }

  /** Is this record still waiting for a turn (accepted, never started)? */
  isPending(id: string): boolean {
    if (this.unwrittenStarts.has(id)) return false;
    try {
      return this.db.get<{ status: string }>("SELECT status FROM inbox WHERE id = ?", id)?.status === "received";
    } catch (err) {
      log.warn({ err, id }, "Durable inbox: could not read a record");
      return false;
    }
  }

  /** The live record for `id`, if any. */
  get(id: string): InboxRecord | undefined {
    try {
      const row = this.db.get<Row>(`SELECT ${ROW_COLUMNS} FROM inbox WHERE id = ?`, id);
      return row ? this.withMemory(rowToRecord(row)) : undefined;
    } catch (err) {
      log.warn({ err, id }, "Durable inbox: could not read a record");
      return undefined;
    }
  }

  /** Every unconsumed record, oldest first. Empty (and logged) when the table cannot be read. */
  pending(): InboxRecord[] {
    let rows: Row[];
    try {
      rows = this.db.all<Row>(`SELECT ${ROW_COLUMNS} FROM inbox WHERE status != 'done' ORDER BY received_at, seq`);
    } catch (err) {
      log.error({ err, path: this.dbPath }, "Durable inbox: table unreadable; nothing is replayed this run");
      return [];
    }
    const out: InboxRecord[] = [];
    for (const row of rows) {
      try {
        const rec = this.withMemory(rowToRecord(row));
        if (rec) out.push(rec);
      } catch (err) {
        log.error({ err, id: row.id }, "Durable inbox: a record does not parse; it is left in the table");
      }
    }
    return out;
  }

  /**
   * Persist a message before custody is acknowledged. Synchronous and
   * committed on return, so a `true` handed back to the channel afterwards is
   * backed by disk.
   */
  accept(channelName: string, message: IncomingMessage, resolution: SessionResolution): AcceptResult {
    const id = DurableInbox.idFor(channelName, message.chatId, message.id, message.inboxKey);
    try {
      if (this.has(id)) return { status: "duplicate", id };
    } catch (err) {
      log.error({ err, path: this.dbPath, channel: channelName }, "Durable inbox: could not read the table to persist an inbound message");
      return { status: "unpersisted", reason: "failed" };
    }
    if (this.closed) return { status: "unpersisted", reason: "closed" };
    const rec: StoredRecord = {
      id,
      channel: channelName,
      resolution: { ...resolution, replyTarget: { ...resolution.replyTarget } },
      message: persistableMessage(message),
      receivedAt: this.now(),
    };
    try {
      this.write("accept", [id], () => {
        this.db.run(
          "INSERT INTO inbox (id, status, received_at, record) VALUES (?, 'received', ?, ?)",
          id, rec.receivedAt, JSON.stringify(rec),
        );
      });
    } catch (err) {
      log.error({ err, path: this.dbPath, channel: channelName }, "Durable inbox: could not persist inbound message");
      return { status: "unpersisted", reason: "failed" };
    }
    this.flushUnwrittenStarts();
    return { status: "accepted", id };
  }

  /**
   * A turn began consuming these. From here a crash is not replayed.
   *
   * A `start` that cannot be written is the dangerous direction: the row
   * still says `received`, so a crash before `done` would re-run a turn that
   * may already have replied. The write is retried once; if it still fails,
   * the records are `unreplayable` in memory (started for every purpose in
   * this process, so nothing here ever hands them to a replay, and the next
   * write that lands records them as started) and their ids are returned so
   * the caller can raise it.
   *
   * @returns ids whose `start` is not on disk (empty when all were written).
   */
  markStarted(ids: readonly string[]): string[] {
    this.flushUnwrittenStarts();
    let todo: string[];
    try {
      todo = ids.filter((id) => !this.unwrittenStarts.has(id)
        && this.db.get<{ status: string }>("SELECT status FROM inbox WHERE id = ?", id)?.status === "received");
    } catch {
      // Unreadable: try the writes anyway (they only touch received rows).
      todo = ids.filter((id) => !this.unwrittenStarts.has(id));
    }
    if (todo.length === 0) return [];
    const at = this.now();
    const attempt = (): boolean => {
      if (this.closed) return false;
      try {
        this.write("start", todo, () => {
          for (const id of todo) this.db.run("UPDATE inbox SET status = 'started', started_at = ? WHERE id = ? AND status = 'received'", at, id);
        });
        return true;
      } catch (err) {
        log.warn({ err, path: this.dbPath }, "Durable inbox: could not record that a turn started");
        return false;
      }
    };
    if (attempt() || attempt()) return [];
    for (const id of todo) this.unwrittenStarts.set(id, at);
    log.error(
      { path: this.dbPath, ids: todo },
      "Durable inbox: could not record that a turn started; a crash before it ends could answer these messages twice",
    );
    return todo;
  }

  /**
   * This record's message is in the transcript (its entry at `seq`, when
   * known). Best effort: lost, a replay writes the entry a second time.
   */
  markRecorded(id: string, seq: number | undefined): void {
    if (this.closed) return;
    try {
      this.write("recorded", [id], () => {
        if (seq === undefined) this.db.run("UPDATE inbox SET record = json_set(record, '$.userRecorded', json('true')) WHERE id = ? AND status = 'received'", id);
        else this.db.run("UPDATE inbox SET record = json_set(record, '$.userRecorded', json('true'), '$.recordedSeq', ?) WHERE id = ? AND status = 'received'", seq, id);
      });
    } catch (err) {
      log.warn({ err, path: this.dbPath }, "Durable inbox: could not record that a message is in the transcript");
    }
  }

  /**
   * A start is about to dispatch these again. Counted in a commit of its own
   * before the dispatch, so a message that takes the daemon down with it is
   * given up on after a few starts (InboxReplay) rather than replayed at
   * every one. Best effort: a count that cannot be written is logged and the
   * messages replayed all the same.
   */
  countReplays(ids: readonly string[]): void {
    if (this.closed || ids.length === 0) return;
    try {
      this.write("replay", ids, () => {
        for (const id of ids) {
          this.db.run("UPDATE inbox SET record = json_set(record, '$.replays', COALESCE(json_extract(record, '$.replays'), 0) + 1) WHERE id = ? AND status = 'received'", id);
        }
      });
    } catch (err) {
      log.error({ err, path: this.dbPath, ids }, "Durable inbox: could not count a replay; a message that stops Tomo may be replayed past the limit");
    }
  }

  /**
   * These waiting records' messages are in the transcript, and their turn is
   * still to come (deferred-group-turns.ts). Best effort: lost, a restart in
   * between writes the transcript entry twice.
   */
  markWaiting(waiting: ReadonlyArray<{ id: string; since: number }>): void {
    if (this.closed || waiting.length === 0) return;
    try {
      this.write("waiting", waiting.map((w) => w.id), () => {
        for (const { id, since } of waiting) this.db.run("UPDATE inbox SET record = json_set(record, '$.waitingSince', ?) WHERE id = ? AND status = 'received'", since, id);
      });
    } catch (err) {
      log.warn({ err, path: this.dbPath }, "Durable inbox: could not mark messages as waiting");
    }
  }

  /**
   * These started records' turn was cut short by the `tomo restart` it ran
   * itself. Best effort: a mark that cannot be written leaves an ordinary
   * interrupted record.
   */
  markSelfRestart(ids: readonly string[], reason?: string): void {
    if (this.closed || ids.length === 0) return;
    this.flushUnwrittenStarts();
    const mark = JSON.stringify(reason ? { reason } : {});
    try {
      this.write("selfRestart", ids, () => {
        for (const id of ids) this.db.run("UPDATE inbox SET self_restart = ? WHERE id = ? AND status = 'started'", mark, id);
      });
    } catch (err) {
      log.warn({ err, path: this.dbPath }, "Durable inbox: could not record a self-restart");
    }
  }

  /**
   * Consumed (answered, dropped, or recorded). Kept only as a dedup
   * tombstone. Best effort: a failed write leaves the records live; the
   * worst case is a replay of something already handled, which is the safer
   * of the two errors.
   */
  markDone(ids: readonly string[]): void {
    if (this.closed || ids.length === 0) return;
    this.flushUnwrittenStarts();
    try {
      this.markDoneOrThrow(ids);
    } catch (err) {
      log.warn({ err, path: this.dbPath }, "Durable inbox: could not record messages as consumed");
    }
  }

  /**
   * {@link markDone}, but a write that fails throws, so a caller can make it
   * part of a bigger transaction on the same database (it joins one that is
   * open): it commits with that transaction, or not at all. Once the inbox
   * is closed (shutdown) it writes nothing and does not throw: the record
   * stays open, which is the safe side (the next start sees it again), and
   * the caller's own write still goes through.
   */
  markDoneOrThrow(ids: readonly string[]): void {
    if (this.closed || ids.length === 0) return;
    const at = this.now();
    this.write("done", ids, () => {
      for (const id of ids) {
        this.db.run("UPDATE inbox SET status = 'done', done_at = ?, record = NULL, self_restart = NULL WHERE id = ? AND status != 'done'", at, id);
      }
    });
    this.db.afterCommit(() => {
      for (const id of ids) this.unwrittenStarts.delete(id);
      this.donesSincePrune += ids.length;
      if (this.donesSincePrune >= this.pruneEvery) this.prune();
    });
  }

  close(): void {
    this.closed = true;
  }

  // -------------------------------------------------------------------------

  private write(kind: InboxWrite, ids: readonly string[], fn: () => void): void {
    this.db.transaction(() => {
      this.fault?.(kind, ids);
      fn();
    });
  }

  /** The record as this process sees it: a start that could not be written counts as started. */
  private withMemory(rec: InboxRecord | undefined): InboxRecord | undefined {
    if (!rec) return rec;
    const at = this.unwrittenStarts.get(rec.id);
    if (at === undefined || rec.status === "started") return rec;
    return { ...rec, status: "started", startedAt: at, unreplayable: true };
  }

  /** Best effort: write the `start` marks that could not be written before. Never inside another transaction. */
  private flushUnwrittenStarts(): void {
    if (this.unwrittenStarts.size === 0 || this.closed || this.db.inWriteTransaction()) return;
    const marks = [...this.unwrittenStarts];
    try {
      this.write("start", marks.map(([id]) => id), () => {
        for (const [id, at] of marks) this.db.run("UPDATE inbox SET status = 'started', started_at = ? WHERE id = ? AND status = 'received'", at, id);
      });
    } catch {
      return;
    }
    for (const [id] of marks) this.unwrittenStarts.delete(id);
    log.info({ ids: marks.map(([id]) => id) }, "Durable inbox: recorded turn starts that could not be written before");
  }

  /** Forget consumed ids past the retention window, and beyond the cap (newest kept). Best effort. */
  private prune(): void {
    if (this.closed || this.legacyPending || this.db.inWriteTransaction()) return;
    this.donesSincePrune = 0;
    try {
      this.db.transaction(() => {
        this.db.run("DELETE FROM inbox WHERE status = 'done' AND done_at < ?", this.now() - this.dedupRetentionMs);
        this.db.run(
          "DELETE FROM inbox WHERE seq IN (SELECT seq FROM inbox WHERE status = 'done' ORDER BY done_at DESC, seq DESC LIMIT -1 OFFSET ?)",
          this.maxSeen,
        );
      });
    } catch (err) {
      log.warn({ err, path: this.dbPath }, "Durable inbox: could not prune old dedup ids");
    }
  }

  /**
   * The old log (`inbox.jsonl`), imported in one transaction, then renamed to
   * `.migrated-<ts>`. Safe to stop anywhere: before the commit nothing
   * changed; after it, the file's digest is in `meta` (and the export mark
   * gone), so the next start only renames it.
   *
   * - After a rollback export (its mark in `meta`): the file is what the
   *   older Tomo left, and it is the truth: it replaces the table. If it
   *   cannot be read or imported this throws: working from the table would
   *   replay what the older Tomo already started or answered. Without the
   *   file the export was not used: the mark is dropped.
   * - Otherwise (the first start after the upgrade): merged, forward only
   *   (see mergeRow). A file that cannot be read or imported is left where it
   *   is and tried again at the next start; until then no dedup id is pruned (see legacyPending).
   */
  private importLegacy(): void {
    const path = this.legacyPath;
    this.removeStaleTemps();
    const rollback = metaValue(this.db, INBOX_EXPORTED_KEY) !== undefined;
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch (err) {
      if (isEnoent(err)) {
        if (rollback) {
          deleteMeta(this.db, INBOX_EXPORTED_KEY);
          log.warn({ path }, "Durable inbox: a rollback export was never imported (its file is gone); the table is used as it is");
        }
        return;
      }
      if (rollback) throw new Error(`The inbox was exported for a rollback, and ${path} (what the older Tomo left) cannot be read`, { cause: err });
      this.legacyPending = true;
      log.error({ err, path }, "Durable inbox: the old inbox log is unreadable; left in place, tried again at the next start (old dedup ids are kept until then)");
      return;
    }
    try {
      const digest = digestOf(raw);
      if (rollback || metaValue(this.db, INBOX_IMPORTED_KEY) !== digest) {
        const { messages, unreadable } = replayLegacyInboxLog(raw, this.now);
        this.db.transaction(() => {
          if (rollback) this.db.run("DELETE FROM inbox");
          for (const msg of messages) mergeRow(this.db, msg);
          deleteMeta(this.db, INBOX_EXPORTED_KEY);
          setMeta(this.db, INBOX_IMPORTED_KEY, digest);
        });
        log.info({ path, messages: messages.length, unreadable, replaced: rollback }, "Durable inbox: imported the old inbox log into the database");
      }
    } catch (err) {
      if (rollback) throw new Error(`The inbox was exported for a rollback, and ${path} (what the older Tomo left) could not be imported`, { cause: err });
      this.legacyPending = true;
      log.error({ err, path }, "Durable inbox: could not import the old inbox log; left in place, tried again at the next start (old dedup ids are kept until then)");
      return;
    }
    try {
      const aside = asideName(path);
      renameSync(path, aside);
      fsyncDirQuietly(dirname(path));
      log.info({ from: path, to: aside }, "Durable inbox: old inbox log moved aside");
    } catch (err) {
      // Imported: the next start finds its digest and only renames it.
      log.warn({ err, path }, "Durable inbox: imported the old inbox log but could not move it aside; tried again at the next start");
    }
  }

  /** A compaction of the old log, or a rollback export, that died before its rename left a file behind. */
  private removeStaleTemps(): void {
    try { unlinkSync(stagedExportPath(this.legacyPath)); } catch { /* none */ }
    const dir = dirname(this.legacyPath);
    let names: string[];
    try { names = readdirSync(dir); } catch { return; }
    for (const name of names) {
      if (!isCompactionTemp(this.legacyPath, name)) continue;
      try { unlinkSync(join(dir, name)); } catch { /* best effort */ }
    }
  }
}

