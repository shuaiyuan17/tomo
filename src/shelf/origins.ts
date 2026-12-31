import { closeSync, constants, fstatSync, fsyncSync, openSync, readSync, renameSync, rmSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { isWellFormedSpaceId } from "../sessions/keys.js";
import { parseShelfPath, shelfDirectory } from "./files.js";

/**
 * Which conversation first made each Shelf file: `shelf/.origins.json`, a dot
 * file beside the pins (never listed, in the same backups). "Chat about this"
 * goes there; no record, or one that cannot be used, means the owner's own
 * conversation.
 *
 * A record is a path and the file it named then (inode and birth time), so a
 * file moved, renamed, or deleted and put back is still found by the file. The
 * daemon is the only writer (agent/shelf-origins.ts, which decides whose a
 * file is); the web process reads. What the file says is only a hint of where
 * to open a conversation: a space it names must still exist (web/shelf-origin.ts), and it grants nothing.
 */

const ORIGINS_FILE = ".origins.json";
const MAX_ORIGINS_BYTES = 1024 * 1024;
/** Most records kept: those of files no longer there go first, oldest first. */
const MAX_ORIGINS = 2_000;

/** A file as it is on disk, whatever it is called. */
export interface FileIdentity { ino: number; birth: number }
/** `space`: the project's id; absent: the owner's own conversation. `at`: when it was recorded, epoch ms. */
export interface ShelfOrigin extends FileIdentity { path: string; space?: string; at: number }

export const sameFile = (a: FileIdentity, b: FileIdentity): boolean => a.ino === b.ino && a.birth === b.birth;
export const identityOf = (stat: { ino: number; birthtimeMs: number }): FileIdentity => ({ ino: stat.ino, birth: Math.round(stat.birthtimeMs) });

/** `damaged`: read, but not records (set aside before a write). `unreadable`: it could not be read, and is not written over. */
type OriginsRead = { origins: ShelfOrigin[]; state: "ok" | "none" | "damaged" | "unreadable" };

function isOrigin(value: unknown): value is ShelfOrigin {
  if (typeof value !== "object" || value === null) return false;
  const { path, ino, birth, at, space } = value as Record<string, unknown>;
  return typeof path === "string" && !!parseShelfPath(path) && typeof ino === "number" && typeof birth === "number" && typeof at === "number"
    && (space === undefined || (typeof space === "string" && isWellFormedSpaceId(space)));
}

export function readShelfOrigins(workspaceDir: string): OriginsRead {
  let dir: string | null;
  try { dir = shelfDirectory(workspaceDir); } catch { return { origins: [], state: "unreadable" }; }
  if (!dir) return { origins: [], state: "none" };
  let fd: number;
  try { fd = openSync(join(dir, ORIGINS_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { origins: [], state: code === "ENOENT" || code === "ELOOP" ? "none" : "unreadable" };
  }
  let text: string;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { origins: [], state: "unreadable" };
    if (stat.size > MAX_ORIGINS_BYTES) return { origins: [], state: "damaged" };
    const bytes = Buffer.alloc(stat.size);
    let length = 0;
    while (length < bytes.length) { const n = readSync(fd, bytes, length, bytes.length - length, null); if (n === 0) break; length += n; }
    text = bytes.subarray(0, length).toString("utf8");
  } catch { return { origins: [], state: "unreadable" }; }
  finally { closeSync(fd); }
  try {
    const value = JSON.parse(text) as { v?: unknown; files?: unknown } | null;
    if (value?.v !== 1 || !Array.isArray(value.files)) return { origins: [], state: "damaged" };
    return { origins: value.files.filter(isOrigin), state: "ok" };
  } catch { return { origins: [], state: "damaged" }; }
}

/** Written whole beside it and flushed, then renamed over it, as the pins are. `there`: the paths on the shelf now. */
export function writeShelfOrigins(workspaceDir: string, origins: readonly ShelfOrigin[], state: OriginsRead["state"], there: ReadonlySet<string>): boolean {
  if (state === "unreadable") return false;
  let dir: string | null;
  try { dir = shelfDirectory(workspaceDir); } catch { return false; }
  if (!dir) return false;
  const file = join(dir, ORIGINS_FILE);
  const kept = origins.length <= MAX_ORIGINS ? origins
    : [...origins].sort((a, b) => Number(there.has(b.path)) - Number(there.has(a.path)) || b.at - a.at).slice(0, MAX_ORIGINS);
  const temp = `${file}.${randomBytes(6).toString("hex")}`;
  let fd: number | undefined;
  try {
    if (state === "damaged") renameSync(file, `${file}.damaged-${Date.now()}`);
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    const bytes = Buffer.from(JSON.stringify({ v: 1, files: kept }));
    let written = 0;
    while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, file);
    return true;
  } catch {
    if (fd !== undefined) try { closeSync(fd); } catch { /* already closed */ }
    rmSync(temp, { force: true });
    return false;
  }
}

/** A lookup over the records: the one for this file, by the file itself (never by its name alone: another file can have it). */
export function originFinder(origins: readonly ShelfOrigin[]): (file: FileIdentity) => ShelfOrigin | undefined {
  const byInode = new Map(origins.map((origin) => [origin.ino, origin]));
  return (file) => {
    const origin = byInode.get(file.ino);
    return origin && sameFile(origin, file) ? origin : undefined;
  };
}
