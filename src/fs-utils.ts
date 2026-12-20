import { accessSync, chmodSync, closeSync, constants as fsConstants, copyFileSync, existsSync, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { isRecord } from "./is-record.js";

export interface AtomicWriteOptions {
  mode?: number;
  /**
   * Called after the temp file is written and immediately before the rename
   * that publishes it. Throwing aborts the write (the temp file is cleaned up
   * and the error propagates), so an optimistic read-modify-write can
   * re-check its precondition with only the rename left in the race window.
   */
  beforeRename?: () => void;
  /** fsync the temp file before the rename and the directory after it, so
   *  the new content survives a crash or power loss once this returns. */
  fsync?: boolean;
}

export function writeFileAtomicSync(path: string, content: string, opts?: AtomicWriteOptions): void {
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  // Explicit mode wins (e.g. 0600 for secrets, applied even on first write);
  // otherwise preserve the existing file's mode.
  const mode = opts?.mode ?? fileMode(path);
  try {
    if (opts?.fsync) {
      const fd = openSync(tmp, "w", mode ?? 0o666);
      try { writeAllSync(fd, Buffer.from(content, "utf8")); fsyncSync(fd); } finally { closeSync(fd); }
    } else if (mode === undefined) {
      writeFileSync(tmp, content);
    } else {
      writeFileSync(tmp, content, { mode });
    }
    opts?.beforeRename?.();
    renameSync(tmp, path);
    if (mode !== undefined) chmodSync(path, mode);
    if (opts?.fsync) {
      fsyncDirQuietly(dirname(path));
    }
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* best-effort cleanup */ }
    throw err;
  }
}

/**
 * fsync a directory so a rename or unlink in it survives a power loss.
 * Advisory: some filesystems refuse a directory fsync, and the entry is
 * there either way, so any error is swallowed.
 */
export function fsyncDirQuietly(dir: string): void {
  try {
    const fd = openSync(dir, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch { /* advisory */ }
}

/** fsync a file written by path (`writeFileSync`, `appendFileSync`), so its bytes survive a power loss. */
export function fsyncFileSync(path: string): void {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/**
 * Append whole lines (`text` ends in a newline) to a line-per-record file. A
 * file that does not end in a newline holds half a line from a writer killed
 * mid-append: a newline goes first, so that fragment stays one bad line
 * instead of swallowing this record too. `mode` applies when this creates
 * the file. `durable`: fsync the file, and its directory for a new entry.
 */
export function appendLinesSync(path: string, text: string, opts?: { mode?: number; durable?: boolean }): void {
  const fd = openSync(path, "a+", opts?.mode ?? 0o666);
  try {
    const size = fstatSync(fd).size;
    const last = Buffer.alloc(1);
    const torn = size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
    writeAllSync(fd, Buffer.from(torn ? `\n${text}` : text, "utf8"));
    if (opts?.durable) fsyncSync(fd);
  } finally { closeSync(fd); }
  // Always: an earlier call may have created the file and failed before this.
  if (opts?.durable) fsyncDirQuietly(dirname(path));
}

/** Append `content` (whole lines) and fsync it, so it is on disk before whatever the caller does next. */
export function appendFileDurableSync(path: string, content: string): void {
  appendLinesSync(path, content, { durable: true });
}

/**
 * The temp names a rewrite is staged under: `writeFileAtomicSync`'s
 * `<file>.<pid>.<uuid>.tmp` (`<file>.<uuid>.tmp` for the web token and
 * access log) and transcript rotation's `<file>.rotate-tmp.<pid>.<hex>`.
 * Specific enough to never name a file anyone keeps.
 */
const STAGED_TEMP_RE = /\.(\d+\.)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$|\.rotate-tmp\.\d+\.[0-9a-f]{8}$/;

/**
 * Delete staged temp files (STAGED_TEMP_RE) older than `maxAgeMs` from `dir`
 * (not recursive). A writer unlinks its own on any error it sees; what is left
 * belongs to a process killed between write and rename. A staged write lasts
 * milliseconds, so one an hour old is not in flight. Never throws; returns
 * how many it removed.
 */
export function sweepStaleTempFiles(dir: string, maxAgeMs = 60 * 60 * 1000, now = Date.now()): number {
  let names: string[];
  try { names = readdirSync(dir); } catch { return 0; }
  let removed = 0;
  for (const name of names) {
    if (!STAGED_TEMP_RE.test(name)) continue;
    const path = join(dir, name);
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || now - stat.mtimeMs < maxAgeMs) continue;
      unlinkSync(path);
      removed++;
    } catch { /* gone already, or not ours to remove */ }
  }
  return removed;
}

/** `writeSync` may write fewer bytes than asked (a full disk, a signal);
 *  keep writing until all of `buf` is out, or let the error throw. */
export function writeAllSync(fd: number, buf: Buffer): void {
  let off = 0;
  while (off < buf.length) {
    const n = writeSync(fd, buf, off, buf.length - off);
    if (n <= 0) throw Object.assign(new Error(`short write: ${off} of ${buf.length} bytes`), { code: "EIO" });
    off += n;
  }
}

/** Does `path` still name the inode `fd` is open on (same dev + ino)? False on any error. */
export function pathStillOnInode(path: string, fd: number): boolean {
  try {
    const opened = fstatSync(fd);
    const current = statSync(path);
    return opened.dev === current.dev && opened.ino === current.ino;
  } catch {
    return false;
  }
}

/** Another writer replaced the file a rewrite read: renaming over it would undo that writer's work. */
export class FileReplacedError extends Error {
  constructor(path: string) {
    super(`${path} was replaced by another writer while it was being rewritten`);
    this.name = "FileReplacedError";
  }
}

/**
 * The `beforeRename` of a rewrite of `path` read through `fd`: throws
 * FileReplacedError once `path` names another file, so only the rename itself
 * is left in the race window.
 */
export function refuseIfReplaced(path: string, fd: number): () => void {
  return () => { if (!pathStillOnInode(path, fd)) throw new FileReplacedError(path); };
}

export function writeJsonAtomicSync(path: string, value: unknown, opts?: AtomicWriteOptions): void {
  writeFileAtomicSync(path, `${JSON.stringify(value, null, 2)}\n`, opts);
}

/**
 * A JSON object file read for a rewrite (config.json): {} only when nothing at
 * all is at the path. A symlink whose target is gone (a volume not mounted)
 * throws like any file that will not read, so the rewrite cannot replace the
 * link with a near-empty file. Throws when the content is not a JSON object.
 */
export function readJsonObjectForRewriteSync(path: string): Record<string, unknown> {
  if (!lstatSync(path, { throwIfNoEntry: false })) return {};
  const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
  if (!isRecord(parsed)) throw new Error(`${path} is not a JSON object`);
  return parsed;
}

/** Where an atomic rewrite of `path` renames to: the file a symlink names, or the rename would put a plain file where the link was. */
export function rewriteTargetSync(path: string): string {
  return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ? realpathSync(path) : path;
}

export function backupFileIfExistsSync(path: string, backupPath: string, opts?: { mode?: number }): void {
  if (!existsSync(path)) return;
  copyFileSync(path, backupPath);
  if (opts?.mode !== undefined) chmodSync(backupPath, opts.mode);
}

function fileMode(path: string): number | undefined {
  try {
    return statSync(path).mode & 0o777;
  } catch {
    return undefined;
  }
}

export function isEnoent(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

/** A directory, or a symlink to one; false for anything that cannot be stat'ed. */
export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** A regular file (or a symlink to one) this process may execute. */
export function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, fsConstants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Read at most `maxBytes` of a regular file. `truncated` when there was
 * more (only the first `maxBytes` are returned). Opened non-blocking and
 * checked with fstat, so a FIFO or device in its place cannot hang the
 * reader. Throws like readFileSync (ENOENT, EACCES, …); something that is
 * not a regular file throws with code "ENOTREG".
 */
export function readFileBoundedSync(path: string, maxBytes: number): { text: string; truncated: boolean } {
  const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw Object.assign(new Error(`${path} is not a regular file`), { code: "ENOTREG" });
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const bytes = readSync(fd, buffer, length, buffer.length - length, null);
      if (bytes === 0) break;
      length += bytes;
    }
    return { text: buffer.subarray(0, Math.min(length, maxBytes)).toString("utf8"), truncated: length > maxBytes };
  } finally {
    closeSync(fd);
  }
}
