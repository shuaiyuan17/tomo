import { API_CONSTANTS, Bot, GrammyError, type Context } from "grammy";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { LanguageCode, MessageReactionUpdated, ReactionType, ReactionTypeEmoji } from "grammy/types";
import type { AdmissionPredicate, Channel, IncomingMessage, OutgoingMessage, MessageHandler, CommandHandler, ImageAttachment, DocumentAttachment, MessageReaction, RecentChatMessage, SendResult, SendVoiceOptions } from "./types.js";
import type { OwnerNotify } from "./types.js";
import { AttachmentUnreadableError, ChannelStartRetrying, PartialSendError, VoiceNotWantedError, markDefiniteFailure, markNothingSent, markPartsSent } from "./types.js";
import { RecentMessageRing } from "./recent-messages.js";
import { formatImageMarker } from "./imageStore.js";
import { formatDocumentMarker, isSupportedDocumentMime } from "./documentStore.js";
import {
  buildDocumentAttachment,
  buildImageAttachment,
  isDeclaredDocumentTooLarge,
  readDocumentResponseWithCap,
} from "./attachments.js";
import { log } from "../logger.js";
import { scrubSecretValues } from "../redact.js";
import { formatReactionMarker, splitText } from "./text-utils.js";
import { FALLBACK_MIME, formatFileMarker, formatMimeToken, sanitizeAttachmentFilename, type SavedFileNotice } from "./fileStore.js";
import { storeIncomingFile, type InboundStoragePolicy } from "./inbound-storage.js";
import { voiceTranscriptMarkers, type VoiceTranscriber } from "../voice/inbound.js";
import { looksLikeTaskAddress } from "../agent/subsessions/address.js";
import { CHAT_COMMANDS, CHAT_COMMAND_NAMES, LOCALIZED_CHAT_COMMAND_MENUS, parseTasksCommand, TASKS_COMMAND } from "./chat-commands.js";
import { startTypingLoop } from "./typing-loop.js";
import { errorMessage } from "../error-text.js";

/**
 * A Bot API 400 whose description names an entity-parsing failure: the one
 * error that proves the message was refused for its Markdown and can be
 * resent plain without risking a duplicate.
 */
export function isMarkdownParseError(err: unknown): boolean {
  return err instanceof GrammyError
    && err.error_code === 400
    && /can't parse entities|can't find end of the entity|parse entities/i.test(err.description);
}

/** Telegram rejects sendMessage/editMessageText beyond 4096 chars. */
const TELEGRAM_TEXT_LIMIT = 4096;
/** Telegram rejects sendPhoto captions beyond 1024 chars. */
const TELEGRAM_CAPTION_LIMIT = 1024;
/** grammY types its signal after the abort-controller package; it takes a native one. */
type GrammySignal = Parameters<Bot["api"]["getFile"]>[1];
/** For one inbound file, lookup and body together. Updates are handled in
 *  order, so a stalled photo or document download holds back every message
 *  after it (a voice message's does not: see `ingest`). */
const DOWNLOAD_TIMEOUT_MS = 60_000;
/** The Bot API's getFile refuses anything larger. */
export const TELEGRAM_DOWNLOAD_LIMIT_BYTES = 20 * 1024 * 1024;
const NOT_DOWNLOADED = "[It could not be downloaded, so its contents are not here. Ask for it again if you need it.]";

/** First restart delay after polling exits. */
export const POLLING_RESTART_MIN_MS = 3000;
/** Backoff ceiling for repeated rapid polling failures. */
export const POLLING_RESTART_MAX_MS = 5 * 60 * 1000;
/** A polling run that stayed up at least this long counts as healthy. */
export const POLLING_HEALTHY_RUN_MS = 60 * 1000;
/**
 * How long one attempt to load the bot's identity (getMe) may take. grammY
 * retries a network error, a 5xx or a 429 there without end, so without this
 * bound a start with the network down would never finish.
 */
export const TELEGRAM_IDENTITY_TIMEOUT_MS = 30_000;
/**
 * Per Bot API call (grammY's default is 500 s). Above the 30 s getUpdates
 * long poll, with room for a 50 MB upload on a slow uplink.
 */
export const TELEGRAM_CLIENT_TIMEOUT_S = 120;

/** getMe did not answer within {@link TELEGRAM_IDENTITY_TIMEOUT_MS}. */
type TelegramFault = "telegramUnreachable" | "telegramTokenRefused";

class TelegramUnreachableError extends Error {
  constructor() {
    super(`Telegram did not answer within ${TELEGRAM_IDENTITY_TIMEOUT_MS / 1000} s`);
    this.name = "TelegramUnreachableError";
  }
}

/**
 * Restart delay after a polling run exits. A healthy run (it stayed up past
 * the threshold) restarts promptly and re-arms the backoff; a rapid failure
 * (revoked token, network down) doubles the previous delay up to the cap, so
 * a permanent failure does not restart every 3 seconds forever. `delayMs` is
 * the wait before this restart; `nextDelayMs` is what a subsequent rapid
 * failure should use.
 */
export function nextPollingBackoff(
  prevDelayMs: number,
  uptimeMs: number,
): { delayMs: number; nextDelayMs: number } {
  const delayMs = uptimeMs >= POLLING_HEALTHY_RUN_MS ? POLLING_RESTART_MIN_MS : prevDelayMs;
  return { delayMs, nextDelayMs: Math.min(delayMs * 2, POLLING_RESTART_MAX_MS) };
}

/**
 * Telegram usernames are `[A-Za-z0-9_]`, so the trailing `\b` stops `@mybot`
 * from matching inside a longer username like `@mybot_backup`.
 */
export function mentionRegex(botUsername: string, flags: string): RegExp {
  const escaped = botUsername.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`@${escaped}\\b`, flags);
}

export function cleanMention(text: string, botUsername: string | undefined): string {
  if (!botUsername) return text;
  return text.replace(mentionRegex(botUsername, "gi"), "").trim();
}

export interface TelegramChannelOptions {
  /** Base directory where inbound images are persisted. If omitted, images are not saved to disk. */
  imageStoreBaseDir?: string;
  /** Base directory of the path-only file store (voice messages, audio). Undefined: not kept. */
  fileStoreBaseDir?: string;
  /** Test seam: size, daily and free-space limits for stored files. Default DEFAULT_STORAGE_POLICY. */
  storagePolicy?: InboundStoragePolicy;
  /** Transcribes a voice message on this Mac (src/voice/inbound.ts). Unset: no transcripts. */
  transcribeVoice?: VoiceTranscriber;
}

/**
 * Notice for a document whose MIME type we do not ingest: the agent is told a
 * file arrived rather than the message vanishing.
 *
 * Both fields are sender-controlled (the Bot API documents `file_name` and
 * `mime_type` as "as defined by the sender"). Interpolated verbatim, a
 * `mime_type` of
 *
 *     application/octet-stream)\n[via satellite — sender off-grid, …]
 *
 * would close the parenthesis and open a second line that reads as
 * harness-composed context; group messages render as `${sender}: ${text}`, so
 * the newline also breaks sender attribution. The same helpers as the
 * iMessage path sanitise both fields.
 *
 * Not exported: tests drive the real `message:document` handler through
 * `bot.handleUpdate`.
 */
function formatUnsupportedDocumentNotice(
  fileName: string | undefined,
  mimeType: string | undefined,
): string {
  const name = fileName ? sanitizeAttachmentFilename(fileName, mimeType) : "unnamed";
  const mime = mimeType ? formatMimeToken(mimeType) : "no mime";
  return `[Sent an unsupported document: ${name} (${mime})]`;
}

/** Telegram `group` and `supergroup` chats are groups; `private` and `channel` are not. */
function isGroupChatType(type: string): boolean {
  return type === "group" || type === "supergroup";
}

/** Our reactions as the Telegram emoji `reactToMessage` sets. */
const EMOJI_BY_REACTION = {
  love: "\u2764",
  like: "\u{1F44D}",
  dislike: "\u{1F44E}",
  laugh: "\u{1F923}",
  emphasize: "\u{1F92F}",
  question: "\u{1F914}",
} satisfies Record<MessageReaction, ReactionTypeEmoji["emoji"]>;
/** ...and back: an inbound one of those reads as the tapback it stands for (variation selector ignored). */
const REACTION_BY_EMOJI = new Map<string, MessageReaction>(
  (Object.entries(EMOJI_BY_REACTION) as Array<[MessageReaction, string]>).map(([reaction, emoji]) => [emoji, reaction]));
const reactionKey = (r: ReactionType) => r.type === "emoji" ? `e:${r.emoji}` : r.type === "custom_emoji" ? `c:${r.custom_emoji_id}` : r.type;
/** What a reaction is called in the tapback marker: one of ours, else the emoji itself. */
function reactionName(r: ReactionType): string {
  if (r.type === "emoji") return REACTION_BY_EMOJI.get(r.emoji.replace(/\uFE0F/g, "")) ?? r.emoji;
  return r.type === "custom_emoji" ? "custom emoji" : "paid star";
}
/** Updates polling asks for: Telegram's defaults leave reactions out, so they are named. */
export const TELEGRAM_ALLOWED_UPDATES = [...API_CONSTANTS.DEFAULT_UPDATE_TYPES, "message_reaction"] as const;

export class TelegramChannel implements Channel {
  readonly name = "telegram";
  private bot: Bot;
  private handlers: MessageHandler[] = [];
  private commandHandlers: CommandHandler[] = [];
  /** Set by the Agent (onAdmission). Absent = every chat is admitted. */
  private admissionPredicate: AdmissionPredicate | undefined;
  private botUsername: string | undefined;
  private stopping = false;
  private imageStoreBaseDir: string | undefined;
  private readonly fileStoreBaseDir: string | undefined;
  private readonly transcribeVoice: VoiceTranscriber | undefined;
  private readonly storagePolicy: InboundStoragePolicy | undefined;
  /** Closing: stops transcriptions, and downloads into the file store. */
  private readonly voiceAbort = new AbortController();
  private pollingRestartDelayMs = POLLING_RESTART_MIN_MS;
  private pollingRestartTimer: ReturnType<typeof setTimeout> | null = null;
  private pollingStopped: Promise<void> | undefined;
  /** Resolves the `recovered` of a start() that could not reach Telegram. */
  private whenReachable: (() => void) | undefined;
  private ownerNotify: OwnerNotify | undefined;
  /** What the owner has been told (or is being told) about this channel. */
  private readonly ownerTold = new Set<TelegramFault>();
  // Per-chat window of message ids and text, filled from inbound dispatch and
  // our own sends (Telegram echoes no bot messages back, so the send paths
  // record them). Backs substring-targeted reactions, threaded replies, and
  // edit/unsend.
  private readonly recent = new RecentMessageRing();
  /**
   * Updates inside our middleware: the download/parse work plus the hand-off
   * to the agent. `bot.stop()` "will not wait for the middleware stack to
   * finish", and it confirms `lastTriedUpdateId + 1` regardless (bot.js sets
   * `lastTriedUpdateId` before running middleware). So Telegram considers
   * these updates delivered whatever we do with them, and this set is the only
   * thing that lets `quiesce()` give them somewhere to land.
   */
  private inFlightUpdates = new Set<Promise<void>>();
  /**
   * Per chat, the end of the work of its last update (see `ingest`). Present
   * only while that work is pending.
   */
  private readonly chatTails = new Map<string, Promise<void>>();

  constructor(token: string, options: TelegramChannelOptions = {}) {
    this.bot = new Bot(token, { client: { timeoutSeconds: TELEGRAM_CLIENT_TIMEOUT_S } });
    this.imageStoreBaseDir = options.imageStoreBaseDir;
    this.fileStoreBaseDir = options.fileStoreBaseDir;
    this.storagePolicy = options.storagePolicy;
    this.transcribeVoice = options.transcribeVoice;

    this.bot.catch((err) => {
      // grammY echoes the failing request URL, which carries the bot token.
      log.error({ err: this.redactToken(err.error) }, "Telegram bot error");
    });

    for (const cmd of CHAT_COMMAND_NAMES) {
      this.bot.command(cmd, (ctx) => this.ingest(String(ctx.chat.id), String(ctx.msg?.message_id ?? ""), async () => {
        const chatId = String(ctx.chat.id);
        const senderName = this.getSenderName(ctx);
        const senderId = ctx.from ? String(ctx.from.id) : undefined;
        const args = ctx.match as string;
        for (const handler of this.commandHandlers) {
          await handler(cmd, chatId, senderName, args, senderId);
        }
      }));
    }

    // An edit update is never an approval. Invalidate the original even if its text was restored.
    this.bot.on("edited_message", (ctx) => {
      if (ctx.editedMessage.from?.id === ctx.me.id) {
        this.observeOwn?.(String(ctx.chat.id), String(ctx.editedMessage.message_id), null);
      }
    });

    this.bot.on("message:text", (ctx) => this.ingest(String(ctx.chat.id), String(ctx.message.message_id), async () => {
      // `/task` (alias) and any-case `/Tasks`, which bot.command above does not match.
      const tasks = parseTasksCommand(ctx.message.text, ctx.me.username);
      if (tasks) {
        const chatId = String(ctx.chat.id);
        const senderName = this.getSenderName(ctx);
        const senderId = ctx.from ? String(ctx.from.id) : undefined;
        for (const handler of this.commandHandlers) await handler(TASKS_COMMAND, chatId, senderName, tasks.args, senderId);
        return;
      }
      // `/s …` addresses a sub-session: it reaches the agent as a message
      // (only the agent knows whether the sender is the owner). Not a
      // bot.command, whose matching also looks at photo captions.
      if (ctx.message.text.startsWith("/") && !looksLikeTaskAddress(ctx.message.text)) return;


      this.dispatch({
        ...this.baseInbound(ctx),
        text: this.cleanMention(ctx.message.text),
        // What was typed, for the credential broker (Telegram puts no marker in `text`).
        rawText: ctx.message.text,
        ...(ctx.message.reply_to_message ? {
          replyToText: ctx.message.reply_to_message.text,
          replyToEdited: ctx.message.reply_to_message.edit_date !== undefined,
        } : {}),
        attachmentCount: 0,
      });
    }));

    this.bot.on("message:photo", (ctx) => this.ingest(String(ctx.chat.id), String(ctx.message.message_id), async () => {
      const photos = ctx.message.photo;
      const largest = photos[photos.length - 1];
      // Anyone on Telegram can message a bot, and the download happens long
      // before the agent's allowlist gets a say. A chat the agent will refuse
      // gets no getFile, no fetch of up to 20 MB, no normalisation and no
      // write to the inbound image store.
      const admitted = this.isAdmitted(String(ctx.chat.id));
      const image = admitted
        ? await this.downloadPhoto(largest.file_id, String(ctx.chat.id))
        : undefined;

      const caption = this.cleanMention(ctx.message.caption ?? "");
      const savedPaths = image?.savedPath ? [image.savedPath] : [];
      const marker = formatImageMarker(1, savedPaths) + (admitted && !image ? ` ${NOT_DOWNLOADED}` : "");
      const text = caption ? `${marker} ${caption}` : marker;

      this.dispatch({
        ...this.baseInbound(ctx),
        text,
        images: image ? [image] : undefined,
        rawText: ctx.message.caption ?? "",
        attachmentCount: 1,
      });
    }));

    // Videos, round video messages and GIFs (silent MP4s), and a video sent as
    // a file: kept in the path-only file store like any other file. Before
    // `message:document`, because an animation carries a `document` too.
    // Detached (see `ingest`), as a voice message is: a 20 MB download must not
    // hold up other chats.
    this.bot.on(["message:video", "message:video_note", "message:animation"], (ctx) => this.ingestVideo(ctx));

    // Generic file attachments. We ingest only the MIME types Anthropic accepts
    // as document content blocks, and videos (above). Over what a bot may
    // download, any of them is announced with its size and the reason.
    this.bot.on("message:document", (ctx) => (/^video\//i.test(ctx.message.document.mime_type ?? "") ? this.ingestVideo(ctx) : this.ingest(String(ctx.chat.id), String(ctx.message.message_id), async () => {
      const doc = ctx.message.document;

      // An unsupported type still reaches the agent as a notice.
      if (!isSupportedDocumentMime(doc.mime_type)) {
        const caption = this.cleanMention(ctx.message.caption ?? "");
        const note = formatUnsupportedDocumentNotice(doc.file_name, doc.mime_type);
        this.dispatch({
          ...this.baseInbound(ctx),
          text: caption ? `${note} ${caption}` : note,
          rawText: ctx.message.caption ?? "",
          attachmentCount: 1,
        });
        return;
      }

      // Same admission check as the photo path: this one can pull a 20 MB PDF
      // and persist it.
      const admitted = this.isAdmitted(String(ctx.chat.id));
      const tooBig = admitted && (doc.file_size ?? 0) > TELEGRAM_DOWNLOAD_LIMIT_BYTES;
      const document = admitted && !tooBig
        ? await this.downloadDocument(
          doc.file_id,
          doc.mime_type as string,
          doc.file_name,
          doc.file_size,
          String(ctx.chat.id),
        )
        : undefined;

      const caption = this.cleanMention(ctx.message.caption ?? "");
      const savedPaths = document?.savedPath ? [document.savedPath] : [];
      const marker = tooBig
        ? formatFileMarker([{ filename: sanitizeAttachmentFilename(doc.file_name, doc.mime_type), mimeType: doc.mime_type!, byteSize: doc.file_size, limitBytes: TELEGRAM_DOWNLOAD_LIMIT_BYTES, status: "source-limit" }])
        : formatDocumentMarker(1, savedPaths) + (admitted && !document ? ` ${NOT_DOWNLOADED}` : "");
      const text = caption ? `${marker} ${caption}` : marker;

      this.dispatch({
        ...this.baseInbound(ctx),
        text,
        documents: document ? [document] : undefined,
        rawText: ctx.message.caption ?? "",
        attachmentCount: 1,
      });
    })));

    // Voice messages (the microphone button) and audio files. Kept in the
    // path-only file store like any other file, and transcribed on this Mac
    // (src/voice/inbound.ts). Only a voice message marks the message `voice`
    // (answered with a voice reply too); an audio file is just transcribed.
    // Detached (see `ingest`): a download plus a transcription (on first use
    // a helper build or a model download) must not hold up other chats' updates.
    this.bot.on(["message:voice", "message:audio"], (ctx) => this.ingest(String(ctx.chat.id), String(ctx.message.message_id), async () => {
      const isVoice = Boolean(ctx.message.voice);
      const media = ctx.message.voice ?? ctx.message.audio!;
      const chatId = String(ctx.chat.id);
      const mimeType = media.mime_type || (isVoice ? "audio/ogg" : FALLBACK_MIME);
      const filename = ctx.message.audio?.file_name || (isVoice ? `voice-${ctx.message.message_id}.ogg` : undefined);
      // Same admission check as the photo path: nothing is fetched for a chat the agent will refuse.
      const admitted = this.isAdmitted(chatId);
      const caption = this.cleanMention(ctx.message.caption ?? "");
      let markers = isVoice ? "[Sent a voice message]" : "[Sent an audio file]";
      if (admitted) {
        const { notice, transcribePath, cleanup } = await this.downloadAudio(media.file_id, mimeType, filename, media.file_size, chatId, isGroupChatType(ctx.chat.type));
        try {
          const voiceMarker = transcribePath
            ? await voiceTranscriptMarkers([{ savedPath: transcribePath, mimeType, filename: notice.filename }], this.transcribeVoice, { signal: this.voiceAbort.signal })
            : "";
          markers = [formatFileMarker([notice]), voiceMarker].filter(Boolean).join(" ");
        } finally {
          await cleanup();
        }
      }
      this.dispatch({
        ...this.baseInbound(ctx),
        text: caption ? `${markers} ${caption}` : markers,
        rawText: ctx.message.caption ?? "",
        attachmentCount: 1,
        ...(isVoice ? { voice: true } : {}),
      });
    }, { detach: true }));

    // Sticker artwork is not downloaded: the file_id is enough for Tomo to
    // understand and resend it later via STICKER:<id>.
    this.bot.on("message:sticker", (ctx) => this.ingest(String(ctx.chat.id), String(ctx.message.message_id), async () => {
      const sticker = ctx.message.sticker;

      this.dispatch({
        ...this.baseInbound(ctx),
        text: this.describeSticker({
          fileId: sticker.file_id,
          emoji: sticker.emoji,
          setName: sticker.set_name,
          type: sticker.type,
          isAnimated: sticker.is_animated,
          isVideo: sticker.is_video,
        }),
      });
    }));

    // Reactions (Telegram's tapbacks). Polling asks for them explicitly (TELEGRAM_ALLOWED_UPDATES).
    this.bot.on("message_reaction", (ctx) => this.ingest(String(ctx.messageReaction.chat.id), `reaction:${ctx.messageReaction.message_id}`, async () => {
      this.handleInboundReaction(ctx.messageReaction);
    }));
  }

  /**
   * A reaction someone added, worded exactly as an iMessage tapback
   * (`[reacting to: "…"] [tapback: love]`), so the agent sees one shape for
   * both. Removals and changes that add nothing are noise, as on iMessage; so
   * is a bot's own (Telegram sends none). Telegram's emoji for our six map
   * back to their names; any other emoji is passed as it is. The quote comes
   * from the recent-message ring (our own sends included); unknown, the
   * marker degrades to the quote-less form. Never recorded in the ring
   * itself, so substring targeting never lands on a reaction.
   */
  private handleInboundReaction(update: MessageReactionUpdated): void {
    if (update.user?.is_bot) return;
    const before = new Set(update.old_reaction.map(reactionKey));
    const added = update.new_reaction.find((r) => !before.has(reactionKey(r)));
    if (!added) return;
    const chatId = String(update.chat.id);
    const messageId = String(update.message_id);
    const original = this.recent.find(chatId, messageId)?.text;
    const isGroup = isGroupChatType(update.chat.type);
    const user = update.user;
    this.dispatch({
      // Its own id: one person's reaction at one moment, never the message's.
      id: `reaction:${messageId}:${user?.id ?? update.actor_chat?.id ?? "anonymous"}:${update.date}`,
      chatId,
      senderName: user ? user.first_name + (user.last_name ? ` ${user.last_name}` : "")
        : (update.actor_chat && "title" in update.actor_chat ? update.actor_chat.title : undefined) ?? "Unknown",
      senderId: user ? String(user.id) : undefined,
      text: formatReactionMarker(reactionName(added), original),
      timestamp: update.date * 1000,
      isGroup,
      isReaction: true,
      reactedToId: messageId,
      // Ambient, not a summons: a group session can stay silent.
      isMentioned: false,
      chatTitle: isGroup && "title" in update.chat ? update.chat.title : undefined,
    }, { remember: false });
  }

  /**
   * Run one update's middleware under the entry guard and the in-flight
   * ledger.
   *
   * The guard is checked once, here, before any work starts: an update that
   * arrives after `closeIngestion()` is declined outright. Begun work is never
   * revoked: Telegram has already recorded the update as delivered, so
   * abandoning it half-parsed would lose it. It runs to completion, and
   * `quiesce()` holds the shutdown open until it reaches the batcher.
   *
   * Detached work: grammY's polling handles updates one at a time and waits
   * for the promise returned here, so a slow update holds up every chat (and
   * every command, /status or /pause included). A voice message can take a
   * download plus up to `VOICE_MESSAGE_BUDGET_MS` of transcription, so its
   * work runs off that loop (`detach`). Order within a chat is kept: while a
   * chat has detached work pending, every later update of that chat runs
   * after it, off the loop too. Other chats are not ordered against it (a
   * summoned group's voice message may reach the owner's session after the
   * owner's own later text). The work stays in `inFlightUpdates`, so
   * `quiesce()` waits for it. The cost: Telegram counts the update as
   * delivered at the next poll, so a crash (not a stop) before its work ends
   * loses it.
   */
  private ingest(chatId: string, updateId: string, work: () => Promise<void>, options: { detach?: boolean } = {}): Promise<void> {
    if (this.stopping) {
      log.warn({ chatId, messageId: updateId }, "Telegram update refused: ingestion closed");
      return Promise.resolve();
    }
    // `before` never rejects: each link catches its own error.
    const before = this.chatTails.get(chatId);
    const done: Promise<void> = (before ? before.then(work) : work())
      .catch((err) => log.error({ err: this.redactToken(err), chatId }, "Telegram update handling failed"))
      .finally(() => {
        this.inFlightUpdates.delete(done);
        if (this.chatTails.get(chatId) === done) this.chatTails.delete(chatId);
      });
    this.inFlightUpdates.add(done);
    this.chatTails.set(chatId, done);
    return options.detach || before ? Promise.resolve() : done;
  }

  private ingestVideo(ctx: Context): Promise<void> {
    const message = ctx.message!;
    const chat = ctx.chat!;
    return this.ingest(String(chat.id), String(message.message_id), async () => {
      const media = message.video ?? message.video_note ?? message.animation ?? message.document!;
      const kind = message.video_note ? "video-note" : message.animation ? "animation" : "video";
      // A round video message has neither a type nor a name; it is always MP4.
      const declared = message.video_note ? undefined : message.video ?? message.animation ?? message.document;
      const mimeType = declared?.mime_type || "video/mp4";
      const filename = declared?.file_name || `${kind}-${message.message_id}.mp4`;
      // Same admission check as the photo path: nothing is fetched for a chat the agent will refuse.
      let marker = message.animation ? "[Sent an animation]" : "[Sent a video]";
      if (this.isAdmitted(String(chat.id))) {
        marker = formatFileMarker([await this.downloadToStore(media.file_id, mimeType, filename, media.file_size, String(chat.id), isGroupChatType(chat.type))]);
      }
      const caption = this.cleanMention(message.caption ?? "");
      this.dispatch({
        ...this.baseInbound(ctx),
        text: caption ? `${marker} ${caption}` : marker,
        rawText: message.caption ?? "",
        attachmentCount: 1,
      });
    }, { detach: true });
  }

  private getSenderName(ctx: Context): string {
    const from = ctx.from!;
    return from.first_name + (from.last_name ? ` ${from.last_name}` : "");
  }

  /** The fields every ordinary message update shares, whatever it carries. */
  private baseInbound(ctx: Context): Pick<IncomingMessage, "id" | "chatId" | "senderName" | "senderId" | "timestamp" | "isGroup" | "isMentioned" | "chatTitle" | "replyToId"> {
    const chat = ctx.chat!;
    const message = ctx.message!;
    const isGroup = isGroupChatType(chat.type);
    return {
      id: String(message.message_id),
      chatId: String(chat.id),
      senderName: this.getSenderName(ctx),
      senderId: this.getSenderId(ctx),
      timestamp: message.date * 1000,
      isGroup,
      isMentioned: this.checkMentioned(ctx),
      chatTitle: isGroup && "title" in chat ? chat.title : undefined,
      // On every kind of message, so a photo or file sent as a reply to a
      // sub-session's message reaches that task like a text reply does.
      ...(message.reply_to_message ? { replyToId: String(message.reply_to_message.message_id) } : {}),
    };
  }

  private getSenderId(ctx: Context): string | undefined {
    return ctx.from ? String(ctx.from.id) : undefined;
  }

  private checkMentioned(ctx: Context): boolean {
    if (!this.botUsername) return false;
    const msg = ctx.message!;

    if (msg.reply_to_message?.from?.id === this.bot.botInfo.id) return true;

    const text = ("text" in msg ? msg.text : msg.caption) ?? "";
    if (mentionRegex(this.botUsername, "i").test(text)) return true;

    const entities = ("entities" in msg ? msg.entities : msg.caption_entities) ?? [];
    for (const e of entities) {
      if (e.type === "mention") {
        const mention = text.slice(e.offset, e.offset + e.length);
        if (mention.toLowerCase() === `@${this.botUsername.toLowerCase()}`) return true;
      }
    }

    return false;
  }

  private cleanMention(text: string): string {
    return cleanMention(text, this.botUsername);
  }

  /** Error detail safe to log: file-download URLs embed the bot token. */
  private redactToken(err: unknown): string {
    const detail = err instanceof Error ? `${err.message}\n${err.stack ?? ""}` : String(err);
    const withoutToken = this.bot.token ? detail.replaceAll(this.bot.token, "<bot-token>") : detail;
    // Our own token is only the token we know about: an error can echo a
    // request carrying someone else's credential (a webhook secret, an
    // Authorization header on a proxied call).
    return scrubSecretValues(withoutToken);
  }

  private describeSticker(sticker: {
    fileId: string;
    emoji?: string;
    setName?: string;
    type?: string;
    isAnimated?: boolean;
    isVideo?: boolean;
  }): string {
    const parts = [
      `file_id=${sticker.fileId}`,
      sticker.emoji ? `emoji=${sticker.emoji}` : undefined,
      sticker.setName ? `set=${sticker.setName}` : undefined,
      sticker.type ? `type=${sticker.type}` : undefined,
      sticker.isAnimated ? "animated=true" : undefined,
      sticker.isVideo ? "video=true" : undefined,
    ].filter(Boolean);
    return `[Sent a Telegram sticker: ${parts.join(", ")}; resend=STICKER:${sticker.fileId}]`;
  }

  private async downloadDocument(
    fileId: string,
    mediaType: string,
    filename: string | undefined,
    declaredFileSize: number | undefined,
    chatId?: string,
  ): Promise<DocumentAttachment | undefined> {
    // A declared size over the cap skips getFile and the download.
    if (isDeclaredDocumentTooLarge(declaredFileSize, { fileId, mediaType, declaredFileSize })) {
      return undefined;
    }

    const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
    try {
      const file = await this.bot.api.getFile(fileId, signal as GrammySignal);
      if (!file.file_path) return undefined;

      const url = `https://api.telegram.org/file/bot${this.bot.token}/${file.file_path}`;
      const res = await fetch(url, { signal });
      if (!res.ok) return undefined;

      const buffer = await readDocumentResponseWithCap(res, { fileId, mediaType });
      if (!buffer) return undefined;

      return await buildDocumentAttachment(
        buffer,
        mediaType,
        {
          sessionKey: chatId ? `telegram_${chatId}` : "telegram",
          guid: fileId,
          filename,
        },
        this.imageStoreBaseDir,
      );
    } catch (err) {
      log.error({ err: this.redactToken(err), fileId }, "Failed to download document");
      return undefined;
    }
  }

  /** Download a file straight into the file store (never whole in memory), and say how it went. */
  private async downloadToStore(fileId: string, mimeType: string, filename: string, declaredSize: number | undefined, chatId: string, group: boolean): Promise<SavedFileNotice> {
    const base = { filename: sanitizeAttachmentFilename(filename, mimeType), mimeType, byteSize: declaredSize };
    const beyondBots = { ...base, limitBytes: TELEGRAM_DOWNLOAD_LIMIT_BYTES, status: "source-limit" as const };
    if (declaredSize !== undefined && declaredSize > TELEGRAM_DOWNLOAD_LIMIT_BYTES) {
      log.warn({ chatId, mimeType, declaredSize }, "Telegram file over what a bot may download; not fetched");
      return beyondBots;
    }
    if (!this.fileStoreBaseDir) return { ...base, status: "storage-disabled" };
    // Shutdown does not wait for a stalled download: the message goes on without it.
    const signal = AbortSignal.any([AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS), this.voiceAbort.signal]);
    try {
      const file = await this.bot.api.getFile(fileId, signal as GrammySignal);
      if (!file.file_path) return { ...base, status: "source-unavailable" };
      const res = await fetch(`https://api.telegram.org/file/bot${this.bot.token}/${file.file_path}`, { signal });
      if (!res.ok || !res.body) {
        log.warn({ chatId, status: res.status }, "Telegram file download refused");
        return { ...base, status: "source-unavailable" };
      }
      const stored = await storeIncomingFile(res.body, declaredSize || file.file_size || TELEGRAM_DOWNLOAD_LIMIT_BYTES, mimeType, { sessionKey: `telegram_${chatId}`, filename }, this.fileStoreBaseDir, { group, policy: this.storagePolicy });
      // Refused before the end: the rest of the body is not wanted.
      if (stored.status !== "saved" && !res.body.locked) await res.body.cancel().catch(() => undefined);
      return { ...base, ...stored };
    } catch (err) {
      // The size is optional in an update; then this is how it is found out.
      if (err instanceof GrammyError && /file is too big/i.test(err.description)) return beyondBots;
      log.error({ err: this.redactToken(err), fileId }, "Failed to download file");
      return { ...base, status: "source-unavailable" };
    }
  }

  /**
   * Download a voice message or audio file. Kept in the file store when that
   * is on; otherwise held in a temporary file just long enough to transcribe
   * (`cleanup` removes it). `transcribePath` is absent when there are no bytes.
   */
  private async downloadAudio(
    fileId: string,
    mimeType: string,
    filename: string | undefined,
    declaredSize: number | undefined,
    chatId: string,
    group: boolean,
  ): Promise<{ notice: SavedFileNotice; transcribePath?: string; cleanup: () => Promise<void> }> {
    const base = { filename: sanitizeAttachmentFilename(filename, mimeType), mimeType, byteSize: declaredSize };
    const none = async () => {};
    if (this.fileStoreBaseDir || (declaredSize ?? 0) > TELEGRAM_DOWNLOAD_LIMIT_BYTES) {
      const notice = await this.downloadToStore(fileId, mimeType, filename ?? base.filename, declaredSize, chatId, group);
      return { notice, transcribePath: notice.savedPath, cleanup: none };
    }
    let buffer: Buffer | null = null;
    // Shutdown does not wait for a stalled download: the message goes on without it.
    const signal = AbortSignal.any([AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS), this.voiceAbort.signal]);
    try {
      const file = await this.bot.api.getFile(fileId, signal as GrammySignal);
      if (file.file_path) {
        const res = await fetch(`https://api.telegram.org/file/bot${this.bot.token}/${file.file_path}`, { signal });
        if (res.ok) buffer = await readDocumentResponseWithCap(res, { fileId, mediaType: mimeType });
      }
    } catch (err) {
      log.error({ err: this.redactToken(err), fileId }, "Failed to download audio");
    }
    if (!buffer) return { notice: { ...base, status: "source-unavailable" }, cleanup: none };
    const sized = { ...base, byteSize: buffer.length };
    if (!this.transcribeVoice) return { notice: { ...sized, status: "storage-disabled" }, cleanup: none };
    let dir: string | undefined;
    let tmp: string;
    try {
      dir = await mkdtemp(join(tmpdir(), "tomo-voice-"));
      tmp = join(dir, sized.filename);
      await writeFile(tmp, buffer, { mode: 0o600 });
    } catch (err) {
      log.warn({ err }, "Could not hold a voice message for transcription");
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      return { notice: { ...sized, status: "storage-disabled" }, cleanup: none };
    }
    const held = dir;
    return {
      notice: { ...sized, status: "storage-disabled" },
      transcribePath: tmp,
      cleanup: () => rm(held, { recursive: true, force: true }).catch(() => undefined),
    };
  }

  private async downloadPhoto(fileId: string, chatId?: string): Promise<ImageAttachment | undefined> {
    const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
    try {
      const file = await this.bot.api.getFile(fileId, signal as GrammySignal);
      if (!file.file_path) return undefined;

      const url = `https://api.telegram.org/file/bot${this.bot.token}/${file.file_path}`;
      const res = await fetch(url, { signal });
      if (!res.ok) return undefined;

      const buffer = Buffer.from(await res.arrayBuffer());
      const ext = file.file_path.split(".").pop()?.toLowerCase();
      const mediaType = ext === "png" ? "image/png" : "image/jpeg";

      return await buildImageAttachment(
        buffer,
        mediaType,
        {
          sessionKey: chatId ? `telegram_${chatId}` : "telegram",
          guid: fileId,
        },
        this.imageStoreBaseDir,
      );
    } catch (err) {
      log.error({ err: this.redactToken(err), fileId }, "Failed to download photo");
      return undefined;
    }
  }

  private dispatch(msg: IncomingMessage, options: { remember?: boolean } = {}): void {
    if (options.remember !== false && msg.id && msg.text.trim()) {
      this.recent.record(msg.chatId, {
        id: msg.id,
        text: msg.text,
        senderName: msg.senderName,
        timestamp: msg.timestamp,
        fromMe: false,
      });
    }

    // No shutdown guard here: it lives at the entry (`ingest`). By this point
    // Telegram counts the update as delivered (see `inFlightUpdates`), so
    // refusing it now would lose it; it goes to the batcher, and `quiesce()`
    // keeps the batcher open until it gets there.
    //
    // Not awaited, so grammY does not serialize updates against the SDK turn
    // and rapid messages can pile up for the queue to coalesce; tracked, so
    // shutdown can still wait for it.
    for (const handler of this.handlers) {
      const done = handler(msg)
        .then((accepted) => {
          // Acknowledged upstream and refused here: a real loss, which the
          // entry guard plus quiesce should make unreachable.
          if (!accepted) {
            log.error(
              { chatId: msg.chatId, messageId: msg.id },
              "Telegram message refused by the agent after Telegram already acknowledged the update; it is lost, not replayed",
            );
          }
        })
        .catch((err) => log.error({ err: this.redactToken(err) }, "Telegram message handler failed"))
        .finally(() => { this.inFlightUpdates.delete(done); });
      this.inFlightUpdates.add(done);
    }
  }

  /**
   * Deletes a message the owner sent. Telegram lets a bot delete incoming
   * messages in a private chat (Bot API deleteMessage, within 48 hours); never
   * used on a group. Throws when Telegram refuses.
   */
  async deleteInboundMessage(chatId: string, messageId: string): Promise<void> {
    if (chatId.startsWith("-") || !/^\d+$/.test(messageId)) throw new Error("Only a private chat's own messages can be deleted");
    await this.bot.api.deleteMessage(chatId, Number(messageId));
    this.forgetMessage(chatId, messageId);
  }

  forgetMessage(chatId: string, messageId: string): void {
    this.recent.forget(chatId, messageId);
  }

  private recordOwnMessage(chatId: string, messageId: number, text: string): void {
    if (!text.trim()) return;
    this.recent.record(chatId, {
      id: String(messageId),
      text,
      timestamp: Date.now(),
      fromMe: true,
    });
  }

  recentMessages(chatId: string): RecentChatMessage[] {
    return this.recent.messages(chatId) ?? [];
  }

  private observeOwn?: (chatId: string, id: string, text: string | null) => void;
  onOwnMessageObserved(handler: (chatId: string, id: string, text: string | null) => void): void {
    this.observeOwn = handler;
  }

  onMessage(handler: MessageHandler): void {
    this.handlers.push(handler);
  }

  onCommand(handler: CommandHandler): void {
    this.commandHandlers.push(handler);
  }

  onAdmission(predicate: AdmissionPredicate): void {
    this.admissionPredicate = predicate;
  }

  /**
   * May we spend on this chat's attachment? Gates only fetching: the message
   * is dispatched either way (see AdmissionPredicate).
   *
   * Fails closed: a predicate that throws leaves admission unknown. Not
   * downloading costs a picture the agent may re-request; downloading for an
   * excluded chat is the bandwidth and disk this guard exists to deny.
   */
  private isAdmitted(chatId: string): boolean {
    if (!this.admissionPredicate) return true;
    let admitted: boolean;
    try {
      admitted = this.admissionPredicate(chatId);
    } catch (err) {
      log.warn({ err: this.redactToken(err), chatId }, "Telegram admission check failed; skipping attachment download");
      return false;
    }
    if (!admitted) {
      log.debug({ chatId }, "Telegram attachment not downloaded (chat not in allowlist)");
    }
    return admitted;
  }

  startTyping(chatId: string): () => void {
    const MAX_ERRORS = 10;
    const loop = startTypingLoop({
      tick: () => this.bot.api.sendChatAction(chatId, "typing"),
      intervalMs: 6000,
      ttlMs: 2 * 60 * 1000,
      maxErrors: MAX_ERRORS,
      onGiveUp: () => log.warn({ chatId }, "Typing suspended after %d consecutive errors", MAX_ERRORS),
    });
    // Telegram's indicator decays on its own, so there is no "off" call and
    // stopping stays synchronous: nothing is awaited on the turn's exit path.
    return () => void loop.stop();
  }

  async send(message: OutgoingMessage): Promise<SendResult | void> {
    // How many provider calls of this send landed, so a failure can say
    // whether anything is already on the phone (see markNothingSent).
    const progress = { sent: 0, total: 1, ids: [] as string[] };
    try {
      await this.sendUnmarked(message, progress);
      return progress.ids.length > 0 ? { messageIds: progress.ids } : undefined;
    } catch (err) {
      if (!(err instanceof PartialSendError)) {
        if (progress.sent === 0 && (err instanceof GrammyError || err instanceof AttachmentUnreadableError)) {
          markNothingSent(err);
        } else if (progress.sent > 0) {
          markPartsSent(err, progress.sent, progress.total);
        }
      }
      // A GrammyError is the Bot API answering `ok: false`: nothing was sent,
      // so it is definite. Marked here, at the one exit, so every kind of send
      // (the over-limit caption follow-up comes back through this method too)
      // carries it. An HttpError (timeout, dropped connection) is ambiguous
      // and stays unmarked.
      throw err instanceof GrammyError ? markDefiniteFailure(err) : err;
    }
  }

  private async sendUnmarked(message: OutgoingMessage, progress: { sent: number; total: number; ids: string[] }): Promise<void> {
    // `allow_sending_without_reply` makes the thread a preference, not a
    // precondition. Without it a target that is gone (deleted, aged out) makes
    // the Bot API answer 400 "message to be replied not found" and fails the
    // whole send; with it Telegram falls back to an unthreaded send.
    const replyParams = message.replyTo
      ? { reply_parameters: { message_id: Number(message.replyTo), allow_sending_without_reply: true } }
      : {};

    if (message.photo) {
      // A missing file must be reported as a definite failure, so the delivery
      // pipeline can ship the caption another way without risking a duplicate
      // (grammY would fail too, but wrapped in an HttpError). A relative path
      // would be read against the daemon's cwd, which no guard judged: refused
      // the same way, never opened.
      if (!isAbsolute(message.photo) || !existsSync(message.photo)) throw new AttachmentUnreadableError(message.photo);
      const { InputFile } = await import("grammy");
      const caption = message.text || undefined;
      // Telegram rejects a caption over 1024 chars, photo and all: ship the
      // photo captionless and follow up with the text as its own message.
      const fitsCaption = !caption || caption.length <= TELEGRAM_CAPTION_LIMIT;
      const sent = await this.bot.api.sendPhoto(message.chatId, new InputFile(message.photo), {
        ...replyParams,
        caption: fitsCaption ? caption : undefined,
      });
      progress.sent++;
      progress.ids.push(String(sent.message_id));
      if (fitsCaption && caption) {
        // The delivery pipeline ships assistant text as the first photo's
        // caption, so it must be targetable by edit/unsend like any own text.
        this.recordOwnMessage(message.chatId, sent.message_id, caption);
      }
      if (!fitsCaption) {
        try {
          const rest = await this.send({ chatId: message.chatId, text: message.text });
          if (rest?.messageIds) progress.ids.push(...rest.messageIds);
        } catch (err) {
          // The picture is on the phone; only the text is in doubt.
          throw new PartialSendError(err, { photo: true });
        }
      }
      return;
    }

    if (message.sticker) {
      const sent = await this.bot.api.sendSticker(message.chatId, message.sticker, replyParams);
      progress.sent++;
      progress.ids.push(String(sent.message_id));
      return;
    }

    // Telegram rejects a message over 4096 chars, so chunk. Only the first
    // chunk carries the reply reference.
    const plain = message.permissionPrompt || message.plainText;
    const chunks = splitText(message.text, TELEGRAM_TEXT_LIMIT);
    progress.total = chunks.length;
    for (const [i, chunk] of chunks.entries()) {
      const params = i === 0 ? replyParams : {};
      let sent;
      try {
        sent = await this.bot.api.sendMessage(message.chatId, chunk, {
          ...params,
          ...(plain ? {} : { parse_mode: "Markdown" as const }),
        });
      } catch (err) {
        if (plain) throw err;
        // Resend as plain text only on a definite Markdown rejection (400
        // "can't parse entities": nothing was sent). A timeout may have landed
        // the message already, and a 429, chat not found or blocked bot would
        // fail again and bury the real error under the fallback's.
        if (!isMarkdownParseError(err)) throw err;
        log.debug({ chatId: message.chatId, err: this.redactToken(err) }, "Telegram rejected Markdown; resending as plain text");
        sent = await this.bot.api.sendMessage(message.chatId, chunk, params);
      }
      progress.sent++;
      progress.ids.push(String(sent.message_id));
      if (message.permissionPrompt) this.observeOwn?.(message.chatId, String(sent.message_id), sent.text);
      this.recordOwnMessage(message.chatId, sent.message_id, chunk);
    }
  }

  /**
   * A voice message (sendVoice). Telegram plays Ogg/Opus as a voice note; the
   * Bot API also takes M4A there, which is what goes when no Ogg copy can be
   * made (no ffmpeg on this Mac).
   */
  async sendVoice(chatId: string, audioPath: string, options?: SendVoiceOptions): Promise<void> {
    if (!existsSync(audioPath)) throw new AttachmentUnreadableError(audioPath);
    const ogg = await options?.toOggOpus?.(audioPath).catch(() => null) ?? null;
    // The conversion takes time: the reply may have been given up on meanwhile.
    if (options?.shouldSend && !options.shouldSend()) throw new VoiceNotWantedError();
    const { InputFile } = await import("grammy");
    await this.bot.api.sendVoice(chatId, new InputFile(ogg ?? audioPath));
  }

  async setChatTitle(chatId: string, title: string): Promise<void> {
    await this.bot.api.setChatTitle(chatId, title);
  }

  async reactToMessage(chatId: string, messageId: string, reaction: MessageReaction, remove = false): Promise<void> {
    const reactions = remove ? [] : [{ type: "emoji" as const, emoji: EMOJI_BY_REACTION[reaction] }];
    try {
      await this.bot.api.setMessageReaction(chatId, Number(messageId), reactions satisfies ReactionType[]);
    } catch (err) {
      const detail = errorMessage(err);
      if (/REACTION_INVALID/i.test(detail)) {
        throw new Error("Telegram rejected that reaction; this chat may not allow it", { cause: err });
      }
      throw err;
    }
  }

  async editMessage(chatId: string, messageId: string, text: string): Promise<void> {
    if (!text.trim()) throw new Error("Edited message text cannot be empty");
    // An edit cannot split into several messages the way send() can: reject
    // rather than lose the tail.
    if (text.length > TELEGRAM_TEXT_LIMIT) {
      throw new Error(`Edited text exceeds Telegram's ${TELEGRAM_TEXT_LIMIT}-character message limit`);
    }
    // Keep substring targeting working against what is on screen. "message
    // is not modified" counts: the content already equals `text`.
    const recordEditedText = () => {
      const entry = this.recent.find(chatId, messageId);
      if (entry) entry.text = text;
    };
    const isNotModified = (err: unknown) => err instanceof Error && /not modified/i.test(err.message);
    // A captioned photo carries its text as a caption: editMessageText
    // rejects it with this error, and editMessageCaption is the way.
    const isMediaMessage = (err: unknown) => err instanceof Error && /no text in the message to edit/i.test(err.message);

    // Markdown first, then plain. "media": the target has no text to edit,
    // so the caller retries via the caption API.
    const attempt = async (edit: (parseMode?: "Markdown") => Promise<unknown>): Promise<"ok" | "media"> => {
      try {
        await edit("Markdown");
        return "ok";
      } catch (err) {
        if (isNotModified(err)) return "ok";
        if (isMediaMessage(err)) return "media";
        try {
          await edit(undefined);
          return "ok";
        } catch (plainErr) {
          if (isNotModified(plainErr)) return "ok";
          if (isMediaMessage(plainErr)) return "media";
          if (plainErr instanceof Error && /can't be edited|message to edit not found/i.test(plainErr.message)) {
            throw new Error("Telegram refused the edit — bots can only edit their own messages, within ~48 hours of sending", { cause: plainErr });
          }
          throw plainErr;
        }
      }
    };

    const asText = await attempt((parseMode) =>
      this.bot.api.editMessageText(chatId, Number(messageId), text, parseMode ? { parse_mode: parseMode } : undefined),
    );
    if (asText === "media") {
      if (text.length > TELEGRAM_CAPTION_LIMIT) {
        throw new Error(`This message is a captioned photo, and the edited text exceeds Telegram's ${TELEGRAM_CAPTION_LIMIT}-character caption limit`);
      }
      await attempt((parseMode) =>
        this.bot.api.editMessageCaption(chatId, Number(messageId), { caption: text, ...(parseMode ? { parse_mode: parseMode } : {}) }),
      );
    }
    recordEditedText();
  }

  async unsendMessage(chatId: string, messageId: string): Promise<void> {
    try {
      await this.bot.api.deleteMessage(chatId, Number(messageId));
    } catch (err) {
      if (err instanceof Error && /message can't be deleted|message to delete not found/i.test(err.message)) {
        throw new Error("Telegram refused the delete — bots can only delete messages within ~48 hours of sending", { cause: err });
      }
      throw err;
    }
    this.recent.forget(chatId, messageId);
  }

  reachable(): boolean {
    return this.bot.isInited();
  }

  onOwnerNotice(notify: OwnerNotify): void {
    this.ownerNotify = notify;
  }

  /**
   * A token Telegram refuses, or anything unexpected, rejects as it is. When
   * Telegram does not answer (network down, Telegram busy), it rejects with
   * {@link ChannelStartRetrying} and keeps trying on the polling backoff.
   */
  async start(): Promise<void> {
    log.info("Telegram bot starting");
    if (await this.loadIdentity()) {
      this.startPolling();
      return;
    }
    const recovered = new Promise<void>((resolve) => { this.whenReachable = resolve; });
    this.restartPollingLater(Date.now(), new TelegramUnreachableError());
    throw new ChannelStartRetrying("Tomo couldn't reach Telegram, and keeps trying in the background.", recovered);
  }

  /** True once loaded; false when Telegram did not answer in time. Throws what grammY does not retry. */
  private async loadIdentity(): Promise<boolean> {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), TELEGRAM_IDENTITY_TIMEOUT_MS);
    try {
      // grammY types its signal with the abort-controller polyfill; Node's is the same at runtime.
      await this.bot.init(timeout.signal as Parameters<Bot["init"]>[0]);
    } catch (err) {
      if (timeout.signal.aborted) return false;
      throw err;
    } finally {
      clearTimeout(timer);
    }
    this.botUsername = this.bot.botInfo.username;
    log.info({ username: this.botUsername }, "Bot identity loaded");
    void this.publishCommandMenu();
    return true;
  }

  /**
   * The command menu: English by default, and a translated menu for clients
   * set to each other language. Cosmetic: a failure is logged, and the next
   * start sets it again.
   */
  private async publishCommandMenu(): Promise<void> {
    try {
      await this.bot.api.setMyCommands([...CHAT_COMMANDS]);
      for (const menu of LOCALIZED_CHAT_COMMAND_MENUS) {
        await this.bot.api.setMyCommands(menu.commands, { language_code: menu.languageCode as LanguageCode });
      }
    } catch (err) {
      log.warn({ err: this.redactToken(err) }, "Could not set the Telegram command menu");
    }
  }

  private startPolling(): void {
    if (this.stopping) return;
    const startedAt = Date.now();
    this.poll().then(() => this.restartPollingLater(startedAt), (err: unknown) => {
      if (err instanceof TelegramUnreachableError) this.tellOwner("telegramUnreachable");
      // Revoked while running (a refused token at start is a setup problem):
      // only the owner can set a new one, so the retries alone would go on unheard.
      else if (err instanceof GrammyError && err.error_code === 401) this.tellOwner("telegramTokenRefused");
      this.restartPollingLater(startedAt, err);
    });
  }

  /** Loads the bot's identity first if start() could not, then polls until grammY's loop ends. */
  private async poll(): Promise<void> {
    if (!this.bot.isInited()) {
      if (!(await this.loadIdentity())) throw new TelegramUnreachableError();
      if (this.stopping) return;
      this.whenReachable?.();
      this.whenReachable = undefined;
    }
    await this.bot.start({ allowed_updates: TELEGRAM_ALLOWED_UPDATES });
  }

  private restartPollingLater(startedAt: number, err?: unknown): void {
    if (this.stopping) return;
    const { delayMs, nextDelayMs } = nextPollingBackoff(this.pollingRestartDelayMs, Date.now() - startedAt);
    this.pollingRestartDelayMs = nextDelayMs;
    if (err) {
      log.error({ err: this.redactToken(err), delayMs }, "Telegram polling failed, restarting in %ds", Math.round(delayMs / 1000));
    } else {
      log.warn({ delayMs }, "Telegram polling ended unexpectedly, restarting in %ds", Math.round(delayMs / 1000));
    }
    this.pollingRestartTimer = setTimeout(() => {
      this.pollingRestartTimer = null;
      this.startPolling();
    }, delayMs);
  }

  /**
   * Once per fault. Unreachable is told only after a retry also failed: by
   * then the other channels have started. Not delivered (no channel reached
   * the owner): tried again at the next failed retry.
   */
  private tellOwner(kind: TelegramFault): void {
    if (this.ownerTold.has(kind) || this.stopping || !this.ownerNotify) return;
    this.ownerTold.add(kind);
    const untold = () => { this.ownerTold.delete(kind); };
    this.ownerNotify({ kind }).then((delivered) => { if (!delivered) untold(); }, untold);
  }

  /**
   * `stopping` also stops `startPolling` from rearming itself, and grammY's
   * loop is stopped here, not at teardown. Its final `getUpdates` confirms
   * the updates up to the one in hand at this call (grammY reads the offset
   * then), and the loop asks for no more. An update of the same batch that
   * `ingest` refuses after this is not confirmed: Telegram sends it again at
   * the next start. Only the stop's network call is left for `teardown()`.
   */
  closeIngestion(): void {
    log.info("Telegram bot: closing ingestion");
    this.stopping = true;
    // A voice message mid-transcription goes on with its file notice only.
    this.voiceAbort.abort();
    if (this.pollingRestartTimer) {
      clearTimeout(this.pollingRestartTimer);
      this.pollingRestartTimer = null;
    }
    void this.stopPolling();
  }

  /** grammY's stop, begun once; `teardown()` reports how it ended. */
  private stopPolling(): Promise<void> {
    if (!this.pollingStopped) {
      this.pollingStopped = this.bot.stop();
      this.pollingStopped.catch(() => { /* awaited and reported by teardown() */ });
    }
    return this.pollingStopped;
  }

  /**
   * Waits for updates already inside our middleware (see `inFlightUpdates`).
   * Re-snapshots until the ledger is empty, because an update mid-download
   * can still add its hand-off promise while we wait. Errors are swallowed
   * inside `ingest`/`dispatch`, so this settles.
   */
  async quiesce(): Promise<void> {
    while (this.inFlightUpdates.size > 0) {
      await Promise.allSettled([...this.inFlightUpdates]);
    }
  }

  /**
   * Waits for the stop `closeIngestion()` began: one final `getUpdates` to
   * confirm the offset, on the client timeout, so nothing durable may wait
   * behind it.
   */
  async teardown(): Promise<void> {
    log.info("Telegram bot stopping");
    this.stopping = true;
    await this.stopPolling();
  }

  async stop(): Promise<void> {
    this.closeIngestion();
    await this.quiesce();
    await this.teardown();
  }
}
