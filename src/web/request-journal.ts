import { closeSync, fstatSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { isEnoent, writeAllSync, writeFileAtomicSync } from "../fs-utils.js";
import { log } from "../logger.js";
import { TODO_ID, webReplySchema, type RequestState, type WebFiledFile, type WebReply, type WebTodoRef } from "./protocol.js";
import { parseShelfPath, type ShelfRef } from "../shelf/files.js";

const isTodoRef = (value: unknown): value is WebTodoRef =>
  typeof value === "object" && value !== null && typeof (value as Partial<WebTodoRef>).title === "string" && TODO_ID.test(String((value as Partial<WebTodoRef>).id));

/** A Shelf ref as recorded: a shelf path at least (title and kind only kept when strings). */
const isShelfRef = (value: unknown): value is ShelfRef & Record<string, unknown> =>
  typeof value === "object" && value !== null && typeof (value as { path?: unknown }).path === "string" && !!parseShelfPath((value as { path: string }).path);
const isFiledFile = (value: unknown): value is WebFiledFile => {
  const file = value as Partial<WebFiledFile> | null;
  return !!file && typeof file === "object" && typeof file.path === "string" && typeof file.name === "string"
    && typeof file.type === "string" && typeof file.size === "number" && (file.typeUnknown === undefined || typeof file.typeUnknown === "boolean");
};

/**
 * Durable custody for browser messages (append-only JSONL, 0600, fsynced): a
 * `recv` record is on disk before the message goes to the Agent and the
 * browser hears 202; a terminal `state` record follows at settlement.
 *
 * Never replayed: a request unsettled at startup may have been partly acted
 * on, so it is marked `interrupted` and the owner is told once. Its text is
 * kept until found in the transcript or dismissed; new requests are refused
 * when that backlog is too big.
 *
 * Fails closed: an unreadable file or record (but a torn last line) leaves it
 * unloaded and untouched, and new requests are refused. Request ids dedupe
 * across restarts (409 on different text). The last
 * {@link MAX_JOURNAL_RECEIPTS} are kept; compacted on load and every
 * {@link COMPACT_EVERY} appends.
 */
const MAX_JOURNAL_RECEIPTS = 4096;
const COMPACT_EVERY = 1000;

const TERMINAL: ReadonlySet<RequestState> = new Set(["completed", "failed", "refused", "unknown", "interrupted"]);

export type Resolution = "recorded" | "dismissed";
type JournalRecord =
  /** `images`: where the message's attached images were filed (memory/incoming-images), kept with the text. */
  | { op: "recv"; id: string; digest: string; ts: number; chat?: string; text?: string; images?: string[]; files?: WebFiledFile[]; reply?: WebReply; shelf?: ShelfRef; todo?: WebTodoRef }
  | { op: "state"; id: string; state: RequestState }
  | { op: "resolve"; id: string; how: Resolution }
  /** The owner's session has been told about this interrupted request. */
  | { op: "notified"; id: string };

/** `files`: where attached non-image files were filed. `reply`: what it replied or reacted to.
 *  `chat`: the space it was written in (its `space:` key); absent: the owner's DM. Kept after the payload goes. */
export interface JournalEntry { requestId: string; digest: string; timestamp: number; state: RequestState; chat?: string; text?: string; images?: string[]; files?: WebFiledFile[]; reply?: WebReply; shelf?: ShelfRef; todo?: WebTodoRef }
export interface JournalLoad {
  /** Every retained request, oldest first. Unresolved interrupted ones carry their full text. */
  entries: JournalEntry[];
  /** Requests this load found unsettled and marked interrupted. */
  interrupted: JournalEntry[];
  /** Every interrupted request (this load's or an earlier one's) whose owner
   *  notice is not yet recorded as given: a crash between persisting
   *  "interrupted" and queueing the notice must not lose the notice. */
  unnotified: JournalEntry[];
}

interface Entry extends JournalEntry { resolved?: Resolution; notified?: boolean }

/**
 * Dropped at settlement; every drop, restore and copy goes through this list.
 * A new field still needs its own parsing in `receivedEntry` and argument in
 * `recordReceived`.
 */
export const PAYLOAD_KEYS = ["text", "images", "files", "reply", "shelf", "todo"] as const satisfies readonly (keyof JournalEntry)[];
type Payload = Pick<JournalEntry, (typeof PAYLOAD_KEYS)[number]>;

function dropPayload(entry: Payload): void {
  for (const key of PAYLOAD_KEYS) delete entry[key];
}

/** The payload fields `entry` has, each copied one level deep (arrays, the reply object). */
function copyPayload(entry: Payload): Payload {
  const out: Record<string, unknown> = {};
  for (const key of PAYLOAD_KEYS) {
    const value = entry[key];
    if (value === undefined) continue;
    out[key] = Array.isArray(value) ? [...value] : typeof value === "object" ? { ...value } : value;
  }
  return out as Payload;
}

class JournalUnavailableError extends Error {
  constructor(cause: unknown) { super("Web request journal is unreadable"); this.cause = cause; this.name = "JournalUnavailableError"; }
}

/**
 * The entries a journal's text records, in order. `tornTail`: its last line
 * was cut off mid-write (never acknowledged, so skipped); any other line that
 * does not parse throws {@link JournalUnavailableError}.
 */
function replayJournal(raw: string): { entries: Map<string, Entry>; tornTail: boolean } {
  const entries = new Map<string, Entry>();
  const lines = raw.split("\n");
  let last = lines.length - 1;
  while (last >= 0 && lines[last]?.trim() === "") last--;
  let tornTail = false;
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    let record: JournalRecord;
    try { record = JSON.parse(line) as JournalRecord; } catch (err) {
      if (index === last && !raw.endsWith("\n")) { tornTail = true; continue; } // never acknowledged
      throw new JournalUnavailableError(err);
    }
    if (typeof record?.id === "string") applyRecord(entries, record);
  }
  return { entries, tornTail };
}

/** One record's change to the entries; a record naming an entry that is not there changes nothing. */
function applyRecord(entries: Map<string, Entry>, record: JournalRecord): void {
  if (record.op === "recv") {
    if (typeof record.digest !== "string") return;
    entries.delete(record.id);
    entries.set(record.id, receivedEntry(record));
    return;
  }
  const entry = entries.get(record.id);
  if (!entry) return;
  switch (record.op) {
    case "state": entry.state = record.state; if (record.state !== "interrupted") dropPayload(entry); break;
    case "resolve": entry.resolved = record.how; dropPayload(entry); break;
    case "notified": entry.notified = true; break;
    default: break;
  }
}

/** A received request as its record wrote it, each payload field kept only when it has the right shape. */
function receivedEntry(record: Extract<JournalRecord, { op: "recv" }>): Entry {
  return { requestId: record.id, digest: record.digest, timestamp: Number(record.ts) || 0,
    // Kept as written even when it names no space now: only a record without one is the owner's DM.
    state: "queued", ...(record.chat !== undefined ? { chat: typeof record.chat === "string" ? record.chat.slice(0, 128) : "invalid" } : {}),
    ...(typeof record.text === "string" ? { text: record.text } : {}),
    ...(Array.isArray(record.images) && record.images.every((p: unknown) => typeof p === "string") ? { images: record.images.slice(0, 6) } : {}),
    ...(Array.isArray(record.files) && record.files.every(isFiledFile) ? { files: record.files.slice(0, 6) } : {}),
    ...(record.reply !== undefined && webReplySchema.safeParse(record.reply).success ? { reply: record.reply } : {}),
    ...(isShelfRef(record.shelf) ? { shelf: { path: record.shelf.path, ...(typeof record.shelf.title === "string" ? { title: record.shelf.title } : {}),
      ...(typeof record.shelf.kind === "string" ? { kind: record.shelf.kind } : {}), ...(typeof record.shelf.quote === "string" ? { quote: record.shelf.quote } : {}) } } : {}),
    ...(isTodoRef(record.todo) ? { todo: { id: record.todo.id, title: record.todo.title } } : {}) };
}

export class WebRequestJournal {
  private entries = new Map<string, Entry>();
  private appends = 0;
  private loaded = false;
  private readonly maxReceipts: number;
  private readonly compactEvery: number;

  constructor(private readonly path: string, options: { maxReceipts?: number; compactEvery?: number } = {}) {
    this.maxReceipts = options.maxReceipts ?? MAX_JOURNAL_RECEIPTS;
    this.compactEvery = options.compactEvery ?? COMPACT_EVERY;
  }

  /** Marks what the last run left unsettled, then compacts. Throws {@link JournalUnavailableError}, file untouched, if not readable in full. */
  load(): JournalLoad {
    let raw = "";
    try { raw = readFileSync(this.path, "utf8"); } catch (err) {
      if (!isEnoent(err)) throw new JournalUnavailableError(err);
    }
    const { entries, tornTail } = replayJournal(raw);
    this.entries = entries;
    this.loaded = true;
    const interrupted: JournalEntry[] = [];
    for (const entry of this.entries.values()) {
      if (TERMINAL.has(entry.state)) continue;
      entry.state = "interrupted";
      interrupted.push(this.view(entry));
    }
    this.trim();
    // A torn tail must go before the next append, which would bury it
    // mid-file, where the next load() refuses it.
    if (!this.compact() && tornTail) {
      this.loaded = false;
      throw new JournalUnavailableError(new Error("could not rewrite the journal without its torn last line"));
    }
    const unnotified = [...this.entries.values()].filter((e) => e.state === "interrupted" && !e.notified).map((e) => this.view(e));
    return { entries: [...this.entries.values()].map((e) => this.view(e)), interrupted, unnotified };
  }

  /** Durable before custody: throws when the record could not be fsynced. */
  recordReceived(requestId: string, digest: string, text: string, timestamp: number, images?: string[], files?: WebFiledFile[], reply?: WebReply, about: { shelf?: ShelfRef; todo?: WebTodoRef } = {}, chat?: string): void {
    // In the map before the append: an append can trigger compaction, which
    // rewrites the file from the map and would otherwise drop this record.
    const previous = this.entries.get(requestId);
    this.entries.delete(requestId);
    const attached = { ...(images?.length ? { images } : {}), ...(files?.length ? { files } : {}), ...(reply ? { reply } : {}), ...(about.shelf ? { shelf: about.shelf } : {}), ...(about.todo ? { todo: about.todo } : {}) };
    this.entries.set(requestId, { requestId, digest, timestamp, state: "queued", ...(chat ? { chat } : {}), text, ...attached });
    try { this.append({ op: "recv", id: requestId, digest, ts: timestamp, ...(chat ? { chat } : {}), text, ...attached }); } catch (err) {
      this.entries.delete(requestId);
      if (previous) this.entries.set(requestId, previous);
      throw err;
    }
    this.trim();
  }

  /** Terminal outcome. Best effort: a lost record reads back as interrupted, the cautious side. */
  recordState(requestId: string, state: RequestState): void {
    const entry = this.entries.get(requestId);
    if (!this.loaded || !entry || !TERMINAL.has(state) || entry.state === state) return;
    entry.state = state;
    if (state !== "interrupted") dropPayload(entry);
    try { this.append({ op: "state", id: requestId, state }); } catch { /* Read back as interrupted. */ }
  }

  /** An interrupted request is in the transcript, or the owner dismissed it: its text may go. Throws if not persisted. */
  resolve(requestId: string, how: Resolution): void {
    const entry = this.entries.get(requestId);
    if (!entry || entry.state !== "interrupted" || entry.resolved) return;
    // Applied before the append, which may compact from the map (see
    // recordReceived); undone if the record could not be written.
    const payload = copyPayload(entry);
    entry.resolved = how;
    dropPayload(entry);
    try { this.append({ op: "resolve", id: requestId, how }); } catch (err) {
      delete entry.resolved;
      Object.assign(entry, payload);
      throw err;
    }
  }

  /** The owner notice for these interrupted requests is queued (durably): don't send it again. Throws if not persisted. */
  markNotified(requestIds: Iterable<string>): void {
    for (const id of requestIds) {
      const entry = this.entries.get(id);
      if (!entry || entry.state !== "interrupted" || entry.notified) continue;
      entry.notified = true; // before the append, which may compact from the map
      try { this.append({ op: "notified", id }); } catch (err) { delete entry.notified; throw err; }
    }
  }

  private view(entry: Entry): JournalEntry {
    return { requestId: entry.requestId, digest: entry.digest, timestamp: entry.timestamp, state: entry.state, ...(entry.chat !== undefined ? { chat: entry.chat } : {}), ...copyPayload(entry) };
  }

  /** Holds text the owner has not dealt with yet: never evicted. */
  private pinned(entry: Entry): boolean {
    if (entry.state === "interrupted" && !entry.notified) return true;
    return entry.text !== undefined && (!TERMINAL.has(entry.state) || (entry.state === "interrupted" && !entry.resolved));
  }

  private trim(): void {
    let excess = this.entries.size - this.maxReceipts;
    if (excess <= 0) return;
    for (const [id, entry] of this.entries) {
      if (excess <= 0) break;
      if (this.pinned(entry)) continue;
      this.entries.delete(id);
      excess--;
    }
  }

  private append(record: JournalRecord): void {
    if (!this.loaded) throw new Error("Web request journal used before a successful load()");
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const fd = openSync(this.path, "a", 0o600);
    try {
      const before = fstatSync(fd).size;
      try {
        writeAllSync(fd, Buffer.from(`${JSON.stringify(record)}\n`, "utf8"));
        fsyncSync(fd);
      } catch (err) {
        // A part-written line would sit under the next append, mid-file,
        // where load() refuses it: cut it off again.
        try { ftruncateSync(fd, before); } catch { /* load() skips it while it is the last line */ }
        throw err;
      }
    } finally { closeSync(fd); }
    if (++this.appends >= this.compactEvery) this.compact();
  }

  /** Rewrite the file from the retained entries; text only where still needed. False when the rewrite failed. */
  private compact(): boolean {
    if (!this.loaded) return false;
    this.appends = 0;
    const lines: string[] = [];
    for (const entry of this.entries.values()) {
      const payload = this.pinned(entry) ? copyPayload(entry) : {};
      lines.push(JSON.stringify({ op: "recv", id: entry.requestId, digest: entry.digest, ts: entry.timestamp, ...(entry.chat !== undefined ? { chat: entry.chat } : {}), ...payload }));
      if (TERMINAL.has(entry.state)) lines.push(JSON.stringify({ op: "state", id: entry.requestId, state: entry.state }));
      if (entry.resolved) lines.push(JSON.stringify({ op: "resolve", id: entry.requestId, how: entry.resolved }));
      if (entry.notified) lines.push(JSON.stringify({ op: "notified", id: entry.requestId }));
    }
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      writeFileAtomicSync(this.path, lines.length ? `${lines.join("\n")}\n` : "", { mode: 0o600, fsync: true });
      return true;
    } catch (err) {
      // Compaction is an optimisation: the append-only file stays valid, and grows until one succeeds.
      log.warn({ err }, "Could not compact the web request journal; tried again later");
      return false;
    }
  }
}
