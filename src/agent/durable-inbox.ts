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
import type { ReplyTarget } from "../sessions/types.js";

/**
 * Durable inbound inbox: one `inbox` row in `tomo.db` per message, committed
 * before custody returns to the channel, which acks only after that: imsg
 * moves its cursor, and Telegram's middleware returns so grammY confirms the
 * update at its next poll (but for detached media work, see
 * `TelegramChannel.ingest`). A crash before the turn loses nothing. Status moves one way: `received` (re-dispatched at the next start),
 * `started` (never re-run: the turn may have acted; the session is told), `done`
 * (kept without the message only as a dedup tombstone, then pruned). Dedup on
 * (channel, chatId, message id) makes persist-before-ack safe.
 *
 * It shares the process's connection with pending notes and sub-sessions
 * (sharedTomoDb), so a write inside another store's transaction joins it.
 * The pre-database `data/inbox.jsonl` is imported once (see importLegacy).
 * Accepted limit: a `start` that fails twice leaves the row `received` on disk,
 * so a crash then may answer twice (see markStarted). A `done` that fails is
 * held in memory and written with the next write (see markDone): only a crash
 * before then leaves an answered row `started`.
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
  /** The started turn was cut short by a `tomo restart` it ran itself, with that restart's reason. */
  selfRestart?: { reason?: string };
  /** A reply on its session was about to go out while it was started ({@link DurableInbox.markReplyGoingOut}). */
  replyGoingOut?: true;
  /** In memory only: the `start` mark could not be written (see {@link DurableInbox.markStarted}). */
  unreplayable?: boolean;
}

/** What a row's `record` column holds: the record without its status. */
type StoredRecord = Omit<InboxRecord, "status" | "startedAt" | "selfRestart" | "unreplayable">;

export type AcceptResult =
  | { status: "accepted"; id: string }
  /** Already known (pending or consumed): the caller must not dispatch it again. */
  | { status: "duplicate"; id: string }
  /** `closed`: shutdown, the ordinary refusal applies. `failed`: an ingress fault the caller must surface. */
  | { status: "unpersisted"; reason: "closed" | "failed" };

/** A write the inbox makes, as named to the test fault seam. */
export type InboxWrite = "accept" | "recorded" | "waiting" | "replay" | "start" | "selfRestart" | "replyGoingOut" | "done" | "cleanStop" | "wake";

/**
 * A session owed a turn that reads the interrupted note just queued for it
 * (agent/interrupted-wakes.ts), kept until that turn ends in a live process.
 * Where and when its newest message was received, since its record is closed
 * with the note.
 */
export interface WakeMark {
  /** Starts after an unclean stop that dispatched this wake. */
  attempts: number;
  replyTarget: ReplyTarget;
  inbound: { channel: string; chatId: string; isGroup: boolean };
  receivedAt: number;
  /** A message it is owed for addressed Tomo (in a passive-listen group, most do not). */
  mentioned: boolean;
}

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
  /** Inspect without owning: no import, no prune, no writes (a status command, a test). */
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

/** `meta` row: the last run stopped cleanly and no run has started since (see {@link DurableInbox.takeCleanStop}). */
const INBOX_CLEAN_STOP_KEY = "inbox_clean_stop";

/** `meta` rows `inbox_wake:<session key>`: a {@link WakeMark} each. `;` follows `:`, so the two bound every such key. */
const WAKE_PREFIX = "inbox_wake:";
const WAKE_PREFIX_END = "inbox_wake;";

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

/** Transcript marker for an inbox message too old to answer at start, or whose channel is gone. */
export const INBOX_STALE_NOT_PROCESSED = "[not processed — received before a restart and too old to answer]";

/** Note appended to a replayed message whose attachment bytes are gone. */
export const ATTACHMENT_NOT_RESTORED = "[an attachment sent with this message could not be restored after Tomo restarted]";

/**
 * Rebuild an IncomingMessage from its persisted form. An attachment whose
 * saved copy is gone is dropped with a note in the text.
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

/** Merge what `msg` says about one message, forward only: merging twice changes nothing. */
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


type RecvLine = { op: "recv"; v: 1; rec: StoredRecord };
type MarkLine = { op: "start" | "done" | "seen"; id: string; at: number };
type SelfRestartLine = { op: "selfRestart"; id: string; at: number; reason?: string };
type LogLine = RecvLine | MarkLine | SelfRestartLine;

/**
 * Replay the old append-only log into what it says about each message. Lines
 * that do not parse (a torn tail) are counted and skipped.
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
 * `tomo db export inbox`: the table as the old log, for a rollback to a Tomo
 * that reads `inbox.jsonl`. With `mark`, `meta` records the export, so the next
 * start of this version takes the file (what the older Tomo continued from) as
 * the truth (see importLegacy). Returns how many messages were still live.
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
  // Staged, marked, then published: the file an older Tomo reads never exists
  // without the mark. A mark without the file is dropped at the next start.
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


export class DurableInbox {
  readonly dbPath: string;
  readonly legacyPath: string;
  private readonly db: TomoDb;
  private closed: boolean;
  /** `start` marks that could not be written (id → when): started for every purpose here. */
  private readonly unwrittenStarts = new Map<string, number>();
  /** `done` marks that could not be written: consumed for every purpose here. */
  private readonly unwrittenDones = new Set<string>();
  private donesSincePrune = 0;
  /**
   * The old log is still there, not imported. No dedup id is pruned until it
   * is: the tombstone keeps the import from bringing back a consumed message.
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
   * Dedup key. Telegram message ids are unique only per chat, and an iMessage
   * attachment follow-up shares its original's GUID (`inboxKey` tells them apart).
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
    if (this.unwrittenStarts.has(id) || this.unwrittenDones.has(id)) return false;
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
   * Persist a message before custody is acknowledged: committed on return.
   * `revise` runs in the row's transaction, for a new message only, and gives
   * the message to keep: what it writes stands exactly when the row does.
   */
  accept(channelName: string, message: IncomingMessage, resolution: SessionResolution, revise?: () => IncomingMessage): AcceptResult {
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
        if (revise) rec.message = persistableMessage(revise());
        this.db.run(
          "INSERT INTO inbox (id, status, received_at, record) VALUES (?, 'received', ?, ?)",
          id, rec.receivedAt, JSON.stringify(rec),
        );
      });
    } catch (err) {
      log.error({ err, path: this.dbPath, channel: channelName }, "Durable inbox: could not persist inbound message");
      return { status: "unpersisted", reason: "failed" };
    }
    this.flushHeld();
    return { status: "accepted", id };
  }

  /**
   * A turn began consuming these: from here a crash is not replayed. A failed
   * `start` is the dangerous direction (a crash would re-run a turn that may
   * have replied), so it is retried once, then held in memory as unreplayable.
   * Returns the ids whose `start` is not on disk.
   */
  markStarted(ids: readonly string[]): string[] {
    this.flushHeld();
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
    this.flushHeld();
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
   * A start is about to dispatch these again: counted in its own commit first,
   * so a message that takes the daemon down is given up on (InboxReplay) rather
   * than replayed at every start.
   */
  countReplays(ids: readonly string[]): void {
    if (this.closed || ids.length === 0) return;
    this.flushHeld();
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

  /** The run ends with everything a replay relies on settled. Best effort: lost, the next start counts its replays. */
  markCleanStop(): void {
    if (this.closed) return;
    this.flushHeld();
    try {
      this.write("cleanStop", [], () => setMeta(this.db, INBOX_CLEAN_STOP_KEY, new Date(this.now()).toISOString()));
    } catch (err) {
      log.warn({ err, path: this.dbPath }, "Durable inbox: could not record the clean stop");
    }
  }

  /**
   * Whether the last run called {@link markCleanStop}, good for one start. The
   * mark is in the replay counts' own database, and one that cannot be removed
   * is not believed: it would excuse every crash after it.
   */
  takeCleanStop(): boolean {
    if (this.closed) return false;
    try {
      let marked = false;
      this.write("cleanStop", [], () => { marked = deleteMeta(this.db, INBOX_CLEAN_STOP_KEY) > 0; });
      return marked;
    } catch (err) {
      log.warn({ err, path: this.dbPath }, "Durable inbox: could not take the clean-stop mark; replays are counted");
      return false;
    }
  }

  /**
   * These waiting records' messages are in the transcript, and their turn is
   * still to come (deferred-group-turns.ts). Best effort: lost, a restart in
   * between writes the transcript entry twice.
   */
  markWaiting(waiting: ReadonlyArray<{ id: string; since: number }>): void {
    if (this.closed || waiting.length === 0) return;
    this.flushHeld();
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
    this.flushHeld();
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
   * A reply is about to go out on `key`: every started row there not yet so
   * marked says so, for the note a restart writes about it, since the turn's
   * own transcript entry comes only when it ends. Called before each send and
   * written only when a row is new to it, so once per turn, unless a message
   * steered in since. A message the CLI holds but has not taken up yet (one
   * queued behind the running turn) is marked too: the note then errs toward
   * telling the model to check. Gone with the row's `done`. Best effort: a
   * failed write is logged and the send goes on.
   */
  markReplyGoingOut(key: string): void {
    if (this.closed) return;
    this.flushHeld();
    try {
      const ids = this.db.all<{ id: string }>(
        "SELECT id FROM inbox WHERE status = 'started' AND session_key = ? AND json_extract(record, '$.replyGoingOut') IS NULL", key,
      ).map((row) => row.id);
      if (ids.length === 0) return;
      this.write("replyGoingOut", ids, () => {
        for (const id of ids) this.db.run("UPDATE inbox SET record = json_set(record, '$.replyGoingOut', json('true')) WHERE id = ? AND status = 'started'", id);
      });
    } catch (err) {
      log.warn({ err, path: this.dbPath, sessionKey: key }, "Durable inbox: could not record that a reply is going out; a restart now would not know it");
    }
  }

  /**
   * `key` is owed a turn that reads the interrupted note queued for it, in
   * the caller's transaction (with that note and the records' done marks):
   * a crash leaves the note and its mark, or neither. `joins`: an earlier
   * interrupted note is still pending there, which the wake will read too,
   * so a mark already there keeps its attempts (a note that keeps taking
   * Tomo down is still counted); otherwise the mark starts afresh, as a mark
   * left by notes since read is about nothing pending. Throws on a failed write.
   */
  markWakeDueOrThrow(key: string, due: Omit<WakeMark, "attempts">, joins: boolean): void {
    if (this.closed) return;
    this.write("wake", [key], () => {
      const old = joins ? this.wakeMark(key) : undefined;
      setMeta(this.db, WAKE_PREFIX + key, JSON.stringify({ ...due, attempts: old?.attempts ?? 0, mentioned: due.mentioned || old?.mentioned === true } satisfies WakeMark));
    });
  }

  /** Sessions owed a wake: due this start, or left by a run that ended before its wake did. Empty when unreadable. */
  wakes(): Map<string, WakeMark> {
    const out = new Map<string, WakeMark>();
    try {
      for (const { key } of this.db.all<{ key: string }>("SELECT key FROM meta WHERE key >= ? AND key < ? ORDER BY key", WAKE_PREFIX, WAKE_PREFIX_END)) {
        const session = key.slice(WAKE_PREFIX.length);
        const mark = this.wakeMark(session);
        if (mark) out.set(session, mark);
      }
    } catch (err) {
      log.warn({ err, path: this.dbPath }, "Durable inbox: could not read the wakes owed; none this start");
    }
    return out;
  }

  /** One more start dispatched `key`'s wake, written before it runs (or `attempts`, to spend it). False when it could not be written. */
  countWake(key: string, attempts?: number): boolean {
    return this.writeWake(key, (mark) => setMeta(this.db, WAKE_PREFIX + key, JSON.stringify({ ...mark, attempts: attempts ?? mark.attempts + 1 })));
  }

  /** `key`'s wake is over (or will not run). False when that could not be written. */
  clearWake(key: string): boolean {
    return this.writeWake(key, () => { deleteMeta(this.db, WAKE_PREFIX + key); });
  }

  private writeWake(key: string, fn: (mark: WakeMark) => void): boolean {
    if (this.closed) return false;
    this.flushHeld();
    try {
      this.write("wake", [key], () => {
        const mark = this.wakeMark(key);
        if (mark) fn(mark);
      });
      return true;
    } catch (err) {
      log.warn({ err, path: this.dbPath, sessionKey: key }, "Durable inbox: could not update a wake mark");
      return false;
    }
  }

  /** A mark that does not parse is left as it is and read as none. */
  private wakeMark(key: string): WakeMark | undefined {
    const raw = metaValue(this.db, WAKE_PREFIX + key);
    if (raw === undefined) return undefined;
    try {
      const mark = JSON.parse(raw) as WakeMark;
      return typeof mark.attempts === "number" && typeof mark.receivedAt === "number" && mark.replyTarget && mark.inbound ? mark : undefined;
    } catch {
      log.warn({ sessionKey: key }, "Durable inbox: a wake mark does not parse; left as it is");
      return undefined;
    }
  }

  /**
   * Consumed: kept only as a dedup tombstone. A failed write is held in memory
   * and written with the next write of any kind, or at the clean stop or the
   * close: left `started` on disk, the next start would tell the session an
   * answered turn was cut short. Never retried in a loop.
   */
  markDone(ids: readonly string[]): void {
    if (this.closed || ids.length === 0) return;
    this.flushHeld();
    try {
      this.markDoneOrThrow(ids);
    } catch (err) {
      for (const id of ids) this.unwrittenDones.add(id);
      log.warn({ err, path: this.dbPath, ids }, "Durable inbox: could not record messages as consumed; held, and written with the next inbox write");
    }
  }

  /**
   * {@link markDone}, throwing on a failed write, so it can join a caller's
   * transaction. Once closed it writes nothing and does not throw: the record
   * stays open (the safe side) and the caller's write still goes through.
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
      for (const id of ids) {
        this.unwrittenStarts.delete(id);
        this.unwrittenDones.delete(id);
      }
      this.donesSincePrune += ids.length;
      if (this.donesSincePrune >= this.pruneEvery) this.prune();
    });
  }

  close(): void {
    if (!this.closed) this.flushHeld();
    this.closed = true;
  }


  private write(kind: InboxWrite, ids: readonly string[], fn: () => void): void {
    this.db.transaction(() => {
      this.fault?.(kind, ids);
      fn();
    });
  }

  /** The record as this process sees it: a start that could not be written counts as started, a done as consumed. */
  private withMemory(rec: InboxRecord | undefined): InboxRecord | undefined {
    if (!rec || this.unwrittenDones.has(rec.id)) return undefined;
    const at = this.unwrittenStarts.get(rec.id);
    if (at === undefined || rec.status === "started") return rec;
    return { ...rec, status: "started", startedAt: at, unreplayable: true };
  }

  /** Write the marks held in memory: starts first, so a row held as both ends `done`. */
  private flushHeld(): void {
    this.flushUnwrittenStarts();
    this.flushUnwrittenDones();
  }

  /** Best effort: write the `done` marks that could not be written before. Never inside another transaction. */
  private flushUnwrittenDones(): void {
    if (this.unwrittenDones.size === 0 || this.closed || this.db.inWriteTransaction()) return;
    const ids = [...this.unwrittenDones];
    try {
      this.markDoneOrThrow(ids);
    } catch {
      return;
    }
    log.info({ ids }, "Durable inbox: recorded messages as consumed that could not be written before");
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
   * Import the old log in one transaction, then rename it `.migrated-<ts>`;
   * safe to stop anywhere (the digest in `meta` makes the next start only
   * rename). After a rollback export the file replaces the table, and an
   * unreadable one throws (the table would replay what the older Tomo handled).
   * Otherwise it is merged forward only; an unreadable file is retried at the
   * next start, with pruning held (legacyPending).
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

