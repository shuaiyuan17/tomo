import { type Stats, closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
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
 * kind is the one `not_found`, as the read routes answer; a failure after the
 * checks passed (the disk full, a directory that cannot be made) is `failed`,
 * so a client never takes a file still there for gone.
 *
 * Between the last check and the rename (or the link), a folder swapped for
 * a link by something already writing in the shelf could aim the call
 * elsewhere. Both check after. Restore undoes its link. Delete looks at what
 * landed in the trash: when it is not the file checked, it moves nothing
 * back (a move back could itself land somewhere unexpected), marks the entry
 * suspect (renamed `<id>.suspect`, or a `.suspect` file in it when that
 * fails) and refuses; a suspect entry cannot be put back from the app.
 *
 * Expiry goes by a positive mark: a `.verified` file, written only once what
 * landed is known to be the file checked. The purge removes only verified
 * entries, and only a verified one can be put back from the app; one without
 * the mark (suspect, a mark that could not be written, or an entry from
 * before the mark) stays, untouched, for a person to look at.
 */

const SHELF_TRASH_DIR = ".trash";
/** How long a deleted file can be put back. */
export const SHELF_TRASH_DAYS = 30;
const TRASH_MS = SHELF_TRASH_DAYS * 86_400_000;
/** `<deletedAt ms>-<16 hex>`: the time it expires from is in the id, so a lost record still expires. */
export const SHELF_TRASH_ID = /^(\d{13})-([0-9a-f]{16})$/;
/** Inside an entry, beside the file: a dot name no shelf file can have. */
const RECORD = ".item.json";
/** In an entry: what was moved in is the file that was checked, so it may expire. */
const VERIFIED = ".verified";
/** An entry's suffix, or a file in it: what was moved in is not the file that was checked. */
const SUSPECT = ".suspect";
const MAX_RECORD_BYTES = 4096;

interface ShelfTrashed { id: string; name: string; folder?: string; expiresAt: number }

/** `suspect`: something other than the file checked was moved into the trash entry `id`, kept there and marked. */
export type ShelfDeleteResult = { trashed: ShelfTrashed } | { refused: "not_found" | "changed" | "failed" } | { refused: "suspect"; id: string };
/** `item` absent: put back, but it could not be listed just after (Tomo moved it meanwhile). */
export type ShelfRestoreResult = { item?: ShelfItem } | { refused: "not_found" | "taken" | "failed" };
/**
 * Tests only: stand-ins for a race or a failing disk. `beforeMove`: before the last check; `beforeRename`: after it,
 * just before the move; `beforeMark`: before an entry is marked (verified or suspect); `beforeLink`: just before a
 * restore's link.
 */
export interface ShelfTrashHooks { beforeMove?: () => void; beforeRename?: () => void; beforeMark?: () => void; beforeLink?: () => void }

/**
 * Moves `<name>` or `<folder>/<name>` to the trash, only if it is still the
 * version the page showed (`updatedAt`, epoch ms as listed): Tomo may be
 * writing it again. Only a file, never a folder.
 */
export function trashShelfFile(workspaceDir: string, path: string, updatedAt: number, now = Date.now(), hooks: ShelfTrashHooks = {}): ShelfDeleteResult {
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
  const failed = { refused: "failed" } as const;
  try { mkdirSync(join(dir, SHELF_TRASH_DIR), { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") return failed; }
  const trash = trashDirectory(dir);
  if (!trash) return notFound;
  const id = `${now}-${randomBytes(8).toString("hex")}`;
  const entry = join(trash, id);
  try { mkdirSync(entry, { mode: 0o700 }); } catch { return failed; }
  const record: TrashRecord = { v: 1, name: parsed.name, ...(parsed.folder !== undefined ? { folder: parsed.folder } : {}), deletedAt: now };
  try { writeFileSync(join(entry, RECORD), JSON.stringify(record), { flag: "wx", mode: 0o600 }); }
  catch { removeEntry(entry); return failed; }
  hooks.beforeMove?.();
  // Checked again just before the move: still the same file, its folder still the real one.
  const again = ordinaryFile(source);
  const sameFolder = parsed.folder === undefined ? sameShelf(workspaceDir, dir) : folderPath(dir, parsed.folder) === parent;
  if (!again || again.ino !== file.ino || again.dev !== file.dev || !sameFolder) { removeEntry(entry); return notFound; }
  hooks.beforeRename?.();
  const moved = join(entry, parsed.name);
  try { renameSync(source, moved); }
  catch (error) {
    removeEntry(entry);
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? notFound : failed;
  }
  let landed: Stats | undefined;
  try { landed = lstatSync(moved); } catch { /* gone from the entry already */ }
  // The type and time too: an inode number freed meanwhile can be given to the stand-in.
  hooks.beforeMark?.();
  if (!landed || !landed.isFile() || !sameFile(landed, file) || landed.mtimeMs !== file.mtimeMs) {
    // Renamed out of the id pattern, so neither the purge nor a restore ever takes it; failing that, marked inside.
    try { renameSync(entry, `${entry}${SUSPECT}`); return { refused: "suspect", id: `${id}${SUSPECT}` }; }
    catch { try { writeFileSync(join(entry, SUSPECT), "", { flag: "wx", mode: 0o600 }); } catch { /* both refused: unverified, so never purged */ } }
    return { refused: "suspect", id };
  }
  // Unwritten, the entry never expires nor is put back by the app: it stays for a person (the file is safe in it).
  try { writeFileSync(join(entry, VERIFIED), "", { flag: "wx", mode: 0o600 }); } catch { /* kept for a person */ }
  return { trashed: { id, name: parsed.name, ...(parsed.folder !== undefined ? { folder: parsed.folder } : {}), expiresAt: now + TRASH_MS } };
}

/**
 * Puts a trashed file back where it was. Never over another file (a link
 * then an unlink, which fails on a name taken meanwhile); its folder is made
 * again when it is gone.
 */
export async function restoreShelfFile(workspaceDir: string, id: string, now = Date.now(), hooks: ShelfTrashHooks = {}): Promise<ShelfRestoreResult> {
  const notFound = { refused: "not_found" } as const;
  const match = SHELF_TRASH_ID.exec(id);
  if (!match || Number(match[1]) + TRASH_MS <= now) return notFound;
  let dir: string | null;
  try { dir = shelfDirectory(workspaceDir); } catch { return notFound; }
  if (!dir) return notFound;
  const trash = trashDirectory(dir);
  if (!trash) return notFound;
  const entry = realDirectory(join(trash, id), trash);
  if (!entry || isSuspect(entry) || !isVerified(entry)) return notFound;
  const record = readRecord(join(entry, RECORD));
  if (!record) return notFound;
  const trashed = join(entry, record.name);
  const file = ordinaryFile(trashed);
  if (!file) return notFound;
  const failed = { refused: "failed" } as const;
  let parent: string | undefined = dir;
  // A folder made here for it, removed again when the file does not land in it.
  let made: string | undefined;
  if (record.folder !== undefined) {
    parent = folderPath(dir, record.folder);
    if (!parent) {
      try { mkdirSync(join(dir, record.folder)); made = join(dir, record.folder); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") return failed; }
      parent = folderPath(dir, record.folder);
      if (!parent) return notFound;
    }
  }
  const unmake = () => { if (made) try { rmdirSync(made); } catch { /* not empty: something else is in it now */ } };
  const target = join(parent, record.name);
  hooks.beforeLink?.();
  try { linkSync(trashed, target); } catch (error) {
    unmake();
    return (error as NodeJS.ErrnoException).code === "EEXIST" ? { refused: "taken" } : failed;
  }
  // link() resolves the target's folder at the call: checked after it that the new name is this
  // file, in the very folder checked above; anything else is undone (that name is only ever this file).
  if (!landed(target, file, parent, dir, record.folder, workspaceDir)) {
    try { if (madeByThisLink(target, file, trashed)) unlinkSync(target); } catch { /* gone already */ }
    unmake();
    return notFound;
  }
  try { unlinkSync(trashed); } catch { /* the trashed name stays a second link; removed with its entry below */ }
  removeEntry(entry);
  const item = await shelfItemAt(parent, record.name, record.folder);
  return item ? { item } : {};
}

const sameFile = (a: { ino: number; dev: number }, b: { ino: number; dev: number }) => a.ino === b.ino && a.dev === b.dev;

/**
 * `target` is what this restore's link() made: the trashed file, or, when the
 * trashed name was swapped for a symlink before the link, what that symlink
 * names (macOS link() follows it) or the symlink itself (Linux does not).
 */
function madeByThisLink(target: string, file: { ino: number; dev: number }, trashed: string): boolean {
  const made = lstatSync(target);
  if (sameFile(made, file)) return true;
  try { if (sameFile(made, statSync(trashed))) return true; } catch { /* the symlink names nothing */ }
  try { return sameFile(made, lstatSync(trashed)); } catch { return false; }
}

/** The new link is `file`, exactly at `target`, in the shelf folder (or the shelf) still real and where it was. */
function landed(target: string, file: { ino: number; dev: number }, parent: string, dir: string, folder: string | undefined, workspaceDir: string): boolean {
  try {
    if (!sameFile(lstatSync(target), file) || realpathSync.native(target) !== target) return false;
    return folder === undefined ? sameShelf(workspaceDir, dir) : folderPath(dir, folder) === parent;
  } catch { return false; }
}

/** The shelf still the real directory `dir`. */
function sameShelf(workspaceDir: string, dir: string): boolean {
  try { return shelfDirectory(workspaceDir) === dir; } catch { return false; }
}

/** Marked verified: an ordinary file `.verified` exactly there. Anything else (missing, unreadable, a link) is not. */
function isVerified(entry: string): boolean {
  try { return lstatSync(join(entry, VERIFIED)).isFile(); } catch { return false; }
}

/** Marked suspect, or not knowably not (an entry that cannot be read counts as suspect). */
function isSuspect(entry: string): boolean {
  try { lstatSync(join(entry, SUSPECT)); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
}

/**
 * Removes trashed files older than SHELF_TRASH_DAYS (by the time in their
 * id). Only real, verified directories inside a real `.trash`, never a
 * suspect one; anything else there is left alone. Returns how many went.
 */
export function purgeShelfTrash(workspaceDir: string, now = Date.now()): number {
  let dir: string | null;
  try { dir = shelfDirectory(workspaceDir); } catch { return 0; }
  if (!dir) return 0;
  const trash = trashDirectory(dir);
  if (!trash) return 0;
  let names: string[];
  try { names = readdirSync(trash); } catch { return 0; }
  let removed = 0;
  for (const name of names) {
    const match = SHELF_TRASH_ID.exec(name);
    if (!match || Number(match[1]) + TRASH_MS > now) continue;
    const entry = realDirectory(join(trash, name), trash);
    if (!entry || isSuspect(entry) || !isVerified(entry)) continue;
    // rm does not follow links inside the entry: a link there is removed, never what it points at.
    try { rmSync(entry, { recursive: true, force: true }); removed++; } catch { /* left for the next pass */ }
  }
  return removed;
}

interface TrashRecord { v: 1; name: string; folder?: string; deletedAt: number }

/** `shelf/.trash`, a real directory exactly there. */
function trashDirectory(dir: string): string | undefined {
  return realDirectory(join(dir, SHELF_TRASH_DIR), dir);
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
