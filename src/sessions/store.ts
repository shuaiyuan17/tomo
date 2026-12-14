import { mkdirSync, appendFileSync, readFileSync, writeFileSync, existsSync, unlinkSync, renameSync, statSync, readdirSync, openSync, closeSync, linkSync, copyFileSync, type BigIntStats } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import type { OwedHandoff, ParkedLink, Session, SessionMessage, SessionEntry, SessionLink, SessionRegistry, SessionStats, ReplyTarget, UsageBaseline, UsageDelta } from "./types.js";
import { isDmSessionKey } from "./keys.js";
import { isRecord } from "../is-record.js";
import { log } from "../logger.js";
import {
  parseJsonl, readJsonlTailSync, readFirstJsonlRecordSync, iterateJsonlBackwardsSync,
  isRawJsonlLine, reportRawJsonlLines, serializeJsonlRecord, type RawJsonlLine,
} from "../jsonl.js";
import { writeJsonAtomicSync, isEnoent } from "../fs-utils.js";
import { FileLockTimeoutError, isFileLockHeldSync, withFileLockSync, type FileLockOptions } from "../file-lock.js";
import { watchBus } from "../watch/bus.js";
import { clip, TRANSCRIPT_TEXT_LIMIT } from "../watch/protocol.js";
import {
  legacyTranscriptFileStem, transcriptFileStem,
  LEGACY_SIDECAR_REMAINDER_RE, LEGACY_SIDECAR_NAME_RE, AMBIGUOUS_REMAINDER_RE,
  ARCHIVE_MONTH_RE, familyMonths, fileTimestamp,
} from "./transcript-names.js";
import {
  monthOf, monthNow, isAfterMessage, acquireRotationLock, sameInode, readCompleteLinesFromFd,
  spliceAppendsSince, type RotationLock,
} from "./transcript-rotation.js";
import { PendingNotesStore } from "./pending-notes-store.js";
import { LegacyStemLedger } from "./legacy-stem-ledger.js";
import { LegacyTranscriptMigration, type LegacyTranscriptHost } from "./legacy-transcripts.js";
import { defaultRuntimePaths } from "../runtime-paths.js";
import { DEFAULT_RUNTIME, SESSION_RUNTIMES, type RuntimeId } from "../runtime/ids.js";
import { usableSeq, usableTimestamp, sortByRecordTime } from "./transcript-order.js";
import * as transcriptSearch from "./transcript-search.js";
import type { RecallScanBudget, TranscriptRecall } from "./transcript-search.js";
import {
  claudeSessionId, claudeSessionIdsOf, entryRuntime, hasParkedLinks, holdsUnrunnableLink, owedHandoffOf, parkedLink, startSeqOf, renameIfPresent, setEntryRuntime, stubMetadata, sameFileOnDisk, unlinkIfPresent, warnOnce,
  type TranscriptReadFile,
} from "./store-support.js";

const UNLINKED_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

/**
 * Registry critical sections are a read, an in-memory edit and an atomic write
 * — sub-millisecond. Two seconds is already far beyond any honest contention;
 * past that the holder is wedged, and waiting longer just blocks an inbound
 * message. A lock still held after 30s whose owner cannot be proven alive is
 * reclaimed (see src/file-lock.ts).
 */
const REGISTRY_LOCK_OPTIONS: FileLockOptions = { timeoutMs: 2_000 };

/**
 * The legacy-stem ledger critical section is a read, a set union and an atomic
 * write of a file with one line per session key — the registry's own profile,
 * so the registry's budget.
 */
const LEGACY_STEM_LEDGER_LOCK_OPTIONS: FileLockOptions = { timeoutMs: 2_000 };

// Floor for the in-memory transcript tail: enough to cover historyLimit user
// turns with generous margin (a turn is typically 2-3 messages) while keeping
// months of history out of daemon memory.
const TRANSCRIPT_TAIL_MIN = 200;
// Rotate the active transcript once it outgrows this; prior months move to
// _archive_<key>_<YYYY-MM>.jsonl siblings.
const TRANSCRIPT_ROTATE_BYTES = 2 * 1024 * 1024;

/** Get the full path to an SDK session JSONL file */
export function getSdkSessionPath(
  sessionId: string,
  sdkSessionsDir: string,
): string {
  return join(sdkSessionsDir, `${sessionId}.jsonl`);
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
function holdsLink(e: SessionEntry): boolean {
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

export { RECALL_SCAN_BUDGET, type RecallScanBudget, type TranscriptRecall, type TranscriptRecallHit } from "./transcript-search.js";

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

export { legacyTranscriptFileStem, transcriptFileStem } from "./transcript-names.js";

export class SessionStore {
  private readonly readOnly: boolean;
  /** Pending prompt notes, in Tomo's database (see PendingNotesStore). */
  private readonly pendingNotes: PendingNotesStore;
  private readonly sessions = new Map<string, Session>();
  private registry: SessionEntry[] = [];
  /**
   * Set when the last load failed. While it is set the in-memory registry is
   * the last good state (or the empty initial one, if we have never had a good
   * read) and MUST NOT be written back: every mutator is loadRegistry() then
   * saveRegistry(), so persisting here is what turned one unreadable instant
   * into a permanently empty registry — every session→SDK-session link gone,
   * every JSONL orphaned beyond the reach of cleanupExpired. Cleared by the
   * next successful load.
   */
  private registryLoadError: SessionRegistryReadError | null = null;
  /** The failure is logged once per failure streak, not once per mutator. */
  private registryLoadErrorLogged = false;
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
   * `mutateRegistry` normally does is suppressed: it would discard the very
   * change we are holding for the next attempt. Cleared by the next successful
   * save, which is what publishes it.
   */
  private registryDirty = false;
  // Identity of the registry file as of the last read/write. loadRegistry() is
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
  /** Keys already warned about for a link on a runtime this build does not know. */
  private readonly foreignRuntimeWarned = new Set<string>();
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
  private dir: string;
  private sdkSessionsDir: string;
  private tailLimit: number;
  private rotateBytes: number;
  // Month for which rotation already ran and found nothing to roll — skip
  // re-reading an all-current-month file until the month turns over.
  private rotateSkipMonth = new Map<string, string>();
  /**
   * The move primitive the migration uses, once the FILESYSTEM has answered
   * whether it can hard-link a transcript (see `moveWithoutClobber`). Null until
   * then; `carryModeLogged` is only about saying it once.
   */
  private carryMode: "link" | "rename" | null = null;
  private carryModeLogged: "link" | "rename" | null = null;
  /**
   * Messages loaded from a READ-ONLY LEGACY SIDECAR.
   *
   * They sit in `session.messages` so the model and `searchTranscript` see that
   * history, but they are a different seq run that no writer will ever touch
   * again — so `getLastSeq` must skip them, or the next append continues from a
   * number that has nothing to do with the active file. Identity-keyed rather
   * than a flag on the record: nothing about a sidecar may change the bytes
   * that would be written back for it, and nothing is written back for it.
   */
  private sidecarMessages = new WeakSet<SessionMessage>();
  private readonly registryLockOptions: FileLockOptions;
  /** The legacy transcript filename migration (legacy-transcripts.ts). */
  private readonly legacyTranscripts: LegacyTranscriptMigration;
  private readonly ledger: LegacyStemLedger;

  constructor(
    dir: string,
    historyLimit: number,
    sdkSessionsDir: string,
    opts?: {
      tailMessages?: number;
      rotateBytes?: number;
      readOnly?: boolean;
      /** False for a command that only looks: expired sessions are left for
       *  the daemon to delete. Unlike `readOnly`, an old or damaged registry
       *  is still migrated or recovered, so the command sees every session. */
      cleanup?: boolean;
      /** Tomo's database (pending notes live there). Defaults to `RuntimePaths.dbPath`. */
      dbPath?: string;
      /** The daemon's store: imports the old pending notes file and copies a
       *  damaged database aside (see PendingNotesStore). Off for every other process. */
      dbMaintenance?: boolean;
      /**
       * How long to wait for each cross-process lock before giving up. The
       * defaults are the constants above; tests that hold a lock on purpose
       * shorten them so a refusal does not cost seconds of wall time.
       */
      lockTimeoutMs?: { registry?: number; transcript?: number; ledger?: number };
    },
  ) {
    if (!sdkSessionsDir) {
      throw new Error("SessionStore requires an explicit SDK sessions directory");
    }
    this.dir = dir;
    this.readOnly = opts?.readOnly === true;
    this.sdkSessionsDir = sdkSessionsDir;
    this.pendingNotes = new PendingNotesStore(dir, opts?.dbPath ?? defaultRuntimePaths.dbPath, {
      readOnly: this.readOnly,
      maintenance: opts?.dbMaintenance === true,
      move: (from, to) => this.moveWithoutClobber(from, to),
    });
    this.tailLimit = opts?.tailMessages ?? Math.max(TRANSCRIPT_TAIL_MIN, historyLimit * 10);
    this.rotateBytes = opts?.rotateBytes ?? TRANSCRIPT_ROTATE_BYTES;
    const timeouts = opts?.lockTimeoutMs;
    this.registryLockOptions = timeouts?.registry === undefined ? REGISTRY_LOCK_OPTIONS : { timeoutMs: timeouts.registry };
    this.ledger = new LegacyStemLedger({
      dir,
      readOnly: this.readOnly,
      lockOptions: timeouts?.ledger === undefined ? LEGACY_STEM_LEDGER_LOCK_OPTIONS : { timeoutMs: timeouts.ledger },
    });
    this.legacyTranscripts = new LegacyTranscriptMigration(this.legacyTranscriptHost(), timeouts?.transcript);
    if (!this.readOnly) mkdirSync(dir, { recursive: true });
    this.loadRegistry();
    if (!this.readOnly) {
      this.seedRegistryBackup();
      if (opts?.cleanup !== false) this.cleanupExpired();
    }
  }

  /** Fresh metadata for read services, without cleanup, migration, or writes. */
  static readSnapshot(dir: string, sdkSessionsDir: string): SessionEntry[] {
    const store = new SessionStore(dir, 20, sdkSessionsDir, { readOnly: true });
    store.assertRegistryLoaded();
    return store.registry.filter((entry) => entry.unlinkedAt === null);
  }

  /** Where the registry lives under a sessions directory (for stat-keyed callers). */
  static registryFile(dir: string): string {
    return join(dir, "_sessions.json");
  }

  /** Shared ownership/read-set rules for off-thread history readers. Paths
   * stay internal; they must never be accepted from an HTTP request. */
  static readHistoryFiles(dir: string, sdkSessionsDir: string, key: string): string[] {
    const store = new SessionStore(dir, 20, sdkSessionsDir, { readOnly: true });
    store.assertRegistryLoaded();
    const legacy = legacyTranscriptFileStem(key);
    const stem = transcriptFileStem(key);
    const ownership = store.legacyTranscripts.probeLegacyStemOwnership(key, legacy);
    if (ownership.kind === "unknown") throw new Error("History ownership unavailable");
    if (legacy === stem && ownership.kind === "shared" && store.quarantinedNamesFor(stem).length === 0) {
      throw new Error("History ownership ambiguous");
    }
    const files = store.transcriptReadSet(key).files.map((file) => file.path);
    // A read never migrates the old files. Sole-owner legacy families remain
    // readable while the daemon has not yet touched this key.
    if (legacy !== stem && ownership.kind === "sole") {
      files.push(...store.readSetForStem(legacy).files.map((file) => file.path));
    }
    return [...new Set(files)];
  }

  /** Get or create a session, loading only the transcript tail from disk on
   *  first access. Older messages stay on disk (see searchTranscript). */
  get(key: string): Session {
    if (this.readOnly) throw new Error("Use readSnapshot/readHistoryFiles for read-only access");
    // BEFORE the cache lookup, not after. A migration can move the bytes behind
    // this key's transcript (the active file arrives under a new name, or an
    // older file appears beside it as a read-only sidecar) and it drops the
    // cached session when it does, so running it first is what makes the reload
    // below pick the new content up. Reaching it only through `safeKey` would
    // instead let it fire midway through `append`, after the message's seq had
    // been derived from the stale tail. Memoized per key, so for a settled key
    // this is a `Set.has`.
    //
    // AND ITS ANSWER IS USED. A `false` means "we do not yet know which files
    // are this key's", and for one shape of that — a key whose own active
    // filename is KNOWN to hold another key's history too, whose quarantine
    // could not be completed (the ledger write failed, the transcript lock was
    // held) — loading the file anyway serves one person's history to another,
    // which is the whole defect this scheme exists to close. Such a key gets an
    // EMPTY session until the quarantine lands; every other deferral keeps
    // serving what is on disk, because there the alternative is losing sight of
    // the key's own messages.
    const settled = this.legacyTranscripts.ensureTranscriptMigrated(key);
    if (!settled) {
      if (this.legacyTranscripts.servesMixedTranscript(key)) return this.legacyTranscripts.withheldSession(key);
      warnOnce(this.legacyTranscripts.transcriptDeferredServeWarned, key, () => log.warn(
        { key },
        "Serving this session from the files it names while its legacy transcript migration is deferred: the "
        + "ownership sources could not be read, and the alternative — withholding the history — loses sight of "
        + "messages that are almost certainly this key's own. Retried on the next message",
      ));
    }

    let session = this.sessions.get(key);
    if (session) return session;

    this.maybeRotateTranscript(key);
    const messages = this.loadTranscript(key);
    session = {
      key,
      messages,
      createdAt: this.transcriptCreatedAt(key) ?? (messages.length > 0 ? messages[0].timestamp : Date.now()),
      updatedAt: messages.length > 0 ? messages[messages.length - 1].timestamp : Date.now(),
    };
    this.sessions.set(key, session);
    return session;
  }

  /** Append a message to the session and persist to disk */
  append(key: string, message: SessionMessage): void {
    if (this.readOnly) throw new Error("Read-only session store");
    const session = this.get(key);

    // Auto-assign seq number if not present
    if (message.seq == null) {
      const lastSeq = this.getLastSeq(session);
      message.seq = lastSeq + 1;
    }

    session.messages.push(message);
    session.updatedAt = message.timestamp;

    const file = this.transcriptPath(key);
    appendFileSync(file, JSON.stringify(message) + "\n");

    // Every transcript write — user inbound (any ingress path) and assistant
    // outbound (turns, proactive sends) — funnels through here, making this
    // the single observability choke point for the watch feed.
    if (message.role === "user" || message.role === "assistant") {
      watchBus.publish({
        type: "transcript",
        ts: message.timestamp,
        sessionKey: key,
        role: message.role,
        channel: message.channel,
        ...(message.senderName ? { sender: message.senderName } : {}),
        text: clip(message.content, TRANSCRIPT_TEXT_LIMIT),
      });
    }

    // Long-running daemon: keep the in-memory cache bounded to the tail and
    // take the (amortized) chance to roll old months out of the active file.
    if (session.messages.length > this.tailLimit * 2) {
      session.messages.splice(0, session.messages.length - this.tailLimit);
      this.maybeRotateTranscript(key);
    }
  }

  /** Search the transcript by text query; see `searchTranscript` in transcript-search.ts. */
  searchTranscript(key: string, opts: {
    query?: string;
    fromSeq?: number;
    toSeq?: number;
    fromTime?: number;
    toTime?: number;
    limit?: number;
  }): SessionMessage[] {
    return transcriptSearch.searchTranscript(this.transcriptSource(), key, opts);
  }

  /** The records with seq in [fromSeq, toSeq], and whether all of the transcript could be read; see `readTranscriptSeqRange` in transcript-search.ts. */
  readTranscriptRange(key: string, fromSeq: number, toSeq: number, limit: number): transcriptSearch.TranscriptSeqRange {
    return transcriptSearch.readTranscriptSeqRange(this.transcriptSource(), key, fromSeq, toSeq, limit);
  }

  /** Scored search of the transcript (`recall_conversation`); see `recallTranscript` in transcript-search.ts. */
  recallTranscript(key: string, opts: {
    queries: readonly string[];
    fromTime?: number;
    toTime?: number;
    limit?: number;
    budget?: Partial<RecallScanBudget>;
  }): TranscriptRecall {
    return transcriptSearch.recallTranscript(this.transcriptSource(), key, opts);
  }

  /** Search archive files (compacted SDK events) for a given session ID */
  searchArchive(sdkSessionId: string, opts: {
    query?: string;
    limit?: number;
  }): SessionMessage[] {
    return transcriptSearch.searchArchive(this.dir, sdkSessionId, opts);
  }

  /** What transcript-search.ts reads through. */
  private transcriptSource(): transcriptSearch.TranscriptSource {
    return {
      readSet: (key) => this.transcriptReadSet(key),
      withheld: (key) => this.legacyTranscripts.withholdsTranscript(key),
    };
  }

  /** Get the highest seq number in a session */
  private getLastSeq(session: Session): number {
    // THE MAX OVER THE TAIL, not the last one in it. Normally identical — seq
    // is handed out monotonically — but a hand-edited or hand-repaired
    // transcript can hold a stretch of records whose seq is out of order, and
    // taking the newest record's value there hands the SAME seq out twice.
    // Rotation treats a seq it has already archived as "already archived" and
    // drops the record, so a reused seq is data loss, not cosmetics.
    //
    // SIDECARS ARE NOT PART OF THIS SEQUENCE. A read-only legacy sidecar is
    // loaded into the tail so history is visible, but it is a separate run that
    // no writer touches again, and seq only has to be unique inside the active
    // file and its rotation family. Continuing from a sidecar would skip a
    // stretch of numbers for nothing — and, worse, would make the number handed
    // out depend on a file the rotation dedupe cannot see.
    let max: number | null = null;
    for (let i = session.messages.length - 1; i >= 0; i--) {
      const msg = session.messages[i];
      if (this.sidecarMessages.has(msg)) continue;
      const seq = usableSeq(msg);
      if (seq !== null && (max === null || seq > max)) max = seq;
    }
    if (max !== null) return max;
    // No seq in the tail — rotation may have moved every active message into
    // monthly archives (e.g. a session idle across a month boundary).
    // Continue the sequence from the newest archived record so seq stays
    // monotonic across the whole transcript history. MAX OVER THE NEWEST
    // ARCHIVE, for the same reason as the tail above and with the same
    // `usableSeq` strictness: a `seq: "12"` read straight off the record used
    // to seed the next append with a string, and `"12" + 1` is `"121"`.
    for (const file of this.listTranscriptArchives(session.key)) {
      let archiveMax: number | null = null;
      for (const record of iterateJsonlBackwardsSync<SessionMessage>(file)) {
        const seq = usableSeq(record);
        if (seq !== null && (archiveMax === null || seq > archiveMax)) archiveMax = seq;
      }
      if (archiveMax !== null) return archiveMax;
    }
    return 0;
  }

  /** Load prompt notes that must survive daemon restarts until the session's
   *  next turn drains them (see PendingNotesStore). Returns a fresh copy. */
  getPendingNotes(key: string): string[] {
    return this.pendingNotes.get(key);
  }

  /** Replace the durable prompt-note queue for one session, in one
   *  transaction. An empty list removes the session's notes. */
  setPendingNotes(key: string, notes: string[]): void {
    this.pendingNotes.set(key, notes);
  }

  /** {@link setPendingNotes} with `also` in the same database transaction (see PendingNotesStore.setWith). */
  setPendingNotesWith(key: string, notes: string[], also: () => void): void {
    this.pendingNotes.setWith(key, notes, also);
  }

  // --- SDK Session Registry ---

  /**
   * The active CLAUDE session id for a channel key. Its callers open the
   * Claude SDK's files under this id, so a key linked on another runtime
   * answers undefined here; `getSessionLink` is the question "which session,
   * on which runtime", and `hasSessionLink` is "is there a conversation".
   */
  getSdkSessionId(key: string): string | undefined {
    // Re-read from disk to pick up external changes (e.g. `tomo sessions clear`)
    this.loadRegistry();
    this.noteStaleRead("getSdkSessionId");
    const entry = this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null);
    return entry && this.resumable(entry) ? claudeSessionId(entry) || undefined : undefined;
  }

  /** The session a key resumes and the runtime it belongs to; undefined when
   *  the key has no link, or one on a runtime this build does not know. */
  getSessionLink(key: string): SessionLink | undefined {
    this.loadRegistry();
    this.noteStaleRead("getSessionLink");
    const entry = this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null);
    if (!entry || !this.resumable(entry) || !entry.sdkSessionId) return undefined;
    return { runtime: entryRuntime(entry)!, id: entry.sdkSessionId };
  }

  /**
   * The session of `runtime` the key holds: its active link when that is on
   * `runtime`, else the one set aside for it (`parked`). For whoever is about
   * to open a session on `runtime` and asks what to resume.
   */
  sessionIdOn(key: string, runtime: RuntimeId): string | undefined {
    const link = this.getSessionLink(key);
    if (link?.runtime === runtime) return link.id;
    const entry = this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null);
    return entry && this.resumable(entry) ? parkedLink(entry, runtime)?.id : undefined;
  }

  /** The last transcript seq the session of `runtime` set aside on the key had seen, when one is set aside. */
  parkedSeenSeq(key: string, runtime: RuntimeId): number | undefined {
    this.loadRegistry();
    const entry = this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null);
    return entry && this.resumable(entry) ? parkedLink(entry, runtime)?.seenSeq : undefined;
  }

  /** The hand-off the key's active entry records as owed (`SessionEntry.handoff`), if any. */
  owedHandoff(key: string): OwedHandoff | undefined {
    this.loadRegistry();
    const entry = this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null);
    return entry ? owedHandoffOf(entry) : undefined;
  }

  /**
   * The owed hand-off was told: remove it, if the entry still records this
   * one (a later switch may have replaced it). Nothing is written otherwise.
   * Bookkeeping: a save that fails keeps it in memory for the next save, and
   * at worst the hand-off is told once more.
   */
  settleHandoff(key: string, told: OwedHandoff): void {
    this.mutateRegistry("settleHandoff", "bookkeeping", () => {
      const entry = this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null);
      const owed = entry && owedHandoffOf(entry);
      if (!owed || owed.runtime !== told.runtime || owed.sinceSeq !== told.sinceSeq || owed.untilSeq !== told.untilSeq) return;
      delete entry.handoff;
      this.saveRegistry();
    });
  }

  /**
   * The input of the turn the switch was made for reached the session
   * switched to: the owed hand-off leaves those records out (`skip`), if the
   * entry still records this one. Nothing is written otherwise.
   * Bookkeeping, like `settleHandoff`.
   */
  skipHandoffInput(key: string, owed: OwedHandoff, skip: readonly number[]): void {
    this.mutateRegistry("skipHandoffInput", "bookkeeping", () => {
      const entry = this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null);
      const now = entry && owedHandoffOf(entry);
      if (!now || now.runtime !== owed.runtime || now.sinceSeq !== owed.sinceSeq || now.untilSeq !== owed.untilSeq) return;
      entry.handoff = { ...now, skip: [...new Set([...(now.skip ?? []), ...skip])] };
      this.saveRegistry();
    });
  }

  /**
   * The last transcript seq before the key's current conversation began
   * (`SessionEntry.startSeq`, written at `/new`), or undefined when none is
   * on record: the latest on any of the key's entries, retired ones included
   * (a link cleared by something else than /new leaves the key with no
   * active entry until the next one, which carries it on). Read only.
   */
  conversationStartSeq(key: string): number | undefined {
    this.loadRegistry();
    return this.latestStartSeq(key);
  }

  /** The highest `startSeq` on any of the key's entries, retired ones included: the latest `/new`, as seq only grows. */
  private latestStartSeq(key: string): number | undefined {
    let latest: number | undefined;
    for (const e of this.registry) {
      const seq = e.channelKey === key ? startSeqOf(e) : undefined;
      if (seq !== undefined && (latest === undefined || seq > latest)) latest = seq;
    }
    return latest;
  }

  /** A new active entry for `key` carries the key's `startSeq` on: see SessionEntry.startSeq. Nothing for a key that has none. */
  private carryStartSeq(entry: SessionEntry, key: string): void {
    const seq = this.latestStartSeq(key);
    if (seq !== undefined) entry.startSeq = seq;
  }

  /**
   * `/new` with the OpenCode runtime on: record where the new conversation
   * begins in the transcript (`SessionEntry.startSeq`, the last seq now), on
   * the key's active entry, a metadata-only stub when `/new` left none. A
   * seq, not a time: the transcript's own order, untouched by clocks or by
   * which entries expire. Bookkeeping: a save that fails is logged, and a
   * first switch then falls back to the start recorded before.
   */
  markConversationStart(key: string): void {
    const seq = this.getLastSeq(this.get(key));
    this.mutateRegistry("markConversationStart", "bookkeeping", () => {
      const entry = this.ensureActiveEntry(key);
      if (entry.startSeq === seq) return;
      entry.startSeq = seq;
      this.saveRegistryBestEffort("markConversationStart");
    });
  }

  /**
   * Whether the key has a conversation the next turn resumes: a link on a
   * runtime this build opens sessions on (SESSION_RUNTIMES). A link on a
   * runtime it only knows by name (written by a later build) is not one: the
   * next turn starts a new session, and everyone who asks "is there a
   * conversation" has to agree with that.
   */
  hasSessionLink(key: string): boolean {
    const link = this.getSessionLink(key);
    return link !== undefined && SESSION_RUNTIMES.includes(link.runtime);
  }

  /**
   * Whether this build may use the entry's session id. False for a link on a
   * runtime it does not know (a newer build wrote it): the id is not a session
   * of ours, so the key reads as unlinked and a turn starts fresh. The entry
   * itself is left as it is. Warned once per key.
   */
  private resumable(entry: SessionEntry): boolean {
    if (entryRuntime(entry) !== undefined) return true;
    warnOnce(this.foreignRuntimeWarned, entry.channelKey, () => log.warn(
      { key: entry.channelKey, runtime: entry.runtime as unknown },
      "Session is linked on a runtime this build does not know; not resuming it (the registry entry is kept)",
    ));
    return false;
  }

  /**
   * The usage baseline recorded for the SDK session `key` currently links to,
   * or undefined when there is none (never recorded, reset, or recorded for a
   * different SDK session id).
   */
  getUsageBaseline(key: string): UsageBaseline | undefined {
    this.loadRegistry();
    this.noteStaleRead("getUsageBaseline");
    const entry = this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null);
    const baseline = entry?.usageBaseline;
    if (!entry?.sdkSessionId || !baseline || baseline.sdkSessionId !== entry.sdkSessionId) return undefined;
    return this.resumable(entry) ? baseline : undefined;
  }

  /** Get the active registry entry for a channel key */
  getEntry(key: string): SessionEntry | undefined {
    this.loadRegistry();
    this.noteStaleRead("getEntry");
    return this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null);
  }

  /** Link a new runtime session to a channel key. `runtime` is the runtime
   *  `sessionId` belongs to; it replaces the one of any link it supersedes. */
  setSdkSessionId(key: string, sessionId: string, replaces?: string, runtime: RuntimeId = DEFAULT_RUNTIME): void {
    // Link change: mutateRegistry refuses (throws) before anything is mutated
    // in memory, both for an unreadable file and for a lock we could not take.
    this.mutateRegistry("setSdkSessionId", "link", () => {
      // The key's entry was linked to `replaces` before its first turn ran
      // (an id chosen for a new conversation) and the SDK ran it under another
      // id: the same conversation, so the entry is corrected in place and
      // keeps its title, participants and stats.
      const early = replaces !== undefined
        ? this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null && e.sdkSessionId === replaces)
        : undefined;
      if (early) {
        early.sdkSessionId = sessionId;
        setEntryRuntime(early, runtime);
        early.usageBaseline = this.takeLinkBaseline(key, sessionId);
        early.lastActiveAt = Date.now();
        this.saveRegistry();
        return;
      }
      // A metadata-only stub (created by setChatTitle/addParticipant before any
      // SDK session existed — e.g. a freshly summoned group) is upgraded in
      // place so its title/participants survive the first real session.
      const stub = this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null && !e.sdkSessionId);
      if (stub) {
        stub.sdkSessionId = sessionId;
        setEntryRuntime(stub, runtime);
        // A new SDK session starts its cumulative totals from zero — which is
        // exactly what its baseline says until a usage-ledger row lands.
        stub.usageBaseline = this.takeLinkBaseline(key, sessionId);
        stub.lastActiveAt = Date.now();
        this.saveRegistry();
        return;
      }

      // The same runtime's conversation under a new id, on a key that has
      // links parked for other runtimes: they stay with the key, not with the
      // retired id. Retiring and relinking are ONE write here: with the two
      // saves of the path below, a crash in between would leave the parked
      // links on the retired entry, where no switch finds them.
      const superseded = this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null && e.sdkSessionId);
      if (superseded && hasParkedLinks(superseded) && entryRuntime(superseded) === runtime) {
        const now = Date.now();
        const relinked: SessionEntry = {
          sdkSessionId: sessionId,
          channelKey: key,
          createdAt: now,
          lastActiveAt: now,
          unlinkedAt: null,
          expiresAt: null,
          usageBaseline: this.takeLinkBaseline(key, sessionId),
          stats: emptyStats(),
          parked: superseded.parked,
          // The new id has not seen the hand-off either.
          ...(superseded.handoff ? { handoff: superseded.handoff } : {}),
        };
        // The same conversation goes on: so does where it began.
        this.carryStartSeq(relinked, key);
        setEntryRuntime(relinked, runtime);
        const retired: SessionEntry = { ...superseded, unlinkedAt: now, expiresAt: now + UNLINKED_TTL_MS };
        delete retired.parked;
        delete retired.handoff;
        delete retired.usageBaseline;
        this.saveRegistryAs([...this.registry.map((e) => e === superseded ? retired : e), relinked]);
        log.info(
          { key, sessionId: retired.sdkSessionId, expiresAt: new Date(now + UNLINKED_TTL_MS).toISOString() },
          "Session unlinked, will be deleted in 30 days",
        );
        return;
      }

      // Unlink any existing session for this key. Nested inside our lock (which
      // is re-entrant within one process) and nothing of ours is mutated yet,
      // so its own save publishes a consistent state for us to build on.
      this.clearSdkSessionId(key);

      const now = Date.now();
      const linked: SessionEntry = {
        sdkSessionId: sessionId,
        channelKey: key,
        createdAt: now,
        lastActiveAt: now,
        unlinkedAt: null,
        expiresAt: null,
        usageBaseline: this.takeLinkBaseline(key, sessionId),
        stats: emptyStats(),
      };
      setEntryRuntime(linked, runtime);
      // From the entry just retired: a replaced link is not a new conversation (only /new marks one).
      this.carryStartSeq(linked, key);
      this.registry.push(linked);
      this.saveRegistry();
    });
  }

  /** Atomically publish a rewind, retaining routing metadata and the old SDK file. */
  replaceSdkSessionId(key: string, expectedId: string, replacementId?: string, runtime: RuntimeId = DEFAULT_RUNTIME): void {
    this.mutateRegistry("replaceSdkSessionId", "link", () => {
      const entry = this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null);
      if (!entry || entry.sdkSessionId !== expectedId) throw new Error("Session changed during rewind. Try again.");
      const now = Date.now();
      const replacement: SessionEntry = {
        ...structuredClone(entry),
        sdkSessionId: replacementId ?? "",
        createdAt: now,
        lastActiveAt: now,
        stats: emptyStats(),
      };
      delete replacement.usageBaseline;
      // The retired copy keeps the runtime its id belongs to. A replacement
      // with no id is a stub, which carries no runtime.
      setEntryRuntime(replacement, replacementId ? runtime : DEFAULT_RUNTIME);
      const retired = { ...entry, unlinkedAt: now, expiresAt: now + UNLINKED_TTL_MS };
      delete retired.usageBaseline;
      // Parked links go on with the key (the clone above holds them).
      delete retired.parked;
      const previous = this.registry;
      this.registry = [...previous.map((e) => e === entry ? retired : e), replacement];
      try {
        this.saveRegistry();
      } catch (err) {
        this.registry = previous;
        throw err;
      }
    });
  }

  /**
   * Move a key's conversation onto runtime `to`, keeping what it leaves: the
   * active link is parked (with `seenSeq`, the last transcript seq its session
   * has seen, and its usage baseline) and the link parked for `to` becomes the
   * active one. With none parked for `to` the entry is left as a stub, which
   * the new runtime's first `setSdkSessionId` fills in place. Title,
   * participants, reply target and stats stay on the entry either way: it is
   * the same conversation.
   *
   * Returns the link now active for `to` (and the seq its session had seen
   * when it was parked), or `id: undefined` when nothing is linked for `to`
   * and the caller's `setSdkSessionId` has to do it. Nothing is written when
   * nothing moves: no entry, already on `to`, or an entry linked on a runtime
   * this build does not know (kept as it is; the key reads as unlinked, as
   * everywhere else).
   *
   * `startId`: the id of the session `to` starts on, when the caller already
   * has one. Used only when the key has an entry with nothing parked for
   * `to`: it is linked in the same write, so the entry is never a stub
   * holding a parked link. Pass it when you can:
   * a build from before parked links takes such a stub for an empty one and
   * links a new session over it (see below).
   *
   * An active link found beside a parked one of its OWN runtime is that older
   * build's doing. The active one is the conversation the key ran on last, so
   * it is the one parked; the other is retired like any replaced link (its
   * own unlinked entry, 30 days), never dropped: its file must still expire.
   *
   * A caller that links a session of another runtime without calling this
   * first gets `setSdkSessionId`'s usual replacement: the old link retired
   * with its entry, not parked.
   *
   * `handoff`: what the session of `to` is owed (`SessionEntry.handoff`),
   * recorded in the same write when this is a switch: the active link was
   * another runtime's, or there was none and `to`'s comes back from where it
   * was set aside. Any hand-off recorded before is removed by every move,
   * with or without one, so it always names the runtime now active.
   */
  switchRuntimeLink(key: string, to: RuntimeId, seenSeq: number, startId?: string, handoff?: { sinceSeq: number; untilSeq: number; skip?: readonly number[] }): { runtime: RuntimeId; id: string | undefined; seenSeq: number | undefined } {
    return this.mutateRegistry("switchRuntimeLink", "link", () => {
      const fresh = { runtime: to, id: undefined, seenSeq: undefined };
      const entry = this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null);
      if (!entry) return fresh;
      const from = entryRuntime(entry);
      if (from === undefined) return fresh;
      const activeId = entry.sdkSessionId;
      if (activeId && from === to) return { runtime: to, id: activeId, seenSeq: undefined };
      const target = parkedLink(entry, to);
      if (!activeId && !target && !startId) return fresh;

      // Slots of runtimes this build does not know are carried as they are.
      const parked: Record<string, ParkedLink> = hasParkedLinks(entry) ? { ...(entry.parked as Record<string, ParkedLink>) } : {};
      const added: SessionEntry[] = [];
      if (activeId) {
        const replaced = parkedLink(entry, from);
        if (replaced && replaced.id !== activeId) {
          const now = Date.now();
          const retired: SessionEntry = {
            sdkSessionId: replaced.id, channelKey: key, createdAt: now, lastActiveAt: now,
            unlinkedAt: now, expiresAt: now + UNLINKED_TTL_MS, stats: emptyStats(),
          };
          setEntryRuntime(retired, from);
          added.push(retired);
          log.warn({ key, runtime: from, retired: replaced.id, parked: activeId }, "Two sessions of one runtime on a key (an older build linked over a parked one); the parked one is retired");
        }
        const baseline = entry.usageBaseline;
        parked[from] = { id: activeId, seenSeq, ...(baseline && baseline.sdkSessionId === activeId ? { usageBaseline: baseline } : {}) };
      }
      delete parked[to];
      const nextId = target?.id ?? startId ?? "";
      // A copy, swapped in whole: see saveRegistryAs.
      const moved: SessionEntry = { ...entry, sdkSessionId: nextId };
      // A stub carries no runtime (see SessionEntry.runtime).
      setEntryRuntime(moved, nextId ? to : DEFAULT_RUNTIME);
      if (target?.usageBaseline) moved.usageBaseline = target.usageBaseline;
      else if (nextId && !target) moved.usageBaseline = this.takeLinkBaseline(key, nextId);
      else delete moved.usageBaseline;
      if (Object.keys(parked).length > 0) moved.parked = parked;
      else delete moved.parked;
      const switching = activeId ? from !== to : target !== undefined;
      if (handoff && switching) {
        moved.handoff = {
          runtime: to, sinceSeq: handoff.sinceSeq, untilSeq: handoff.untilSeq,
          ...(handoff.skip && handoff.skip.length > 0 ? { skip: [...handoff.skip] } : {}),
          at: Date.now(),
        };
      }
      else delete moved.handoff;
      this.saveRegistryAs([...this.registry.map((e) => e === entry ? moved : e), ...added]);
      log.info({ key, from, to, parkedId: activeId || undefined, resumedId: target?.id, startedId: target ? undefined : startId }, "Session moved to another runtime");
      return { runtime: to, id: nextId || undefined, seenSeq: target?.seenSeq };
    })!;
  }

  /**
   * Save `next` as the registry, or leave memory as it was. For a link change
   * built as a new list: when its save fails the caller is told so, and the
   * change must not stay in memory, where a later save would publish it.
   * (`mutateRegistry` drops a failed link change by re-reading, but not while
   * an unsaved bookkeeping change is being held for the next save.)
   */
  private saveRegistryAs(next: SessionEntry[]): void {
    const previous = this.registry;
    this.registry = next;
    try {
      this.saveRegistry();
    } catch (err) {
      this.registry = previous;
      throw err;
    }
  }

  /**
   * Add usage to the session's cost and token totals: every usage-ledger row
   * of the session as it lands (agent.ts recordUsage — so the totals follow
   * the ledger, every result counted, none twice), and a model call made FOR
   * it outside its SDK session (a forced compaction's summary call). The
   * context reading, the query count and the usage baseline are left alone.
   */
  addOutsideUsage(key: string, u: UsageDelta): void {
    this.mutateRegistry("addOutsideUsage", "bookkeeping", () => {
      const entry = this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null);
      if (!entry) {
        // A NEW session's first ledger row can land before its registry entry
        // exists (the entry is made at turn completion): held, and added with
        // the session's first stats update.
        const held = this.pendingUsage.get(key) ?? { costUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 };
        for (const k of Object.keys(held) as (keyof typeof held)[]) held[k] += u[k];
        this.pendingUsage.set(key, held);
        return;
      }
      // A session's first ledger row can land before its first updateStats.
      entry.stats ??= emptyStats();
      entry.stats.totalCostUsd += u.costUsd;
      entry.stats.totalInputTokens += u.inputTokens;
      entry.stats.totalOutputTokens += u.outputTokens;
      entry.stats.totalCacheReadTokens += u.cacheReadTokens;
      entry.stats.totalCacheCreationTokens += u.cacheCreationTokens;
      this.saveRegistryBestEffort("addOutsideUsage");
    });
  }

  /** Update session stats after a query */
  updateStats(key: string, update: {
    costUsd: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    contextUsed: number;
    contextMax: number;
    contextEstimated?: boolean;
    contextBreakdown?: { name: string; tokens: number }[];
    /**
     * The SDK's cumulative counters after this turn, to resume from next time.
     * `null` drops the stored baseline (the totals just reset, so it is not
     * known what the SDK transcript saved); absent leaves it untouched.
     */
    usageBaseline?: UsageBaseline | null;
  }): void {
    // Bookkeeping: this runs after the model has already answered. Skipping it
    // costs a stale stat line; throwing would fail a turn that succeeded.
    // mutateRegistry re-reads under the lock first, so other processes (tomo
    // sessions clear, tomo config) cannot have their changes reverted by the
    // stale in-memory copy we would otherwise publish.
    this.mutateRegistry("updateStats", "bookkeeping", () => {
      const entry = this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null);
      if (!entry) return;

      // Initialize stats if missing (migration from old format)
      if (!entry.stats) {
        entry.stats = emptyStats();
      }

      entry.stats.totalQueries++;
      // Rows that landed before the entry existed (see addOutsideUsage).
      const held = this.pendingUsage.get(key);
      this.pendingUsage.delete(key);
      entry.stats.totalCostUsd += update.costUsd + (held?.costUsd ?? 0);
      entry.stats.totalInputTokens += update.inputTokens + (held?.inputTokens ?? 0);
      entry.stats.totalOutputTokens += update.outputTokens + (held?.outputTokens ?? 0);
      entry.stats.totalCacheReadTokens += update.cacheReadTokens + (held?.cacheReadTokens ?? 0);
      entry.stats.totalCacheCreationTokens += update.cacheCreationTokens + (held?.cacheCreationTokens ?? 0);
      entry.stats.contextUsed = update.contextUsed;
      // An estimated reading carries the window as "0 = never seen one": keep
      // the last real window rather than forget it (a forced compaction right
      // after a restart needs it, see agent/force-compactor.ts).
      if (update.contextMax > 0 || !update.contextEstimated) entry.stats.contextMax = update.contextMax;
      entry.stats.contextEstimated = update.contextEstimated ?? false;
      if (update.contextBreakdown) {
        entry.stats.contextBreakdown = update.contextBreakdown;
      }
      // Persisted in the SAME write as the stats it was measured with: if this
      // bookkeeping write is skipped, the turn's cost was not recorded either,
      // and the older baseline correctly charges it on the next resume. Only
      // stored against the SDK session it was measured on.
      if (update.usageBaseline !== undefined) applyUsageBaseline(entry, update.usageBaseline);
      entry.lastActiveAt = Date.now();
      this.saveRegistryBestEffort("updateStats");
    });
  }

  /**
   * Persist the usage baseline from a usage-ledger row that has LANDED — the
   * only writer of a baseline besides the zero one a new SDK session starts
   * with (setSdkSessionId). The registry copy is the resume fallback for a
   * session the ledger has no row for, so it must never run ahead of the
   * ledger: a turn whose row failed to land is then still owed by the next
   * row, whichever copy the resume reads. `null` drops it.
   */
  setUsageBaseline(key: string, baseline: UsageBaseline | null): void {
    this.mutateRegistry("setUsageBaseline", "bookkeeping", () => {
      const entry = this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null);
      // A NEW SDK session's first row can land before its id is linked
      // (setSdkSessionId runs at turn completion). Held until the link, so
      // the link starts from the row rather than from zero.
      if (baseline && (!entry || entry.sdkSessionId !== baseline.sdkSessionId)) {
        this.pendingUsageBaselines.set(key, baseline);
        return;
      }
      this.pendingUsageBaselines.delete(key);
      if (!entry) return;
      applyUsageBaseline(entry, baseline);
      this.saveRegistryBestEffort("setUsageBaseline");
    });
  }

  /** Usage from landed ledger rows of a key that had no registry entry yet (see addOutsideUsage). */
  private readonly pendingUsage = new Map<string, UsageDelta>();

  /** Snapshots from landed ledger rows whose SDK session was not linked yet (see setUsageBaseline). */
  private readonly pendingUsageBaselines = new Map<string, UsageBaseline>();

  /** The baseline a link to `sessionId` starts with: a pending landed snapshot for it, else zero. */
  private takeLinkBaseline(key: string, sessionId: string): UsageBaseline {
    const pending = this.pendingUsageBaselines.get(key);
    this.pendingUsageBaselines.delete(key);
    return pending && pending.sdkSessionId === sessionId ? pending : zeroUsageBaseline(sessionId);
  }

  /** Touch the active session (update lastActiveAt) */
  touchSession(key: string): void {
    this.mutateRegistry("touchSession", "bookkeeping", () => {
      const entry = this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null);
      if (entry) {
        entry.lastActiveAt = Date.now();
        this.saveRegistryBestEffort("touchSession");
      }
    });
  }

  /**
   * The active Claude sessions, as [key, Claude session id]. Callers run
   * rollups and compaction on these files and nudge the key's live session
   * about them, so a key linked on another runtime is not listed, and neither
   * is a parked Claude session: nothing is running on it. What keeps a parked
   * session's files from being cleaned up is `claudeSessionIdsOf`.
   */
  listSdkSessionIds(): [string, string][] {
    // Reload so long-lived daemon paths (continuity, notifications, session
    // catalog, router DM lookup) see external changes like `tomo sessions clear`.
    // Metadata-only stubs (no SDK session yet) are excluded — consumers treat
    // these pairs as resumable sessions.
    this.loadRegistry();
    this.noteStaleRead("listSdkSessionIds");
    return this.registry
      .filter((e) => e.unlinkedAt === null && e.sdkSessionId && this.resumable(e) && claudeSessionId(e))
      .map((e) => [e.channelKey, e.sdkSessionId]);
  }

  /**
   * Whether the registry file reads right now. While it does not, every
   * reader answers from the last good state (or an empty one), which must not
   * be taken for the truth by a caller that acts on absence.
   */
  registryReadable(): boolean {
    this.loadRegistry();
    return this.registryLoadError === null;
  }

  /** Active registry entries (linked sessions AND metadata-only stubs). */
  listActiveEntries(): SessionEntry[] {
    this.loadRegistry();
    this.noteStaleRead("listActiveEntries");
    return this.registry.filter((e) => e.unlinkedAt === null);
  }

  /** List all sessions including unlinked */
  listAllSessions(): SessionEntry[] {
    this.loadRegistry();
    this.noteStaleRead("listAllSessions");
    return [...this.registry];
  }

  /** Unlink a session (marks for deletion after TTL). Metadata-only stubs
   *  have no SDK file to TTL — they are removed outright. */
  clearSdkSessionId(key: string): void {
    this.mutateRegistry("clearSdkSessionId", "link", () => {
      const now = Date.now();
      /** A metadata-only stub we refused to drop (see below) must not be TTL'd
       *  either: an expiring stub is the same forgetting, 30 days later. */
      let deferredStub = false;
      this.registry = this.registry.filter((entry) => {
        if (entry.channelKey === key && entry.unlinkedAt === null && !entry.sdkSessionId && !hasParkedLinks(entry)) {
          // Removed outright, not TTL'd — so record the legacy-stem ownership
          // BEFORE the entry goes (see LegacyStemLedgerFile). If that cannot be
          // persisted the stub STAYS: dropping it is what makes a shared legacy
          // transcript silently adoptable, and a metadata-only stub kept for one
          // more pass costs nothing — it carries no SDK file and the next
          // `clearSdkSessionId` (or daemon start) retries.
          if (!this.ledger.remember([key, ...(entry.migratedFrom ? [entry.migratedFrom] : [])])) {
            log.warn(
              { key },
              "Keeping the metadata-only session entry: its legacy transcript stem ownership could not be recorded",
            );
            deferredStub = true;
            return true;
          }
          log.info({ key }, "Metadata-only session entry removed");
          return false;
        }
        return true;
      });
      for (const entry of this.registry) {
        if (entry.channelKey === key && entry.unlinkedAt === null) {
          if (deferredStub && !entry.sdkSessionId && !hasParkedLinks(entry)) continue;
          entry.unlinkedAt = now;
          entry.expiresAt = now + UNLINKED_TTL_MS;
          delete entry.usageBaseline;
          log.info(
            { key, sessionId: entry.sdkSessionId, expiresAt: new Date(entry.expiresAt).toISOString() },
            "Session unlinked, will be deleted in 30 days",
          );
        }
      }
      this.saveRegistry();
    });
  }

  /**
   * Retire a poisoned SDK resume chain while preserving active routing/group
   * metadata. Use this when the SDK JSONL likely ended mid-turn (for example a
   * local query timeout): resuming that file can continue stale tool work, but
   * the chat title, participants, and reply target are still valid.
   */
  retireSdkSessionId(key: string): string | undefined {
    return this.mutateRegistry("retireSdkSessionId", "link", () => {
      const now = Date.now();
      const entry = this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null && e.sdkSessionId);
      if (!entry) return undefined;

      const retiredSessionId = entry.sdkSessionId;
      entry.unlinkedAt = now;
      entry.expiresAt = now + UNLINKED_TTL_MS;
      delete entry.usageBaseline;
      // Another runtime's parked session is not the chain being retired: it
      // stays with the key.
      const parked = hasParkedLinks(entry) ? entry.parked : undefined;
      delete entry.parked;

      this.registry.push({
        sdkSessionId: "",
        channelKey: key,
        createdAt: now,
        lastActiveAt: now,
        unlinkedAt: null,
        expiresAt: null,
        stats: emptyStats(),
        ...(entry.replyTarget ? { replyTarget: entry.replyTarget } : {}),
        ...(entry.chatTitle ? { chatTitle: entry.chatTitle } : {}),
        ...(entry.participants ? { participants: [...entry.participants] } : {}),
        ...(entry.participantIds ? { participantIds: structuredClone(entry.participantIds) } : {}),
        // Routing provenance outlives the retired transcript: once the retired
        // copy expires, this stub is all that remembers the raw key an
        // identity's removal must restore cron jobs to.
        ...(entry.migratedFrom ? { migratedFrom: entry.migratedFrom } : {}),
        ...(parked ? { parked } : {}),
        ...(startSeqOf(entry) !== undefined ? { startSeq: startSeqOf(entry) } : {}),
      });

      this.saveRegistry();
      log.warn(
        { key, sessionId: retiredSessionId, expiresAt: new Date(entry.expiresAt).toISOString() },
        "SDK session retired, metadata preserved",
      );
      return retiredSessionId;
    });
  }

  /** Delete expired unlinked sessions and their SDK JSONL files */
  private cleanupExpired(): void {
    // Runs from the constructor, so it must not throw — hence "bookkeeping",
    // which turns both an unreadable registry and an unavailable lock into a
    // skip. It also unlinks SDK JSONL files, which is irreversible: never do
    // that from a registry we could not read, or while another process might
    // be re-linking one.
    this.mutateRegistry("cleanupExpired", "bookkeeping", () => this.cleanupExpiredLocked());
  }

  private cleanupExpiredLocked(): void {
    const now = Date.now();
    const sdkDir = this.sdkSessionsDir;
    // An entry on a runtime this build does not know is not ours to expire:
    // neither its registry row nor a file that happens to carry its id.
    //
    // Nor is one that holds a session of a runtime this build runs nothing
    // on, linked or parked (OpenCode, or a parked slot of a runtime it does
    // not know): nothing here can delete that session from the runtime's own
    // store, so forgetting the entry would leave it with nothing naming it. Such
    // an entry is written by a later build (this one is then the build rolled
    // back to) and stays, with its parked Claude session's file, until a build
    // that runs OpenCode retires it. That build's "delete the OpenCode
    // sessions of expired entries" belongs here; note that one parked id can
    // be on more than one entry (an older build's rewind clones the entry it
    // retires), so it must check the survivors as stillReferenced does below.
    const expired = this.registry.filter((e) => e.expiresAt !== null && e.expiresAt <= now && entryRuntime(e) !== undefined && !holdsUnrunnableLink(e));
    const deletedFiles = new Set<string>();

    // The Claude SDK files an expired entry leaves behind: its own session's
    // and a parked Claude session's. An id of another runtime names no file
    // here. Metadata-only stubs have none (and an empty id would alias every
    // other stub in the stillReferenced check below).
    const leftBehind = expired.flatMap((entry) => claudeSessionIdsOf(entry).map((sessionId) => ({ entry, sessionId })));
    for (const { entry, sessionId } of leftBehind) {
      // Skip deletion if any surviving entry still references this session id
      // (e.g. shared after migrateSessionKey, unlinked but not yet expired,
      // parked under another entry, or kept because it is on a runtime this
      // build does not know)
      const stillReferenced = this.registry.some(
        (e) => (e.sdkSessionId === sessionId || parkedLink(e, "claude")?.id === sessionId)
          && (e.expiresAt === null || e.expiresAt > now || !expired.includes(e)),
      );
      if (stillReferenced) {
        log.info(
          { sessionId, channelKey: entry.channelKey },
          "Expired entry removed, SDK file preserved: sdkSessionId still referenced by another entry",
        );
        continue;
      }

      if (deletedFiles.has(sessionId)) continue;
      deletedFiles.add(sessionId);

      const sdkFile = join(sdkDir, `${sessionId}.jsonl`);
      if (existsSync(sdkFile)) {
        try {
          unlinkSync(sdkFile);
          log.info({ sessionId }, "Deleted expired SDK session file");
        } catch {
          log.warn({ sessionId }, "Failed to delete expired SDK session file");
        }
      }
    }

    if (expired.length > 0) {
      // WRITE IT DOWN BEFORE FORGETTING IT. These entries are about to leave
      // the registry for good, while their transcript files stay on disk — and
      // for a legacy-named file shared with another key, the registry entry was
      // the only thing that said so. Dropping the entry without recording the
      // ownership is what let the surviving key silently adopt the other
      // person's messages (see LegacyStemLedgerFile). If the ledger cannot be
      // written, the entries stay: this whole pass is housekeeping that the
      // next daemon start redoes, and the SDK files it already unlinked are
      // TTL'd data, not history.
      const forgotten = expired.flatMap((e) => [e.channelKey, ...(e.migratedFrom ? [e.migratedFrom] : [])]);
      if (!this.ledger.remember(forgotten)) return;

      this.registry = this.registry.filter((e) => !expired.includes(e));
      // BEST-EFFORT, because of the header above: this runs from the
      // constructor, and a bare `saveRegistry()` throws on any write failure
      // (ENOSPC, EACCES, a read-only volume) — which means `new
      // SessionStore()` throws, which means the daemon does not start and
      // cannot receive a message on any channel, over housekeeping that was
      // never urgent. The SDK files are already unlinked at this point, so
      // the entries left on disk name transcripts that no longer exist:
      // harmless, and swept again on the next start once the write works.
      this.saveRegistryBestEffort("cleanupExpired");
      log.info({ count: expired.length }, "Cleaned up expired sessions");
    }
  }

  // --- Reply target for unified sessions ---

  /** Get the persisted reply target for a session key */
  getReplyTarget(key: string): ReplyTarget | undefined {
    this.loadRegistry();
    this.noteStaleRead("getReplyTarget");
    const entry = this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null);
    return entry?.replyTarget;
  }

  /**
   * Has `key` EVER had a registry entry — active, unlinked, or already
   * forgotten? Forgetting a key always records it in the legacy-stem ledger
   * first (see LegacyStemLedgerFile), so this survives `/new`, a timeout reset,
   * a restart and the 30-day expiry sweep. An unreadable ledger answers `true`:
   * callers use this to refuse an automatic merge, so unknown fails closed.
   */
  hasEverHadEntry(key: string): boolean {
    this.loadRegistry();
    if (this.registry.some((e) => e.channelKey === key)) return true;
    const ledger = this.ledger.load();
    if (!ledger.ok) return true;
    return Object.values(ledger.stems).some((keys) => keys.includes(key));
  }

  /**
   * Make sure `key` has an active registry entry (a metadata-only stub when it
   * has never run a turn). Used to pre-create the owner's `dm:` session at
   * init / first start, so every channel added later binds to it. Writes
   * nothing when the entry already exists.
   */
  ensureEntry(key: string): void {
    this.mutateRegistry("ensureEntry", "bookkeeping", () => {
      const before = this.registry.length;
      this.ensureActiveEntry(key);
      if (this.registry.length !== before) this.saveRegistryBestEffort("ensureEntry");
    });
  }

  /** Set and persist the reply target for a session key. No-op if unchanged. */
  setReplyTarget(key: string, target: ReplyTarget): void {
    // mutateRegistry's guards run BEFORE ensureActiveEntry, which would
    // otherwise push a stub into the in-memory registry we cannot persist.
    // Runs on every inbound DM: answer an unchanged target from the cached
    // registry, without the lock or a write.
    const cached = this.cachedActiveEntry(key)?.replyTarget;
    if (cached && cached.channelName === target.channelName && cached.chatId === target.chatId) return;
    this.mutateRegistry("setReplyTarget", "bookkeeping", () => {
      const entry = this.ensureActiveEntry(key);
      const prev = entry.replyTarget;
      if (prev && prev.channelName === target.channelName && prev.chatId === target.chatId) return;
      entry.replyTarget = target;
      this.saveRegistryBestEffort("setReplyTarget");
    });
  }

  /** Persist a friendly chat title for a session (mainly groups). No-op if unchanged. */
  setChatTitle(key: string, title: string): void {
    if (this.cachedActiveEntry(key)?.chatTitle === title) return;
    this.mutateRegistry("setChatTitle", "bookkeeping", () => {
      const entry = this.ensureActiveEntry(key);
      if (entry.chatTitle !== title) {
        entry.chatTitle = title;
        this.saveRegistryBestEffort("setChatTitle");
      }
    });
  }

  /** Add a participant name (and, when known, its stable sender id) to a
   *  session. No-op if nothing new was learned. */
  addParticipant(key: string, name: string, senderId?: string): void {
    // Bookkeeping, and on the INBOUND path: updateGroupContext calls this
    // before the message is appended to the transcript, and the rejection is
    // swallowed upstream — a throw here silently drops the message.
    // Runs on every group message; nearly always nothing new is learned.
    const cached = this.cachedActiveEntry(key);
    if (cached?.participants?.includes(name)
      && (!senderId || cached.participantIds?.[senderId]?.includes(name))) return;
    this.mutateRegistry("addParticipant", "bookkeeping", () => {
      const entry = this.ensureActiveEntry(key);
      let changed = false;

      const list = entry.participants ?? [];
      if (!list.includes(name)) {
        entry.participants = [...list, name];
        changed = true;
      }

      if (senderId) {
        const byId = entry.participantIds ?? {};
        const names = byId[senderId] ?? [];
        if (!names.includes(name)) {
          entry.participantIds = { ...byId, [senderId]: [...names, name] };
          changed = true;
        }
      }

      if (changed) this.saveRegistryBestEffort("addParticipant");
    });
  }

  /**
   * The active entry as the registry file holds it right now, for a
   * bookkeeping mutator's "nothing to change" fast path. `loadRegistry()`
   * re-reads unless the file is the exact one this process last read or wrote
   * under the lock (see `registryStat`), so a hit describes the latest
   * PUBLISHED registry. Undefined while the registry is unreadable or this
   * process holds a change not saved yet (memory is not the file then), so
   * those cases still go through `mutateRegistry`, which owns them.
   *
   * A writer in the middle of its own locked cycle (`tomo sessions clear`) has
   * not published yet; answering from the file before its rename is the same
   * outcome as this call landing just before that writer took the lock — the
   * two overlap, and either order is a valid one. A no-op never writes, so it
   * cannot undo anything that writer publishes.
   */
  private cachedActiveEntry(key: string): SessionEntry | undefined {
    if (this.readOnly) return undefined;
    this.loadRegistry();
    if (this.registryLoadError !== null || this.registryDirty) return undefined;
    return this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null);
  }

  /** Active entry for a key, creating a metadata-only stub (empty sdkSessionId)
   *  when none exists — so group title/participants persist for sessions that
   *  haven't run a turn yet (e.g. a group summoned before it ever had its own
   *  session). setSdkSessionId upgrades the stub in place later. */
  private ensureActiveEntry(key: string): SessionEntry {
    this.loadRegistry();
    const existing = this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null);
    if (existing) return existing;

    const now = Date.now();
    const entry: SessionEntry = {
      sdkSessionId: "",
      channelKey: key,
      createdAt: now,
      lastActiveAt: now,
      unlinkedAt: null,
      expiresAt: null,
      stats: emptyStats(),
    };
    this.carryStartSeq(entry, key);
    this.registry.push(entry);
    return entry;
  }

  /** Migrate a session from one key to another (for identity-based session unification) */
  migrateSessionKey(oldKey: string, newKey: string): void {
    this.mutateRegistry("migrateSessionKey", "link", () => this.migrateSessionKeyLocked(oldKey, newKey));
  }

  private migrateSessionKeyLocked(oldKey: string, newKey: string): void {
    const idx = this.registry.findIndex((e) => e.channelKey === oldKey && e.unlinkedAt === null);
    if (idx === -1) return;
    const entry = this.registry[idx];

    // NEVER TWO ACTIVE ENTRIES UNDER ONE KEY. `getEntry`/`getSdkSessionId`
    // read the first match, so a re-key onto a key that already has an active
    // entry would fork that conversation. A metadata-only stub (the owner's
    // entry pre-created at init or first start, or one a reply target
    // created) is folded into the adopted entry below; a linked session is
    // never overwritten.
    const existingIdx = this.registry.findIndex((e) => e.channelKey === newKey && e.unlinkedAt === null);
    const existing = existingIdx === -1 ? undefined : this.registry[existingIdx];
    if (existing && (existing.sdkSessionId || hasParkedLinks(existing))) {
      throw new Error(`cannot re-key session ${oldKey} to ${newKey}: ${newKey} already has a linked session`);
    }

    // Settle the old key's filenames BEFORE the entry is re-keyed: the renames
    // below move whatever `transcriptPath(oldKey)` names, and the ownership
    // check wants to see the registry as it stands now, with `oldKey` still on
    // its own entry. (`transcriptPath` would trigger this anyway; doing it here
    // is what makes the order deliberate rather than incidental.)
    //
    // AND IT HAS TO HAVE SETTLED. "Not settled" means we do not yet know which
    // files are `oldKey`'s — the legacy name may still hold another key's
    // history, or `oldKey`'s history may still be under a legacy name that a
    // later pass would carry onto a file we have already renamed away. Re-keying
    // is not reversible; refusing is, and it is retried on the next message.
    // `migrateSessionKey` is a "link" mutator, so every caller already handles a
    // throw (see `IdentityRouter.maybeMigrate`, which keeps routing to the old
    // key and retries).
    if (!this.legacyTranscripts.ensureTranscriptMigrated(oldKey)) {
      throw new Error(
        `cannot re-key session ${oldKey} to ${newKey}: its legacy transcript migration has not settled`,
      );
    }

    // Before anything moves: a notes database that cannot be opened (nor a
    // legacy notes file read or moved aside) refuses the re-key while it can
    // still be retried.
    this.pendingNotes.assertReady();

    // Re-keying is the registry forgetting `oldKey`: the `migratedFrom`
    // breadcrumb below is only kept for a non-DM→DM unification, so for every
    // other re-key nothing would remember that `oldKey` once owned its legacy
    // transcript name. Record it FIRST, and refuse the re-key if it cannot be
    // recorded (see LegacyStemLedgerFile). An earlier version treated this as
    // best-effort on the grounds that a session which cannot be unified is a
    // visible breakage where a missing ledger row is not — but the row is what
    // stops the OTHER key from adopting a file holding this one's messages, and
    // that loss is silent and permanent. A refused unification is loud and
    // retried. Warned inside `LegacyStemLedger.remember` too.
    if (!this.ledger.remember([oldKey])) {
      throw new Error(
        `cannot re-key session ${oldKey} to ${newKey}: its legacy transcript stem ownership could not be recorded`,
      );
    }

    // Re-key the entry in place: the data lives on under newKey, so there's no
    // need to keep a phantom unlinked entry that would confuse `sessions list`
    // and (pre-fix) trick cleanupExpired into deleting the shared SDK file.
    const now = Date.now();
    this.registry[idx] = {
      // The stub's metadata (reply target, title) fills in only what the
      // adopted entry lacks; the adopted session's own state wins.
      ...(existing ? stubMetadata(existing) : {}),
      ...entry,
      channelKey: newKey,
      lastActiveAt: now,
      // Remember where the entry came from: the raw key is gone from the
      // registry after this, and it is what identity removal restores to.
      ...(isDmSessionKey(newKey) && !isDmSessionKey(oldKey)
        ? { migratedFrom: entry.migratedFrom ?? oldKey }
        : {}),
    };

    // Rename the transcript and its monthly rotation archives, so search and
    // createdAt keep covering the pre-migration history.
    //
    // WHEN THE DESTINATION IS TAKEN, SIDECAR IT. The old code was
    // `existsSync(old) && !existsSync(new)` and then nothing — a `dm:alex` that
    // had already received a message kept its own file and `oldKey`'s whole
    // history stayed on disk, reachable from no path. Same hole as the legacy
    // migration's, same answer: one more rename, no rewriting, and the bytes land
    // where every reader of `newKey` picks them up (`transcriptReadSet`).
    if (existing) this.registry.splice(this.registry.indexOf(existing), 1);

    const oldStem = this.safeKey(oldKey);
    const newStem = this.safeKey(newKey);
    const sidecars: string[] = [];
    for (const { from, base, sidecarOnly } of this.transcriptFamilyMoves(oldStem, newStem)) {
      const landed = this.carryOntoBase(from, base, sidecarOnly);
      if (landed !== null && LEGACY_SIDECAR_NAME_RE.test(landed)) sidecars.push(landed);
    }
    if (sidecars.length > 0) {
      log.warn(
        { oldKey, newKey, sidecars },
        "Unified session: the old key's transcript was kept as a read-only sidecar because the unified name was "
        + "already in use. It is searched and loaded with the rest of the history, and never appended to or rotated",
      );
    }

    this.pendingNotes.rekey(oldKey, newKey);

    // Clear the in-memory session cache for BOTH keys: the old one is gone, and
    // the new one's files just changed underneath it (it gained the old key's
    // active file, or a read-only sidecar beside its own). A cached session there
    // would keep serving the pre-unification tail.
    this.dropCachedSession(oldKey);
    this.dropCachedSession(newKey);

    this.saveRegistry();
    log.info({ oldKey, newKey, sdkSessionId: entry.sdkSessionId }, "Session migrated to unified key");
  }

  // --- Registry persistence ---

  private get registryPath(): string {
    return SessionStore.registryFile(this.dir);
  }

  /** Advisory lock serializing registry read-modify-write against other processes. */
  private get registryLockPath(): string {
    return `${this.registryPath}.lock`;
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
   * `saveRegistry` takes the same lock. The nested frames skip the forced
   * re-read — the outer frame already did it, and re-reading would discard the
   * mutation the outer frame is in the middle of making.
   */
  private mutateRegistry<T>(op: string, mode: "link" | "bookkeeping", fn: () => T): T | undefined {
    if (this.readOnly) throw new Error("Read-only session store");
    const strict = mode === "link";
    const nested = isFileLockHeldSync(this.registryLockPath);
    const body = (): T | undefined => {
      if (!nested && !this.registryDirty) {
        // Force a real read: the stat cache exists to skip re-parsing a file
        // nothing has touched, and what we publish must not rest on its
        // assumption that every writer replaces the file by rename (see
        // above). Skipped while we are holding a change that could
        // not be saved yet — re-reading would drop it, and the next successful
        // save is what publishes it.
        this.registryStat = null;
      }
      this.loadRegistry();
      if (strict) this.assertRegistryLoaded();
      else if (!this.canWriteRegistry(op)) return undefined;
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
        // re-reading. Unsaved bookkeeping (`registryDirty`) is kept, as
        // before: it is meant to ride the next successful save.
        if (strict && !this.registryDirty) {
          this.registryStat = null;
          this.loadRegistry();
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
      return withFileLockSync(this.registryLockPath, () => {
        entered = true;
        this.registryLockErrorLogged = false;
        return body();
      }, this.registryLockOptions);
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
    log.warn({ err, file: this.registryPath, op }, msg);
  }

  /** Why the notes database could not be opened, when it is damaged (null otherwise). */
  pendingNotesDbDamage(): { path: string; message: string } | null {
    const damage = this.pendingNotes.damage();
    return damage ? { path: damage.path, message: damage.message } : null;
  }

  /** Open the notes database now (startup self-check). Never throws: a failure is logged, and every
   *  later note read or write retries it (the queue holds notes in memory meanwhile). */
  preparePendingNotes(): void {
    try {
      this.pendingNotes.assertReady();
    } catch (err) {
      log.error({ err, db: this.pendingNotes.dbPath }, "Tomo's database could not be opened; pending notes are held in memory until it can");
    }
  }

  /**
   * The old pending notes files moved aside that the owner has not
   * been told about yet (undefined: none). Kept on disk until the notice is
   * sent, so a restart in between still sends it.
   */
  quarantinedPendingNotes(): string[] | undefined {
    return this.pendingNotes.quarantined();
  }

  /** The owner was told about `asides`: they leave the markers. */
  clearQuarantinedPendingNotes(asides: string[]): void {
    this.pendingNotes.clearQuarantined(asides);
  }

  /** Told after an unreadable old notes file was moved aside (a marker already names it). */
  set onPendingNotesQuarantined(listener: ((aside: string) => void) | undefined) {
    this.pendingNotes.onQuarantined = listener;
  }

  get onPendingNotesQuarantined(): ((aside: string) => void) | undefined {
    return this.pendingNotes.onQuarantined;
  }

  // --- Legacy stem ownership ledger: see legacy-stem-ledger.ts ---

  /** Drop every ledger row whose stem has nothing left on disk; see `LegacyStemLedger.prune`. */
  pruneLegacyStemLedger(): string[] {
    return this.ledger.prune();
  }

  private loadRegistry(): void {
    const file = this.registryPath;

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
      if (this.registry.length > 0) {
        this.onRegistryLoadFailure(
          new Error(`registry file is 0 bytes while ${this.registry.length} session(s) are held in memory`),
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
      this.registry = [];
      this.registryStat = stat;
      this.clearRegistryLoadError();
      return;
    }
    // Skip the stat cache while we are in a failed state: the point of every
    // subsequent call is to find out whether the file has become readable.
    if (this.registryLoadError === null && sameRegistryFile(this.registryStat, stat)) {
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
      if (this.registry.length === 0 && this.recoverRegistryFromBackup("registry file is corrupt")) return;
      this.onRegistryLoadFailure(parsed.err);
      return;
    }
    this.registry = parsed.sessions;
    this.registryStat = stat;
    this.clearRegistryLoadError();
  }

  private get registryBackupPath(): string {
    return `${this.registryPath}.bak`;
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

    const file = this.registryPath;
    try {
      return withFileLockSync(this.registryLockPath, () => {
        // Another process may have repaired it while we waited for the lock.
        let current: ReturnType<typeof parseRegistryText> | null = null;
        try {
          const now = readFileSync(file, "utf-8");
          if (now.length > 0) current = parseRegistryText(now);
        } catch (err) {
          if (!isEnoent(err)) throw err;
        }
        if (current?.ok) {
          this.registry = current.sessions;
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
        this.registry = parsed.sessions;
        this.registryStat = this.statRegistry();
        this.clearRegistryLoadError();
        log.error(
          { file, backup: bak, setAside: aside, sessions: parsed.sessions.length, reason },
          "Session registry recovered from its backup; stats and titles since the last link change may be stale",
        );
        return true;
      }, this.registryLockOptions);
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
    if (this.readOnly || this.registryLoadError !== null) return;
    try {
      writeJsonAtomicSync(this.registryBackupPath, { version: 1, sessions: this.registry } satisfies SessionRegistry, { fsync: true });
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
  private seedRegistryBackup(): void {
    try {
      if (this.registryLoadError !== null || !this.registry.some(holdsLink)) return;
      if (this.registryBackupHoldsLinks()) return;
      // Behind from here until a backup write succeeds: if this attempt fails
      // (or cannot take the lock), the next save of any kind retries it.
      this.registryBackupStale = true;
      withFileLockSync(this.registryLockPath, () => {
        // Re-check under the lock, against a fresh read: the primary is always
        // written before the backup, so a fresh good primary is never older
        // than the backup and rewriting from it cannot lose a link.
        this.registryStat = null;
        this.loadRegistry();
        if (this.registryLoadError !== null || !this.registry.some(holdsLink)) return;
        if (this.registryBackupHoldsLinks()) { this.registryBackupStale = false; return; }
        this.writeRegistryBackup("seed");
      }, this.registryLockOptions);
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
    return parsed.ok && registryLinkSignature(parsed.sessions) === registryLinkSignature(this.registry);
  }

  /**
   * Record that the registry could not be read. Deliberately leaves
   * `this.registry` and `this.registryStat` alone: the last state we
   * successfully loaded is the best information we have, and resetting to `[]`
   * is exactly what the next saveRegistry() would have made permanent.
   */
  private onRegistryLoadFailure(err: unknown): void {
    this.registryLoadError = new SessionRegistryReadError(this.registryPath, err);
    if (!this.registryLoadErrorLogged) {
      this.registryLoadErrorLogged = true;
      log.error(
        { err, file: this.registryPath },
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
  private assertRegistryLoaded(): void {
    if (this.registryLoadError !== null) throw this.registryLoadError;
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
  private canWriteRegistry(op: string): boolean {
    if (this.registryLoadError === null) return true;
    if (!this.registryDeferredWriteLogged) {
      this.registryDeferredWriteLogged = true;
      log.warn(
        { file: this.registryPath, op },
        "Skipping session-registry bookkeeping writes while the file is unreadable",
      );
    }
    return false;
  }

  /**
   * Persist a bookkeeping change without letting ANY failure escape.
   *
   * The read-failure refusal is the expected case and is reported through
   * `canWriteRegistry` (once per streak). A genuine write error — ENOSPC,
   * EROFS, EACCES on the sessions directory — is not hidden either: it is
   * logged at error level, once per streak, with the cause. But it must not
   * propagate. `updateStats` runs after the model has already answered, and
   * `addParticipant` runs before an inbound message is appended: a throw there
   * fails a turn that succeeded or drops a message over a stat line. The
   * in-memory state keeps the change; the next successful save publishes it.
   */
  private saveRegistryBestEffort(op: string): void {
    try {
      this.saveRegistry();
    } catch (err) {
      if (err instanceof SessionRegistryReadError) {
        this.canWriteRegistry(op);
        return;
      }
      // The change lives on in memory only — see `registryDirty`.
      this.registryDirty = true;
      if (!this.registryWriteErrorLogged) {
        this.registryWriteErrorLogged = true;
        log.error(
          { err, file: this.registryPath, op },
          "Session-registry bookkeeping write failed; keeping the change in memory and retrying on the next save",
        );
      }
    }
  }

  /** Note, once per streak, that a read is being answered from stale state. */
  private noteStaleRead(op: string): void {
    if (this.registryLoadError === null || this.registryStaleReadLogged) return;
    this.registryStaleReadLogged = true;
    log.warn(
      { file: this.registryPath, op, entries: this.registry.length },
      "Answering session-registry reads from the last known-good in-memory state; " +
      "a short-lived process that never had a good read reports an empty list",
    );
  }

  private clearRegistryLoadError(): void {
    if (this.registryLoadError === null) return;
    this.registryLoadError = null;
    this.registryLoadErrorLogged = false;
    this.registryStaleReadLogged = false;
    this.registryDeferredWriteLogged = false;
    log.info({ file: this.registryPath }, "Session registry readable again");
  }

  private saveRegistry(): void {
    // fsynced: a rename the disk never saw leaves a 0-byte file after power
    // loss, and this file holds every session→SDK-session link.
    //
    // Refuse to publish state we could not read. Loud beats silent here: the
    // alternative is writing `{version:1,sessions:[]}` over a file that still
    // holds every session→SDK-session link, which is unrecoverable and, as
    // shipped, had no log line at all.
    if (this.registryLoadError !== null) throw this.registryLoadError;
    const data: SessionRegistry = { version: 1, sessions: this.registry };
    // Normally a re-entry (mutateRegistry already holds it), so this costs
    // nothing; it is here so that no path can publish the registry without the
    // lock — `migrateOldFormat` saves straight out of `loadRegistry`. A lock
    // that cannot be created falls through to the bare write, which then
    // reports the real reason the directory is unusable.
    let written = false;
    // Record our own write's identity so the next loadRegistry() doesn't
    // re-read what we just wrote — taken INSIDE the lock, right after the
    // rename: once the lock is released (the outermost frame here, as from
    // `migrateOldFormat`) another process may publish, and a stat taken then
    // would vouch for ITS file while memory still holds ours.
    let ownStat: RegistryFileIdentity | null = null;
    try {
      withFileLockSync(this.registryLockPath, () => {
        written = true;
        writeJsonAtomicSync(this.registryPath, data, { fsync: true });
        ownStat = this.statRegistry();
      }, this.registryLockOptions);
    } catch (err) {
      // Past the lock: the write itself failed, and that is the caller's news.
      if (written) throw err;
      // A live holder is a refusal, not a reason to publish anyway.
      if (err instanceof FileLockTimeoutError) throw err;
      // No exclusion: nothing guarantees the file is still ours by the time
      // we stat it, so do not cache an identity — the next load re-reads.
      writeJsonAtomicSync(this.registryPath, data, { fsync: true });
    }
    this.registryDirty = false;
    this.registrySaveCount++;
    if (this.registryWriteErrorLogged) {
      this.registryWriteErrorLogged = false;
      log.info({ file: this.registryPath }, "Session-registry writes succeeding again");
    }
    this.registryStat = ownStat;
  }

  private statRegistry(): RegistryFileIdentity | null {
    try {
      return registryFileIdentity(statSync(this.registryPath, { bigint: true }));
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
        if (this.registry.some((e) => e.channelKey === key && (e.sdkSessionId === sessionId || e.unlinkedAt === null))) continue;
        this.registry.push({
          sdkSessionId: sessionId,
          channelKey: key,
          createdAt: now,
          lastActiveAt: now,
          unlinkedAt: null,
          expiresAt: null,
          stats: emptyStats(),
        });
      }
      this.saveRegistry();
      unlinkSync(oldFile);
      log.info({ count: this.registry.length }, "Migrated old session format");
    } catch (err) {
      // Retried on the next load while the registry file is still missing; logged once.
      if (this.oldFormatMigrationErrorLogged) return;
      this.oldFormatMigrationErrorLogged = true;
      log.warn({ err, file: oldFile }, "Could not migrate the old session format; retrying on the next load");
    }
  }

  // --- Transcripts ---

  /**
   * The filename stem for `key`, after making sure anything this key wrote
   * under the old many-to-one scheme has been carried over to it.
   *
   * Every transcript path in the store is built here, so the migration cannot
   * be forgotten at a call site — a backstop rather than the main trigger,
   * which is `get()`. Settled keys are memoized, so this is normally a
   * `Set.has`.
   */
  private safeKey(key: string): string {
    this.legacyTranscripts.ensureTranscriptMigrated(key);
    return transcriptFileStem(key);
  }

  private transcriptPath(key: string): string {
    return join(this.dir, `${this.safeKey(key)}.jsonl`);
  }

  private transcriptArchivePath(key: string, month: string): string {
    return join(this.dir, `_archive_${this.safeKey(key)}_${month}.jsonl`);
  }

  /** Monthly rotation archives for a key, newest month first. */
  private listTranscriptArchives(key: string): string[] {
    return this.archivesForStem(this.safeKey(key));
  }

  /** Monthly rotation archive paths for a filename stem, newest month first.
   *  Stem-based (not key-based) so the migration can list the legacy set.
   *
   *  THE WRITER'S LIST, and deliberately narrower than `transcriptReadSet`.
   *  The strict remainder test keeps three different things out of it: `dm:a`
   *  must not claim `dm:ab`'s archives (a prefix match alone would let it), and
   *  neither a `.legacy-<ts>.jsonl` sidecar nor an `.ambiguous-<ts>.jsonl`
   *  quarantine may ever appear here — rotation appends to what this returns
   *  and `migrateSessionKeyLocked` renames it, and both of those files are
   *  read-only by construction. */
  private archivesForStem(stem: string, names: readonly string[] = this.dirNames()): string[] {
    const prefix = `_archive_${stem}_`;
    return names
      .filter((n) => n.startsWith(prefix) && /^\d{4}-\d{2}\.jsonl$/.test(n.slice(prefix.length)))
      .sort()
      .reverse()
      .map((n) => join(this.dir, n));
  }

  /**
   * Read-only legacy sidecars for one transcript filename base — `<stem>` for
   * the active file, `_archive_<stem>_<YYYY-MM>` for a rotation archive —
   * OLDEST FIRST, by the timestamp in the name.
   *
   * Matched by prefix plus an anchored remainder rather than a built regex,
   * because a migrated stem contains a `.` of its own (`<legacy>.<hash>`) and
   * interpolating that into a pattern would make it a wildcard.
   */
  private legacySidecarsFor(base: string, names: readonly string[] = this.dirNames()): string[] {
    const prefix = `${base}.legacy-`;
    return names
      .filter((n) => n.startsWith(prefix) && LEGACY_SIDECAR_REMAINDER_RE.test(n.slice(base.length)))
      .sort()
      .map((n) => join(this.dir, n));
  }

  /** `.ambiguous-<ts>.jsonl` files already parked for `stem` — the on-disk
   *  record that a shared stable stem was quarantined. Names only, sorted. */
  private quarantinedNamesFor(stem: string, names: readonly string[] = this.dirNames()): string[] {
    const archivePrefix = `_archive_${stem}_`;
    return names.filter((n) => {
      if (n.startsWith(`${stem}.`) && AMBIGUOUS_REMAINDER_RE.test(n.slice(stem.length))) return true;
      if (!n.startsWith(archivePrefix)) return false;
      const rest = n.slice(archivePrefix.length);
      const month = ARCHIVE_MONTH_RE.exec(rest);
      return month !== null && AMBIGUOUS_REMAINDER_RE.test(rest.slice(month[0].length));
    }).sort();
  }

  /**
   * Every file a READ of `key`'s history covers, in FILENAME ORDER: the active
   * file, its read-only legacy sidecars, then each rotation archive (newest
   * month first) with its own sidecars behind it — each tagged with whether it
   * is a sidecar.
   *
   * FILENAME ORDER IS NOT TIME ORDER WHEN A SIDECAR IS PRESENT. The original
   * version of this claimed it was ("a sidecar is strictly older than the file
   * it sits beside"), and two reviewers found it false twice over:
   *
   * - `migrateSessionKeyLocked` sidecars a transcript that ran IN PARALLEL with
   *   the one it lands beside — a `dm:alex` session and the `imessage:…` channel
   *   session it unifies with were both live, so the sidecar's records interleave
   *   with the active file's rather than preceding them.
   * - A legacy active file that an unmigrated process kept appending to is newer
   *   than parts of the archive it ends up beside.
   *
   * So callers must not assume it: `searchTranscript` gives up its cross-file
   * early exit, `loadTranscript` sorts what it merged, and `transcriptCreatedAt`
   * takes a minimum instead of the first hit. `hasSidecars` is what selects
   * between that and the cheap ordered path — with no sidecar on disk the order
   * IS chronological and nothing changes.
   *
   * THE MONTH SET IS THE UNION of canonical archives and archive sidecars. An
   * interrupted re-key can leave `_archive_<stem>_<M>.legacy-<ts>.jsonl` with no
   * `_archive_<stem>_<M>.jsonl` beside it (the archive moved on before its
   * sidecars did), and enumerating sidecars only inside the canonical-archive
   * loop made that month invisible to every reader while
   * `transcriptFamilyMoves` still knew about it.
   *
   * THE WRITER-SIDE LIST IS `transcriptPath` + `archivesForStem`, and it must
   * stay strictly narrower than this one.
   */
  private transcriptReadSet(key: string): { files: TranscriptReadFile[]; hasSidecars: boolean; listed: boolean } {
    const stem = this.safeKey(key);
    return this.readSetForStem(stem);
  }

  private readSetForStem(stem: string): { files: TranscriptReadFile[]; hasSidecars: boolean; listed: boolean } {
    // ONE listing for the whole family. Resolving each archive's sidecars with
    // its own `readdirSync` made this O(archives) directory scans per search.
    const listing = this.listDir();
    const names = listing ?? [];
    const files: TranscriptReadFile[] = [{ path: join(this.dir, `${stem}.jsonl`), sidecar: false }];
    for (const sidecar of this.legacySidecarsFor(stem, names).reverse()) {
      files.push({ path: sidecar, sidecar: true });
    }
    for (const month of familyMonths(stem, names)) {
      const base = `_archive_${stem}_${month}`;
      const archive = join(this.dir, `${base}.jsonl`);
      if (existsSync(archive)) files.push({ path: archive, sidecar: false });
      for (const sidecar of this.legacySidecarsFor(base, names).reverse()) {
        files.push({ path: sidecar, sidecar: true });
      }
    }
    // `listed: false`: the directory could not be listed, so the archives (and
    // sidecars) are missing from `files`, not absent. A reader that must know
    // it saw everything asks this (readTranscriptSeqRange).
    return { files, hasSidecars: files.some((file) => file.sidecar), listed: listing !== undefined };
  }

  /** The sessions directory, or `[]` when it cannot be listed. Every caller
   *  treats an unlistable directory as "nothing there", which is the same
   *  degradation the readers and the migration already make. */
  private dirNames(): string[] {
    return this.listDir() ?? [];
  }

  /** The sessions directory's names, or undefined when it cannot be listed. */
  private listDir(): string[] | undefined {
    try {
      return readdirSync(this.dir);
    } catch {
      return undefined;
    }
  }

  /** Forget a cached session whose files moved underneath it, including the
   *  withheld-session bookkeeping and the rotation skip. */
  private dropCachedSession(key: string): void {
    this.sessions.delete(key);
    this.rotateSkipMonth.delete(key);
    this.legacyTranscripts.transcriptWithheld.delete(key);
  }

  /**
   * Every file named after `from` that has to end up named after `to`: the
   * active file, its read-only sidecars, then each rotation archive and its own
   * sidecars. Exactly `transcriptReadSet`'s coverage, which is the point — a
   * file a reader can see and a migration cannot is a file that goes missing.
   */
  private transcriptFamilyMoves(from: string, to: string): { from: string; base: string; sidecarOnly: boolean }[] {
    const moves: { from: string; base: string; sidecarOnly: boolean }[] = [];
    const names = this.dirNames();
    const active = join(this.dir, `${from}.jsonl`);
    if (existsSync(active)) moves.push({ from: active, base: to, sidecarOnly: false });
    for (const sidecar of this.legacySidecarsFor(from, names)) {
      moves.push({ from: sidecar, base: to, sidecarOnly: true });
    }
    // Months from BOTH sources (`familyMonths`): a month can have a sidecar and
    // no archive of its own (the archive was carried on an earlier pass and the
    // sidecar landed beside it, then the archive moved again), and iterating only
    // the canonical archives would leave that sidecar behind under the old name
    // where nothing reads it.
    for (const month of familyMonths(from, names)) {
      const base = `_archive_${to}_${month}`;
      const archive = join(this.dir, `_archive_${from}_${month}.jsonl`);
      if (existsSync(archive)) moves.push({ from: archive, base, sidecarOnly: false });
      for (const sidecar of this.legacySidecarsFor(`_archive_${from}_${month}`, names)) {
        moves.push({ from: sidecar, base, sidecarOnly: true });
      }
    }
    return moves;
  }

  /**
   * THE ONE RENAME THE WHOLE MIGRATION IS BUILT OUT OF.
   *
   * `from` lands on `<base>.jsonl` when that name is free, and on a fresh
   * `<base>.legacy-<ts>.jsonl` read-only sidecar when it is not. Returns the
   * basename it landed on, or null when nothing moved.
   *
   * THE DESTINATION BEING TAKEN IS THE INTERESTING CASE, and it is reached by a
   * migration that was deferred (transcript lock held, EACCES) while the message
   * that triggered it went on to `append()` under the new name. Refusing there is
   * what stranded the whole pre-migration history — on disk, reachable from no
   * read path. MERGING the two files is what the previous version did, and every
   * defect review found lived in the merge: a second process's `append()` erased
   * between the merge's read and its rename, `seq` shifted under rotation's
   * "already archived" dedupe, a pass that died half-applied and duplicated
   * records on re-run, offsets recomputed after an interrupted run. One more
   * rename has none of those states.
   *
   * `sidecarOnly` is for a source that is ALREADY a sidecar: it must never be
   * promoted into a writable name.
   */
  private carryOntoBase(from: string, base: string, sidecarOnly: boolean): string | null {
    if (!sidecarOnly) {
      const to = join(this.dir, `${base}.jsonl`);
      const outcome = this.moveWithoutClobber(from, to);
      if (outcome === "moved") return basename(to);
      if (outcome === "gone") return null;
      // "taken" — fall through to the sidecar name.
    }
    // OUR OWN INTERRUPTED CLAIM FIRST. `link` to `<base>.legacy-T1.jsonl`
    // succeeding and the `unlink` of the source not running is a reachable crash
    // point (and `moveWithoutClobber` only recognises it for the ONE name it was
    // asked about), so a retry in a later second used to claim
    // `<base>.legacy-T2.jsonl` and leave BOTH of them readable — every record in
    // that file then read twice, forever, because sidecars are never rewritten.
    // The source's device+inode identifies the sidecar it already landed on, and
    // the only work left is the `unlink`.
    for (const sidecar of this.legacySidecarsFor(base)) {
      if (sidecar === from) continue;
      const same = sameFileOnDisk(from, sidecar);
      if (same === "missing-source") return null;
      if (same !== "same") continue;
      unlinkIfPresent(from);
      return basename(sidecar);
    }

    // CLAIMED BY THE MOVE ITSELF, not picked and then used. A free name is only
    // free until another process takes it, and every sidecar is the single copy
    // of the history inside it.
    const ts = fileTimestamp();
    for (let n = 0; n < 100; n++) {
      const name = n === 0 ? `${base}.legacy-${ts}.jsonl` : `${base}.legacy-${ts}-${n}.jsonl`;
      const outcome = this.moveWithoutClobber(from, join(this.dir, name));
      if (outcome === "moved") return name;
      if (outcome === "gone") return null;
    }
    log.error(
      { from, base },
      "Could not find a free legacy-sidecar name beside the transcript; the file is left where it is and the "
      + "migration will be retried",
    );
    return null;
  }

  /**
   * Move `from` to `to` WITHOUT EVER OVERWRITING `to`, atomically.
   *
   * `existsSync(to)` then `renameSync(from, to)` is a check-then-act with a
   * window in it, and the window is reachable: `append()` in another process
   * (`tomo lcm search --channel-key`, or any CLI that builds its own store) creates `to` between the two calls, and `rename` then
   * replaces that brand-new live transcript with the legacy file, silently. A
   * `link` cannot do that — it fails with EEXIST if the name is taken — so the
   * move is `link` then `unlink`, and the destination's existence is decided by
   * the kernel rather than by a stat we took a moment ago.
   *
   * CRASHING BETWEEN THE TWO LEAVES BOTH NAMES ON ONE INODE, which is a state
   * this converges on: the re-run's `link` fails EEXIST, the inodes match, and
   * the only work left is the `unlink`. (Under the old rename it looked like
   * "the destination is taken", so the re-run made a SIDECAR out of the same
   * bytes and every record in the file was read twice.)
   *
   * Filesystems without hard links (FAT/exFAT over a fuse mount, some network
   * mounts) report EPERM / ENOSYS / ENOTSUP / EOPNOTSUPP; EXDEV means the two
   * names are not even on one filesystem. There the old check-then-rename is the
   * only thing available, so it is used — and the whole-filesystem answers latch,
   * so the fallback is decided once rather than probed per file. Which mode is
   * in use is logged once, because the fallback carries the race the rest of this
   * does not.
   */
  private moveWithoutClobber(from: string, to: string): "moved" | "taken" | "gone" {
    if (this.carryMode !== "rename") {
      try {
        linkSync(from, to);
        this.noteCarryMode("link", true);
        unlinkIfPresent(from);
        return "moved";
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return "gone";
        if (code === "EEXIST") {
          // Still the link path, and still proof that this filesystem links.
          this.noteCarryMode("link", true);
          const same = sameFileOnDisk(from, to);
          if (same === "missing-source") return "gone";
          if (same === "same") {
            // Our own interrupted move. Finish it; nothing is copied or merged.
            unlinkIfPresent(from);
            return "moved";
          }
          return "taken";
        }
        if (code !== "EPERM" && code !== "ENOSYS" && code !== "EXDEV" && code !== "ENOTSUP" && code !== "EOPNOTSUPP") {
          throw err;
        }
        // EPERM can be about this one file (an immutable flag, a restricted
        // directory), so it does not latch; the rest are properties of the
        // filesystem and do.
        this.noteCarryMode("rename", code !== "EPERM");
      }
    }
    if (existsSync(to)) return "taken";
    return renameIfPresent(from, to) ? "moved" : "gone";
  }

  /** Say which move primitive is in use, once per mode. `latch` is for the
   *  filesystem-wide answers only — a per-file EPERM must not disable hard links
   *  for every other transcript in the directory. */
  private noteCarryMode(mode: "link" | "rename", latch: boolean): void {
    if (latch) this.carryMode = mode;
    if (this.carryModeLogged === mode) return;
    this.carryModeLogged = mode;
    if (mode === "link") {
      log.debug(
        { dir: this.dir },
        "Transcript migration moves files with link+unlink: a destination that appears mid-move cannot be overwritten",
      );
      return;
    }
    log.warn(
      { dir: this.dir },
      "Transcript migration is falling back to check-then-rename: this filesystem would not hard-link a transcript. "
      + "A destination created by another process between the check and the rename can still be overwritten there",
    );
  }

  /** What the legacy-transcript migration still owes, for an operator (see
   *  `LegacyTranscriptMigration.migrationStatus`). */
  migrationStatus(): {
    settled: boolean;
    deferred: string[];
    ambiguous: string[];
    sidecars: string[];
    orphans: string[];
  } {
    return this.legacyTranscripts.migrationStatus();
  }

  /** The store as the legacy-transcript migration sees it. `registry` and
   *  `registryLoadError` are reassigned by `loadRegistry`, so they are read
   *  through functions rather than copied. */
  private legacyTranscriptHost(): LegacyTranscriptHost {
    return {
      dir: this.dir,
      readOnly: this.readOnly,
      ledger: this.ledger,
      sessions: this.sessions,
      registryPath: this.registryPath,
      registryLockPath: this.registryLockPath,
      registry: () => this.registry,
      registryLoadError: () => this.registryLoadError,
      loadRegistry: () => this.loadRegistry(),
      transcriptPath: (key) => this.transcriptPath(key),
      dirNames: () => this.dirNames(),
      legacySidecarsFor: (base, names) => this.legacySidecarsFor(base, names),
      quarantinedNamesFor: (stem, names) => this.quarantinedNamesFor(stem, names),
      transcriptFamilyMoves: (from, to) => this.transcriptFamilyMoves(from, to),
      carryOntoBase: (from, base, sidecarOnly) => this.carryOntoBase(from, base, sidecarOnly),
      dropCachedSession: (key) => this.dropCachedSession(key),
    };
  }

  /** Load only the last tailLimit messages of the active transcript, plus as
   *  much of its read-only legacy sidecars as the remaining room allows.
   *
   *  Sidecars fill from the newest backwards, and the merge is then ORDERED BY
   *  THE RECORDS' OWN TIMESTAMPS rather than prepended wholesale: a sidecar is
   *  not necessarily older than the file it sits beside (a re-key sidecars a
   *  transcript that ran in parallel — see `transcriptReadSet`), and a
   *  positional merge put a July record after a September one, which is what
   *  `session.updatedAt` then read as the session's last activity. Each sidecar
   *  record is marked in `sidecarMessages` so `getLastSeq` can tell history from
   *  the active seq run. With no sidecar on disk this is byte-for-byte the old
   *  path: one tail read, no sort.
   */
  private loadTranscript(key: string): SessionMessage[] {
    const stem = this.safeKey(key);
    const messages = readJsonlTailSync<SessionMessage>(join(this.dir, `${stem}.jsonl`), this.tailLimit);
    if (messages.length >= this.tailLimit) return messages;
    const sidecarFiles = this.legacySidecarsFor(stem).reverse();
    if (sidecarFiles.length === 0) return messages;
    const older: SessionMessage[] = [];
    for (const sidecar of sidecarFiles) {
      const room = this.tailLimit - messages.length - older.length;
      if (room <= 0) break;
      const chunk = readJsonlTailSync<SessionMessage>(sidecar, room);
      for (const msg of chunk) this.sidecarMessages.add(msg);
      older.unshift(...chunk);
    }
    return sortByRecordTime([...older, ...messages]);
  }

  /** Timestamp of the oldest surviving message across archives, sidecars and
   *  the active file.
   *
   *  Without a sidecar the read set is chronological, so this walks oldest-first
   *  and stops at the first file that has a record — an empty archive (or an
   *  empty sidecar) must not read as "no history at all". WITH a sidecar the
   *  order is not time order, so it takes the MINIMUM over every file's first
   *  record instead: a July sidecar sitting between a September active file and
   *  an August archive used to hand back August. */
  private transcriptCreatedAt(key: string): number | undefined {
    const { files, hasSidecars } = this.transcriptReadSet(key);
    const oldestFirst = [...files].reverse();
    if (!hasSidecars) {
      for (const file of oldestFirst) {
        const timestamp = readFirstJsonlRecordSync<SessionMessage>(file.path)?.timestamp;
        if (timestamp !== undefined) return timestamp;
      }
      return undefined;
    }
    let oldest: number | undefined;
    let unplaceable: number | undefined;
    for (const file of oldestFirst) {
      const first = readFirstJsonlRecordSync<SessionMessage>(file.path);
      if (first === undefined) continue;
      const usable = usableTimestamp(first);
      if (usable === null) {
        // Kept only as a fallback: a record we cannot place must not win a
        // minimum (a `timestamp: 0` legacy row would always win it).
        if (unplaceable === undefined && first.timestamp !== undefined) unplaceable = first.timestamp;
        continue;
      }
      if (oldest === undefined || usable < oldest) oldest = usable;
    }
    return oldest ?? unplaceable;
  }

  /** Count user messages in the active transcript and the NEWEST of its
   *  read-only legacy sidecars, without retaining them.
   *
   *  Bounded by rotation — which is the point of the cap. Archived months are
   *  not counted, and a sidecar is never rotated either, so counting all of them
   *  made this the one reader whose cost grows with every deferred migration
   *  that ever happened on the install. `/status` shows an approximate recent
   *  count; the newest sidecar is the one that approximates it. */
  countRecentUserMessages(key: string): number {
    let count = 0;
    const stem = this.safeKey(key);
    const newestSidecar = this.legacySidecarsFor(stem).slice(-1);
    for (const file of [join(this.dir, `${stem}.jsonl`), ...newestSidecar]) {
      for (const msg of iterateJsonlBackwardsSync<SessionMessage>(file)) {
        if (msg.role === "user") count++;
      }
    }
    return count;
  }

  /**
   * Roll messages from prior months out of the active transcript into
   * _archive_<key>_<YYYY-MM>.jsonl siblings once the active file outgrows
   * rotateBytes. Keeps the active file — and everything priced by its size:
   * first-access load, search of recent history, /status counts — bounded
   * for a daemon that runs for months.
   *
   * Crash safety: archives are appended before the active file is rewritten
   * (atomically, via rename). If we die in between, the next rotation skips
   * already-archived messages via isAfterMessage instead of duplicating them.
   */
  private maybeRotateTranscript(key: string): void {
    const file = this.transcriptPath(key);
    let size: number;
    try {
      size = statSync(file).size;
    } catch {
      return;
    }
    if (size < this.rotateBytes) return;

    const currentMonth = monthNow();
    if (this.rotateSkipMonth.get(key) === currentMonth) return;

    // SERIALIZE ROTATORS ACROSS PROCESSES. `get()` triggers rotation, and
    // `get()` is called from a second process — a CLI command such as
    // `tomo lcm search` builds its own SessionStore while the daemon is up. Two rotators interleaving is not a thought
    // experiment: both read the same file, both write a temp, and both rename
    // it over the original, so the later rename either loses the earlier
    // rotator's work or, with the old FIXED temp name, fails with ENOENT
    // because the other process already renamed that exact path away.
    //
    // acquireRotationLock never throws: a lock that cannot be taken (a
    // read-only sessions directory, EACCES, EMFILE) must skip the rotation,
    // not propagate out of `get()` — which every inbound message goes through.
    const lock = acquireRotationLock(file, key);
    if (!lock) {
      log.debug({ key }, "Transcript rotation not started this pass (lock held elsewhere or unavailable)");
      return;
    }
    // ROTATION MAY NOT THROW OUT OF HERE. The header above states the
    // contract — degrade to "don't rotate", never to "don't receive" — but
    // the body only honoured it for the failures it anticipated one at a
    // time. The unguarded ones are ordinary: `appendFileSync` onto an archive
    // and `writeFileSync` of the rewrite are bare calls (ENOSPC, EACCES,
    // EROFS, EMFILE), and `monthOf` used to raise RangeError on a record with
    // an unusable timestamp. Any of them escaped through `get()` and
    // `append()`, so every inbound message for that key was dropped until
    // someone hand-fixed the file. One catch around the whole pass, at the
    // boundary the contract is written on.
    try {
      this.rotateTranscriptLocked(key, file, currentMonth, lock);
    } catch (err) {
      log.warn({ err, key }, "Transcript rotation failed; leaving the active transcript in place");
    } finally {
      lock.release();
    }
  }

  /**
   * The rotation itself, with the lock held.
   *
   * Two things beyond the plain read-modify-rename it replaces:
   *
   * - The file is read through a PINNED fd and the byte offset of the last
   *   complete line is remembered, so appends that land while we are working
   *   can be identified and spliced onto the replacement instead of being
   *   erased by the rename. The lock stops other rotators; it does not stop
   *   the daemon's `appendFileSync`, which is a different code path entirely
   *   and must not be blocked.
   * - Every read is tolerant of the file being replaced or removed underneath
   *   it (a file removed or replaced by hand, another rotator that took over
   *   a stale lock):
   *   rotation is an optimization, so it gives up quietly rather than throwing
   *   out of `get()`.
   */
  private rotateTranscriptLocked(key: string, file: string, currentMonth: string, lock: RotationLock): void {
    let fd: number;
    try {
      fd = openSync(file, "r");
    } catch {
      // Vanished between the stat and here. Nothing to rotate.
      return;
    }

    try {
      let text: string;
      let bytesRead: number;
      try {
        ({ text, bytesRead } = readCompleteLinesFromFd(fd, 0));
      } catch (err) {
        log.warn({ err, key }, "Could not read transcript for rotation; skipping this pass");
        return;
      }

      // preserveUnparseable: rotation rewrites the active transcript, so a
      // line we could not parse has to come back out. It stays in the active
      // file rather than being archived — its timestamp is exactly the thing
      // we could not read, so there is no month to file it under.
      const all = parseJsonl<SessionMessage>(text, { preserveUnparseable: true });
      reportRawJsonlLines(all, { key, file, op: "transcript-rotate" });
      this.rotateFromSnapshot(key, file, currentMonth, fd, all, bytesRead, lock);
    } finally {
      closeSync(fd);
    }
  }

  private rotateFromSnapshot(
    key: string,
    file: string,
    currentMonth: string,
    fd: number,
    all: (SessionMessage | RawJsonlLine)[],
    bytesRead: number,
    lock: RotationLock,
  ): void {
    // Union element type: `keep` carries both real messages and the carriers
    // for lines nobody could parse.
    const keep: (SessionMessage | RawJsonlLine)[] = [];
    const byMonth = new Map<string, SessionMessage[]>();
    let undated = 0;
    for (const msg of all) {
      if (isRawJsonlLine(msg)) {
        keep.push(msg);
        continue;
      }
      const month = monthOf(msg.timestamp);
      if (month === null) {
        // No usable timestamp means no month to file it under — the same
        // position a line nobody could parse is in, and it is kept for the
        // same reason: rotation rewrites the active file, so anything not
        // archived has to come back out of it. Counted so the file can be
        // repaired rather than silently accumulating unarchivable records.
        undated++;
        keep.push(msg);
        continue;
      }
      if (month >= currentMonth) {
        keep.push(msg);
        continue;
      }
      let bucket = byMonth.get(month);
      if (!bucket) byMonth.set(month, bucket = []);
      bucket.push(msg);
    }
    if (undated > 0) {
      log.warn(
        { key, file, undated },
        "Transcript records without a usable timestamp were kept in the active file; they cannot be archived",
      );
    }
    if (byMonth.size === 0) {
      // Everything is current-month; nothing can roll until the month turns.
      this.rotateSkipMonth.set(key, currentMonth);
      return;
    }

    for (const [month, msgs] of byMonth) {
      const archivePath = this.transcriptArchivePath(key, month);
      let lastArchived: SessionMessage | undefined;
      for (const record of iterateJsonlBackwardsSync<SessionMessage>(archivePath)) {
        lastArchived = record;
        break;
      }
      const fresh = lastArchived ? msgs.filter((m) => isAfterMessage(m, lastArchived)) : msgs;
      if (fresh.length === 0) continue;
      appendFileSync(archivePath, fresh.map((m) => JSON.stringify(m)).join("\n") + "\n");
    }

    // UNIQUE TEMP NAME. The old fixed `.rotate-tmp` was a shared mutable path:
    // two rotators wrote the same file and both renamed it into place, which
    // is how one of them ends up renaming a path the other already moved.
    // pid + random matches writeFileAtomicSync (fs-utils.ts) and pruneTools.
    const tmp = `${file}.rotate-tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
    // A FAILED WRITE STILL LEAVES A FILE. ENOSPC/EACCES/EIO can throw after
    // the path has been created, and with a unique name per pass nothing ever
    // overwrites the corpse — every failing rotation drops another
    // `.rotate-tmp.<pid>.<uuid>` beside the transcript. The caller's catch
    // (see `maybeRotateTranscript`) turns the throw into "don't rotate", so this
    // is the only place that still knows the name. Every other abandon path
    // below unlinks; so does this one, then rethrows unchanged.
    try {
      writeFileSync(tmp, keep.length > 0 ? keep.map(serializeJsonlRecord).join("\n") + "\n" : "");
    } catch (err) {
      try { unlinkSync(tmp); } catch { /* best-effort */ }
      throw err;
    }

    // SPLICE LATE APPENDS. Everything appended between our read and this line
    // is not in `tmp` — on the old code the rename below erased it,
    // permanently and with no log line, and `getLastSeq` then re-derived seq
    // from the surviving tail so the next message reused a seq that was
    // already taken. Copy those bytes onto the replacement first.
    const spliced = spliceAppendsSince(fd, bytesRead, tmp, key);
    if (!spliced.ok) {
      // We could not carry the concurrent appends across, so installing the
      // rewrite would destroy them. Abandon this pass instead: the original
      // file still holds every message, and the already-written archive
      // entries are skipped next time by the isAfterMessage check. Until
      // that next pass succeeds, those records exist in BOTH files, and
      // searchTranscript reports them twice: a visible duplicate, chosen over
      // the alternative of archiving after the rename, which would leave a
      // crash between the two with the records in neither.
      log.warn({ key }, "Abandoning transcript rotation: concurrent appends could not be carried over");
      try { unlinkSync(tmp); } catch { /* best-effort */ }
      return;
    }

    // MAY WE STILL INSTALL? The rename below is the one destructive step, and
    // two things can have changed since the lock was taken:
    //
    // - THE LOCK. A rotator that ran past ROTATE_LOCK_STALE_MS, or whose
    //   lock was displaced by a takeover made in error, no longer holds it,
    //   and whoever does is about to rename its own rewrite over this file.
    //   Two installs of two snapshots is the double-rotation the lock exists
    //   to prevent; the one that lost the lock steps aside.
    // - THE FILE. Someone removes the transcript by hand and the daemon
    //   recreates it; the pinned fd still reads the OLD inode, so nothing we
    //   spliced came from the new file, and renaming over it would erase
    //   everything written there. The open descriptor is what makes dev+ino
    //   trustworthy here: an inode with a descriptor on it cannot be freed,
    //   so it cannot be reused for the replacement.
    //
    // Both checks sit immediately before the rename: the gap between them
    // and it is a few syscalls, against a staleness window of minutes.
    if (!lock.stillHeld()) {
      log.warn({ key }, "Abandoning transcript rotation: the rotation lock is no longer ours");
      try { unlinkSync(tmp); } catch { /* best-effort */ }
      return;
    }
    if (!sameInode(fd, file)) {
      log.warn({ key, file }, "Abandoning transcript rotation: the transcript was replaced underneath it");
      try { unlinkSync(tmp); } catch { /* best-effort */ }
      return;
    }

    try {
      renameSync(tmp, file);
    } catch (err) {
      log.warn({ err, key }, "Transcript rotation could not install the rewritten file; leaving the original in place");
      try { unlinkSync(tmp); } catch { /* best-effort */ }
      return;
    }

    // NARROWED, NOT CLOSED. A writer that opened the path just before the
    // rename holds the old inode and its append lands there, where no path
    // points any more. Draining it here recovers those bytes, but the window
    // is only bounded by how long that writer holds its descriptor: an append
    // that arrives after this read is unrecoverable, because the inode is
    // unlinked once we close our own fd. In practice appendFileSync opens,
    // writes and closes in one call, so the exposure is microseconds — but it
    // is a narrowing, not an elimination, and a lock the APPENDER also took
    // would be the only way to close it.
    const drained = spliceAppendsSince(fd, spliced.cursor, file, key);
    if (!drained.ok) {
      log.error(
        { key, file },
        "Messages appended during rotation could not be recovered from the replaced file; they are lost",
      );
    }
    log.info(
      { key, months: [...byMonth.keys()].sort(), archived: all.length - keep.length, kept: keep.length },
      "Transcript rotated: prior months moved to archive files",
    );
  }
}

/** Only stored against the SDK session it was measured on; anything else drops it. */
function applyUsageBaseline(entry: SessionEntry, baseline: UsageBaseline | null): void {
  if (baseline && baseline.sdkSessionId === entry.sdkSessionId) entry.usageBaseline = baseline;
  else delete entry.usageBaseline;
}

/** All-zero stats for a new entry. A fresh object each call: entries add to
 *  their stats in place. */
function emptyStats(): SessionStats {
  return {
    totalQueries: 0,
    totalCostUsd: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheCreationTokens: 0,
    contextUsed: 0,
    contextMax: 0,
  };
}

/** The baseline of an SDK session nothing has been accounted for yet. */
function zeroUsageBaseline(sdkSessionId: string): UsageBaseline {
  return { sdkSessionId, totalCostUsd: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheCreated: 0 }, models: {} };
}
