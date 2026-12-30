import type { PickedAnswer } from "../sessions/types.js";
import { describeError, shortErrorMessage } from "../error-text.js";

export interface ImageAttachment {
  /** Base64. */
  data: string;
  mediaType: string;
  /** Absolute path on disk if the channel persisted the image (saveInboundImages). */
  savedPath?: string;
  /** chat.db `is_sticker`: its own marker, so the agent can resend the saved copy as a sticker. */
  isSticker?: boolean;
  /** HEIC whose `sips` conversion failed: `data` holds the original bytes, and the marker says so. */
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
  /** Provider-verified and stable across renames, unlike `senderName`: safe to key identity on. */
  senderId?: string;
  text: string;
  images?: ImageAttachment[];
  documents?: DocumentAttachment[];
  /** Unix milliseconds. */
  timestamp: number;
  isGroup?: boolean;
  /** The bot was mentioned or replied to. */
  isMentioned?: boolean;
  /** `ios` for Tomo for iOS (`X-Tomo-Client`); only the inbound stamp shows it. */
  client?: "ios";
  /** Before any markers were prefixed; absent on a tapback. The credential broker reads it, or a Reply would store the marker in the value. */
  rawText?: string;
  /** A voice note; its transcript, if any, is already in `text`. */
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
  /** Tells apart two hand-offs sharing a provider `id` (an attachment follow-up reuses its message's GUID); the inbox dedups on it. */
  inboxKey?: string;
  /**
   * A reaction; its `id` is the reaction's own, nothing to react or reply to,
   * so it is never the session's latest inbound message (`react_to_message`
   * without `match` still reaches the last real one).
   */
  isReaction?: boolean;
  /** Set by the front door, never by a channel: the message picked an option of a question, and `text` is the harness's line about it. */
  picked?: PickedAnswer;
}

export interface OutgoingMessage {
  /** Security prompts must be a single, literal message, without Markdown. */
  permissionPrompt?: true;
  /** Send literally, e.g. a permission receipt containing a path. */
  plainText?: true;
  /** Of a text that goes to the app: asked with the chat's channel and id before it goes to the chat after all. False: it does not. */
  onFallback?: (channelName: string, chatId: string) => boolean;
  chatId: string;
  text: string;
  /** Provider message id to reply to. */
  replyTo?: string;
  /** Absolute: a relative `MEDIA:` path is never a tag (findAttachmentTags), and a channel refuses one. */
  photo?: string;
  /**
   * A Telegram `file_id` (never starts with `/` or `~`) or a local image path
   * for an iMessage sticker (always does); each channel drops the other shape.
   * Passed on as written.
   */
  sticker?: string;
  /** One of IMESSAGE_SEND_EFFECTS; ignored where it cannot render, never put into the text. */
  effect?: string;
  /** When the model finished writing it. Only the web view is told: it places the block among the turn's tool calls. */
  saidAt?: number;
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

/** imsg's `send.rich` names; the first four are bubble effects, the rest full-screen. */
export const IMESSAGE_SEND_EFFECTS = [
  "impact", "loud", "gentle", "invisibleink",
  "confetti", "lasers", "fireworks", "balloons", "sparkles",
  "spotlight", "echo", "love", "celebration",
] as const;

/**
 * Provably undelivered: the channel can prove nothing reached the owner (an
 * unreadable file, a provider's error response), so another route is safe.
 * Unmarked errors (timeouts, dead children) are ambiguous: a retry risks a
 * duplicate. A registered symbol, so it survives module resets and bundles.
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
 * Stronger than definite, which covers only the failing call (chunk 2 refused
 * while chunk 1 is on the phone): this `send()` put nothing on the wire. The
 * only failure the turn pipeline re-sends a whole block for.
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
 * `toOggOpus`: an Ogg/Opus copy, null when it cannot. `shouldSend` is asked
 * right before each upload; false throws `VoiceNotWantedError` with nothing sent.
 */
export interface SendVoiceOptions {
  toOggOpus?: (m4aPath: string) => Promise<string | null>;
  shouldSend?: () => boolean;
}

/** Given up on before its upload: nothing sent, and not a failure to report. */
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

/** `sent` of `total` parts went out, so the next turn is told what arrived instead of "unknown". */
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

/** Before any request went out: definite by construction. */
export class AttachmentUnreadableError extends Error {
  readonly code = "ENOENT";
  /** `message` for a value unreadable for another reason (a channel-bound sticker id), where "file not found" would mislead. */
  constructor(readonly path: string, message?: string) {
    super(message ?? `Attachment file not found: ${path}`);
    this.name = "AttachmentUnreadableError";
    markDefiniteFailure(this);
  }
}

/**
 * A two-call captioned send failed on the second after the first resolved.
 * `shipped`: what is known delivered; `failure` keeps its own definite or
 * ambiguous character.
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
 * What a send did that the caller cannot see. Threading is per message kind
 * (iMessage threads text and attachments, never stickers), and the pipeline
 * spends a reply target on exactly one message, so a silent drop leaves the
 * whole turn unthreaded.
 */
export interface SendResult {
  /** `false` only when threading was asked and this send could not: the pipeline keeps the target for the next send. */
  threaded?: boolean;
  /** Where the provider returned them; a sub-session records them so a reply to one routes back. */
  messageIds?: string[];
}

export type MessageReaction = "love" | "like" | "dislike" | "laugh" | "emphasize" | "question";

/** For targeted reactions and threaded replies (Channel.recentMessages). */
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
 * Resolves to whether the agent took custody. `false` (shutdown drain past):
 * nothing downstream remembers it, so the channel must not acknowledge it (no
 * dedupe record, no cursor advance). A throw: the hand-off broke, replay.
 */
export type MessageHandler = (message: IncomingMessage) => Promise<boolean>;
/** `senderId` is provider-verified, safe for owner checks; `senderName` is not. */
export type CommandHandler = (command: string, chatId: string, senderName: string, args?: string, senderId?: string) => Promise<void>;

/**
 * Asked before expensive work on an inbound message: an optimisation, not the
 * gate. A channel told `false` must still dispatch the message text-only so
 * the agent makes and logs the custody decision (a group's `groupSecret`
 * activation runs through it).
 */
export type AdmissionPredicate = (chatId: string) => boolean;

/** Structured, so the Agent words it in the owner's language and this module stays free of i18n (the web build must not pull it in). */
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

/** Not up for a passing reason and retrying on its own timer (cleared by closeIngestion()); `recovered` resolves once up. */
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
   * A thrown hand-off makes this channel deliver the message again (imsg's
   * cursor). The agent relies on it to refuse custody of a message it cannot
   * persist. Unset where the message was acknowledged before the hand-off.
   */
  readonly redeliversUnacknowledged?: boolean;
  /**
   * Every message it takes in passed the owner's login, so it is the owner's
   * even with no `senderId`. The web channel alone. Declared, never read off
   * `name`: another channel of that name must not become the owner.
   */
  readonly inboundIsOwners?: true;
  /**
   * It marks every group text `isMentioned` (only reactions are not), having
   * no mention Tomo relies on, so `addressesTomo` tells nothing apart there
   * but reactions. iMessage. Declared, never read off `name`.
   */
  readonly everyGroupTextAddressed?: true;

  onMessage(handler: MessageHandler): void;
  /** A provider observation, including edits. Null means an edited or removed message. */
  onOwnMessageObserved?(handler: (chatId: string, id: string, text: string | null) => void): void;
  /** Optional custody feedback when accepted input cannot enter a turn.
   * `unknown` must never trigger automatic transport resubmission. */
  settleMessage?(messageId: string, outcome: "refused" | "unknown"): void;
  /** The `recentMessages` ring is filled before dispatch, and a `match` over it would answer "is the value X?". */
  forgetMessage?(chatId: string, messageId: string): void;
  /** Where a bot may (Telegram private chats); used by the credential broker. Throws when refused. */
  deleteInboundMessage?(chatId: string, messageId: string): Promise<void>;

  onCommand(handler: CommandHandler): void;

  /**
   * Web only: file an attachment the session delivered elsewhere under its
   * `mediaRef`, so the web history shows it. Best effort, never throws; the
   * store asks the private-memory question again.
   */
  mirrorMedia?(sessionKey: string, ref: string, path: string, opts?: { harnessMade?: boolean }): boolean | void;

  /** Only for a channel with pre-dispatch work worth skipping (see AdmissionPredicate). */
  onAdmission?(predicate: AdmissionPredicate): void;

  /** For a fault the channel cannot fix itself. Resolving false: nothing was delivered. */
  onOwnerNotice?(notify: OwnerNotify): void;

  /** Nothing returned means "delivered as asked"; a SendResult reports an unhonoured `replyTo` or the provider ids. */
  send(message: OutgoingMessage): Promise<SendResult | void>;

  /** A cheap capability check, no I/O. Absent or false: send the pieces one by one. */
  canSendGroup?(chatId: string): boolean;

  /**
   * Text and files as one grouped message, in order. Resolving means every part
   * went out; a definite failure lets the caller send the pieces separately;
   * any other may have delivered. No reply target.
   */
  sendGroup?(message: GroupMessage): Promise<void>;

  /** An M4A as this channel's voice message, where it has one. Throws when nothing could be sent. */
  sendVoice?(chatId: string, audioPath: string, options?: SendVoiceOptions): Promise<void>;

  setChatTitle?(chatId: string, title: string): Promise<void>;

  reactToMessage?(chatId: string, messageId: string, reaction: MessageReaction, remove?: boolean): Promise<void>;

  /**
   * Windows are the provider's (Telegram ~48h, iMessage 15 minutes). An
   * unsupported edit (macOS 26 has no edit selector) must throw, never be a
   * silent no-op.
   */
  editMessage?(chatId: string, messageId: string, text: string): Promise<void>;

  /** Telegram ~48h, silently; iMessage 2 minutes, recipients see a notice, bridge required. */
  unsendMessage?(chatId: string, messageId: string): Promise<void>;

  /** The `occurrence`-th (0-based, oldest first) block still shown with that text; only where it can go quietly (the web). */
  retractBlock?(chatId: string, text: string, occurrence: number): Promise<boolean>;

  /** Newest first, bounded. Backs `match` for reactions and `reply_to` for replies. */
  recentMessages?(chatId: string): RecentChatMessage[];

  /** Returns a stop function. */
  startTyping(chatId: string): StopTyping;

  /** Rejects with {@link ChannelStartRetrying} when it keeps trying by itself. */
  start(): Promise<void>;

  /** False while such a start is still retrying: nothing can be sent through it yet. */
  reachable?(): boolean;

  /**
   * Synchronous and waits on nothing, so the Agent closes the whole fleet in
   * one tick. Refuses only work not started (see quiesce()); outbound keeps
   * working while turns drain.
   */
  closeIngestion(): void;

  /**
   * Wait for rows mid-parse to hand themselves to the agent: they may already
   * be acknowledged, so they must complete into the batcher before it drains.
   * Bounded by the caller; must not throw for ordinary failures.
   */
  quiesce(): Promise<void>;

  /** Slow and fallible (grammY's last `getUpdates` rides a 120 s timeout), so it runs last; nothing durable may wait behind it. */
  teardown(): Promise<void>;

  /** For one channel alone (tests, scripts); `Agent.stop()` interleaves the phases across channels instead. */
  stop(): Promise<void>;
}
