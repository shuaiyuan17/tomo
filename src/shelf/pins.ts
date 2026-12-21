import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { folderPath, isShelfName, parseShelfPath, shelfDirectory, type ShelfListing } from "./files.js";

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
  return dir ? readPins(dir) : [];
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
  const rest = readPins(dir).filter((pin) => pin !== path && exists(pin));
  const pins = pinned ? [path, ...rest] : rest;
  if (pins.length > MAX_PINS) return { refused: "full" };
  return writePins(dir, pins) ? { pins } : { refused: "failed" };
}

function present(dir: string, pin: { folder: string } | { folder?: string; name: string }): boolean {
  if (!("name" in pin)) return !!folderPath(dir, pin.folder);
  const parent = pin.folder === undefined ? dir : folderPath(dir, pin.folder);
  if (!parent) return false;
  const path = join(parent, pin.name);
  try { return lstatSync(path).isFile() && realpathSync.native(path) === path; } catch { return false; }
}

function readPins(dir: string): string[] {
  let fd: number;
  try { fd = openSync(join(dir, PINS_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return []; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_PINS_BYTES) return [];
    const bytes = Buffer.alloc(stat.size);
    let length = 0;
    while (length < bytes.length) { const n = readSync(fd, bytes, length, bytes.length - length, null); if (n === 0) break; length += n; }
    const value = JSON.parse(bytes.subarray(0, length).toString("utf8")) as { v?: unknown; pins?: unknown };
    if (value.v !== 1 || !Array.isArray(value.pins)) return [];
    const pins = value.pins.filter((pin): pin is string => typeof pin === "string" && !!parsePin(pin));
    return [...new Set(pins)].slice(0, MAX_PINS);
  } catch { return []; }
  finally { closeSync(fd); }
}

/** Written whole beside it, then renamed over it: never half a file, and a link there is replaced, never followed. */
function writePins(dir: string, pins: string[]): boolean {
  const temp = join(dir, `${PINS_FILE}.${randomBytes(6).toString("hex")}`);
  try {
    writeFileSync(temp, JSON.stringify({ v: 1, pins }), { flag: "wx", mode: 0o600 });
    renameSync(temp, join(dir, PINS_FILE));
    return true;
  } catch {
    rmSync(temp, { force: true });
    return false;
  }
}
