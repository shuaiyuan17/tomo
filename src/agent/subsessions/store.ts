import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { openTomoDb, sharedTomoDb, type TomoDb } from "../../db/index.js";
import { deleteMeta, isPlaceholder, metaValue } from "../../db/legacy.js";
import { log } from "../../logger.js";
import { taskSessionKey } from "../../sessions/keys.js";
import { storedProgress } from "./progress-schema.js";
import { parsePullRequestUrl } from "./pull-request-refs.js";
import { IllegalTransitionError, nextStatus, type SubsessionEvent, type TransitionTarget } from "./state-machine.js";
import {
  type AcpTaskState,
  ATTACHMENTS_MAX,
  type SubsessionAttachment,
  type SubsessionEarlierReport,
  OWNER_MESSAGE_IDS_KEEP,
  OWNER_MESSAGE_MARKER,
  PAUSE_KINDS,
  type PauseKind,
  type QuotaPass,
  COMPACTIONS_KEEP,
  CONVERSATION_KEEP,
  DONE_STEPS_KEEP,
  OPENED_PULL_REQUESTS_KEEP,
  UPDATES_KEEP,
  PLAN_MAX_STEPS,
  PLAN_STEP_MAX,
  PROGRESS_TEXT_MAX,
  STEP_RESULT_MAX,
  isTimestamp,
  oneLine,
  SENT_KEEP,
  SUBSESSION_STATUSES,
  TERMINAL_STATUSES,
  TRANSITION_LOG_KEEP,
  type SubsessionCompaction,
  type SubsessionPastReport,
  PAST_REPORTS_KEEP,
  type SubsessionInput,
  type SubsessionPlanStep,
  type SubsessionDoneStep,
  type SubsessionUpdate,
  type SubsessionRecord,
  type SubsessionStatus,
  type SubsessionTable,
  type InputOrigin,
  type ManagedRemoteState,
  type ManagedRepoState,
  unsettled,
} from "./types.js";

/**
 * The task table (`subsessions` rows plus `subsessions_state`), the reconcile
 * source for registry, cron and pending notes. Every read-modify-write is one
 * `BEGIN IMMEDIATE` transaction writing only changed rows. Never written reads
 * as `missing`; a database that cannot open or a row that does not parse is
 * `unreadable` and refuses everything, so the startup reconcile never sees "no
 * tasks". `data/subsessions.json` is never read for tasks; a table file there
 * is left with a warning (warnAboutLeftoverFiles).
 */
export type SubsessionStoreState = "ok" | "missing" | "unreadable";

export class SubsessionStoreError extends Error {
  constructor(message: string, override readonly cause?: unknown) {
    super(message);
    this.name = "SubsessionStoreError";
  }
}

export interface CreateTaskInput {
  parentKey: string;
  title: string;
  brief: string;
  projectTask?: SubsessionRecord["projectTask"];
  quote?: string[];
  /** `SubsessionRecord.origin`. */
  origin?: string;
  model?: string;
  effort?: string;
  /**
   * Run it on Claude Managed Agents, with this spend cap (US cents), and
   * this repository mounted. `pushBranch` names a write task's own branch
   * from the id it gets.
   */
  managed?: { budgetCents: number; repo?: Omit<ManagedRepoState, "pushBranch"> & { pushBranch?: (id: string) => string } };
  /** Run it in another vendor's agent CLI over ACP: the agent, and its working directory (`scratch`: the task's own, made by Tomo under this path with the id appended). */
  acp?: { agent: string; cwd: string; scratch?: boolean; readOnly?: boolean };
}

export interface TransitionOptions {
  reason?: string;
  /** Refuse unless the status read under the lock is one of these. */
  expectFrom?: readonly SubsessionStatus[];
  /** Field changes written in the same write as the status change. */
  patch?: (record: SubsessionRecord) => void;
  /**
   * Judged under the lock after the state machine allowed the event: a
   * non-empty answer refuses the transition (nothing is written) and comes
   * back as `refused`.
   */
  guard?: (record: SubsessionRecord) => string | undefined;
}

export type TransitionOutcome =
  | { ok: true; changed: boolean; from: SubsessionStatus; record: SubsessionRecord }
  | { ok: false; from: SubsessionStatus | null; record?: SubsessionRecord; refused?: string };

/**
 * `meta` row an earlier version's `tomo db export subsessions` (the rollback
 * export) set: that version imports the file over the rows at its next start.
 * This version never imports it, so the mark is cleared (see
 * clearRollbackMark): going back to that version after this one has written
 * must not put the exported, older tasks over the rows.
 */
const SUBSESSIONS_EXPORTED_KEY = "legacy_subsessions_exported";

export class SubsessionStore {
  readonly dbPath: string;
  private cached: SubsessionTable | null = null;
  private lastState: SubsessionStoreState | null = null;
  private leftoverFilesChecked = false;
  /** The rollback mark is known to be cleared and committed (see clearRollbackMark). */
  private rollbackMarkCleared = false;
  /** Writes made through this store, in order (see mutate's after-commit hook). */
  private writes = 0;
  private readonly now: () => number;
  /** Tests: an illegal transition throws instead of being logged and refused. */
  private readonly strict: boolean;
  /** Called after every successful write (the web UI's live sub-session list); never throws into a write. */
  private readonly onChange: (() => void) | undefined;

  /**
   * `path` is the old table file (`data/subsessions.json`): never imported,
   * only warned about when a real one is there; the database defaults to
   * `tomo.db` beside it.
   */
  constructor(readonly path: string, opts: { dbPath?: string; now?: () => number; strictTransitions?: boolean; onChange?: () => void } = {}) {
    this.dbPath = opts.dbPath ?? join(dirname(path), "tomo.db");
    this.now = opts.now ?? Date.now;
    this.strict = opts.strictTransitions ?? false;
    this.onChange = opts.onChange;
  }

  /** How the last read went. `null` before the first read. */
  state(): SubsessionStoreState | null {
    return this.lastState;
  }

  /** A fresh read (one consistent snapshot). Throws SubsessionStoreError when unreadable. */
  read(): SubsessionTable {
    const db = this.ready();
    return clone(this.readRows(db).table);
  }

  list(): SubsessionRecord[] {
    return this.read().tasks;
  }

  get(id: string): SubsessionRecord | undefined {
    return this.list().find((t) => t.id === id);
  }

  byKey(sessionKey: string): SubsessionRecord | undefined {
    return this.list().find((t) => t.sessionKey === sessionKey);
  }

  /** The last table read or written by this process, without touching disk (null before the first). */
  peek(): SubsessionTable | null {
    return this.cached ? clone(this.cached) : null;
  }
  create(input: CreateTaskInput): SubsessionRecord {
    return this.mutate((table) => {
      const id = `s${table.nextId}`;
      table.nextId += 1;
      const now = this.now();
      const record: SubsessionRecord = {
        id,
        sessionKey: taskSessionKey(id),
        parentKey: input.parentKey,
        title: input.title,
        brief: input.brief,
        ...(input.projectTask ? { projectTask: input.projectTask } : {}),
        ...(input.quote && input.quote.length > 0 ? { quote: input.quote } : {}),
        ...(input.origin ? { origin: input.origin } : {}),
        status: "queued",
        ...(input.model ? { model: input.model } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
        ...(input.managed ? { backend: "managed" as const, remote: managedRemote(id, input.managed) } : {}),
        ...(!input.managed && input.acp ? { backend: "acp" as const, acp: { agent: input.acp.agent, cwd: input.acp.scratch ? join(input.acp.cwd, id) : input.acp.cwd, ...(input.acp.scratch ? { scratch: true } : {}), ...(input.acp.readOnly ? { readOnly: true } : {}) } } : {}),
        createdAt: now,
        lastActivityAt: now,
        activeMs: 0,
        resumeNeeded: false,
        startDelivered: false,
        interruptStreak: 0,
        failStreak: 0,
        turnsWithoutProgress: 0,
        restartRequested: false,
        reportDelivered: false,
        compactPending: false,
        postCompactReminder: false,
        pendingInput: [],
        ownerMessageIds: [],
        conversation: [],
        conversationSeq: 0,
        mirrorSeenSeq: 0,
        nextInputSeq: 1,
        seenThrough: 0,
        sent: [],
        transitions: [{ at: now, from: null, to: "queued", event: "spawn" }],
      };
      const ack = record.projectTask?.messages.find(m => m.role === "assistant");
      if (ack) {
        record.conversation.push({ at: ack.at, seq: 1, from: "task", kind: "reply", text: ack.text, noted: true });
        record.mirrorSeenSeq = record.conversationSeq = 1;
      }
      table.tasks.push(record);
      log.info({ id, parentKey: input.parentKey, title: input.title }, "Sub-session created");
      return clone(record);
    });
  }

  /**
   * Change fields other than the lifecycle. `fn` must not touch `status`,
   * `waitingOn` or the transition log: those change only through
   * {@link transition}. Returns the updated record, or undefined when there is
   * no such task. A call that changes nothing writes nothing (and so fires no
   * onChange).
   */
  update(id: string, fn: (record: SubsessionRecord) => void): SubsessionRecord | undefined {
    let changed = true;
    return this.mutate((table) => {
      const record = table.tasks.find((t) => t.id === id);
      if (!record) { changed = false; return undefined; }
      const before = JSON.stringify(record);
      const { status, waitingOn } = record;
      const logLength = record.transitions.length;
      fn(record);
      if (record.status !== status || record.waitingOn !== waitingOn || record.transitions.length !== logLength) {
        throw new Error(`Sub-session ${id}: update() may not change the lifecycle; use transition()`);
      }
      tidy(record);
      changed = JSON.stringify(record) !== before;
      return clone(record);
    }, () => changed);
  }

  /**
   * The one place a task's status changes. Under the lock, reads the current
   * status, asks the state machine, and writes the result with `patch` in the
   * same write (compare-and-set: what was read is what is judged). An illegal
   * event is refused and logged (thrown when strict); a legal no-op ("same")
   * still applies `patch` and is not logged as a transition.
   */
  transition(id: string, event: SubsessionEvent, opts: TransitionOptions = {}): TransitionOutcome {
    return this.mutate((table): TransitionOutcome => {
      const record = table.tasks.find((t) => t.id === id);
      if (!record) {
        log.warn({ id, event }, "Sub-session transition refused: no such task");
        return { ok: false, from: null };
      }
      const from = record.status;
      if (opts.expectFrom && !opts.expectFrom.includes(from)) {
        log.info({ id, event, from, expected: opts.expectFrom }, "Sub-session transition skipped: status changed meanwhile");
        return { ok: false, from, record: clone(record) };
      }
      const target = nextStatus(from, record.waitingOn, event);
      if (target === null) {
        if (this.strict) throw new IllegalTransitionError(id, from, event);
        log.warn({ id, event, from, waitingOn: record.waitingOn, reason: opts.reason }, "Sub-session transition refused: not allowed from this status");
        return { ok: false, from, record: clone(record) };
      }
      const refused = opts.guard?.(record);
      if (refused) {
        log.info({ id, event, from, refused }, "Sub-session transition refused by its guard");
        return { ok: false, from, record: clone(record), refused };
      }
      const now = this.now();
      if (target !== "same") moveToStatus(record, from, target, event, opts.reason, now);
      record.lastActivityAt = now;
      opts.patch?.(record);
      dropOutOfStateFields(record);
      if (record.status !== (target === "same" ? from : target.status)) {
        throw new Error(`Sub-session ${id}: a transition patch may not change the status`);
      }
      tidy(record);
      return { ok: true, changed: target !== "same", from, record: clone(record) };
    });
  }

  /**
   * Make sure no new task gets an id at or below `n` (`s<n>`). For ids the
   * registry still holds while the table lost them: reusing one would put a
   * new task on an old task's conversation.
   */
  reserveIdsThrough(n: number): void {
    this.mutate((table) => { if (table.nextId <= n) table.nextId = n + 1; });
  }

  /** Drop records for good (terminal ones past retention). */
  remove(ids: readonly string[]): void {
    if (ids.length === 0) return;
    const drop = new Set(ids);
    this.mutate((table) => { table.tasks = table.tasks.filter((t) => !drop.has(t.id)); });
  }

  /** `changed`, when given, may skip the write: only for a table read cleanly ("ok"). */
  private mutate<T>(fn: (table: SubsessionTable) => T, changed?: () => boolean): T {
    const db = this.ready();
    return db.transaction(() => {
      const before = this.readRows(db);
      const table = clone(before.table);
      const out = fn(table);
      if (changed && !changed() && before.written) return out;
      writeRows(db, before, table);
      // Cache and notify once committed; inside another store's transaction (a
      // report note and its delivered mark), that is the outer commit.
      const written = clone(table);
      // The newest write's table wins the cache, whatever order the hooks
      // run in (a listener that writes from a hook commits a newer one).
      const mine = ++this.writes;
      db.afterCommit(() => {
        if (mine === this.writes) this.cached = written;
        this.lastState = "ok";
        try { this.onChange?.(); } catch (err) { log.warn({ err }, "Sub-session change listener failed"); }
      });
      return out;
    });
  }

  /** The database, opened. Throws SubsessionStoreError when it cannot be used. */
  private ready(): TomoDb {
    let db: TomoDb;
    try {
      db = sharedTomoDb(this.dbPath);
    } catch (err) {
      this.lastState = "unreadable";
      throw new SubsessionStoreError(`Sub-session table: Tomo's database ${this.dbPath} could not be opened`, err);
    }
    if (!this.leftoverFilesChecked) {
      this.leftoverFilesChecked = true;
      this.warnAboutLeftoverFiles();
    }
    if (!this.rollbackMarkCleared) {
      try {
        this.clearRollbackMark(db);
      } catch (err) {
        this.lastState = "unreadable";
        throw new SubsessionStoreError(`Sub-session table: could not clear an earlier version's rollback mark in ${this.dbPath}`, err);
      }
    }
    return db;
  }

  /** The table as stored, parsed. Throws SubsessionStoreError (and the state says unreadable) when a row does not parse. */
  private readRows(db: TomoDb): StoredTable {
    let stored: StoredTable;
    try {
      stored = readStored(db);
    } catch (err) {
      this.lastState = "unreadable";
      throw new SubsessionStoreError(`Sub-session table in ${this.dbPath} is unreadable`, err);
    }
    // Inside a write transaction what was read may still be rolled back:
    // the cache and the state follow only committed reads (and, for a
    // write, its after-commit hook).
    if (!db.inWriteTransaction()) {
      this.cached = stored.table;
      this.lastState = !stored.written ? "missing" : "ok";
    }
    return stored;
  }

  // --- The old file -------------------------------------------------------

  /**
   * Once per store: an old table file (or its `.bak`) at the old path is
   * left as it is and only warned about, never imported. It never keeps
   * sub-sessions off.
   */
  private warnAboutLeftoverFiles(): void {
    for (const file of [this.path, `${this.path}.bak`]) {
      if (isLeftoverTable(file)) {
        log.warn({ file }, "An old sub-session table file is at this path (left by a development build before 0.16, or by an earlier version's `tomo db export subsessions`). Tomo no longer imports it and leaves it as it is: the tasks in the database are the ones used. Move it away to silence this.");
      }
    }
  }

  /**
   * Clear the rollback mark an earlier version left (see
   * SUBSESSIONS_EXPORTED_KEY) before this store reads or writes. Inside
   * another write transaction the delete is part of it, so it commits or
   * rolls back together with whatever this store then writes there; only a
   * check made outside one (committed at once) is remembered. A delete that
   * fails refuses the call: a write must never commit while the mark stands.
   */
  private clearRollbackMark(db: TomoDb): void {
    if (metaValue(db, SUBSESSIONS_EXPORTED_KEY) !== undefined) {
      deleteMeta(db, SUBSESSIONS_EXPORTED_KEY);
      log.warn({ file: this.path }, "Cleared an earlier version's sub-session rollback mark; this version keeps the tasks in the database and does not import the exported file");
    }
    if (!db.inWriteTransaction()) this.rollbackMarkCleared = true;
  }

  /** Mark the table as possibly missing tasks (see `SubsessionTable.untrusted`). */
  markUntrusted(reason: "recovered" | "lost"): void {
    this.mutate((table) => { if (!table.untrusted) table.untrusted = { since: this.now(), reason }; });
  }

  /** The owner was told about the mark (see `SubsessionTable.untrusted`): called once the notice went out. */
  markNotified(): void {
    this.mutate((table) => { if (table.untrusted) table.untrusted.notified = true; });
  }

  /**
   * The owner checked the recovered table and says it is right (`/s trust`):
   * the `untrusted` mark and every `restored` mark go. The only way either
   * ends besides a live report or cancel of that one record: nothing clears
   * them on its own. Returns whether there was a mark to clear.
   */
  trust(): boolean {
    return this.mutate((table) => {
      const had = !!table.untrusted || table.tasks.some((t) => t.restored);
      for (const task of table.tasks) delete task.restored;
      delete table.untrusted;
      return had;
    });
  }

}

// --- Rows -----------------------------------------------------------------

interface StoredTable {
  table: SubsessionTable;
  /** Has the table been written at least once? (The state row exists.) */
  written: boolean;
  /** Each stored task's record as parsed, serialized: what a write compares against. */
  rows: Map<string, string>;
}

/** The table as stored, from one snapshot (the state row and the task rows never from two moments). */
function readStored(db: TomoDb): StoredTable {
  return db.snapshot(() => readStoredNow(db));
}

function readStoredNow(db: TomoDb): StoredTable {
  const state = db.get<{ next_id: number; untrusted: string | null }>("SELECT next_id, untrusted FROM subsessions_state WHERE one = 1");
  const records = db.all<{ record: string }>("SELECT record FROM subsessions ORDER BY seq").map((r) => JSON.parse(r.record) as unknown);
  const table = parseTable({
    version: 1,
    nextId: state ? Number(state.next_id) : 1,
    tasks: records,
    ...(state?.untrusted ? { untrusted: JSON.parse(state.untrusted) as unknown } : {}),
  });
  const rows = new Map(table.tasks.map((t) => [t.id, JSON.stringify(t)]));
  return { table, written: state !== undefined, rows };
}

/** Write what changed between `before` and `after`: changed and new rows, removed rows, the state row. */
function writeRows(db: TomoDb, before: StoredTable, after: SubsessionTable): void {
  const keep = new Set<string>();
  for (const task of after.tasks) {
    if (keep.has(task.id)) throw new Error(`Sub-session table: two tasks with id ${task.id}`);
    keep.add(task.id);
    const json = JSON.stringify(task);
    const prev = before.rows.get(task.id);
    if (prev === json) continue;
    if (prev === undefined) db.run("INSERT INTO subsessions (id, record) VALUES (?, ?)", task.id, json);
    else db.run("UPDATE subsessions SET record = ? WHERE id = ?", json, task.id);
  }
  for (const id of before.rows.keys()) if (!keep.has(id)) db.run("DELETE FROM subsessions WHERE id = ?", id);
  const untrusted = after.untrusted ? JSON.stringify(after.untrusted) : null;
  const prevUntrusted = before.table.untrusted ? JSON.stringify(before.table.untrusted) : null;
  if (!before.written || after.nextId !== before.table.nextId || untrusted !== prevUntrusted) {
    db.run("INSERT INTO subsessions_state (one, next_id, untrusted) VALUES (1, ?, ?) ON CONFLICT (one) DO UPDATE SET next_id = excluded.next_id, untrusted = excluded.untrusted",
      after.nextId, untrusted);
  }
}

/** Is there a file at `path` that is not the placeholder an earlier version left (best-effort; a file that will not read counts)? */
function isLeftoverTable(path: string): boolean {
  if (!existsSync(path)) return false;
  try {
    return !isPlaceholder(JSON.parse(readFileSync(path, "utf8")) as unknown, ["tasks", "nextId", "version"]);
  } catch {
    return true;
  }
}

/**
 * Task titles by id, read-only, for the web process's cost page: never
 * writes, and best-effort (an empty map when the database or the table is
 * not there yet).
 */
export function readSubsessionTitles(dbPath: string): Map<string, string> {
  const titles = new Map<string, string>();
  if (!existsSync(dbPath)) return titles;
  let db: TomoDb | null = null;
  try {
    db = openTomoDb(dbPath, { readOnly: true, allowNewerSchema: true });
    for (const row of db.all<{ id: string; title: unknown }>("SELECT id, title FROM subsessions")) {
      if (typeof row.title === "string") titles.set(row.id, row.title);
    }
  } catch { /* no titles */ } finally {
    db?.close();
  }
  return titles;
}

/**
 * Each sub-session's owning scope (`parentKey`: the owner's DM, a group, …) by
 * id, read like {@link readSubsessionTitles}: read-only, best-effort, empty
 * when the table can't be read.
 */
export function readSubsessionParents(dbPath: string): Map<string, string> {
  const parents = new Map<string, string>();
  if (!existsSync(dbPath)) return parents;
  let db: TomoDb | null = null;
  try {
    db = openTomoDb(dbPath, { readOnly: true, allowNewerSchema: true });
    for (const row of db.all<{ id: string; parent_key: unknown }>("SELECT id, parent_key FROM subsessions")) {
      if (typeof row.parent_key === "string") parents.set(row.id, row.parent_key);
    }
  } catch { /* none */ } finally {
    db?.close();
  }
  return parents;
}

/** Move `record` to `target` at `now`: bank its active time, set or clear the fields that belong to each status, log the change. */
function moveToStatus(record: SubsessionRecord, from: SubsessionStatus, target: TransitionTarget, event: SubsessionEvent, reason: string | undefined, now: number): void {
  if (from === "active" && record.activeSince !== undefined) {
    record.activeMs += Math.max(0, now - record.activeSince);
    delete record.activeSince;
    delete record.activeSeenAt;
  }
  record.status = target.status;
  if (target.status === "waiting") {
    record.waitingOn = target.waitingOn;
    if (reason) record.waitingReason = reason;
    else delete record.waitingReason;
  } else {
    delete record.waitingOn;
    delete record.waitingReason;
  }
  if (target.status === "active") { record.activeSince = now; record.activeSeenAt = now; }
  if (target.status === "finished" || target.status === "cancelled" || target.status === "failed" || target.status === "archived") {
    record.endedAt = now;
  } else {
    delete record.endedAt;
  }
  // An ended task never changes again, so nothing a backup held about it can be newer.
  if (TERMINAL_STATUSES.has(target.status)) delete record.restored;
  record.transitions.push({ at: now, from, to: target.status, event, ...(reason ? { reason } : {}) });
  log.info({ id: record.id, event, from, to: target.status, waitingOn: record.waitingOn, reason }, "Sub-session transition");
}

/** Drop what belongs to a state the task is no longer in, after a transition and its patch. */
function dropOutOfStateFields(record: SubsessionRecord): void {
  // A question handed to the main session stands only while the task
  // waits for its answer (the patch still sees it: the note that ends the
  // wait is marked as that answer).
  if (record.status !== "waiting" || record.waitingOn !== "owner") delete record.askViaMain;
  if (record.status !== "waiting" || record.waitingOn !== "external") delete record.waitingWithBackgroundWork;
  // Why a pause was made stands only while that pause does: not once the
  // task moved on, nor once it waits on a question instead.
  if (record.status !== "waiting" || record.waitingOn !== "owner" || record.askViaMain) delete record.pausedBy;
  // A quota go-ahead is for the work in hand, not for whatever a finished task is woken to do later.
  if (record.status === "finished" || TERMINAL_STATUSES.has(record.status)) delete record.quotaPass;
}

/**
 * Shape-check a table read from disk. Core fields must be right or the whole
 * read fails (the table is unreadable); fields added later are defaulted.
 * Exported for tests.
 */
export function parseTable(raw: unknown): SubsessionTable {
  if (!raw || typeof raw !== "object") throw new Error("not an object");
  const t = raw as Record<string, unknown>;
  if (t.version !== 1) throw new Error(`unknown version ${String(t.version)}`);
  if (typeof t.nextId !== "number" || !Number.isInteger(t.nextId) || t.nextId < 1) throw new Error("bad nextId");
  if (!Array.isArray(t.tasks)) throw new Error("tasks is not an array");
  const tasks = t.tasks.map((entry, i) => parseRecord(entry, i));
  const untrusted = parseUntrusted(t.untrusted);
  return { version: 1, nextId: t.nextId, tasks, ...(untrusted ? { untrusted } : {}) };
}

function parseUntrusted(raw: unknown): SubsessionTable["untrusted"] {
  if (raw === undefined) return undefined;
  const u = raw as Record<string, unknown> | null;
  // Present but malformed still means "do not trust": never dropped silently.
  const since = u && typeof u.since === "number" && Number.isFinite(u.since) ? u.since : 0;
  const reason = u && u.reason === "lost" ? "lost" : "recovered";
  return { since, reason, ...(u && u.notified === true ? { notified: true as const } : {}) };
}

function parseRecord(raw: unknown, index: number): SubsessionRecord {
  if (!raw || typeof raw !== "object") throw new Error(`task ${index} is not an object`);
  const r = raw as Record<string, unknown>;
  const str = (k: string) => {
    if (typeof r[k] !== "string") throw new Error(`task ${index}: ${k} is not a string`);
    return r[k] as string;
  };
  const num = (k: string, fallback: number) => (typeof r[k] === "number" && Number.isFinite(r[k]) ? r[k] as number : fallback);
  const status = str("status") as SubsessionStatus;
  if (!(SUBSESSION_STATUSES as readonly string[]).includes(status)) throw new Error(`task ${index}: unknown status ${status}`);
  const id = str("id");
  const createdAt = num("createdAt", 0);
  const pendingInput = parseInputs(r.pendingInput);
  const lastSeq = pendingInput.at(-1)?.seq ?? 0;
  const asked = parseAskViaMain(r.askViaMain, status, r.waitingOn);
  // `progress` (an older record's task_progress line) is dropped on read.
  const kept = { ...r };
  delete kept.progress;
  delete kept.restored;
  return {
    ...(kept as unknown as SubsessionRecord),
    id,
    sessionKey: str("sessionKey"),
    parentKey: str("parentKey"),
    title: str("title"),
    brief: str("brief"),
    status,
    createdAt,
    lastActivityAt: num("lastActivityAt", createdAt),
    activeMs: num("activeMs", 0),
    resumeNeeded: r.resumeNeeded === true,
    startDelivered: r.startDelivered === true,
    interruptStreak: num("interruptStreak", 0),
    failStreak: num("failStreak", 0),
    ...parseLastFailure(r.lastFailure),
    turnsWithoutProgress: num("turnsWithoutProgress", 0),
    restartRequested: r.restartRequested === true,
    reportDelivered: r.reportDelivered === true,
    compactPending: r.compactPending === true,
    postCompactReminder: r.postCompactReminder === true,
    ...parseContextFacts(r),
    pendingInput,
    nextInputSeq: Math.max(lastSeq + 1, Math.floor(num("nextInputSeq", 1))),
    seenThrough: Math.max(0, Math.floor(num("seenThrough", 0))),
    ...(typeof r.heldThrough === "number" && Number.isFinite(r.heldThrough) ? { heldThrough: Math.max(0, Math.floor(r.heldThrough)) } : { heldThrough: undefined }),
    ownerMessageIds: Array.isArray(r.ownerMessageIds) ? r.ownerMessageIds.filter((p): p is string => typeof p === "string") : [],
    conversation: Array.isArray(r.conversation) ? parseConversation(r.conversation) : [],
    conversationSeq: num("conversationSeq", 0),
    mirrorSeenSeq: num("mirrorSeenSeq", 0),
    // Never on an ended task (an older table could have marked one, which kept it from ever being cleaned up).
    ...(r.restored === true && !TERMINAL_STATUSES.has(status) ? { restored: true } : {}),
    ...(typeof r.activeAtOwnerInputMs === "number" && Number.isFinite(r.activeAtOwnerInputMs) ? { activeAtOwnerInputMs: r.activeAtOwnerInputMs } : { activeAtOwnerInputMs: undefined }),
    ...(Array.isArray(r.earlierReports)
      ? { earlierReports: (r.earlierReports as unknown[]).filter((e): e is SubsessionEarlierReport =>
        !!e && typeof e === "object" && typeof (e as { seq?: unknown }).seq === "number" && typeof (e as { text?: unknown }).text === "string")
        .map(({ attachments: files, ...e }) => { const attachments = parseAttachments(files); return { ...e, ...(attachments ? { attachments } : {}) }; }) }
      : { earlierReports: undefined }),
    ...parseReportFacts(r),
    ...(r.handedBack === true ? { handedBack: true } : { handedBack: undefined }),
    ...(typeof r.ownerAction === "string" && r.ownerAction.trim() ? { ownerAction: r.ownerAction } : { ownerAction: undefined }),
    ...(isTimestamp(r.ownerActionAt) ? { ownerActionAt: r.ownerActionAt } : { ownerActionAt: undefined }),
    ...parseProgressFacts(r),
    sent: Array.isArray(r.sent) ? r.sent as SubsessionRecord["sent"] : [],
    ...asked,
    waitingWithBackgroundWork: parseBackgroundMark(r, status),
    ...parsePausedBy(r.pausedBy, status, r.waitingOn, asked.askViaMain !== undefined),
    ...(status !== "finished" && !TERMINAL_STATUSES.has(status) && parseQuotaPass(r.quotaPass) ? { quotaPass: parseQuotaPass(r.quotaPass) } : { quotaPass: undefined }),
    ...parseBackend(r),
    transitions: Array.isArray(r.transitions) ? parseTransitions(r.transitions) : [],
  };
}

/** The background-work mark, which stands only on an external wait. */
function parseBackgroundMark(r: Record<string, unknown>, status: SubsessionStatus): true | undefined {
  return r.waitingWithBackgroundWork === true && status === "waiting" && r.waitingOn === "external" ? true : undefined;
}

/** The last turn and context readings; each unset when unreadable. */
function parseContextFacts(r: Record<string, unknown>): Pick<SubsessionRecord, "lastTurnAt" | "lastContextTokens" | "lastContextMax" | "idleNotifiedFor" | "compactions"> {
  return {
    ...(isTimestamp(r.lastTurnAt) ? { lastTurnAt: r.lastTurnAt } : { lastTurnAt: undefined }),
    ...(typeof r.lastContextTokens === "number" && Number.isFinite(r.lastContextTokens) && r.lastContextTokens >= 0 ? { lastContextTokens: r.lastContextTokens } : { lastContextTokens: undefined }),
    ...(typeof r.lastContextMax === "number" && Number.isFinite(r.lastContextMax) && r.lastContextMax > 0 ? { lastContextMax: r.lastContextMax } : { lastContextMax: undefined }),
    ...(isTimestamp(r.idleNotifiedFor) ? { idleNotifiedFor: r.idleNotifiedFor } : { idleNotifiedFor: undefined }),
    ...(Array.isArray(r.compactions) ? { compactions: parseCompactions(r.compactions) } : { compactions: undefined }),
  };
}

/** Conversation entries with a seq and a text; anything else is dropped. */
function parseConversation(value: unknown[]): SubsessionRecord["conversation"] {
  return value.filter((e): e is SubsessionRecord["conversation"][number] => typeof e === "object" && e !== null
    && typeof (e as Record<string, unknown>).seq === "number" && typeof (e as Record<string, unknown>).text === "string");
}

/** The plan, the steps done, the pull requests opened and the updates; each unset when unreadable. */
function parseProgressFacts(r: Record<string, unknown>): Pick<SubsessionRecord, "stepProgress" | "plan" | "planRenewed" | "stepsDone" | "doneSteps" | "openedPullRequests" | "updates"> {
  const stepProgress = r.stepProgress === undefined ? undefined : storedProgress.safeParse(r.stepProgress).data;
  return {
    stepProgress,
    ...(Array.isArray(r.plan) ? { plan: parsePlan(r.plan, !!stepProgress) } : { plan: undefined }),
    planRenewed: r.planRenewed === true ? true : undefined,
    ...(typeof r.stepsDone === "number" && Number.isSafeInteger(r.stepsDone) && r.stepsDone >= 0 ? { stepsDone: r.stepsDone } : { stepsDone: undefined }),
    ...(Array.isArray(r.doneSteps) ? { doneSteps: parseDoneSteps(r.doneSteps) } : { doneSteps: undefined }),
    openedPullRequests: Array.isArray(r.openedPullRequests) ? parseOpenedPullRequests(r.openedPullRequests) : undefined,
    ...(Array.isArray(r.updates) ? { updates: parseUpdates(r.updates) } : { updates: undefined }),
  };
}

/** Which backend runs the task, and its state there. */
function parseBackend(r: Record<string, unknown>): Pick<SubsessionRecord, "backend" | "remote" | "acp"> {
  if (r.backend === "managed") return { backend: "managed", ...parseRemote(r.remote), acp: undefined };
  // An acp task stays one even when its state is unreadable: its turns then fail plainly (AcpBackend), never run in a Claude session.
  if (r.backend === "acp") return { backend: "acp", acp: parseAcp(r.acp), remote: undefined };
  return { backend: undefined, remote: undefined, acp: undefined };
}

/** An entry not shaped like a transition (or with a time no Date can show) is dropped. */
function parseTransitions(value: unknown[]): SubsessionRecord["transitions"] {
  return value.filter((t): t is SubsessionRecord["transitions"][number] => !!t && typeof t === "object"
    && isTimestamp((t as Record<string, unknown>).at) && typeof (t as Record<string, unknown>).event === "string"
    && typeof (t as Record<string, unknown>).to === "string");
}

/**
 * An `acp` task's state, whole or not at all (no agent or no absolute
 * working directory: undefined).
 */
function parseAcp(value: unknown): AcpTaskState | undefined {
  if (!value || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.agent !== "string" || !v.agent || typeof v.cwd !== "string" || !v.cwd.startsWith("/")) return undefined;
  return {
    agent: v.agent, cwd: v.cwd,
    ...(v.scratch === true ? { scratch: true } : {}),
    ...(v.readOnly === true ? { readOnly: true } : {}),
    ...(v.home === true ? { home: true } : {}),
    ...(typeof v.scratchMade === "string" && v.scratchMade ? { scratchMade: v.scratchMade } : {}),
    ...(typeof v.sessionId === "string" && v.sessionId ? { sessionId: v.sessionId } : {}),
    ...(v.prompted === true ? { prompted: true } : {}),
    ...(typeof v.reopened === "number" && Number.isSafeInteger(v.reopened) && v.reopened > 0 ? { reopened: v.reopened } : {}),
  };
}

/** What is kept of when the reports were made; each part unset when unreadable. */
function parseReportFacts(r: Record<string, unknown>): Pick<SubsessionRecord, "reportAt" | "reportAfter" | "reportThrough" | "pastReports" | "attachments"> {
  const count = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined);
  return {
    reportAt: isTimestamp(r.reportAt) ? r.reportAt : undefined,
    reportAfter: count(r.reportAfter),
    reportThrough: count(r.reportThrough),
    pastReports: Array.isArray(r.pastReports) ? parsePastReports(r.pastReports) : undefined,
    attachments: parseAttachments(r.attachments),
  };
}

const ATTACHMENT_ID = /^[a-f0-9]{32}$/;
/** Report attachments shaped like one, at most ATTACHMENTS_MAX; anything else is dropped. Unset when none is. */
function parseAttachments(value: unknown): SubsessionAttachment[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: SubsessionAttachment[] = [];
  for (const e of value) {
    if (!e || typeof e !== "object") continue;
    const a = e as Record<string, unknown>;
    if (typeof a.id !== "string" || !ATTACHMENT_ID.test(a.id) || typeof a.name !== "string" || !a.name || typeof a.path !== "string" || !a.path
      || typeof a.size !== "number" || !Number.isSafeInteger(a.size) || a.size < 0) continue;
    out.push({ id: a.id, name: a.name, ...(typeof a.title === "string" && a.title ? { title: a.title } : {}), size: a.size, ...(a.image === true ? { image: true } : {}), path: a.path });
  }
  return out.length > 0 ? out.slice(0, ATTACHMENTS_MAX) : undefined;
}

/** Replaced reports shaped like one, oldest first; anything else is dropped. */
function parsePastReports(value: unknown[]): SubsessionPastReport[] {
  const out: SubsessionPastReport[] = [];
  for (const e of value) {
    if (!e || typeof e !== "object") continue;
    const p = e as Record<string, unknown>;
    if (typeof p.seq !== "number" || !Number.isSafeInteger(p.seq) || p.seq < 1 || typeof p.text !== "string") continue;
    const after = typeof p.after === "number" && Number.isSafeInteger(p.after) && p.after >= 0 ? { after: p.after } : {};
    const attachments = parseAttachments(p.attachments);
    out.push({ seq: p.seq, ...(isTimestamp(p.at) ? { at: p.at } : {}), ...after, text: p.text, ...(p.cut === true ? { cut: true } : {}), ...(attachments ? { attachments } : {}) });
  }
  return out.slice(-PAST_REPORTS_KEEP);
}

/** Compaction entries shaped like one (a time a Date can show, who asked); anything else is dropped. */
function parseCompactions(value: unknown[]): SubsessionCompaction[] {
  const tokens = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
  const out: SubsessionCompaction[] = [];
  for (const e of value) {
    if (!e || typeof e !== "object") continue;
    const c = e as Record<string, unknown>;
    if (!isTimestamp(c.at) || (c.by !== "main" && c.by !== "limit" && c.by !== "auto")) continue;
    const before = tokens(c.before), after = tokens(c.after);
    out.push({ at: c.at, by: c.by, ok: c.ok === true, ...(before !== undefined ? { before } : {}), ...(after !== undefined ? { after } : {}),
      ...(typeof c.reason === "string" && c.reason ? { reason: c.reason } : {}) });
  }
  return out.slice(-COMPACTIONS_KEEP);
}

function parsePendingSend(value: unknown): { pendingSend?: NonNullable<ManagedRemoteState["pendingSend"]> } {
  if (!value || typeof value !== "object") return {};
  const v = value as Record<string, unknown>;
  if (typeof v.marker !== "string" || !v.marker || typeof v.at !== "number" || !Number.isFinite(v.at)) return {};
  return {
    pendingSend: {
      marker: v.marker, at: v.at,
      ...(v.start === true ? { start: true } : {}),
      ...(typeof v.throughSeq === "number" && Number.isFinite(v.throughSeq) ? { throughSeq: Math.max(0, Math.floor(v.throughSeq)) } : {}),
    },
  };
}

/** A new cloud task's remote state: its cap, and its repository with the push prefix its id gives. */
function managedRemote(id: string, managed: NonNullable<CreateTaskInput["managed"]>): ManagedRemoteState {
  const remote: ManagedRemoteState = { budgetCents: managed.budgetCents, ledgerCents: 0 };
  if (managed.repo) {
    const { pushBranch, ...repo } = managed.repo;
    remote.repo = { ...repo, ...(repo.access === "write" && pushBranch ? { pushBranch: pushBranch(id) } : {}) };
  }
  return remote;
}

/** A cloud task's repository, whole or not at all (a task must never write to a guessed branch). */
function parseRepo(value: unknown): { repo?: ManagedRepoState } {
  if (!value || typeof value !== "object") return {};
  const v = value as Record<string, unknown>;
  const text = (k: string) => (typeof v[k] === "string" && v[k] ? v[k] as string : undefined);
  const name = text("name"), checkout = text("checkout"), baseSha = text("baseSha"), defaultBranch = text("defaultBranch"), readCredential = text("readCredential");
  const access = v.access === "write" ? "write" : v.access === "read" ? "read" : undefined;
  if (!name || !checkout || !baseSha || !defaultBranch || !readCredential || !access) return {};
  const writeCredential = text("writeCredential"), pushBranch = text("pushBranch");
  if (access === "write" && (!writeCredential || !pushBranch)) return {};
  const pulls = Array.isArray(v.pullRequests)
    ? v.pullRequests.filter((p): p is { number: number; url: string; head: string; base: string } => !!p && typeof p === "object"
      && Number.isInteger((p as { number?: unknown }).number) && typeof (p as { url?: unknown }).url === "string"
      && typeof (p as { head?: unknown }).head === "string" && typeof (p as { base?: unknown }).base === "string")
      .map((p) => ({ number: p.number, url: p.url, head: p.head, base: p.base }))
    : [];
  const pushedSha = text("pushedSha");
  const pushingShas = Array.isArray(v.pushingShas) ? v.pushingShas.filter((s): s is string => typeof s === "string" && s.length > 0).slice(-50) : [];
  const pushes = typeof v.pushes === "number" && Number.isInteger(v.pushes) && v.pushes > 0 ? v.pushes : undefined;
  return {
    repo: {
      name, access, checkout, baseSha, defaultBranch, readCredential,
      ...(access === "write" ? { writeCredential, pushBranch } : {}),
      ...(pushedSha ? { pushedSha } : {}),
      ...(pushingShas.length > 0 ? { pushingShas } : {}),
      ...(pushes ? { pushes } : {}),
      ...(pulls.length > 0 ? { pullRequests: pulls } : {}),
    },
  };
}

/** A managed task's remote state, with every field checked (a bad one is dropped, not guessed). */
function parseRemote(value: unknown): { remote?: ManagedRemoteState } {
  if (!value || typeof value !== "object") return { remote: { budgetCents: 0 } };
  const v = value as Record<string, unknown>;
  const str = (k: string) => (typeof v[k] === "string" && v[k] ? { [k]: v[k] as string } : {});
  const int = (k: string, as = k) => (typeof v[k] === "number" && Number.isFinite(v[k]) && (v[k] as number) >= 0 ? { [as]: Math.floor(v[k] as number) } : {});
  const flag = (k: string) => (v[k] === true ? { [k]: true } : {});
  const results: Record<string, { text: string; isError?: boolean }> = {};
  if (v.toolResults && typeof v.toolResults === "object") {
    for (const [id, res] of Object.entries(v.toolResults as Record<string, unknown>)) {
      if (res && typeof res === "object" && typeof (res as { text?: unknown }).text === "string") {
        results[id] = { text: (res as { text: string }).text, ...((res as { isError?: unknown }).isError === true ? { isError: true } : {}) };
      }
    }
  }
  return {
    remote: {
      budgetCents: typeof v.budgetCents === "number" && Number.isFinite(v.budgetCents) && v.budgetCents > 0 ? Math.floor(v.budgetCents) : 0,
      ...str("sessionId"), ...str("agentId"), ...int("agentVersion"), ...str("environmentId"), ...str("model"),
      // A task from before ledgerCents: what it had spent by then is not recorded, what it spends from here on is.
      ...int("spentCents"), ledgerCents: 0, ...int("spentCents", "ledgerCents"), ...int("ledgerCents"), ...flag("budgetPaused"), ...int("budgetToldAt"), ...int("raisedFor"), ...flag("startSent"), ...int("deliveredThrough"),
      ...(Object.keys(results).length > 0 ? { toolResults: results } : {}),
      ...str("toolInflight"), ...flag("deleted"),
      ...parsePendingSend(v.pendingSend),
      ...parseRepo(v.repo),
    },
  };
}

/** A well-formed last-failure cause, or none. */
function parseLastFailure(value: unknown): { lastFailure?: SubsessionRecord["lastFailure"] } {
  if (!value || typeof value !== "object") return { lastFailure: undefined };
  const v = value as Record<string, unknown>;
  if (!isTimestamp(v.at)) return { lastFailure: undefined };
  return { lastFailure: {
    at: v.at,
    ...(typeof v.category === "string" && v.category ? { category: v.category } : {}),
    ...(v.refused === true ? { refused: true } : {}),
    ...(typeof v.detail === "string" && v.detail ? { detail: v.detail } : {}),
  } };
}

/** A well-formed pause reason, kept only on a task waiting for the owner with no question (`asking`: a well-formed `askViaMain`). */
function parsePausedBy(value: unknown, status: SubsessionStatus, waitingOn: unknown, asking: boolean): { pausedBy?: SubsessionRecord["pausedBy"] } {
  if (status !== "waiting" || waitingOn !== "owner" || asking || !value || typeof value !== "object") return { pausedBy: undefined };
  const kind = (value as Record<string, unknown>).kind;
  // An unknown kind is read as none: only the owner's own words end that wait (fail closed).
  if (!(PAUSE_KINDS as readonly unknown[]).includes(kind)) return { pausedBy: undefined };
  const resetsAt = (value as Record<string, unknown>).resetsAt;
  return { pausedBy: { kind: kind as PauseKind, ...(kind === "quota" && isTimestamp(resetsAt) ? { resetsAt: resetsAt as number } : {}) } };
}

function parseQuotaPass(value: unknown): QuotaPass | undefined {
  if (!value || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  return isTimestamp(v.until) ? { until: v.until as number } : undefined;
}

function parseAskViaMain(value: unknown, status: SubsessionStatus, waitingOn: unknown): { askViaMain?: SubsessionRecord["askViaMain"] } {
  if (status !== "waiting" || waitingOn !== "owner" || !value || typeof value !== "object") return { askViaMain: undefined };
  const v = value as Record<string, unknown>;
  if (!isTimestamp(v.at) || typeof v.text !== "string" || !v.text.trim()) return { askViaMain: undefined };
  return { askViaMain: { at: v.at, text: v.text, ...(typeof v.note === "string" && v.note ? { note: v.note } : {}) } };
}

/**
 * Inputs, in seq order. Malformed entries are dropped; a plain string (no
 * seq) gets the next seq after the ones before it, so order is kept.
 */
function parseInputs(raw: unknown): SubsessionInput[] {
  if (!Array.isArray(raw)) return [];
  const out: SubsessionInput[] = [];
  let last = 0;
  for (const entry of raw) {
    let seq: number | undefined;
    let text: string | undefined;
    // No origin (written before inputs carried one, or malformed): the
    // harness's own, never the owner's word.
    let origin: InputOrigin = { from: "harness" };
    if (typeof entry === "string") text = entry;
    else if (entry && typeof entry === "object") {
      const e = entry as Record<string, unknown>;
      if (typeof e.text === "string") text = e.text;
      if (typeof e.seq === "number" && Number.isInteger(e.seq) && e.seq > last) seq = e.seq;
      if (e.from === "owner" && (e.checked === true || (text ?? "").startsWith(OWNER_MESSAGE_MARKER))) {
        origin = { from: "owner", words: typeof e.words === "string" ? e.words : (text ?? ""), ...(e.source === "panel" ? { source: "panel" as const } : {}), ...(isTimestamp(e.saidAt) ? { saidAt: e.saidAt } : {}) };
      } else if (e.from === "owner" || e.from === "main") {
        // A relay stored as the owner's with no `checked` was stored before
        // origins were checked, when every relay was stored as the owner's:
        // the main session may have written it, so it is read as its note.
        origin = { from: "main", words: typeof e.words === "string" ? e.words : (text ?? "") };
      }
    }
    if (text === undefined) continue;
    last = seq ?? last + 1;
    out.push({ seq: last, text, ...origin, ...(origin.from === "owner" ? { checked: true as const } : {}) });
  }
  return out;
}

/** A timed one-line entry, or nothing when it is malformed (no finite time, no text) or blank. */
function timedLine(e: unknown, max: number): { at: number; text: string; rest: Record<string, unknown> } | undefined {
  if (!e || typeof e !== "object") return undefined;
  const rest = e as Record<string, unknown>;
  const { at, text } = rest;
  if (!isTimestamp(at) || typeof text !== "string") return undefined;
  const line = oneLine(text, max);
  return line ? { at, text: line, rest } : undefined;
}

/** Well-formed steps only, each within its limits, the newest DONE_STEPS_KEEP. */
function parseDoneSteps(raw: unknown[]): SubsessionDoneStep[] {
  return raw.flatMap((e): SubsessionDoneStep[] => {
    const entry = timedLine(e, PLAN_STEP_MAX);
    if (!entry) return [];
    const result = typeof entry.rest.result === "string" ? oneLine(entry.rest.result, STEP_RESULT_MAX) : "";
    return [{ at: entry.at, text: entry.text, ...(result ? { result } : {}) }];
  }).slice(-DONE_STEPS_KEEP);
}

/** Well-formed updates only, each one line within PROGRESS_TEXT_MAX, the newest UPDATES_KEEP. */
function parseUpdates(raw: unknown[]): SubsessionUpdate[] {
  return raw.flatMap((e): SubsessionUpdate[] => {
    const entry = timedLine(e, PROGRESS_TEXT_MAX);
    return entry ? [{ at: entry.at, text: entry.text, ...(entry.rest.kind === "plan" || entry.rest.kind === "release" ? { kind: entry.rest.kind } : {}) }] : [];
  }).slice(-UPDATES_KEEP);
}

/** Entries holding a pull request's link and a time, the newest OPENED_PULL_REQUESTS_KEEP. */
function parseOpenedPullRequests(raw: unknown[]): NonNullable<SubsessionRecord["openedPullRequests"]> {
  return raw.flatMap((e) => {
    const { url, at, unsure } = (e ?? {}) as { url?: unknown; at?: unknown; unsure?: unknown };
    const ref = typeof url === "string" ? parsePullRequestUrl(url) : undefined;
    return ref && isTimestamp(at) ? [{ url: ref.url, at, ...(unsure ? { unsure: true as const } : {}) }] : [];
  }).slice(-OPENED_PULL_REQUESTS_KEEP);
}

/** Legacy plans use the label as identity. Snapshot steps have stable IDs and can share a label. */
function parsePlan(raw: unknown[], hasIds: boolean): SubsessionPlanStep[] {
  const steps = new Map<string | number, SubsessionPlanStep>();
  for (const e of raw) {
    if (!e || typeof e !== "object") continue;
    const { text, status } = e as { text?: unknown; status?: unknown };
    const line = typeof text === "string" ? oneLine(text, PLAN_STEP_MAX) : "";
    if (!line) continue;
    const key = hasIds ? steps.size : line;
    const step: SubsessionPlanStep = steps.get(key) ?? { text: line, status: status === "left" ? "left" : "pending" };
    if (status === "in_progress") step.status = "in_progress";
    steps.set(key, step);
  }
  return [...steps.values()].slice(0, PLAN_MAX_STEPS);
}

/** The capped logs. pendingInput is not one of them: accepted input is never dropped. */
function tidy(record: SubsessionRecord): void {
  if (record.resolved && unsettled(record)) delete record.resolved;
  if (record.sent.length > SENT_KEEP) record.sent = record.sent.slice(-SENT_KEEP);
  if (record.transitions.length > TRANSITION_LOG_KEEP) record.transitions = record.transitions.slice(-TRANSITION_LOG_KEEP);
  if (record.conversation.length > CONVERSATION_KEEP) record.conversation = record.conversation.slice(-CONVERSATION_KEEP);
  if (record.plan && record.plan.length > PLAN_MAX_STEPS) record.plan = record.plan.slice(0, PLAN_MAX_STEPS);
  if (record.doneSteps && record.doneSteps.length > DONE_STEPS_KEEP) record.doneSteps = record.doneSteps.slice(-DONE_STEPS_KEEP);
  if (record.updates && record.updates.length > UPDATES_KEEP) record.updates = record.updates.slice(-UPDATES_KEEP);
  if (record.ownerMessageIds.length > OWNER_MESSAGE_IDS_KEEP) record.ownerMessageIds = record.ownerMessageIds.slice(-OWNER_MESSAGE_IDS_KEEP);
}

function clone<T>(value: T): T {
  return structuredClone(value);
}
