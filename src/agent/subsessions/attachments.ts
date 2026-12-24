/**
 * The files task_finish attaches to its report. Each is copied when the report
 * is made into the web view's store (src/web/outgoing-media.ts) under the
 * task's key, so the owner opens the file that was judged then, by an id, and
 * never a path the browser names.
 */
import { basename } from "node:path";
import { OUTGOING_FILE_TYPE, OutgoingMediaError, type OutgoingMediaStore } from "../../web/outgoing-media.js";
import type { AttachmentRefusal, FiledAttachment } from "./service-types.js";

export class AttachmentError extends Error {
  constructor(readonly code: AttachmentRefusal) { super(code); }
}

/** Longest name kept for a file, in code points. */
const NAME_MAX = 120;

/** The name a card shows: the path's last part as the task wrote it, without control or format characters. */
export function attachmentName(path: string): string {
  const name = Array.from(basename(path.trim()).replace(/[\p{Cc}\p{Cf}]/gu, "")).slice(0, NAME_MAX).join("").trim();
  return name || "file";
}

/**
 * File one attachment: `isPrivate` on the store judges it as a file the
 * task's turn sends; `within` confines it to a directory (an agent CLI task's
 * own). Throws an AttachmentError.
 */
export function fileAttachment(store: OutgoingMediaStore, key: string, path: string, within?: string): FiledAttachment {
  try {
    const filed = store.file(key, [], path, within !== undefined ? { within } : {});
    return { id: filed.id, name: attachmentName(path), size: filed.size ?? 0, image: filed.type !== OUTGOING_FILE_TYPE };
  } catch (err) {
    if (err instanceof OutgoingMediaError) throw new AttachmentError(err.code);
    throw err;
  }
}
