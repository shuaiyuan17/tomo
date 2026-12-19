/**
 * Compactions of a task's conversation the service has to remember: a
 * `/compact` the owning session asked for (task_compact), until its turn has
 * run, and the SDK's own automatic compactions, until a turn has carried the
 * task-record reminder they owe. Both are its own state, in memory only.
 */
import { log } from "../../logger.js";
import { taskIdFromSessionKey } from "../../sessions/keys.js";
import { type SubsessionStore } from "./store.js";
import { type BackendTraits, type TaskBackend } from "./backend.js";
import { parseIdleNoteName, messageNoteNameOf } from "./notes.js";
import { COMPACTIONS_KEEP, type SubsessionCompaction, PROGRESS_TEXT_MAX, TERMINAL_STATUSES, oneLine, type SubsessionRecord } from "./types.js";
import type { ServiceHost, TaskRef } from "./service-host.js";

/** What the compactions need from the service. All read at call time. */
export interface TaskCompactionHost extends ServiceHost {
  /** Dispatch is open (start() ran). */
  open(): boolean;
  backendFor(record: TaskRef): TaskBackend;
  traitsOf(record: TaskRef): BackendTraits;
  /** Tasks with a driver running. */
  readonly driving: ReadonlySet<string>;
  /** Is the task idle, with nothing running or owed (SubsessionService.isIdle)? */
  isIdle(record: SubsessionRecord): boolean;
  kick(id: string): void;
  withdrawMessageNote(parentKey: string, match: (note: string) => boolean): boolean;
}

export class TaskCompaction {
  constructor(private readonly host: TaskCompactionHost) {}

  // The service's members under the names the methods below were written with.
  private get deps() { return this.host.deps(); }
  private get store(): SubsessionStore { return this.deps.store; }

  /**
   * task_compact asked for a `/compact` of these tasks, with the context
   * reading before it and the reason given: plan() gives each one a compact
   * turn even with nothing else owed. In memory: a restart drops it (the
   * cache it was meant to use is gone by then too).
   */
  readonly compactRequested = new Map<string, { before?: number; reason?: string }>();

  /**
   * Per task, the SDK auto-compactions noted in this process whose task-record
   * reminder no turn has carried to its end yet (noteAutoCompaction). Also
   * owed when writing postCompactReminder failed, and across background turns
   * the driver never settles. A turn clears it only when no new one came
   * during it (afterTurn compares the count). In memory: a restart keeps only
   * what reached the record.
   */
  readonly autoCompacts = new Map<string, number>();

  /**
   * A compact asked for that will not run after all. Its reminder was taken
   * back for it, so the task may be told again in the same stretch once idle.
   */
  dropCompactRequest(id: string): void {
    if (!this.compactRequested.delete(id)) return;
    this.host.safely(() => this.store.update(id, (r) => { if (r.lastTurnAt !== undefined && r.idleNotifiedFor === r.lastTurnAt) delete r.idleNotifiedFor; }), "let an idle reminder be given again");
  }

  /**
   * The SDK compacted a task's conversation on its own (`compact_boundary`
   * with trigger "auto": context near the model's window, in the middle of a
   * turn). Kept with the task's other compactions, with the sizes the SDK
   * gave. The turn's own reading follows when it ends (`lastContextTokens`).
   * A `/compact` turn is not told here: its result is recorded when it ends.
   * Like after a `/compact`, the task's next turn starts with its task record
   * (postCompactReminder): the SDK's summary does not carry the plan, the
   * checkpoint or what the owner asked for in full.
   */
  noteAutoCompaction(sessionKey: string, sizes: { before?: number; after?: number }): void {
    const id = taskIdFromSessionKey(sessionKey);
    if (!id) return;
    const tokens = (n: number | undefined) => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined);
    const before = tokens(sizes.before), after = tokens(sizes.after);
    // First, so the reminder is owed even when the write below fails.
    this.autoCompacts.set(id, (this.autoCompacts.get(id) ?? 0) + 1);
    try {
      this.store.update(id, (r) => {
        const entry: SubsessionCompaction = { at: this.host.now(), by: "auto", ok: true, ...(before !== undefined ? { before } : {}), ...(after !== undefined ? { after } : {}) };
        r.compactions = [...(r.compactions ?? []), entry].slice(-COMPACTIONS_KEEP);
        r.postCompactReminder = true;
      });
    } catch (err) {
      log.warn({ err, id }, "Could not record a sub-session's automatic compaction");
    }
  }

  /**
   * task_compact: a `/compact` of an idle local task now, through the same
   * compact turn as `compactPending`, with nothing else: the task is not
   * woken and gets no prompt. Refused for a task that is running or has a
   * turn owed, an ended one, a cloud one, or one with no conversation yet.
   * The result lands on its record (`compactions`).
   */
  compactNow(scope: string, id: string, reason?: string): { ok: true; record: SubsessionRecord; before?: number } | { ok: false; error: string } {
    if (!this.host.open()) return { ok: false, error: "sub-sessions are still starting up; try again in a moment." };
    let record: SubsessionRecord | undefined;
    try { record = this.store.get(id); } catch { return { ok: false, error: "the task table can't be read right now; try again later." }; }
    if (!record || record.parentKey !== scope) return { ok: false, error: `no task ${id} in this conversation.` };
    if (!this.host.traitsOf(record).harnessCompact) return { ok: false, error: record.backend === "managed" ? `${id} runs in the cloud, whose sessions compact on their own; task_compact is for tasks on this machine.` : `${id}'s session compacts on its own; task_compact is for Claude sessions on this machine.` };
    if (TERMINAL_STATUSES.has(record.status)) return { ok: false, error: `${id} is ${record.status} and will not run again; there is nothing worth compacting.` };
    if (this.compactRequested.has(id)) return { ok: false, error: `${id} is already being compacted; task_status ${id} shows the result once it is done.` };
    if (!this.host.isIdle(record)) {
      const background = this.host.backendFor(record).hasBackgroundWork?.(record) === true;
      return { ok: false, error: background
        ? `${id}'s own background work is still running; it can't be compacted until that is done.`
        : `${id} is ${record.status === "queued" ? "queued" : "running or has a turn about to start"}; it can't be compacted now. Its session also compacts on its own when its context nears the window; try again once it is idle (waiting or finished, with nothing running).` };
    }
    if (!this.host.backendFor(record).hasSession(record)) return { ok: false, error: `${id} has no conversation yet; there is nothing to compact.` };
    // Its turn would be held for the registry (mayRun): not accepted now, rather than dropped later.
    if (this.host.backendFor(record).hasLiveSession?.(record) !== true && !this.deps.registryReadable()) {
      return { ok: false, error: "the session registry can't be read right now, so its conversation can't be loaded; try again later." };
    }
    const before = record.lastContextTokens;
    const said = reason?.trim() ? oneLine(reason, PROGRESS_TEXT_MAX) : undefined;
    this.compactRequested.set(id, { ...(before !== undefined ? { before } : {}), ...(said ? { reason: said } : {}) });
    // Its reminder is answered: an unread one is taken back.
    this.host.withdrawMessageNote(record.parentKey, (n) => parseIdleNoteName(messageNoteNameOf(n))?.id === id);
    log.info({ id, before, reason: said }, "Compacting an idle sub-session for its owning session (task_compact)");
    this.host.kick(id);
    if (!this.host.driving.has(id)) {
      // Nothing took it (a settle retry or the registry hold got there first): not asked after all.
      this.compactRequested.delete(id);
      return { ok: false, error: `${id} can't be compacted right now; try again later.` };
    }
    return { ok: true, record, ...(before !== undefined ? { before } : {}) };
  }
}
