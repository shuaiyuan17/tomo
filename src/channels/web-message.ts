import { createHash } from "node:crypto";
import { formatImageMarker } from "./imageStore.js";
import { formatFileMarker, type SavedFileNotice } from "./fileStore.js";
import { formatReactionMarker, formatReplyContextMarker } from "./text-utils.js";
import { formatTodoMarker } from "./todo-ask.js";
import type { ImageAttachment, IncomingMessage } from "./types.js";
import { formatShelfMarker, type shelfRefAt } from "../shelf/ask.js";
import type { TodoItem } from "../todos/store.js";
import { isAudioAttachment, type TranscribableFile } from "../voice/inbound.js";
import { WEB_CHAT_ID, WebError, type MessageInput, type WebFiledFile } from "../web/protocol.js";
import { MAX_UPLOAD_BYTES, type UploadClaim } from "../web/uploads.js";

/**
 * What a web message turns into once its uploads are filed: the receipt's
 * digest, the files it lists, and the message the agent gets. Pure: the
 * channel (`WebChannel.receive`) does the checks and the I/O around them.
 */

type ShelfAsk = NonNullable<Awaited<ReturnType<typeof shelfRefAt>>>;
/** The images a message filed: each attachment, and how many are still HEIC. */
export interface FiledImages { list: ImageAttachment[]; unconverted: number }

/**
 * A file, a todo or a Shelf file with no passage quoted from it: a space that
 * is no project takes none, having no tool to read one with. A quoted passage
 * is in the message itself, as a picture is.
 */
export function hasMoreThanPictures(input: Pick<MessageInput, "files" | "refiled" | "shelf" | "todo">): boolean {
  return !!(input.files?.length || input.refiled?.length || (input.shelf && !input.shelf.quote) || input.todo);
}

/** Why uploads sent as pictures cannot all be shown to the model as pictures, by their bytes; undefined when they can. */
export function pictureRefusal(uploads: UploadClaim["files"]): WebError | undefined {
  for (const upload of uploads) {
    // Past the size the model is shown, a picture is staged as a file.
    if (upload.kind === "file") return upload.image && upload.size > MAX_UPLOAD_BYTES ? new WebError(413, "too_large") : new WebError(400, "space_attachments");
    // Still HEIC: it could not be converted, and the model reads none.
    if (upload.type === "image/heic") return new WebError(415, "not_image");
  }
  return undefined;
}

/** What a request id was first sent with, so a resend of it is recognised and a different message under it refused. */
export function requestDigest(input: MessageInput, space: string | undefined): string {
  const attached = [...(input.images ?? []), ...(input.files ?? []).map((file) => `${file.id}:${file.type}:${file.name}`), ...(input.refiled ?? []).map((path) => `refiled:${path}`)];
  // What it replies to is part of the message (absent: the digest older receipts were recorded with).
  const replied = (input.reply ? `\0reply:${input.reply.reaction ?? ""}:${input.reply.text}` : "") + (input.shelf ? `\0shelf:${input.shelf.path}${input.shelf.quote ? `\0quote:${input.shelf.quote}` : ""}` : "") + (input.todo ? `\0todo:${input.todo.id}` : "");
  // Where it goes is part of it too, so a request id reused in another space conflicts (nothing is added for the DM, so its digest matches receipts recorded without a target).
  const where = space ? `\0to:${space}` : "";
  return createHash("sha256").update((attached.length ? `${input.text}\0${attached.join(",")}` : input.text) + replied + where).digest("hex");
}

const CLICK = "click:";
/** The digest of a click on option `option` of question `id`. It says what it is, so a start can tell a click from a message. */
export function choiceDigest(id: number, option: number): string {
  return CLICK + createHash("sha256").update(`${id}:${option}`).digest("hex");
}
export const isClick = (digest: string): boolean => digest.startsWith(CLICK);

/** The files a request lists: those it attached again, then those it filed now (a notice without a saved copy filed nothing). */
export function filedFiles(refiled: readonly WebFiledFile[], notices: readonly SavedFileNotice[]): WebFiledFile[] {
  return [...refiled, ...notices.flatMap((notice) => notice.savedPath
    ? [{ path: notice.savedPath, name: notice.filename, type: notice.mimeType, size: notice.byteSize ?? 0, ...(notice.mimeUnknown ? { typeUnknown: true } : {}) }] : [])];
}

/** The audio among a message's files, as the transcriber takes them: those it attached again, then those it filed now. */
export function audioFiles(refiled: readonly WebFiledFile[], notices: readonly SavedFileNotice[]): TranscribableFile[] {
  return [...refiled.map((file) => ({ savedPath: file.path, mimeType: file.type, filename: file.name })), ...notices]
    .filter((file) => isAudioAttachment(file.mimeType, file.filename));
}

interface MessageParts {
  space: string | undefined;
  shelf: ShelfAsk | undefined;
  todo: TodoItem | undefined;
  images: FiledImages | undefined;
  /** The saved copies of `images`. */
  filed: string[];
  files: WebFiledFile[];
  voice: boolean;
  voiceMarker: string;
  /** The conversation has tools to open a file with (a space that is no project has none). */
  readsFiles: boolean;
}

/**
 * The markers that lead the message. A reply's quote leads, as on iMessage; a
 * reaction is the whole message. The quote is the full original the page sent.
 */
function leadingMarker(input: MessageInput, parts: MessageParts): string {
  if (input.reply?.reaction) return formatReactionMarker(input.reply.reaction, input.reply.text);
  // Images first, then files: the order the iMessage channel writes its markers in.
  // A resend's files are announced exactly as the first time (the same path, name, type and size).
  const notices: SavedFileNotice[] = parts.files.map((file) => ({ filename: file.name, mimeType: file.type, byteSize: file.size, mimeUnknown: file.typeUnknown, savedPath: file.path, status: "saved" }));
  return [input.reply ? formatReplyContextMarker(input.reply.text) : "", parts.shelf ? formatShelfMarker(parts.shelf.ref, parts.readsFiles ? parts.shelf.absolute : undefined) : "",
    parts.todo ? formatTodoMarker(parts.todo) : "", parts.images ? formatImageMarker(parts.images.list.length, parts.filed, parts.images.unconverted) : "",
    formatFileMarker(notices), parts.voiceMarker].filter(Boolean).join(" ");
}

/** The message the agent gets for a web request, with what it asked about and filed as markers ahead of the owner's text. */
export function webIncomingMessage(input: MessageInput, parts: MessageParts): IncomingMessage {
  const marker = leadingMarker(input, parts);
  return { id: input.requestId, chatId: parts.space ?? WEB_CHAT_ID, senderName: "Owner",
    text: marker ? (input.text ? `${marker} ${neutralizeMarker(input.text)}` : marker) : neutralizeMarker(input.text), timestamp: Date.now(), isGroup: false,
    ...(input.reply?.reaction ? { isReaction: true } : {}),
    ...(parts.voice && !input.reply?.reaction ? { voice: true } : {}),
    ...(input.client ? { client: input.client } : {}),
    ...(parts.images ? { images: parts.images.list } : {}) };
}

/** Only the server writes the `[Sent an image, …]` marker: a typed leading "[" gets a zero-width space the reader does not skip. */
export function neutralizeMarker(text: string): string {
  return text.startsWith("[") ? `\u200b${text}` : text;
}
