import { execFile } from "node:child_process";
import { chmod, link, lstat, mkdir, open, readdir, realpath, rename, rm, statfs, utimes } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { inheritedEnv } from "../child-env.js";
import { log } from "../logger.js";
import { claimFreeName, sanitize } from "./attachment-write.js";
import { MAX_DOCUMENT_BYTES } from "./documentStore.js";
import { buildFilePath, type FileSaveMeta } from "./fileStore.js";

/**
 * How much an inbound file may take on disk, and how a large one gets there
 * without passing through memory.
 *
 * Two limits that used to be one number: what the model API takes inline
 * ({@link MAX_DOCUMENT_BYTES}, the image cap) and what may be KEPT. A stored
 * file is only ever named by its path, so the second is bounded by the disk,
 * not by the API.
 *
 * Three things bound it, all per source (the owner's own chats, or a group,
 * where anyone in it can send):
 * - the size of one file;
 * - for a group, what one chat may store in a day;
 * - free space that is never used up, whoever sends: a full system disk stops
 *   the whole machine, Tomo included.
 */

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

/** One file from the owner: a long phone video, with room to spare. */
export const MAX_STORED_FILE_BYTES = 2 * GIB;
/** One file from a group. */
export const MAX_GROUP_STORED_FILE_BYTES = 512 * MIB;
/** Everything one group chat may store in a (local) day. */
export const MAX_GROUP_DAY_BYTES = 2 * GIB;
/** Up to this size a file only has to leave a tenth of the reserve free, and may be copied while the chat waits. */
export const SMALL_FILE_BYTES = MAX_DOCUMENT_BYTES;
/** Free space is re-read each time this much has been written. */
const ROOM_CHECK_BYTES = 32 * MIB;
const CLONE_TIMEOUT_MS = 10_000;
/** `statfs` type of APFS (macOS), the one file system `cp -c` clones on. */
const APFS_TYPE = 0x1a;

export interface SourceLimits {
  maxFileBytes: number;
  /** What one chat may store per day. Absent: no daily limit. */
  maxDayBytes?: number;
  /** Space left free: this much, or `reserveShare` of the disk when that is less (a small server disk). */
  reserveBytes: number;
  reserveShare: number;
}
export interface DiskSpace { freeBytes: number; totalBytes: number }
export interface InboundStoragePolicy {
  owner: SourceLimits;
  group: SourceLimits;
  /** Free space where `path` is (or will be), or null when it cannot be read. */
  disk(path: string): Promise<DiskSpace | null>;
}

export async function diskSpaceAt(path: string): Promise<DiskSpace | null> {
  for (let at = path; ; at = dirname(at)) {
    try {
      const fs = await statfs(at);
      return { freeBytes: fs.bavail * fs.bsize, totalBytes: fs.blocks * fs.bsize };
    } catch (err) {
      // Only "not there yet" moves up to the parent: the day folder is created on first use.
      if ((err as NodeJS.ErrnoException).code !== "ENOENT" || dirname(at) === at) return null;
    }
  }
}

export const DEFAULT_STORAGE_POLICY: InboundStoragePolicy = {
  owner: { maxFileBytes: MAX_STORED_FILE_BYTES, reserveBytes: 10 * GIB, reserveShare: 0.05 },
  group: { maxFileBytes: MAX_GROUP_STORED_FILE_BYTES, maxDayBytes: MAX_GROUP_DAY_BYTES, reserveBytes: 20 * GIB, reserveShare: 0.1 },
  disk: diskSpaceAt,
};

/** Why a file was not kept; each is a notice status (fileStore.ts). */
export type RefusalReason = "too-large" | "no-space" | "over-day-limit" | "save-failed";
/** The figures a notice gives with it. */
export interface RefusalDetail { limitBytes?: number; freeBytes?: number }
export class StorageRefusal extends Error {
  constructor(readonly reason: RefusalReason, readonly detail: RefusalDetail = {}) { super(`inbound file refused: ${reason}`); }
}

/** Throws `no-space` when writing `bytes` more under `dir` would eat into the reserve. */
export async function assertRoom(dir: string, bytes: number, limits: SourceLimits, disk: InboundStoragePolicy["disk"], fileBytes = bytes): Promise<void> {
  const space = await disk(dir);
  const small = fileBytes <= SMALL_FILE_BYTES;
  if (!space) {
    // Unreadable is not "plenty": only a small file goes ahead without knowing.
    if (small) return;
    throw new StorageRefusal("no-space");
  }
  const reserve = Math.min(limits.reserveBytes, space.totalBytes * limits.reserveShare) / (small ? 10 : 1);
  if (space.freeBytes - bytes < reserve) throw new StorageRefusal("no-space", { freeBytes: space.freeBytes });
}

/** What the chat `sessionKey` has stored in the day folder `dir` (names are `HHMMSS_<session>_<name>`, see buildFilePath). */
async function storedInDay(dir: string, sessionKey: string | undefined): Promise<number> {
  let names: string[];
  try { names = await readdir(dir); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw err;
  }
  const prefix = `${sanitize(sessionKey, "session")}_`;
  let total = 0;
  for (const name of names) {
    if (!/^\d{6}_/.test(name) || !name.startsWith(prefix, 7)) continue;
    try { total += (await lstat(join(dir, name))).size; } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  return total;
}

/** Bytes of each chat's day share taken by files still being written, by day folder and session. */
const dayShareInFlight = new Map<string, number>();

/**
 * Run `store` with `bytes` of the chat's share for the day held until it is
 * done, so files stored at the same time cannot each take the last of it.
 */
async function withinDayShare<T>(dir: string, sessionKey: string | undefined, bytes: number, limits: SourceLimits, store: () => Promise<T>): Promise<T> {
  if (limits.maxDayBytes === undefined) return store();
  const key = `${dir}\0${sanitize(sessionKey, "session")}`;
  const others = dayShareInFlight.get(key) ?? 0;
  dayShareInFlight.set(key, others + bytes);
  try {
    const left = limits.maxDayBytes - others - await storedInDay(dir, sessionKey);
    if (bytes > left) throw new StorageRefusal("over-day-limit", { limitBytes: limits.maxDayBytes });
    return await store();
  } finally {
    const held = dayShareInFlight.get(key)! - bytes;
    if (held > 0) dayShareInFlight.set(key, held); else dayShareInFlight.delete(key);
  }
}

/** A name of its own in the store's partial folder: what has a name in a day folder is always whole. */
async function partialPath(partials: string): Promise<string> {
  await mkdir(partials, { recursive: true });
  return join(partials, `${randomBytes(8).toString("hex")}.part`);
}
/** Beside the day folders, so on the same disk: moving a finished file is a rename. */
const partialsOf = (dir: string) => join(dirname(dir), ".partial");

/** A part that will not go is no reason to call a stored file lost: the next start clears it. */
const dropPart = (part: string) => rm(part, { force: true }).catch((err) => { log.warn({ err, part }, "Could not remove a half-written inbound file"); });

/** Daemon start, before any channel: half-written files a killed process left behind. Never throws. */
export async function clearPartialFiles(baseDir: string): Promise<void> {
  const partials = partialsOf(buildFilePath(baseDir, undefined, {}).dir);
  await rm(partials, { recursive: true, force: true }).catch((err) => { log.warn({ err, partials }, "Could not clear half-written inbound files"); });
}

/**
 * Move a finished file to `filename` or the next free variant; an existing
 * file is never replaced. By a link, which appears whole or not at all; on a
 * disk without links (exFAT) the name is taken first, empty.
 */
async function moveIntoPlace(part: string, dir: string, filename: string): Promise<string> {
  const path = await claimFreeName(dir, filename, async (candidate) => {
    try { await link(part, candidate); } catch (err) {
      if (!["ENOTSUP", "EOPNOTSUPP", "EPERM", "ENOSYS", "EMLINK"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
      await (await open(candidate, "wx")).close();
      try { await rename(part, candidate); } catch (failed) { await rm(candidate, { force: true }); throw failed; }
    }
    return candidate;
  });
  if (!path) throw new StorageRefusal("save-failed");
  return path;
}

export interface StreamOptions {
  maxBytes: number;
  /** Called before the first byte and again every {@link ROOM_CHECK_BYTES}; throws to refuse. */
  checkRoom?: () => Promise<void>;
  /** True once nobody wants the file any more. */
  cancelled?: () => boolean;
  mode?: number;
}

/**
 * Write `source` to the new file `path`, chunk by chunk, counting as it goes.
 * Leaves nothing behind when it fails: over the limit, out of room, cancelled,
 * or the source breaking off.
 */
export async function streamToNewFile(path: string, source: AsyncIterable<Uint8Array>, options: StreamOptions): Promise<number> {
  await options.checkRoom?.();
  const file = await open(path, "wx", options.mode ?? 0o644);
  try {
    let bytes = 0;
    let checkedAt = 0;
    for await (const chunk of source) {
      if (options.cancelled?.()) throw new StorageRefusal("save-failed");
      bytes += chunk.byteLength;
      if (bytes > options.maxBytes) throw new StorageRefusal("too-large", { limitBytes: options.maxBytes });
      if (bytes - checkedAt >= ROOM_CHECK_BYTES) { checkedAt = bytes; await options.checkRoom?.(); }
      for (let at = 0; at < chunk.byteLength;) at += (await file.write(chunk, at)).bytesWritten;
    }
    await file.close();
    return bytes;
  } catch (err) {
    await file.close().catch(() => undefined);
    await rm(path, { force: true });
    throw err;
  }
}

/** Makes `dest` (which does not exist) share `source`'s blocks; false when that is not possible here. */
export type CloneFile = (source: string, dest: string) => Promise<boolean>;

/**
 * An APFS clone: instant, and no extra space until either copy changes.
 *
 * Through `/bin/cp -c`, not `fs.copyFile(…, COPYFILE_FICLONE)`: on macOS Node
 * 24 ignores that flag and copies every byte, and COPYFILE_FICLONE_FORCE is
 * ENOSYS (both measured). `cp -c` itself falls back to a full copy, so it is
 * only run where a clone will work: the same APFS volume.
 */
export const cloneFile: CloneFile = async (source, dest) => {
  if (process.platform !== "darwin") return false;
  const [from, to, fs] = await Promise.all([lstat(source), lstat(dirname(dest)), statfs(dirname(dest))]);
  if (from.dev !== to.dev || fs.type !== APFS_TYPE) return false;
  const failure = await new Promise<Error | null>((resolve) => {
    execFile("/bin/cp", ["-c", source, dest], { timeout: CLONE_TIMEOUT_MS, killSignal: "SIGKILL", env: inheritedEnv() }, resolve);
  });
  if (!failure) return true;
  log.warn({ err: failure, source }, "Could not clone an inbound file; copying it instead");
  return false;
};

export interface StoreFileOptions {
  /** From a group chat: the tighter limits. */
  group: boolean;
  policy?: InboundStoragePolicy;
  clone?: CloneFile;
  cancelled?: () => boolean;
  /**
   * The caller is holding up a chat: a file over {@link SMALL_FILE_BYTES} that
   * cannot be cloned is not copied now. Answers "needs-copy" instead.
   */
  quickOnly?: boolean;
}
export type StoreFileResult =
  | { status: "saved"; savedPath: string; byteSize: number }
  | { status: "needs-copy" }
  | ({ status: RefusalReason } & RefusalDetail);

/**
 * Keep a copy of the local file `source` in the inbound file store, by clone
 * where the disk can, else chunk by chunk. Never reads it into memory, never
 * throws, and leaves nothing behind unless it answers "saved".
 */
export async function storeLocalFile(source: string, mimeType: string | undefined, meta: FileSaveMeta, baseDir: string, options: StoreFileOptions): Promise<StoreFileResult> {
  const policy = options.policy ?? DEFAULT_STORAGE_POLICY;
  const limits = options.group ? policy.group : policy.owner;
  const { dir, filename } = buildFilePath(baseDir, mimeType, meta);
  try {
    // The file itself, never a link to it: a cloned link would dangle or point elsewhere.
    const real = await realpath(source);
    const st = await lstat(real);
    if (!st.isFile()) throw new StorageRefusal("save-failed");
    if (st.size > limits.maxFileBytes) throw new StorageRefusal("too-large", { limitBytes: limits.maxFileBytes });
    return await withinDayShare(dir, meta.sessionKey, st.size, limits, async () => {
      // A clone takes no space of its own, so it only has to find the disk not already critical.
      await assertRoom(dir, 0, limits, policy.disk);
      const part = await partialPath(partialsOf(dir));
      try {
        const cloned = await cloneTo(real, part, limits.maxFileBytes, options.clone ?? cloneFile);
        if (cloned === null && options.quickOnly && st.size > SMALL_FILE_BYTES) return { status: "needs-copy" };
        const byteSize = cloned ?? await streamToNewFile(part, createReadStream(real), {
          maxBytes: limits.maxFileBytes,
          checkRoom: roomChecker(dir, st.size, limits, policy.disk),
          cancelled: options.cancelled,
        });
        const savedPath = await moveIntoPlace(part, dir, filename);
        log.info({ path: savedPath, bytes: byteSize, mimeType, cloned: cloned !== null }, "Saved inbound file");
        return { status: "saved", savedPath, byteSize };
      } finally { await dropPart(part); }
    });
  } catch (err) { return refused(err, { source, mimeType }); }
}

/** What a failed store answers; the reason is logged with `context`. */
function refused(err: unknown, context: Record<string, unknown>): { status: RefusalReason } & RefusalDetail {
  if (err instanceof StorageRefusal) {
    log.warn({ ...context, reason: err.reason, ...err.detail }, "Inbound file not stored");
    return { status: err.reason, ...err.detail };
  }
  log.error({ ...context, err }, "Failed to store inbound file");
  return { status: "save-failed" };
}

/**
 * The same for bytes still arriving (a download): written as they come.
 * `atMostBytes` is the size the sender's service gives, or the most it can be:
 * room and the day's share are held for that much before the first byte, so a
 * source that sends more is cut off there. One that breaks off throws, with
 * nothing left behind.
 */
export async function storeIncomingFile(source: AsyncIterable<Uint8Array>, atMostBytes: number, mimeType: string | undefined, meta: FileSaveMeta, baseDir: string, options: Pick<StoreFileOptions, "group" | "policy">): Promise<Exclude<StoreFileResult, { status: "needs-copy" }>> {
  const policy = options.policy ?? DEFAULT_STORAGE_POLICY;
  const limits = options.group ? policy.group : policy.owner;
  const { dir, filename } = buildFilePath(baseDir, mimeType, meta);
  let broken: { err: unknown } | undefined;
  const watched = async function* () {
    try { yield* source; } catch (err) { broken = { err }; throw err; }
  };
  try {
    if (atMostBytes > limits.maxFileBytes) throw new StorageRefusal("too-large", { limitBytes: limits.maxFileBytes });
    return await withinDayShare(dir, meta.sessionKey, atMostBytes, limits, async () => {
      const part = await partialPath(partialsOf(dir));
      try {
        const byteSize = await streamToNewFile(part, watched(), { maxBytes: atMostBytes, checkRoom: roomChecker(dir, atMostBytes, limits, policy.disk) });
        const savedPath = await moveIntoPlace(part, dir, filename);
        log.info({ path: savedPath, bytes: byteSize, mimeType }, "Saved inbound file");
        return { status: "saved", savedPath, byteSize };
      } finally { await dropPart(part); }
    });
  } catch (err) {
    if (broken) throw broken.err;
    return refused(err, { mimeType, atMostBytes });
  }
}

/** Room for the whole file before the first byte; after that, only that the reserve still holds (others write too). */
export function roomChecker(dir: string, bytes: number, limits: SourceLimits, disk: InboundStoragePolicy["disk"]): () => Promise<void> {
  let first = true;
  return async () => {
    const needed = first ? bytes : 0;
    first = false;
    await assertRoom(dir, needed, limits, disk, bytes);
  };
}

/** Clone `source` to `part` and check what came out: its size, or null (with nothing at `part`) when it could not be cloned. */
async function cloneTo(source: string, part: string, maxBytes: number, clone: CloneFile): Promise<number | null> {
  if (!await clone(source, part)) {
    await rm(part, { force: true });
    return null;
  }
  const st = await lstat(part);
  if (!st.isFile()) throw new StorageRefusal("save-failed");
  if (st.size > maxBytes) throw new StorageRefusal("too-large", { limitBytes: maxBytes });
  // `cp` keeps the source's mode and dates: this is a data file that arrived now.
  await chmod(part, 0o644);
  const now = new Date();
  await utimes(part, now, now);
  return st.size;
}
