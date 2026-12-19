/**
 * Keeping the table and what follows it in line: restart recovery (one pass,
 * before anything is scheduled), the startup reconcile with the session
 * registry, cron and the pending notes, and the sweep that archives and
 * forgets. Its own state is how the table read when this process started,
 * which is THE precondition of every destructive cleanup (mayCleanUp), and
 * which cloud tasks' remote sessions are being deleted.
 */
import { log } from "../../logger.js";
import { ownerT } from "../../i18n/index.js";
import { type SubsessionStore, type TransitionOptions, type TransitionOutcome } from "./store.js";
import type { SubsessionEvent } from "./state-machine.js";
import { type TaskBackend } from "./backend.js";
import { NO_SESSION_CAUSE, askNoteName, messageNoteNameOf } from "./notes.js";
import { OPEN_STATUSES, needsOwner, TERMINAL_STATUSES, lastInputSeq, type SubsessionRecord, type SubsessionTable } from "./types.js";
import { isOwnerInput, taskNumber } from "./record-helpers.js";
import { type ReportDelivery } from "./report-delivery.js";
import type { IdleReminder } from "./idle-reminder.js";
import type { ServiceHost, TaskRef } from "./service-host.js";
import type { TaskNotices } from "./task-notices.js";
import type { TaskSpeech } from "./task-speech.js";

export const FINISHED_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
export const ENDED_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_INTERRUPT_STREAK = 3;

/** What the upkeep needs from the service. All read at call time. */
export interface TableUpkeepHost extends ServiceHost {
  available(): boolean;
  backendFor(record: TaskRef): TaskBackend;
  transition(id: string, event: SubsessionEvent, opts?: TransitionOptions): TransitionOutcome;
  /** Tasks with a driver running, and with a turn in flight: a scratch directory in use is not removed. */
  readonly driving: ReadonlySet<string>;
  readonly inflight: ReadonlyMap<string, unknown>;
  readonly reports: ReportDelivery;
  readonly idleReminder: Pick<IdleReminder, "withdrawStale">;
  readonly notices: TaskNotices;
  readonly speech: TaskSpeech;
  /** Tasks waiting on a check-back that is gone are let run again (CheckBacks.checkExternalWaits). */
  checkExternalWaits(when: string): void;
}

export class TableUpkeep {
  constructor(private readonly host: TableUpkeepHost) {}

  // The service's members under the names the methods below were written with.
  private get deps() { return this.host.deps(); }
  private get store(): SubsessionStore { return this.deps.store; }

  /**
   * Reads the table this process starts from and keeps how it read (see
   * mayCleanUp). Throws when it cannot be read.
   */
  readAtStart(): ReturnType<SubsessionStore["state"]> {
    const table = this.store.read();
    // Captured before anything recovery writes: a write turns "missing" into
    // "ok", and reconcile must judge the table as it was read.
    const startState = this.store.state();
    this.startState = startState;
    this.trustedAtStart = (startState === "ok" || startState === "missing") && !table.untrusted;
    return startState;
  }

  /** Cloud tasks whose remote session is being deleted. */
  private readonly releasing = new Set<string>();

  /**
   * The table as read at start: the primary read cleanly ("ok"), or none yet
   * ("missing"), and not marked untrusted. The precondition for any
   * destructive cleanup in this process (see mayCleanUp). False after a
   * `.bak` recovery or a lost table.
   */
  private trustedAtStart = false;

  private startState?: ReturnType<SubsessionStore["state"]>;

  /**
   * The owner checked a table recovered from its backup (or found missing
   * tasks) and says it is right (`/s trust`). Every `restored` mark and the
   * table's `untrusted` mark go, and the registry task sessions the table
   * does not know are let go (unlinked; their transcripts stay on disk),
   * which is what the recovery notice said this would do. Refused while the
   * session registry cannot be read: which entries the table does not know
   * would be a guess.
   */
  trust(): { ok: true; unlinked: number; failed: number } | { ok: false; reason: "unreadable" | "registry" | "nothing" } {
    if (!this.host.available()) return { ok: false, reason: "unreadable" };
    if (!this.deps.registryReadable()) return { ok: false, reason: "registry" };
    let orphans: string[];
    try {
      const table = this.store.read();
      const known = new Set(table.tasks.map((t) => t.sessionKey));
      orphans = this.deps.registryTaskKeys().filter((k) => !known.has(k));
      // Their ids stay given out: a later task never reuses one.
      const highest = Math.max(0, ...orphans.map(taskNumber));
      if (highest >= table.nextId) this.store.reserveIdsThrough(highest);
      if (!this.store.trust()) return { ok: false, reason: "nothing" };
    } catch {
      return { ok: false, reason: "unreadable" };
    }
    this.trustedAtStart = true;
    // Archiving and forgetting wait for the next start all the same: the
    // startup hook did not run on a table it could not trust.
    let unlinked = 0;
    let failed = 0;
    for (const key of orphans) {
      log.warn({ key }, "The owner trusted the recovered task table; unlinking a registry task session it does not know");
      try {
        this.deps.unlinkRegistryEntry(key);
        unlinked += 1;
      } catch (err) {
        // Tried again at the next start (an unknown entry next to a trusted table).
        failed += 1;
        log.error({ err, key }, "Sub-session unlink orphan failed");
      }
    }
    log.info({ unlinked, failed }, "The owner trusted the sub-session table again");
    return { ok: true, unlinked, failed };
  }

  /** Whether the table is marked as possibly missing tasks or stale (see `SubsessionTable.untrusted`), so cleanup waits for `/s trust`. */
  untrusted(): boolean {
    try { const table = this.store.read(); return !!table.untrusted || table.tasks.some((t) => t.restored); } catch { return false; }
  }

  /**
   * THE one check before destructive cleanup (unlinking a registry entry,
   * archiving or forgetting a task, removing its cron jobs). The table this
   * process started from must have been read cleanly from the primary and
   * not be marked untrusted, and the record (when there is one) must not
   * come from a backup: a status restored from `.bak` may be older than what
   * happened (the lost primary may have reopened a task the backup says
   * finished). Without a record: may an entry the table does not know be
   * unlinked (the table must also have existed and hold tasks: an empty or
   * missing one next to task entries in the registry is a lost table, not a
   * cleanup). A loop over every task passes the `table` it read: reading it
   * again per task costs the square of their number, on the main thread.
   */
  mayCleanUp(record?: SubsessionRecord, table?: SubsessionTable): boolean {
    if (!this.trustedAtStart) return false;
    table ??= this.store.read();
    if (table.untrusted) return false;
    if (!record) return this.startState === "ok" && table.tasks.length > 0;
    return !record.restored;
  }

  /**
   * No turn runs at start: an active task's stretch ended when this process
   * last saw it working (`activeSeenAt`), not now. Bank up to there and start
   * the stretch again, so the time Tomo was down never counts toward the
   * active-time cap. (A record from before `activeSeenAt` banks nothing for
   * that stretch: undercounting is the safe side.)
   */
  private settleDowntime(): void {
    const now = this.host.now();
    for (const task of this.store.list()) {
      if (task.status !== "active" || task.activeSince === undefined) continue;
      this.store.update(task.id, (r) => {
        if (r.status !== "active" || r.activeSince === undefined) return;
        const seen = Math.min(now, Math.max(r.activeSince, r.activeSeenAt ?? r.activeSince));
        r.activeMs += seen - r.activeSince;
        r.activeSince = now;
        r.activeSeenAt = now;
        // The owner's last word may have come after the last heartbeat: its
        // mark can't be past what was banked, or the cap would get that time back.
        if (r.activeAtOwnerInputMs !== undefined) r.activeAtOwnerInputMs = Math.min(r.activeAtOwnerInputMs, r.activeMs);
      });
    }
  }

  /**
   * Restart recovery: one synchronous pass over the table, before reconcile
   * and before anything is scheduled. No turn runs at start, so:
   * - an ACTIVE task was cut short: it is queued to resume (or waits for the
   *   owner, if it restarted Tomo itself; or fails after too many restarts);
   * - a WAITING task that still owes inputs (or its start) it does not hold
   *   on purpose (`heldThrough`) had its last turn cut short after that turn
   *   moved it to waiting (task_ask): they are still owed a completed turn,
   *   so it is queued to resume too;
   * - every input still pending on those, and on a finished task, may have
   *   gone out in the turn that was cut short: `seenThrough` says so.
   * Each task's decision is ONE transition (or update) that also moves it
   * out of the state that triggers it, so running this twice (a crash in the
   * middle of it) gives the same table as running it once.
   */
  recover(): void {
    // Time first: a task still marked active banks up to when it was last
    // seen working, before the transition below moves it out of active.
    this.settleDowntime();
    for (const task of this.store.list()) {
      const last = lastInputSeq(task);
      // Owed and not held: inputs above heldThrough, or a start no turn
      // completed when nothing was ever held.
      const cutShortWaiting = task.status === "waiting"
        && (last > (task.heldThrough ?? 0) || (!task.startDelivered && task.heldThrough === undefined));
      if (task.status === "active" && task.restartRequested) {
        const outcome = this.host.transition(task.id, "self_restart", {
          reason: "it restarted Tomo itself",
          expectFrom: ["active"],
          patch: (r) => {
            r.restartRequested = false;
            // Waiting on the owner now: anything it held is the owner's to wake.
            r.seenThrough = Math.max(r.seenThrough, lastInputSeq(r));
            r.heldThrough = lastInputSeq(r);
          },
        });
        if (outcome.ok && outcome.changed) this.host.notices.tellScope(outcome.record, ownerT("subsessions")("selfRestart", { id: task.id, title: task.title }),
          { kind: "self_restart", reason: "Tomo restarted at its own request, so it is paused" });
        continue;
      }
      if (task.status === "active" || cutShortWaiting) {
        if (task.interruptStreak + 1 > MAX_INTERRUPT_STREAK) {
          const failed = this.host.transition(task.id, "fail", { reason: `interrupted by ${MAX_INTERRUPT_STREAK + 1} restarts in a row`, expectFrom: [task.status] });
          if (failed.ok && failed.changed) this.host.notices.reportFailure(failed.record, ownerT("subsessions")("failedInterrupted", { id: task.id, title: task.title, restarts: MAX_INTERRUPT_STREAK + 1 }),
            { kind: "interrupted_by_restarts", reason: `restarts cut it short ${MAX_INTERRUPT_STREAK + 1} times in a row`, ended: true });
          continue;
        }
        if (cutShortWaiting) log.warn({ id: task.id, inputs: task.pendingInput.length }, "Sub-session's last turn was cut short while it waited; resuming it");
        this.host.transition(task.id, cutShortWaiting ? "recover_cut_short" : "restart", {
          reason: cutShortWaiting ? "Tomo restarted before its last turn completed" : "Tomo restarted",
          expectFrom: [task.status],
          patch: (r) => {
            r.resumeNeeded = true;
            r.interruptStreak += 1;
            r.restartRequested = false;
            r.seenThrough = Math.max(r.seenThrough, lastInputSeq(r));
          },
        });
        continue;
      }
      if (task.status === "finished" && last > task.seenThrough) {
        // Its answer turn may have been cut short with these in it.
        this.store.update(task.id, (r) => { r.seenThrough = Math.max(r.seenThrough, lastInputSeq(r)); });
      }
    }
  }

  /**
   * The table rules, at start. The table wins; writes go table-first.
   * Unlinking a registry entry the table does not know happens only when the
   * table read cleanly AND holds tasks: an empty or recovered table next to
   * task entries in the registry is a lost table, not a cleanup.
   */
  reconcile(startState: ReturnType<SubsessionStore["state"]>): void {
    const table = this.store.read();
    // What the registry says (which task sessions it has, whether a task's
    // conversation is there) decides unlinks, the untrusted mark and failing
    // a task: from an unreadable registry, it says "nothing", which is not
    // true. None of it runs then; the next start reconciles again.
    const registryReadable = this.deps.registryReadable();
    if (!registryReadable) log.error("Session registry unreadable at start; sub-session reconcile acts on nothing it says");
    const known = new Set(table.tasks.map((t) => t.sessionKey));
    const registryKeys = registryReadable ? this.deps.registryTaskKeys() : [];
    const orphans = registryKeys.filter((k) => !known.has(k));
    if (orphans.length > 0) {
      const highest = Math.max(0, ...orphans.map(taskNumber));
      if (highest >= table.nextId) this.store.reserveIdsThrough(highest);
    }
    if (orphans.length > 0 && this.mayCleanUp()) {
      // "ok" as it was READ at start, and never recovered or lost since (the
      // mark survives every write and restart): a table recovered from an
      // older backup is "ok" on disk after its first write.
      for (const key of orphans) {
        log.warn({ key }, "Registry has a task session the task table does not know; unlinking it");
        this.host.safely(() => this.deps.unlinkRegistryEntry(key), "unlink orphan");
      }
    } else if (!table.untrusted && (orphans.length > 0 || (startState === "missing" && !registryReadable))) {
      // A missing (or empty) table next to task sessions it does not know is
      // a lost table, not a cleanup; so is a missing one next to a registry
      // that cannot say what it holds. Whatever happens to them, no new task
      // may take one of their ids (reserved above).
      log.error({ orphans, startState, registryReadable, tasks: table.tasks.length }, "Task table looks lost; unlinking nothing until the owner checks it (/s trust)");
      this.store.markUntrusted("lost");
    }
    // Recovered from the backup, or lost: nothing is cleaned up (no unlink,
    // archive or forget) until the owner has looked and says it is right
    // (/s trust); the mark never ends on its own. Told once per mark, and
    // marked told only once the notice has gone out: a start cut short
    // before sending it, or a send that failed, tells them again next start.
    const mark = this.store.read().untrusted;
    if (mark && !mark.notified) {
      const say = ownerT("subsessions");
      const restored = table.tasks.filter((r) => r.restored).length;
      const told = () => this.host.safely(() => this.store.markNotified(), "mark the recovery notice sent");
      if (mark.reason === "recovered") {
        log.error({ orphans, restored, registryReadable }, "Task table recovered from its backup; no cleanup until the owner checks it (/s trust)");
        this.host.notices.noticeOwner(registryReadable ? say("tableRecovered", { restored, unknown: orphans.length }) : say("tableRecoveredUnknown", { restored }), told);
      } else {
        this.host.notices.noticeOwner(registryReadable ? say("tableLost", { count: orphans.length }) : say("tableLostUnknown"), told);
      }
    }
    // Messages and reports a task handed to its owning session whose note is
    // still unread: the wake queued for them lived in memory; the note is on
    // disk, so the wake is owed again.
    // A question's note stands only while its task waits on it: one left on
    // disk by a withdrawal that could not be written (the wait ended, or
    // never began) is taken back now.
    const standing = new Set(this.store.list().map((t) => t.askViaMain?.note).filter((n): n is string => !!n));
    // The owner's session too: a notice about sub-sessions as a whole has no task.
    let ownerKey: string | undefined;
    try { ownerKey = this.deps.ownerKey?.(); } catch { ownerKey = undefined; }
    for (const parentKey of new Set([...this.store.list().map((t) => t.parentKey), ...(ownerKey ? [ownerKey] : [])])) {
      this.host.safely(() => {
        while (this.host.speech.withdrawMessageNote(parentKey, (n) => { const ask = askNoteName(n); return ask !== undefined && !standing.has(ask); })) { /* next */ }
      }, "take back stale question notes");
      // An idle reminder whose cache has expired since (or whose task ran) is not woken for again.
      this.host.safely(() => this.host.idleReminder.withdrawStale(parentKey), "take back stale idle reminders");
      this.host.safely(() => { if (this.host.speech.hasWakeNote(parentKey)) this.host.speech.wakeForMessages(parentKey); }, "wake for unread task notes");
    }
    const current = this.store.read();
    for (const task of current.tasks) {
      if ((TERMINAL_STATUSES.has(task.status) || task.status === "finished") && this.mayCleanUp(task, current)) {
        // Unknown (cron unreadable) is tried too; removing throws then, and is logged.
        if (this.deps.cronJobCount(task.sessionKey) !== 0) this.host.safely(() => this.deps.removeCronJobs(task.sessionKey), "remove cron jobs");
      }
      // Delivered, with its note still unread: woken above, like a message.
      if (task.status === "finished" && !task.reportDelivered) this.host.reports.deliverReport(task);
      if (registryReadable && OPEN_STATUSES.has(task.status) && !this.host.backendFor(task).hasSession(task)) {
        if (task.startDelivered) {
          // A turn completed, so it did things, and the registry came back
          // without its conversation: it cannot resume, and starting it over
          // without that history could repeat what it did.
          const why = this.host.notices.noConversation(task, "its conversation could not be found after a restart");
          const failed = this.host.transition(task.id, "fail", { reason: why.reason });
          if (failed.ok) this.host.notices.reportFailure(failed.record, why.notice, NO_SESSION_CAUSE);
          continue;
        }
        // No turn of it ever completed. If its first turn was cut short, the
        // SDK session id is linked as soon as the SDK reports it (before any
        // tool call), so without one that turn almost surely did nothing; it
        // starts over, and recovery has set resumeNeeded, so the new first
        // turn also tells it to check for side effects first.
        this.host.safely(() => this.host.backendFor(task).ensureSession(task), "registry entry");
      }
    }
    // Queues what it wakes; start() schedules once everything here is done.
    this.host.checkExternalWaits("after a restart");
  }

  /** Archive finished tasks after 7 days; forget ended ones after 30. Only what mayCleanUp allows. */
  sweep(): void {
    const now = this.host.now();
    const forget: string[] = [];
    this.deps.managedCleanup?.()?.settleSpend?.(this.store.list());
    // A cloud task that ended (cancelled, failed, archived) has its remote
    // session deleted: its record keeps the id, and a deletion that failed
    // is tried again here.
    for (const task of this.store.list()) if (TERMINAL_STATUSES.has(task.status)) this.releaseRemote(task);
    const table = this.store.read();
    for (const task of table.tasks) {
      if (!this.mayCleanUp(task, table)) continue;
      // An archived acp task whose scratch directory could not go yet (its agent was still ending, a failed delete): again now.
      if (task.status === "archived") this.removeScratch(task, table.tasks);
      // A finished task still owing an answer (pending, or held for the
      // owner's next message) stays finished: archived, it could never be
      // woken to give it, and its input would go with the record.
      // Nor is a task archived or forgotten while its report note is still
      // unread: the note holds only the start of the report, and points to
      // task_status for the rest.
      if (this.host.reports.reportNotePending(task) || this.host.reports.earlierReportPending(task)) continue;
      // Nor while a message it handed over is unread: restart recovery finds
      // the session to wake through its tasks' records.
      if (this.deps.hasPendingNote(task.parentKey, (n) => messageNoteNameOf(n)?.startsWith(`${task.id}:`) === true)) continue;
      // Nor while its report still asks something of the owner: until they
      // do it (or say it is done), the task is theirs and stays in view.
      if (needsOwner(task)) continue;
      if (task.status === "finished" && task.reportDelivered && task.pendingInput.length === 0
        && now - (task.endedAt ?? task.lastActivityAt) > FINISHED_KEEP_MS) {
        const outcome = this.host.transition(task.id, "archive", { reason: "finished more than 7 days ago" });
        if (outcome.ok) {
          this.host.safely(() => this.host.backendFor(task).unlinkSession(task), "unlink archived");
          this.releaseRemote(outcome.record);
          this.removeScratch(outcome.record);
        }
      } else if (TERMINAL_STATUSES.has(task.status) && now - (task.endedAt ?? task.lastActivityAt) > ENDED_KEEP_MS) {
        // A cloud task whose remote session is not deleted yet keeps its record (the id the deletion needs).
        if (task.backend === "managed" && task.remote?.sessionId && !task.remote.deleted) continue;
        // Nor one whose spend is not all in the usage ledger yet (settleSpend, above, reads the record).
        if ((task.remote?.spentCents ?? 0) > (task.remote?.ledgerCents ?? 0)) continue;
        // A failed task's unanswered owner input goes only once it is handed
        // back in full; a handback that could not be written is tried again here.
        if (task.status === "failed" && !task.handedBack && task.pendingInput.some(isOwnerInput) && !this.host.notices.handBack(task)) continue;
        // An acp task keeps its record (the path) until its scratch directory is gone.
        if (!this.removeScratch(task, table.tasks)) {
          // Busy: an agent still holding it is ended now, so the next sweep can delete it.
          this.host.safely(() => this.host.backendFor(task).unlinkSession(task), "end agent before cleanup");
          continue;
        }
        forget.push(task.id);
      }
    }
    // Cancelled and failed tasks keep their registry link until here, so /s
    // can still show them; dropped together with the record.
    for (const id of forget) {
      const task = this.store.get(id);
      if (task && task.status !== "archived") this.host.safely(() => this.host.backendFor(task).unlinkSession(task), "unlink ended");
    }
    this.store.remove(forget);
  }

  /**
   * An archived or forgotten acp task: its own scratch directory and its agent's home go (the
   * caller checked mayCleanUp). Never while a turn or its agent may still be
   * using it. True when the directory is gone, or was never Tomo's to delete:
   * the record may go; false keeps the record, for the next sweep to try again.
   */
  private removeScratch(record: SubsessionRecord, tasks: readonly SubsessionRecord[] = this.store.list()): boolean {
    if (record.backend !== "acp" || (record.acp?.scratch !== true && record.acp?.home !== true)) return true;
    if (this.host.driving.has(record.id) || this.host.inflight.has(record.id)) return false;
    // Another task working in it (a record from before spawn refused that): kept while that record is.
    const dir = record.acp.cwd;
    if (record.acp.scratch && tasks.some((t) => t.id !== record.id && t.acp && (t.acp.cwd === dir || t.acp.cwd.startsWith(`${dir}/`)))) return false;
    const remove = this.deps.acpRemoveScratch;
    if (!remove) return false;
    try {
      const outcome = remove(record);
      if (outcome === "removed") log.info({ id: record.id }, "Removed an ended agent CLI task's scratch directory");
      return outcome !== "busy";
    } catch (err) {
      log.warn({ err, id: record.id }, "Could not remove an ended agent CLI task's scratch directory; trying again at the next sweep");
      return false;
    }
  }

  /** Delete an ended cloud task's remote session (in the background; tried again by the sweep). */
  releaseRemote(record: SubsessionRecord): void {
    if (record.backend !== "managed" || !record.remote?.sessionId || record.remote.deleted) return;
    // Even with the switch off: an ended task's remote history is still deleted.
    const backend = this.deps.managedCleanup?.() ?? this.host.backendFor(record);
    if (!backend.release || this.releasing.has(record.id)) return;
    this.releasing.add(record.id);
    void backend.release(record)
      .catch((err) => log.warn({ err, id: record.id }, "Could not delete an ended cloud task's remote session; trying again later"))
      .finally(() => this.releasing.delete(record.id));
  }
}
