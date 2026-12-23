import { GrammyError, type Bot } from "grammy";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DocumentAttachment, ImageAttachment } from "./types.js";
import {
  buildDocumentAttachment,
  buildImageAttachment,
  isDeclaredDocumentTooLarge,
  readDocumentResponseWithCap,
} from "./attachments.js";
import { log } from "../logger.js";
import { sanitizeAttachmentFilename, type SavedFileNotice } from "./fileStore.js";
import { storeIncomingFile, type InboundStoragePolicy } from "./inbound-storage.js";
import type { VoiceTranscriber } from "../voice/inbound.js";

/** grammY types its signal after the abort-controller package; it takes a native one. */
type GrammySignal = Parameters<Bot["api"]["getFile"]>[1];
/** Lookup and body together. Updates run in order, so a stalled photo download holds back every message after it. */
const DOWNLOAD_TIMEOUT_MS = 60_000;
/** The Bot API's getFile refuses anything larger. */
export const TELEGRAM_DOWNLOAD_LIMIT_BYTES = 20 * 1024 * 1024;

/** What a download needs of its channel. */
export interface TelegramDownloadContext {
  bot: Pick<Bot, "api" | "token">;
  /** Aborted as the channel closes. */
  shutdown: AbortSignal;
  /** Error detail safe to log: the file URL embeds the bot token. */
  redact: (err: unknown) => string;
  imageStoreBaseDir: string | undefined;
  fileStoreBaseDir: string | undefined;
  storagePolicy: InboundStoragePolicy | undefined;
  transcribeVoice: VoiceTranscriber | undefined;
}

/**
 * getFile, then the file itself; undefined when Telegram gives no path. The URL
 * embeds the bot token, so it never leaves this function. Shutdown does not wait
 * for a stalled download: the message goes on without it.
 */
async function fetchTelegramFile(ctx: TelegramDownloadContext, fileId: string): Promise<{ path: string; fileSize: number | undefined; res: Response } | undefined> {
  const signal = AbortSignal.any([AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS), ctx.shutdown]);
  const file = await ctx.bot.api.getFile(fileId, signal as GrammySignal);
  if (!file.file_path) return undefined;
  const res = await fetch(`https://api.telegram.org/file/bot${ctx.bot.token}/${file.file_path}`, { signal });
  return { path: file.file_path, fileSize: file.file_size, res };
}

export async function downloadDocument(
  ctx: TelegramDownloadContext,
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

  try {
    const fetched = await fetchTelegramFile(ctx, fileId);
    if (!fetched?.res.ok) return undefined;

    const buffer = await readDocumentResponseWithCap(fetched.res, { fileId, mediaType });
    if (!buffer) return undefined;

    return await buildDocumentAttachment(
      buffer,
      mediaType,
      {
        sessionKey: chatId ? `telegram_${chatId}` : "telegram",
        guid: fileId,
        filename,
      },
      ctx.imageStoreBaseDir,
    );
  } catch (err) {
    log.error({ err: ctx.redact(err), fileId }, "Failed to download document");
    return undefined;
  }
}

/** Download a file straight into the file store (never whole in memory), and say how it went. */
export async function downloadToStore(ctx: TelegramDownloadContext, fileId: string, mimeType: string, filename: string, declaredSize: number | undefined, chatId: string, group: boolean): Promise<SavedFileNotice> {
  const base = { filename: sanitizeAttachmentFilename(filename, mimeType), mimeType, byteSize: declaredSize };
  const beyondBots = { ...base, limitBytes: TELEGRAM_DOWNLOAD_LIMIT_BYTES, status: "source-limit" as const };
  if (declaredSize !== undefined && declaredSize > TELEGRAM_DOWNLOAD_LIMIT_BYTES) {
    log.warn({ chatId, mimeType, declaredSize }, "Telegram file over what a bot may download; not fetched");
    return beyondBots;
  }
  if (!ctx.fileStoreBaseDir) return { ...base, status: "storage-disabled" };
  try {
    const fetched = await fetchTelegramFile(ctx, fileId);
    if (!fetched) return { ...base, status: "source-unavailable" };
    const { res } = fetched;
    if (!res.ok || !res.body) {
      log.warn({ chatId, status: res.status }, "Telegram file download refused");
      return { ...base, status: "source-unavailable" };
    }
    const stored = await storeIncomingFile(res.body, declaredSize || fetched.fileSize || TELEGRAM_DOWNLOAD_LIMIT_BYTES, mimeType, { sessionKey: `telegram_${chatId}`, filename }, ctx.fileStoreBaseDir, { group, policy: ctx.storagePolicy });
    // Refused before the end: the rest of the body is not wanted.
    if (stored.status !== "saved" && !res.body.locked) await res.body.cancel().catch(() => undefined);
    return { ...base, ...stored };
  } catch (err) {
    // The size is optional in an update; then this is how it is found out.
    if (err instanceof GrammyError && /file is too big/i.test(err.description)) return beyondBots;
    log.error({ err: ctx.redact(err), fileId }, "Failed to download file");
    return { ...base, status: "source-unavailable" };
  }
}

/** Kept in the file store when on, else a temp file until transcribed (`cleanup`). No `transcribePath` without bytes. */
export async function downloadAudio(
  ctx: TelegramDownloadContext,
  fileId: string,
  mimeType: string,
  filename: string | undefined,
  declaredSize: number | undefined,
  chatId: string,
  group: boolean,
): Promise<{ notice: SavedFileNotice; transcribePath?: string; cleanup: () => Promise<void> }> {
  const base = { filename: sanitizeAttachmentFilename(filename, mimeType), mimeType, byteSize: declaredSize };
  const none = async () => {};
  if (ctx.fileStoreBaseDir || (declaredSize ?? 0) > TELEGRAM_DOWNLOAD_LIMIT_BYTES) {
    const notice = await downloadToStore(ctx, fileId, mimeType, filename ?? base.filename, declaredSize, chatId, group);
    return { notice, transcribePath: notice.savedPath, cleanup: none };
  }
  let buffer: Buffer | null = null;
  try {
    const fetched = await fetchTelegramFile(ctx, fileId);
    if (fetched?.res.ok) buffer = await readDocumentResponseWithCap(fetched.res, { fileId, mediaType: mimeType });
  } catch (err) {
    log.error({ err: ctx.redact(err), fileId }, "Failed to download audio");
  }
  if (!buffer) return { notice: { ...base, status: "source-unavailable" }, cleanup: none };
  const sized = { ...base, byteSize: buffer.length };
  if (!ctx.transcribeVoice) return { notice: { ...sized, status: "storage-disabled" }, cleanup: none };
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

export async function downloadPhoto(ctx: TelegramDownloadContext, fileId: string, chatId?: string): Promise<ImageAttachment | undefined> {
  try {
    const fetched = await fetchTelegramFile(ctx, fileId);
    if (!fetched?.res.ok) return undefined;

    const buffer = Buffer.from(await fetched.res.arrayBuffer());
    const ext = fetched.path.split(".").pop()?.toLowerCase();
    const mediaType = ext === "png" ? "image/png" : "image/jpeg";

    return await buildImageAttachment(
      buffer,
      mediaType,
      {
        sessionKey: chatId ? `telegram_${chatId}` : "telegram",
        guid: fileId,
      },
      ctx.imageStoreBaseDir,
    );
  } catch (err) {
    log.error({ err: ctx.redact(err), fileId }, "Failed to download photo");
    return undefined;
  }
}
