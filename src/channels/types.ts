import { describeError, shortErrorMessage } from "../error-text.js";

export interface ImageAttachment {
  /** Base64. */
  data: string;
  mediaType: string;
  /** Absolute path on disk if the channel persisted the image (saveInboundImages). */
  savedPath?: string;
  /**
   * The source channel marked this image as a sticker (iMessage chat.db
   * `attachment.is_sticker`). Stickers get their own inline marker, so the
   * agent knows a sticker arrived and can resend the saved copy as one.
   */
  isSticker?: boolean;
  /**
   * The image arrived as HEIC and the `sips` conversion failed or was killed at
   * its deadline. `data` then holds the original (probably undisplayable)
   * bytes, so the channel appends a note to the inline marker.
   */
  conversionFailed?: boolean;
}

export interface DocumentAttachment {
  /** Base64. */
  data: string;
  mediaType: string;
  /** Original filename if the channel exposed one. */
  filename?: string;
  /** Absolute path on disk if the channel persisted the document. */
  savedPath?: string;
}

export interface IncomingMessage {
  /** Provider message id. */
  id: string;
  chatId: string;
  /** Display name of the sender. */
  senderName: string;
  /**
   * Provider-verified stable sender identifier (Telegram user id, normalized
   * iMessage handle address). Unlike `senderName` it survives profile renames
   * and is safe to key identity resolution on. Absent when the provider did
   * not expose a sender handle.
   */
  senderId?: string;
  text: string;
  images?: ImageAttachment[];
  documents?: DocumentAttachment[];
  /** Unix milliseconds. */
  timestamp: number;
  isGroup?: boolean;
  /** The bot was mentioned or replied to. */
  isMentioned?: boolean;
  /**
   * The web channel's client, when not the browser: `ios` for Tomo for iOS
   * (its `X-Tomo-Client` header). Only the inbound stamp shows it; the
   * channel, session and routing stay the web's.
   */
  client?: "ios";
  /**
   * What the sender typed, before the channel prefixed any `[replying to ...]`
   * or attachment markers to `text`. Absent on a tapback, which nobody typed.
   * The credential broker takes a value from here: an owner answering a prompt
   * with long-press Reply would otherwise store the marker as part of it.
   */
  rawText?: string;
  /**
   * The sender spoke this message: it carries a voice note (an iMessage audio
   * message, a Telegram voice message, an audio file from the web or iOS app).
   * Its transcript, when there is one, is already in `text` (src/voice/inbound.ts).
   */
  voice?: boolean;
  /** How many attachments the provider row carried, loaded or not. */
  attachmentCount?: number;
  /** Provider id of the message this one threads onto, if any. */
  replyToId?: string;
  /** Literal provider parent, never a user quote or a cached excerpt. For approval verification only. */
  replyToText?: string;
  /** Parent edit status. Unknown on iMessage when chat.db cannot verify the row. */
  replyToEdited?: boolean;
  /** Provider id of the message this tapback is on, if it is one. */
  reactedToId?: string;
  chatTitle?: string;
  /**
   * Distinguishes two hand-offs that share a provider `id` (an iMessage
   * attachment follow-up reuses its original message's GUID so replies and
   * reactions still target it). The durable inbox dedups on (channel, chatId,
   * id, inboxKey); without this the follow-up would be dropped as a duplicate.
   * Absent for an ordinary message.
   */
  inboxKey?: string;
  /**
   * This message is a reaction (an iMessage tapback, a Telegram reaction, a
   * web tapback), worded as `[reacting to: "…"] [tapback: …]`. Its `id` is the
   * reaction's own (a tapback row GUID, a synthetic `reaction:…` id, a web
   * request id), not a message anything can react or reply to, so the agent
   * never records it as the session's latest inbound message: a later
   * `react_to_message` without `match` still reaches the last real message.
   */
  isReaction?: boolean;
}

export interface OutgoingMessage {
  /** Security prompts must be a single, literal message, without Markdown. */
  permissionPrompt?: true;
  /** Send literally, e.g. a permission receipt containing a path. */
  plainText?: true;
  chatId: string;
  text: string;
  /** Provider message id to reply to. */
  replyTo?: string;
  /**
   * File path to send as a photo. Absolute: the senders anchor a relative
   * `MEDIA:` path at the workspace (anchorAttachmentPath), and a channel
   * refuses one that is still relative rather than open it against the
   * daemon's cwd.
   */
  photo?: string;
  /**
   * Channel-bound, told apart by shape: a Telegram `file_id` (never starts
   * with `/` or `~`) resends a sticker Telegram already hosts; a local image
   * path (always starts with `/` or `~`) sends a native iMessage sticker. Each
   * channel routes its own shape and drops the other. The senders pass the
   * value on as written: a file_id must not be touched, and iMessage refuses a
   * value that is not an absolute or `~` path.
   */
  sticker?: string;
  /**
   * iMessage expressive-send effect for the text (one of
   * IMESSAGE_SEND_EFFECTS). A delivery property: channels that cannot render
   * effects (Telegram, the AppleScript fallback) ignore it, and it is never
   * rendered into visible text.
   */
  effect?: string;
}

/** One part of a {@link GroupMessage}: some text, or a local file. */
export type GroupPart = { text: string } | { file: string };

/** A grouped message: its parts in order (see Channel.sendGroup). */
export interface GroupMessage {
  chatId: string;
  parts: GroupPart[];
}

/** The most parts one grouped message takes (imsg `send.multipart` takes 1 to 20). */
export const GROUP_MAX_PARTS = 20;

/**
 * The friendly effect names imsg's `send.rich` expands to Apple effect bundle
 * ids (imsg ExpressiveSendEffect.expand). The first four are bubble effects;
 * the rest are full-screen.
 */
export const IMESSAGE_SEND_EFFECTS = [
  "impact", "loud", "gentle", "invisibleink",
  "confetti", "lasers", "fireworks", "balloons", "sparkles",
  "spotlight", "echo", "love", "celebration",
] as const;

/**
 * Provably undelivered. A send fails in one of two ways, and the difference
 * decides whether the caller may try again by another route:
 *
 *  - definite: the channel can prove nothing reached the owner (the file
 *    could not be read, or the provider answered no: a Bot API or imsg RPC
 *    error response). Retrying by another route is safe.
 *  - ambiguous: a timeout, a dead child, a dropped connection. The message
 *    may already be on the phone, and a retry risks a duplicate.
 *
 * Channels attach this marker to the errors they can vouch for; the delivery
 * pipeline (`provablyUndelivered`) reads it to decide whether a caption whose
 * picture failed may go out as text. Anything unmarked is ambiguous. A
 * registered symbol, so the marker survives a module-graph reset (tests) and
 * never depends on `instanceof` across bundles.
 */
const DEFINITE_FAILURE = Symbol.for("tomo.channel.definiteSendFailure");

/** Mark `err` as a failure the channel can prove delivered nothing. */
export function markDefiniteFailure<T>(err: T): T {
  if (err !== null && typeof err === "object") {
    Object.defineProperty(err, DEFINITE_FAILURE, { value: true, enumerable: false });
  }
  return err;
}

/** Was `err` marked by a channel as provably undelivered? (Does not walk causes.) */
export function isDefiniteFailure(err: unknown): boolean {
  return err !== null && typeof err === "object" && (err as Record<symbol, unknown>)[DEFINITE_FAILURE] === true;
}

/**
 * Nothing sent: stronger than definite. A definite failure proves the failing
 * call delivered nothing, not the calls the same `send()` made before it: a
 * refusal on chunk 2 of a long text is definite while chunk 1 is already on
 * the phone.
 *
 * A channel marks this only when the failing `send()` put nothing at all on
 * the wire (the first provider call was refused, or a local check failed
 * before any call). It is the only failure the turn pipeline re-sends a whole
 * block for: anything weaker risks a duplicate.
 */
const NOTHING_SENT = Symbol.for("tomo.channel.nothingSent");

/** Mark `err` as: this `send()` put nothing on the wire. Implies definite. */
export function markNothingSent<T>(err: T): T {
  if (err !== null && typeof err === "object") {
    markDefiniteFailure(err);
    Object.defineProperty(err, NOTHING_SENT, { value: true, enumerable: false, configurable: true });
  }
  return err;
}

/**
 * `toOggOpus`: an Ogg/Opus copy of the file, for a channel that wants one
 * (null: cannot). `shouldSend`: asked after any conversion, right before the
 * upload (and before a fallback upload); false makes the channel throw
 * `VoiceNotWantedError` with nothing sent (the reply was given up on
 * meanwhile).
 */
export interface SendVoiceOptions {
  toOggOpus?: (m4aPath: string) => Promise<string | null>;
  shouldSend?: () => boolean;
}

/**
 * A voice reply given up on before its upload (`SendVoiceOptions.shouldSend`
 * turned false): nothing was sent. Not a failure to report.
 */
export class VoiceNotWantedError extends Error {
  constructor() {
    super("Voice reply no longer wanted; not sent");
    this.name = "VoiceNotWantedError";
    markNothingSent(this);
  }
}

/** Did the channel vouch that the failed `send()` put nothing on the wire? */
export function isNothingSent(err: unknown): boolean {
  return err !== null && typeof err === "object" && (err as Record<symbol, unknown>)[NOTHING_SENT] === true;
}

/**
 * Partly sent: a multi-part send (chunked text) failed after `sent` of its
 * `total` parts had gone out. Lets the turn pipeline tell the next turn what
 * actually arrived instead of "unknown".
 */
const PARTS_SENT = Symbol.for("tomo.channel.partsSent");

export function markPartsSent<T>(err: T, sent: number, total: number): T {
  if (err !== null && typeof err === "object") {
    Object.defineProperty(err, PARTS_SENT, { value: { sent, total }, enumerable: false, configurable: true });
  }
  return err;
}

export function partsSent(err: unknown): { sent: number; total: number } | undefined {
  if (err === null || typeof err !== "object") return undefined;
  return (err as Record<symbol, { sent: number; total: number } | undefined>)[PARTS_SENT];
}

/**
 * Thrown by a channel that found an attachment file unreadable before any
 * request went out. Definite by construction (see `markDefiniteFailure`).
 */
export class AttachmentUnreadableError extends Error {
  readonly code = "ENOENT";
  /** `message` replaces the default for a value unreadable for another reason
   *  than "not on disk" (a channel-bound sticker id handed to a channel that
   *  sends only files), where "Attachment file not found: CAACAgQ…" would
   *  read as a missing path. */
  constructor(readonly path: string, message?: string) {
    super(message ?? `Attachment file not found: ${path}`);
    this.name = "AttachmentUnreadableError";
    markDefiniteFailure(this);
  }
}

/**
 * Thrown by a channel whose captioned-picture send is two provider calls
 * (imsg: the attachment, then its caption; Telegram: a photo, then an
 * over-limit caption as text) and failed on the second after the first had
 * resolved. `shipped` says what is known delivered; `failure` is the second
 * call's error, with its own definite/ambiguous character intact.
 */
export class PartialSendError extends Error {
  /** Full diagnostic of `failure` (stderr, RPC data, …), for logs only. */
  readonly detail: string;

  constructor(readonly failure: unknown, readonly shipped: { photo: boolean }) {
    // The message can be shown, so it carries the short form.
    super(`Send partly delivered: ${shortErrorMessage(failure)}`, { cause: failure });
    this.name = "PartialSendError";
    this.detail = describeError(failure);
  }
}

/**
 * What a channel reports back about a send the caller cannot otherwise see.
 *
 * Threading support is per message kind, not per channel: iMessage threads
 * text (`send.rich`) and attachments (`send.attachment`), both bridge-only,
 * but never stickers (`send.sticker` takes no `reply_to`, and the bridge has
 * no `stickerReplyTo` selector). The delivery pipeline attaches a reply target
 * to exactly one message and then considers it spent, so a channel that drops
 * it silently leaves the whole turn unthreaded.
 */
export interface SendResult {
  /**
   * Whether the requested `replyTo` was applied to a message that shipped.
   * Set it to `false`, and only then, when the caller asked to thread and this
   * send could not (unsupported kind, bridge down, nothing shipped); the
   * pipeline then keeps the target for the next send. Omit it when the target
   * was honoured, none was requested, or the channel has no threading.
   */
  threaded?: boolean;
  /**
   * Provider ids of the messages this send put on the wire (every chunk of a
   * long text, the photo of a captioned one), where the provider returned
   * them. Absent when it returned none; a sub-session records them so the
   * owner's reply to one routes back to it.
   */
  messageIds?: string[];
}

export type MessageReaction = "love" | "like" | "dislike" | "laugh" | "emphasize" | "question";

/**
 * A recently seen message in a chat, tracked by channels that support
 * targeted reactions and threaded replies (see Channel.recentMessages).
 */
export interface RecentChatMessage {
  /** Provider message id/GUID. */
  id: string;
  text: string;
  /** Absent for our own messages. */
  senderName?: string;
  /** Unix milliseconds. */
  timestamp: number;
  fromMe: boolean;
}
export interface StopTypingOptions {
  /** Clear the remote typing indicator immediately when the channel supports it. */
  clear?: boolean;
}

export type StopTyping = (options?: StopTypingOptions) => void | Promise<void>;

/**
 * Inbound hand-off. Resolves to whether the agent accepted custody: `true`
 * means it will be processed, or recorded in the transcript as deliberately
 * not processed. `false` means the agent refused it (shutdown drain already
 * past), so nothing downstream remembers it and the channel must not
 * acknowledge it: no dedupe record, no cursor advance. Ignoring the answer
 * turns a refusal into a silent drop.
 *
 * A throw means the hand-off itself broke; channels treat it as "row not
 * handled" and replay.
 */
export type MessageHandler = (message: IncomingMessage) => Promise<boolean>;
/**
 * Slash command handler. `senderId` is the provider-verified sender
 * identifier (Telegram user id, iMessage handle address); unlike `senderName`
 * (a display name), it is safe to use for owner checks.
 */
export type CommandHandler = (command: string, chatId: string, senderName: string, args?: string, senderId?: string) => Promise<void>;

/**
 * "Would the agent accept a message from this chat at all?", asked by a
 * channel before it does expensive work on an inbound message.
 *
 * An optimisation, not the gate: admission stays in
 * `InboundDispatcher.enqueueMessage`. A channel told `false` must still
 * dispatch the message (text-only, without
 * what it declined to fetch) so the agent makes and logs the real custody
 * decision. Skipping the dispatch would lose the audit trail and, for a group,
 * the `groupSecret` activation path that runs through it.
 *
 * `true` is not permission to deliver, and `false` is only a reason not to
 * spend. Channels that register no predicate stay fully permissive.
 */
export type AdmissionPredicate = (chatId: string) => boolean;

/**
 * A fault in a channel that only the owner can act on. Structured rather than
 * text: the Agent words it in the owner's language (ownerT), which keeps this
 * module free of the i18n module the web build must not pull in.
 */
export type ChannelFaultNotice =
  /** imsg kept refusing with -32004 and its restarts for the window ran out. */
  | { kind: "imsgLaneBlocked"; restarts: number; windowMs: number }
  /** One iMessage kept failing to be handled and was skipped, so the ones after it get through. */
  | { kind: "imsgMessageSkipped"; sender: string; at: number }
  /** chat.db cannot be opened (Full Disk Access, usually), so no inbound iMessage can be admitted. */
  | { kind: "imsgChatDbUnreadable" }
  /** Telegram did not answer at start, and still does not: the channel keeps trying. */
  | { kind: "telegramUnreachable" }
  /** Telegram refused the bot token while polling (revoked): the channel keeps trying, but only a new token helps. */
  | { kind: "telegramTokenRefused" };

/**
 * Thrown by {@link Channel.start} when the channel could not come up for a
 * passing reason (the network is down, the provider is busy) and keeps trying
 * by itself, on a timer that closeIngestion() clears. The channel stays
 * loaded; `recovered` resolves once it is up.
 */
export class ChannelStartRetrying extends Error {
  constructor(message: string, readonly recovered: Promise<void>) {
    super(message);
    this.name = "ChannelStartRetrying";
  }
}

/** The owner-notice path a channel is handed; resolves false when nothing was delivered. */
export type OwnerNotify = (notice: ChannelFaultNotice) => Promise<boolean>;

export interface Channel {
  /** e.g. "telegram", "imessage" */
  readonly name: string;
  /**
   * True when a thrown hand-off makes this channel deliver the same message
   * again (imsg: the rowid cursor is not advanced and the row replays). The
   * agent relies on it when it cannot persist a message: it refuses custody
   * by throwing and lets the redelivery carry it. A channel that already
   * acknowledged the message before the hand-off (Telegram) leaves this unset.
   */
  readonly redeliversUnacknowledged?: boolean;

  onMessage(handler: MessageHandler): void;
  /** A provider observation, including edits. Null means an edited or removed message. */
  onOwnMessageObserved?(handler: (chatId: string, id: string, text: string | null) => void): void;
  /** Optional custody feedback when accepted input cannot enter a turn.
   * `unknown` must never trigger automatic transport resubmission. */
  settleMessage?(messageId: string, outcome: "refused" | "unknown"): void;
  /** Drop an inbound message from anything the channel keeps in memory. The
   *  ring backing `recentMessages` is filled before dispatch, and a substring
   *  `match` over it would answer "is the value X?". */
  forgetMessage?(chatId: string, messageId: string): void;
  /** Delete a message the owner sent from the chat itself, where the platform
   *  lets a bot do that (Telegram private chats). The credential broker uses it
   *  on a message that may carry a value. Throws when the platform refuses. */
  deleteInboundMessage?(chatId: string, messageId: string): Promise<void>;

  onCommand(handler: CommandHandler): void;

  /**
   * Web only: file an attachment (`MEDIA:` path) that the session `sessionKey`
   * delivered on another channel, under `ref` (the `mediaRef` its transcript
   * record carries), so the web history shows it instead of "no longer
   * available". Best effort, never throws; ignores sessions the web does not
   * mirror. The path has already passed that delivery's own private-memory
   * and group checks; the store asks the private-memory question again.
   */
  mirrorMedia?(sessionKey: string, ref: string, path: string, opts?: { harnessMade?: boolean }): void;

  /**
   * Register the predicate a channel may consult before spending real
   * resources (a remote download, a conversion, a write to disk) on an inbound
   * message (see AdmissionPredicate). The Agent registers one for every
   * channel; a channel with no such pre-dispatch work does not implement this.
   */
  onAdmission?(predicate: AdmissionPredicate): void;

  /**
   * Register how this channel tells the owner about a fault in the channel
   * itself, one it cannot fix on its own (imsg: the -32004 lane restarts ran
   * out). Resolving false means nothing was delivered.
   */
  onOwnerNotice?(notify: OwnerNotify): void;

  /**
   * Returning nothing means "delivered as asked". Return a SendResult to
   * report what the caller cannot see: a `replyTo` the channel could not
   * honour (SendResult.threaded), or the provider ids of what it sent
   * (SendResult.messageIds, which Telegram and iMessage return on success).
   */
  send(message: OutgoingMessage): Promise<SendResult | void>;

  /**
   * Can {@link sendGroup} send to this chat right now? Synchronous and cheap:
   * a capability check, no I/O. Absent or false: the caller sends the pieces
   * one by one, as {@link send} calls.
   */
  canSendGroup?(chatId: string): boolean;

  /**
   * Send text and files as one grouped message, parts in the order given
   * (imsg `send.multipart`). Resolving means every part went out. A definite
   * failure (`isDefiniteFailure` / `markNothingSent`) proves nothing went out,
   * and the caller may send the pieces separately instead; any other failure
   * may have delivered, and nothing is sent again. No reply target: the caller
   * keeps the separate path for a block that must thread.
   */
  sendGroup?(message: GroupMessage): Promise<void>;

  /**
   * Send a spoken reply (an M4A file, src/voice/reply.ts) as this channel's
   * voice message, where it has one: iMessage an audio-message bubble,
   * Telegram a voice message, the web an audio attachment. `toOggOpus`
   * converts the file for a channel that wants Ogg/Opus (null: cannot).
   * Throws when nothing could be sent.
   */
  sendVoice?(chatId: string, audioPath: string, options?: SendVoiceOptions): Promise<void>;

  setChatTitle?(chatId: string, title: string): Promise<void>;

  reactToMessage?(chatId: string, messageId: string, reaction: MessageReaction, remove?: boolean): Promise<void>;

  /**
   * Edit the text of a message we sent. The time windows are the provider's:
   * Telegram ~48h for bot messages; iMessage 15 minutes (Apple's limit).
   *
   * The iMessage implementation drives Apple's IMCore through the imsg bridge
   * (`imsg launch`) and gates every call on a startup selector probe: macOS 26
   * removed both edit selectors, so there it refuses with an explicit error.
   * Implementers surface an unsupported edit as a thrown error the caller can
   * report, never a silent no-op.
   */
  editMessage?(chatId: string, messageId: string, text: string): Promise<void>;

  /**
   * Unsend a message we sent. The time windows are the provider's: Telegram
   * ~48h for bot messages, silently; iMessage 2 minutes (Apple's limit), and
   * recipients see a "message was unsent" notice. iMessage needs the imsg
   * IMCore bridge (`imsg launch`); unlike edit, it works on macOS 26.
   */
  unsendMessage?(chatId: string, messageId: string): Promise<void>;

  /**
   * Take back a reply block this channel showed for `chatId`: a block the SDK
   * superseded. Found by its text, the `occurrence`-th (0-based, oldest
   * first) of the blocks still shown with exactly that text. Only where it
   * can go quietly (the web view); true when one was taken back.
   */
  retractBlock?(chatId: string, text: string, occurrence: number): Promise<boolean>;

  /**
   * Recently seen messages in a chat, newest first (bounded window), if the
   * channel tracks them. Backs substring targeting for reactions
   * (react_to_message `match`) and threaded replies (send_message `reply_to`).
   */
  recentMessages?(chatId: string): RecentChatMessage[];

  /** Returns a stop function. */
  startTyping(chatId: string): StopTyping;

  /**
   * Rejects with {@link ChannelStartRetrying} when the channel could not come
   * up for a passing reason and keeps trying by itself.
   */
  start(): Promise<void>;

  /** False while such a start is still retrying: nothing can be sent through it yet. */
  reachable?(): boolean;

  /**
   * Shut the inbound door. Synchronous by contract, and it waits on nothing:
   * it flips an in-memory flag, clears timers, and may begin a stop that
   * teardown() awaits (Telegram's polling). The Agent calls it on every
   * channel first, so "no new work can enter" holds for the whole fleet in one
   * turn of the event loop, with nothing that can stall or reject in between.
   *
   * It refuses only work that has not started; work already inside the parse
   * path keeps going (see quiesce()). Outbound keeps working: the agent is
   * still draining turns whose blocks must reach the user.
   */
  closeIngestion(): void;

  /**
   * Wait for work already inside the parse path (attachment download, HEIC
   * conversion, middleware) to finish handing itself to the agent.
   *
   * A row that passed the entry guard just before stop() is mid-parse; it may
   * already be acknowledged, so refusing it later would lose it. Letting it
   * complete into the batcher, before the batcher is drained, keeps it
   * recoverable. Bounded by the caller, and must not throw for ordinary
   * in-flight failures.
   */
  quiesce(): Promise<void>;

  /**
   * Release the physical resources: kill the child process, end the polling
   * connection, close file handles. Slow and fallible (grammY's final
   * `getUpdates` rides a 120 s client timeout), so it runs last, once the
   * agent has finished draining: nothing durable may wait behind it, and
   * after it the channel can no longer send.
   */
  teardown(): Promise<void>;

  /**
   * The whole sequence, for shutting one channel down on its own (tests,
   * scripts). `Agent.stop()` does not call this: it interleaves the phases
   * across all channels, with the batcher drain and the manager stop between
   * quiesce and teardown.
   */
  stop(): Promise<void>;
}
