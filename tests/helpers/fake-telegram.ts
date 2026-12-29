// Telegram without the network, two ways. `offlineTelegram` (tests/
// telegram.test.ts): grammY's `Bot` is reached through the channel's private
// `bot` field, given the identity it would normally fetch with `getMe`, and
// (optionally) a stub API object, so the channel's REAL handlers run.
// `FakeTelegramApi` / `TelegramUpdates` (the channel journeys): a fake Bot API
// server under grammY itself, for the whole polling and sending path (see its
// header below).
import { existsSync } from "node:fs";
import { HttpError } from "grammy";
import { TelegramChannel, type TelegramChannelOptions } from "../../src/channels/telegram.js";
import type { IncomingMessage } from "../../src/channels/types.js";

/** What `getMe` would answer. `bot.handleUpdate` refuses to run without it. */
export const BOT_INFO = {
  id: 123456, is_bot: true, first_name: "Tomo", username: "tomobot",
  can_join_groups: true, can_read_all_group_messages: false,
  supports_inline_queries: false, can_connect_to_business_account: false,
  has_main_web_app: false,
} as const;

/** The parts of grammY's Bot the tests drive or replace. */
export interface OfflineBot {
  botInfo: unknown;
  api: Record<string, unknown>;
  init: () => Promise<void>;
  handleUpdate: (update: unknown) => Promise<void>;
}

export function offlineTelegram(options: { api?: Record<string, unknown>; config?: TelegramChannelOptions } = {}) {
  const channel = new TelegramChannel("123456:TEST-TOKEN", options.config);
  const bot = (channel as unknown as { bot: OfflineBot }).bot;
  bot.botInfo = BOT_INFO;
  if (options.api) bot.api = options.api;
  return { channel, bot };
}

/** Run the channel's real `start()` offline: no getMe, no command-menu call,
 *  no polling. This is what loads the bot's username, which group mention
 *  detection needs. */
export async function startOffline(channel: TelegramChannel, bot: OfflineBot): Promise<void> {
  bot.init = async () => { bot.botInfo = BOT_INFO; };
  bot.api.setMyCommands = async () => true;
  (channel as unknown as { startPolling: () => void }).startPolling = () => {};
  await channel.start();
}

export const ALICE = { id: 7, is_bot: false, first_name: "Alice" } as const;
const PRIVATE_CHAT = { id: 42, type: "private" } as const;

/** One `message` update from Alice in a private chat; `message` overrides
 *  any field (chat, from, text, document, ...). */
export const messageUpdate = (message: Record<string, unknown>, updateId = 1) => ({
  update_id: updateId,
  message: { message_id: 5, date: 1_700_000_000, chat: PRIVATE_CHAT, from: ALICE, ...message },
});

/** Every message the channel hands the agent. */
export function receivedBy(channel: TelegramChannel): IncomingMessage[] {
  const received: IncomingMessage[] = [];
  channel.onMessage(async (msg) => { received.push(msg); return true; });
  return received;
}

/* ------------------------------------------------------------------------ */
/* A fake Telegram Bot API, at grammY's API-client boundary.                 */
/* ------------------------------------------------------------------------ */

/**
 * The Bot API server, for the channel-journey tests (tests/helpers/
 * channel-journey-harness.ts). Installed as a grammY API transformer on the
 * channel's own `Bot` (`install`), so the channel's REAL code runs end to end:
 * `start()` (getMe, setMyCommands), grammY's own long-polling loop
 * (deleteWebhook, getUpdates with offsets, its error back-off) and every send.
 * File downloads go through the global `fetch` (`fetchFile`, which the
 * harness stubs in), as `telegram-downloads.ts` does.
 *
 * Where its shape comes from: the Bot API reference (method names, payload and
 * `Message` fields, the update offset rule, the default `allowed_updates`), the
 * error texts the channel itself matches (`isMarkdownParseError`, the edit
 * and delete refusals, "file is too big"), and grammY 1.x's handling of a
 * transformer's answer (`{ ok: false, error_code, description, parameters }`
 * becomes a `GrammyError`; a thrown `HttpError` is a network failure).
 *
 * What it models:
 * - `getUpdates`: confirms every update below `offset` (they are gone for good),
 *   answers what is left up to `limit`, honours `allowed_updates` as Telegram
 *   does (remembered from the last call that sent one; by default every type
 *   but `chat_member`, `message_reaction` and `message_reaction_count`), and
 *   long-polls (waits for an update or the request's abort) when `timeout` > 0.
 * - `sendMessage`: 4096-character limit, empty text, a reply target that is
 *   gone (unless `allow_sending_without_reply`), and legacy `Markdown`
 *   rejected with Telegram's "can't parse entities" for an unclosed `*`, `_`,
 *   `` ` `` or ``` (backslash escapes honoured). Only that subset of the
 *   parser: anything it accepts may still be refused by the real one.
 * - `sendPhoto` (1024-character caption limit; the file must exist on disk, as
 *   grammY reads it), `sendDocument`, `sendSticker`, `sendVoice`,
 *   `editMessageText` / `editMessageCaption` (own messages only, "message is
 *   not modified"), `deleteMessage`, `setMessageReaction`, `sendChatAction`,
 *   `getFile` (20 MB bot download limit).
 * - Faults, per method and count (`fail`): a Bot API error (429 with
 *   `retry_after`, 400, 401, 5xx; a 5xx can say the request was carried out
 *   first, `landed`), a network error before the request reached
 *   Telegram, or one after it did (`lostResponse`: the send happened, the
 *   answer never came back).
 * - Process death (`kill`): a killed client's requests never answer, pending
 *   long polls included, and nothing it sends lands.
 *
 * What it does not model: webhooks, message threads in forum topics beyond
 * echoing `message_thread_id`, MarkdownV2/HTML, entities in what is sent,
 * flood limits other than an injected 429, the 30-second long-poll expiry
 * (a poll waits until an update or its abort), per-chat message id spaces
 * (ids come from one counter), and grammY's own request timeout (bypassed by
 * the transformer).
 */
export interface TelegramChat { id: number; type: "private" | "group" | "supergroup"; title?: string; is_forum?: boolean; first_name?: string }
export interface TelegramUser { id: number; is_bot: boolean; first_name: string; last_name?: string; username?: string }

/** What reached a chat: one entry per message that landed, in order. */
export interface TelegramDelivery {
  chatId: string;
  messageId: number;
  kind: "text" | "photo" | "document" | "sticker" | "voice";
  /** The text, or the caption. */
  text?: string;
  parseMode?: string;
  replyTo?: number;
  /** A file's path on disk (InputFile) or a sticker's file_id. */
  file?: string;
  /** The client (process) whose request it was. */
  client: number;
}

export type TelegramFault =
  /** `landed`: the request was carried out before the error came back (a gateway 5xx after the backend sent it). */
  | { error_code: number; description: string; retry_after?: number; landed?: boolean }
  | { network: "before" | "lostResponse" }
  /**
   * Telegram does not answer at all, for `forMs` from this call on (fake time):
   * every request meanwhile waits until its signal aborts (grammY's or the
   * caller's timeout), then fails as a network error. grammY retries a failed
   * identity call at once, so an outage of one request is no outage.
   */
  | { unreachableForMs: number };

export interface ApiCall { method: string; payload: Record<string, unknown>; client: number }

/**
 * What a harness's `onCall` may ask of one call. `after`: run once the request
 * reached Telegram and was carried out, before the answer reaches the
 * process (a harness kills the process there: the send landed, the offset
 * confirmed, the answer lost). `fault`: fail this call as `fail` would.
 */
export interface CallHook { after?: () => void; fault?: TelegramFault }

const TELEGRAM_FILE_LIMIT = 20 * 1024 * 1024;
/** Messages in one run past which the fake calls it a runaway and stops: no journey comes near it. */
const RUNAWAY_SENDS = 50;
const DEFAULT_TYPES_OFF = new Set(["chat_member", "message_reaction", "message_reaction_count"]);

/** The first unclosed legacy-Markdown entity, as Telegram's byte offset; null when it parses (the subset described above). */
function legacyMarkdownError(text: string): number | null {
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "\\" && i + 1 < text.length && "_*`[".includes(text[i + 1]!)) { i += 2; continue; }
    const fence = text.startsWith("```", i);
    if (fence || c === "`" || c === "*" || c === "_") {
      const close = fence ? "```" : c;
      const end = text.indexOf(close, i + close.length);
      if (end < 0) return Buffer.byteLength(text.slice(0, i));
      i = end + close.length;
      continue;
    }
    i++;
  }
  return null;
}

export class FakeTelegramApi {
  readonly calls: ApiCall[] = [];
  readonly delivered: TelegramDelivery[] = [];
  readonly chatActions: Array<{ chatId: string; action: string }> = [];
  readonly reactions: Array<{ chatId: string; messageId: number; emoji: string[] }> = [];
  readonly edits: Array<{ chatId: string; messageId: number; text: string }> = [];
  /** Every update id Telegram was told it may forget (an offset past it). */
  confirmedThrough = 0;
  /** Set once sends ran away (`RUNAWAY_SENDS`): what happened, for the harness to fail with. */
  runaway: string | undefined;
  private pending: Array<Record<string, unknown> & { update_id: number }> = [];
  private nextUpdateId = 100;
  private nextMessageId = 5000;
  private allowed: Set<string> | undefined;
  private readonly waiters = new Set<() => void>();
  private readonly faults = new Map<string, TelegramFault[]>();
  private readonly dead = new Set<number>();
  /** Until when (fake time) Telegram answers no request (`unreachableForMs`). */
  private unreachableUntil = 0;
  /** The update that carried each message, by message_id. */
  private readonly updateOf = new Map<number, number>();
  private clients = 0;
  private readonly files = new Map<string, { path: string; bytes: Buffer }>();
  /** Set while file downloads are held: each waits until `releaseDownloads`. */
  private held: Array<() => void> | null = null;
  /** Messages in chats, by `<chatId>:<messageId>`: for reply targets and edits. */
  private readonly messages = new Map<string, { fromBot: boolean; text?: string; caption?: string }>();
  /** Runs at each call, before it is answered: a harness kills the process here, or asks for a kill once the request was carried out (`CallHook`). */
  onCall: ((call: ApiCall) => CallHook | void) | undefined;

  constructor(readonly token = "123456:TEST-TOKEN", readonly botInfo: typeof BOT_INFO = BOT_INFO) {}

  /** Route `channel`'s Bot API calls here; returns the client (process) id. */
  install(channel: TelegramChannel): number {
    const client = ++this.clients;
    const bot = (channel as unknown as { bot: { api: { config: { use: (t: unknown) => void } } } }).bot;
    bot.api.config.use((_prev: unknown, method: string, payload: Record<string, unknown> | undefined, signal?: AbortSignal) =>
      this.answer(client, method, payload ?? {}, signal));
    return client;
  }

  /** The process behind `client` died: nothing of it is answered or lands from now on. */
  kill(client: number): void {
    this.dead.add(client);
  }

  /** Fail the next `times` calls of `method` with `fault`. */
  fail(method: string, fault: TelegramFault, times = 1): void {
    const list = this.faults.get(method) ?? [];
    for (let n = 0; n < times; n++) list.push(fault);
    this.faults.set(method, list);
  }

  /** A file Telegram holds, downloadable by `file_id`. */
  addFile(fileId: string, filePath: string, bytes: Buffer): void {
    this.files.set(fileId, { path: filePath, bytes });
  }

  /** Updates not yet confirmed (Telegram would send them again). */
  get unconfirmed(): number[] { return this.pending.map((u) => u.update_id); }

  /** The `message_id`s of messages whose updates are not yet confirmed. */
  unconfirmedMessages(): number[] {
    return this.pending.map((u) => (u.message as { message_id?: number } | undefined)?.message_id).filter((id): id is number => id !== undefined);
  }

  /** Has Telegram been told it may forget the update that carried this message (an offset past it)? */
  isConfirmed(messageId: number): boolean {
    const updateId = this.updateOf.get(messageId);
    return updateId !== undefined && updateId <= this.confirmedThrough;
  }

  /** Telegram receives an update for the bot; returns it with its id. */
  push(update: Record<string, unknown>): Record<string, unknown> & { update_id: number } {
    const full: Record<string, unknown> & { update_id: number } = { ...update, update_id: this.nextUpdateId++ };
    const message = (full.message ?? full.edited_message) as { chat?: { id: number }; message_id?: number; text?: string; caption?: string } | undefined;
    if (full.message && message?.message_id !== undefined) this.updateOf.set(message.message_id, full.update_id);
    if (message?.chat && message.message_id !== undefined) {
      this.messages.set(`${message.chat.id}:${message.message_id}`, { fromBot: false, ...(message.text !== undefined ? { text: message.text } : {}) });
    }
    this.pending.push(full);
    for (const wake of [...this.waiters]) wake();
    return full;
  }

  /** A new message id for an update the test builds. */
  messageId(): number { return this.nextMessageId++; }

  /** File downloads wait (a slow download) until `releaseDownloads`. */
  holdDownloads(): void { this.held ??= []; }

  releaseDownloads(): void {
    const waiting = this.held ?? [];
    this.held = null;
    for (const go of waiting) go();
  }

  /** What `fetch` answers for a file URL (the harness routes `api.telegram.org/file/bot<token>/…` here). */
  async fetchFile(url: string, client?: number): Promise<Response> {
    const prefix = `https://api.telegram.org/file/bot${this.token}/`;
    if (!url.startsWith(prefix)) throw new Error(`no network in tests: ${url}`);
    let hook: CallHook | undefined;
    if (client !== undefined) {
      if (this.dead.has(client)) return await new Promise(() => {});
      hook = this.onCall?.({ method: "download", payload: { url }, client }) ?? undefined;
      if (this.dead.has(client)) return await new Promise(() => {});
    }
    if (this.held) await new Promise<void>((resolve) => { this.held!.push(resolve); });
    const filePath = url.slice(prefix.length);
    const file = [...this.files.values()].find((f) => f.path === filePath);
    // Served: a kill now (`CallHook.after`) is a process that died with the file on its way, as for any call carried out.
    hook?.after?.();
    if (client !== undefined && this.dead.has(client)) return await new Promise(() => {});
    return file ? new Response(new Uint8Array(file.bytes)) : new Response("Not Found", { status: 404 });
  }

  private async answer(client: number, method: string, payload: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const call = { method, payload, client };
    this.calls.push(call);
    if (this.dead.has(client)) return await new Promise(() => {});
    const hook = this.onCall?.(call) ?? undefined;
    if (this.dead.has(client)) return await new Promise(() => {});
    const fault = hook?.fault ?? this.faults.get(method)?.shift();
    if (fault && "unreachableForMs" in fault) this.unreachableUntil = Date.now() + fault.unreachableForMs;
    if (Date.now() < this.unreachableUntil) {
      // Fails at its signal's abort; a request with no signal fails as the outage ends.
      await new Promise<void>((_, reject) => {
        const fail = () => reject(new HttpError(`Network request for '${method}' failed!`, new Error("no answer (injected outage)")));
        if (signal?.aborted) fail();
        signal?.addEventListener("abort", fail, { once: true });
        if (!signal) setTimeout(fail, this.unreachableUntil - Date.now());
      });
    }
    if (fault && "network" in fault && fault.network === "before") {
      throw new HttpError(`Network request for '${method}' failed!`, new Error("socket hang up (injected)"));
    }
    if (fault && "error_code" in fault) {
      if (fault.landed) this.handle(client, method, payload);
      hook?.after?.();
      if (this.dead.has(client)) return await new Promise(() => {});
      return { ok: false, error_code: fault.error_code, description: fault.description, ...(fault.retry_after !== undefined ? { parameters: { retry_after: fault.retry_after } } : {}) };
    }
    const result = method === "getUpdates" ? await this.getUpdates(client, payload, signal, hook?.after) : this.handle(client, method, payload);
    if (method !== "getUpdates") hook?.after?.();
    if (this.dead.has(client)) return await new Promise(() => {});
    if (fault && "network" in fault) throw new HttpError(`Network request for '${method}' failed!`, new Error("response lost (injected)"));
    return result;
  }

  /**
   * The Bot API confirms every update below `offset` as soon as the request
   * arrives ("An update is considered confirmed as soon as getUpdates is
   * called with an offset higher than its update_id"), whether or not the
   * caller lives to read the answer: `afterArrival` (a harness's kill) runs
   * right after that, before any waiting.
   */
  private async getUpdates(client: number, payload: Record<string, unknown>, signal?: AbortSignal, afterArrival?: () => void): Promise<unknown> {
    const offset = typeof payload.offset === "number" ? payload.offset : 0;
    if (Array.isArray(payload.allowed_updates) && payload.allowed_updates.length > 0) this.allowed = new Set(payload.allowed_updates as string[]);
    const limit = typeof payload.limit === "number" ? payload.limit : 100;
    const timeout = typeof payload.timeout === "number" ? payload.timeout : 0;
    let arrived = false;
    for (;;) {
      if (offset > 0) {
        this.pending = this.pending.filter((u) => u.update_id >= offset);
        this.confirmedThrough = Math.max(this.confirmedThrough, offset - 1);
      }
      if (!arrived) {
        arrived = true;
        afterArrival?.();
        if (this.dead.has(client)) return await new Promise(() => {});
      }
      const ready = this.pending.filter((u) => this.wanted(u)).slice(0, limit);
      // Not wanted: Telegram drops it when it would have been sent.
      this.pending = this.pending.filter((u) => this.wanted(u));
      if (ready.length > 0 || timeout <= 0) return { ok: true, result: ready };
      if (signal?.aborted) throw new HttpError("Network request for 'getUpdates' failed!", new Error("aborted"));
      await new Promise<void>((resolve, reject) => {
        const wake = () => { this.waiters.delete(wake); signal?.removeEventListener("abort", abort); resolve(); };
        const abort = () => { this.waiters.delete(wake); reject(new HttpError("Network request for 'getUpdates' failed!", new Error("aborted"))); };
        this.waiters.add(wake);
        signal?.addEventListener("abort", abort, { once: true });
      });
      if (this.dead.has(client)) return await new Promise(() => {});
    }
  }

  private wanted(update: Record<string, unknown>): boolean {
    const type = Object.keys(update).find((k) => k !== "update_id") ?? "";
    return this.allowed ? this.allowed.has(type) : !DEFAULT_TYPES_OFF.has(type);
  }

  private error(error_code: number, description: string): unknown {
    return { ok: false, error_code, description };
  }

  private land(client: number, chatId: unknown, kind: TelegramDelivery["kind"], extra: Partial<TelegramDelivery>, text?: string): unknown {
    if (this.delivered.length >= RUNAWAY_SENDS) {
      // Far past any journey: something keeps sending. The client goes dark so the run settles, and the harness reports it.
      this.runaway = `Telegram runaway: more than ${RUNAWAY_SENDS} messages sent (the last to ${String(chatId)})`;
      this.dead.add(client);
      return { ok: true, result: true };
    }
    const messageId = this.nextMessageId++;
    const chat = String(chatId);
    this.delivered.push({ chatId: chat, messageId, kind, client, ...extra, ...(text !== undefined ? { text } : {}) });
    this.messages.set(`${chat}:${messageId}`, { fromBot: true, ...(kind === "text" ? { text } : { caption: text }) });
    const message: Record<string, unknown> = { message_id: messageId, date: Math.floor(Date.now() / 1000), chat: { id: Number(chat), type: chat.startsWith("-") ? "supergroup" : "private" }, from: this.botInfo };
    if (kind === "text") message.text = text;
    else if (text !== undefined) message.caption = text;
    return { ok: true, result: message };
  }

  private replyTarget(chatId: unknown, payload: Record<string, unknown>): { replyTo?: number; refused?: unknown } {
    const params = payload.reply_parameters as { message_id?: number; allow_sending_without_reply?: boolean } | undefined;
    if (!params?.message_id) return {};
    if (!this.messages.has(`${String(chatId)}:${params.message_id}`) && !params.allow_sending_without_reply) {
      return { refused: this.error(400, "Bad Request: message to be replied not found") };
    }
    return { replyTo: params.message_id };
  }

  private handle(client: number, method: string, p: Record<string, unknown>): unknown {
    switch (method) {
      case "getMe": return { ok: true, result: this.botInfo };
      case "setMyCommands":
      case "deleteWebhook": return { ok: true, result: true };
      case "sendChatAction":
        this.chatActions.push({ chatId: String(p.chat_id), action: String(p.action) });
        return { ok: true, result: true };
      case "sendMessage": {
        const text = typeof p.text === "string" ? p.text : "";
        if (!text.trim()) return this.error(400, "Bad Request: message text is empty");
        if (text.length > 4096) return this.error(400, "Bad Request: message is too long");
        if (p.parse_mode === "Markdown") {
          const at = legacyMarkdownError(text);
          if (at !== null) return this.error(400, `Bad Request: can't parse entities: Can't find end of the entity starting at byte offset ${at}`);
        }
        const target = this.replyTarget(p.chat_id, p);
        if (target.refused) return target.refused;
        return this.land(client, p.chat_id, "text", { ...(typeof p.parse_mode === "string" ? { parseMode: p.parse_mode } : {}), ...(target.replyTo ? { replyTo: target.replyTo } : {}) }, text);
      }
      case "sendPhoto":
      case "sendDocument":
      case "sendVoice": {
        const field = method === "sendPhoto" ? "photo" : method === "sendDocument" ? "document" : "voice";
        const file = p[field] as { fileData?: unknown } | string | undefined;
        const path = typeof file === "string" ? file : typeof file?.fileData === "string" ? file.fileData : undefined;
        // grammY streams a path from disk: a missing file fails the upload.
        if (path !== undefined && typeof file !== "string" && !existsSync(path)) throw new HttpError(`Network request for '${method}' failed!`, Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" }));
        const caption = typeof p.caption === "string" ? p.caption : undefined;
        if (caption !== undefined && caption.length > 1024) return this.error(400, "Bad Request: message caption is too long");
        const target = this.replyTarget(p.chat_id, p);
        if (target.refused) return target.refused;
        const kind = method === "sendPhoto" ? "photo" : method === "sendDocument" ? "document" : "voice";
        return this.land(client, p.chat_id, kind, { ...(path ? { file: path } : {}), ...(target.replyTo ? { replyTo: target.replyTo } : {}) }, caption);
      }
      case "sendSticker":
        return this.land(client, p.chat_id, "sticker", { file: String(p.sticker) });
      case "editMessageText":
      case "editMessageCaption": {
        const key = `${String(p.chat_id)}:${String(p.message_id)}`;
        const message = this.messages.get(key);
        if (!message) return this.error(400, "Bad Request: message to edit not found");
        if (!message.fromBot) return this.error(400, "Bad Request: message can't be edited");
        const text = String(method === "editMessageText" ? p.text : p.caption);
        if (method === "editMessageText" && message.text === undefined) return this.error(400, "Bad Request: there is no text in the message to edit");
        if ((method === "editMessageText" ? message.text : message.caption) === text) return this.error(400, "Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message");
        if (method === "editMessageText") message.text = text;
        else message.caption = text;
        this.edits.push({ chatId: String(p.chat_id), messageId: Number(p.message_id), text });
        return { ok: true, result: true };
      }
      case "deleteMessage": {
        const key = `${String(p.chat_id)}:${String(p.message_id)}`;
        if (!this.messages.delete(key)) return this.error(400, "Bad Request: message to delete not found");
        return { ok: true, result: true };
      }
      case "setMessageReaction":
        this.reactions.push({ chatId: String(p.chat_id), messageId: Number(p.message_id), emoji: ((p.reaction as Array<{ emoji?: string }> | undefined) ?? []).map((r) => r.emoji ?? "") });
        return { ok: true, result: true };
      case "getFile": {
        const file = this.files.get(String(p.file_id));
        if (!file) return this.error(400, "Bad Request: invalid file_id");
        if (file.bytes.length > TELEGRAM_FILE_LIMIT) return this.error(400, "Bad Request: file is too big");
        return { ok: true, result: { file_id: p.file_id, file_unique_id: `u-${String(p.file_id)}`, file_size: file.bytes.length, file_path: file.path } };
      }
      default:
        return this.error(400, `Bad Request: method ${method} is not modelled by the fake`);
    }
  }
}

/** Builders for update objects shaped like Telegram's (Bot API `Update` / `Message`). */
export class TelegramUpdates {
  constructor(private readonly api: FakeTelegramApi) {}

  private base(chat: TelegramChat, from: TelegramUser, extra: Record<string, unknown>): Record<string, unknown> {
    return { message_id: this.api.messageId(), date: Math.floor(Date.now() / 1000), chat, from, ...extra };
  }

  /** A text message; a leading `/command` and every `@username` get the entities Telegram adds. */
  text(chat: TelegramChat, from: TelegramUser, text: string, extra: Record<string, unknown> = {}) {
    const entities: Array<{ type: string; offset: number; length: number }> = [];
    const command = /^\/[A-Za-z0-9_]+(@[A-Za-z0-9_]+)?/.exec(text);
    if (command) entities.push({ type: "bot_command", offset: 0, length: command[0].length });
    for (const m of text.matchAll(/@[A-Za-z0-9_]{5,}/g)) if (!(command && m.index! < command[0].length)) entities.push({ type: "mention", offset: m.index!, length: m[0].length });
    return this.api.push({ message: this.base(chat, from, { text, ...(entities.length ? { entities } : {}), ...extra }) });
  }

  photo(chat: TelegramChat, from: TelegramUser, fileId: string, caption?: string) {
    const sizes = [{ file_id: `${fileId}-small`, file_unique_id: `${fileId}-s`, width: 90, height: 90 }, { file_id: fileId, file_unique_id: `${fileId}-l`, width: 1280, height: 960 }];
    return this.api.push({ message: this.base(chat, from, { photo: sizes, ...(caption ? { caption } : {}) }) });
  }

  document(chat: TelegramChat, from: TelegramUser, fileId: string, doc: { file_name: string; mime_type: string; file_size: number }, caption?: string) {
    return this.api.push({ message: this.base(chat, from, { document: { file_id: fileId, file_unique_id: `${fileId}-u`, ...doc }, ...(caption ? { caption } : {}) }) });
  }

  edited(chat: TelegramChat, from: TelegramUser, messageId: number, text: string) {
    return this.api.push({ edited_message: { message_id: messageId, date: Math.floor(Date.now() / 1000), edit_date: Math.floor(Date.now() / 1000), chat, from, text } });
  }

  /** The bot added to a group: a service message with `new_chat_members`, and `my_chat_member`. */
  botAdded(chat: TelegramChat, by: TelegramUser) {
    this.api.push({ my_chat_member: { chat, from: by, date: Math.floor(Date.now() / 1000), old_chat_member: { status: "left", user: this.api.botInfo }, new_chat_member: { status: "member", user: this.api.botInfo } } });
    return this.api.push({ message: this.base(chat, by, { new_chat_members: [this.api.botInfo] }) });
  }

  reaction(chat: TelegramChat, user: TelegramUser, messageId: number, emoji: string) {
    return this.api.push({ message_reaction: { chat, message_id: messageId, user, date: Math.floor(Date.now() / 1000), old_reaction: [], new_reaction: [{ type: "emoji", emoji }] } });
  }
}
