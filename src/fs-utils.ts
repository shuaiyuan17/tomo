import { accessSync, chmodSync, closeSync, constants as fsConstants, copyFileSync, existsSync, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { isRecord } from "./is-record.js";

export interface AtomicWriteOptions {
  mode?: number;
  /** Just before the publishing rename; a throw aborts the write, so a precondition re-check leaves only the rename in the race. */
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
    // On the temp, before the rename (the umask may have narrowed the create
    // mode): nothing after the rename can throw, so a throw always means the
    // file at `path` is untouched.
    if (mode !== undefined) chmodSync(tmp, mode);
    opts?.beforeRename?.();
    renameSync(tmp, path);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* best-effort cleanup */ }
    throw err;
  }
  if (opts?.fsync) fsyncDirQuietly(dirname(path));
}

/** Advisory: some filesystems refuse, so errors are swallowed. */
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
 * A file not ending in a newline holds a killed writer's half line: a newline
 * goes first, so the fragment stays one bad line. `durable`: fsync the file,
 * and the directory for a new one.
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

/** `writeFileAtomicSync`'s and transcript rotation's temp names: never a file anyone keeps. */
const STAGED_TEMP_RE = /\.(\d+\.)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$|\.rotate-tmp\.\d+\.[0-9a-f]{8}$/;

/** Leftovers of a process killed between write and rename; an hour old is not in flight. Never throws. */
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

/** Throws FileReplacedError once `path` names another file. */
export function refuseIfReplaced(path: string, fd: number): () => void {
  return () => { if (!pathStillOnInode(path, fd)) throw new FileReplacedError(path); };
}

export function writeJsonAtomicSync(path: string, value: unknown, opts?: AtomicWriteOptions): void {
  writeFileAtomicSync(path, `${JSON.stringify(value, null, 2)}\n`, opts);
}

/**
 * {} only when nothing is at the path: a dangling symlink throws, so the link
 * is never replaced by a near-empty file. Throws on a non-object.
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

/** Non-blocking open plus fstat, so a FIFO cannot hang it; a non-regular file throws "ENOTREG". */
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
