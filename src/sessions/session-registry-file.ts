import { copyFileSync, existsSync, linkSync, readFileSync, readdirSync, statSync, unlinkSync, type BigIntStats } from "node:fs";
import { join } from "node:path";
import { FileLockTimeoutError, isFileLockHeldSync, withFileLockSync, type FileLockOptions } from "../file-lock.js";
import { isEnoent, writeJsonAtomicSync } from "../fs-utils.js";
import { isRecord } from "../is-record.js";
import { log } from "../logger.js";
import { emptyStats, hasParkedLinks } from "./store-support.js";
import type { SessionEntry, SessionRegistry } from "./types.js";

/**
 * `_sessions.json` as one process holds it: the entries in memory, and
 * everything about reading, locking, saving, backing up and recovering the
 * file. `SessionStore` decides what an entry means and changes `entries`
 * inside `mutate`; this class decides when memory may be trusted and when it
 * may be written back (src/sessions/AGENTS.md, "Registry").
 */

/**
 * A registry critical section (read, edit, atomic write) takes well under a
 * millisecond, so a wait past two seconds means the holder is wedged, and
 * waiting longer only blocks an inbound message. A lock held past 30 s whose
 * owner cannot be proven alive is reclaimed (src/file-lock.ts).
 */
export const REGISTRY_LOCK_OPTIONS: FileLockOptions = { timeoutMs: 2_000 };

/** Where the registry lives under a sessions directory. */
export function registryFilePath(dir: string): string {
  return join(dir, "_sessions.json");
}

/** Parse registry file text; `ok: false` for anything that is not one.
 *  `requireSessions` (the backup): a file without a `sessions` array is not a
 *  usable copy, since recovering from `{}` would replace every link with none. */
function parseRegistryText(
  text: string,
  opts?: { requireSessions?: boolean },
): { ok: true; sessions: SessionEntry[] } | { ok: false; err: Error } {
  let data: SessionRegistry;
  try {
    data = JSON.parse(text) as SessionRegistry;
  } catch (err) {
    return { ok: false, err: err instanceof Error ? err : new Error(String(err)) };
  }
  if (data === null || typeof data !== "object"
    || (data.sessions !== undefined && !Array.isArray(data.sessions))
    || (opts?.requireSessions && !Array.isArray(data.sessions))) {
    return { ok: false, err: new Error("missing or malformed `sessions` array") };
  }
  if (opts?.requireSessions) {
    const bad = (data.sessions as unknown[]).findIndex((e) => !isRestorableEntry(e));
    if (bad !== -1) return { ok: false, err: new Error(`malformed entry at sessions[${bad}]`) };
  }
  return { ok: true, sessions: data.sessions ?? [] };
}

/**
 * Whether a backup entry is safe to compare with the registry or restore over
 * it. Two tiers, so an entry from an older registry still restores:
 *  - required: what decides which link exists and whether it is active
 *    (`channelKey`, `sdkSessionId`, and `unlinkedAt`/`expiresAt` as a number or
 *    null; lookups test `unlinkedAt === null`, so an absent one would restore a
 *    link nothing can find);
 *  - type-checked only when present: bookkeeping the store tolerates missing
 *    (`stats`, the timestamps).
 * Anything else refuses recovery.
 */
function isRestorableEntry(e: unknown): boolean {
  if (e === null || typeof e !== "object" || Array.isArray(e)) return false;
  const r = e as Record<string, unknown>;
  const numOrNull = (v: unknown) => v === null || typeof v === "number";
  const optNum = (v: unknown) => v === undefined || typeof v === "number";
  return typeof r.channelKey === "string"
    && typeof r.sdkSessionId === "string"
    && numOrNull(r.unlinkedAt) && numOrNull(r.expiresAt)
    && optNum(r.createdAt) && optNum(r.lastActiveAt)
    // Parked links are links: every slot must name a session, or the backup
    // is not restored (reading a damaged slot as "nothing parked" would drop it).
    && (r.parked === undefined || (isRecord(r.parked)
      && Object.values(r.parked).every((slot) => isRecord(slot) && typeof slot.id === "string" && slot.id !== "")))
    && (r.stats === undefined || (r.stats !== null && typeof r.stats === "object" && !Array.isArray(r.stats)));
}

/** An entry with something to lose: a session id, linked or parked. */
export function holdsLink(e: SessionEntry): boolean {
  return !!e.sdkSessionId || hasParkedLinks(e);
}

/** What the backup must agree with the registry on: which session holds
 *  which runtime session, and whether it is unlinked. Stats and titles may lag. */
function registryLinkSignature(entries: SessionEntry[]): string {
  return JSON.stringify(entries
    .map((e) => [e.channelKey, e.sdkSessionId, e.unlinkedAt, e.expiresAt, e.migratedFrom ?? null, e.runtime === undefined ? null : [e.runtime as unknown],
      // Only when present, so an entry that never switched signs without it.
      // The seq is included: it is where the parked session is told from.
      ...(hasParkedLinks(e)
        ? [Object.entries(e.parked as Record<string, { id?: unknown; seenSeq?: unknown }>).map(([runtime, link]) => [runtime, link?.id ?? null, link?.seenSeq ?? null]).sort()]
        : [])])
    .sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
}

/** What identifies one published version of the registry file. */
interface RegistryFileIdentity {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

function registryFileIdentity(s: BigIntStats): RegistryFileIdentity {
  return { dev: s.dev, ino: s.ino, size: s.size, mtimeNs: s.mtimeNs, ctimeNs: s.ctimeNs };
}

function sameRegistryFile(a: RegistryFileIdentity | null, b: RegistryFileIdentity): boolean {
  return a !== null && a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/**
 * The registry file exists but could not be turned into a session list (a
 * parse failure, a transient `EMFILE`/`EIO`, a half-restored file). The
 * underlying error is the `cause`.
 *
 * Thrown by `save()` and the link guards, not by the read: reads keep serving
 * the last good state, but nothing is persisted from it until the file reads
 * again.
 */
export class SessionRegistryReadError extends Error {
  readonly path: string;
  constructor(path: string, cause: unknown) {
    super(`session registry could not be read: ${path}`, { cause });
    this.name = "SessionRegistryReadError";
    this.path = path;
  }
}

export class SessionRegistryFile {
  /** The registry entries as last read (or as changed inside `mutate`). */
  entries: SessionEntry[] = [];
  /**
   * Set when the last load failed, cleared by the next good one. While set,
   * `entries` is the last good state (or empty, if there never was one) and
   * must not be written back: saving it would turn one unreadable moment into
   * a registry that has lost its links, orphaning every transcript beyond the
   * reach of cleanupExpired.
   */
  loadError: SessionRegistryReadError | null = null;
  /** The failure is logged once per failure streak, not once per mutator. */
  private loadErrorLogged = false;
  /** Likewise for reads answered from stale state and for deferred
   *  bookkeeping writes. */
  private registryStaleReadLogged = false;
  private registryDeferredWriteLogged = false;
  /** A bookkeeping save failed (ENOSPC, EROFS, EACCES): logged once per
   *  streak, cleared by the next successful save. */
  private registryWriteErrorLogged = false;
  /** Likewise for a bookkeeping write skipped because another process held the
   *  registry lock for the whole wait. */
  private registryLockErrorLogged = false;
  /**
   * A bookkeeping change is in memory but not on disk (its save failed). While
   * set, `mutate` skips its forced re-read, which would discard the change; the
   * next successful save publishes it and clears this.
   */
  dirty = false;
  // Identity of the registry file as of the last read or write, so the load()
  // on nearly every store operation can skip the read and parse when the file
  // is unchanged. Every writer publishes by atomic rename (a new inode), so
  // device+inode plus size and ns mtime/ctime catch a same-size write within
  // one mtime tick. Recorded only for a file this process read, or wrote under
  // the lock, so it never vouches for another process's write.
  private registryStat: RegistryFileIdentity | null = null;
  /** One warn per streak for a `_sessions.json.bak` write that failed. */
  private registryBackupErrorLogged = false;
  /** One warn for an old `_sdk_sessions.json` that could not be migrated. */
  private oldFormatMigrationErrorLogged = false;
  /** `.bak` may not hold a link change this process made or tried. Set before
   *  every link mutator, cleared by a successful backup write, and retried
   *  after any later save, so one failed backup write does not leave the
   *  backup behind until the next link change. */
  private registryBackupStale = false;
  /** Successful saves by this process; tells a link mutator whether it changed
   *  the file before it refreshes the backup. */
  private registrySaveCount = 0;

  constructor(
    private readonly dir: string,
    private readonly readOnly: boolean,
    private readonly lockOptions: FileLockOptions,
  ) {}

  get path(): string {
    return registryFilePath(this.dir);
  }

  /** Advisory lock serializing registry read-modify-write against other processes. */
  get lockPath(): string {
    return `${this.path}.lock`;
  }

  /**
   * Run one registry read-modify-write: lock, re-read, guard, mutate, save.
   *
   * Every mutator goes through here. Short-lived writers (`tomo sessions
   * clear`, `tomo config`) race a daemon that writes on every message, and a
   * snapshot published from before another process's write undoes it (a lost
   * update no atomic rename prevents). The lock excludes other processes for
   * the whole cycle, and the read inside it is forced past the stat cache, so
   * what is published is the file as read under the lock (a hand edit in place
   * could fool the cache).
   *
   * Modes, which also govern a lock that cannot be taken:
   * - `"link"` changes which SDK session a key resolves to. Throws
   *   (`SessionRegistryReadError`, `FileLockTimeoutError`) before touching
   *   anything: an invented link orphans a JSONL for good.
   * - `"bookkeeping"` (stats, timestamps, titles, participants, reply target)
   *   logs and skips, never throws: it runs where a throw drops a message or
   *   fails a good turn.
   *
   * Re-entrant (`setSdkSessionId` calls `clearSdkSessionId`; `save` takes the
   * same lock). Nested frames skip the forced re-read, which would discard the
   * outer frame's mutation in progress.
   */
  mutate<T>(op: string, mode: "link" | "bookkeeping", fn: () => T): T | undefined {
    if (this.readOnly) throw new Error("Read-only session store");
    const strict = mode === "link";
    const nested = isFileLockHeldSync(this.lockPath);
    const body = (): T | undefined => {
      if (!nested && !this.dirty) {
        // Force a real read past the stat cache. Not while holding an unsaved
        // change (`dirty`): re-reading would drop it.
        this.registryStat = null;
      }
      this.load();
      if (strict) this.assertLoaded();
      else if (!this.canWrite(op)) return undefined;
      const savesBefore = this.registrySaveCount;
      if (strict) this.registryBackupStale = true;
      let result: T;
      try {
        result = fn();
      } catch (err) {
        // A link change that threw reported failure, so it must not survive in
        // memory: the fast paths (`cachedActiveEntry`) trust memory while the
        // file's identity matches. Re-read to drop it. Unsaved bookkeeping
        // (`dirty`) is kept for the next save.
        if (strict && !this.dirty) {
          this.registryStat = null;
          this.load();
        }
        throw err;
      }
      // After a save, in the outermost frame, refresh the backup whenever it
      // may lack a link change (including one whose backup write failed
      // earlier).
      if (!nested && this.registryBackupStale && this.registrySaveCount !== savesBefore) this.writeRegistryBackup(op);
      return result;
    };

    let entered = false;
    try {
      return withFileLockSync(this.lockPath, () => {
        entered = true;
        this.registryLockErrorLogged = false;
        return body();
      }, this.lockOptions);
    } catch (err) {
      // Anything thrown inside the lock propagates as is.
      if (entered) throw err;
      if (err instanceof FileLockTimeoutError) {
        if (strict) throw err;
        this.noteRegistryLockFailure(
          op, err,
          "Skipping session-registry bookkeeping write: another process is holding the registry lock",
        );
        return undefined;
      }
      // The lock could not be created (EACCES/EROFS on the directory, something
      // occupying the lock path). Run unlocked rather than refuse: a directory
      // that will not take the lock will not take the atomic write's temp file
      // either, so the save fails with the real reason, and bookkeeping keeps
      // its change for the next attempt.
      this.noteRegistryLockFailure(
        op, err,
        "Session-registry write proceeding without exclusion: the lock could not be created",
      );
      return body();
    }
  }

  /** Log a lock failure once per streak, like the read/write failure paths. */
  private noteRegistryLockFailure(op: string, err: unknown, msg: string): void {
    if (this.registryLockErrorLogged) return;
    this.registryLockErrorLogged = true;
    log.warn({ err, file: this.path, op }, msg);
  }

  load(): void {
    const file = this.path;

    // Only ENOENT means there are no sessions; any other stat error (EACCES on
    // the directory) is a failed load.
    let stat: RegistryFileIdentity | null;
    try {
      stat = registryFileIdentity(statSync(file, { bigint: true }));
    } catch (err) {
      if (!isEnoent(err)) {
        this.onRegistryLoadFailure(err);
        return;
      }
      stat = null;
    }

    if (!stat) {
      // Legitimately empty (a fresh install, or removed by hand): a successful
      // load.
      this.clearRegistryLoadError();
      this.registryStat = null;
      if (!this.readOnly) this.migrateOldFormat();
      return;
    }
    if (stat.size === 0n) {
      // A zero-byte registry is ambiguous; the usual cause is a crash or power
      // loss right after a write.
      //  - holding entries: a real registry was truncated under a running
      //    process. Refuse.
      //  - holding nothing, `.bak` usable: a restart after that crash. Recover.
      //  - holding nothing, the directory has history (an unusable `.bak`, or
      //    transcripts): not a fresh install. Refuse.
      //  - holding nothing, no history: an interrupted first write. Empty.
      // To get out of a refusal, delete the file: ENOENT reads as empty.
      if (this.entries.length > 0) {
        this.onRegistryLoadFailure(
          new Error(`registry file is 0 bytes while ${this.entries.length} session(s) are held in memory`),
        );
        return;
      }
      if (this.recoverRegistryFromBackup("registry file is 0 bytes")) return;
      if (this.readOnly || this.sessionsDirHasHistory()) {
        this.onRegistryLoadFailure(new Error(
          "registry file is 0 bytes and this sessions directory has history; refusing to start from an empty registry",
        ));
        return;
      }
      this.entries = [];
      this.registryStat = stat;
      this.clearRegistryLoadError();
      return;
    }
    // No stat cache while failed: each call is to find out whether the file
    // reads again.
    if (this.loadError === null && sameRegistryFile(this.registryStat, stat)) {
      return;
    }
    let text: string;
    try {
      text = readFileSync(file, "utf-8");
    } catch (err) {
      // An I/O failure says nothing about the content: refuse, never recover
      // over it.
      this.onRegistryLoadFailure(err);
      return;
    }
    const parsed = parseRegistryText(text);
    if (!parsed.ok) {
      // Not a registry. A process with no entries yet (a start after a crash)
      // recovers from the backup; one holding entries keeps refusing, so an
      // operator editing the file is never overwritten.
      if (this.entries.length === 0 && this.recoverRegistryFromBackup("registry file is corrupt")) return;
      this.onRegistryLoadFailure(parsed.err);
      return;
    }
    this.entries = parsed.sessions;
    this.registryStat = stat;
    this.clearRegistryLoadError();
  }

  private get registryBackupPath(): string {
    return `${this.path}.bak`;
  }

  /**
   * True when this sessions directory has been used before: a backup exists
   * (usable or not) or any transcript does. Used to tell a 0-byte registry left
   * by a crash from one left by an interrupted first write.
   */
  private sessionsDirHasHistory(): boolean {
    if (existsSync(this.registryBackupPath)) return true;
    try {
      return readdirSync(this.dir).some((name) => name.endsWith(".jsonl"));
    } catch {
      // Cannot tell: assume history, which refuses rather than loses links.
      return true;
    }
  }

  /**
   * Replace a 0-byte or corrupt registry with `_sessions.json.bak`, the copy
   * written after every link change. Only called while this process holds no
   * entries. The bad file is kept as `_sessions.json.corrupt-<ts>`. Returns
   * false, changing nothing, when there is no usable backup or the lock cannot
   * be taken; the caller then refuses. A read-only store (the web process)
   * never recovers: it fails closed and leaves recovery to the daemon.
   */
  private recoverRegistryFromBackup(reason: string): boolean {
    if (this.readOnly) return false;
    const bak = this.registryBackupPath;
    let text: string;
    try {
      text = readFileSync(bak, "utf-8");
    } catch (err) {
      if (!isEnoent(err)) log.error({ err, file: bak }, "Session registry backup unreadable; cannot recover from it");
      return false;
    }
    const parsed = parseRegistryText(text, { requireSessions: true });
    if (!parsed.ok) {
      log.error({ err: parsed.err, file: bak }, "Session registry backup is corrupt; cannot recover from it");
      return false;
    }

    const file = this.path;
    try {
      return withFileLockSync(this.lockPath, () => {
        // Another process may have repaired it while we waited for the lock.
        let current: ReturnType<typeof parseRegistryText> | null = null;
        try {
          const now = readFileSync(file, "utf-8");
          if (now.length > 0) current = parseRegistryText(now);
        } catch (err) {
          if (!isEnoent(err)) throw err;
        }
        if (current?.ok) {
          this.entries = current.sessions;
          this.registryStat = this.statRegistry();
          this.clearRegistryLoadError();
          return true;
        }

        // Give the bad file a second name; never rename it away. A missing
        // `_sessions.json` reads as empty, so a failed write or a crash after a
        // rename would start empty and the next link save would overwrite the
        // backup. The atomic write below swaps a new inode in at the primary
        // path, and the hard link keeps the old one.
        const aside = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
        let asideMade = false;
        try {
          try { linkSync(file, aside); } catch (err) {
            if (isEnoent(err)) throw err;
            copyFileSync(file, aside);
          }
          asideMade = true;
        } catch (err) { if (!isEnoent(err)) throw err; }
        try {
          writeJsonAtomicSync(file, { version: 1, sessions: parsed.sessions } satisfies SessionRegistry, { fsync: true });
        } catch (err) {
          // The bad file is still at the primary path, so the next load retries
          // or refuses; drop the extra name so retries do not pile up copies.
          if (asideMade) { try { unlinkSync(aside); } catch { /* best effort */ } }
          throw err;
        }
        this.entries = parsed.sessions;
        this.registryStat = this.statRegistry();
        this.clearRegistryLoadError();
        log.error(
          { file, backup: bak, setAside: aside, sessions: parsed.sessions.length, reason },
          "Session registry recovered from its backup; stats and titles since the last link change may be stale",
        );
        return true;
      }, this.lockOptions);
    } catch (err) {
      log.error({ err, file, backup: bak, reason }, "Could not recover the session registry from its backup");
      return false;
    }
  }

  /**
   * Write `_sessions.json.bak` from the in-memory registry. Called under the
   * registry lock after a link change, so the backup holds every link the
   * registry does. Best effort: the registry itself is already saved.
   */
  private writeRegistryBackup(op: string): void {
    if (this.readOnly || this.loadError !== null) return;
    try {
      writeJsonAtomicSync(this.registryBackupPath, { version: 1, sessions: this.entries } satisfies SessionRegistry, { fsync: true });
      this.registryBackupErrorLogged = false;
      this.registryBackupStale = false;
    } catch (err) {
      if (this.registryBackupErrorLogged) return;
      this.registryBackupErrorLogged = true;
      log.warn({ err, file: this.registryBackupPath, op }, "Could not write the session registry backup");
    }
  }

  /** At start, rewrite the backup when it is missing or does not hold the
   *  registry's links (e.g. a backup write failed in a process that has since
   *  exited). Only when the registry holds a link; a backup that differs only
   *  in stats or titles is left alone. */
  seedBackup(): void {
    try {
      if (this.loadError !== null || !this.entries.some(holdsLink)) return;
      if (this.registryBackupHoldsLinks()) return;
      // Stale until a backup write succeeds; if this attempt fails, the next
      // save of any kind retries it.
      this.registryBackupStale = true;
      withFileLockSync(this.lockPath, () => {
        // Re-check against a fresh read under the lock. The primary is always
        // written before the backup, so it is never older and rewriting the
        // backup from it cannot lose a link.
        this.registryStat = null;
        this.load();
        if (this.loadError !== null || !this.entries.some(holdsLink)) return;
        if (this.registryBackupHoldsLinks()) { this.registryBackupStale = false; return; }
        this.writeRegistryBackup("seed");
      }, this.lockOptions);
    } catch (err) {
      // Runs from the constructor: must not stop the store starting.
      log.debug({ err }, "Skipped seeding the session registry backup");
    }
  }

  /** True when `.bak` parses and holds exactly the in-memory registry's links. */
  private registryBackupHoldsLinks(): boolean {
    let text: string;
    try { text = readFileSync(this.registryBackupPath, "utf-8"); } catch { return false; }
    const parsed = parseRegistryText(text, { requireSessions: true });
    return parsed.ok && registryLinkSignature(parsed.sessions) === registryLinkSignature(this.entries);
  }

  /**
   * Record that the registry could not be read. `entries` and `registryStat`
   * stay as they are: the last good state is the best information there is.
   */
  private onRegistryLoadFailure(err: unknown): void {
    this.loadError = new SessionRegistryReadError(this.path, err);
    if (!this.loadErrorLogged) {
      this.loadErrorLogged = true;
      log.error(
        { err, file: this.path },
        "Session registry unreadable; keeping the last known-good state in memory " +
        "and refusing to persist until it can be read again",
      );
    }
  }

  /**
   * Guard for a link mutator (changes which SDK session a key resolves to).
   * Throws before anything is mutated: a link rewritten from a registry that
   * could not be read orphans a JSONL for good.
   */
  assertLoaded(): void {
    if (this.loadError !== null) throw this.loadError;
  }

  /**
   * Guard for a bookkeeping mutator. Returns false when the registry is
   * unreadable, and the caller returns without touching memory or disk.
   *
   * Never throws: `addParticipant` runs before the message is appended and
   * `updateStats` after the model answered, so a throw would drop a message or
   * fail a good turn. Skipping, rather than mutating in memory only, keeps
   * memory and disk consistent.
   */
  private canWrite(op: string): boolean {
    if (this.loadError === null) return true;
    if (!this.registryDeferredWriteLogged) {
      this.registryDeferredWriteLogged = true;
      log.warn(
        { file: this.path, op },
        "Skipping session-registry bookkeeping writes while the file is unreadable",
      );
    }
    return false;
  }

  /**
   * Persist a bookkeeping change; no failure escapes (see `canWrite`). A read
   * failure is reported through `canWrite`; a write error (ENOSPC, EROFS,
   * EACCES) is logged at error level once per streak, and the change stays in
   * memory (`dirty`) for the next successful save.
   */
  saveBestEffort(op: string): void {
    try {
      this.save();
    } catch (err) {
      if (err instanceof SessionRegistryReadError) {
        this.canWrite(op);
        return;
      }
      this.dirty = true;
      if (!this.registryWriteErrorLogged) {
        this.registryWriteErrorLogged = true;
        log.error(
          { err, file: this.path, op },
          "Session-registry bookkeeping write failed; keeping the change in memory and retrying on the next save",
        );
      }
    }
  }

  /** Note, once per streak, that a read is being answered from stale state. */
  noteStaleRead(op: string): void {
    if (this.loadError === null || this.registryStaleReadLogged) return;
    this.registryStaleReadLogged = true;
    log.warn(
      { file: this.path, op, entries: this.entries.length },
      "Answering session-registry reads from the last known-good in-memory state; " +
      "a short-lived process that never had a good read reports an empty list",
    );
  }

  private clearRegistryLoadError(): void {
    if (this.loadError === null) return;
    this.loadError = null;
    this.loadErrorLogged = false;
    this.registryStaleReadLogged = false;
    this.registryDeferredWriteLogged = false;
    log.info({ file: this.path }, "Session registry readable again");
  }

  save(): void {
    // Never publish state that could not be read: it would overwrite a file
    // that still holds every link. Writes are fsynced, since a rename the disk
    // never saw leaves a 0-byte file after power loss.
    if (this.loadError !== null) throw this.loadError;
    const data: SessionRegistry = { version: 1, sessions: this.entries };
    // Usually a re-entry (mutate holds the lock); here so no path publishes
    // without it (`migrateOldFormat` saves straight out of `load`). A lock that
    // cannot be created falls through to the bare write, which then reports
    // why the directory is unusable.
    let written = false;
    // Our own write's identity, so the next load() skips re-reading it. Taken
    // inside the lock: after release another process may publish, and a later
    // stat would vouch for its file while memory holds ours.
    let ownStat: RegistryFileIdentity | null = null;
    try {
      withFileLockSync(this.lockPath, () => {
        written = true;
        writeJsonAtomicSync(this.path, data, { fsync: true });
        ownStat = this.statRegistry();
      }, this.lockOptions);
    } catch (err) {
      // The write itself failed: the caller's to handle.
      if (written) throw err;
      // A live holder is a refusal, not a reason to publish anyway.
      if (err instanceof FileLockTimeoutError) throw err;
      // Unlocked: the file may not be ours by the time we stat it, so cache no
      // identity and let the next load re-read.
      writeJsonAtomicSync(this.path, data, { fsync: true });
    }
    this.dirty = false;
    this.registrySaveCount++;
    if (this.registryWriteErrorLogged) {
      this.registryWriteErrorLogged = false;
      log.info({ file: this.path }, "Session-registry writes succeeding again");
    }
    this.registryStat = ownStat;
  }

  private statRegistry(): RegistryFileIdentity | null {
    try {
      return registryFileIdentity(statSync(this.path, { bigint: true }));
    } catch {
      return null;
    }
  }

  /** Migrate the old key→value `_sdk_sessions.json`. */
  private migrateOldFormat(): void {
    const oldFile = join(this.dir, "_sdk_sessions.json");
    if (!existsSync(oldFile)) return;

    // Idempotent: a failed save leaves the entries in memory and the next load
    // comes back here. A link is a duplicate when the key already has an entry
    // with that id (active or retired) or any active entry.
    //
    // The old file is unlinked only after this path's own save. If another
    // mutation's save published the entries first, this never runs again and
    // the file stays: the store ignores it, but the archive image strip refuses
    // to run while it exists. Deleting it by hand ends that.
    try {
      const data = JSON.parse(readFileSync(oldFile, "utf-8")) as Record<string, unknown>;
      const now = Date.now();
      for (const [key, sessionId] of Object.entries(data)) {
        if (typeof sessionId !== "string" || sessionId === "") continue;
        if (this.entries.some((e) => e.channelKey === key && (e.sdkSessionId === sessionId || e.unlinkedAt === null))) continue;
        this.entries.push({
          sdkSessionId: sessionId,
          channelKey: key,
          createdAt: now,
          lastActiveAt: now,
          unlinkedAt: null,
          expiresAt: null,
          stats: emptyStats(),
        });
      }
      this.save();
      unlinkSync(oldFile);
      log.info({ count: this.entries.length }, "Migrated old session format");
    } catch (err) {
      // Retried on the next load while the registry file is still missing; logged once.
      if (this.oldFormatMigrationErrorLogged) return;
      this.oldFormatMigrationErrorLogged = true;
      log.warn({ err, file: oldFile }, "Could not migrate the old session format; retrying on the next load");
    }
  }
}
