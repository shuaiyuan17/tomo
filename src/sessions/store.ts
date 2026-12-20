import { mkdirSync, existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { appendLinesSync, sweepStaleTempFiles } from "../fs-utils.js";
import type { OwedHandoff, ParkedLink, Session, SessionMessage, SessionEntry, SessionLink, ReplyTarget, UsageBaseline, UsageDelta } from "./types.js";
import { isDmSessionKey } from "./keys.js";
import { log } from "../logger.js";
import { readJsonlTailSync, readFirstJsonlRecordSync, iterateJsonlBackwardsSync } from "../jsonl.js";
import type { FileLockOptions } from "../file-lock.js";
import { watchBus } from "../watch/bus.js";
import { clip, TRANSCRIPT_TEXT_LIMIT } from "../watch/protocol.js";
import { legacyTranscriptFileStem, transcriptFileStem, LEGACY_SIDECAR_NAME_RE } from "./transcript-names.js";
import { PendingNotesStore } from "./pending-notes-store.js";
import { TranscriptFiles } from "./transcript-files.js";
import { TranscriptRotator } from "./transcript-rotator.js";
import { REGISTRY_LOCK_OPTIONS, SessionRegistryFile, registryFilePath, type SessionRegistryReadError } from "./session-registry-file.js";
import { LegacyStemLedger } from "./legacy-stem-ledger.js";
import { LegacyTranscriptMigration, type LegacyTranscriptHost } from "./legacy-transcripts.js";
import { defaultRuntimePaths } from "../runtime-paths.js";
import { DEFAULT_RUNTIME, SESSION_RUNTIMES, type RuntimeId } from "../runtime/ids.js";
import { usableSeq, usableTimestamp, sortByRecordTime } from "./transcript-order.js";
import * as transcriptSearch from "./transcript-search.js";
import type { RecallScanBudget, TranscriptRecall } from "./transcript-search.js";
import {
  claudeSessionId, claudeSessionIdsOf, emptyStats, entryRuntime, hasParkedLinks, holdsUnrunnableLink,
  owedHandoffOf, parkedLink, startSeqOf, setEntryRuntime, stubMetadata, warnOnce, type TranscriptReadFile,
} from "./store-support.js";

const UNLINKED_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** The ledger's critical section has the registry's profile, so the registry's budget. */
const LEGACY_STEM_LEDGER_LOCK_OPTIONS: FileLockOptions = { timeoutMs: 2_000 };

// Floor for the in-memory transcript tail: covers historyLimit user turns
// with margin (a turn is typically 2-3 messages) while keeping months of
// history out of daemon memory.
const TRANSCRIPT_TAIL_MIN = 200;
// Rotate the active transcript once it outgrows this (see TranscriptRotator).
const TRANSCRIPT_ROTATE_BYTES = 2 * 1024 * 1024;

/** The Claude SDK's JSONL for a session id. */
export function getSdkSessionPath(
  sessionId: string,
  sdkSessionsDir: string,
): string {
  return join(sdkSessionsDir, `${sessionId}.jsonl`);
}

export { RECALL_SCAN_BUDGET, type RecallScanBudget, type TranscriptRecall, type TranscriptRecallHit } from "./transcript-search.js";

export { SessionRegistryReadError } from "./session-registry-file.js";
export { legacyTranscriptFileStem, transcriptFileStem } from "./transcript-names.js";

export class SessionStore {
  private readonly readOnly: boolean;
  /** Pending prompt notes, in Tomo's database (see PendingNotesStore). */
  private readonly pendingNotes: PendingNotesStore;
  private readonly sessions = new Map<string, Session>();
  /** `_sessions.json`: the entries in memory and the file's read, lock, save and backup (session-registry-file.ts). */
  private readonly registryIo: SessionRegistryFile;
  private get registry(): SessionEntry[] { return this.registryIo.entries; }
  private set registry(next: SessionEntry[]) { this.registryIo.entries = next; }
  private get registryLoadError(): SessionRegistryReadError | null { return this.registryIo.loadError; }
  private loadRegistry(): void { this.registryIo.load(); }
  private saveRegistry(): void { this.registryIo.save(); }
  private saveRegistryBestEffort(op: string): void { this.registryIo.saveBestEffort(op); }
  private mutateRegistry<T>(op: string, mode: "link" | "bookkeeping", fn: () => T): T | undefined { return this.registryIo.mutate(op, mode, fn); }
  private noteStaleRead(op: string): void { this.registryIo.noteStaleRead(op); }
  private assertRegistryLoaded(): void { this.registryIo.assertLoaded(); }
  /** Keys already warned about for a link on a runtime this build does not know. */
  private readonly foreignRuntimeWarned = new Set<string>();
  private dir: string;
  private sdkSessionsDir: string;
  private tailLimit: number;
  /** The sessions directory's transcript families by filename stem, and the move that never overwrites (transcript-files.ts). */
  private readonly files: TranscriptFiles;
  /** Monthly rotation of an active transcript that outgrew its size (transcript-rotator.ts). */
  private readonly rotator: TranscriptRotator;
  /**
   * Messages loaded from a read-only legacy sidecar. They are in
   * `session.messages` so the model sees that history, but they are another
   * seq run, so `getLastSeq` skips them. Identity-keyed rather than a flag on
   * the record, so the record itself is never changed.
   */
  private sidecarMessages = new WeakSet<SessionMessage>();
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
      /** The daemon's store: imports the old pending notes file (see
       *  PendingNotesStore). Off for every other process. */
      dbMaintenance?: boolean;
      /** How long to wait for each cross-process lock (tests shorten it). */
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
      move: (from, to) => this.files.moveWithoutClobber(from, to),
    });
    this.tailLimit = opts?.tailMessages ?? Math.max(TRANSCRIPT_TAIL_MIN, historyLimit * 10);
    this.files = new TranscriptFiles(dir);
    this.rotator = new TranscriptRotator(opts?.rotateBytes ?? TRANSCRIPT_ROTATE_BYTES, {
      transcriptPath: (key) => this.transcriptPath(key),
      transcriptArchivePath: (key, month) => this.transcriptArchivePath(key, month),
    });
    const timeouts = opts?.lockTimeoutMs;
    this.registryIo = new SessionRegistryFile(dir, this.readOnly, timeouts?.registry === undefined ? REGISTRY_LOCK_OPTIONS : { timeoutMs: timeouts.registry });
    this.ledger = new LegacyStemLedger({
      dir,
      readOnly: this.readOnly,
      lockOptions: timeouts?.ledger === undefined ? LEGACY_STEM_LEDGER_LOCK_OPTIONS : { timeoutMs: timeouts.ledger },
    });
    this.legacyTranscripts = new LegacyTranscriptMigration(this.legacyTranscriptHost(), timeouts?.transcript);
    if (!this.readOnly) mkdirSync(dir, { recursive: true });
    this.loadRegistry();
    if (!this.readOnly) {
      // Staged rewrites (the registry, rotation) a killed process left behind.
      const swept = sweepStaleTempFiles(dir);
      if (swept > 0) log.info({ dir, swept }, "Removed temp files of interrupted session rewrites");
      this.registryIo.seedBackup();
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
    return registryFilePath(dir);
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
    if (legacy === stem && ownership.kind === "shared" && store.files.quarantinedNamesFor(stem).length === 0) {
      throw new Error("History ownership ambiguous");
    }
    const files = store.transcriptReadSet(key).files.map((file) => file.path);
    // A read never migrates: a sole-owner legacy family stays readable until
    // the daemon touches this key.
    if (legacy !== stem && ownership.kind === "sole") {
      files.push(...store.files.readSetForStem(legacy).files.map((file) => file.path));
    }
    return [...new Set(files)];
  }

  /** Get or create a session, loading only the transcript tail from disk on
   *  first access. Older messages stay on disk (see searchTranscript). */
  get(key: string): Session {
    if (this.readOnly) throw new Error("Use readSnapshot/readHistoryFiles for read-only access");
    // Before the cache lookup: a migration that moves this key's files drops
    // the cached session, so the reload below sees the new files. Left to
    // `safeKey`, it would run inside `append` after the seq was taken from the
    // stale tail. For a settled key this is a `Set.has`.
    //
    // A key whose own active file is known to hold another key's history, not
    // yet quarantined, gets an empty session. Every other deferral serves what
    // is on disk, which is almost certainly the key's own.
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

    this.rotator.maybeRotate(key);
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

  /** Append a message to the session and its transcript file. */
  append(key: string, message: SessionMessage): void {
    if (this.readOnly) throw new Error("Read-only session store");
    const session = this.get(key);

    if (message.seq == null) {
      const lastSeq = this.getLastSeq(session);
      message.seq = lastSeq + 1;
    }

    session.messages.push(message);
    session.updatedAt = message.timestamp;

    const file = this.transcriptPath(key);
    appendLinesSync(file, JSON.stringify(message) + "\n");

    // Every transcript write passes through here, so this is the watch feed's
    // one publishing point.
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

    // Keep the in-memory cache bounded to the tail, and take the amortized
    // chance to rotate old months out of the active file.
    if (session.messages.length > this.tailLimit * 2) {
      session.messages.splice(0, session.messages.length - this.tailLimit);
      this.rotator.maybeRotate(key);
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

  /** Search a compaction archive by SDK session id; see `searchArchive` in transcript-search.ts. */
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

  /** The highest seq in the session's own sequence (sidecars excluded). */
  private getLastSeq(session: Session): number {
    // The max over the tail, not the newest record's: a hand-edited transcript
    // can hold seqs out of order, and a seq handed out twice is data loss
    // (rotation drops a record whose seq it has already archived).
    //
    // Sidecar records are skipped: seq is unique only within the active file
    // and its rotations, and the rotation dedupe cannot see a sidecar.
    let max: number | null = null;
    for (let i = session.messages.length - 1; i >= 0; i--) {
      const msg = session.messages[i];
      if (this.sidecarMessages.has(msg)) continue;
      const seq = usableSeq(msg);
      if (seq !== null && (max === null || seq > max)) max = seq;
    }
    if (max !== null) return max;
    // No seq in the tail: rotation may have moved every message into archives
    // (a session idle across a month boundary). Continue from the max of the
    // newest archive that has one, so seq stays monotonic.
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
   * The active Claude session id for a key. Its callers open the Claude SDK's
   * files under this id, so a key linked on another runtime answers undefined;
   * see `getSessionLink` and `hasSessionLink` for the runtime-neutral questions.
   */
  getSdkSessionId(key: string): string | undefined {
    // Re-read to pick up external changes (e.g. `tomo sessions clear`).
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
   * `runtime`, else the one parked for it. What to resume when opening a
   * session on `runtime`.
   */
  sessionIdOn(key: string, runtime: RuntimeId): string | undefined {
    const link = this.getSessionLink(key);
    if (link?.runtime === runtime) return link.id;
    const entry = this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null);
    return entry && this.resumable(entry) ? parkedLink(entry, runtime)?.id : undefined;
  }

  /** The last transcript seq the session parked for `runtime` had seen, if one is parked. */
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
   * (`SessionEntry.startSeq`), or undefined when none is on record. The latest
   * on any of the key's entries, retired ones included: a link cleared by
   * something other than /new leaves no active entry until the next one, which
   * carries it on.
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
   * begins (`SessionEntry.startSeq`, the last seq now) on the key's active
   * entry, or a metadata-only stub when `/new` left none. A seq, not a time,
   * so clocks and expiry do not matter. Bookkeeping: if the save fails, a
   * first switch falls back to the start recorded before.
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
   * runtime in SESSION_RUNTIMES. Every caller asking "is there a conversation"
   * uses this, so they agree.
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

  /** The key's active registry entry. */
  getEntry(key: string): SessionEntry | undefined {
    this.loadRegistry();
    this.noteStaleRead("getEntry");
    return this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null);
  }

  /** Link a new runtime session to a channel key. `runtime` is the runtime
   *  `sessionId` belongs to; it replaces the one of any link it supersedes. */
  setSdkSessionId(key: string, sessionId: string, replaces?: string, runtime: RuntimeId = DEFAULT_RUNTIME): void {
    this.mutateRegistry("setSdkSessionId", "link", () => {
      // The entry was linked to `replaces` (an id chosen before the first turn)
      // and the SDK ran it under another id: the same conversation, so the
      // entry is corrected in place and keeps its title, participants and
      // stats.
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
      // A metadata-only stub (from setChatTitle or addParticipant before any SDK
      // session, e.g. a freshly summoned group) is upgraded in place so its
      // title and participants survive.
      const stub = this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null && !e.sdkSessionId);
      if (stub) {
        stub.sdkSessionId = sessionId;
        setEntryRuntime(stub, runtime);
        stub.usageBaseline = this.takeLinkBaseline(key, sessionId);
        stub.lastActiveAt = Date.now();
        this.saveRegistry();
        return;
      }

      // A new id on the same runtime, with links parked for other runtimes:
      // they stay with the key. Retire and relink in one write, since a crash
      // between two saves would strand the parked links on the retired entry.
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

      // Unlink any existing session. Nested in our (re-entrant) lock before we
      // mutate anything, so its own save publishes a consistent state.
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
      // A replaced link is not a new conversation (only /new marks one).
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
   * Move a key's conversation onto runtime `to`. The active link is parked
   * (with `seenSeq`, the last transcript seq its session has seen, and its
   * usage baseline) and the link parked for `to` becomes active. With none
   * parked for `to`, the entry is left as a stub for the new runtime's first
   * `setSdkSessionId` to fill. Title, participants, reply target and stats stay:
   * it is the same conversation.
   *
   * Returns the link now active for `to` (and the seq its session had seen when
   * parked), or `id: undefined` when the caller's `setSdkSessionId` must link
   * one. Nothing is written when nothing moves: no entry, already on `to`, or
   * an entry on a runtime this build does not know.
   *
   * `startId`: the id of the session `to` starts on, if the caller has one.
   * Used only when nothing is parked for `to`, and linked in the same write so
   * no stub holds only a parked link (a build from before parked links would
   * take it for empty and link over it). Pass it when you can.
   *
   * An active link beside a parked one of its own runtime is an older build's
   * doing. The active one ran last, so it is parked; the other is retired like
   * any replaced link (its own unlinked entry), never dropped, so its file
   * still expires.
   *
   * Linking another runtime's session without calling this first gets
   * `setSdkSessionId`'s usual replacement: the old link is retired, not parked.
   *
   * `handoff`: what the session of `to` is owed (`SessionEntry.handoff`),
   * recorded in the same write when this is a switch (the active link was
   * another runtime's, or there was none and `to`'s comes back from parking).
   * Every move removes any earlier hand-off, so it always names the runtime now
   * active.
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
   * built as a new list: a failed save must not leave it in memory for a later
   * save to publish. (`mutateRegistry` re-reads after a failed link change,
   * but not while holding unsaved bookkeeping.)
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
   * Add usage to the session's cost and token totals: each usage-ledger row as
   * it lands (agent.ts recordUsage, so the totals follow the ledger), and a
   * model call made for it outside its SDK session (a forced compaction's
   * summary). Context, query count and usage baseline are left alone.
   */
  addOutsideUsage(key: string, u: UsageDelta): void {
    this.mutateRegistry("addOutsideUsage", "bookkeeping", () => {
      const entry = this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null);
      if (!entry) {
        // A new session's first ledger row can land before its entry exists
        // (made at turn completion): held for its first stats update.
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

  /** Update session stats after a turn. */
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
    this.mutateRegistry("updateStats", "bookkeeping", () => {
      const entry = this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null);
      if (!entry) return;

      // Old entries may lack stats.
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
      // An estimated reading reports the window as 0 ("never seen one"): keep
      // the last real window, which a forced compaction right after a restart
      // needs (agent/force-compactor.ts).
      if (update.contextMax > 0 || !update.contextEstimated) entry.stats.contextMax = update.contextMax;
      entry.stats.contextEstimated = update.contextEstimated ?? false;
      if (update.contextBreakdown) {
        entry.stats.contextBreakdown = update.contextBreakdown;
      }
      // In the same write as the stats it was measured with: if the write is
      // skipped, the turn's cost was not recorded either, and the older
      // baseline charges it on the next resume.
      if (update.usageBaseline !== undefined) applyUsageBaseline(entry, update.usageBaseline);
      entry.lastActiveAt = Date.now();
      this.saveRegistryBestEffort("updateStats");
    });
  }

  /**
   * Persist the usage baseline from a usage-ledger row that has landed: the
   * only writer of a baseline besides the zero one a new link starts with
   * (setSdkSessionId). The registry copy is the resume fallback when the ledger
   * has no row, so it must never run ahead of the ledger: a turn whose row
   * failed to land stays owed by the next row. `null` drops it.
   */
  setUsageBaseline(key: string, baseline: UsageBaseline | null): void {
    this.mutateRegistry("setUsageBaseline", "bookkeeping", () => {
      const entry = this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null);
      // A new SDK session's first row can land before its id is linked
      // (setSdkSessionId runs at turn completion): held, so the link starts
      // from the row rather than from zero.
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

  /** Update the active entry's lastActiveAt. */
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
   * rollups and compaction on these files and nudge the key's live session, so
   * a key linked on another runtime is not listed, nor a parked Claude session
   * (nothing runs on it; `claudeSessionIdsOf` keeps its files from cleanup).
   * Metadata-only stubs are excluded: callers treat each pair as resumable.
   */
  listSdkSessionIds(): [string, string][] {
    // Reload so long-lived daemon paths see external changes such as
    // `tomo sessions clear`.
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

  /** Active registry entries, metadata-only stubs included. */
  listActiveEntries(): SessionEntry[] {
    this.loadRegistry();
    this.noteStaleRead("listActiveEntries");
    return this.registry.filter((e) => e.unlinkedAt === null);
  }

  /** Every registry entry, unlinked ones included. */
  listAllSessions(): SessionEntry[] {
    this.loadRegistry();
    this.noteStaleRead("listAllSessions");
    return [...this.registry];
  }

  /** Unlink a session; it is deleted after the TTL. A metadata-only stub has no
   *  SDK file to expire and is removed outright. */
  clearSdkSessionId(key: string): void {
    this.mutateRegistry("clearSdkSessionId", "link", () => {
      const now = Date.now();
      // A stub we refused to drop (below) must not expire either: that is the
      // same forgetting, 30 days later.
      let deferredStub = false;
      this.registry = this.registry.filter((entry) => {
        if (entry.channelKey === key && entry.unlinkedAt === null && !entry.sdkSessionId && !hasParkedLinks(entry)) {
          // Record the legacy-stem ownership before the entry goes (see
          // LegacyStemLedgerFile). If that fails the stub stays: it costs nothing,
          // and the next `clearSdkSessionId` or start retries.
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
   * Retire a poisoned SDK resume chain, keeping the routing and group metadata.
   * For an SDK JSONL that likely ended mid-turn (e.g. a query timeout):
   * resuming it can continue stale tool work, but the title, participants and
   * reply target are still valid.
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
        // Once the retired copy expires, this stub is all that remembers the raw
        // key an identity's removal restores cron jobs to.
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

  /** Delete expired unlinked sessions and their SDK JSONL files. */
  private cleanupExpired(): void {
    // Runs from the constructor, so it must not throw. As bookkeeping, an
    // unreadable registry or a lock held elsewhere skips it, so SDK files
    // (deleted irreversibly) are never deleted off a registry that did not read.
    this.mutateRegistry("cleanupExpired", "bookkeeping", () => this.cleanupExpiredLocked());
  }

  private cleanupExpiredLocked(): void {
    const now = Date.now();
    const sdkDir = this.sdkSessionsDir;
    // Not ours to expire: an entry on a runtime this build does not know, or one
    // holding a session (linked or parked) of a runtime this build runs nothing
    // on. Nothing here can delete that session from its runtime's store, and
    // forgetting the entry would leave nothing naming it; it stays, with its
    // parked Claude file. Deleting expired OpenCode sessions belongs here once
    // written; one parked id can be on several entries (an older build's
    // rewind clones the entry), so it must check survivors like
    // stillReferenced below.
    const expired = this.registry.filter((e) => e.expiresAt !== null && e.expiresAt <= now && entryRuntime(e) !== undefined && !holdsUnrunnableLink(e));
    const deletedFiles = new Set<string>();

    // The Claude SDK files an expired entry leaves: its own session's and a
    // parked Claude session's. Stubs have none (an empty id would alias every
    // other stub in the stillReferenced check).
    const leftBehind = expired.flatMap((entry) => claudeSessionIdsOf(entry).map((sessionId) => ({ entry, sessionId })));
    for (const { entry, sessionId } of leftBehind) {
      // Keep the file while a surviving entry references the id (shared after
      // migrateSessionKey, unlinked but not expired, parked elsewhere, or kept
      // as another runtime's).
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
        } catch (err) {
          log.warn({ err, sessionId }, "Failed to delete expired SDK session file");
        }
      }
    }

    if (expired.length > 0) {
      // Record ownership before forgetting (see LegacyStemLedgerFile). If the
      // ledger cannot be written the entries stay: the next start redoes this
      // pass, and the SDK files already unlinked were expired anyway.
      const forgotten = expired.flatMap((e) => [e.channelKey, ...(e.migratedFrom ? [e.migratedFrom] : [])]);
      if (!this.ledger.remember(forgotten)) return;

      this.registry = this.registry.filter((e) => !expired.includes(e));
      // Best effort: a throw here would fail the constructor and stop the
      // daemon over housekeeping. Entries left on disk then name deleted SDK
      // files, which is harmless and swept again next start.
      this.saveRegistryBestEffort("cleanupExpired");
      log.info({ count: expired.length }, "Cleaned up expired sessions");
    }
  }

  // --- Reply target for unified sessions ---

  /** The persisted reply target for a session key. */
  getReplyTarget(key: string): ReplyTarget | undefined {
    this.loadRegistry();
    this.noteStaleRead("getReplyTarget");
    const entry = this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null);
    return entry?.replyTarget;
  }

  /**
   * Has `key` ever had a registry entry: active, unlinked, or forgotten?
   * Forgetting a key records it in the legacy-stem ledger first, so this
   * survives `/new`, resets, restarts and expiry. An unreadable ledger answers
   * `true`: callers use this to refuse an automatic merge, so it fails closed.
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
    // Runs on every inbound DM: an unchanged target is answered from the cache,
    // without the lock or a write.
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
    // On the inbound path, before the message is appended: a throw here would
    // silently drop the message. Runs on every group message, and nearly
    // always learns nothing new, hence the cached fast path.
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
   * The active entry as the registry file holds it now, for a bookkeeping
   * mutator's "nothing to change" fast path. `loadRegistry()` re-reads unless
   * the file is the one this process last read or wrote under the lock, so a
   * hit describes the latest published registry. Undefined while the registry
   * is unreadable or holds an unsaved change, so those go through
   * `mutateRegistry`.
   *
   * A writer mid-cycle elsewhere has not published yet; answering before its
   * rename is a valid ordering, and a no-op writes nothing it could undo.
   */
  private cachedActiveEntry(key: string): SessionEntry | undefined {
    if (this.readOnly) return undefined;
    this.loadRegistry();
    if (this.registryLoadError !== null || this.registryIo.dirty) return undefined;
    return this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null);
  }

  /** The key's active entry, or a new metadata-only stub (empty sdkSessionId),
   *  so a group's title and participants persist before its first turn.
   *  setSdkSessionId upgrades the stub in place. */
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

  /** Re-key a session (unifying a channel session into the owner's). */
  migrateSessionKey(oldKey: string, newKey: string): void {
    this.mutateRegistry("migrateSessionKey", "link", () => this.migrateSessionKeyLocked(oldKey, newKey));
  }

  private migrateSessionKeyLocked(oldKey: string, newKey: string): void {
    const idx = this.registry.findIndex((e) => e.channelKey === oldKey && e.unlinkedAt === null);
    if (idx === -1) return;
    const entry = this.registry[idx];

    // Never two active entries under one key: readers take the first match,
    // so a second would fork the conversation. A metadata-only stub (e.g. the
    // owner's entry pre-created at init) is folded into the adopted entry; a
    // linked session is never overwritten.
    const existingIdx = this.registry.findIndex((e) => e.channelKey === newKey && e.unlinkedAt === null);
    const existing = existingIdx === -1 ? undefined : this.registry[existingIdx];
    if (existing && (existing.sdkSessionId || hasParkedLinks(existing))) {
      throw new Error(`cannot re-key session ${oldKey} to ${newKey}: ${newKey} already has a linked session`);
    }

    // Settle the old key's filenames before the entry is re-keyed: the renames
    // below move what `transcriptPath(oldKey)` names, and the ownership check
    // must see `oldKey` still on its entry. Unsettled means it is not known
    // which files are `oldKey`'s, and re-keying is irreversible, so refuse;
    // callers of a link mutator handle the throw (`OwnerRouter.maybeMigrate`
    // keeps routing to the old key and retries).
    if (!this.legacyTranscripts.ensureTranscriptMigrated(oldKey)) {
      throw new Error(
        `cannot re-key session ${oldKey} to ${newKey}: its legacy transcript migration has not settled`,
      );
    }

    // Before anything moves: a notes database that cannot be opened refuses the
    // re-key while it can still be retried.
    this.pendingNotes.assertReady();

    // Re-keying makes the registry forget `oldKey` (`migratedFrom` is kept only
    // for a non-DM→DM unification), so record its legacy stem first and refuse
    // if that fails (see LegacyStemLedgerFile). A refused unification is loud
    // and retried; a missing row lets another key silently adopt this one's
    // messages.
    if (!this.ledger.remember([oldKey])) {
      throw new Error(
        `cannot re-key session ${oldKey} to ${newKey}: its legacy transcript stem ownership could not be recorded`,
      );
    }

    // Re-key in place, leaving no unlinked copy under oldKey to clutter
    // `sessions list`.
    const now = Date.now();
    this.registry[idx] = {
      // The stub's metadata (reply target, title) fills in only what the
      // adopted entry lacks; the adopted session's own state wins.
      ...(existing ? stubMetadata(existing) : {}),
      ...entry,
      channelKey: newKey,
      lastActiveAt: now,
      // The raw key leaves the registry here, and identity removal restores
      // to it.
      ...(isDmSessionKey(newKey) && !isDmSessionKey(oldKey)
        ? { migratedFrom: entry.migratedFrom ?? oldKey }
        : {}),
    };

    // Move the transcript and its rotation archives so readers of newKey keep
    // the old history. A taken destination makes the old file a read-only
    // sidecar (`carryOntoBase`), which `transcriptReadSet` still reads.
    if (existing) this.registry.splice(this.registry.indexOf(existing), 1);

    const oldStem = this.safeKey(oldKey);
    const newStem = this.safeKey(newKey);
    const sidecars: string[] = [];
    for (const { from, base, sidecarOnly } of this.files.transcriptFamilyMoves(oldStem, newStem)) {
      const landed = this.files.carryOntoBase(from, base, sidecarOnly);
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

    // Drop the cache for both keys: the old one is gone, and the new one's
    // files just changed under it.
    this.dropCachedSession(oldKey);
    this.dropCachedSession(newKey);

    this.saveRegistry();
    log.info({ oldKey, newKey, sdkSessionId: entry.sdkSessionId }, "Session migrated to unified key");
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
   * Old pending notes files moved aside that the owner has not been told about
   * (undefined: none). Kept on disk until the notice is sent, so a restart in
   * between still sends it.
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

  // --- Transcripts ---

  /**
   * The filename stem for `key`, after the legacy migration for it ran. Every
   * transcript path is built here, so no call site can skip the migration; the
   * main trigger is `get()`, and a settled key costs a `Set.has`.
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
    return this.files.archivesForStem(this.safeKey(key));
  }

  /**
   * Every file a read of `key`'s history covers, in filename order: the active
   * file, its legacy sidecars, then each rotation archive (newest month first)
   * with its sidecars, each tagged with whether it is a sidecar.
   *
   * With a sidecar present, filename order is not time order: a re-key
   * sidecars a transcript that ran in parallel with the one it lands beside,
   * and a legacy file an unmigrated process kept appending to is newer than
   * parts of the archive beside it. So with `hasSidecars`, `searchTranscript`
   * has no cross-file early exit, `loadTranscript` sorts what it merged, and
   * `transcriptCreatedAt` takes a minimum. Without one the order is
   * chronological and the cheap paths run.
   *
   * The months come from `familyMonths` (archives and archive sidecars both).
   * The writers' list (`transcriptPath` + `archivesForStem`) must stay strictly
   * narrower than this one.
   */
  private transcriptReadSet(key: string): { files: TranscriptReadFile[]; hasSidecars: boolean; listed: boolean } {
    const stem = this.safeKey(key);
    return this.files.readSetForStem(stem);
  }

  /** Forget a cached session whose files moved underneath it, including the
   *  withheld-session bookkeeping and the rotation skip. */
  private dropCachedSession(key: string): void {
    this.sessions.delete(key);
    this.rotator.forget(key);
    this.legacyTranscripts.transcriptWithheld.delete(key);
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
      registryPath: this.registryIo.path,
      registryLockPath: this.registryIo.lockPath,
      registry: () => this.registry,
      registryLoadError: () => this.registryLoadError,
      loadRegistry: () => this.loadRegistry(),
      transcriptPath: (key) => this.transcriptPath(key),
      dirNames: () => this.files.dirNames(),
      legacySidecarsFor: (base, names) => this.files.legacySidecarsFor(base, names),
      quarantinedNamesFor: (stem, names) => this.files.quarantinedNamesFor(stem, names),
      transcriptFamilyMoves: (from, to) => this.files.transcriptFamilyMoves(from, to),
      carryOntoBase: (from, base, sidecarOnly) => this.files.carryOntoBase(from, base, sidecarOnly),
      dropCachedSession: (key) => this.dropCachedSession(key),
    };
  }

  /** Load the last tailLimit messages of the active transcript, plus as much
   *  of its legacy sidecars as the remaining room allows.
   *
   *  Sidecars fill from the newest backwards, and the merge is ordered by the
   *  records' timestamps: a sidecar is not necessarily older than the file
   *  beside it (see `transcriptReadSet`), and `session.updatedAt` reads the
   *  last record. Sidecar records go into `sidecarMessages` for `getLastSeq`.
   *  With no sidecar this is one tail read and no sort.
   */
  private loadTranscript(key: string): SessionMessage[] {
    const stem = this.safeKey(key);
    const messages = readJsonlTailSync<SessionMessage>(join(this.dir, `${stem}.jsonl`), this.tailLimit);
    if (messages.length >= this.tailLimit) return messages;
    // A reader: a directory it cannot list serves the active tail alone.
    const sidecarFiles = this.files.legacySidecarsFor(stem, this.files.listDir() ?? []).reverse();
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
   *  Without a sidecar the read set is chronological: walk oldest first and stop
   *  at the first file with a record (an empty file is not "no history"). With
   *  one, take the minimum over every file's first record. */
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
        // Only a fallback: an unplaceable record must not win the minimum (a
        // `timestamp: 0` legacy row always would).
        if (unplaceable === undefined && first.timestamp !== undefined) unplaceable = first.timestamp;
        continue;
      }
      if (oldest === undefined || usable < oldest) oldest = usable;
    }
    return oldest ?? unplaceable;
  }

  /** Count user messages in the active transcript and its newest legacy
   *  sidecar, without retaining them. An approximate recent count for
   *  `/status`, bounded by rotation: archives are not counted, and only the
   *  newest sidecar is (sidecars never rotate, so all of them would grow
   *  without bound). */
  countRecentUserMessages(key: string): number {
    let count = 0;
    const stem = this.safeKey(key);
    const newestSidecar = this.files.legacySidecarsFor(stem, this.files.listDir() ?? []).slice(-1);
    for (const file of [join(this.dir, `${stem}.jsonl`), ...newestSidecar]) {
      for (const msg of iterateJsonlBackwardsSync<SessionMessage>(file)) {
        if (msg.role === "user") count++;
      }
    }
    return count;
  }

}

/** Only stored against the SDK session it was measured on; anything else drops it. */
function applyUsageBaseline(entry: SessionEntry, baseline: UsageBaseline | null): void {
  if (baseline && baseline.sdkSessionId === entry.sdkSessionId) entry.usageBaseline = baseline;
  else delete entry.usageBaseline;
}

/** The baseline of an SDK session nothing has been accounted for yet. */
function zeroUsageBaseline(sdkSessionId: string): UsageBaseline {
  return { sdkSessionId, totalCostUsd: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheCreated: 0 }, models: {} };
}
