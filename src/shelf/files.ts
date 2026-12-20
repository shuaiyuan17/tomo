import { closeSync, constants, fstatSync, lstatSync, readSync, realpathSync, type Dir, type Dirent } from "node:fs";
import { lstat, open, opendir, realpath, type FileHandle } from "node:fs/promises";
import { join, sep } from "node:path";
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
 * again after the open. Dot files are not looked at.
 *
 * One level of folders: a real directory directly in `shelf/` (a name in
 * SHELF_NAME, never a link, its real path inside the shelf) is a folder on
 * the Shelf, and its files are read the same way. Anything deeper, and a
 * folder that cannot be read, is not shown. A file is addressed by its path:
 * `<name>` at the top or `<folder>/<name>` (shelfPath / parseShelfPath), and
 * no other shape.
 *
 * No config, no logger: this module runs in the web process.
 */

export const SHELF_DIR = "shelf";
/** Most items a listing returns (the newest), at the top and in each folder. */
const MAX_SHELF_ITEMS = 500;
/** Most folders a listing returns (the most recently changed). */
const MAX_SHELF_FOLDERS = 200;
/** Most directory entries a listing looks at, the top's and every folder's together. */
const MAX_SHELF_SCANNED = 10_000;
/** Most items a listing returns (and reads titles for), the top's and every folder's together. */
const MAX_SHELF_LISTED = 2_000;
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
const SHELF_NAME = /^[^./\\\s\p{Cc}\p{Cf}][^/\\\p{Cc}\p{Cf}]{0,199}$/u;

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
  /** The file's own name (never a path). */
  name: string;
  /** The folder it is in; absent at the top of the shelf. */
  folder?: string;
  kind: ShelfKind;
  title: string;
  size: number;
  /** Last modified, epoch milliseconds. */
  updatedAt: number;
}

interface ShelfFolder {
  name: string;
  /** How many files in it can be served (all of them, not only the listed ones). */
  count: number;
  /** Its newest file's last change, epoch ms; absent when it has none. */
  updatedAt?: number;
  /** Newest first, at most MAX_SHELF_ITEMS. */
  items: ShelfItem[];
  /** Fewer listed than it holds (a listing limit, readShelf): its page says there is more. */
  truncated?: true;
}

export interface ShelfListing {
  /** The files at the top of the shelf. */
  items: ShelfItem[];
  /** Its folders, most recently changed first (an empty one last). */
  folders: ShelfFolder[];
  /** A listing limit cut something (readShelf): not everything on the shelf is here. */
  truncated?: true;
}

/** The shelf folder exists but cannot be read (not a directory, a symlink, no permission): never shown as empty. */
export class ShelfUnreadableError extends Error {
  constructor() { super("shelf unreadable"); }
}

function isShelfName(name: string): boolean {
  return SHELF_NAME.test(name) && Buffer.byteLength(name) <= 255;
}

/**
 * A request's path split into its folder and name: `<name>` or
 * `<folder>/<name>`, each part one SHELF_NAME component (so no `..`, no
 * dot, no empty part, no leading `/`, no backslash, no control character).
 * Undefined for every other shape. The path is never decoded again here: a
 * literal `%2e%2e` is a name like any other.
 */
export function parseShelfPath(path: string): { folder?: string; name: string } | undefined {
  const [first, second, ...more] = path.split("/");
  if (first === undefined || more.length > 0) return undefined;
  if (second === undefined) return isShelfName(first) ? { name: first } : undefined;
  return isShelfName(first) && isShelfName(second) ? { folder: first, name: second } : undefined;
}

/** An item's path, as the file routes take it. */
export function shelfPath(item: { name: string; folder?: string }): string {
  return item.folder ? `${item.folder}/${item.name}` : item.name;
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
function shelfDirectory(workspaceDir: string): string | null {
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
 * What is at the top of the shelf, newest first, at most MAX_SHELF_ITEMS
 * (readShelf has the folders too).
 */
export async function listShelf(workspaceDir: string): Promise<ShelfItem[]> {
  return (await readShelf(workspaceDir)).items;
}

/**
 * What is on the shelf: the files at the top and one level of folders with
 * theirs, each newest first, at most MAX_SHELF_ITEMS. Files that could not be
 * served (a name outside SHELF_NAME, a link, a hard link, not an ordinary
 * file, over MAX_SHELF_FILE_BYTES) are left out; so is a folder that is a
 * link, a dot folder, one that cannot be read, and anything deeper. Throws
 * ShelfUnreadableError when the shelf itself cannot be read: unreadable is
 * not empty.
 *
 * Asynchronous and bounded, so a huge shelf never holds the web process:
 * at most MAX_SHELF_SCANNED directory entries are looked at in all, and at
 * most MAX_SHELF_LISTED items listed (their titles read) in all. Whatever a
 * limit cut (those two, MAX_SHELF_ITEMS, MAX_SHELF_FOLDERS) sets
 * `truncated`; a folder's `count` is then what was seen.
 */
export async function readShelf(workspaceDir: string, options: ShelfReadOptions = {}): Promise<ShelfListing> {
  const dir = shelfDirectory(workspaceDir);
  if (!dir) return { items: [], folders: [] };
  const budget = { scan: options.scanned ?? MAX_SHELF_SCANNED, truncated: false };
  // The folder read must be the one checked: the same inode before and after
  // (a shelf swapped for a link mid-way lists nothing of where it points).
  const before = await directoryIdentity(dir);
  const read = await scan(dir, budget);
  if (!read) throw new ShelfUnreadableError();
  const entries = read.entries;
  const top = await servableFiles(dir, entries);
  const folders: { name: string; path: string; files: Found[]; cut: boolean }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isShelfName(entry.name)) continue;
    // The scan budget spent: no more folders (an unread one would only be an empty shell).
    if (budget.scan <= 0) { budget.truncated = true; break; }
    const folder = await checkedFolder(dir, entry.name);
    if (!folder) continue;
    const inner = await scan(folder.path, budget);
    if (!inner) continue; // unreadable: not shown
    const files = await servableFiles(folder.path, inner.entries);
    await options.afterFolderRead?.(folder.path);
    // Still the folder checked, after everything in it was looked at: the
    // same real path and the same inode (not swapped for a link or another
    // directory meanwhile); otherwise it is left out.
    const after = await checkedFolder(dir, entry.name);
    if (!after || after.path !== folder.path || after.identity !== folder.identity) continue;
    folders.push({ name: entry.name, path: folder.path, files, cut: inner.cut });
  }
  if (!before || (await directoryIdentity(dir)) !== before || shelfDirectory(workspaceDir) !== dir) throw new ShelfUnreadableError();
  const newest = (files: Found[]) => files[0]?.mtimeMs ?? -Infinity;
  folders.sort((a, b) => newest(b.files) - newest(a.files) || a.name.localeCompare(b.name));
  if (folders.length > MAX_SHELF_FOLDERS) budget.truncated = true;
  let listed = options.listed ?? MAX_SHELF_LISTED;
  const take = (found: Found[]) => {
    const n = Math.min(found.length, MAX_SHELF_ITEMS, listed);
    if (n < found.length) budget.truncated = true;
    listed -= n;
    return found.slice(0, n);
  };
  const items = await toItems(dir, take(top));
  const shown: ShelfFolder[] = [];
  for (const { name, path, files, cut } of folders.slice(0, MAX_SHELF_FOLDERS)) {
    const listedHere = take(files);
    const [newest] = files;
    // `count` is what was seen; `truncated` when its list is shorter than that, or it was not read to the end.
    shown.push({ name, count: files.length, ...(newest ? { updatedAt: Math.round(newest.mtimeMs) } : {}), items: await toItems(path, listedHere, name),
      ...(cut || listedHere.length < files.length ? { truncated: true as const } : {}) });
  }
  return { items, folders: shown, ...(budget.truncated ? { truncated: true as const } : {}) };
}

/** Smaller limits, and a step between reading a folder and checking it again: for tests only. */
export interface ShelfReadOptions { scanned?: number; listed?: number; afterFolderRead?: (path: string) => void | Promise<void> }

type Found = { name: string; size: number; mtimeMs: number };

async function directoryIdentity(path: string): Promise<string | undefined> {
  try { const stat = await lstat(path); return stat.isDirectory() ? `${stat.dev}:${stat.ino}` : undefined; } catch { return undefined; }
}

/**
 * A directory's entries, at most what is left of the scan budget (an
 * opendir walk stops there: a huge folder is never read whole); undefined
 * when it cannot be read.
 */
async function scan(path: string, budget: { scan: number; truncated: boolean }): Promise<{ entries: Dirent[]; cut: boolean } | undefined> {
  const entries: Dirent[] = [];
  let cut = false;
  let handle: Dir;
  try { handle = await opendir(path); } catch { return undefined; }
  try {
    for (;;) {
      const entry = await handle.read();
      if (!entry) break;
      if (budget.scan <= 0) { budget.truncated = true; cut = true; break; }
      budget.scan--;
      entries.push(entry);
    }
  } catch { return undefined; }
  finally { await handle.close().catch(() => {}); }
  return { entries, cut };
}

/**
 * The real path of `<shelf>/<name>` when it is a real directory exactly
 * there (not a link, its real path inside the shelf); undefined otherwise.
 */
function folderPath(dir: string, name: string): string | undefined {
  if (!isShelfName(name)) return undefined;
  const want = join(dir, name);
  try {
    if (!lstatSync(want).isDirectory()) return undefined;
    const real = realpathSync.native(want);
    return real === want && real.startsWith(dir + sep) ? real : undefined;
  } catch { return undefined; }
}

/** folderPath's checks, asynchronously, with the folder's identity (dev:ino) for a check after it was read. */
async function checkedFolder(dir: string, name: string): Promise<{ path: string; identity: string } | undefined> {
  if (!isShelfName(name)) return undefined;
  const want = join(dir, name);
  try {
    const stat = await lstat(want);
    if (!stat.isDirectory()) return undefined;
    const real = await realpath(want);
    return real === want && real.startsWith(dir + sep) ? { path: real, identity: `${stat.dev}:${stat.ino}` } : undefined;
  } catch { return undefined; }
}

/** The entries of `dir` that can be served, newest first: an ordinary single-link file within the size limit. */
async function servableFiles(dir: string, entries: Dirent[]): Promise<Found[]> {
  const found: Found[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !isShelfName(entry.name)) continue;
    try {
      const stat = await lstat(join(dir, entry.name));
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_SHELF_FILE_BYTES) continue;
      found.push({ name: entry.name, size: stat.size, mtimeMs: stat.mtimeMs });
    } catch { /* gone since the listing, or unreadable: left out */ }
  }
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
}

async function toItems(dir: string, found: Found[], folder?: string): Promise<ShelfItem[]> {
  const items: ShelfItem[] = [];
  for (const { name, size, mtimeMs } of found) {
    const kind = shelfKind(name);
    const title = kind === "page" || kind === "markdown" ? await readTitle(join(dir, name), kind) : undefined;
    items.push({ name, ...(folder ? { folder } : {}), kind, title: title || name, size, updatedAt: Math.round(mtimeMs) });
  }
  return items;
}

/**
 * An HTML file's `<title>` or a Markdown file's first `# ` heading, from its
 * first bytes. Opened as openNoFollow does (O_NOFOLLOW, then the same inode
 * and real path as asked), asynchronously.
 */
async function readTitle(path: string, kind: "page" | "markdown"): Promise<string | undefined> {
  let handle: FileHandle;
  try { handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return undefined; }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1) return undefined;
    const now = await lstat(path);
    if (now.ino !== stat.ino || now.dev !== stat.dev || (await realpath(path)) !== path) return undefined;
    const head = Buffer.alloc(Math.min(TITLE_HEAD_BYTES, stat.size));
    let length = 0;
    while (length < head.length) { const { bytesRead } = await handle.read(head, length, head.length - length, length); if (bytesRead === 0) break; length += bytesRead; }
    return titleOf(head.subarray(0, length).toString("utf8"), kind);
  } catch { return undefined; }
  finally { await handle.close().catch(() => {}); }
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
 * Opens one shelf file, by its path (`<name>` or `<folder>/<name>`,
 * parseShelfPath), for serving; undefined for every refusal (no such file,
 * any other shape of path, a folder that is a link or not a real directory
 * in the shelf, a file that is a link or hard link, not an ordinary file,
 * larger than MAX_SHELF_FILE_BYTES, no readable shelf), so the route answers
 * them all with the same 404. `name` in the result is the file's own name.
 */
export function openShelfFile(workspaceDir: string, path: string): ShelfFile | undefined {
  const parsed = parseShelfPath(path);
  if (!parsed) return undefined;
  let dir: string | null;
  try { dir = shelfDirectory(workspaceDir); } catch { return undefined; }
  if (!dir) return undefined;
  const parent = parsed.folder === undefined ? dir : folderPath(dir, parsed.folder);
  if (!parent) return undefined;
  const target = join(parent, parsed.name);
  // openNoFollow refuses a target whose real path is not the one asked for (a link anywhere on the way).
  if (!target.startsWith(dir + sep)) return undefined;
  let fd: number;
  try { fd = openNoFollow(target); } catch { return undefined; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_SHELF_FILE_BYTES) { closeSync(fd); return undefined; }
    return { fd, size: stat.size, name: parsed.name };
  } catch { closeSync(fd); return undefined; }
}

/**
 * A PDF by its bytes, not its name: the file starts with the `%PDF-` header.
 * The one test for serving a shelf file as `application/pdf`, which in Safari
 * is unsandboxed, in the app's own origin (src/web/api/shelf.ts shelfPdfCsp): an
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
