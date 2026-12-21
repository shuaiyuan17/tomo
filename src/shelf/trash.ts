import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, sep } from "node:path";
import { folderPath, isShelfName, parseShelfPath, shelfDirectory, shelfItemAt, type ShelfItem } from "./files.js";

/**
 * The Shelf's trash (`shelf/.trash/<id>/`): a file the owner deletes in the
 * app is moved here (a rename on the same disk, never an unlink) and can be
 * put back until it expires. A dot folder, so no listing shows it and no
 * shelf path can name it (parseShelfPath refuses a leading dot).
 *
 * Every path is checked as the file routes check theirs (files.ts): the
 * shelf a real directory exactly there, a folder a real directory in it, the
 * file an ordinary single-link file, never through a link. A refusal of any
 * kind is the one `not_found`, as the read routes answer.
 */

const SHELF_TRASH_DIR = ".trash";
/** How long a deleted file can be put back. */
export const SHELF_TRASH_DAYS = 30;
const TRASH_MS = SHELF_TRASH_DAYS * 86_400_000;
/** `<deletedAt ms>-<16 hex>`: the time it expires from is in the id, so a lost record still expires. */
const TRASH_ID = /^(\d{13})-([0-9a-f]{16})$/;
/** Inside an entry, beside the file: a dot name no shelf file can have. */
const RECORD = ".item.json";
const MAX_RECORD_BYTES = 4096;

interface ShelfTrashed { id: string; name: string; folder?: string; expiresAt: number }

export type ShelfDeleteResult = { trashed: ShelfTrashed } | { refused: "not_found" | "changed" };
export type ShelfRestoreResult = { item: ShelfItem } | { refused: "not_found" | "taken" };

/**
 * Moves `<name>` or `<folder>/<name>` to the trash, only if it is still the
 * version the page showed (`updatedAt`, epoch ms as listed): Tomo may be
 * writing it again. Only a file, never a folder.
 */
export function trashShelfFile(workspaceDir: string, path: string, updatedAt: number, now = Date.now()): ShelfDeleteResult {
  const notFound = { refused: "not_found" } as const;
  const parsed = parseShelfPath(path);
  if (!parsed) return notFound;
  let dir: string | null;
  try { dir = shelfDirectory(workspaceDir); } catch { return notFound; }
  if (!dir) return notFound;
  const parent = parsed.folder === undefined ? dir : folderPath(dir, parsed.folder);
  if (!parent) return notFound;
  const source = join(parent, parsed.name);
  if (!source.startsWith(dir + sep)) return notFound;
  const file = ordinaryFile(source);
  if (!file) return notFound;
  if (Math.round(file.mtimeMs) !== updatedAt) return { refused: "changed" };
  const trash = trashDirectory(dir, true);
  if (!trash) return notFound;
  const id = `${now}-${randomBytes(8).toString("hex")}`;
  const entry = join(trash, id);
  try { mkdirSync(entry, { mode: 0o700 }); } catch { return notFound; }
  const record: TrashRecord = { v: 1, name: parsed.name, ...(parsed.folder !== undefined ? { folder: parsed.folder } : {}), deletedAt: now };
  try {
    writeFileSync(join(entry, RECORD), JSON.stringify(record), { flag: "wx", mode: 0o600 });
    // Checked again just before the move: still the same file, its folder still the real one.
    const again = ordinaryFile(source);
    if (!again || again.ino !== file.ino || again.dev !== file.dev) throw new Error("changed");
    if (parsed.folder !== undefined && folderPath(dir, parsed.folder) !== parent) throw new Error("moved");
    renameSync(source, join(entry, parsed.name));
  } catch {
    removeEntry(entry);
    return notFound;
  }
  return { trashed: { id, name: parsed.name, ...(parsed.folder !== undefined ? { folder: parsed.folder } : {}), expiresAt: now + TRASH_MS } };
}

/**
 * Puts a trashed file back where it was. Never over another file (a link
 * then an unlink, which fails on a name taken meanwhile); its folder is made
 * again when it is gone.
 */
export async function restoreShelfFile(workspaceDir: string, id: string, now = Date.now()): Promise<ShelfRestoreResult> {
  const notFound = { refused: "not_found" } as const;
  const match = TRASH_ID.exec(id);
  if (!match || Number(match[1]) + TRASH_MS <= now) return notFound;
  let dir: string | null;
  try { dir = shelfDirectory(workspaceDir); } catch { return notFound; }
  if (!dir) return notFound;
  const trash = trashDirectory(dir, false);
  if (!trash) return notFound;
  const entry = realDirectory(join(trash, id), trash);
  if (!entry) return notFound;
  const record = readRecord(join(entry, RECORD));
  if (!record) return notFound;
  const trashed = join(entry, record.name);
  const file = ordinaryFile(trashed);
  if (!file) return notFound;
  let parent: string | undefined = dir;
  if (record.folder !== undefined) {
    parent = folderPath(dir, record.folder);
    if (!parent) {
      try { mkdirSync(join(dir, record.folder)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") return notFound; }
      parent = folderPath(dir, record.folder);
      if (!parent) return notFound;
    }
  }
  const target = join(parent, record.name);
  try { linkSync(trashed, target); } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EEXIST" ? { refused: "taken" } : notFound;
  }
  try { unlinkSync(trashed); } catch { /* the trashed name stays a second link; removed with its entry below */ }
  removeEntry(entry);
  const item = await shelfItemAt(parent, record.name, record.folder);
  return item ? { item } : notFound;
}

/**
 * Removes trashed files older than SHELF_TRASH_DAYS (by the time in their
 * id). Only real directories inside a real `.trash`; anything else there is
 * left alone. Returns how many went.
 */
export function purgeShelfTrash(workspaceDir: string, now = Date.now()): number {
  let dir: string | null;
  try { dir = shelfDirectory(workspaceDir); } catch { return 0; }
  if (!dir) return 0;
  const trash = trashDirectory(dir, false);
  if (!trash) return 0;
  let names: string[];
  try { names = readdirSync(trash); } catch { return 0; }
  let removed = 0;
  for (const name of names) {
    const match = TRASH_ID.exec(name);
    if (!match || Number(match[1]) + TRASH_MS > now) continue;
    const entry = realDirectory(join(trash, name), trash);
    if (!entry) continue;
    // rm does not follow links inside the entry: a link there is removed, never what it points at.
    try { rmSync(entry, { recursive: true, force: true }); removed++; } catch { /* left for the next pass */ }
  }
  return removed;
}

interface TrashRecord { v: 1; name: string; folder?: string; deletedAt: number }

/** `shelf/.trash`, a real directory exactly there; made when `create` and absent. */
function trashDirectory(dir: string, create: boolean): string | undefined {
  const want = join(dir, SHELF_TRASH_DIR);
  if (create) {
    try { mkdirSync(want, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") return undefined; }
  }
  return realDirectory(want, dir);
}

/** A real directory exactly at `path`, directly inside `parent` (never through a link). */
function realDirectory(path: string, parent: string): string | undefined {
  try {
    if (!lstatSync(path).isDirectory()) return undefined;
    const real = realpathSync.native(path);
    return real === path && real.startsWith(parent + sep) ? real : undefined;
  } catch { return undefined; }
}

/** An ordinary single-link file exactly at `path`, opened without following a link and checked to be the one named. */
function ordinaryFile(path: string): { ino: number; dev: number; mtimeMs: number } | undefined {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return undefined; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) return undefined;
    const named = lstatSync(path);
    if (named.ino !== stat.ino || named.dev !== stat.dev || realpathSync.native(path) !== path) return undefined;
    return { ino: stat.ino, dev: stat.dev, mtimeMs: stat.mtimeMs };
  } catch { return undefined; }
  finally { closeSync(fd); }
}

function readRecord(path: string): TrashRecord | undefined {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return undefined; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_RECORD_BYTES) return undefined;
    const bytes = Buffer.alloc(stat.size);
    let length = 0;
    while (length < bytes.length) { const n = readSync(fd, bytes, length, bytes.length - length, null); if (n === 0) break; length += n; }
    const value = JSON.parse(bytes.subarray(0, length).toString("utf8")) as Partial<TrashRecord>;
    if (value.v !== 1 || typeof value.name !== "string" || !isShelfName(value.name) || typeof value.deletedAt !== "number") return undefined;
    if (value.folder !== undefined && (typeof value.folder !== "string" || !isShelfName(value.folder))) return undefined;
    return { v: 1, name: value.name, ...(value.folder !== undefined ? { folder: value.folder } : {}), deletedAt: value.deletedAt };
  } catch { return undefined; }
  finally { closeSync(fd); }
}

/** An entry's record and whatever is left in it, then the entry itself. */
function removeEntry(entry: string): void {
  try {
    for (const name of readdirSync(entry)) {
      try { unlinkSync(join(entry, name)); } catch { /* left; rmdir below then fails and the purge takes it */ }
    }
    rmdirSync(entry);
  } catch { /* the purge takes it once it expires */ }
}
