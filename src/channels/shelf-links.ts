import { closeSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { markdownRegions } from "../markdown-regions.js";
import { isOwnerHandle, type OwnerConfig } from "../owner.js";
import { openShelfFile, readShelfFile } from "../shelf/files.js";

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
  let path = url.slice(SCHEME.length);
  try { path = decodeURIComponent(path); } catch { /* as written */ }
  return path.split("/").pop() || path;
}

/**
 * The words and files for `text` sent to a chat: an attached item is
 * "📎 words", any other only its words (its file name when the link has
 * none). Undefined when the text holds no Shelf link.
 */
export function planShelfLinks(text: string, options: PlanOptions): ShelfLinkPlan | undefined {
  if (!text.includes(SCHEME)) return undefined;
  const links = markdownRegions(text).links.filter((link) => link.url.startsWith(SCHEME));
  if (links.length === 0) return undefined;
  const files: ShelfAttachment[] = [];
  const copies: string[] = [];
  let out = "";
  let from = 0;
  for (const link of links) {
    const sent = (realPath: string) => (options.sent?.(realPath) ?? false) || files.some((f) => f.realPath === realPath);
    const found = options.attach ? copyShelfFile({ ...options, sent }, link.url, copies) : undefined;
    const file = found === "sent" ? undefined : found;
    if (file) files.push(file);
    const words = link.text.trim() || (file?.name ?? nameOf(link.url));
    out += text.slice(from, link.start) + (found ? `📎 ${words}` : words);
    from = link.end;
  }
  const cleanup = () => { for (const dir of copies) rmSync(dir, { recursive: true, force: true }); };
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

/** A local file's real path, for "sent already"; undefined when it cannot be resolved. */
export function realPathOf(path: string): string | undefined {
  try { return realpathSync.native(path); } catch { return undefined; }
}

/**
 * {@link planShelfLinks} for one outgoing text (or caption); undefined when
 * nothing changes. `sent`: real paths of files this reply already sent,
 * added to as files go.
 */
export function shelfLinksFor(
  options: ShelfLinkOptions | undefined,
  message: { chatId: string; text: string; permissionPrompt?: true; plainText?: true },
  sent: ReadonlySet<string>,
): ShelfLinkPlan | undefined {
  if (!options || !message.text || message.permissionPrompt || message.plainText) return undefined;
  let attach = false;
  try { attach = options.isOwnerChat(message.chatId); } catch { /* not known to be the owner's: no file */ }
  return planShelfLinks(message.text, { workspaceDir: options.workspaceDir, copyDir: options.copyDir, attach, sent: (p) => sent.has(p) });
}

const replySent = new WeakMap<object, Set<string>>();

/**
 * Marks `message` as one of a reply's sends: they share `sent`, the real paths
 * of the files the reply has sent, so a Shelf file goes once per reply. Kept
 * beside the message, not in it: a copy, a log line or a comparison of the
 * message never carries it.
 */
export function inReply<T extends object>(message: T, sent: Set<string>): T {
  replySent.set(message, sent);
  return message;
}

/** The set {@link inReply} gave `message`, or a fresh one: a message on its own. */
export function replySentFiles(message: object): Set<string> {
  return replySent.get(message) ?? new Set();
}
