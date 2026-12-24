import { type Stats, closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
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
 * Expiry goes by a positive mark: a `.verified` file holding the entry's id,
 * written only once what landed is known to be the file checked (when it
 * cannot be written the delete says so: the file is safe in the trash, out
 * of the app's reach). The purge removes only verified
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

/**
 * `suspect`: something other than the file checked was moved into the trash entry `id`, kept there and marked.
 * `unverified`: the file is in entry `id`, but its mark could not be written, so the app cannot put it back.
 */
export type ShelfDeleteResult = { trashed: ShelfTrashed } | { refused: "not_found" | "changed" | "failed" } | { refused: "suspect" | "unverified"; id: string };
/** `path`: where on the shelf it is again. `item` absent: put back, but it could not be listed just after (Tomo moved it meanwhile). */
export type ShelfRestoreResult = { path: string; item?: ShelfItem } | { refused: "not_found" | "taken" | "failed" };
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
  const found = shelfFileAt(workspaceDir, path);
  if (!found) return notFound;
  const { dir, parsed, parent, source, file } = found;
  if (Math.round(file.mtimeMs) !== updatedAt) return { refused: "changed" };
  const opened = openTrashEntry(dir, parsed, file.ino, now);
  if ("refused" in opened) return opened;
  const { id, entry } = opened;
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
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? notFound : { refused: "failed" };
  }
  const mark = markEntry(entry, id, moved, file, hooks);
  if (mark !== "verified") return mark;
  return { trashed: { id, name: parsed.name, ...(parsed.folder !== undefined ? { folder: parsed.folder } : {}), expiresAt: now + TRASH_MS } };
}

/** The shelf file a path names, checked as the file routes check theirs; null for anything else. */
function shelfFileAt(workspaceDir: string, path: string): { dir: string; parsed: NonNullable<ReturnType<typeof parseShelfPath>>; parent: string; source: string; file: OrdinaryFile } | null {
  const parsed = parseShelfPath(path);
  if (!parsed) return null;
  let dir: string | null;
  try { dir = shelfDirectory(workspaceDir); } catch { return null; }
  if (!dir) return null;
  const parent = parsed.folder === undefined ? dir : folderPath(dir, parsed.folder);
  if (!parent) return null;
  const source = join(parent, parsed.name);
  if (!source.startsWith(dir + sep)) return null;
  const file = ordinaryFile(source);
  return file ? { dir, parsed, parent, source, file } : null;
}

/** A new trash entry for the file, holding its record; the trash folder made first when missing. */
function openTrashEntry(dir: string, parsed: { name: string; folder?: string }, ino: number, now: number): { id: string; entry: string } | { refused: "not_found" | "failed" } {
  const failed = { refused: "failed" } as const;
  try { mkdirSync(join(dir, SHELF_TRASH_DIR), { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") return failed; }
  const trash = trashDirectory(dir);
  if (!trash) return { refused: "not_found" };
  const id = `${now}-${randomBytes(8).toString("hex")}`;
  const entry = join(trash, id);
  try { mkdirSync(entry, { mode: 0o700 }); } catch { return failed; }
  const record: TrashRecord = { v: 1, name: parsed.name, ...(parsed.folder !== undefined ? { folder: parsed.folder } : {}), deletedAt: now, ino };
  try { writeFileSync(join(entry, RECORD), JSON.stringify(record), { flag: "wx", mode: 0o600 }); }
  catch { removeEntry(entry); return failed; }
  return { id, entry };
}

/**
 * Marks the entry by what landed in it: "verified" when it is the file checked; else suspect, or unverified
 * when the mark could not be written.
 */
function markEntry(entry: string, id: string, moved: string, file: OrdinaryFile, hooks: ShelfTrashHooks): "verified" | { refused: "suspect" | "unverified"; id: string } {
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
  // The mark holds the id, so a mark copied from another entry is no mark. Unwritten, the file is safe in the
  // trash but the app can neither put it back nor let it expire: said so, for a person to look at.
  try { writeFileSync(join(entry, VERIFIED), id, { flag: "wx", mode: 0o600 }); } catch { return { refused: "unverified", id }; }
  return "verified";
}

/**
 * Puts a trashed file back where it was. Never over another file (a link
 * then an unlink, which fails on a name taken meanwhile); its folder is made
 * again when it is gone.
 */
export async function restoreShelfFile(workspaceDir: string, id: string, now = Date.now(), hooks: ShelfTrashHooks = {}): Promise<ShelfRestoreResult> {
  const notFound = { refused: "not_found" } as const;
  const found = trashedEntry(workspaceDir, id, now);
  if (!found) return notFound;
  const { dir, entry, record, trashed, file } = found;
  const failed = { refused: "failed" } as const;
  const home = homeFolder(dir, record.folder);
  if (home === "failed") return failed;
  if (!home) return notFound;
  const { parent, made } = home;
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
  const path = record.folder === undefined ? record.name : `${record.folder}/${record.name}`;
  return item ? { path, item } : { path };
}

/** A trash entry that may be put back: in time, in the shelf's own trash, verified and not suspect, its file the one recorded. */
interface TrashedEntry { dir: string; entry: string; record: TrashRecord; trashed: string; file: OrdinaryFile }

function trashedEntry(workspaceDir: string, id: string, now: number): TrashedEntry | undefined {
  const match = SHELF_TRASH_ID.exec(id);
  if (!match || Number(match[1]) + TRASH_MS <= now) return undefined;
  let dir: string | null;
  try { dir = shelfDirectory(workspaceDir); } catch { return undefined; }
  if (!dir) return undefined;
  const trash = trashDirectory(dir);
  if (!trash) return undefined;
  const entry = realDirectory(join(trash, id), trash);
  if (!entry || isSuspect(entry) || !isVerified(entry, id)) return undefined;
  const record = readRecord(join(entry, RECORD));
  if (!record) return undefined;
  const trashed = join(entry, record.name);
  const file = ordinaryFile(trashed);
  if (!file || (record.ino !== undefined && file.ino !== record.ino)) return undefined;
  return { dir, entry, record, trashed, file };
}

/** Where a restored file goes, and the folder made for it (removed again when the file does not land in it). */
interface HomeFolder { parent: string; made?: string }

/** The shelf, or its `folder`, made again when it is gone. Undefined: that folder is not a plain folder in the shelf. */
function homeFolder(dir: string, folder: string | undefined): HomeFolder | "failed" | undefined {
  if (folder === undefined) return { parent: dir };
  const parent = folderPath(dir, folder);
  if (parent) return { parent };
  let made: string | undefined;
  try { mkdirSync(join(dir, folder)); made = join(dir, folder); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") return "failed"; }
  const again = folderPath(dir, folder);
  return again ? { parent: again, made } : undefined;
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

/** Marked verified: an ordinary file `.verified` exactly there holding this entry's id. Anything else (missing, unreadable, a link, other words) is not. */
function isVerified(entry: string, id: string): boolean {
  return readSmall(join(entry, VERIFIED), id.length + 1) === id;
}

/** Marked suspect, or not knowably not (an entry that cannot be read counts as suspect). */
function isSuspect(entry: string): boolean {
  try { lstatSync(join(entry, SUSPECT)); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
}

/**
 * Removes trashed files older than SHELF_TRASH_DAYS (by the time in their
 * id), one name at a time, never a recursive delete: only a real, verified
 * entry in a real `.trash`, holding exactly its record, its mark and the file
 * the record names, that file an ordinary single-link file with the inode
 * number recorded. An entry not verified, or suspect, is never touched; a
 * verified one holding anything else (a folder or a link where the file was,
 * another inode, anything more) is left whole and returned in `kept`.
 */
export function purgeShelfTrash(workspaceDir: string, now = Date.now()): { removed: number; kept: string[] } {
  const result = { removed: 0, kept: [] as string[] };
  let dir: string | null;
  try { dir = shelfDirectory(workspaceDir); } catch { return result; }
  if (!dir) return result;
  const trash = trashDirectory(dir);
  if (!trash) return result;
  let names: string[];
  try { names = readdirSync(trash); } catch { return result; }
  for (const name of names) {
    const match = SHELF_TRASH_ID.exec(name);
    if (!match || Number(match[1]) + TRASH_MS > now) continue;
    const entry = realDirectory(join(trash, name), trash);
    if (!entry || isSuspect(entry) || !isVerified(entry, name)) continue;
    if (removeExpired(entry)) result.removed++;
    else result.kept.push(name);
  }
  return result;
}

/** An expired, verified entry, removed name by name; false (and all of it left) unless it is exactly as a delete left it. */
function removeExpired(entry: string): boolean {
  const record = readRecord(join(entry, RECORD));
  if (!record || record.ino === undefined) return false;
  let names: string[];
  try { names = readdirSync(entry); } catch { return false; }
  const expected = new Set([RECORD, VERIFIED, record.name]);
  if (names.some((name) => !expected.has(name)) || !names.includes(RECORD) || !names.includes(VERIFIED)) return false;
  if (names.includes(record.name)) {
    try {
      const file = lstatSync(join(entry, record.name));
      if (!file.isFile() || file.nlink !== 1 || file.ino !== record.ino) return false;
      unlinkSync(join(entry, record.name));
    } catch { return false; }
  }
  try { unlinkSync(join(entry, RECORD)); unlinkSync(join(entry, VERIFIED)); rmdirSync(entry); return true; }
  catch { return false; }
}

/** `ino`: the file's inode number when it was deleted (absent in an entry from before it: never purged). */
interface TrashRecord { v: 1; name: string; folder?: string; deletedAt: number; ino?: number }

/** `shelf/.trash`, a real directory exactly there. */
function trashDirectory(dir: string): string | undefined {
  return realDirectory(join(dir, SHELF_TRASH_DIR), dir);
}

/**
 * An empty shelf folder removed, for a folder deleted file by file (each through trashShelfFile).
 * Only ever `rmdir`: anything still in it (a file not listed, a dot file) keeps it, and nothing in it is removed.
 */
export function removeEmptyShelfFolder(workspaceDir: string, name: string): { removed: true } | { refused: "not_found" | "not_empty" | "failed" } {
  let dir: string | null;
  try { dir = shelfDirectory(workspaceDir); } catch { return { refused: "not_found" }; }
  const folder = dir ? folderPath(dir, name) : undefined;
  if (!folder) return { refused: "not_found" };
  try { rmdirSync(folder); return { removed: true }; } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { refused: code === "ENOTEMPTY" || code === "EEXIST" ? "not_empty" : code === "ENOENT" || code === "ENOTDIR" ? "not_found" : "failed" };
  }
}

/**
 * A shelf folder made again, empty: the Undo of deleting a folder that had no files. Only a plain
 * `mkdir` of a valid name directly in the shelf; one already there (or anything else at the name) is left as it is.
 */
export function makeShelfFolder(workspaceDir: string, name: string): { made: true } | { refused: "invalid" | "taken" | "failed" } {
  if (!isShelfName(name)) return { refused: "invalid" };
  let dir: string | null;
  try { dir = shelfDirectory(workspaceDir); } catch { return { refused: "failed" }; }
  if (!dir) return { refused: "failed" };
  try { mkdirSync(join(dir, name)); return { made: true }; } catch (error) {
    return { refused: (error as NodeJS.ErrnoException).code === "EEXIST" ? "taken" : "failed" };
  }
}

/** A real directory exactly at `path`, directly inside `parent` (never through a link). */
function realDirectory(path: string, parent: string): string | undefined {
  try {
    if (!lstatSync(path).isDirectory()) return undefined;
    const real = realpathSync.native(path);
    return real === path && real.startsWith(parent + sep) ? real : undefined;
  } catch { return undefined; }
}

type OrdinaryFile = { ino: number; dev: number; mtimeMs: number };

/** An ordinary single-link file exactly at `path`, opened without following a link and checked to be the one named. */
function ordinaryFile(path: string): OrdinaryFile | undefined {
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

/** A small ordinary file's text, read without following a link; undefined when it is anything else or longer than `max` bytes. */
function readSmall(path: string, max: number): string | undefined {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return undefined; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > max) return undefined;
    const bytes = Buffer.alloc(stat.size);
    let length = 0;
    while (length < bytes.length) { const n = readSync(fd, bytes, length, bytes.length - length, null); if (n === 0) break; length += n; }
    return bytes.subarray(0, length).toString("utf8");
  } catch { return undefined; }
  finally { closeSync(fd); }
}

function readRecord(path: string): TrashRecord | undefined {
  const text = readSmall(path, MAX_RECORD_BYTES);
  if (text === undefined) return undefined;
  try {
    const value = JSON.parse(text) as Partial<TrashRecord>;
    if (value.v !== 1 || typeof value.name !== "string" || !isShelfName(value.name) || typeof value.deletedAt !== "number") return undefined;
    if (value.folder !== undefined && (typeof value.folder !== "string" || !isShelfName(value.folder))) return undefined;
    const ino = Number.isSafeInteger(value.ino) ? value.ino : undefined;
    return { v: 1, name: value.name, ...(value.folder !== undefined ? { folder: value.folder } : {}), deletedAt: value.deletedAt, ...(ino !== undefined ? { ino } : {}) };
  } catch { return undefined; }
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
