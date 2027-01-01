import { mkdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { appendLinesSync, isEnoent, sweepStaleTempFiles } from "../fs-utils.js";
import type { OwedHandoff, ParkedLink, Session, SessionMessage, SessionEntry, SessionLink, LastSource, ReplyTarget, UsageBaseline, UsageDelta } from "./types.js";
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
import { readSaid } from "./said-blocks.js";
import { leftFromElsewhere } from "./main-conversation-line.js";
import * as transcriptSearch from "./transcript-search.js";
import type { RecallScanBudget, TranscriptRecall } from "./transcript-search.js";
import {
  claudeSessionId, claudeSessionIdsOf, emptyStats, entryRuntime, hasParkedLinks, holdsUnrunnableLink,
  owedHandoffOf, parkedLink, replyAtOf, showsAsReply, startSeqOf, setEntryRuntime, stubMetadata, warnOnce, type TranscriptReadFile,
} from "./store-support.js";

const UNLINKED_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** The ledger's critical section has the registry's profile, so the registry's budget. */
const LEGACY_STEM_LEDGER_LOCK_OPTIONS: FileLockOptions = { timeoutMs: 2_000 };

// Covers historyLimit user turns with margin while keeping months of history out of memory.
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
  /** Legacy sidecar messages: shown to the model, but another seq run, so `getLastSeq` skips them. Identity-keyed so the record is never changed. */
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
      /** False for a command that only looks: expired sessions are left for the daemon. An old or damaged registry is still migrated or recovered. */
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
    // the cached session, and inside `append` it would run after the seq was
    // taken from the stale tail. A key whose active file is known to hold
    // another key's history gets an empty session; other deferrals serve the disk.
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
      createdAt: this.transcriptCreatedAt(key) ?? messages[0]?.timestamp ?? Date.now(),
      updatedAt: messages.at(-1)?.timestamp ?? Date.now(),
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

    // Every record of Tomo's passes through here, on any channel: the one
    // point that knows a reply, a notice or an error became part of the
    // history. The time is the one a history page gives the record's last block.
    // What was left for a project from elsewhere is not said to the owner.
    if (message.role === "assistant" && !leftFromElsewhere(message) && showsAsReply(message.content)) {
      this.noteReply(key, readSaid(message.content, message.timestamp, message.said)?.at(-1)?.at ?? message.timestamp);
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
    // The max over the tail: a hand-edited transcript can hold seqs out of
    // order, and a seq handed out twice is lost at rotation. Sidecar records are
    // skipped (another seq run).
    let max: number | null = null;
    for (const msg of session.messages) {
      if (this.sidecarMessages.has(msg)) continue;
      const seq = usableSeq(msg);
      if (seq !== null && (max === null || seq > max)) max = seq;
    }
    if (max !== null) return max;
    // Every message may have rotated into archives: continue from the newest archive's max.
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

  /** Two sessions' queues and `also` in one database transaction (see PendingNotesStore.setBothWith). */
  setPendingNotesBothWith(a: string, aNotes: string[], b: string, bNotes: string[], also: () => void): void {
    this.pendingNotes.setBothWith(a, aNotes, b, bNotes, also);
  }

  // --- SDK Session Registry ---

  /** Claude links only: callers open the SDK's files under this id. Runtime-neutral: `getSessionLink`, `hasSessionLink`. */
  getSdkSessionId(key: string): string | undefined {
    // Re-read to pick up another process's changes (a CLI command).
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

  /** The active link when on `runtime`, else the one parked for it: what to resume on `runtime`. */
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

  /** Only if the entry still records this hand-off. Bookkeeping: a failed save at worst tells it once more. */
  settleHandoff(key: string, told: OwedHandoff): void {
    this.mutateRegistry("settleHandoff", "bookkeeping", () => {
      const entry = this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null);
      const owed = entry && owedHandoffOf(entry);
      if (!owed || owed.runtime !== told.runtime || owed.sinceSeq !== told.sinceSeq || owed.untilSeq !== told.untilSeq) return;
      delete entry.handoff;
      this.saveRegistry();
    });
  }

  /** The switching turn's input reached the new session: leave those records out, if the entry still records this hand-off. */
  skipHandoffInput(key: string, owed: OwedHandoff, skip: readonly number[]): void {
    this.mutateRegistry("skipHandoffInput", "bookkeeping", () => {
      const entry = this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null);
      const now = entry && owedHandoffOf(entry);
      if (!now || now.runtime !== owed.runtime || now.sinceSeq !== owed.sinceSeq || now.untilSeq !== owed.untilSeq) return;
      entry.handoff = { ...now, skip: [...new Set([...(now.skip ?? []), ...skip])] };
      this.saveRegistry();
    });
  }

  /** The latest on any of the key's entries, retired included: a link cleared other than by /new leaves no active entry until the next carries it on. */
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

  /**
   * A new active entry for `key` carries on what belongs to the key, not to the link: its `startSeq`
   * (see SessionEntry.startSeq) and its `lastReplyAt` (the history a new link shows is the same one).
   * Nothing for a key that has neither.
   */
  private carryKeyState(entry: SessionEntry, key: string): void {
    const seq = this.latestStartSeq(key);
    if (seq !== undefined) entry.startSeq = seq;
    const saidAt = this.latestReplyAt(key);
    if (saidAt !== undefined) entry.lastReplyAt = saidAt;
    this.pendingReplyAt.delete(key);
  }

  /** Times noted for a key that had no active entry yet (a new conversation's first blocks come before its link), until an entry carries them. In memory only. */
  private readonly pendingReplyAt = new Map<string, number>();

  /** The latest `lastReplyAt` any of the key's entries holds, retired ones included, or that waits for an entry. */
  private latestReplyAt(key: string): number | undefined {
    let latest = this.pendingReplyAt.get(key);
    for (const e of this.registry) {
      const at = e.channelKey === key ? replyAtOf(e) : undefined;
      if (at !== undefined && (latest === undefined || at > latest)) latest = at;
    }
    return latest;
  }

  /**
   * Tomo said something the conversation of `key` shows, at `at` (ms): a web block as it is emitted, or
   * a record as it is written (`append`). Forward only. Bookkeeping: skipped when the registry cannot be
   * written. For a key with no active entry none is made (an entry decides what the catalog lists): the
   * time waits for the key's next one.
   */
  noteReply(key: string, at: number): void {
    if (this.readOnly || !Number.isFinite(at) || at <= 0) return;
    const cached = this.cachedActiveEntry(key);
    if (cached && (replyAtOf(cached) ?? 0) >= at) return;
    this.mutateRegistry("noteReply", "bookkeeping", () => {
      const entry = this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null);
      if (!entry) {
        if ((this.pendingReplyAt.get(key) ?? 0) < at) this.pendingReplyAt.set(key, at);
        return;
      }
      if ((replyAtOf(entry) ?? 0) >= at) return;
      entry.lastReplyAt = at;
      this.saveRegistryBestEffort("noteReply");
    });
  }

  /**
   * `/new` with OpenCode on: the last seq now, on the active entry or a stub.
   * A seq, so clocks and expiry do not matter. Bookkeeping: on a failed save a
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

  /** A link on a runtime in SESSION_RUNTIMES. Every "is there a conversation" question uses this. */
  hasSessionLink(key: string): boolean {
    const link = this.getSessionLink(key);
    return link !== undefined && SESSION_RUNTIMES.includes(link.runtime);
  }

  /** False for a runtime this build does not know: the key reads as unlinked, the entry is left as is, warned once per key. */
  private resumable(entry: SessionEntry): boolean {
    if (entryRuntime(entry) !== undefined) return true;
    warnOnce(this.foreignRuntimeWarned, entry.channelKey, () => log.warn(
      { key: entry.channelKey, runtime: entry.runtime as unknown },
      "Session is linked on a runtime this build does not know; not resuming it (the registry entry is kept)",
    ));
    return false;
  }

  /** Undefined when never recorded, reset, or recorded for another SDK session id. */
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
      // Linked to `replaces` (chosen before the first turn), run by the SDK
      // under another id: the same conversation, corrected in place.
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
      // A metadata-only stub is upgraded in place so its title and participants survive.
      const stub = this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null && !e.sdkSessionId);
      if (stub) {
        stub.sdkSessionId = sessionId;
        setEntryRuntime(stub, runtime);
        stub.usageBaseline = this.takeLinkBaseline(key, sessionId);
        stub.lastActiveAt = Date.now();
        this.saveRegistry();
        return;
      }

      // Parked links stay with the key: retire and relink in one write, or a
      // crash between saves strands them on the retired entry.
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
        this.carryKeyState(relinked, key);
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

      // Retire the key's active entries (there is no stub left: it was
      // upgraded above) and link the new id in one write, so no kill between
      // two saves leaves the key with no active link.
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
      this.carryKeyState(linked, key);
      const retiredIds: string[] = [];
      const next = this.registry.map((e) => {
        if (e.channelKey !== key || e.unlinkedAt !== null) return e;
        const retired: SessionEntry = { ...e, unlinkedAt: now, expiresAt: now + UNLINKED_TTL_MS };
        delete retired.usageBaseline;
        retiredIds.push(retired.sdkSessionId);
        return retired;
      });
      this.saveRegistryAs([...next, linked]);
      for (const retiredId of retiredIds) {
        log.info({ key, sessionId: retiredId, expiresAt: new Date(now + UNLINKED_TTL_MS).toISOString() }, "Session unlinked, will be deleted in 30 days");
      }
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
   * Move a key's conversation onto runtime `to`: the active link is parked
   * (with `seenSeq` and its usage baseline) and `to`'s parked link becomes
   * active, or the entry is left as a stub for `setSdkSessionId` to fill.
   * Returns the link now active (`id: undefined`: the caller links one).
   * Nothing is written when nothing moves.
   *
   * `startId` is linked in the same write when nothing is parked for `to`, so
   * no stub holds only a parked link (an older build would link over it). An
   * active link beside a parked one of its own runtime is parked (it ran last)
   * and the other retired, never dropped, so its file still expires. `handoff`
   * is recorded in the same write on a real switch; every move clears an
   * earlier one.
   */
  switchRuntimeLink(key: string, to: RuntimeId, seenSeq: number, startId?: string, handoff?: HandoffRequest): { runtime: RuntimeId; id: string | undefined; seenSeq: number | undefined } {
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
        const set = parkActive(entry, from, activeId, seenSeq);
        if (set.retired) added.push(set.retired);
        parked[from] = set.link;
      }
      delete parked[to];
      const nextId = target?.id ?? startId ?? "";
      // A copy, swapped in whole: see saveRegistryAs.
      const moved: SessionEntry = { ...entry, sdkSessionId: nextId };
      // A stub carries no runtime (see SessionEntry.runtime).
      setEntryRuntime(moved, nextId ? to : DEFAULT_RUNTIME);
      const baseline = this.takeSwitchedBaseline(key, target, nextId);
      if (baseline) moved.usageBaseline = baseline;
      else delete moved.usageBaseline;
      if (Object.keys(parked).length > 0) moved.parked = parked;
      else delete moved.parked;
      const switching = activeId ? from !== to : target !== undefined;
      if (handoff && switching) moved.handoff = handoffRecord(to, handoff);
      else delete moved.handoff;
      this.saveRegistryAs([...this.registry.map((e) => e === entry ? moved : e), ...added]);
      log.info({ key, from, to, parkedId: activeId || undefined, resumedId: target?.id, startedId: target ? undefined : startId }, "Session moved to another runtime");
      return { runtime: to, id: nextId || undefined, seenSeq: target?.seenSeq };
    })!;
  }

  /** A failed save must not leave a link change in memory for a later save to publish. */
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

  /** Each usage-ledger row as it lands, and model calls outside the SDK session (a forced compaction's summary). Context, query count and baseline untouched. */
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
    /** The SDK's cumulative counters after the turn. `null` drops the baseline (totals just reset); absent leaves it. */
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
      // An estimated reading reports the window as 0: keep the last real one, which a forced compaction after a restart needs.
      if (update.contextMax > 0 || !update.contextEstimated) entry.stats.contextMax = update.contextMax;
      entry.stats.contextEstimated = update.contextEstimated ?? false;
      if (update.contextBreakdown) {
        entry.stats.contextBreakdown = update.contextBreakdown;
      }
      // Same write as its stats: if skipped, the older baseline charges the turn on the next resume.
      if (update.usageBaseline !== undefined) applyUsageBaseline(entry, update.usageBaseline);
      entry.lastActiveAt = Date.now();
      this.saveRegistryBestEffort("updateStats");
    });
  }

  /**
   * From a usage-ledger row that has landed. The registry copy is the resume
   * fallback when the ledger has no row, so it must never run ahead of the
   * ledger: a turn whose row failed stays owed by the next. `null` drops it.
   */
  setUsageBaseline(key: string, baseline: UsageBaseline | null): void {
    this.mutateRegistry("setUsageBaseline", "bookkeeping", () => {
      const entry = this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null);
      // A new session's first row can land before its id is linked: held, so the link starts from the row.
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

  /** The baseline of the link a switch makes active: its own, parked with it; a new link's (taken from the pending ones); none for a stub. */
  private takeSwitchedBaseline(key: string, target: ParkedLink | undefined, nextId: string): UsageBaseline | undefined {
    if (target?.usageBaseline) return target.usageBaseline;
    if (nextId && !target) return this.takeLinkBaseline(key, nextId);
    return undefined;
  }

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
   * Active Claude sessions only: callers compact these files and nudge the
   * live session. No other runtime's link, no parked session, no stub.
   */
  listSdkSessionIds(): [string, string][] {
    // Reload so long-lived daemon paths see another process's changes.
    this.loadRegistry();
    this.noteStaleRead("listSdkSessionIds");
    return this.registry
      .filter((e) => e.unlinkedAt === null && e.sdkSessionId && this.resumable(e) && claudeSessionId(e))
      .map((e) => [e.channelKey, e.sdkSessionId]);
  }

  /** While unreadable, readers answer from the last good state: a caller acting on absence must ask this first. */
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
          // Ledger before the entry goes; on failure the stub stays and the next clear or start retries.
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

  /** For an SDK JSONL that likely ended mid-turn: resuming could continue stale tool work. Routing and group metadata stay. */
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
        ...(entry.lastSource ? { lastSource: entry.lastSource } : {}),
        ...(entry.chatTitle ? { chatTitle: entry.chatTitle } : {}),
        ...(entry.participants ? { participants: [...entry.participants] } : {}),
        ...(entry.participantIds ? { participantIds: structuredClone(entry.participantIds) } : {}),
        // Once the retired copy expires, this stub is all that remembers the raw
        // key an identity's removal restores cron jobs to.
        ...(entry.migratedFrom ? { migratedFrom: entry.migratedFrom } : {}),
        ...(parked ? { parked } : {}),
        ...(startSeqOf(entry) !== undefined ? { startSeq: startSeqOf(entry) } : {}),
        ...(replyAtOf(entry) !== undefined ? { lastReplyAt: replyAtOf(entry) } : {}),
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
    // From the constructor, so it must not throw. As bookkeeping it skips on an
    // unreadable registry: SDK files are never deleted off one that did not read.
    this.mutateRegistry("cleanupExpired", "bookkeeping", () => this.cleanupExpiredLocked());
  }

  private cleanupExpiredLocked(): void {
    const now = Date.now();
    const sdkDir = this.sdkSessionsDir;
    // Not ours to expire: an unknown runtime's entry, or one holding a session
    // of a runtime this build runs nothing on (it stays, parked Claude file
    // too). Expiring OpenCode sessions, once written, must check survivors like
    // stillReferenced: one parked id can sit on several entries.
    const expired = this.registry.filter((e) => e.expiresAt !== null && e.expiresAt <= now && entryRuntime(e) !== undefined && !holdsUnrunnableLink(e));
    const deletedFiles = new Set<string>();
    // A file that is still there (a delete that failed with anything but ENOENT) keeps every entry naming it, so the next start tries again.
    const undeleted = new Set<string>();

    // Stubs have none: an empty id would alias every other stub below.
    const leftBehind = expired.flatMap((entry) => claudeSessionIdsOf(entry).map((sessionId) => ({ entry, sessionId })));
    for (const { entry, sessionId } of leftBehind) {
      // Kept while a surviving entry references the id, active or parked.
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

      try {
        unlinkSync(join(sdkDir, `${sessionId}.jsonl`));
        log.info({ sessionId }, "Deleted expired SDK session file");
      } catch (err) {
        if (!isEnoent(err)) {
          undeleted.add(sessionId);
          log.warn({ err, sessionId }, "Could not delete an expired SDK session file; its entry is kept and the next start tries again");
        }
      }
    }

    const forget = expired.filter((e) => !claudeSessionIdsOf(e).some((id) => undeleted.has(id)));
    if (forget.length > 0) {
      // Ledger before forgetting; if it fails the entries stay and the next start redoes this.
      const forgotten = forget.flatMap((e) => [e.channelKey, ...(e.migratedFrom ? [e.migratedFrom] : [])]);
      if (!this.ledger.remember(forgotten)) return;

      this.registry = this.registry.filter((e) => !forget.includes(e));
      // Best effort: housekeeping must not fail the constructor. Entries naming deleted files are swept next start.
      this.saveRegistryBestEffort("cleanupExpired");
      log.info({ count: forget.length }, "Cleaned up expired sessions");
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

  /** Active, unlinked or forgotten (the ledger survives /new and expiry). An unreadable ledger answers true: callers refuse an automatic merge on it. */
  hasEverHadEntry(key: string): boolean {
    this.loadRegistry();
    if (this.registry.some((e) => e.channelKey === key)) return true;
    const ledger = this.ledger.load();
    if (!ledger.ok) return true;
    return Object.values(ledger.stems).some((keys) => keys.includes(key));
  }

  /** A metadata-only stub when it never ran a turn: the owner's `dm:` entry is pre-created so every channel binds to it. */
  ensureEntry(key: string): void {
    this.mutateRegistry("ensureEntry", "bookkeeping", () => {
      const before = this.registry.length;
      this.ensureActiveEntry(key);
      if (this.registry.length !== before) this.saveRegistryBestEffort("ensureEntry");
    });
  }

  /** The owner wrote from the chat `target`: it is the reply target, and the last source again. No-op if unchanged. */
  setReplyTarget(key: string, target: ReplyTarget): void {
    // Runs on every inbound DM: an unchanged target is answered from the cache,
    // without the lock or a write.
    const cached = this.cachedActiveEntry(key);
    const same = (entry: SessionEntry): boolean => entry.lastSource === undefined
      && entry.replyTarget?.channelName === target.channelName && entry.replyTarget.chatId === target.chatId;
    if (cached && same(cached)) return;
    this.mutateRegistry("setReplyTarget", "bookkeeping", () => {
      const entry = this.ensureActiveEntry(key);
      if (same(entry)) return;
      entry.replyTarget = target;
      delete entry.lastSource;
      this.saveRegistryBestEffort("setReplyTarget");
    });
  }

  getLastSource(key: string): LastSource | undefined {
    this.loadRegistry();
    return this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null)?.lastSource;
  }

  /** The owner wrote from the app or the web UI; replies to a chat still go to `replyTarget`. No-op if unchanged. */
  setLastSource(key: string, source: LastSource): void {
    if (this.cachedActiveEntry(key)?.lastSource === source) return;
    this.mutateRegistry("setLastSource", "bookkeeping", () => {
      const entry = this.ensureActiveEntry(key);
      if (entry.lastSource === source) return;
      entry.lastSource = source;
      this.saveRegistryBestEffort("setLastSource");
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
    // On the inbound path before the append, so a throw would drop the message; nearly always a no-op, hence the cache.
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
   * For a bookkeeping mutator's "nothing to change" fast path: a hit describes
   * the latest published registry (`loadRegistry` re-reads unless the file is
   * the one last read or written under the lock). Undefined while unreadable
   * or holding an unsaved change.
   */
  private cachedActiveEntry(key: string): SessionEntry | undefined {
    if (this.readOnly) return undefined;
    this.loadRegistry();
    if (this.registryLoadError !== null || this.registryIo.dirty) return undefined;
    return this.registry.find((e) => e.channelKey === key && e.unlinkedAt === null);
  }

  /** The active entry, or a metadata-only stub so a group's title and participants persist before its first turn. */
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
    this.carryKeyState(entry, key);
    this.registry.push(entry);
    return entry;
  }

  /** Re-key a session (unifying a channel session into the owner's). */
  migrateSessionKey(oldKey: string, newKey: string): void {
    this.mutateRegistry("migrateSessionKey", "link", () => this.migrateSessionKeyLocked(oldKey, newKey));
  }

  private migrateSessionKeyLocked(oldKey: string, newKey: string): void {
    const idx = this.registry.findIndex((e) => e.channelKey === oldKey && e.unlinkedAt === null);
    const entry = this.registry[idx];
    if (entry === undefined) return;

    // Never two active entries under one key (readers take the first match).
    // A stub is folded into the adopted entry; a linked session is never overwritten.
    const existing = this.registry.find((e) => e.channelKey === newKey && e.unlinkedAt === null);
    if (existing && (existing.sdkSessionId || hasParkedLinks(existing))) {
      throw new Error(`cannot re-key session ${oldKey} to ${newKey}: ${newKey} already has a linked session`);
    }

    // Settle the old key's filenames first: the renames below move what
    // `transcriptPath(oldKey)` names. Unsettled, re-keying (irreversible) is
    // refused; `OwnerRouter.maybeMigrate` keeps the old key and retries.
    if (!this.legacyTranscripts.ensureTranscriptMigrated(oldKey)) {
      throw new Error(
        `cannot re-key session ${oldKey} to ${newKey}: its legacy transcript migration has not settled`,
      );
    }

    // Before anything moves: a notes database that cannot be opened refuses the
    // re-key while it can still be retried, and so does a transcript family
    // that cannot be listed whole.
    this.pendingNotes.assertReady();
    const oldStem = this.safeKey(oldKey);
    const newStem = this.safeKey(newKey);
    const moves = this.files.transcriptFamilyMoves(oldStem, newStem);

    // The registry forgets `oldKey`, so record its legacy stem first and refuse
    // on failure: a missing row lets another key adopt this one's messages.
    if (!this.ledger.remember([oldKey])) {
      throw new Error(
        `cannot re-key session ${oldKey} to ${newKey}: its legacy transcript stem ownership could not be recorded`,
      );
    }

    // Re-key in place, leaving no unlinked copy under oldKey to clutter
    // `sessions list`.
    const now = Date.now();
    const lastSaid = [replyAtOf(entry), existing ? replyAtOf(existing) : undefined]
      .reduce<number | undefined>((a, b) => (b !== undefined && (a === undefined || b > a) ? b : a), undefined);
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
      // Both histories are read under the new key from here on.
      ...(lastSaid !== undefined ? { lastReplyAt: lastSaid } : {}),
    };

    // A taken destination makes the old file a read-only sidecar (`carryOntoBase`).
    if (existing) this.registry.splice(this.registry.indexOf(existing), 1);

    const sidecars: string[] = [];
    for (const { from, base, sidecarOnly } of moves) {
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

  /** Kept on disk until the owner is told, so a restart in between still tells. Undefined: none. */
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

  /** Every transcript path is built here, so no call site can skip the legacy migration. */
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
   * Every file a read of `key`'s history covers: the active file, its legacy
   * sidecars, then each rotation archive newest month first with its sidecars.
   * With `hasSidecars`, filename order is not time order (see src/sessions/AGENTS.md).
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

  /** `registry` and `registryLoadError` are reassigned by `loadRegistry`, so they are read through functions. */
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

  /** The active tail plus as much of the sidecars as room allows, newest first, merged by timestamp. No sidecar: one tail read, no sort. */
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

  /** Without a sidecar the read set is chronological: stop at the first file with a record. With one, the minimum over all. */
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

  /** Approximate, for `/status`: archives are not counted, and only the newest sidecar (sidecars never rotate). */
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

/** What a switch hands over: the records after `sinceSeq` up to `untilSeq`, said on another runtime, less the switching turn's own (`skip`). */
interface HandoffRequest { sinceSeq: number; untilSeq: number; skip?: readonly number[] }

/** The active link as a switch parks it, and the link of its own runtime already parked that it retires (never drops: its file must still expire). */
interface ParkedActive { link: ParkedLink; retired?: SessionEntry }

function parkActive(entry: SessionEntry, from: RuntimeId, activeId: string, seenSeq: number): ParkedActive {
  const key = entry.channelKey;
  const replaced = parkedLink(entry, from);
  let retired: SessionEntry | undefined;
  if (replaced && replaced.id !== activeId) {
    const now = Date.now();
    retired = {
      sdkSessionId: replaced.id, channelKey: key, createdAt: now, lastActiveAt: now,
      unlinkedAt: now, expiresAt: now + UNLINKED_TTL_MS, stats: emptyStats(),
    };
    setEntryRuntime(retired, from);
    log.warn({ key, runtime: from, retired: replaced.id, parked: activeId }, "Two sessions of one runtime on a key (an older build linked over a parked one); the parked one is retired");
  }
  const baseline = entry.usageBaseline;
  const link: ParkedLink = { id: activeId, seenSeq, ...(baseline && baseline.sdkSessionId === activeId ? { usageBaseline: baseline } : {}) };
  return retired ? { link, retired } : { link };
}

/** The hand-off owed to `to`'s session, recorded now. */
function handoffRecord(to: RuntimeId, handoff: HandoffRequest): OwedHandoff {
  return {
    runtime: to, sinceSeq: handoff.sinceSeq, untilSeq: handoff.untilSeq,
    ...(handoff.skip && handoff.skip.length > 0 ? { skip: [...handoff.skip] } : {}),
    at: Date.now(),
  };
}
