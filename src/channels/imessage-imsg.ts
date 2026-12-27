import { IMESSAGE_SETUP_URL } from "../docs-links.js";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute } from "node:path";
import type { AdmissionPredicate, Channel, GroupMessage, GroupPart, OwnerNotify, IncomingMessage, OutgoingMessage, SendResult, MessageHandler, CommandHandler, MessageReaction, RecentChatMessage, SendVoiceOptions, StopTyping } from "./types.js";
import { AttachmentUnreadableError, GROUP_MAX_PARTS, PartialSendError, VoiceNotWantedError, isNothingSent, markNothingSent, markPartsSent } from "./types.js";
import { RecentMessageRing } from "./recent-messages.js";
import { formatFileMarker } from "./fileStore.js";
import { isAudioAttachment, voiceTranscriptMarkers, type VoiceTranscriber } from "../voice/inbound.js";
import { log } from "../logger.js";
import { splitText, formatReactionMarker, formatReplyContextMarker, isSatelliteService, SATELLITE_MARKER } from "./text-utils.js";
import { MessageGuidDedupeStore } from "./imessage-dedupe.js";
import { ChatDbServiceLookup, ChatDbUnreadableError, type ServiceLookup } from "./imsg-satellite.js";
import { isStickerStagingRefusal, stickerStagingDiagnosis } from "./imsg-sticker-staging.js";
import { isImessageGroupGuid, normalizeImessageHandle } from "../sessions/keys.js";
import type { ImsgChannelConfig } from "./imsg-channel-config.js";
import { ImsgAttachmentIntake, type LoadedAttachments } from "./imsg-inbound-attachments.js";
import { DEFAULT_CHAT_DB_PATH, DELIVERY_OUTCOME_UNKNOWN, ImsgRpcClient, ImsgRpcResponseError } from "./imsg-rpc.js";
import { errorMessage } from "../error-text.js";
import { ATTACHMENT_SEND, OwnAddressWatch, SelfEchoGuard, destinationOfMessage, recentReceivingAddresses } from "./imsg-self-echo.js";
import { loadNodeSqlite } from "../db/sqlite.js";
import { startTypingLoop } from "./typing-loop.js";
import { DEFAULT_INBOUND_WATCHDOG_INTERVAL_MS, ImsgInboundWatchdog, newestInboundRowAfter, newestRowId } from "./imsg-inbound-watchdog.js";
import { composeInboundText, isImessageService, parseWatchRowCommand, readWatchRowFields, withoutAttachmentPlaceholders, type ImsgWatchRowFields, type WatchRowCommand } from "./imsg-watch-row.js";
import { realPathOf, replyFiles, shelfLinksFor, type ReplyFiles, type ShelfAttachment, type ShelfLinkOptions, type ShelfLinkPlan } from "./shelf-links.js";

const TEXT_CHUNK_LIMIT = 4000;
/** Longer than a plain request (imsg stages files and waits for the sent row), but inside the block's 60 s delivery budget. */
const MULTIPART_TIMEOUT_MS = 40_000;

/**
 * imsg takes either `chat_guid` (what inbound events carry and sessions are
 * keyed by) or, for the plain `send` only, `to` (a bare handle). Every bridge op
 * takes only a GUID, so a handle must be resolved to a known one or the op
 * degraded. A handle has none of the GUID's `;` separators.
 */
function isImsgChatGuid(chatId: string): boolean {
  return chatId.includes(";");
}

/** Exactly one http(s) URL: the only shape for a rich link preview (send.rich's url mode carries no text). */
function isBareHttpUrl(part: string): boolean {
  const trimmed = part.trim();
  return /^https?:\/\/\S+$/i.test(trimmed);
}

/**
 * iMessage over one long-lived `imsg rpc` child (JSON-RPC 2.0, NDJSON on
 * stdio): `watch.subscribe` notifications in; `send` (AppleScript) and the
 * IMCore bridge ops (`send.rich`, `send.attachment`, `send.sticker`,
 * `send.multipart`, tapback, typing, edit, unsend, rename) out. Chat ids are
 * chat.db GUIDs verbatim: never normalize them, the session key is derived
 * from the string. Edit is gated on the bridge selector probe (macOS 26
 * removed both edit selectors).
 *
 * A bridge send falls back to a plain one only on a definite refusal (an RPC
 * error response proves nothing was sent); a timeout or a dead child may have
 * sent it, so it propagates: a missing message beats a duplicate.
 */
export class ImsgChannel implements Channel {
  readonly name = "imessage";
  /** A thrown hand-off replays the row from the committed cursor (recoverFromGap). */
  readonly redeliversUnacknowledged = true;
  /** Every group text is `isMentioned` (`watchRowMessage`): iMessage has no mentions. */
  readonly everyGroupTextAddressed = true;
  private handlers: MessageHandler[] = [];
  private commandHandlers: CommandHandler[] = [];
  private messageGuidDedupe: MessageGuidDedupeStore;
  private readonly serviceLookup: ServiceLookup;

  // Newest first, inbound and Tomo's own rows, so reply context and substring targeting need no RPC.
  private readonly recent = new RecentMessageRing();

  private readonly intake: ImsgAttachmentIntake;
  private readonly transcribeVoice: VoiceTranscriber | undefined;
  private readonly shelfLinks: ShelfLinkOptions | undefined;
  private readonly voiceAbort = new AbortController();
  private readonly rpc: ImsgRpcClient;
  /** Tomo's own words coming back as messages (an account that also holds the owner's address). */
  private readonly selfEcho: SelfEchoGuard;
  private readonly ownAddressWatch: OwnAddressWatch;
  private readonly chatDbPath: string;
  private readonly openChatDb: NonNullable<ImsgChannelConfig["openChatDb"]>;
  private fromOtherDevice = { count: 0, loggedAt: 0 };
  private readonly checkOwnerAddresses: boolean;
  private readonly inboundWatchdog: ImsgInboundWatchdog;

  constructor(config: ImsgChannelConfig = {}) {
    this.messageGuidDedupe = new MessageGuidDedupeStore(config.dedupeStorePath ?? null);
    const ownerHandles = config.ownerHandles ?? (() => []);
    this.checkOwnerAddresses = config.ownerHandles !== undefined;
    this.ownAddressWatch = new OwnAddressWatch({ ownerHandles, statePath: config.checksStatePath ?? null });
    this.chatDbPath = config.dbPath ?? DEFAULT_CHAT_DB_PATH;
    this.openChatDb = config.openChatDb ?? ((path) => {
      const { DatabaseSync } = loadNodeSqlite() as unknown as { DatabaseSync: new (p: string, o: { readOnly: boolean }) => ReturnType<NonNullable<ImsgChannelConfig["openChatDb"]>> };
      return new DatabaseSync(path, { readOnly: true });
    });
    this.selfEcho = new SelfEchoGuard({
      ownerHandles,
      lookupDestination: (guid) => {
        const address = this.withChatDb((db) => destinationOfMessage(db, guid)) ?? null;
        if (address) this.ownAddressWatch.noteReceivedAt(address);
        return address;
      },
      onDrop: () => this.ownAddressWatch.noteEchoIgnored(),
    });
    this.serviceLookup = config.serviceLookup ?? new ChatDbServiceLookup(config.dbPath ?? DEFAULT_CHAT_DB_PATH);
    this.transcribeVoice = config.transcribeVoice;
    this.shelfLinks = config.shelfLinks;
    this.intake = new ImsgAttachmentIntake(config, {
      handlers: this.handlers,
      isStopping: () => this.rpc.isStopping,
      appendToWatchChain: (build) => this.rpc.appendToWatchChain(build),
    });
    // Loads the persisted watch cursor.
    this.rpc = new ImsgRpcClient(config, {
      onWatchMessage: (data, generation) => this.handleWatchMessage(data, generation),
      onLaneRestartsExhausted: ({ restarts, windowMs }) => this.reportLaneRestartsExhausted(restarts, windowMs),
      newestRowId: () => this.withChatDb((db) => newestRowId(db)),
    });
    this.inboundWatchdog = new ImsgInboundWatchdog({
      isStopping: () => this.rpc.isStopping,
      committedRowId: () => this.rpc.committedRowId,
      rowInHandling: () => this.rpc.rowInHandling,
      newestInboundRowAfter: (rowId) => this.withChatDb((db) => newestInboundRowAfter(db, rowId)),
      resubscribe: (reason) => this.rpc.resubscribe(reason),
    }, config.inboundWatchdogIntervalMs ?? DEFAULT_INBOUND_WATCHDOG_INTERVAL_MS);
  }

  /** See {@link ImsgRpcClient.isEditSupported}. */
  isEditSupported(): boolean {
    return this.rpc.isEditSupported();
  }

  /** Deferred-attachment watches still armed (see ImsgAttachmentIntake). */
  get pendingDeferredAttachmentWatches(): number {
    return this.intake.pendingDeferredAttachmentWatches;
  }

  private observeOwn?: (chatId: string, id: string, text: string | null) => void;
  onOwnMessageObserved(handler: (chatId: string, id: string, text: string | null) => void): void {
    this.observeOwn = handler;
  }

  onMessage(handler: MessageHandler): void {
    this.handlers.push(handler);
  }

  /** Set by the Agent (onAdmission). Absent = every chat is admitted. */
  private admissionPredicate: AdmissionPredicate | undefined;

  onAdmission(predicate: AdmissionPredicate): void {
    this.admissionPredicate = predicate;
  }

  /** Set by the Agent (onOwnerNotice). Absent = the fault is only logged. */
  private ownerNotify: OwnerNotify | undefined;

  onOwnerNotice(notify: OwnerNotify): void {
    this.ownerNotify = notify;
  }

  /** The owner's DM may be on this same channel, so the notice itself may be refused: logged. */
  private reportLaneRestartsExhausted(restarts: number, windowMs: number): void {
    const notify = this.ownerNotify;
    if (!notify) return;
    void notify({ kind: "imsgLaneBlocked", restarts, windowMs }).then((delivered) => {
      if (!delivered) log.warn("imsg lane-blocked owner notice was not delivered");
    }, (err: unknown) => {
      log.warn({ err }, "imsg lane-blocked owner notice failed");
    });
  }

  /** Whether the owner has been told of this chat.db outage (once per outage, not per row). */
  private chatDbOutageTold = false;

  /** Told once by whatever reaches the owner; the next row tries again. */
  private noteChatDbOutage(): void {
    if (this.chatDbOutageTold || !this.serviceLookup.isUnreadable()) return;
    const notify = this.ownerNotify;
    if (!notify) return;
    this.chatDbOutageTold = true;
    void notify({ kind: "imsgChatDbUnreadable" }).then((delivered) => {
      if (delivered) return;
      log.warn("imsg chat.db-unreadable owner notice was not delivered");
      this.chatDbOutageTold = false;
    }, (err: unknown) => {
      log.warn({ err }, "imsg chat.db-unreadable owner notice failed");
      this.chatDbOutageTold = false;
    });
  }

  private async reportSkippedRow(data: Record<string, unknown>): Promise<boolean> {
    // Read defensively: whatever is odd about this row may be why it fails.
    const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
    const at = Date.parse(text(data.created_at) ?? "");
    const notice = {
      kind: "imsgMessageSkipped" as const,
      sender: text(data.sender_name) ?? text(data.sender) ?? "?",
      at: Number.isFinite(at) ? at : Date.now(),
    };
    if (!this.ownerNotify) return true;
    try {
      if (await this.ownerNotify(notice)) return true;
      log.error({ guid: data.guid }, "imsg skipped-message owner notice was neither delivered nor kept");
    } catch (err) {
      log.error({ err, guid: data.guid }, "imsg skipped-message owner notice failed");
    }
    return false;
  }

  /** Fails closed: a predicate that throws leaves admission unknown, and an
   *  unknown chat gets nothing spent on it (the agent still decides). */
  private isAdmitted(chatGuid: string): boolean {
    if (!this.admissionPredicate) return true;
    try {
      return this.admissionPredicate(chatGuid);
    } catch (err) {
      log.warn({ err }, "imsg admission check failed; skipping attachments and read receipt");
      return false;
    }
  }

  onCommand(handler: CommandHandler): void {
    this.commandHandlers.push(handler);
  }

  async start(): Promise<void> {
    log.info("iMessage channel (imsg) starting");

    await this.rpc.start();
    if (this.checkOwnerAddresses) this.checkRecentReceivingAddresses();
    this.inboundWatchdog.start();

    log.info("iMessage channel (imsg) ready");
  }

  /** At start: did this Mac receive anything at one of the owner's own addresses in the last day? Read-only. */
  private checkRecentReceivingAddresses(): void {
    // A day: long enough to catch a setup that is wrong now, short enough
    // that one fixed yesterday stops being reported.
    const seen = this.withChatDb((db) => recentReceivingAddresses(db, Date.now() - 24 * 3_600_000)) ?? [];
    for (const { address, at } of seen) this.ownAddressWatch.noteReceivedAt(address, at);
  }

  /** Read the quoted row, not the reply. Don't cache: the parent can be edited between replies.
   * Compare in SQLite since Apple's nanosecond timestamps can exceed JS safe integers. */
  private quotedEditStatus(guid: string): boolean | undefined {
    return this.withChatDb((db) => {
      const row = db.prepare("SELECT (COALESCE(date_edited, 0) != 0) AS edited FROM message WHERE guid = ? LIMIT 1").get(guid);
      return row?.edited === 0 ? false : row?.edited === 1 ? true : undefined;
    });
  }

  /** One read-only use of chat.db; undefined when it cannot be opened. */
  private withChatDb<T>(read: (db: ReturnType<typeof this.openChatDb>) => T): T | undefined {
    let db: ReturnType<typeof this.openChatDb> | undefined;
    try {
      db = this.openChatDb(this.chatDbPath);
      return read(db);
    } catch (err) {
      log.debug({ err }, "iMessage: could not read chat.db");
      return undefined;
    } finally {
      try { db?.close(); } catch { /* read-only */ }
    }
  }

  /**
   * Phase 1, synchronous and I/O-free so the whole fleet closes in one tick.
   * Does not bump `watchGeneration`: a row mid-parse has no replay behind it
   * and would be dropped for good. The child stays alive for outbound sends
   * while the agent drains.
   */
  closeIngestion(): void {
    log.info("iMessage channel (imsg): closing ingestion");
    this.rpc.closeIngestion();
    // A voice message mid-transcription goes on with its file notice only.
    this.voiceAbort.abort();
    this.inboundWatchdog.stop();
    this.intake.cancelDeferredAttachmentWatches();
  }

  /**
   * Phase 2: every notified row runs on `watchChain`, so awaiting it awaits
   * the rows mid-parse when ingestion closed (`stopping` refuses later ones).
   * Deferred-attachment checks run off the chain and bail once `stopping` is
   * set, so they are awaited first.
   */
  async quiesce(): Promise<void> {
    await this.intake.settleDeferredChecks();
    await this.rpc.watchChainTail;
  }

  /** Phase 3: slow and fallible; run only after everything durable is written, and bounded. */
  async teardown(): Promise<void> {
    log.info("iMessage channel (imsg) stopping");
    await this.rpc.beginTeardown();
    this.intake.cancelDeferredAttachmentWatches();
    // A check still running may be about to read chat.db; let it finish
    // before the lookup is closed under it.
    await this.intake.settleDeferredChecks();
    this.rpc.killChild();
    this.serviceLookup.close();
    this.intake.attachmentLookup.close();
  }

  /** Full shutdown for a standalone caller. `Agent.stop()` drives the phases itself. */
  async stop(): Promise<void> {
    this.closeIngestion();
    await this.quiesce();
    await this.teardown();
  }

  async send(message: OutgoingMessage): Promise<SendResult | void> {
    const files = replyFiles(message);
    const own = message.photo ? realPathOf(message.photo) : undefined;
    const carried = own ? [own] : [];
    const shelf = shelfLinksFor(this.shelfLinks, message, (path) => path === own || files.has(path));
    if (!shelf) return await files.sending(carried, () => this.sendNow(message));
    try {
      const result = await files.sending(carried, () => this.sendNow({ ...message, text: shelf.text }));
      await this.sendShelfFiles(message.chatId, shelf.files, files);
      return result;
    } finally {
      shelf.cleanup();
    }
  }

  /** After the words, each on its own: the message is out, so a file that fails is only logged (the words name it). */
  private async sendShelfFiles(chatId: string, shelfFiles: readonly ShelfAttachment[], files: ReplyFiles): Promise<void> {
    for (const file of shelfFiles) {
      try {
        await files.sending([file.realPath], () => this.sendNow({ chatId, text: "", photo: file.path }), true);
      } catch (err) {
        log.warn({ err, chatId }, "Could not send a Shelf file after its message");
      }
    }
  }

  private async sendNow(message: OutgoingMessage): Promise<SendResult | void> {
    // For the self-echo fallback (see SelfEchoGuard.noteOutgoing).
    const words = message.text ? splitText(message.text, TEXT_CHUNK_LIMIT) : [];
    if (message.photo) words.push(message.text ?? "");
    if (message.photo || message.sticker) words.push(ATTACHMENT_SEND);
    const sent = words.map((w) => this.selfEcho.noteOutgoing(w));
    let wentOut = true;
    try {
      return await this.sendMessage(message);
    } catch (err) {
      // Only a refusal before anything went out proves no echo is coming.
      wentOut = !isNothingSent(err) && !(err instanceof AttachmentUnreadableError);
      throw err;
    } finally {
      for (const done of sent) done(wentOut);
    }
  }

  private async sendMessage(message: OutgoingMessage): Promise<SendResult | void> {
    if (message.sticker) {
      await this.sendSticker(message.chatId, message.sticker);
      // `send.sticker` rejects `reply_to`; the drop is reported, since the
      // caller threads exactly one message per turn.
      return message.replyTo ? { threaded: false } : undefined;
    }

    if (message.photo) {
      return await this.sendAttachment(message.chatId, message.photo, message.text, message.replyTo);
    }

    const text = message.text;
    // Nothing to ship: an empty text send cannot carry the target either, so
    // report the drop rather than let the caller retire it on a no-op.
    if (!text) return message.replyTo ? { threaded: false } : undefined;

    // A bare handle takes only the plain `send`; resolved to a known GUID, rich sends still work.
    const chatGuid = this.resolveChatGuid(message.chatId);
    const bridgeAddressable = chatGuid !== null;
    const chatId = chatGuid ?? message.chatId;
    if (!bridgeAddressable && (message.replyTo || message.effect)) {
      log.info(
        { chatId: message.chatId },
        "imsg target is a bare handle with no known chat GUID; sending plain (reply target/effect dropped)",
      );
    }

    // Only a `send.rich` that carried `reply_to` threads; every other route ends on the plain `send`.
    let threaded = false;
    /** Provider GUIDs of the parts that went out, where imsg returned one. */
    const ids: string[] = [];
    const chunks = splitText(text, TEXT_CHUNK_LIMIT);
    // Parts of this text already on the phone, so a failure can say whether
    // anything went out (markNothingSent) or how much (markPartsSent).
    let sentParts = 0;
    // Only the first chunk carries the reply or effect: continuations read as one message.
    const richParams = richSendParams(message);
    try {
      for (const [i, chunk] of chunks.entries()) {
        const part = await this.sendPart(chatId, chunk, i === 0 ? richParams : null, bridgeAddressable);
        sentParts++;
        if (part.guid) ids.push(part.guid);
        if (part.threaded) threaded = true;
      }
    } catch (err) {
      // Only an RPC error response proves the failing call sent nothing; with
      // no earlier part out either, the whole send put nothing on the wire.
      if (sentParts === 0 && err instanceof ImsgRpcResponseError) markNothingSent(err);
      else if (sentParts > 0) markPartsSent(err, sentParts, chunks.length);
      throw err;
    }
    // Shipped plain, the reply target did not go with it; reporting success
    // would retire a target that never reached a bubble.
    const unthreaded = message.replyTo && !threaded;
    if (!unthreaded && ids.length === 0) return undefined;
    return { ...(unthreaded ? { threaded: false } : {}), ...(ids.length > 0 ? { messageIds: ids } : {}) };
  }

  /**
   * One part of a text, by the richest route the bridge and target allow; a
   * definite refusal of a rich route falls back to the plain `send`, which
   * carries neither the reply nor the effect.
   */
  private async sendPart(chatId: string, chunk: string, rich: RichSendParams | null, bridgeAddressable: boolean): Promise<SentPart> {
    if (rich && this.rpc.currentCapabilities.advancedFeatures && bridgeAddressable) {
      try {
        const result = await this.rpc.request("send.rich", { chat_guid: chatId, text: chunk, ...rich, part_index: 0 });
        this.recordOwnSend(chatId, result, chunk);
        return { guid: typeof result.guid === "string" ? result.guid : "", threaded: rich.reply_to !== undefined };
      } catch (err) {
        // A definite refusal only (see the class comment).
        if (!(err instanceof ImsgRpcResponseError)) throw err;
        log.warn({ err, chatId }, "imsg rich send refused; falling back to plain send");
      }
    } else if (rich && bridgeAddressable) {
      // Bridge down per the snapshot: plain (the effect is dropped), with a
      // rate-limited re-probe for the next send.
      this.rpc.maybeReprobeCapabilities();
    } else if (isBareHttpUrl(chunk) && bridgeAddressable) {
      // A lone URL goes as a rich link preview when the bridge supports it;
      // url mode takes no other params, hence a separate branch.
      if (this.richLinksSupported()) {
        const guid = await this.trySendRichLink(chatId, chunk.trim());
        if (guid !== false) return { guid, threaded: false };
      } else {
        // Missing rich-link selectors heal with a Messages relaunch on a newer bridge: hence evenIfBridged.
        this.rpc.maybeReprobeCapabilities({ evenIfBridged: true });
        log.info(
          { chatId, ...this.rpc.capabilityGateDiagnosis(null, ["urlPreviewMessage", "sendRichLinkAction"]) },
          "imsg rich link preview unavailable; sending the URL as plain text",
        );
      }
    }
    const result = await this.rpc.request("send", {
      ...this.imsgTarget(chatId),
      text: chunk,
    });
    this.recordOwnSend(chatId, result, chunk);
    return { guid: typeof result.guid === "string" ? result.guid : "", threaded: false };
  }

  /** Both rich-link selectors (imsg 0.13+) must be on the live bridge; this cached gate saves a doomed roundtrip per URL. */
  private richLinksSupported(): boolean {
    return this.rpc.currentCapabilities.advancedFeatures
      && this.rpc.currentCapabilities.selectors.urlPreviewMessage === true
      && this.rpc.currentCapabilities.selectors.sendRichLinkAction === true;
  }

  /**
   * An error response means nothing was sent (imsg degrades a failed metadata
   * fetch itself), so a plain send of the URL is safe; ambiguous failures
   * propagate. The sent GUID ("" when none), or false when refused.
   */
  private async trySendRichLink(chatId: string, url: string): Promise<string | false> {
    try {
      const result = await this.rpc.request("send.rich", { chat_guid: chatId, url });
      this.recordOwnSend(chatId, result, url);
      return typeof result.guid === "string" ? result.guid : "";
    } catch (err) {
      if (!(err instanceof ImsgRpcResponseError)) throw err;
      log.warn({ err, chatId }, "imsg rich link send refused; falling back to plain text send");
      return false;
    }
  }

  forgetMessage(chatId: string, messageId: string): void {
    this.recent.forget(chatId, messageId);
  }

  recentMessages(chatId: string): RecentChatMessage[] {
    // Own sends to a bare handle are recorded under the handle itself (no
    // GUID was known to key them by), so look for an exact ring first.
    const exact = this.recent.messages(chatId);
    if (exact) return exact;
    const guid = this.resolveChatGuid(chatId);
    return guid ? this.recent.messages(guid) ?? [] : [];
  }

  /** The target when already a GUID, else a seen DM conversation with that handle. Null: only the plain `send` can reach it. */
  private resolveChatGuid(chatId: string): string | null {
    if (isImsgChatGuid(chatId)) return chatId;
    const want = this.normalizeAddress(chatId);
    for (const key of this.recent.chatIds()) {
      const parts = key.split(";");
      if (parts.length < 3 || parts[1] === "+") continue; // groups are GUID-addressed
      if (this.normalizeAddress(parts.slice(2).join(";")) === want) return key;
    }
    return null;
  }

  /** The `send` RPC's target params for a GUID or a bare handle (see isImsgChatGuid). */
  private imsgTarget(chatId: string): { chat_guid: string } | { to: string } {
    return isImsgChatGuid(chatId) ? { chat_guid: chatId } : { to: chatId };
  }

  /** No bridge method accepts `to`, so a handle with no seen conversation is refused. */
  private requireChatGuid(chatId: string, op: string): string {
    const guid = this.resolveChatGuid(chatId);
    if (guid) return guid;
    throw new Error(
      `iMessage ${op} needs an existing conversation: "${chatId}" is a bare handle and no chat with it `
      + "has been seen yet. It becomes addressable once a message is exchanged with that contact.",
    );
  }

  /**
   * Without the bridge these RPCs are accepted and then block until timeout,
   * so refuse at once. A cached "no bridge" is re-checked first, so a working
   * bridge is never refused on stale information.
   */
  private async requireBridge(action: string): Promise<void> {
    const { available, known } = await this.rpc.confirmBridge();
    if (available) return;
    throw new Error(
      known
        ? `iMessage ${action} needs the optional imsg bridge (\`imsg launch\`, which requires SIP to be off), `
          + "and it isn't running on this Mac. Plain messages still work."
        : `iMessage ${action} needs the imsg bridge, and its status can't be read right now `
          + "(`imsg status --json` is failing). Plain messages still work.",
    );
  }

  async setChatTitle(chatId: string, title: string): Promise<void> {
    const chatGuid = this.requireChatGuid(chatId, "rename");
    await this.requireBridge("group rename");
    await this.rpc.request("group.rename", { chat_guid: chatGuid, name: title });
  }

  async reactToMessage(chatId: string, messageId: string, reaction: MessageReaction, remove = false): Promise<void> {
    // `kind` maps 1:1 from MessageReaction; the shipped binary ignores the `reaction` alias and sends 👍.
    const chatGuid = this.requireChatGuid(chatId, "tapback");
    await this.requireBridge("tapback");
    await this.rpc.request("tapback", {
      chat_guid: chatGuid,
      message_guid: messageId,
      kind: reaction,
      remove,
      part_index: 0,
    });
  }

  async editMessage(chatId: string, messageId: string, text: string): Promise<void> {
    if (!text.trim()) throw new Error("Edited message text cannot be empty");
    // macOS 26 removed both legacy edit selectors, and calling message.edit
    // blindly can crash Messages.app: only with a confirmed selector.
    if (!this.isEditSupported()) {
      // A no-op unless the bridge itself is down: a missing edit selector with
      // a live bridge is an OS limit no re-probe can change.
      this.rpc.maybeReprobeCapabilities();
      log.warn(
        { chatId, messageId, ...this.rpc.capabilityGateDiagnosis("message.edit", ["editMessageItem", "editMessage", "editMessageItemTranslation"]) },
        "imsg message edit refused by capability gate",
      );
      throw new Error(
        "iMessage message editing is unsupported on this macOS: the IMCore edit selectors "
        + "(editMessageItem/editMessage) are unavailable per the imsg bridge probe. "
        + "Send a correction message instead.",
      );
    }
    await this.rpc.request("message.edit", {
      chat_guid: this.requireChatGuid(chatId, "edit"),
      message_guid: messageId,
      text,
      // Shown as a follow-up bubble on recipients too old to render edits.
      backwards_compatibility_message: `Edited to: ${text}`,
      part_index: 0,
    });
    // Keep substring targeting working against what's actually on screen.
    // Message GUIDs are globally unique, so scanning rings needs no chat key.
    const entry = this.recent.findAnywhere(messageId);
    if (entry) entry.text = text;
  }

  async unsendMessage(chatId: string, messageId: string): Promise<void> {
    // Apple allows unsend within 2 minutes; recipients see a notice.
    const chatGuid = this.requireChatGuid(chatId, "unsend");
    await this.requireBridge("unsend");
    await this.rpc.request("message.unsend", {
      chat_guid: chatGuid,
      message_guid: messageId,
      part_index: 0,
    });
    this.recent.forgetAnywhere(messageId);
  }

  startTyping(chatId: string): StopTyping {
    // Every tick would error without the bridge: a no-op, after a rate-limited re-probe.
    if (!this.rpc.currentCapabilities.typingIndicators) {
      this.rpc.maybeReprobeCapabilities();
      return () => {};
    }
    // The `typing` RPC takes only a chat selector; a bare handle with no
    // conversation seen yet has none, so the indicator degrades to a no-op.
    const typingGuid = this.resolveChatGuid(chatId);
    if (!typingGuid) {
      log.debug({ chatId }, "imsg typing skipped: bare handle with no known chat GUID");
      return () => {};
    }
    chatId = typingGuid;

    const setTypingState = async (typing: boolean) => {
      await this.rpc.request("typing", { chat_guid: chatId, typing }, 5_000);
    };

    const MAX_ERRORS = 5;
    const loop = startTypingLoop({
      tick: () => setTypingState(true),
      // Persistence is undocumented, so refresh; each tick is a local IMCore call.
      intervalMs: 10_000,
      ttlMs: 2 * 60 * 1000,
      maxErrors: MAX_ERRORS,
      onGiveUp: () => log.warn({ chatId }, "imsg typing suspended after %d consecutive errors", MAX_ERRORS),
      // The bridge indicator has no known decay, so it is always stopped
      // explicitly (after any in-flight "on").
      onStop: async () => {
        try {
          await setTypingState(false);
        } catch (err) {
          log.debug({ err, chatId }, "Failed to clear imsg typing indicator");
        }
      },
    });

    return loop.stop;
  }

  // --- Inbound watch messages ---

  private async handleWatchMessage(data: Record<string, unknown>, generation: number): Promise<void> {
    const rowId = typeof data.id === "number" ? data.id : 0;

    // Refused before it starts: the cursor never advanced, so it replays in the
    // next process. A row already inside processWatchRow finishes (the agent
    // awaits `quiesce()`); abandoned mid-flight it could be lost.
    if (this.rpc.isStopping) {
      log.info({ rowId }, "imsg row refused: channel stopped (cursor left un-advanced, row replays on restart)");
      return;
    }

    try {
      await this.processWatchRow(data, rowId, generation);
    } catch (err) {
      // The child restarted and replayed this row past the cursor before this
      // handling failed: stale, and flooring on it would resubscribe past the row.
      if (generation !== this.rpc.generation) {
        log.debug({ err, rowId, generation, current: this.rpc.generation }, "imsg stale-generation row failure ignored");
        return;
      }
      // Any failure halts, floors and resubscribes, so no later row advances
      // past it; a row that keeps failing is skipped and the owner told.
      if (this.rpc.rowGivenUp(rowId, err)) {
        const told = await this.reportSkippedRow(data);
        // A restart replays the row meanwhile: that replay decides.
        if (this.rpc.isStaleGeneration(generation, rowId)) return;
        if (told) {
          log.error({ err, rowId, guid: data.guid, chatGuid: data.chat_guid }, "imsg row keeps failing; skipped so later messages get through");
          this.rpc.advanceCursor(rowId);
          return;
        }
        // Nobody could be told (nothing sends, nothing saves): not skipped, tried again.
      }
      this.rpc.recoverFromGap(rowId, err);
    }
  }

  private async processWatchRow(data: Record<string, unknown>, rowId: number, generation: number): Promise<void> {
    // At-least-once: the cursor and GUID dedupe advance only after the row is
    // fully handled, so a crash replays it and the dedupe makes the replay
    // harmless. A throw goes to recoverFromGap. While this row awaits, the
    // child can restart and replay it; the replay is then authoritative, so
    // `generation` is re-checked after every await before a side effect.
    const row = readWatchRowFields(data);
    const { chatGuid, guid, text, isFromMe, senderName, timestampMs, isGroup } = row;
    if (!chatGuid) {
      // Malformed/unjoined row: nothing to dispatch, deterministic on replay.
      this.rpc.advanceCursor(rowId);
      return;
    }

    // Before ring recording, so a reaction never pollutes substring targeting.
    // Ambient: best-effort, and the cursor always advances.
    if (data.is_reaction === true) {
      await this.handleInboundReaction(data, row);
      if (this.rpc.isStaleGeneration(generation, rowId)) return;
      this.rpc.advanceCursor(rowId);
      return;
    }

    // See `recent`. GUID-deduped and in memory only, so safe before dispatch.
    if (guid && text.trim()) {
      this.recent.record(chatGuid, {
        id: guid,
        text,
        ...(isFromMe ? {} : { senderName }),
        timestamp: timestampMs,
        fromMe: isFromMe,
      });
    }

    // Skip own rows (imsg emits is_from_me rows on the watch stream, debounced
    // 500ms server-side so send follow-ups settle).
    if (isFromMe) {
      if (guid) this.observeOwn?.(chatGuid, guid, text);
      this.noteFromMeRow(row);
      this.rpc.advanceCursor(rowId);
      return;
    }

    const verdict = this.newRowVerdict(row);
    if ("drop" in verdict) {
      this.dropRow(row, rowId, verdict.drop);
      return;
    }
    const { origin } = verdict;

    const slashCommand = parseWatchRowCommand(text);
    if (slashCommand) {
      await this.runCommandRow(slashCommand, row, origin.senderId, rowId, generation);
      return;
    }

    // Admission is advisory here: a chat the agent will refuse gets no disk
    // copy, no read mark and no presence signal, but is still dispatched so the
    // agent makes and logs the custody decision.
    const admitted = this.isAdmitted(chatGuid);
    const rawAttachments = admitted && Array.isArray(data.attachments) ? data.attachments as Array<Record<string, unknown>> : [];
    const loaded = await this.loadRowAttachments(rawAttachments, chatGuid, isGroup);

    // Attachment loading may have blocked long enough for a restart + replay to
    // supersede this row. Bail before any side effect (read, dispatch, cursor).
    if (this.rpc.isStaleGeneration(generation, rowId)) return;
    this.markChatRead(chatGuid, admitted);

    // Decided before writing the markers, so "still downloading" is never
    // promised for a message that gets no follow-up.
    const { deferred } = loaded;
    const deferKey = guid || `row:${rowId}`;
    const deferPlan = deferred.length > 0 ? this.intake.planDeferredAttachmentWatch(deferKey, deferred.length) : "none";
    const message = this.watchRowMessage(data, row, origin, loaded, rawAttachments, deferPlan === "arm" || deferPlan === "active" ? deferred : []);
    // Ghost, poll and system rows must not become blank prompts.
    if (!message) {
      log.debug({ guid }, "Ignoring empty imsg message (no text or attachments)");
      this.rpc.advanceCursor(rowId);
      return;
    }

    // Final staleness gate before the delivery side effect.
    if (this.rpc.isStaleGeneration(generation, rowId)) return;

    // Awaited, so "dispatched" is real before the cursor commits.
    const accepted = await this.dispatch(message);

    // The agent refuses only once drained for shutdown: recording the GUID or
    // advancing the cursor would lose the row, so both are left and the next
    // process replays it. Nothing failed, so no recoverFromGap.
    if (!accepted) {
      log.warn(
        { rowId, guid },
        "imsg row refused by the agent (shutting down); cursor left un-advanced, row replays on restart",
      );
      return;
    }

    // Superseded during the hand-off: this delivery happened, but the replay
    // owns the cursor and the dedupe record (a duplicate, never a drop).
    if (this.rpc.isStaleGeneration(generation, rowId)) return;

    if (guid) this.messageGuidDedupe.record(guid);
    this.rpc.advanceCursor(rowId);

    // Only once committed: a refused or superseded row would leave a watch for a message the replay arms again.
    if (deferPlan === "arm") {
      this.intake.startDeferredAttachmentWatch(deferKey, deferred, rawAttachments, message, text);
    }
  }

  /** A command row: every command handler runs it, then it is committed, unless a replay owns it by then. */
  private async runCommandRow(slashCommand: WatchRowCommand, row: ImsgWatchRowFields, senderId: string | undefined, rowId: number, generation: number): Promise<void> {
    for (const handler of this.commandHandlers) {
      // A throw goes to recoverFromGap, so the command row replays rather than being skipped.
      await handler(slashCommand.command, row.chatGuid, row.senderName, slashCommand.args, senderId);
    }
    // If the child restarted while a handler ran, the replay owns this row:
    // recording it would dedupe the authoritative replay away.
    if (this.rpc.isStaleGeneration(generation, rowId)) return;
    if (row.guid) this.messageGuidDedupe.record(row.guid);
    this.rpc.advanceCursor(rowId);
  }

  /**
   * Whether a row someone else sent is a new message, and who it is from; or
   * why it is dropped: Tomo's own words coming back, a replay, or not over
   * iMessage. Changes no cursor and records no GUID (`dropRow` does).
   */
  private newRowVerdict(row: ImsgWatchRowFields): { origin: RowOrigin } | { drop: "self-echo" | "replay" | "not-imessage" } {
    // Received at one of the owner's own addresses: this Mac's account holds it.
    if (row.destination) this.ownAddressWatch.noteReceivedAt(row.destination);
    // Tomo's own words coming back (imsg-self-echo.ts): never a message, or
    // Tomo would answer itself without end.
    if (this.selfEcho.check(row)) return { drop: "self-echo" };
    // Second layer behind the rowid cursor (see MessageGuidDedupeStore). Only
    // a check here: the GUID is recorded after dispatch.
    if (row.guid && this.messageGuidDedupe.has(row.guid)) return { drop: "replay" };
    const origin = this.rowOrigin(row);
    return origin ? { origin } : { drop: "not-imessage" };
  }

  /** Passes a dropped row: the cursor advances, and its GUID is recorded unless it is already (a replay). */
  private dropRow(row: ImsgWatchRowFields, rowId: number, why: "self-echo" | "replay" | "not-imessage"): void {
    if (why === "replay") log.debug({ guid: row.guid }, "Dropping replayed imsg message (guid already seen)");
    else if (row.guid) this.messageGuidDedupe.record(row.guid);
    this.rpc.advanceCursor(rowId);
  }

  /**
   * The row's attachments, filed (`deferred`: still downloading; announced as
   * pending and re-checked after dispatch), and its audio transcribed on this
   * Mac, bounded per message; a failure leaves the file notice alone.
   */
  private async loadRowAttachments(rawAttachments: Array<Record<string, unknown>>, chatGuid: string, isGroup: boolean): Promise<RowAttachments> {
    const loaded = await this.intake.loadAttachments(rawAttachments, chatGuid, { isGroup });
    const voice = [...loaded.files, ...loaded.waitingFiles].some((file) => isAudioAttachment(file.mimeType, file.filename));
    const voiceMarker = voice ? await voiceTranscriptMarkers(loaded.files, this.transcribeVoice, { signal: this.voiceAbort.signal }) : "";
    return { ...loaded, voice, voiceMarker };
  }

  /** Best-effort, through the bridge's read-receipt path; never for a chat that will not be answered. */
  private markChatRead(chatGuid: string, admitted: boolean): void {
    if (!admitted) return;
    if (this.rpc.currentCapabilities.readReceipts) {
      this.rpc.request("read", { chat_guid: chatGuid }, 5_000).catch(() => {});
    } else {
      // A degraded snapshot may be stale: re-probe in the background,
      // rate-limited, off the inbound path.
      this.rpc.maybeReprobeCapabilities();
    }
  }

  /**
   * The message the agent gets for a row: its text with the markers for what
   * it carries ahead of it. Undefined when it says nothing (no text, no
   * attachment). `pending`: the deferred attachments a watch follows up on.
   */
  private watchRowMessage(data: Record<string, unknown>, row: ImsgWatchRowFields, origin: RowOrigin, loaded: RowAttachments,
    rawAttachments: Array<Record<string, unknown>>, pending: Array<Record<string, unknown>>): IncomingMessage | undefined {
    const { chatGuid, threadOriginatorGuid } = row;
    const text = withoutAttachmentPlaceholders(row.text);
    const { images, documents, oversized } = loaded;
    const { stickerMarker, imageMarker, docMarker } = this.intake.attachmentMarkers(rawAttachments.filter((a) => !oversized.includes(a)), images, documents, pending);
    // Path-only marker: unlike the image/document markers, this is the only
    // representation of the file the agent gets; no bytes are attached.
    const files = [...loaded.files, ...this.intake.waitingNotices(loaded.waitingFiles, pending.length > 0)];
    const fileMarker = formatFileMarker(files);

    // Only on real text: a satellite marker on an attachment-only or ghost row
    // says nothing.
    const satelliteMarker = text.trim() && isSatelliteService(origin.service) ? SATELLITE_MARKER : "";

    // Only thread_originator_guid marks a genuine Reply: reply_to_guid is set on
    // nearly every row (usually pointing at Tomo's last message). Without imsg's
    // reply_to_text the ring is tried before a quote-less marker. Only rows
    // with content are tagged, so a ghost row can't become a prompt.
    const hasContent = Boolean(text.trim()) || images.length > 0 || documents.length > 0 || files.length > 0;
    const replyMarker = threadOriginatorGuid && hasContent
      ? formatReplyContextMarker(
        (typeof data.reply_to_text === "string" && data.reply_to_text)
          || this.recent.find(chatGuid, threadOriginatorGuid)?.text,
      )
      : "";

    const composedText = composeInboundText(text, [satelliteMarker, replyMarker, stickerMarker, imageMarker, docMarker, fileMarker, loaded.voiceMarker]);
    // A placeholder alone is still a message: its attachment could not be read.
    if (!composedText.trim() && !row.text.trim() && images.length === 0 && documents.length === 0 && files.length === 0) return undefined;

    return {
      id: row.guid,
      // Verbatim, never normalized (see the class doc).
      chatId: chatGuid,
      senderName: row.senderName,
      senderId: origin.senderId,
      text: composedText || row.text,
      images: images.length > 0 ? images : undefined,
      documents: documents.length > 0 ? documents : undefined,
      timestamp: row.timestampMs,
      isGroup: row.isGroup,
      // iMessage has no @mention system: every group message counts as mentioned.
      isMentioned: row.isGroup,
      chatTitle: row.chatTitle,
      rawText: text,
      attachmentCount: rawAttachments.length,
      ...(loaded.voice ? { voice: true } : {}),
      ...(threadOriginatorGuid ? {
        replyToId: threadOriginatorGuid,
        // In a private chat too: a permission request there is answered by a reply.
        replyToEdited: this.quotedEditStatus(threadOriginatorGuid),
        // The marker and recent-message ring may be stale or abbreviated. Never use them as proof.
        ...(typeof data.reply_to_text === "string" ? { replyToText: data.reply_to_text } : {}),
      } : {}),
    };
  }

  /**
   * Resolves once the agent has queued the message (not when the turn ends),
   * the commit point for the at-least-once cursor. A rejection or a `false`
   * both leave the row to replay.
   */
  private async dispatch(message: IncomingMessage): Promise<boolean> {
    const accepted = await Promise.all(this.handlers.map((handler) => handler(message)));
    // Unanimity: the cursor moves only for a row every handler took custody of.
    return accepted.every(Boolean);
  }

  private async handleInboundReaction(
    data: Record<string, unknown>,
    row: ImsgWatchRowFields,
  ): Promise<void> {
    const { chatGuid } = row;
    // Only others' added tapbacks, deduped by reaction-row GUID. Recorded
    // before dispatch: a tapback lost to a crash is acceptable, unlike a message.
    if (row.isFromMe) return;
    if (data.is_reaction_add !== true) return;
    // Our own tapback coming back from the owner's own address (imsg-self-echo.ts).
    if (this.selfEcho.check({ ...row, text: "" })) return;
    let origin: RowOrigin | undefined;
    try {
      origin = this.rowOrigin(row);
    } catch (err) {
      // Unlike a message, a tapback is not replayed for this: it is dropped.
      log.debug({ err, guid: row.guid }, "Dropped an iMessage tapback whose service is unknown");
      return;
    }
    if (!origin) return;
    if (row.guid && this.messageGuidDedupe.checkAndRecord(row.guid)) return;

    const reactionType = typeof data.reaction_type === "string" ? data.reaction_type : "";
    const reactionEmoji = typeof data.reaction_emoji === "string" ? data.reaction_emoji : "";
    const reaction = reactionEmoji || reactionType;
    if (!reaction) return;

    const reactedToGuid = typeof data.reacted_to_guid === "string" ? data.reacted_to_guid : "";
    const original = reactedToGuid
      ? this.recent.find(chatGuid, reactedToGuid)?.text
      : undefined;

    const message: IncomingMessage = {
      id: row.guid,
      chatId: chatGuid,
      senderName: row.senderName,
      senderId: origin.senderId,
      text: formatReactionMarker(reaction, original),
      timestamp: row.timestampMs,
      isGroup: row.isGroup,
      isReaction: true,
      // Tapbacks are ambient signals, not summons: never mentioned, so group
      // sessions can stay silent without an explicit NO_REPLY.
      isMentioned: false,
      chatTitle: row.chatTitle,
      ...(reactedToGuid ? { reactedToId: reactedToGuid } : {}),
    };

    await Promise.all(this.handlers.map((handler) =>
      handler(message).catch((err) => log.error({ err }, "iMessage tapback handler failed"))));
  }

  /** Sent from this account on another device: skipped, but logged, since an owner texting Tomo that way is never answered. */
  private noteFromMeRow(row: ImsgWatchRowFields): void {
    if (row.isGroup || !row.text.trim() || this.selfEcho.sentRecently(row.text, row.timestampMs)) return;
    this.fromOtherDevice.count++;
    const now = Date.now();
    if (now - this.fromOtherDevice.loggedAt < 60 * 60_000) return;
    log.info({ skipped: this.fromOtherDevice.count },
      "iMessage: skipped messages sent from this Mac's own Messages account on another device. "
      + `If that was you texting Tomo, it can't answer: Tomo needs its own address (${IMESSAGE_SETUP_URL})`);
    this.fromOtherDevice = { count: 0, loggedAt: now };
  }

  /** Record an outbound send into the recent ring when the RPC returned a GUID. */
  private recordOwnSend(chatId: string, result: Record<string, unknown>, text: string): void {
    const guid = typeof result.guid === "string" ? result.guid : undefined;
    if (!guid || !text.trim()) return;
    this.recent.record(chatId, {
      id: guid,
      text,
      timestamp: Date.now(),
      fromMe: true,
    });
  }

  // --- Outbound attachments ---

  /**
   * A native Audio Message bubble via `send.attachment` with `audio: true`
   * (bridge, imsg 0.22+); otherwise, or on a refusal, an ordinary audio
   * attachment through the plain `send`.
   */
  async sendVoice(chatId: string, audioPath: string, options?: SendVoiceOptions): Promise<void> {
    if (!existsSync(audioPath)) throw new AttachmentUnreadableError(audioPath);
    const resolvedGuid = this.resolveChatGuid(chatId);
    const chatGuid = resolvedGuid ?? chatId;
    if (resolvedGuid && this.attachmentReplyToSupported()) {
      try {
        await this.rpc.request("send.attachment", { chat_guid: chatGuid, file: audioPath, audio: true });
        return;
      } catch (err) {
        // Only a definite refusal falls back: an ambiguous failure may have sent it.
        if (!(err instanceof ImsgRpcResponseError)) throw err;
        log.warn({ err, chatId: chatGuid }, "imsg refused the audio message; sending the voice reply as a plain audio attachment");
      }
    } else {
      this.rpc.maybeReprobeCapabilities();
      log.info({ chatId: chatGuid, ...this.rpc.capabilityGateDiagnosis("send.attachment", ["sendAttachment"]) },
        "imsg audio messages need the bridge; sending the voice reply as a plain audio attachment");
    }
    // The refused try took time: the reply may have been given up on meanwhile.
    if (options?.shouldSend && !options.shouldSend()) throw new VoiceNotWantedError();
    await this.rpc.request("send", { ...this.imsgTarget(chatGuid), file: audioPath });
  }

  /** `send.attachment` is the only RPC taking `reply_to`, and it is bridge-only; without it the attachment goes unthreaded. */
  private attachmentReplyToSupported(): boolean {
    return this.rpc.currentCapabilities.advancedFeatures
      && this.rpc.currentCapabilities.rpcMethods.has("send.attachment")
      && this.rpc.currentCapabilities.selectors.sendAttachment === true;
  }

  /**
   * A file, optionally threaded, optionally followed by its caption as a
   * message of its own. `{ threaded: false }` only when a `replyTo` was asked
   * and neither went out threaded. The caption takes the target only when the
   * picture could not (text and attachment threading are separate bridge
   * surfaces), which matters for a final `caption + MEDIA:path`.
   */
  private async sendAttachment(
    chatGuid: string,
    filePath: string,
    caption?: string,
    replyTo?: string,
  ): Promise<SendResult | void> {
    // A relative path would open against the daemon's cwd, which no guard
    // judged: the senders anchor it first, so one still relative is refused.
    if (!isAbsolute(filePath) || !existsSync(filePath)) {
      // Thrown, not returned: delivery-pipeline.ts then sends the caption as
      // text and records the picture failed. A caption sent from here would
      // be invisible to it (counted delivered, or sent twice).
      log.warn({ path: filePath }, "Attachment file not found");
      throw new AttachmentUnreadableError(filePath);
    }

    // send.attachment is bridge-only (chat selector); the plain `send` file
    // param also accepts a bare handle via `to`.
    const resolvedGuid = this.resolveChatGuid(chatGuid);
    if (resolvedGuid) chatGuid = resolvedGuid;
    let threaded = false;
    if (replyTo && resolvedGuid && this.attachmentReplyToSupported()) {
      try {
        await this.rpc.request("send.attachment", { chat_guid: chatGuid, file: filePath, reply_to: replyTo });
        threaded = true;
      } catch (err) {
        // A definite refusal only, as for send.rich.
        if (!(err instanceof ImsgRpcResponseError)) throw err;
        log.warn({ err, chatId: chatGuid }, "imsg threaded attachment send refused; falling back to an unthreaded send");
      }
    } else if (replyTo && !resolvedGuid) {
      log.info({ chatId: chatGuid }, "imsg target is a bare handle with no known chat GUID; sending the attachment unthreaded");
    } else if (replyTo) {
      // Bridge down or imsg too old: unthreaded, with a re-probe for the next one.
      this.rpc.maybeReprobeCapabilities();
      log.info(
        { chatId: chatGuid, ...this.rpc.capabilityGateDiagnosis("send.attachment", ["sendAttachment"]) },
        "imsg threaded attachment send unavailable; sending the attachment unthreaded",
      );
    }

    if (!threaded) {
      // The plain `send` file param works on the AppleScript transport, no
      // bridge required.
      await this.rpc.request("send", { ...this.imsgTarget(chatGuid), file: filePath });
    }

    if (caption) {
      // A picture that could not take the target hands it to the caption
      // (see the method doc).
      const offerTarget = Boolean(replyTo) && !threaded;
      let captionResult: SendResult | void;
      try {
        captionResult = await this.send({
          chatId: chatGuid,
          text: caption,
          ...(offerTarget ? { replyTo } : {}),
        });
      } catch (err) {
        // The picture is on the phone; only the caption is in doubt. Said so,
        // rather than letting the caller conclude the whole send failed.
        throw new PartialSendError(err, { photo: true });
      }
      if (offerTarget) return captionResult ?? undefined;
    }
    return replyTo && !threaded ? { threaded: false } : undefined;
  }

  // --- Outbound grouped messages (send.multipart) ---

  /**
   * Bridge injected, imsg 0.22+, `sendMultipart` probed. Whether it takes file
   * parts is known only at send time: an older bridge refuses (`not_started`)
   * and the caller sends the pieces separately.
   */
  private multipartSupported(): boolean {
    const caps = this.rpc.currentCapabilities;
    return caps.advancedFeatures && caps.rpcMethods.has("send.multipart") && caps.selectors.sendMultipart === true;
  }

  canSendGroup(chatId: string): boolean {
    return this.multipartSupported() && this.resolveChatGuid(chatId) !== null;
  }

  async sendGroup(message: GroupMessage): Promise<void> {
    const chatGuid = this.resolveChatGuid(message.chatId);
    const refuse = (why: string): never => {
      throw markNothingSent(new Error(`imsg grouped send not attempted: ${why}`));
    };
    if (!chatGuid || !this.multipartSupported()) refuse("send.multipart is not available for this chat");
    const files = replyFiles(message);
    const carried = message.parts.flatMap((part) => ("file" in part ? realPathOf(part.file) ?? [] : []));
    const plans: ShelfLinkPlan[] = [];
    const inThisSend = (path: string) => carried.includes(path) || files.has(path) || plans.some((p) => p.files.some((f) => f.realPath === path));
    const parts = message.parts.map((part) => {
      if (!("text" in part)) return part;
      const shelf = shelfLinksFor(this.shelfLinks, { chatId: message.chatId, text: part.text }, inThisSend);
      if (!shelf) return part;
      plans.push(shelf);
      return { text: shelf.text };
    });
    try {
      await files.sending(carried, () => this.sendGroupNow(chatGuid, parts, refuse));
      await this.sendShelfFiles(message.chatId, plans.flatMap((p) => p.files), files);
    } finally {
      for (const plan of plans) plan.cleanup();
    }
  }

  private async sendGroupNow(chatGuid: string | null, parts: GroupPart[], refuse: (why: string) => never): Promise<void> {
    if (parts.length === 0 || parts.length > GROUP_MAX_PARTS) refuse(`${parts.length} parts (1 to ${GROUP_MAX_PARTS})`);
    for (const part of parts) {
      if ("file" in part) {
        // Absolute only, as in sendAttachment: never a path read against the daemon's cwd.
        if (!isAbsolute(part.file) || !existsSync(part.file)) throw markNothingSent(new AttachmentUnreadableError(part.file));
      } else if (!part.text.trim() || part.text.length > TEXT_CHUNK_LIMIT) {
        refuse("a text part is empty or too long for one part");
      }
    }
    // Tomo's own words coming back are told apart by what was being sent
    // (imsg-self-echo.ts), part by part as for separate sends.
    const texts = parts.flatMap((part) => ("text" in part ? [part.text] : []));
    const notes = parts.map((part) => this.selfEcho.noteOutgoing("text" in part ? part.text : ATTACHMENT_SEND));
    // The echo may come back as one row holding all the text.
    if (texts.length > 1) notes.push(this.selfEcho.noteOutgoing(texts.join("\n")));
    let wentOut = true;
    try {
      const result = await this.rpc.request("send.multipart", {
        chat_guid: chatGuid!,
        parts: parts.map((part) => ("text" in part ? { text: part.text } : { file: part.file })),
      }, MULTIPART_TIMEOUT_MS);
      this.recordOwnSend(chatGuid!, result, texts.join("\n"));
    } catch (err) {
      if (multipartProvablyNotSent(err)) {
        wentOut = false;
        throw markNothingSent(err);
      }
      // It may have gone out: "unknown", with the definite RPC error kept out of the chain so nobody resends.
      log.warn({ err, chatId: chatGuid }, "imsg grouped send failed; it may have been delivered");
      // eslint-disable-next-line preserve-caught-error -- a cause would carry the definite RPC error (provablyUndelivered walks it); logged above instead
      throw new Error(`imsg grouped send outcome unknown: ${errorMessage(err)}`);
    } finally {
      for (const done of notes) done(wentOut);
    }
  }

  // --- Outbound stickers ---

  /**
   * Bridge injected, imsg 0.13+ with `send.sticker`, and the `stickerSend`
   * selectors probed. Absent with a live bridge usually means a pre-0.13
   * dylib, which heals when Messages relaunches.
   */
  private stickerSendSupported(): boolean {
    return this.rpc.currentCapabilities.advancedFeatures
      && this.rpc.currentCapabilities.rpcMethods.has("send.sticker")
      && this.rpc.currentCapabilities.selectors.stickerSend === true;
  }

  /**
   * A local image path (`/` or `~`) goes to `send.sticker`; anything else is a
   * Telegram file_id and refused. That leans on file_ids never starting with
   * `/` or `~`, observed rather than promised; a misfire could only send an
   * existing local file, which MEDIA: already allows. Do not add a second tag.
   * The sticker is the message, so every definite non-native outcome degrades
   * to a plain image attachment; ambiguous failures propagate. `attach_to` is
   * not wired: STICKER: cannot name a target message.
   */
  private async sendSticker(chatGuid: string, sticker: string): Promise<void> {
    // Thrown, as in sendAttachment: `AttachmentUnreadableError` is definite, so
    // the pipeline can fall back without a double send.
    if (!sticker.startsWith("/") && !sticker.startsWith("~")) {
      log.warn({ chatId: chatGuid }, "Non-path sticker value on iMessage channel (Telegram file_ids are channel-bound)");
      throw new AttachmentUnreadableError(sticker, `Sticker reference is not a file path: ${sticker}`);
    }
    // Expand a leading `~` here: imsg's send.sticker expands it too, but the
    // fallback plain `send` may not, and the existence check below doesn't.
    const filePath = sticker.replace(/^~(?=$|\/)/, homedir());
    // Absolute from here on (`~user/…` is not expanded and is not): imsg must
    // never be handed a path it would resolve against its own cwd.
    if (!isAbsolute(filePath) || !existsSync(filePath)) {
      log.warn({ path: filePath, chatId: chatGuid }, "Sticker file not found");
      throw new AttachmentUnreadableError(filePath);
    }

    // send.sticker is bridge-only; a bare handle with no known conversation
    // takes the plain attachment route below via `to`.
    const resolvedGuid = this.resolveChatGuid(chatGuid);
    if (resolvedGuid) chatGuid = resolvedGuid;
    if (this.stickerSendSupported() && resolvedGuid) {
      try {
        const result = await this.rpc.request("send.sticker", { chat_guid: chatGuid, file: filePath });
        this.recordOwnSend(chatGuid, result, `[sticker: ${basename(filePath)}]`);
        return;
      } catch (err) {
        // A definite refusal only, as for send.rich.
        if (!(err instanceof ImsgRpcResponseError)) throw err;
        if (isStickerStagingRefusal(err)) {
          // The dylib's staging check refused imsg's own staging path: diagnosed
          // locally so the log names the component and the remedy.
          log.warn(
            { err, chatId: chatGuid, ...stickerStagingDiagnosis() },
            "imsg sticker send refused by the bridge's staging-hygiene check; falling back to a plain image attachment",
          );
        } else {
          log.warn({ err, chatId: chatGuid }, "imsg sticker send refused; falling back to a plain image attachment");
        }
      }
    } else if (!resolvedGuid) {
      log.info({ chatId: chatGuid }, "imsg target is a bare handle with no known chat GUID; sending the sticker as a plain image attachment");
    } else {
      // A stale snapshot or a pre-0.13 dylib: hence evenIfBridged.
      this.rpc.maybeReprobeCapabilities({ evenIfBridged: true });
      log.info(
        { chatId: chatGuid, ...this.rpc.capabilityGateDiagnosis("send.sticker", ["stickerSend"]) },
        "imsg native sticker send unavailable; sending as a plain image attachment",
      );
    }
    const result = await this.rpc.request("send", { ...this.imsgTarget(chatGuid), file: filePath });
    this.recordOwnSend(chatGuid, result, `[sticker: ${basename(filePath)}]`);
  }

  /** The shared handle normal form (see normalizeImessageHandle), so sender
   *  ids compare equal to configured owner handles however either is spelled. */
  private normalizeAddress(addr: string): string {
    return normalizeImessageHandle(addr);
  }

  /**
   * Who a row may speak as, by its service. Only an iMessage row carries a
   * sender id: a DM that came another way is dropped (undefined), and in a
   * group such a row has no sender, so it cannot pass as the owner. Group or DM
   * goes by the chat GUID alone, as admission does. An unknown service throws
   * so the row replays; while chat.db is unreadable rows wait.
   */
  private rowOrigin(row: ImsgWatchRowFields): RowOrigin | undefined {
    const service = this.serviceLookup.serviceForGuid(row.guid);
    if (service === undefined) {
      if (this.serviceLookup.isUnreadable()) {
        this.noteChatDbOutage();
        throw new ChatDbUnreadableError("imsg: chat.db cannot be opened, so no message's service is known");
      }
      throw new Error(`imsg: chat.db gave no service for message ${row.guid || "(no guid)"}`);
    }
    this.chatDbOutageTold = false;
    if (isImessageService(service)) {
      // Normalized so the same person matches whether the handle is reported
      // as "+1 (415) 555-1234" or "+14155551234" across restarts.
      return { senderId: row.sender ? this.normalizeAddress(row.sender) : undefined, service };
    }
    if (!isImessageGroupGuid(row.chatGuid)) {
      log.info({ chatId: row.chatGuid, service }, "Dropped a direct message that did not arrive over iMessage: its sender cannot be verified");
      return undefined;
    }
    return { senderId: undefined, service };
  }
}

/** A row's attachments as loaded, with whether one is a voice message and its transcript markers. */
interface RowAttachments extends LoadedAttachments {
  voice: boolean;
  voiceMarker: string;
}

/** Who an inbound row may speak as, and the service it came over (ImsgChannel.rowOrigin). */
interface RowOrigin {
  senderId: string | undefined;
  service: string;
}

/** What `send.rich` takes besides the target and text. */
interface RichSendParams { reply_to?: string; effect?: string }

/** Null: the message asks for neither a reply target nor an effect, so the plain `send` is enough. */
function richSendParams(message: OutgoingMessage): RichSendParams | null {
  if (!message.replyTo && !message.effect) return null;
  return { ...(message.replyTo ? { reply_to: message.replyTo } : {}), ...(message.effect ? { effect: message.effect } : {}) };
}

/** One part on the phone: the provider's GUID ("" when none), and whether it carried the reply target. */
interface SentPart { guid: string; threaded: boolean }

/**
 * `retry_safe` in the error data says so itself (true only for `not_started`);
 * without it, any error response but -32001 is a refusal before dispatch. A
 * timeout or a dead child proves nothing.
 */
export function multipartProvablyNotSent(err: unknown): boolean {
  // Refused before anything was written to imsg (channel stopped, never started).
  if (isNothingSent(err)) return true;
  if (!(err instanceof ImsgRpcResponseError)) return false;
  const data = err.rpcData;
  if (data && typeof data === "object" && "retry_safe" in data) return (data as { retry_safe?: unknown }).retry_safe === true;
  return err.rpcCode !== DELIVERY_OUTCOME_UNKNOWN;
}
