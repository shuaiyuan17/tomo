import { closeSync } from "node:fs";
import { openShelfFile } from "../shelf/files.js";

/**
 * A markdown link to a Shelf item (`[Plan](shelf://Reports/plan.pdf)`) renders
 * as a card in the web UI only; iMessage and Telegram show the raw markdown,
 * which opens nothing. So a channel sends those links as words, and in the
 * owner's private chat the file itself after the text. Only the wire copy
 * changes: the transcript keeps the link, so the web view still shows its card.
 *
 * The Shelf is the owner's: a group chat gets the name and never the file.
 * A path is the web card's (as written, then decoded once) and the file passes
 * the Shelf's own checks (`openShelfFile`: a regular file under the Shelf, one
 * folder deep, no link on the way, one name, at most MAX_SHELF_FILE_BYTES,
 * which also keeps it under the channels' upload limits). Links in code stay
 * as written.
 */

const SHELF_LINK = /\[([^\]\n]*)\]\(shelf:\/\/([^)\s]+)\)/g;
const FENCE = /^[ \t]*(?:>[ \t]?)*(`{3,}|~{3,})/;
const FENCE_CLOSE = /^[ \t]*(?:>[ \t]?)*(`{3,}|~{3,})[ \t]*$/;

export interface ShelfAttachment {
  /** The checked file's real path. */
  path: string;
  name: string;
}

export interface ShelfLinkPlan {
  /** The text with each link replaced by its words. */
  text: string;
  /** Files to send after the text, each once, in order. */
  files: ShelfAttachment[];
}

function shelfFile(workspaceDir: string, raw: string): ShelfAttachment | undefined {
  const paths = [raw];
  try { const decoded = decodeURIComponent(raw); if (decoded !== raw) paths.push(decoded); } catch { /* as written only */ }
  for (const path of paths) {
    const file = openShelfFile(workspaceDir, path);
    if (!file) continue;
    closeSync(file.fd);
    return { path: file.path, name: file.name };
  }
  return undefined;
}

/** The parts of a line outside inline code, as [start, end) offsets. */
function outsideCode(line: string): Array<[number, number]> {
  const parts: Array<[number, number]> = [];
  let from = 0;
  const ticks = /`+/g;
  let m: RegExpExecArray | null;
  while ((m = ticks.exec(line))) {
    const close = line.indexOf(m[0], m.index + m[0].length);
    if (close === -1) break;
    parts.push([from, m.index]);
    from = close + m[0].length;
    ticks.lastIndex = from;
  }
  parts.push([from, line.length]);
  return parts;
}

/**
 * The words and files for `text` sent to a chat. `attach`: the owner's
 * private chat, where an item that passes the Shelf's checks goes along
 * ("📎 name"); otherwise, or for an item that does not, only its name.
 * Undefined when the text holds no Shelf link.
 */
export function planShelfLinks(text: string, options: { workspaceDir: string; attach: boolean }): ShelfLinkPlan | undefined {
  if (!text.includes("shelf://")) return undefined;
  const files: ShelfAttachment[] = [];
  let changed = false;
  let fence: string | null = null;
  const lines = text.split("\n").map((line) => {
    if (fence) {
      const close = FENCE_CLOSE.exec(line)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) fence = null;
      return line;
    }
    const run = FENCE.exec(line)?.[1];
    if (run) { fence = run; return line; }
    if (!line.includes("shelf://")) return line;
    let out = "";
    let cursor = 0;
    for (const [start, end] of outsideCode(line)) {
      out += line.slice(cursor, start);
      out += line.slice(start, end).replace(SHELF_LINK, (_whole, label: string, raw: string) => {
        changed = true;
        const file = options.attach ? shelfFile(options.workspaceDir, raw) : undefined;
        const name = label.trim() || (file?.name ?? decodeName(raw));
        if (!file) return name;
        if (!files.some((f) => f.path === file.path)) files.push(file);
        return `📎 ${name}`;
      });
      cursor = end;
    }
    return out + line.slice(cursor);
  });
  return changed ? { text: lines.join("\n"), files } : undefined;
}

function decodeName(raw: string): string {
  let path = raw;
  try { path = decodeURIComponent(raw); } catch { /* as written */ }
  return path.split("/").pop() || path;
}

export interface ShelfLinkOptions {
  workspaceDir: string;
  /** The owner's private chat on this channel: only there do files go along. */
  isOwnerChat: (chatId: string) => boolean;
}

/** {@link planShelfLinks} for one outgoing text (or caption); undefined when nothing changes. */
export function shelfLinksFor(
  options: ShelfLinkOptions | undefined,
  message: { chatId: string; text: string; permissionPrompt?: true; plainText?: true },
): ShelfLinkPlan | undefined {
  if (!options || !message.text || message.permissionPrompt || message.plainText) return undefined;
  let attach = false;
  try { attach = options.isOwnerChat(message.chatId); } catch { /* not known to be the owner's: no file */ }
  return planShelfLinks(message.text, { workspaceDir: options.workspaceDir, attach });
}
