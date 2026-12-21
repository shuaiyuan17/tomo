import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, realpathSync, renameSync, rmSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { folderPath, isShelfName, MAX_SHELF_FILE_BYTES, parseShelfPath, shelfDirectory, type ShelfListing } from "./files.js";

/**
 * What the owner pinned to the top of the Shelf: `shelf/.pins.json`, a dot
 * file in the shelf itself (never listed, kept by the same backups, read by
 * every client through the listing), newest pin first.
 *
 * A pin is a path, as the shelf names things: `<name>` or `<folder>/<name>`
 * for a file, `<folder>/` for a folder. Not an inode: on the shelf the name
 * is the identity, and Tomo writing a file again (often a new inode) keeps
 * it pinned. A renamed or deleted file is no longer listed as pinned; the
 * stale path goes the next time the pins are written, and a file put back
 * from the trash comes back unpinned.
 *
 * A pins file that cannot be read as pins (not JSON, another version, too
 * big) counts as none, and is renamed aside (`.pins.json.damaged-<ms>`)
 * before the next write, never written over. One that cannot be read at all
 * (permissions, I/O) lists no pins and refuses every change, so it is kept.
 *
 * The web process is the only writer (Tomo never writes this file; its
 * prompt does not mention it), and it handles one request at a time to the
 * end of the write: no lock is taken. A second writer would need one.
 */

const PINS_FILE = ".pins.json";
const MAX_PINS = 100;
const MAX_PINS_BYTES = 64 * 1024;

export type ShelfPinResult = { pins: string[] } | { refused: "not_found" | "full" | "failed" };

/** A pin's path: a shelf file's, or a folder's with a trailing slash. */
function parsePin(path: string): { folder: string } | { folder?: string; name: string } | undefined {
  if (path.endsWith("/")) {
    const folder = path.slice(0, -1);
    return isShelfName(folder) ? { folder } : undefined;
  }
  return parseShelfPath(path);
}

/** The pins, newest first; none when there is no shelf or the file is missing, unreadable or not the daemon's. */
export function readShelfPins(workspaceDir: string): string[] {
  let dir: string | null;
  try { dir = shelfDirectory(workspaceDir); } catch { return []; }
  return dir ? readPins(dir).pins : [];
}

/** Only the pins naming something in `listing` (a pin of a file Tomo renamed or deleted is not shown). */
export function livePins(pins: readonly string[], listing: ShelfListing): string[] {
  const there = new Set<string>(listing.items.map((item) => item.name));
  for (const folder of listing.folders) {
    there.add(`${folder.name}/`);
    for (const item of folder.items) there.add(`${folder.name}/${item.name}`);
  }
  return pins.filter((pin) => there.has(pin));
}

/**
 * Pins (to the top, newest first) or unpins `path`. Only something that is
 * there can be pinned: a file as the file routes check it (an ordinary file
 * exactly there, never through a link), a folder as the listing does.
 * Unpinning needs nothing to be there. Stale pins go with every write.
 */
export function setShelfPin(workspaceDir: string, path: string, pinned: boolean): ShelfPinResult {
  const parsed = parsePin(path);
  if (!parsed) return { refused: "not_found" };
  let dir: string | null;
  try { dir = shelfDirectory(workspaceDir); } catch { return { refused: "not_found" }; }
  if (!dir) return { refused: "not_found" };
  const shelf = dir;
  const exists = (pin: string) => { const p = parsePin(pin); return !!p && present(shelf, p); };
  if (pinned && !present(dir, parsed)) return { refused: "not_found" };
  const read = readPins(dir);
  if (read.state === "unreadable") return { refused: "failed" };
  const rest = read.pins.filter((pin) => pin !== path && exists(pin));
  const pins = pinned ? [path, ...rest] : rest;
  if (pins.length > MAX_PINS) return { refused: "full" };
  if (read.state === "damaged") {
    try { renameSync(join(dir, PINS_FILE), join(dir, `${PINS_FILE}.damaged-${Date.now()}`)); } catch { return { refused: "failed" }; }
  }
  return writePins(dir, pins) ? { pins } : { refused: "failed" };
}

/** There as the listing and the file routes take it: a real folder, or an ordinary single-link file within the size limit, never through a link. */
function present(dir: string, pin: { folder: string } | { folder?: string; name: string }): boolean {
  if (!("name" in pin)) return !!folderPath(dir, pin.folder);
  const parent = pin.folder === undefined ? dir : folderPath(dir, pin.folder);
  if (!parent) return false;
  const path = join(parent, pin.name);
  try {
    const stat = lstatSync(path);
    return stat.isFile() && stat.nlink === 1 && stat.size <= MAX_SHELF_FILE_BYTES && realpathSync.native(path) === path;
  } catch { return false; }
}

/**
 * `none`: nothing there (or a link, which is replaced, never followed). `damaged`: a file that holds no pins
 * this reads, set aside before a write. `unreadable`: it could not be read (permissions, I/O): never written over.
 */
type PinsRead = { pins: string[]; state: "ok" | "none" | "damaged" | "unreadable" };

function readPins(dir: string): PinsRead {
  let fd: number;
  try { fd = openSync(join(dir, PINS_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { pins: [], state: code === "ENOENT" || code === "ELOOP" ? "none" : "unreadable" };
  }
  let text: string;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { pins: [], state: "unreadable" };
    if (stat.size > MAX_PINS_BYTES) return { pins: [], state: "damaged" };
    const bytes = Buffer.alloc(stat.size);
    let length = 0;
    while (length < bytes.length) { const n = readSync(fd, bytes, length, bytes.length - length, null); if (n === 0) break; length += n; }
    text = bytes.subarray(0, length).toString("utf8");
  } catch { return { pins: [], state: "unreadable" }; }
  finally { closeSync(fd); }
  try {
    const value = JSON.parse(text) as { v?: unknown; pins?: unknown } | null;
    if (value?.v !== 1 || !Array.isArray(value.pins)) return { pins: [], state: "damaged" };
    const pins = value.pins.filter((pin): pin is string => typeof pin === "string" && !!parsePin(pin));
    return { pins: [...new Set(pins)].slice(0, MAX_PINS), state: "ok" };
  } catch { return { pins: [], state: "damaged" }; }
}

/** Written whole beside it and flushed to disk, then renamed over it: never half a file, and a link there is replaced, never followed. */
function writePins(dir: string, pins: string[]): boolean {
  const temp = join(dir, `${PINS_FILE}.${randomBytes(6).toString("hex")}`);
  let fd: number | undefined;
  try {
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    const bytes = Buffer.from(JSON.stringify({ v: 1, pins }));
    let written = 0;
    while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, join(dir, PINS_FILE));
    return true;
  } catch {
    if (fd !== undefined) try { closeSync(fd); } catch { /* already closed */ }
    rmSync(temp, { force: true });
    return false;
  }
}
