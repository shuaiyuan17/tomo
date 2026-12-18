import { closeSync, fstatSync, lstatSync, readdirSync, readSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { openNoFollow } from "../home/files.js";
import { isEnoent } from "../fs-utils.js";

/**
 * The Shelf: things Tomo made for the owner to keep and open again, one file
 * each, directly in `<workspace>/shelf/`. No manifest: the folder is the
 * truth. A file's name is its identity (writing the same name again updates
 * it in place), its extension its kind, and its title comes from an HTML
 * `<title>` or a Markdown file's first `# ` heading, else the name.
 *
 * Read the way home assets are (src/home/files.ts): `shelf` must be a real
 * directory exactly there (by real path, so never a symlink), a name is
 * matched against a closed pattern before it is joined to anything, and a
 * file must be an ordinary single-link file (a hard link could alias
 * anything, `memory/private` included), opened with O_NOFOLLOW and checked
 * again after the open. Subfolders and dot files are not looked at.
 *
 * No config, no logger: this module runs in the web process.
 */

export const SHELF_DIR = "shelf";
/** Most items a listing returns (the newest). */
export const MAX_SHELF_ITEMS = 500;
/** Largest file served. */
export const MAX_SHELF_FILE_BYTES = 50 * 1024 * 1024;
/** How much of an HTML or Markdown file is read for its title. */
const TITLE_HEAD_BYTES = 16 * 1024;
const MAX_TITLE_CHARS = 200;
/**
 * A name a shelf file may have: any characters a person would use in a file
 * name (any script, spaces, dashes, punctuation, emoji) but no `/` or `\`,
 * no control or invisible formatting character (no bidi tricks), and not
 * starting with a dot or a space (so never a dot file, `.` or `..`). Matched
 * before the name is joined to anything; it is only ever one path component.
 */
export const SHELF_NAME = /^[^./\\\s\p{Cc}\p{Cf}][^/\\\p{Cc}\p{Cf}]{0,199}$/u;

export type ShelfKind = "page" | "markdown" | "text" | "pdf" | "image" | "slides" | "document" | "spreadsheet" | "file";

const KINDS: Record<string, ShelfKind> = {
  html: "page", htm: "page",
  md: "markdown", markdown: "markdown",
  txt: "text", text: "text", json: "text",
  pdf: "pdf",
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", svg: "image", heic: "image",
  pptx: "slides", ppt: "slides", key: "slides",
  docx: "document", doc: "document", pages: "document", rtf: "document",
  xlsx: "spreadsheet", xls: "spreadsheet", csv: "spreadsheet", numbers: "spreadsheet",
};

export interface ShelfItem {
  name: string;
  kind: ShelfKind;
  title: string;
  size: number;
  /** Last modified, epoch milliseconds. */
  updatedAt: number;
}

/** The shelf folder exists but cannot be read (not a directory, a symlink, no permission): never shown as empty. */
export class ShelfUnreadableError extends Error {
  constructor() { super("shelf unreadable"); }
}

export function isShelfName(name: string): boolean {
  return SHELF_NAME.test(name) && Buffer.byteLength(name) <= 255;
}

export function shelfKind(name: string): ShelfKind {
  const ext = /\.([A-Za-z0-9]{1,10})$/.exec(name)?.[1]?.toLowerCase() ?? "";
  return KINDS[ext] ?? "file";
}

/**
 * The real path of `<workspace>/shelf`; null when it does not exist (nothing
 * made yet). Throws ShelfUnreadableError when it is there but is not a real
 * directory exactly there.
 */
export function shelfDirectory(workspaceDir: string): string | null {
  let workspace: string;
  try { workspace = realpathSync.native(workspaceDir); } catch { throw new ShelfUnreadableError(); }
  const want = join(workspace, SHELF_DIR);
  try {
    const stat = lstatSync(want);
    if (!stat.isDirectory() || realpathSync.native(want) !== want) throw new ShelfUnreadableError();
    return want;
  } catch (error) {
    if (isEnoent(error)) return null;
    throw error instanceof ShelfUnreadableError ? error : new ShelfUnreadableError();
  }
}

/**
 * What is on the shelf, newest first, at most MAX_SHELF_ITEMS. Files that
 * could not be served (a name outside SHELF_NAME, a link, a hard link, not
 * an ordinary file, over MAX_SHELF_FILE_BYTES) are left out. Throws ShelfUnreadableError when the
 * folder cannot be read: unreadable is not empty.
 */
export function listShelf(workspaceDir: string): ShelfItem[] {
  const dir = shelfDirectory(workspaceDir);
  if (!dir) return [];
  let entries: import("node:fs").Dirent[];
  // The folder read must be the one checked: the same inode before and after
  // (a shelf swapped for a link mid-way lists nothing of where it points).
  const identity = () => { try { const stat = lstatSync(dir); return stat.isDirectory() ? `${stat.dev}:${stat.ino}` : undefined; } catch { return undefined; } };
  const before = identity();
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { throw new ShelfUnreadableError(); }
  const found: { name: string; size: number; mtimeMs: number }[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !isShelfName(entry.name)) continue;
    try {
      const stat = lstatSync(join(dir, entry.name));
      // Listed only if it can be served: an ordinary single-link file within the size limit.
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_SHELF_FILE_BYTES) continue;
      found.push({ name: entry.name, size: stat.size, mtimeMs: stat.mtimeMs });
    } catch { /* gone since the listing, or unreadable: left out */ }
  }
  if (!before || identity() !== before || shelfDirectory(workspaceDir) !== dir) throw new ShelfUnreadableError();
  found.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
  return found.slice(0, MAX_SHELF_ITEMS).map(({ name, size, mtimeMs }) => {
    const kind = shelfKind(name);
    const title = kind === "page" || kind === "markdown" ? readTitle(join(dir, name), kind) : undefined;
    return { name, kind, title: title || name, size, updatedAt: Math.round(mtimeMs) };
  });
}

/** An HTML file's `<title>` or a Markdown file's first `# ` heading, from its first bytes. */
function readTitle(path: string, kind: "page" | "markdown"): string | undefined {
  let fd: number;
  try { fd = openNoFollow(path); } catch { return undefined; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) return undefined;
    const head = Buffer.alloc(Math.min(TITLE_HEAD_BYTES, stat.size));
    let length = 0;
    while (length < head.length) { const n = readSync(fd, head, length, head.length - length, null); if (n === 0) break; length += n; }
    return titleOf(head.subarray(0, length).toString("utf8"), kind);
  } catch { return undefined; }
  finally { closeSync(fd); }
}

export function titleOf(text: string, kind: "page" | "markdown"): string | undefined {
  const raw = kind === "page"
    ? /<title[^>]*>([\s\S]*?)<\/title\s*>/i.exec(text)?.[1]
    : /^#[ \t]+(.+?)[ \t#]*$/m.exec(text.replace(/^\uFEFF/, "").replace(/^---\n[\s\S]*?\n---\n/, ""))?.[1];
  if (raw === undefined) return undefined;
  const decoded = kind === "page" ? decodeEntities(raw) : raw;
  // eslint-disable-next-line no-control-regex -- control characters are what this removes
  const clean = decoded.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return clean ? [...clean].slice(0, MAX_TITLE_CHARS).join("") : undefined;
}

function decodeEntities(text: string): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };
  return text.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,6});/gi, (whole, code: string) => {
    if (code[0] !== "#") return named[code.toLowerCase()] ?? whole;
    const value = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
    return value > 0 && value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff) ? String.fromCodePoint(value) : whole;
  });
}

export interface ShelfFile {
  /** An open descriptor of the checked file; the caller closes it (or hands it to a stream that does). */
  fd: number;
  size: number;
  name: string;
}

/**
 * Opens one shelf file, by name, for serving; undefined for every refusal
 * (no such name, a name outside SHELF_NAME, a link or hard link, not an
 * ordinary file, larger than MAX_SHELF_FILE_BYTES, no readable shelf), so
 * the route answers them all with the same 404.
 */
export function openShelfFile(workspaceDir: string, name: string): ShelfFile | undefined {
  if (!isShelfName(name)) return undefined;
  let dir: string | null;
  try { dir = shelfDirectory(workspaceDir); } catch { return undefined; }
  if (!dir) return undefined;
  let fd: number;
  try { fd = openNoFollow(join(dir, name)); } catch { return undefined; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_SHELF_FILE_BYTES) { closeSync(fd); return undefined; }
    return { fd, size: stat.size, name };
  } catch { closeSync(fd); return undefined; }
}

/**
 * A PDF by its bytes, not its name: the file starts with the `%PDF-` header.
 * The one test for serving a shelf file as `application/pdf`, which in Safari
 * is unsandboxed, in the app's own origin (src/web/http.ts shelfPdfCsp): an
 * HTML file named `.pdf` never passes it.
 */
export function isPdfBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 5 && Buffer.from(bytes.subarray(0, 5)).toString("latin1") === "%PDF-";
}

/** Reads an opened shelf file whole (it must still be the size it was opened at). */
export function readShelfFile(file: ShelfFile): Buffer | undefined {
  try {
    const bytes = Buffer.alloc(file.size);
    let length = 0;
    while (length < file.size) { const n = readSync(file.fd, bytes, length, file.size - length, null); if (n === 0) break; length += n; }
    return length === file.size ? bytes : undefined;
  } catch { return undefined; }
  finally { closeSync(file.fd); }
}
