import { copyFileSync, existsSync, linkSync, readFileSync, readdirSync, statSync, unlinkSync, type BigIntStats } from "node:fs";
import { join } from "node:path";
import { FileLockTimeoutError, isFileLockHeldSync, withFileLockSync, type FileLockOptions } from "../file-lock.js";
import { isEnoent, writeJsonAtomicSync } from "../fs-utils.js";
import { isRecord } from "../is-record.js";
import { log } from "../logger.js";
import { emptyStats, hasParkedLinks } from "./store-support.js";
import type { SessionEntry, SessionRegistry } from "./types.js";

/**
 * `_sessions.json` as one process holds it: reading, locking, saving, backing
 * up and recovering. `SessionStore` decides what an entry means; this decides
 * when memory may be trusted and written back (src/sessions/AGENTS.md).
 */

/** Well under a millisecond inside: past two seconds the holder is wedged. A 30 s lock with no live owner is reclaimed (src/file-lock.ts). */
export const REGISTRY_LOCK_OPTIONS: FileLockOptions = { timeoutMs: 2_000 };

/** Where the registry lives under a sessions directory. */
export function registryFilePath(dir: string): string {
  return join(dir, "_sessions.json");
}

/** `requireSessions` (the backup): no `sessions` array is no usable copy; recovering from `{}` would drop every link. */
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
 * Required: what decides which link exists and whether it is active
 * (`channelKey`, `sdkSessionId`, `unlinkedAt`/`expiresAt` as number or null;
 * an absent `unlinkedAt` would restore a link nothing finds). Bookkeeping is
 * type-checked only when present, so older entries still restore.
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
function holdsLink(e: SessionEntry): boolean {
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

/** The file exists but is no session list. Thrown by `save()` and the link guards; reads keep serving the last good state. */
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
   * While set, `entries` is the last good state and must not be written back:
   * one unreadable moment would become a registry with no links.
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
  /** A bookkeeping change whose save failed: `mutate` skips its forced re-read, which would discard it. */
  dirty = false;
  // Lets load() skip the read when the file is unchanged. Writers publish by
  // rename (new inode), so device+inode, size and ns mtime/ctime catch a
  // same-size write. Recorded only for a file read here, or written under the
  // lock, so it never vouches for another process's write.
  private registryStat: RegistryFileIdentity | null = null;
  /** One warn per streak for a `_sessions.json.bak` write that failed. */
  private registryBackupErrorLogged = false;
  /** One warn for an old `_sdk_sessions.json` that could not be migrated. */
  private oldFormatMigrationErrorLogged = false;
  /** `.bak` may lack a link change: set before every link mutator, cleared by a good backup write, retried after any later save. */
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
   * One read-modify-write: lock, forced re-read (past the stat cache, which a
   * hand edit in place could fool), guard, mutate, save. Short-lived CLI
   * writers race a daemon that writes on every message.
   * `"link"` throws before touching anything (an invented link orphans a JSONL
   * for good); `"bookkeeping"` logs and skips, since it runs where a throw drops
   * a message. Re-entrant: nested frames skip the re-read, which would discard
   * the outer frame's mutation.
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
        // A failed link change must not survive in memory, which the fast paths
        // trust while the file matches. Unsaved bookkeeping is kept.
        if (strict && !this.dirty) {
          this.registryStat = null;
          this.load();
        }
        throw err;
      }
      // Outermost frame only, whenever the backup may lack a link change.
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
      // The lock could not be created: run unlocked, and the save fails with
      // the real reason; bookkeeping keeps its change for the next attempt.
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
      // Zero bytes, usually a crash right after a write. Holding entries:
      // truncated under us, refuse. Empty with a usable `.bak`: recover. Empty
      // with history in the directory: refuse. Otherwise an interrupted first
      // write: empty. Deleting the file gets out of a refusal.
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
      // Only a process with no entries yet recovers, so an operator's edit is never overwritten.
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

  /** A backup or any transcript: tells a crash's 0-byte registry from an interrupted first write's. */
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
   * Only while holding no entries; the bad file is kept as
   * `.corrupt-<ts>`. False, changing nothing, without a usable backup or the
   * lock. A read-only store (the web process) never recovers.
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

        // A second name, never a rename: a missing `_sessions.json` reads as
        // empty, and the next link save would overwrite the backup.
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

  /** Under the registry lock after a link change. Best effort: the registry is already saved. */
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

  /** At start, when the backup is missing or lacks the registry's links; a difference in stats or titles is left alone. */
  seedBackup(): void {
    try {
      if (this.loadError !== null || !this.entries.some(holdsLink)) return;
      if (this.registryBackupHoldsLinks()) return;
      // Stale until a backup write succeeds; if this attempt fails, the next
      // save of any kind retries it.
      this.registryBackupStale = true;
      withFileLockSync(this.lockPath, () => {
        // The primary is always written first, so rewriting the backup from it cannot lose a link.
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

  /** `entries` and `registryStat` stay: the last good state is the best information there is. */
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

  /** Throws before anything is mutated: a link rewritten from an unread registry orphans a JSONL for good. */
  assertLoaded(): void {
    if (this.loadError !== null) throw this.loadError;
  }

  /** False when unreadable, and the caller touches neither memory nor disk. Never throws: bookkeeping runs where a throw drops a message. */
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

  /** No failure escapes. A write error is logged once per streak and the change stays in memory (`dirty`). */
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
    // Never publish state that could not be read. Fsynced: a rename the disk
    // never saw leaves a 0-byte file after power loss.
    if (this.loadError !== null) throw this.loadError;
    const data: SessionRegistry = { version: 1, sessions: this.entries };
    // Usually a re-entry; here so no path publishes unlocked (`migrateOldFormat` saves from `load`).
    let written = false;
    // Taken inside the lock: after release a later stat could vouch for another process's file.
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

    // Idempotent: a failed save comes back here on the next load. A link is a
    // duplicate when the key has an entry with that id or any active entry.
    // The old file is unlinked only after this path's own save; if another save
    // published first it stays, and the archive image strip refuses to run
    // until it is deleted by hand.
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
