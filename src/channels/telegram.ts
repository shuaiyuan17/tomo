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
import { realPathOf, replyFiles, shelfLinksFor, type ShelfLinkOptions } from "./shelf-links.js";

/** The one error proving a message was refused for its Markdown, so a plain resend cannot duplicate it. */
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
/** Lookup and body together. Updates run in order, so a stalled photo download holds back every message after it. */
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
/** grammY retries getMe without end, so without this a start with the network down would never finish. */
export const TELEGRAM_IDENTITY_TIMEOUT_MS = 30_000;
/** Per call (grammY's default is 500 s): above the 30 s long poll, with room for a 50 MB upload. */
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
 * A run that stayed up past the threshold restarts promptly and re-arms the
 * backoff; a rapid failure doubles the delay up to the cap, so a revoked
 * token does not restart every 3 seconds forever.
 */
export function nextPollingBackoff(
  prevDelayMs: number,
  uptimeMs: number,
): { delayMs: number; nextDelayMs: number } {
  const delayMs = uptimeMs >= POLLING_HEALTHY_RUN_MS ? POLLING_RESTART_MIN_MS : prevDelayMs;
  return { delayMs, nextDelayMs: Math.min(delayMs * 2, POLLING_RESTART_MAX_MS) };
}

/** The trailing `\b` keeps `@mybot` from matching inside `@mybot_backup`. */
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
  /** Shelf links in what is sent become words, and the owner's private chat gets the files (shelf-links.ts). Unset: sent as written. */
  shelfLinks?: ShelfLinkOptions;
}

/**
 * Both fields are sender-controlled: a `mime_type` holding `)\n[…]` would close
 * the parenthesis and forge a harness-looking line, so the iMessage path's
 * sanitisers clean both.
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
  private readonly shelfLinks: ShelfLinkOptions | undefined;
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
  // Telegram echoes no bot messages, so the send paths record ours too.
  private readonly recent = new RecentMessageRing();
  /**
   * `bot.stop()` does not wait for middleware and confirms these updates
   * anyway, so Telegram counts them delivered whatever happens; this set is
   * what lets `quiesce()` give them somewhere to land.
   */
  private inFlightUpdates = new Set<Promise<void>>();
  /** Per chat, the end of its last update's work, while pending (see `ingest`). */
  private readonly chatTails = new Map<string, Promise<void>>();

  constructor(token: string, options: TelegramChannelOptions = {}) {
    this.bot = new Bot(token, { client: { timeoutSeconds: TELEGRAM_CLIENT_TIMEOUT_S } });
    this.imageStoreBaseDir = options.imageStoreBaseDir;
    this.fileStoreBaseDir = options.fileStoreBaseDir;
    this.storagePolicy = options.storagePolicy;
    ({ transcribeVoice: this.transcribeVoice, shelfLinks: this.shelfLinks } = options);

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
    // `/s …` reaches the agent as a message (only it knows who the owner is); a bot.command would also match captions.
      if (ctx.message.text.startsWith("/") && !looksLikeTaskAddress(ctx.message.text)) return;


      await this.dispatch({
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
      const largest = photos.at(-1);
      // Anyone can message a bot: a chat the agent will refuse gets no download at all.
      const admitted = this.isAdmitted(String(ctx.chat.id));
      const image = admitted && largest
        ? await this.downloadPhoto(largest.file_id, String(ctx.chat.id))
        : undefined;

      const caption = this.cleanMention(ctx.message.caption ?? "");
      const savedPaths = image?.savedPath ? [image.savedPath] : [];
      const marker = formatImageMarker(1, savedPaths) + (admitted && !image ? ` ${NOT_DOWNLOADED}` : "");
      const text = caption ? `${marker} ${caption}` : marker;

      await this.dispatch({
        ...this.baseInbound(ctx),
        text,
        images: image ? [image] : undefined,
        rawText: ctx.message.caption ?? "",
        attachmentCount: 1,
      });
    }));

    // Before `message:document` (an animation carries a document too).
    // Detached, so a 20 MB download does not hold up other chats.
    this.bot.on(["message:video", "message:video_note", "message:animation"], (ctx) => this.ingestVideo(ctx));

    // Only MIME types the API accepts as documents, and videos; over a bot's
    // download limit, announced with its size.
    this.bot.on("message:document", (ctx) => (/^video\//i.test(ctx.message.document.mime_type ?? "") ? this.ingestVideo(ctx) : this.ingest(String(ctx.chat.id), String(ctx.message.message_id), async () => {
      const doc = ctx.message.document;

      // An unsupported type still reaches the agent as a notice.
      if (!isSupportedDocumentMime(doc.mime_type)) {
        const caption = this.cleanMention(ctx.message.caption ?? "");
        const note = formatUnsupportedDocumentNotice(doc.file_name, doc.mime_type);
        await this.dispatch({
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

      await this.dispatch({
        ...this.baseInbound(ctx),
        text,
        documents: document ? [document] : undefined,
        rawText: ctx.message.caption ?? "",
        attachmentCount: 1,
      });
    })));

    // Stored and transcribed on this Mac; only a voice message (not an audio
    // file) marks the message `voice`. Detached: a transcription can take long.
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
      await this.dispatch({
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

      await this.dispatch({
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
      await this.handleInboundReaction(ctx.messageReaction);
    }));
  }

  /**
   * Worded exactly as an iMessage tapback, so the agent sees one shape.
   * Removals are noise; unknown emoji pass as they are. Never recorded in the
   * ring, so substring targeting never lands on a reaction.
   */
  private async handleInboundReaction(update: MessageReactionUpdated): Promise<void> {
    if (update.user?.is_bot) return;
    const before = new Set(update.old_reaction.map(reactionKey));
    const added = update.new_reaction.find((r) => !before.has(reactionKey(r)));
    if (!added) return;
    const chatId = String(update.chat.id);
    const messageId = String(update.message_id);
    const original = this.recent.find(chatId, messageId)?.text;
    const isGroup = isGroupChatType(update.chat.type);
    const user = update.user;
    await this.dispatch({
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
   * The guard is checked once, before work starts; begun work is never revoked
   * (`bot.stop()` confirms the update in hand) and `quiesce()` waits for it.
   * grammY confirms a batch at its next `getUpdates`, once the middleware of
   * every update in it has returned, so the work is returned to it and ends at
   * custody: a crash before then leaves the update for Telegram to send again.
   * grammY handles updates one at a time, so slow work (a voice message's
   * download and transcription) is `detach`ed off its loop, as is work queued
   * behind it in the same chat. Order within a chat is kept, not across chats.
   * Cost: a crash before detached or queued work reaches custody loses that update.
   * And polling waits while a handler waits on the network: an owner-only
   * reply the credential or permission broker sends, or the token exchange of
   * a pasted OAuth callback, each bounded by its own request timeout.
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
      await this.dispatch({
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
    // An error can echo someone else's credential (a webhook secret, an Authorization header).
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

  /** Kept in the file store when on, else a temp file until transcribed (`cleanup`). No `transcribePath` without bytes. */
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

  /** Resolves once every handler has taken custody (or refused); never rejects. */
  private dispatch(msg: IncomingMessage, options: { remember?: boolean } = {}): Promise<void> {
    if (options.remember !== false && msg.id && msg.text.trim()) {
      this.recent.record(msg.chatId, {
        id: msg.id,
        text: msg.text,
        senderName: msg.senderName,
        timestamp: msg.timestamp,
        fromMe: false,
      });
    }

    // No shutdown guard here (it is at `ingest`): the update is already in
    // hand. A handler resolves at custody (the durable inbox has the message),
    // not when the turn ends, so rapid messages still reach the queue to
    // coalesce; tracked, so shutdown still waits.
    const settled: Array<Promise<void>> = [];
    for (const handler of this.handlers) {
      const done = handler(msg)
        .then((accepted) => {
          // Refused once in hand: grammY confirms the update all the same, so
          // a real loss, which the entry guard plus quiesce should make unreachable.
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
      settled.push(done);
    }
    return Promise.all(settled).then(() => undefined);
  }

  /** Private chats only, within 48 hours. Throws when Telegram refuses. */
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

  /** Gates only fetching. Fails closed: a throwing predicate means no download, which costs a picture the agent can ask for again. */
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
    const files = replyFiles(message);
    const own = message.photo ? realPathOf(message.photo) : undefined;
    const carried = own ? [own] : [];
    const shelf = shelfLinksFor(this.shelfLinks, message, (path) => path === own || files.has(path));
    if (!shelf) return await files.sending(carried, () => this.sendNow(message));
    try {
      const result = await files.sending(carried, () => this.sendNow({ ...message, text: shelf.text }));
      for (const file of shelf.files) {
        // After the words, each on its own: the message is out, so a file that
        // fails is only logged (the words name it).
        try {
          const { InputFile } = await import("grammy");
          await files.sending([file.realPath], async () => {
            try {
              await this.bot.api.sendDocument(message.chatId, new InputFile(file.path, file.name));
            } catch (err) {
              throw err instanceof GrammyError ? markDefiniteFailure(err) : err;
            }
          }, true);
        } catch (err) {
          log.warn({ err: this.redactToken(err), chatId: message.chatId }, "Could not send a Shelf file after its message");
        }
      }
      return result;
    } finally {
      shelf.cleanup();
    }
  }

  private async sendNow(message: OutgoingMessage): Promise<SendResult | void> {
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
      // A GrammyError (`ok: false`) sent nothing: definite, marked at the one
      // exit. An HttpError (timeout) is ambiguous.
      throw err instanceof GrammyError ? markDefiniteFailure(err) : err;
    }
  }

  private async sendUnmarked(message: OutgoingMessage, progress: { sent: number; total: number; ids: string[] }): Promise<void> {
    // Without it, a reply target that is gone fails the whole send with a 400.
    const replyParams = message.replyTo
      ? { reply_parameters: { message_id: Number(message.replyTo), allow_sending_without_reply: true } }
      : {};

    if (message.photo) {
      // Definite, so the pipeline can ship the caption another way. A relative
      // path would read against the daemon's cwd, which no guard judged.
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
        // Only on a definite Markdown rejection: a timeout may have landed, and
        // other errors would fail again and bury the real one.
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

  /** Ogg/Opus plays as a voice note; M4A when no Ogg copy can be made (no ffmpeg). */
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

  /** A refused token rejects as is; when Telegram does not answer, rejects with {@link ChannelStartRetrying} and keeps trying. */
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

  /** Cosmetic: a failure is logged and the next start sets it again. */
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

  /** Once per fault; unreachable only after a retry failed too. Undelivered, it is tried at the next failed retry. */
  private tellOwner(kind: TelegramFault): void {
    if (this.ownerTold.has(kind) || this.stopping || !this.ownerNotify) return;
    this.ownerTold.add(kind);
    const untold = () => { this.ownerTold.delete(kind); };
    this.ownerNotify({ kind }).then((delivered) => { if (!delivered) untold(); }, untold);
  }

  /**
   * Stops grammY's loop here, not at teardown: its final `getUpdates` confirms
   * only updates up to the one in hand now, so one `ingest` refuses after this
   * is sent again at the next start. `stopping` also stops polling rearming.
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

  /** Re-snapshots until empty: an update mid-download can still add its hand-off while we wait. */
  async quiesce(): Promise<void> {
    while (this.inFlightUpdates.size > 0) {
      await Promise.allSettled([...this.inFlightUpdates]);
    }
  }

  /** The final `getUpdates`, on the client timeout: nothing durable may wait behind it. */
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
