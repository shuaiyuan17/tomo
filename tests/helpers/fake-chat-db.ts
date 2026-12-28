// A fake Messages database and `imsg` CLI, for the channel-journey tests
// (tests/helpers/channel-journey-harness.ts). The ImsgChannel under test is
// the real one, built as the daemon builds it (src/cli/start.ts) with `dbPath`
// pointing here: its own chat.db readers (the service lookup, the attachment
// lookup, the edit-status and receiving-address reads, the inbound watchdog)
// open this file with node:sqlite, and its `spawnFn` starts `FakeImsgCli`
// children instead of `imsg rpc`.
//
// Where the shape comes from:
// - The SQLite schema is DERIVED FROM THE QUERIES the channel runs
//   (imsg-satellite.ts, imsg-attachment-lookup.ts, imsg-self-echo.ts,
//   imsg-inbound-watchdog.ts, imessage-imsg.ts `quotedEditStatus`), plus the
//   joins a watch row needs (chat, handle, chat_message_join). Column names
//   follow macOS's chat.db where the code names them; it is NOT a copy of
//   macOS's schema (no triggers, no indexes, few columns).
// - The watch-row JSON is what the channel reads (`readWatchRowFields`, the
//   attachment intake, the tapback fields), which mirrors `imsg rpc`'s
//   `watch.subscribe` notifications. Like imsg, it carries NO `service`: the
//   channel must read that from chat.db.
// - The RPC methods and their params are the ones the channel sends
//   (imessage-imsg.ts, imsg-rpc.ts), over the newline-delimited JSON-RPC of
//   `FakeChild` (fake-imsg.ts).
//
// What it models: `watch.subscribe` with an exclusive `since_rowid` (the
// backlog then every later row, in ROWID order, Tomo's own `is_from_me` rows
// included, as imsg emits them), and, without `since_rowid`, from the newest
// row on, as imsg starts from "now" (an assumption the channel's own code
// shares, and the one it falls back to while chat.db cannot be read); sends that put an `is_from_me` row in the
// database and answer with its GUID; RPC error responses (definite refusals),
// a child that dies with a request in flight (ambiguous), one that never
// answers; process death (`kill`): a dead process's children never answer
// and get no rows.
//
// What it does not model: imsg's 500 ms debounce of own rows, attachment
// conversion (`convert_attachments` is ignored: the original path is sent),
// still-downloading attachments (`missing`), the bridge's real capability
// probe (the harness passes a fixed one), AppleScript send failures, the
// Apple-epoch `date` beyond what the receiving-address read needs, edits
// arriving as row updates, and chat.db being locked or unreadable.
import { join } from "node:path";
import { loadNodeSqlite, type SqliteDatabase } from "../../src/db/sqlite.js";
import { FakeChild, type RpcRequest } from "./fake-imsg.js";

/** Sends in one run past which the fake calls it a runaway and stops: no journey comes near it. */
const RUNAWAY_SENDS = 50;

/** A message row as the fake stores it, before it becomes watch JSON. */
export interface ChatDbMessage {
  chatGuid: string;
  /** The sender's handle as chat.db holds it; empty for Tomo's own rows. */
  sender?: string;
  senderName?: string;
  text: string;
  /** chat.db `message.service`: "iMessage", "SMS", "RCS", ... */
  service?: string;
  isFromMe?: boolean;
  chatName?: string;
  /** The address this Mac's account received it at. */
  destination?: string;
  threadOriginatorGuid?: string;
  attachments?: Array<{ path: string; mimeType: string; transferName: string; totalBytes: number; isSticker?: boolean }>;
  /** A tapback on `reactedTo`: `kind` as imsg names it ("love", "like", ...). */
  reaction?: { kind: string; reactedTo: string; add: boolean };
  guid?: string;
}

/** An RPC request the fake received, with the process (world) whose child sent it. */
export interface ImsgCall { method: string; params: Record<string, unknown>; world: number }

/** What a send put in a chat: the method, its target and content. */
export interface ImsgDelivery { method: string; chatGuid: string; text?: string; file?: string; replyTo?: string; guid: string; world: number }

export type ImsgFault = { code: number; message: string; data?: unknown } | "die" | "hang" | "sentThenDie";

/**
 * What a harness's `onCall` may ask of one request. `after`: run once imsg
 * carried it out (a send landed, a subscription opened), before the answer
 * reaches the process: a harness kills it there. `fault`: fail this request
 * as `fail` would.
 */
export interface ImsgCallHook { after?: () => void; fault?: ImsgFault }

/**
 * What a harness's `onRow` may ask of one row about to be streamed to a
 * child. `serviceLate`: the row's `message.service` is not yet in chat.db
 * when imsg streams it, and is there by the time the row is streamed again
 * (a resubscribe's replay): the transient "not found" the service lookup
 * must not take for an answer (modelled on the case the channel's own fix
 * names; not observed on a real chat.db).
 */
export interface ImsgRowHook { serviceLate?: true }

const APPLE_EPOCH_MS = Date.UTC(2001, 0, 1);
const IMSG_SEND_METHODS = new Set(["send", "send.rich", "send.attachment", "send.sticker", "send.multipart"]);
const SCHEMA = `
  CREATE TABLE handle (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, service TEXT);
  CREATE TABLE chat (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, chat_identifier TEXT, display_name TEXT, style INTEGER);
  CREATE TABLE message (
    ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, text TEXT, handle_id INTEGER DEFAULT 0,
    service TEXT, is_from_me INTEGER DEFAULT 0, date INTEGER DEFAULT 0, date_edited INTEGER DEFAULT 0,
    destination_caller_id TEXT, thread_originator_guid TEXT, associated_message_guid TEXT,
    associated_message_type INTEGER DEFAULT 0, cache_has_attachments INTEGER DEFAULT 0, sender_name TEXT);
  CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
  CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, filename TEXT, transfer_name TEXT, mime_type TEXT, total_bytes INTEGER, transfer_state INTEGER DEFAULT 5, is_sticker INTEGER DEFAULT 0);
  CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER);
`;
const REACTION_TYPES = ["love", "like", "dislike", "laugh", "emphasize", "question"];

/** The Messages database: a real SQLite file at `path`. */
export class FakeChatDb {
  readonly path: string;
  private readonly db: SqliteDatabase;
  private guids = 0;

  constructor(dir: string) {
    this.path = join(dir, "chat.db");
    const { DatabaseSync } = loadNodeSqlite();
    this.db = new DatabaseSync(this.path);
    this.db.exec(SCHEMA);
  }

  close(): void { this.db.close(); }

  private chatRow(chatGuid: string, name?: string): number {
    const found = this.db.prepare("SELECT ROWID AS id FROM chat WHERE guid = ?").get(chatGuid);
    if (found) return Number(found.id);
    const identifier = chatGuid.split(";").slice(2).join(";");
    const r = this.db.prepare("INSERT INTO chat (guid, chat_identifier, display_name, style) VALUES (?, ?, ?, ?)").run(chatGuid, identifier, name ?? "", chatGuid.includes(";+;") ? 43 : 45);
    return Number(r.lastInsertRowid);
  }

  private handleRow(address: string, service: string): number {
    const found = this.db.prepare("SELECT ROWID AS id FROM handle WHERE id = ? AND service = ?").get(address, service);
    if (found) return Number(found.id);
    return Number(this.db.prepare("INSERT INTO handle (id, service) VALUES (?, ?)").run(address, service).lastInsertRowid);
  }

  /** Messages writes a row; returns its ROWID and GUID. */
  insert(m: ChatDbMessage): { rowId: number; guid: string } {
    const guid = m.guid ?? `FAKE-GUID-${++this.guids}`;
    const service = m.service ?? "iMessage";
    const chatId = this.chatRow(m.chatGuid, m.chatName);
    const handleId = m.sender ? this.handleRow(m.sender, service) : 0;
    const dateNs = BigInt(Math.max(0, Date.now() - APPLE_EPOCH_MS)) * 1_000_000n;
    const reactionType = m.reaction ? (m.reaction.add ? 2000 : 3000) + REACTION_TYPES.indexOf(m.reaction.kind) : 0;
    const r = this.db.prepare(`INSERT INTO message (guid, text, handle_id, service, is_from_me, date, destination_caller_id, thread_originator_guid,
      associated_message_guid, associated_message_type, cache_has_attachments, sender_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      guid, m.text, handleId, service, m.isFromMe ? 1 : 0, dateNs, m.destination ?? null, m.threadOriginatorGuid ?? null,
      m.reaction ? `p:0/${m.reaction.reactedTo}` : null, reactionType, m.attachments?.length ? 1 : 0, m.senderName ?? null);
    const rowId = Number(r.lastInsertRowid);
    this.db.prepare("INSERT INTO chat_message_join (chat_id, message_id) VALUES (?, ?)").run(chatId, rowId);
    for (const a of m.attachments ?? []) {
      const att = this.db.prepare("INSERT INTO attachment (filename, transfer_name, mime_type, total_bytes, is_sticker) VALUES (?, ?, ?, ?, ?)").run(a.path, a.transferName, a.mimeType, a.totalBytes, a.isSticker ? 1 : 0);
      this.db.prepare("INSERT INTO message_attachment_join (message_id, attachment_id) VALUES (?, ?)").run(rowId, Number(att.lastInsertRowid));
    }
    return { rowId, guid };
  }

  /** Clear a row's `message.service` (not yet written); returns what it was. */
  hideService(guid: string): string | undefined {
    const was = this.db.prepare("SELECT service FROM message WHERE guid = ?").get(guid)?.service;
    this.db.prepare("UPDATE message SET service = NULL WHERE guid = ?").run(guid);
    return typeof was === "string" ? was : undefined;
  }

  setService(guid: string, service: string): void {
    this.db.prepare("UPDATE message SET service = ? WHERE guid = ?").run(service, guid);
  }

  /** Mark a row edited (`date_edited`), as Messages does when its sender edits it. */
  markEdited(guid: string): void {
    this.db.prepare("UPDATE message SET date_edited = 1 WHERE guid = ?").run(guid);
  }

  /** The ROWID of the row with that GUID, if any. */
  rowIdOf(guid: string): number | undefined {
    const r = this.db.prepare("SELECT ROWID AS id FROM message WHERE guid = ?").get(guid);
    return r ? Number(r.id) : undefined;
  }

  /** The row with that GUID, if any. */
  row(guid: string): Record<string, unknown> | undefined {
    return this.db.prepare("SELECT ROWID, guid, text, service, is_from_me, handle_id FROM message WHERE guid = ?").get(guid);
  }

  /** Rows after `sinceRowId` as `imsg rpc` emits them on the watch stream. */
  watchRowsAfter(sinceRowId: number): Array<Record<string, unknown>> {
    const rows = this.db.prepare(`SELECT m.ROWID AS id, m.guid, m.text, m.is_from_me, m.date / 1000000 AS date_ms, m.destination_caller_id, m.thread_originator_guid,
        m.associated_message_guid, m.associated_message_type, m.sender_name, h.id AS sender, c.ROWID AS chat_id, c.guid AS chat_guid,
        c.chat_identifier, c.display_name
      FROM message m JOIN chat_message_join j ON j.message_id = m.ROWID JOIN chat c ON c.ROWID = j.chat_id
      LEFT JOIN handle h ON h.ROWID = m.handle_id WHERE m.ROWID > ? ORDER BY m.ROWID`).all(sinceRowId);
    return rows.map((r) => this.toWatchJson(r));
  }

  private toWatchJson(r: Record<string, unknown>): Record<string, unknown> {
    const chatGuid = String(r.chat_guid);
    const createdAt = new Date(APPLE_EPOCH_MS + Number(r.date_ms)).toISOString();
    const attachments = this.db.prepare(`SELECT a.filename, a.transfer_name, a.mime_type, a.total_bytes, a.is_sticker FROM attachment a
      JOIN message_attachment_join j ON j.attachment_id = a.ROWID WHERE j.message_id = ? ORDER BY a.ROWID`).all(Number(r.id))
      .map((a) => ({ filename: a.filename, transfer_name: a.transfer_name, mime_type: a.mime_type, total_bytes: Number(a.total_bytes), original_path: a.filename, missing: false, is_sticker: a.is_sticker === 1 }));
    const json: Record<string, unknown> = {
      id: Number(r.id),
      guid: r.guid,
      chat_id: Number(r.chat_id),
      chat_guid: chatGuid,
      chat_identifier: r.chat_identifier,
      chat_name: r.display_name ?? "",
      is_group: chatGuid.includes(";+;"),
      is_from_me: r.is_from_me === 1,
      sender: r.sender ?? "",
      ...(r.sender_name ? { sender_name: r.sender_name } : {}),
      text: r.text ?? "",
      created_at: createdAt,
      attachments,
      ...(r.destination_caller_id ? { destination_caller_id: r.destination_caller_id } : {}),
      ...(r.thread_originator_guid ? { thread_originator_guid: r.thread_originator_guid } : {}),
    };
    const type = Number(r.associated_message_type);
    if (type >= 2000 && type < 4000) {
      json.is_reaction = true;
      json.is_reaction_add = type < 3000;
      json.reaction_type = REACTION_TYPES[type % 1000] ?? "";
      json.reacted_to_guid = String(r.associated_message_guid ?? "").replace(/^p:\d+\//, "");
    }
    return json;
  }
}

/** One watch subscription on a live child. */
interface Subscription { child: FakeChild; id: number; next: number; world: number }

/**
 * The `imsg` CLI: `spawn` is the channel's `spawnFn`. Each child answers the
 * RPCs the channel sends, backed by `FakeChatDb`.
 */
export class FakeImsgCli {
  readonly calls: ImsgCall[] = [];
  /** Set once sends ran away (`RUNAWAY_SENDS`): what happened, for the harness to fail with. */
  runaway: string | undefined;
  readonly delivered: ImsgDelivery[] = [];
  /** The process (world) whose children are spawned now; the harness sets it at each boot. */
  world = 1;
  private readonly subs: Subscription[] = [];
  private readonly faults = new Map<string, ImsgFault[]>();
  private readonly dead = new Set<number>();
  private readonly childWorld = new Map<FakeChild, number>();
  private subIds = 0;
  /** Rows whose service was held back (`ImsgRowHook.serviceLate`), with the service they get back once streamed again. */
  private readonly lateServices = new Map<string, string>();
  /** Runs at each request, before it is answered: a harness kills the process here, or asks for a kill once imsg carried it out (`ImsgCallHook`). */
  onCall: ((call: ImsgCall) => ImsgCallHook | void) | undefined;
  /** Runs before each row is streamed to a child of process `world`: a harness kills the process here (the row never reaches it), or holds its service back. */
  onRow: ((row: Record<string, unknown>, world: number) => ImsgRowHook | void) | undefined;

  constructor(readonly chatDb: FakeChatDb, readonly ownAddress = "tomo@example.com") {}

  readonly spawn = (_cmd: string, _args: readonly string[]): FakeChild => {
    const child = new FakeChild();
    const world = this.world;
    this.childWorld.set(child, world);
    child.stdin.onLine = (req) => this.answer(child, world, req);
    return child;
  };

  /** Fail the next `times` requests of `method`. */
  fail(method: string, fault: ImsgFault, times = 1): void {
    const list = this.faults.get(method) ?? [];
    for (let n = 0; n < times; n++) list.push(fault);
    this.faults.set(method, list);
  }

  /** The process `world` died: its children answer nothing and get no rows from now on. */
  kill(world: number): void { this.dead.add(world); }

  /** Messages receives `m`: a row in chat.db, then on every live watch. */
  receive(m: ChatDbMessage): { rowId: number; guid: string } {
    const row = this.chatDb.insert({ destination: this.ownAddress, ...m });
    this.pumpAll();
    return row;
  }

  private live(child: FakeChild, world: number): boolean {
    return !child.killed && !this.dead.has(world);
  }

  private answer(child: FakeChild, world: number, req: RpcRequest): void {
    const call = { method: req.method, params: req.params ?? {}, world };
    this.calls.push(call);
    if (!this.live(child, world)) return;
    const hook = this.onCall?.(call) ?? undefined;
    if (!this.live(child, world)) return;
    const fault = hook?.fault ?? this.faults.get(req.method)?.shift();
    if (fault === "hang") return;
    if (fault === "die") { child.emit("exit", 1, null); return; }
    if (fault && typeof fault === "object") { child.respondError(req.id, fault.code, fault.message, fault.data); return; }
    const result = this.handle(child, world, req);
    hook?.after?.();
    if (!this.live(child, world)) return;
    if (fault === "sentThenDie") { child.emit("exit", 1, null); return; }
    if ("error" in result && typeof result.error === "object" && result.error) {
      const { code, message } = result.error as { code: number; message: string };
      child.respondError(req.id, code, message);
    } else child.respond(req.id, result as Record<string, unknown>);
  }

  private handle(child: FakeChild, world: number, req: RpcRequest): Record<string, unknown> | { error: { code: number; message: string } } {
    const p = req.params ?? {};
    switch (req.method) {
      case "watch.subscribe": {
        const sub = { child, id: ++this.subIds, next: typeof p.since_rowid === "number" ? p.since_rowid : this.latestRowId(), world };
        this.subs.push(sub);
        setImmediate(() => this.pump(sub));
        return { subscription: sub.id };
      }
      case "watch.unsubscribe": {
        const at = this.subs.findIndex((s) => s.child === child && s.id === p.subscription);
        if (at >= 0) this.subs.splice(at, 1);
        return { ok: true };
      }
      case "typing":
      case "read":
      case "tapback":
      case "group.rename":
      case "message.unsend":
      case "message.edit":
        return { ok: true };
      default:
        if (!IMSG_SEND_METHODS.has(req.method)) return { error: { code: -32601, message: `Method not found: ${req.method}` } };
        return this.send(world, req.method, p);
    }
  }

  private send(world: number, method: string, p: Record<string, unknown>): Record<string, unknown> | { error: { code: number; message: string } } {
    const chatGuid = typeof p.chat_guid === "string" ? p.chat_guid : typeof p.to === "string" ? `any;-;${p.to}` : "";
    if (!chatGuid) return { error: { code: -32602, message: "Invalid params: chat_guid or to is required" } };
    const text = typeof p.text === "string" ? p.text : typeof p.url === "string" ? p.url : undefined;
    const file = typeof p.file === "string" ? p.file : undefined;
    if (text === undefined && file === undefined) return { error: { code: -32602, message: "Invalid params: text or file is required" } };
    if (this.delivered.length >= RUNAWAY_SENDS) {
      // Far past any journey: the channel is feeding itself (answering its own rows). Every process goes dark, so the run settles and the harness reports it.
      this.runaway = `imsg runaway: more than ${RUNAWAY_SENDS} sends (the last to ${chatGuid}); is Tomo answering its own messages?`;
      for (const s of this.subs) this.dead.add(s.world);
      this.dead.add(world);
      return { ok: true };
    }
    const { guid } = this.chatDb.insert({ chatGuid, text: text ?? "\uFFFC", isFromMe: true, destination: this.ownAddress,
      ...(file ? { attachments: [{ path: file, mimeType: "application/octet-stream", transferName: file.split("/").at(-1)!, totalBytes: 0 }] } : {}) });
    this.delivered.push({ method, chatGuid, guid, world, ...(text !== undefined ? { text } : {}), ...(file ? { file } : {}), ...(typeof p.reply_to === "string" ? { replyTo: p.reply_to } : {}) });
    this.pumpAll();
    return { ok: true, guid };
  }

  private latestRowId(): number {
    return this.chatDb.watchRowsAfter(0).at(-1)?.id as number | undefined ?? 0;
  }

  private pumpAll(): void {
    for (const sub of this.subs) setImmediate(() => this.pump(sub));
  }

  private pump(sub: Subscription): void {
    if (!this.subs.includes(sub) || !this.live(sub.child, sub.world)) return;
    for (const row of this.chatDb.watchRowsAfter(sub.next)) {
      if (!this.subs.includes(sub) || !this.live(sub.child, sub.world)) return;
      const guid = String(row.guid);
      const late = this.lateServices.get(guid);
      if (late !== undefined) {
        this.chatDb.setService(guid, late);
        this.lateServices.delete(guid);
      }
      const hook = this.onRow?.(row, sub.world) ?? undefined;
      if (!this.subs.includes(sub) || !this.live(sub.child, sub.world)) return;
      if (hook?.serviceLate && late === undefined) {
        const service = this.chatDb.hideService(guid);
        if (service !== undefined) this.lateServices.set(guid, service);
      }
      sub.next = row.id as number;
      sub.child.notifyMessage(row, sub.id);
    }
  }
}
