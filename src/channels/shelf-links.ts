import { closeSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { markdownRegions } from "../markdown-regions.js";
import { isOwnerHandle, type OwnerConfig } from "../owner.js";
import { log } from "../logger.js";
import { openShelfFile, readShelfFile } from "../shelf/files.js";
import { AttachmentUnreadableError, PartialSendError, isDefiniteFailure } from "./types.js";

/**
 * A markdown link to a Shelf item (`[Plan](shelf://Reports/plan.pdf)`) renders
 * as a card in the web UI only; iMessage and Telegram show the raw markdown,
 * which opens nothing. So a channel sends those links as words, and in the
 * owner's private chat the file itself after the text. Only the wire copy
 * changes: the transcript keeps the link, so the web view still shows its card.
 *
 * The Shelf is the owner's: any other chat gets the words and never the file.
 * Links are found by the web view's parser (markdownRegions), so one in code
 * stays as written. A path is the web card's (as written, then decoded once)
 * and the file passes the Shelf's own checks (`openShelfFile`: a regular file
 * under the Shelf, one folder deep, no link on the way, one name, at most
 * MAX_SHELF_FILE_BYTES, which also keeps it under the channels' upload
 * limits). It is read through the descriptor that was checked into a private
 * copy, which is what the channel sends: the Shelf path is never opened again.
 */

const SCHEME = "shelf://";
/** A link to a file of the project whose page it is on (web/src/shelf-link.tsx). No chat is a project's page: words only. */
const PROJECT_SCHEME = "project://";

export interface ShelfAttachment {
  /** The private copy to send. */
  path: string;
  name: string;
  /** The Shelf file's real path: what "sent already" is judged by. */
  realPath: string;
}

export interface ShelfLinkPlan {
  /** The text with each link replaced by its words. */
  text: string;
  /** Files to send after the text, each once, in order. */
  files: ShelfAttachment[];
  /** Removes the copies; call once the sends are done, whatever became of them. */
  cleanup(): void;
}

interface PlanOptions {
  workspaceDir: string;
  /** The owner's private chat: only then do files go along. */
  attach: boolean;
  /** Private to Tomo (not a temp dir a group turn may read): where the copies are made. */
  copyDir: string;
  /** A file already sent in this reply, by real path: named, not sent again. */
  sent?: (realPath: string) => boolean;
}

/** The Shelf file a link names, copied through its checked descriptor; undefined when it names none. */
function copyShelfFile(options: PlanOptions & { sent: (realPath: string) => boolean }, url: string, copies: string[]): ShelfAttachment | "sent" | undefined {
  const raw = url.slice(SCHEME.length);
  const paths = [raw];
  try { const decoded = decodeURIComponent(raw); if (decoded !== raw) paths.push(decoded); } catch { /* as written only */ }
  for (const path of paths) {
    const file = openShelfFile(options.workspaceDir, path);
    if (!file) continue;
    const { path: realPath, name } = file;
    if (options.sent(realPath)) { closeSync(file.fd); return "sent"; }
    const bytes = readShelfFile(file);
    if (!bytes) return undefined;
    const dir = join(options.copyDir, randomBytes(8).toString("hex"));
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      copies.push(dir);
      const copy = join(dir, name);
      writeFileSync(copy, bytes, { flag: "wx", mode: 0o600 });
      return { path: copy, name, realPath };
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function nameOf(url: string): string {
  let path = url.slice(url.indexOf("://") + 3);
  try { path = decodeURIComponent(path); } catch { /* as written */ }
  return path.split("/").pop() || path;
}

/**
 * The words and files for `text` sent to a chat: an attached item is
 * "📎 words", any other only its words (its file name when the link has
 * none). A link to a project's file is always its words. Undefined when the text holds neither.
 */
export function planShelfLinks(text: string, options: PlanOptions): ShelfLinkPlan | undefined {
  if (!text.includes(SCHEME) && !text.includes(PROJECT_SCHEME)) return undefined;
  const links = markdownRegions(text)?.links.filter((link) => link.url.startsWith(SCHEME) || link.url.startsWith(PROJECT_SCHEME));
  if (!links?.length) return undefined;
  const files: ShelfAttachment[] = [];
  const copies: string[] = [];
  let out = "";
  let from = 0;
  for (const link of links) {
    const sent = (realPath: string) => (options.sent?.(realPath) ?? false) || files.some((f) => f.realPath === realPath);
    const found = options.attach && link.url.startsWith(SCHEME) ? copyShelfFile({ ...options, sent }, link.url, copies) : undefined;
    const file = found === "sent" ? undefined : found;
    if (file) files.push(file);
    const words = link.text.trim() || (file?.name ?? nameOf(link.url));
    out += text.slice(from, link.start) + (found ? `📎 ${words}` : words);
    from = link.end;
  }
  const cleanup = () => {
    for (const dir of copies) {
      try { rmSync(dir, { recursive: true, force: true }); } catch (err) { log.warn({ err }, "Could not remove a Shelf file's outgoing copy"); }
    }
  };
  return { text: out + text.slice(from), files, cleanup };
}

export interface ShelfLinkOptions {
  workspaceDir: string;
  copyDir: string;
  /** The owner's private chat on this channel. */
  isOwnerChat: (chatId: string) => boolean;
}

/** For a channel: the owner by their handles on it, read at each send (`tomo config` may change them). */
export function ownerShelfLinks(channelName: string, options: { workspaceDir: string; copyDir: string; owner: () => OwnerConfig | undefined }): ShelfLinkOptions {
  return {
    workspaceDir: options.workspaceDir,
    copyDir: options.copyDir,
    isOwnerChat: (chatId) => isOwnerHandle(options.owner(), channelName, chatId),
  };
}

const STALE_COPY_MS = 60 * 60 * 1000;

/**
 * Removes copies left behind by a send that never got to clean up (a crash, a
 * kill): each entry of `copyDir` older than an hour. Links are removed, never
 * followed, and a `copyDir` that is not itself a real folder is left alone.
 */
export function sweepShelfCopies(copyDir: string, now = Date.now()): void {
  let names: string[];
  try {
    if (!lstatSync(copyDir).isDirectory()) return;
    names = readdirSync(copyDir);
  } catch {
    return;
  }
  for (const name of names) {
    const entry = join(copyDir, name);
    try {
      if (now - lstatSync(entry).mtimeMs < STALE_COPY_MS) continue;
      rmSync(entry, { recursive: true, force: true });
    } catch (err) {
      log.warn({ err }, "Could not remove a stale Shelf file copy");
    }
  }
}

/** A local file's real path, for "sent already"; undefined when it cannot be resolved. */
export function realPathOf(path: string): string | undefined {
  try { return realpathSync.native(path); } catch { return undefined; }
}

/**
 * {@link planShelfLinks} for one outgoing text (or caption); undefined when
 * nothing changes. `sent`: is this file (by real path) already sent, or going
 * in this send?
 */
export function shelfLinksFor(
  options: ShelfLinkOptions | undefined,
  message: { chatId: string; text: string; permissionPrompt?: true; plainText?: true },
  sent: (realPath: string) => boolean,
): ShelfLinkPlan | undefined {
  if (!options || !message.text || message.permissionPrompt || message.plainText) return undefined;
  let attach = false;
  try { attach = options.isOwnerChat(message.chatId); } catch { /* not known to be the owner's: no file */ }
  return planShelfLinks(message.text, { workspaceDir: options.workspaceDir, copyDir: options.copyDir, attach, sent });
}

/** Did a failed send prove the file it carried never went out? */
function fileProvablyNotSent(err: unknown): boolean {
  if (err instanceof PartialSendError) return !err.shipped.photo && fileProvablyNotSent(err.failure);
  return isDefiniteFailure(err) || err instanceof AttachmentUnreadableError;
}

/**
 * The files one reply has sent, by real path, shared by its sends so a Shelf
 * file goes once. A file counts once its send resolved, or failed in a way
 * that may still have delivered it (sending it again risks a duplicate); a
 * send that provably delivered nothing (refused, unreadable) leaves it free
 * for a later send in the reply, as a grouped send refused and sent in pieces.
 */
export class ReplyFiles {
  private readonly sent = new Set<string>();
  private readonly fromShelf = new Set<string>();
  private readonly planned = new Set<string>();

  /** Sent (or may have been), or yet to go as one of the reply's own attachments: a link to it only names it. */
  has(realPath: string): boolean {
    return this.sent.has(realPath) || this.planned.has(realPath);
  }

  /** Was the file at `path` sent for a Shelf link? Then a later `MEDIA:` tag for it is not sent again. */
  sentForLink(path: string): boolean {
    const real = realPathOf(path);
    return real !== undefined && this.fromShelf.has(real);
  }

  /** Files the reply attaches itself after its text: a link to one names it and leaves the sending to the attachment. */
  plan(realPaths: Iterable<string>): void {
    for (const path of realPaths) this.planned.add(path);
  }

  /** Runs one send carrying `realPaths`, counting them as sent unless it provably delivered none. */
  async sending<T>(realPaths: readonly string[], send: () => Promise<T>, forLink = false): Promise<T> {
    const record = () => {
      for (const path of realPaths) {
        this.sent.add(path);
        if (forLink) this.fromShelf.add(path);
      }
    };
    try {
      const result = await send();
      record();
      return result;
    } catch (err) {
      if (!fileProvablyNotSent(err)) record();
      throw err;
    }
  }
}

const replyFilesOf = new WeakMap<object, ReplyFiles>();

/**
 * Marks `message` as one of a reply's sends, sharing `files`. Kept beside the
 * message, not in it: a copy, a log line or a comparison of the message never
 * carries it.
 */
export function inReply<T extends object>(message: T, files: ReplyFiles): T {
  replyFilesOf.set(message, files);
  return message;
}

/** The files {@link inReply} gave `message`, or a fresh set: a message on its own. */
export function replyFiles(message: object): ReplyFiles {
  return replyFilesOf.get(message) ?? new ReplyFiles();
}
