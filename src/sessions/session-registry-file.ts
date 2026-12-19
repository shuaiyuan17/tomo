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
 * Registry critical sections are a read, an in-memory edit and an atomic write
 * — sub-millisecond. Two seconds is already far beyond any honest contention;
 * past that the holder is wedged, and waiting longer just blocks an inbound
 * message. A lock still held after 30s whose owner cannot be proven alive is
 * reclaimed (see src/file-lock.ts).
 */
export const REGISTRY_LOCK_OPTIONS: FileLockOptions = { timeoutMs: 2_000 };

/** Where the registry lives under a sessions directory. */
export function registryFilePath(dir: string): string {
  return join(dir, "_sessions.json");
}

/** Parse registry file text; `ok: false` for anything that is not one.
 *  `requireSessions` (the backup): a file without a `sessions` array is not a
 *  usable copy — recovering from `{}` would replace every link with none. */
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
 *  - what decides which link exists and whether it is active is REQUIRED:
 *    `channelKey`, `sdkSessionId`, and `unlinkedAt`/`expiresAt` present as a
 *    number or null (lookups test `unlinkedAt === null`, so an absent one
 *    would restore a link nothing can find);
 *  - bookkeeping the store already tolerates missing (`stats`, which
 *    `updateStats` initialises; the timestamps) is type-checked only when
 *    present.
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
      // Appended only when present, so an entry that never switched signs as
      // before. With the seq: it is where the parked session is told from.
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
 * The registry file exists but could not be turned into a session list — a
 * JSON parse failure, a transient `EMFILE`/`EIO`, a half-restored file. Carries
 * the underlying error as `cause`.
 *
 * Thrown by `saveRegistry()` rather than by the read: the read keeps serving
 * the last state we successfully loaded, which is strictly better than `[]`,
 * but nothing may be persisted from it until the file can be read again.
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
   * Set when the last load failed. While it is set the in-memory registry is
   * the last good state (or the empty initial one, if we have never had a good
   * read) and MUST NOT be written back: every mutator is load() then
   * save(), so persisting here is what turned one unreadable instant
   * into a permanently empty registry — every session→SDK-session link gone,
   * every JSONL orphaned beyond the reach of cleanupExpired. Cleared by the
   * next successful load.
   */
  loadError: SessionRegistryReadError | null = null;
  /** The failure is logged once per failure streak, not once per mutator. */
  private loadErrorLogged = false;
  /** Ditto for "this read is answering from stale state" and for deferred
   *  bookkeeping writes — one line each per streak, not one per call. */
  private registryStaleReadLogged = false;
  private registryDeferredWriteLogged = false;
  /** A bookkeeping SAVE failed (ENOSPC, EROFS, EACCES on the directory…):
   *  logged once per streak, cleared by the next successful save. */
  private registryWriteErrorLogged = false;
  /** Ditto for a bookkeeping write skipped because the registry lock was held
   *  by another process for the whole wait budget. */
  private registryLockErrorLogged = false;
  /**
   * A bookkeeping change is applied in memory but not on disk (the save failed
   * — ENOSPC, EROFS, EACCES). While this is set, the forced re-read that
   * `mutate` normally does is suppressed: it would discard the very
   * change we are holding for the next attempt. Cleared by the next successful
   * save, which is what publishes it.
   */
  dirty = false;
  // Identity of the registry file as of the last read/write. load() is
  // called on nearly every store operation to pick up external changes
  // (e.g. `tomo sessions clear`); the check lets those calls skip the full
  // read+parse when the file hasn't changed since we last touched it. Every
  // writer publishes by atomic rename, so each write is a NEW inode: comparing
  // device+inode (plus size and nanosecond mtime/ctime) sees a same-size write
  // inside one mtime tick, which an mtime/size check could not. It is only
  // ever recorded for a file this process read, or wrote while holding the
  // lock, so it never vouches for another process's write.
  private registryStat: RegistryFileIdentity | null = null;
  /** One warn per streak for a `_sessions.json.bak` write that failed. */
  private registryBackupErrorLogged = false;
  /** One warn for an old `_sdk_sessions.json` that could not be migrated. */
  private oldFormatMigrationErrorLogged = false;
  /** A link change this process made (or tried) that `.bak` may not hold yet:
   *  set before every link mutator, cleared by a successful backup write, and
   *  retried after any later save — so one failed backup write does not leave
   *  the backup behind until the next link change. */
  private registryBackupStale = false;
  /** Successful registry saves this process has made; lets a link mutator
   *  tell whether it actually changed the file before refreshing the backup. */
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
   * Every mutator goes through here, because "load, change it in memory, write
   * the whole snapshot back" is a read-modify-write with no concurrency control
   * of its own, and this registry has short-lived writers (`tomo sessions
   * clear`, the identity migration in `tomo config`) racing a daemon that
   * writes on every inbound message. The daemon loading the file, the CLI
   * clearing an SDK link, and the daemon then publishing its earlier snapshot
   * restores the link the CLI just cleared — a lost update no atomic rename can
   * prevent, since both writes are individually atomic.
   *
   * Two things close it. The lock keeps any other process out of its own
   * read-modify-write for the whole cycle. And the read inside is FORCED past
   * the stat cache, so the snapshot we publish is the file as read under the
   * lock, never one the cache vouches for. The cache's identity check (see
   * `registryStat`) assumes every writer publishes by rename; a write in place
   * (a hand edit) that keeps the inode and size, on a filesystem with coarse
   * timestamps, would pass it. One parse per locked write does not depend on
   * that.
   *
   * The mode is the existing split, extended to cover a lock we could not take:
   * - `"link"` — changes WHICH SDK session a key resolves to. Throws
   *   (`SessionRegistryReadError`, `FileLockTimeoutError`) before touching
   *   anything, because inventing a link orphans a JSONL for good.
   * - `"bookkeeping"` — stats, timestamps, titles, participants, reply target.
   *   Logs and skips, never throws: these sit on the inbound and
   *   turn-completion paths where a throw drops a message or fails a good turn.
   *
   * Re-entrant: `setSdkSessionId` calls `clearSdkSessionId`, and every
   * `save` takes the same lock. The nested frames skip the forced
   * re-read — the outer frame already did it, and re-reading would discard the
   * mutation the outer frame is in the middle of making.
   */
  mutate<T>(op: string, mode: "link" | "bookkeeping", fn: () => T): T | undefined {
    if (this.readOnly) throw new Error("Read-only session store");
    const strict = mode === "link";
    const nested = isFileLockHeldSync(this.lockPath);
    const body = (): T | undefined => {
      if (!nested && !this.dirty) {
        // Force a real read: the stat cache exists to skip re-parsing a file
        // nothing has touched, and what we publish must not rest on its
        // assumption that every writer replaces the file by rename (see
        // above). Skipped while we are holding a change that could
        // not be saved yet — re-reading would drop it, and the next successful
        // save is what publishes it.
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
        // A link change that threw (its save failed: ENOSPC, EROFS) reported
        // failure, so it must not survive in memory: the fast paths
        // (`cachedActiveEntry`) trust memory whenever the file's identity still
        // matches, and that unsaved state is not the file. Drop it by
        // re-reading. Unsaved bookkeeping (`dirty`) is kept, as
        // before: it is meant to ride the next successful save.
        if (strict && !this.dirty) {
          this.registryStat = null;
          this.load();
        }
        throw err;
      }
      // After a save (the outermost frame only), refresh the backup the next
      // start recovers from if the registry is found 0-byte or corrupt —
      // whenever a link change is not in it yet, including one whose own
      // backup write (or save) failed earlier.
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
      // Anything `fn` itself threw keeps its existing meaning.
      if (entered) throw err;
      if (err instanceof FileLockTimeoutError) {
        if (strict) throw err;
        this.noteRegistryLockFailure(
          op, err,
          "Skipping session-registry bookkeeping write: another process is holding the registry lock",
        );
        return undefined;
      }
      // The lock could not be CREATED (EACCES/EROFS on the sessions directory,
      // something occupying the lock path). Degrade to an unlocked cycle rather
      // than refusing: the lock lives beside the registry, so a directory that
      // will not take the lock will not take the atomic write's temp file
      // either — the save fails the same way it did before this lock existed,
      // and bookkeeping keeps its change in memory for the next attempt.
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

    // "No file at all" and "file we cannot read" are different states, and
    // conflating them is the whole bug: only the first one legitimately means
    // there are no sessions. statSync's own errors have to be split the same
    // way — an EACCES on the directory is not an absent registry.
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
      // Legitimately empty: a fresh install, or a file removed by hand. This is
      // a successful load, so it clears any earlier failure.
      this.clearRegistryLoadError();
      this.registryStat = null;
      // Migrate from old _sdk_sessions.json if it exists
      if (!this.readOnly) this.migrateOldFormat();
      return;
    }
    if (stat.size === 0n) {
      // A zero-byte registry is ambiguous, and JSON.parse("") throws — so
      // without this it would be a permanent refusal with no way to self-heal.
      // The usual cause is a crash or power loss right after a write that was
      // not on disk yet:
      //  - holding entries: something truncated a real registry under a
      //    running process, and reading it as empty is exactly the loss this
      //    class exists to prevent. Refuse.
      //  - holding nothing, `.bak` usable: a restart after that power loss.
      //    Recover the links from the backup.
      //  - holding nothing, but this directory has history (a `.bak` we could
      //    not use, or transcripts): NOT a fresh install. Reading it as empty
      //    would let the next save drop every session→SDK-session link. Refuse.
      //  - holding nothing, no history: an interrupted first write on a fresh
      //    install. Reading it as empty loses nothing.
      // Recovery from a refusing case is to delete the file — that reads as
      // ENOENT, i.e. legitimately empty.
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
    // Skip the stat cache while we are in a failed state: the point of every
    // subsequent call is to find out whether the file has become readable.
    if (this.loadError === null && sameRegistryFile(this.registryStat, stat)) {
      return;
    }
    let text: string;
    try {
      text = readFileSync(file, "utf-8");
    } catch (err) {
      // An I/O failure (EIO, EMFILE, EACCES) says nothing about the content:
      // refuse, never recover over it.
      this.onRegistryLoadFailure(err);
      return;
    }
    const parsed = parseRegistryText(text);
    if (!parsed.ok) {
      // Content that is not a registry. A process that has not had a good read
      // yet (a start after a crash) recovers from the backup; one that has
      // keeps refusing, so an operator editing the file is never overwritten
      // under them.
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
   * entries. The bad file is kept as `_sessions.json.corrupt-<ts>`, never
   * deleted. Returns false (and changes nothing) when there is no usable
   * backup, or when the lock cannot be taken — the caller then refuses as
   * before. A read-only store (the web process) never recovers: it fails
   * closed, and the daemon's next start does the recovery.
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

        // Keep the bad file under a second name, never rename it away: the
        // primary path must exist until the recovered registry replaces it. A
        // missing `_sessions.json` reads as a legitimately empty registry, so a
        // failed write (ENOSPC) or a crash between a rename and the write would
        // turn into "start empty", and the next link save would overwrite the
        // backup. A hard link costs no space; the atomic write below then swaps
        // a new inode in at the primary path and the link keeps the old one.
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
          // or refuses; drop the extra name so retries do not pile copies up.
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

  /** At start, (re)write the backup when it is missing or does not hold the
   *  registry's links — a registry from before backups existed, or a backup
   *  left behind by a write that failed in a process that has since exited.
   *  Only when the registry holds a link: metadata-only stubs have nothing to
   *  lose. A backup that differs only in stats/titles is left alone. */
  seedBackup(): void {
    try {
      if (this.loadError !== null || !this.entries.some(holdsLink)) return;
      if (this.registryBackupHoldsLinks()) return;
      // Behind from here until a backup write succeeds: if this attempt fails
      // (or cannot take the lock), the next save of any kind retries it.
      this.registryBackupStale = true;
      withFileLockSync(this.lockPath, () => {
        // Re-check under the lock, against a fresh read: the primary is always
        // written before the backup, so a fresh good primary is never older
        // than the backup and rewriting from it cannot lose a link.
        this.registryStat = null;
        this.load();
        if (this.loadError !== null || !this.entries.some(holdsLink)) return;
        if (this.registryBackupHoldsLinks()) { this.registryBackupStale = false; return; }
        this.writeRegistryBackup("seed");
      }, this.lockOptions);
    } catch (err) {
      // Runs from the constructor: never let it stop the store starting.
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
   * Record that the registry could not be read. Deliberately leaves
   * `this.entries` and `this.registryStat` alone: the last state we
   * successfully loaded is the best information we have, and resetting to `[]`
   * is exactly what the next save() would have made permanent.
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
   * Guard for a mutator that changes WHICH SDK session a key resolves to
   * (`setSdkSessionId`, `replaceSdkSessionId`, `clearSdkSessionId`,
   * `retireSdkSessionId`, `migrateSessionKey`). Throws before anything is
   * mutated in memory.
   *
   * These are hard refusals because getting them wrong is the data loss this
   * class is guarding against: a link silently rewritten from a registry we
   * could not read orphans a JSONL for good. A caller that cannot relink is
   * better off failing loudly than continuing against a link it invented.
   */
  assertLoaded(): void {
    if (this.loadError !== null) throw this.loadError;
  }

  /**
   * Guard for a bookkeeping mutator (e.g. stats, timestamps, chat titles,
   * participants, reply target). Returns false when the registry is
   * unreadable, and the caller returns without touching memory or disk.
   *
   * These must NEVER throw. They sit on the inbound and turn-completion paths
   * — `addParticipant` runs before the message is appended to the transcript,
   * `updateStats` runs after the model has already produced its answer — and
   * a throw there drops an inbound message or fails a turn that actually
   * succeeded. A permanently unreadable registry would otherwise mean every
   * message fails, which is a far worse outage than stats going stale.
   *
   * Returning false (rather than mutating and hoping) also keeps memory and
   * disk consistent: a mutation applied but not persisted is a lie that the
   * next reader would act on.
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
   * Persist a bookkeeping change without letting ANY failure escape.
   *
   * The read-failure refusal is the expected case and is reported through
   * `canWrite` (once per streak). A genuine write error — ENOSPC,
   * EROFS, EACCES on the sessions directory — is not hidden either: it is
   * logged at error level, once per streak, with the cause. But it must not
   * propagate. `updateStats` runs after the model has already answered, and
   * `addParticipant` runs before an inbound message is appended: a throw there
   * fails a turn that succeeded or drops a message over a stat line. The
   * in-memory state keeps the change; the next successful save publishes it.
   */
  saveBestEffort(op: string): void {
    try {
      this.save();
    } catch (err) {
      if (err instanceof SessionRegistryReadError) {
        this.canWrite(op);
        return;
      }
      // The change lives on in memory only — see `dirty`.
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
    // fsynced: a rename the disk never saw leaves a 0-byte file after power
    // loss, and this file holds every session→SDK-session link.
    //
    // Refuse to publish state we could not read. Loud beats silent here: the
    // alternative is writing `{version:1,sessions:[]}` over a file that still
    // holds every session→SDK-session link, which is unrecoverable and, as
    // shipped, had no log line at all.
    if (this.loadError !== null) throw this.loadError;
    const data: SessionRegistry = { version: 1, sessions: this.entries };
    // Normally a re-entry (mutate already holds it), so this costs
    // nothing; it is here so that no path can publish the registry without the
    // lock — `migrateOldFormat` saves straight out of `load`. A lock
    // that cannot be created falls through to the bare write, which then
    // reports the real reason the directory is unusable.
    let written = false;
    // Record our own write's identity so the next load() doesn't
    // re-read what we just wrote — taken INSIDE the lock, right after the
    // rename: once the lock is released (the outermost frame here, as from
    // `migrateOldFormat`) another process may publish, and a stat taken then
    // would vouch for ITS file while memory still holds ours.
    let ownStat: RegistryFileIdentity | null = null;
    try {
      withFileLockSync(this.lockPath, () => {
        written = true;
        writeJsonAtomicSync(this.path, data, { fsync: true });
        ownStat = this.statRegistry();
      }, this.lockOptions);
    } catch (err) {
      // Past the lock: the write itself failed, and that is the caller's news.
      if (written) throw err;
      // A live holder is a refusal, not a reason to publish anyway.
      if (err instanceof FileLockTimeoutError) throw err;
      // No exclusion: nothing guarantees the file is still ours by the time
      // we stat it, so do not cache an identity — the next load re-reads.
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

  /** Migrate from the old simple key→value format */
  private migrateOldFormat(): void {
    const oldFile = join(this.dir, "_sdk_sessions.json");
    if (!existsSync(oldFile)) return;

    // Idempotent, because a failed save leaves the migrated entries in memory
    // (whichever save succeeds first publishes them) and the next load comes
    // back here. A link is a duplicate when the registry already has an entry
    // for the key with that id (active or not: a retired one stays retired) or
    // any active entry for the key (one active entry per key).
    //
    // The old file is unlinked only after a save of this path succeeded. If a
    // later mutation's save published the entries instead, `_sessions.json`
    // exists and this is never called again, so the old file stays behind.
    // The store never reads it again, but the archive image strip
    // (archive-image-strip.ts: the daily sweep and `tomo sessions
    // strip-images`) refuses to run while it exists. That is safe, and
    // deleting the file by hand ends it.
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
