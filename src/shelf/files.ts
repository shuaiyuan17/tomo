import { closeSync, constants, fstatSync, lstatSync, readSync, realpathSync, type Dir, type Dirent } from "node:fs";
import { lstat, open, opendir, realpath, type FileHandle } from "node:fs/promises";
import { join, sep } from "node:path";
import { openNoFollow } from "../home/files.js";
import { isEnoent } from "../fs-utils.js";

/**
 * The Shelf (`<workspace>/shelf/`, docs/web-ui.md): the folder is the truth, a
 * name is identity, the extension its kind, the title from `<title>` or a
 * first `# `. Read as home assets are (src/home/AGENTS.md, Assets confined),
 * dot files ignored, one level of real folders. No config, no logger: this
 * runs in the web process.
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
/** Any script, spaces, emoji; no slash, control or invisible format character, no leading dot or space. One path component. */
const SHELF_NAME = /^[^./\\\s\p{Cc}\p{Cf}][^/\\\p{Cc}\p{Cf}]{0,199}$/u;

export type ShelfKind = "page" | "markdown" | "text" | "pdf" | "image" | "slides" | "document" | "spreadsheet" | "video" | "file";

const KINDS: Record<string, ShelfKind> = {
  html: "page", htm: "page",
  md: "markdown", markdown: "markdown",
  txt: "text", text: "text", json: "text",
  pdf: "pdf",
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", svg: "image", heic: "image",
  pptx: "slides", ppt: "slides", key: "slides",
  docx: "document", doc: "document", pages: "document", rtf: "document",
  xlsx: "spreadsheet", xls: "spreadsheet", csv: "spreadsheet", numbers: "spreadsheet",
  mp4: "video", m4v: "video", mov: "video", webm: "video",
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

/** A Shelf file named elsewhere (a message asking about it): its path, its title and kind as they were then, and the passage asked about. */
export interface ShelfRef { path: string; title?: string; kind?: ShelfKind; quote?: string }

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

export function isShelfName(name: string): boolean {
  return SHELF_NAME.test(name) && Buffer.byteLength(name) <= 255;
}

/** `<name>` or `<folder>/<name>`, each a SHELF_NAME component; never decoded again (`%2e%2e` is a name). */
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
 * Null when absent; throws ShelfUnreadableError when not a real directory exactly there.
 * `at`: another folder of the workspace read with the Shelf's checks (a project's files), relative to it.
 */
export function shelfDirectory(workspaceDir: string, at: string = SHELF_DIR): string | null {
  let workspace: string;
  try { workspace = realpathSync.native(workspaceDir); } catch { throw new ShelfUnreadableError(); }
  const want = join(workspace, at);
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
 * Unservable files and unreadable or linked folders are left out; throws when
 * the shelf itself is unreadable. Bounded (MAX_SHELF_SCANNED entries,
 * MAX_SHELF_LISTED titles); any cut sets `truncated`.
 */
export async function readShelf(workspaceDir: string, options: ShelfReadOptions = {}): Promise<ShelfListing> {
  const dir = shelfDirectory(workspaceDir, options.at);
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
  if (!before || (await directoryIdentity(dir)) !== before || shelfDirectory(workspaceDir, options.at) !== dir) throw new ShelfUnreadableError();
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

/** `at`: as shelfDirectory's. The rest, for tests only: smaller limits, and a step between reading a folder and checking it again. */
export interface ShelfReadOptions { at?: string; scanned?: number; listed?: number; afterFolderRead?: (path: string) => void | Promise<void> }

type Found = { name: string; size: number; mtimeMs: number };

async function directoryIdentity(path: string): Promise<string | undefined> {
  try { const stat = await lstat(path); return stat.isDirectory() ? `${stat.dev}:${stat.ino}` : undefined; } catch { return undefined; }
}

/** Stops at the scan budget, so a huge folder is never read whole. */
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

/** Only a real directory exactly there, inside the shelf. */
export function folderPath(dir: string, name: string): string | undefined {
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

/** One file as a listing shows it (title read), or undefined when it is not an ordinary single-link file there. */
export async function shelfItemAt(dir: string, name: string, folder?: string): Promise<ShelfItem | undefined> {
  try {
    const stat = await lstat(join(dir, name));
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_SHELF_FILE_BYTES) return undefined;
    return (await toItems(dir, [{ name, size: stat.size, mtimeMs: stat.mtimeMs }], folder))[0];
  } catch { return undefined; }
}

/** Opened as openNoFollow does, asynchronously. */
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
  /** Where it is: the real path, no link on the way. */
  path: string;
}

/** Undefined for every refusal, so the route answers all with the same 404. */
export function openShelfFile(workspaceDir: string, path: string, at?: string): ShelfFile | undefined {
  const parsed = parseShelfPath(path);
  if (!parsed) return undefined;
  let dir: string | null;
  try { dir = shelfDirectory(workspaceDir, at); } catch { return undefined; }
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
    return { fd, size: stat.size, name: parsed.name, path: target };
  } catch { closeSync(fd); return undefined; }
}

/** By bytes: a PDF is served unsandboxed in Safari (shelfPdfCsp), so an HTML file named `.pdf` must not pass. */
export function isPdfBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 5 && Buffer.from(bytes.subarray(0, 5)).toString("latin1") === "%PDF-";
}

/**
 * The type a shelf video is served as to the page's `<video>`
 * (`/api/v1/shelf/video`), by its extension; undefined for anything else.
 * Only ever a video type, with `nosniff`: a browser plays it or gives up,
 * and never renders it as a page, whatever its bytes are.
 */
export function shelfVideoType(name: string): string | undefined {
  const ext = /\.([A-Za-z0-9]{1,10})$/.exec(name)?.[1]?.toLowerCase() ?? "";
  return VIDEO_TYPES[ext];
}
const VIDEO_TYPES: Record<string, string> = { mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm" };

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
