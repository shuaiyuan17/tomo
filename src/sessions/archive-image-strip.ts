// Strips base64 image bytes out of old compaction archives
// (`_archive_<sdkSessionId>.jsonl`): nothing resumes from them, their readers
// take only text, uuids and `_superseded` records, and the originals are kept
// under memory/incoming-images/. An image block keeps its place with
// `source.data: ""`, `tomo_stripped` and `tomo_original_length`; never a text
// placeholder, which would change recall results. A line is rewritten only
// when JSON.stringify of its parse gives back its exact bytes; any other line
// is copied byte for byte. A second run writes nothing.
//
// Only old files no registry entry protects and no process has open; the swap
// (tmp file, fsync, rename) happens only if inode, size and mtime are
// unchanged, checked under the archive lock the appenders take. A state file
// remembers files known to be clean.

import { closeSync, createReadStream, existsSync, fsyncSync, openSync, renameSync, statSync } from "node:fs";
import { open, readdir, readFile, rename, stat, unlink, utimes, chmod, writeFile, mkdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { log } from "../logger.js";
import { errorMessage } from "../error-text.js";
import { isEnoent } from "../fs-utils.js";
import { isRecord } from "../is-record.js";
import { holdsUnrunnableLink } from "./store-support.js";
import { withArchiveLockSync } from "./archive-lock.js";
import type { FileLockOptions } from "../file-lock.js";
import { inheritedEnv } from "../child-env.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Default age (by mtime) after which an archive's images are stripped. */
export const ARCHIVE_IMAGE_STRIP_DAYS_DEFAULT = 14;

/** `_archive_<uuid>.jsonl`: the compaction archives, keyed by SDK session id. */
const ARCHIVE_NAME_RE = /^_archive_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;

/** Prefix of the in-progress copies. A dot-file, so no `_archive_` listing sees it. */
const TMP_PREFIX = ".strip-tmp-";
/** A leftover tmp file (a killed process) older than this is removed. */
const TMP_STALE_MS = DAY_MS;

const NEEDLE = Buffer.from('"base64"');
const NEWLINE = 0x0a;

/** The SDK session id of an archive file name, or null for any other file. */
export function archiveSessionId(name: string): string | null {
  return ARCHIVE_NAME_RE.exec(name)?.[1] ?? null;
}

export interface LineStripResult {
  /** The line to write (unchanged when nothing was stripped). */
  line: string;
  /** Image payloads stripped from this line. */
  images: number;
  /** Characters of base64 removed. */
  removedChars: number;
  /** Had images, but was left alone: not what JSON.stringify would write. */
  notCanonical: boolean;
}

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** Walk a parsed line and blank every image payload in place. */
function stripValue(v: Json, acc: { images: number; removedChars: number }): void {
  if (Array.isArray(v)) {
    for (const x of v) stripValue(x, acc);
    return;
  }
  if (!isRecord(v)) return;
  if (v.type === "image") {
    const source = v.source;
    if (isRecord(source) && source.type === "base64" && typeof source.data === "string" && source.data.length > 0) {
      acc.images++;
      acc.removedChars += source.data.length;
      source.tomo_original_length = source.data.length;
      source.data = "";
      source.tomo_stripped = true;
    }
    const file = v.file;
    if (isRecord(file) && typeof file.base64 === "string" && file.base64.length > 0) {
      acc.images++;
      acc.removedChars += file.base64.length;
      file.tomo_original_length = file.base64.length;
      file.base64 = "";
      file.tomo_stripped = true;
    }
  }
  for (const x of Object.values(v)) stripValue(x, acc);
}

/** The same string back when there is nothing to strip or it is not JSON. */
export function stripImagesInLine(line: string): LineStripResult {
  const none = { line, images: 0, removedChars: 0, notCanonical: false };
  if (!line.includes('"base64"')) return none;
  let parsed: Json;
  try {
    parsed = JSON.parse(line) as Json;
  } catch {
    return none;
  }
  // An integer past 2^53, an escape or odd spacing would not round-trip.
  const acc = { images: 0, removedChars: 0 };
  stripValue(parsed, acc);
  if (acc.images === 0) return none;
  if (JSON.stringify(JSON.parse(line)) !== line) return { ...none, notCanonical: true };
  return { line: JSON.stringify(parsed), images: acc.images, removedChars: acc.removedChars, notCanonical: false };
}

export interface FileStripResult {
  images: number;
  bytesBefore: number;
  bytesAfter: number;
  /** Lines with images that were left alone because they are not canonical JSON. */
  notCanonicalLines: number;
  /** True when the file was replaced (false: nothing to strip, or a dry run). */
  replaced: boolean;
  /** size and mtime of the file as published, read under the archive lock. */
  after?: { size: number; mtimeMs: number };
}

export interface FileStripOptions {
  dryRun?: boolean;
  signal?: AbortSignal;
  /** Under the archive lock, right before the rename: false aborts the swap. */
  stillAllowed?: () => boolean;
  /** Test seam: runs after the copy is fsynced, before the lock is taken. */
  beforeRename?: (tmpPath: string, targetPath: string) => void | Promise<void>;
  /** Test seam: runs under the archive lock, between the final check and the rename. */
  underLock?: (tmpPath: string, targetPath: string) => void;
  /** Test seam: the archive lock's wait budget. */
  lockOptions?: FileLockOptions;
}

/** The original changed while we were copying it; the copy is discarded. */
class ArchiveChangedError extends Error {
  constructor(path: string) {
    super(`archive changed while it was being stripped: ${path}`);
    this.name = "ArchiveChangedError";
  }
}

/** Longest stretch of synchronous line work before yielding to the event loop. */
const YIELD_EVERY_MS = 20;

/**
 * Nothing is written when no line changes, or on a dry run. Throws on any
 * failure, leaving the original untouched. The final check and the rename run
 * under the archive lock (archive-lock.ts), so no append lands between them.
 */
export async function stripArchiveFile(path: string, opts: FileStripOptions = {}): Promise<FileStripResult> {
  const before = await stat(path);
  const empty = { images: 0, bytesBefore: before.size, bytesAfter: before.size, notCanonicalLines: 0, replaced: false };
  if (before.size === 0) return empty;
  const dir = dirname(path);
  const tmpPath = join(dir, `${TMP_PREFIX}${process.pid}-${randomBytes(4).toString("hex")}-${path.slice(dir.length + 1)}`);
  const handle = opts.dryRun ? null : await open(tmpPath, "wx", before.mode & 0o777);
  let closed = false;
  let renamed = false;
  let images = 0;
  let notCanonicalLines = 0;
  let bytesAfter = 0;
  const aborted = () => { if (opts.signal?.aborted) throw new Error("aborted"); };
  try {
    // Writes are batched so a file of small lines is not one syscall per line.
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    const flush = async () => {
      if (!handle || pending.length === 0) { pending = []; pendingBytes = 0; return; }
      const [only, ...more] = pending;
      const buf = only !== undefined && more.length === 0 ? only : Buffer.concat(pending, pendingBytes);
      pending = [];
      pendingBytes = 0;
      let off = 0;
      while (off < buf.length) {
        const { bytesWritten } = await handle.write(buf, off, buf.length - off);
        off += bytesWritten;
      }
    };
    let lastYield = Date.now();
    const emit = async (b: Buffer) => {
      bytesAfter += b.length;
      if (handle) {
        pending.push(b);
        pendingBytes += b.length;
        if (pendingBytes >= 1024 * 1024) await flush();
      }
      if (Date.now() - lastYield >= YIELD_EVERY_MS) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        lastYield = Date.now();
        aborted();
      }
    };
    // One line, raw bytes, with its terminating "\n" when it had one.
    const processLine = async (raw: Buffer, terminated: boolean) => {
      const body = terminated ? raw.subarray(0, raw.length - 1) : raw;
      if (body.indexOf(NEEDLE) !== -1) {
        const cr = body.length > 0 && body[body.length - 1] === 0x0d;
        const bytes = cr ? body.subarray(0, body.length - 1) : body;
        const text = bytes.toString("utf-8");
        const res = stripImagesInLine(text);
        // Invalid UTF-8 decodes to U+FFFD and would be written back as that:
        // such a line is not one this run may rewrite.
        const validUtf8 = res.images === 0 || Buffer.byteLength(text, "utf-8") === bytes.length && Buffer.from(text, "utf-8").equals(bytes);
        if (res.notCanonical || !validUtf8) notCanonicalLines++;
        if (res.images > 0 && validUtf8) {
          images += res.images;
          await emit(Buffer.from(res.line + (cr ? "\r" : "") + (terminated ? "\n" : ""), "utf-8"));
          return;
        }
      }
      await emit(raw);
    };

    let carry: Buffer[] = [];
    const stream = createReadStream(path, { highWaterMark: 1024 * 1024, end: before.size - 1 });
    try {
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        aborted();
        let start = 0;
        let nl = chunk.indexOf(NEWLINE, start);
        while (nl !== -1) {
          const piece = chunk.subarray(start, nl + 1);
          const raw = carry.length > 0 ? Buffer.concat([...carry, piece]) : piece;
          carry = [];
          await processLine(raw, true);
          start = nl + 1;
          nl = chunk.indexOf(NEWLINE, start);
        }
        if (start < chunk.length) carry.push(chunk.subarray(start));
      }
    } finally {
      stream.destroy();
    }
    if (carry.length > 0) await processLine(Buffer.concat(carry), false);
    await flush();

    const result: FileStripResult = { images, bytesBefore: before.size, bytesAfter, notCanonicalLines, replaced: false };
    if (!handle || images === 0) return result;

    await handle.sync();
    await handle.close();
    closed = true;
    await utimes(tmpPath, before.atime, before.mtime);
    await chmod(tmpPath, before.mode & 0o777);
    await opts.beforeRename?.(tmpPath, path);
    aborted();
    // Synchronous from here: the check, the rename and the read-back are one
    // critical section under the lock the appenders take.
    const after = withArchiveLockSync(path, () => {
      const now = statSync(path);
      if (now.ino !== before.ino || now.size !== before.size || now.mtimeMs !== before.mtimeMs) {
        throw new ArchiveChangedError(path);
      }
      if (opts.stillAllowed && !opts.stillAllowed()) {
        throw new Error(`archive became protected while it was being stripped: ${path}`);
      }
      opts.underLock?.(tmpPath, path);
      renameSync(tmpPath, path);
      renamed = true;
      fsyncDirSync(dir);
      const st = statSync(path);
      return { size: st.size, mtimeMs: st.mtimeMs };
    }, opts.lockOptions);
    return { ...result, replaced: true, after };
  } finally {
    if (handle) {
      if (!closed) { try { await handle.close(); } catch { /* already closed */ } }
      if (!renamed) {
        try { await unlink(tmpPath); } catch { /* never created or already gone */ }
      }
    }
  }
}

function fsyncDirSync(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch (err) {
    // Some filesystems refuse fsync on a directory; the rename already happened.
    log.debug({ err, dir }, "Could not fsync the sessions directory after a rename");
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
  }
}

/** Unknown counts as not open: the registry and the pre-rename check are the main guards. */
export function isOpenByAnyProcess(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("lsof", ["-t", "--", path], { timeout: 15_000, env: inheritedEnv() }, (err, stdout) => {
      if (!err) { resolve(stdout.trim().length > 0); return; }
      // lsof exits 1 with no output when nobody has the file open.
      if ((err as { code?: unknown }).code === 1) { resolve(false); return; }
      if (!isEnoent(err)) {
        log.debug({ err, path }, "lsof failed; treating the archive as not open");
      }
      resolve(false);
    });
  });
}

export interface StripArchivesOptions {
  sessionsDir: string;
  /** Files whose mtime is at least this many days old are processed. */
  olderThanDays: number;
  /** SDK session ids whose archives must never be touched. */
  protectedSessionIds: ReadonlySet<string>;
  /** True while a live session holds this id, linked or not (a cleared session runs until reaped). Asked at start and under the lock. */
  isLive?: (sessionId: string) => boolean;
  /** Remembers files already known to be clean. Omit to always scan. */
  statePath?: string;
  dryRun?: boolean;
  now?: number;
  signal?: AbortSignal;
  /** Defaults to `isOpenByAnyProcess`. */
  isOpen?: (path: string) => Promise<boolean>;
  /** Under the archive lock before each swap: true (newly protected, or registry unreadable) abandons it. */
  isNowProtected?: (sessionId: string) => boolean;
  /** Test seams, passed to `stripArchiveFile`. */
  beforeRename?: FileStripOptions["beforeRename"];
  underLock?: FileStripOptions["underLock"];
}

export interface StripArchivesReport {
  dryRun: boolean;
  /** Archive files that are old enough and not protected. */
  candidates: number;
  /** Files with images stripped (or, on a dry run, that would be). */
  files: number;
  images: number;
  bytesBefore: number;
  bytesAfter: number;
  savedBytes: number;
  /** Image-bearing lines left alone because they were not canonical JSON. */
  notCanonicalLines: number;
  skipped: { file: string; reason: "protected" | "recent" | "open" | "known-clean" }[];
  errors: { file: string; error: string }[];
}

interface CleanState {
  version: 1;
  /** file name → size and mtime when it was last seen with nothing to strip. */
  clean: Record<string, { size: number; mtimeMs: number }>;
}

async function readState(path: string | undefined): Promise<CleanState> {
  const empty: CleanState = { version: 1, clean: {} };
  if (!path) return empty;
  try {
    const parsed = JSON.parse(await readFile(path, "utf-8")) as Partial<CleanState>;
    if (parsed?.version === 1 && isRecord(parsed.clean)) return { version: 1, clean: parsed.clean };
  } catch { /* missing or unreadable: scan everything, which is only slower */ }
  return empty;
}

async function writeState(path: string, state: CleanState): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(state) + "\n");
  await rename(tmp, path);
}

/** Remove `.strip-tmp-*` leftovers of a process that died mid-copy. */
async function sweepStaleTmp(dir: string, names: string[], now: number): Promise<void> {
  for (const name of names) {
    if (!name.startsWith(TMP_PREFIX)) continue;
    const p = join(dir, name);
    try {
      const st = await stat(p);
      if (now - st.mtimeMs > TMP_STALE_MS) await unlink(p);
    } catch { /* gone already */ }
  }
}

/** Never throws for one file: it is reported and the next is tried. */
export async function stripOldArchiveImages(opts: StripArchivesOptions): Promise<StripArchivesReport> {
  const now = opts.now ?? Date.now();
  const cutoff = now - opts.olderThanDays * DAY_MS;
  const isOpen = opts.isOpen ?? isOpenByAnyProcess;
  const dryRun = opts.dryRun === true;
  const report: StripArchivesReport = {
    dryRun, candidates: 0, files: 0, images: 0, bytesBefore: 0, bytesAfter: 0, savedBytes: 0, notCanonicalLines: 0, skipped: [], errors: [],
  };
  const names = await sortedNames(opts.sessionsDir);
  if (!names) return report;
  if (!dryRun) await sweepStaleTmp(opts.sessionsDir, names, now);

  const state = await readState(opts.statePath);
  const nextClean: CleanState["clean"] = {};
  for (const name of names) {
    if (opts.signal?.aborted) break;
    const id = archiveSessionId(name);
    if (!id) continue;
    if (opts.protectedSessionIds.has(id) || opts.isLive?.(id)) { report.skipped.push({ file: name, reason: "protected" }); continue; }
    const path = join(opts.sessionsDir, name);
    let st;
    try { st = await stat(path); } catch { continue; }
    if (!st.isFile()) continue;
    if (st.mtimeMs > cutoff) { report.skipped.push({ file: name, reason: "recent" }); continue; }
    report.candidates++;
    const known = knownCleanEntry(state.clean, name, st);
    if (known) {
      nextClean[name] = known;
      report.skipped.push({ file: name, reason: "known-clean" });
      continue;
    }
    if (await isOpen(path)) { report.skipped.push({ file: name, reason: "open" }); continue; }
    try {
      const res = await stripArchiveFile(path, {
        dryRun,
        signal: opts.signal,
        beforeRename: opts.beforeRename,
        underLock: opts.underLock,
        stillAllowed: () => !(opts.isLive?.(id) ?? false) && !(opts.isNowProtected?.(id) ?? false),
      });
      report.notCanonicalLines += res.notCanonicalLines;
      if (res.images > 0) {
        report.files++;
        report.images += res.images;
        report.bytesBefore += res.bytesBefore;
        report.bytesAfter += res.bytesAfter;
      }
      const clean = dryRun ? undefined : cleanAfterStrip(res, st);
      if (clean) nextClean[name] = clean;
    } catch (err) {
      report.errors.push({ file: name, error: errorMessage(err) });
    }
  }
  report.savedBytes = report.bytesBefore - report.bytesAfter;
  if (!dryRun && opts.statePath && !opts.signal?.aborted) await saveState(opts.statePath, { version: 1, clean: nextClean });
  return report;
}

/** The sessions folder's names, sorted; null when there is no folder. */
async function sortedNames(dir: string): Promise<string[] | null> {
  try {
    return (await readdir(dir)).sort();
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
}

type FileVersion = CleanState["clean"][string];

/**
 * The state's entry for `name` when it records the file as it is now (size and
 * mtime). The state file is parsed, not checked entry by entry: a null, a
 * number or a string there is no match, never a throw that would stop the sweep.
 */
function knownCleanEntry(clean: CleanState["clean"], name: string, st: FileVersion): FileVersion | undefined {
  const known = clean[name];
  return known && known.size === st.size && known.mtimeMs === st.mtimeMs ? known : undefined;
}

/** What the state remembers as clean after a strip: the file as it was, when it had nothing to strip; else the copy this run published. */
function cleanAfterStrip(res: FileStripResult, st: FileVersion): FileVersion | undefined {
  if (res.images === 0) return { size: st.size, mtimeMs: st.mtimeMs };
  // Read under the archive lock, in the same critical section as the
  // rename: exactly the bytes this run wrote, no later append.
  return res.replaced ? res.after : undefined;
}

/** A state that cannot be saved only makes the next run slower: logged, not thrown. */
async function saveState(path: string, state: CleanState): Promise<void> {
  try {
    await writeState(path, state);
  } catch (err) {
    log.warn({ err, statePath: path }, "Could not save the archive image-strip state");
  }
}

/** Where the daemon and the CLI keep the known-clean state. */
export function archiveImageStripStatePath(tomoHome: string): string {
  return join(tomoHome, "data", "archive-image-strip.json");
}

/** The registry fields the protected set is computed from. */
export interface RegistryEntryLike {
  sdkSessionId: string;
  unlinkedAt: number | null;
  expiresAt: number | null;
  /** The runtime of `sdkSessionId` (SessionEntry.runtime), as the file holds it. */
  runtime?: unknown;
  /** Links set aside for other runtimes (SessionEntry.parked), as the file holds them. */
  parked?: unknown;
}

/**
 * Every linked session and every unexpired unlinked one (it can still be
 * restored and compacted), parked links included, and whatever an entry
 * cleanup never removes names.
 */
export function protectedSessionIds(entries: readonly RegistryEntryLike[], now: number): Set<string> {
  const ids = new Set<string>();
  for (const e of entries) {
    if (!(e.unlinkedAt === null || e.expiresAt === null || e.expiresAt > now || holdsUnrunnableLink(e))) continue;
    if (e.sdkSessionId) ids.add(e.sdkSessionId);
    if (!isRecord(e.parked)) continue;
    for (const link of Object.values(e.parked)) {
      if (isRecord(link) && typeof link.id === "string" && link.id) ids.add(link.id);
    }
  }
  return ids;
}

/** One-line summary for the log and the CLI. */
export function formatStripReport(r: StripArchivesReport): string {
  const mb = (n: number) => `${(n / 1e6).toFixed(1)} MB`;
  const verb = r.dryRun ? "would strip" : "stripped";
  return `${verb} ${r.images} image(s) from ${r.files} of ${r.candidates} old archive(s): ` +
    `${mb(r.bytesBefore)} → ${mb(r.bytesAfter)} (${mb(r.savedBytes)} saved)` +
    (r.notCanonicalLines > 0 ? `, ${r.notCanonicalLines} non-canonical line(s) left as they were` : "") +
    (r.errors.length > 0 ? `, ${r.errors.length} error(s)` : "");
}

/** What the run needs from the session registry (SessionStore has it). */
export interface RegistryReader {
  registryReadable(): boolean;
  listAllSessions(): readonly RegistryEntryLike[];
}

/** The registry could not be read, so nothing can be known to be inactive. */
export class RegistryUnreadableError extends Error {
  constructor(why = "session registry could not be read") {
    super(`${why}; not stripping any archive`);
    this.name = "RegistryUnreadableError";
  }
}

/** Shared by the daemon and the CLI: refuses to run at all when the registry cannot be read. */
export async function runArchiveImageStrip(
  registry: RegistryReader,
  opts: Omit<StripArchivesOptions, "protectedSessionIds">,
): Promise<StripArchivesReport> {
  const now = opts.now ?? Date.now();
  // A listing taken during a failed reload is the last good state, so an id in
  // either of two listings around a readable check is protected. A link
  // published after the check is not seen: accepted, since it names a new
  // session (no old archive) or one already protected, and appends wait for
  // the archive lock anyway.
  const current = (): Set<string> | null => {
    if (!registry.registryReadable()) return null;
    const first = registry.listAllSessions();
    if (!registry.registryReadable()) return null;
    const second = registry.listAllSessions();
    const at = opts.now ?? Date.now();
    return new Set([...protectedSessionIds(first, at), ...protectedSessionIds(second, at)]);
  };
  // A registry still in the pre-`_sessions.json` format holds links a
  // read-only store does not see (only a writable one migrates it).
  if (existsSync(join(opts.sessionsDir, "_sdk_sessions.json"))) {
    throw new RegistryUnreadableError("the session registry has not been migrated yet (start Tomo once)");
  }
  const protectedIds = current();
  if (!protectedIds) throw new RegistryUnreadableError();
  return stripOldArchiveImages({
    ...opts,
    now,
    protectedSessionIds: protectedIds,
    isNowProtected: (id) => current()?.has(id) ?? true,
  });
}
