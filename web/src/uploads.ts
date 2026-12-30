import type { WebBootstrap, WebFiledFile, WebSession } from "../../src/web/protocol.js";
import { i18n } from "./i18n/index.js";
import { deferred, say, type Message } from "./i18n/message.js";

/**
 * The composer's attachments as pure state. Each file uploads at once (POST /uploads); the message names
 * the finished ids. Images go to the model; other files are filed for the agent by path. Limits come from bootstrap.
 */
export const MAX_ATTACHMENTS = 6;
type Target = Pick<WebSession, "kind"> & Partial<Pick<WebSession, "writable" | "project" | "attachments">>;
/** A space that is no project: pictures at most, since it has no tool to open a file with. */
export function picturesAtMost(session: Target | undefined): boolean {
  return session?.kind === "space" && !session.project;
}
/** What a message written there may carry, if one can be (trayOwner). A server too old to say (`attachments`) takes nothing in a space that is no project. */
export function attachmentKinds(session: Target | undefined, capabilities: WebBootstrap["capabilities"]): { images: boolean; files: boolean } {
  if (picturesAtMost(session)) return { images: session?.attachments === "images", files: false };
  // Images are off with saveInboundImages (no durable copy to keep with the message), other files with saveInboundFiles.
  return { images: capabilities?.uploads !== false, files: capabilities?.files === true };
}
/** The conversation on screen, when it can hold attachments: one the owner can write in that takes any. */
export function trayOwner(session: (Target & { id: string }) | undefined): string | undefined {
  return session?.writable && (!picturesAtMost(session) || session.attachments === "images") ? session.id : undefined;
}
/** The largest upload the server takes as an image, and as any other file. */
export interface UploadLimits { image: number; file: number }
/** An older server that does not say. */
const OLDER_LIMITS: UploadLimits = { image: 20 * 1024 * 1024, file: 32 * 1024 * 1024 };
export function uploadLimits(capabilities: WebBootstrap["capabilities"]): UploadLimits {
  return { image: capabilities?.maxImageBytes ?? OLDER_LIMITS.image, file: capabilities?.maxFileBytes ?? OLDER_LIMITS.file };
}
const TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/heic", "image/heif"]);

type AttachmentStatus = "uploading" | "done" | "failed";
export interface Attachment {
  key: string;
  /** The conversation it was attached in: shown, sent and kept for a reload there alone. */
  home: string;
  file: File;
  /** Revoked when the attachment goes; "" for a non-image file. */
  preview: string;
  /** Absent: an image. Set from the server's answer once uploaded. */
  kind?: "image" | "file";
  status: AttachmentStatus;
  /** 0–1 while uploading. */
  progress: number;
  uploadId?: string;
  error?: Message;
  /** A resend's already-filed file: no upload. */
  filed?: WebFiledFile;
  /** Being read back after a reload: never uploaded again; Retry reads it again. */
  restore?: KeptUpload;
}

/** By declared type; the server checks the bytes. */
function isAttachableImage(file: { type: string; name: string }): boolean {
  if (TYPES.has(file.type.toLowerCase())) return true;
  // Some browsers leave HEIC untyped.
  return !file.type && /\.(heic|heif)$/i.test(file.name);
}

/** Text items are left alone, so text pastes as usual. */
export function pastedFiles(items: ArrayLike<{ kind: string; type: string; getAsFile(): File | null }> | null | undefined): File[] {
  const files: File[] = [];
  for (const item of Array.from(items ?? [])) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  return files;
}

export function imageFiles(items: ArrayLike<{ kind: string; type: string; getAsFile(): File | null }> | null | undefined): File[] {
  const files: File[] = [];
  for (const item of Array.from(items ?? [])) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file && isAttachableImage(file)) files.push(file);
  }
  return files;
}

export function dragHasFiles(types: ArrayLike<string> | null | undefined): boolean {
  return Array.from(types ?? []).includes("Files");
}

/**
 * A file dragged onto the page is never left to the browser, which opens it.
 * Where files are taken (the conversation) its own handlers attach them;
 * anywhere else the drop does nothing. On entering too: a file let go right
 * after it entered an element gets no `dragover` there. Other drags (text
 * into a field) are the browser's as before.
 */
export function keepDroppedFilesFromBrowser(target: Pick<Window, "addEventListener"> = window): void {
  const keep = (event: DragEvent) => { if (dragHasFiles(event.dataTransfer?.types)) event.preventDefault(); };
  for (const type of ["dragenter", "dragover", "drop"] as const) target.addEventListener(type, keep);
}

export function addFiles(current: readonly Attachment[], files: readonly File[], make: (file: File, image: boolean) => Attachment,
  allow: { images?: boolean; files?: boolean } = { images: true }, limits: UploadLimits = OLDER_LIMITS):
  { next: Attachment[]; added: Attachment[]; note: Message[] } {
  const added: Attachment[] = [];
  let skippedType = 0, skippedSize = 0, skippedFileSize = 0, skippedCount = 0;
  for (const file of files) {
    // Images off but files on, or one too large to show the model: a picture goes as a plain file (the server does the same).
    const image = allow.images !== false && isAttachableImage(file) && (!allow.files || file.size <= limits.image);
    if (!image && !allow.files) { skippedType++; continue; }
    if (image && file.size > limits.image) { skippedSize++; continue; }
    if (!image && file.size > limits.file) { skippedFileSize++; continue; }
    if (current.length + added.length >= MAX_ATTACHMENTS) { skippedCount++; continue; }
    added.push(make(file, image));
  }
  const notes = [
    skippedCount ? (allow.files ? deferred.t("chat:attach.maxAttachments", { count: MAX_ATTACHMENTS }) : deferred.t("chat:attach.maxImages", { count: MAX_ATTACHMENTS })) : null,
    skippedSize ? deferred.t("chat:attach.imageSize", { size: formatLimit(limits.image) }) : null,
    skippedFileSize ? deferred.t("chat:attach.fileSize", { size: formatLimit(limits.file) }) : null,
    skippedType ? deferred.t("chat:attach.types") : null,
  ].filter((note): note is Message => note !== null);
  return { next: [...current, ...added], added, note: notes };
}

export function updateAttachment(list: readonly Attachment[], key: string, change: Partial<Attachment>): Attachment[] {
  return list.map((item) => (item.key === key ? { ...item, ...change } : item));
}

export function canSendWith(text: string, list: readonly Attachment[]): boolean {
  if (list.some((item) => item.status !== "done")) return false;
  return hasContent(text, list);
}

/** Whether there is anything to send, ready or not. */
export function hasContent(text: string, list: readonly Attachment[]): boolean { return text.trim().length > 0 || list.length > 0; }

export function uploadIds(list: readonly Attachment[]): string[] {
  return list.flatMap((item) => (item.status === "done" && item.uploadId ? [item.uploadId] : []));
}

export function noteText(notes: readonly Message[]): string {
  return notes.map(say).join(" ");
}

export function attachmentLabel(item: Attachment, index: number): string {
  const name = item.file.name || (item.kind === "file" ? i18n.t("chat:attach.fileN", { n: index + 1 }) : i18n.t("chat:attach.imageN", { n: index + 1 }));
  if (item.status === "uploading") return i18n.t("chat:attach.uploading", { name, percent: Math.round(item.progress * 100) });
  if (item.status === "failed") return i18n.t("chat:attach.uploadFailed", { name });
  return i18n.t("chat:attach.attached", { name });
}

export function takeSent(list: readonly Attachment[], keys: readonly string[]): { taken: Attachment[]; kept: Attachment[] } {
  const sent = new Set(keys);
  return { taken: list.filter((item) => sent.has(item.key)), kept: list.filter((item) => !sent.has(item.key)) };
}

export function captureSend(list: readonly Attachment[]): { keys: string[]; ids: string[]; files: Array<{ id: string; name: string; type: string }>; refiled: string[] } {
  const done = list.filter((item) => item.status === "done" && (item.uploadId || item.filed));
  const uploaded = done.filter((item) => item.uploadId);
  return { keys: done.map((item) => item.key), ids: uploaded.filter((item) => item.kind !== "file").map((item) => item.uploadId!),
    files: uploaded.filter((item) => item.kind === "file").map((item) => ({ id: item.uploadId!, name: item.file.name, type: item.file.type })),
    refiled: done.flatMap((item) => (item.filed ? [item.filed.path] : [])) };
}

/** In sessionStorage: iPad Safari reloads a backgrounded tab freely, and the tray would come back empty while its uploads sat staged. */
export interface KeptUpload { uploadId: string; kind: "image" | "file"; name: string; type: string; size: number }
export function keptUploads(list: readonly Attachment[]): KeptUpload[] {
  // One still being read back stays kept whatever its state: until the server says it is gone, it is not.
  return list.flatMap((item) => item.restore ? [item.restore] : item.status === "done" && item.uploadId && !item.filed
    ? [{ uploadId: item.uploadId, kind: item.kind ?? "image", name: item.file.name, type: item.file.type, size: item.file.size }] : []);
}
/** Counted, shown as uploading, and blocking Send like one. */
export function restoringAttachment(key: string, home: string, kept: KeptUpload): Attachment {
  return { key, home, file: { name: kept.name, type: kept.type, size: kept.size } as File, preview: "", kind: kept.kind, status: "uploading", progress: 0, uploadId: kept.uploadId, restore: kept };
}
export function parseKeptUploads(raw: string | null): KeptUpload[] {
  if (!raw) return [];
  try {
    const value = JSON.parse(raw) as unknown;
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is KeptUpload => !!item && typeof item === "object"
      && typeof item.uploadId === "string" && /^[a-f0-9]{32}$/.test(item.uploadId) && (item.kind === "image" || item.kind === "file")
      && typeof item.name === "string" && item.name.length <= 1024 && typeof item.type === "string" && item.type.length <= 255
      && typeof item.size === "number" && Number.isFinite(item.size) && item.size >= 0).slice(0, MAX_ATTACHMENTS);
  } catch { return []; }
}
export function restoredAttachment(key: string, kept: KeptUpload, preview: string, size = kept.size): Omit<Attachment, "home"> {
  return { key, file: { name: kept.name, type: kept.type, size } as File, preview, kind: kept.kind, status: "done", progress: 1, uploadId: kept.uploadId };
}

/** One atomic tray change. Returns what was dropped, for its cleanup. */
export function replaceItems(current: readonly Attachment[], dropKeys: readonly string[], added: readonly Attachment[]): { next: Attachment[]; dropped: Attachment[] } {
  const drop = new Set(dropKeys);
  return { next: [...current.filter((item) => !drop.has(item.key)), ...added], dropped: current.filter((item) => drop.has(item.key)) };
}

export function filedAttachment(key: string, home: string, filed: WebFiledFile): Attachment {
  return { key, home, file: { name: filed.name, type: filed.type, size: filed.size } as File, preview: "", kind: "file", status: "done", progress: 1, filed };
}

/** The same form as the server's file marker (fileStore formatBytes). */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  return bytes < 1024 ** 3 ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}
/** A limit as a sentence shows it: "20 MB", "2 GB". */
const formatLimit = (bytes: number) => formatSize(bytes).replace(".0 ", " ");
