import { describeError, shortErrorMessage } from "../error-text.js";

export interface ImageAttachment {
  /** Base64-encoded image data */
  data: string;
  /** MIME type (e.g. "image/jpeg", "image/png") */
  mediaType: string;
  /** Absolute path on disk if the channel persisted the image (saveInboundImages). */
  savedPath?: string;
  /**
   * True when the source channel marked this image as a sticker (iMessage
   * chat.db `attachment.is_sticker`). Stickers get their own inline marker so
   * the agent knows a sticker arrived — and can resend the saved copy as one —
   * instead of seeing an indistinguishable "image".
   */
  isSticker?: boolean;
  /**
   * True when this image arrived as HEIC and the `sips` conversion failed —
   * including the case it was killed at its deadline. `data` then holds the
   * ORIGINAL (probably undisplayable) bytes, so the channel appends a note to
   * the inline marker rather than handing the agent an invisible image.
   */
  conversionFailed?: boolean;
}

export interface DocumentAttachment {
  /** Base64-encoded document data */
  data: string;
  /** MIME type (e.g. "application/pdf") */
  mediaType: string;
  /** Original filename if the channel exposed one (Telegram document, etc.). */
  filename?: string;
  /** Absolute path on disk if the channel persisted the document. */
  savedPath?: string;
}

export interface IncomingMessage {
  /** Unique message ID from the source channel */
  id: string;
  /** Channel-specific chat/conversation ID */
  chatId: string;
  /** Display name of the sender */
  senderName: string;
  /**
   * Provider-verified stable sender identifier (Telegram user id, normalized
   * iMessage handle address). Unlike `senderName` it survives profile renames
   * and is safe to key identity resolution on. Absent when the provider did
   * not expose a sender handle.
   */
  senderId?: string;
  /** Message text content */
  text: string;
  /** Optional image attachments */
  images?: ImageAttachment[];
  /** Optional document attachments (PDFs, etc.) */
  documents?: DocumentAttachment[];
  /** Unix timestamp in milliseconds */
  timestamp: number;
  /** Whether this message is from a group chat */
  isGroup?: boolean;
  /** Whether the bot was mentioned or replied to */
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
  /** Group chat title */
  chatTitle?: string;
  /**
   * Distinguishes two hand-offs that deliberately share a provider `id` — an
   * iMessage attachment follow-up reuses its original message's GUID so
   * replies and reactions still target it. The durable inbox dedups on
   * (channel, chatId, id, inboxKey), so without this the follow-up would be
   * acknowledged and dropped as a duplicate of the original. Absent for an
   * ordinary message.
   */
  inboxKey?: string;
  /**
   * This message IS a reaction (an iMessage tapback, a Telegram reaction, a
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
  /** Chat/conversation to send to */
  chatId: string;
  /** Message text content */
  text: string;
  /** Optional: message ID to reply to */
  replyTo?: string;
  /**
   * Optional: file path to send as photo. ABSOLUTE: the senders anchor a
   * relative `MEDIA:` path at the workspace (anchorAttachmentPath) before it
   * gets here, and a channel refuses one that is still relative rather than
   * open it against the daemon's cwd.
   */
  photo?: string;
  /**
   * Optional: sticker to send. The value is channel-bound and discriminated
   * by shape at the channel layer: a Telegram `file_id` (URL-safe-base64-ish,
   * never starts with `/` or `~`) resends a sticker Telegram already hosts; a
   * local image path (always starts with `/` or `~`) sends a native iMessage
   * sticker. Each channel routes its own shape and drops the other — a
   * file_id is only meaningful on the channel it came from. The senders pass
   * the value on as written: a file_id must not be touched, and iMessage
   * refuses a value that is not an absolute or `~` path.
   */
  sticker?: string;
  /**
   * Optional: iMessage expressive-send effect for this message's text (one of
   * IMESSAGE_SEND_EFFECTS). A delivery property, not a payload — channels that
   * cannot render effects (Telegram, the AppleScript fallback) ignore the
   * field entirely; it must never be rendered into visible message text.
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
 * Expressive-send effect names accepted by OutgoingMessage.effect — the
 * friendly names imsg's `send.rich` expands to Apple effect bundle ids
 * (imsg ExpressiveSendEffect.expand). The first four are bubble effects
 * (rendered on the bubble itself); the rest are full-screen effects.
 */
export const IMESSAGE_SEND_EFFECTS = [
  "impact", "loud", "gentle", "invisibleink",
  "confetti", "lasers", "fireworks", "balloons", "sparkles",
  "spotlight", "echo", "love", "celebration",
] as const;

/**
 * PROVABLY UNDELIVERED. A send can fail in two very different ways, and the
 * difference decides whether the caller may try again by another route.
 *
 *  - DEFINITE: the channel can prove nothing reached the owner — the file
 *    could not even be read, or the provider answered and the answer was no
 *    (a Bot API error response, an imsg RPC error response). Retrying the
 *    text by another route is safe.
 *  - AMBIGUOUS: a timeout, a dead child, a dropped connection. The message
 *    may already be on the phone; a retry is the duplicate both channels
 *    already refuse to risk on their own fallbacks.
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
 * NOTHING SENT — stronger than DEFINITE. A definite failure proves the call
 * that failed delivered nothing; it says nothing about the calls the same
 * `send()` made BEFORE it. A long text goes out as several chunks, and a
 * refusal on chunk 2 is definite while chunk 1 is already on the phone.
 *
 * A channel marks an error NOTHING SENT only when the failing `send()` put
 * nothing at all on the wire — the first provider call was refused, or a local
 * check failed before any call. This is the only failure the turn pipeline
 * will re-send a whole block for: anything weaker risks a duplicate.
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
 * PARTLY SENT: a multi-part send (chunked text) failed after `sent` of its
 * `total` parts had already gone out. Lets the turn pipeline tell the next
 * turn what actually arrived instead of "unknown".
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
 * Thrown by a channel that found an attachment file unreadable BEFORE any
 * request went out. Definite by construction (see `markDefiniteFailure`).
 */
export class AttachmentUnreadableError extends Error {
  readonly code = "ENOENT";
  /** `message` overrides the default for a value that is unreadable for a
   *  reason other than "not on disk" — a channel-bound sticker id handed to
   *  a channel that can only send files, say, where "Attachment file not
   *  found: CAACAgQ…" reads as a missing path and sends the reader hunting
   *  for a file that was never named. */
  constructor(readonly path: string, message?: string) {
    super(message ?? `Attachment file not found: ${path}`);
    this.name = "AttachmentUnreadableError";
    markDefiniteFailure(this);
  }
}

/**
 * Thrown by a channel whose captioned-picture send is TWO provider calls
 * (imsg: the attachment, then its caption; Telegram: a photo, then an
 * over-limit caption as text) and failed on the second after the first had
 * resolved. `shipped` says what is known delivered; `failure` is the second
 * call's error, with its own definite/ambiguous character intact.
 */
export class PartialSendError extends Error {
  /** Full diagnostic of `failure` (stderr, RPC data, …), for logs only. */
  readonly detail: string;

  constructor(readonly failure: unknown, readonly shipped: { photo: boolean }) {
    // Short form in the message (it can be shown); full detail for the log.
    super(`Send partly delivered: ${shortErrorMessage(failure)}`, { cause: failure });
    this.name = "PartialSendError";
    this.detail = describeError(failure);
  }
}

/**
 * What a channel reports back about a send the caller cannot otherwise see.
 *
 * Only `replyTo` needs reporting today. Threading support is per message KIND,
 * not per channel: iMessage can thread text (`send.rich`) and attachments
 * (`send.attachment`), both bridge-only, but stickers never (`send.sticker`
 * takes no `reply_to`, and the bridge's `stickerReplyTo` selector is absent).
 * A channel that silently drops the target strands the whole turn unthreaded,
 * because the delivery pipeline attaches it to exactly one message and would
 * consider it spent.
 */
export interface SendResult {
  /**
   * Whether the requested `replyTo` was actually applied to a message that
   * shipped. Set it to `false` — and only then — when the caller asked to
   * thread and this send could not (unsupported kind, bridge down, nothing
   * shipped at all); the pipeline then keeps the target for the next send.
   * Omit the field (or return nothing) when the target was honoured, when no
   * `replyTo` was requested, or when threading is not a concept here.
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
  /** Plain text content. */
  text: string;
  /** Display name of the sender (absent for our own messages). */
  senderName?: string;
  /** Unix timestamp in milliseconds. */
  timestamp: number;
  /** Whether the message was sent by us. */
  fromMe: boolean;
}
export interface StopTypingOptions {
  /** Clear the remote typing indicator immediately when the channel supports it. */
  clear?: boolean;
}

export type StopTyping = (options?: StopTypingOptions) => void | Promise<void>;

/**
 * Inbound hand-off. Resolves to whether the agent ACCEPTED custody of the
 * message — `true` means "it is now the agent's problem: it will be processed,
 * or recorded in the transcript as deliberately not processed". `false` means
 * the agent refused it (shutdown drain already past), so nothing downstream
 * remembers it and the channel must NOT acknowledge it: no dedupe record, no
 * cursor advance. A channel that ignores the answer turns a refusal into a
 * silent drop, which is the exact failure this signature exists to prevent.
 *
 * A throw is a different, harder failure (the hand-off itself broke) and stays
 * a throw — channels treat it as "row not handled" and replay.
 */
export type MessageHandler = (message: IncomingMessage) => Promise<boolean>;
/**
 * Slash command handler. `senderId` is the channel's provider-verified sender
 * identifier (Telegram user id, iMessage handle address) — unlike
 * `senderName` (a display name), it is safe to use for owner checks.
 */
export type CommandHandler = (command: string, chatId: string, senderName: string, args?: string, senderId?: string) => Promise<void>;

/**
 * "Would the agent accept a message from this chat at all?" — asked by a
 * channel BEFORE it does expensive work on an inbound message that the agent
 * is going to throw away anyway.
 *
 * The allowlist decision itself stays where it has always been, in
 * `Agent.enqueueMessage`: this predicate is an OPTIMISATION, not the gate. A
 * channel that is told `false` must still dispatch the message (text-only,
 * without whatever it declined to fetch) so the agent makes — and logs — the
 * real custody decision. Skipping the dispatch would delete the audit trail
 * and, for a group, the `groupSecret` activation path that runs through it.
 *
 * Deliberately conservative in both directions: `true` is not permission to
 * deliver, and `false` is only a reason not to spend. Channels that register
 * no predicate stay fully permissive.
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
  | { kind: "imsgMessageSkipped"; sender: string; at: number };

/** The owner-notice path a channel is handed; resolves false when nothing was delivered. */
export type OwnerNotify = (notice: ChannelFaultNotice) => Promise<boolean>;

export interface Channel {
  /** Channel identifier (e.g. "telegram", "imessage") */
  readonly name: string;
  /**
   * True when a THROWN hand-off makes this channel deliver the same message
   * again (imsg: the rowid cursor is not advanced and the row replays). The
   * agent relies on it when it cannot persist a message: it refuses custody
   * by throwing and lets the redelivery carry it. A channel that already
   * acknowledged the message before the hand-off (Telegram) leaves this unset.
   */
  readonly redeliversUnacknowledged?: boolean;

  /** Register a handler for incoming messages */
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
  /** Delete a message the OWNER sent from the chat itself, where the platform
   *  lets a bot do that (Telegram private chats). The credential broker uses it
   *  on a message that may carry a value. Throws when the platform refuses. */
  deleteInboundMessage?(chatId: string, messageId: string): Promise<void>;

  /** Register a handler for slash commands */
  onCommand(handler: CommandHandler): void;

  /**
   * Web only: file an attachment (`MEDIA:` path) that the session `sessionKey`
   * delivered on ANOTHER channel, under `ref` (the `mediaRef` its transcript
   * record carries), so the web history shows it instead of "no longer
   * available". Best effort, never throws; ignores sessions the web does not
   * mirror. The path has already passed that delivery's own private-memory
   * and group checks; the store asks the private-memory question again.
   */
  mirrorMedia?(sessionKey: string, ref: string, path: string, opts?: { harnessMade?: boolean }): void;

  /**
   * Register the predicate a channel may consult before spending real
   * resources (a remote download, a conversion, a write to disk) on an inbound
   * message. Optional on both sides: the Agent registers one for every channel
   * it adds, and a channel that does no such pre-dispatch work simply does not
   * implement the method. See AdmissionPredicate — it never replaces the
   * agent-side allowlist check.
   */
  onAdmission?(predicate: AdmissionPredicate): void;

  /**
   * Register how this channel tells the owner about a fault in the channel
   * itself, one it cannot fix on its own (imsg: the -32004 lane restarts ran
   * out). The Agent registers its owner-notice path; resolving false means
   * nothing was delivered. Optional on both sides.
   */
  onOwnerNotice?(notify: OwnerNotify): void;

  /**
   * Send a message through this channel.
   *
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
   * Send text and files as ONE grouped message, parts in the order given
   * (imsg `send.multipart`). All or nothing as far as the caller can tell:
   * resolving means every part went out. A DEFINITE failure
   * (`isDefiniteFailure` / `markNothingSent`) proves nothing went out, and the
   * caller may send the pieces separately instead; any other failure may have
   * delivered, and nothing is sent again. No reply target: the caller keeps the
   * separate path for a block that must thread.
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

  /** Rename a group chat/conversation, if supported by the channel. */
  setChatTitle?(chatId: string, title: string): Promise<void>;

  /** React/tapback to a specific provider message, if supported by the channel. */
  reactToMessage?(chatId: string, messageId: string, reaction: MessageReaction, remove?: boolean): Promise<void>;

  /**
   * Edit the text of a message we previously sent, if supported by the
   * channel. The time windows are the provider's own: Telegram ~48h for bot
   * messages; iMessage 15 minutes, which is Apple's limit and applies however
   * the edit is delivered.
   *
   * Declaring the method is not the same as the edit landing. The iMessage
   * implementation drives Apple's IMCore through the imsg bridge (`imsg
   * launch`) and gates every call on a startup selector probe: Apple removed
   * both edit selectors OS-wide in macOS 26, so there the channel refuses with
   * an explicit error instead of calling IMCore blindly. Implementers should
   * do the same — surface an unsupported edit as a thrown error the caller can
   * report, never a silent no-op.
   */
  editMessage?(chatId: string, messageId: string, text: string): Promise<void>;

  /**
   * Unsend/delete a message we previously sent, if supported by the channel.
   * The time windows are the provider's own: Telegram ~48h for bot messages;
   * iMessage 2 minutes, which is Apple's limit. Visibility differs too —
   * Telegram deletion is silent, while iMessage shows recipients a "message
   * was unsent" notice.
   *
   * The iMessage implementation needs the imsg IMCore bridge (`imsg launch`)
   * for this; unlike edit it is not blocked on macOS 26.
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

  /** Show typing indicator. Returns a stop function. */
  startTyping(chatId: string): StopTyping;

  /** Start listening for messages */
  start(): Promise<void>;

  /**
   * Shut the inbound door. SYNCHRONOUS and I/O-free by contract: it may only
   * flip an in-memory flag and clear timers. The Agent calls it on every
   * channel before it does anything else, so "no new work can enter" is true
   * for the whole fleet in one turn of the event loop, with nothing that can
   * stall or reject in between.
   *
   * It refuses only work that has NOT STARTED. Anything already inside the
   * channel's parse path keeps going — see quiesce().
   *
   * Outbound must keep working: the agent is still draining turns whose blocks
   * have to reach the user. Physical teardown belongs in teardown().
   */
  closeIngestion(): void;

  /**
   * Wait for work already inside the parse path (attachment download, HEIC
   * conversion, middleware) to finish handing itself to the agent.
   *
   * This is the half of shutdown that `closeIngestion` cannot cover: a row
   * that passed the entry guard a moment before stop() landed is mid-parse,
   * and neither refusing it later (it may already be acknowledged) nor
   * abandoning it (it is gone) is acceptable. Letting it complete INTO the
   * batcher, before the batcher is drained, is what makes it recoverable.
   *
   * Bounded by the caller, and must not throw for ordinary in-flight failures.
   */
  quiesce(): Promise<void>;

  /**
   * Release the physical resources: kill the child process, end the polling
   * connection, close file handles.
   *
   * Slow and fallible by nature (grammY's final `getUpdates` rides a 500 s
   * client timeout), which is exactly why it is last: nothing durable may wait
   * behind it. After this the channel can no longer send, so it runs only once
   * the agent has finished draining.
   */
  teardown(): Promise<void>;

  /**
   * The whole sequence, for callers shutting one channel down on its own
   * (tests, scripts). `Agent.stop()` does NOT call this — it interleaves the
   * phases across all channels, with the batcher drain and the manager stop
   * sandwiched between quiesce and teardown.
   */
  stop(): Promise<void>;
}
