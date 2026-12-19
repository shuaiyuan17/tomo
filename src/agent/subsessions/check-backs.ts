/**
 * A task's waits on something external: the cron check-backs it schedules
 * for itself and its own background work. A fire becomes input (held, when
 * the task waits for the owner), and a wait whose check-back or background
 * work is gone is ended, so no task waits forever. Its own state is the timer
 * that looks again once the cron store can be read.
 */
import { log } from "../../logger.js";
import { ownerT, type OwnerText } from "../../i18n/index.js";
import { formatTomoEvent } from "../../tomo-event.js";
import { type SubsessionStore, type TransitionOptions, type TransitionOutcome } from "./store.js";
import type { SubsessionEvent } from "./state-machine.js";
import { type TaskBackend } from "./backend.js";
import { INPUT_FULL_CAUSE, type NoticeCause } from "./notes.js";
import { PENDING_INPUT_MAX, PENDING_INPUT_OWNER_RESERVE, TERMINAL_STATUSES, appendInput, HARNESS, type SubsessionRecord } from "./types.js";
import { holdInput, inputQueueFull, withoutTimes } from "./record-helpers.js";
import type { ServiceHost, TaskRef } from "./service-host.js";

/** The refusal of a check-back that found the task waiting for the owner by the time the lock was held. */
const WAITING_FOR_OWNER = "waiting for the owner";
/** A wait on the task's own background work gets a turn after this long, while the work still runs (checkExternalWaits). */
export const BACKGROUND_WAIT_MAX_MS = 60 * 60_000;
/** The waiting reason of a task waiting on its own background work (its report wakes it). */
export const BACKGROUND_WAIT_REASON = "waiting for its background work to report back";
/** A task parked while the cron store could not be read: how soon it is looked at again. */
export const CRON_RECHECK_MS = 60_000;

/** What the check-backs need from the service. All read at call time. */
export interface CheckBacksHost extends ServiceHost {
  available(): boolean;
  backendFor(record: TaskRef): TaskBackend;
  kick(id: string): void;
  schedule(): void;
  transition(id: string, event: SubsessionEvent, opts?: TransitionOptions): TransitionOutcome;
  /** THE one check before destructive cleanup (TableUpkeep.mayCleanUp). */
  mayCleanUp(record: SubsessionRecord): boolean;
  /** A harness notice about a task, to its owning session (TaskNotices.tellScope). */
  tellScope(record: SubsessionRecord, notice: OwnerText, cause: NoticeCause): void;
}

export class CheckBacks {
  constructor(private readonly host: CheckBacksHost) {}

  // The service's members under the names the methods below were written with.
  private get deps() { return this.host.deps(); }
  private get store(): SubsessionStore { return this.deps.store; }

  /** Drops the recheck timer (the service is stopping). */
  stop(): void {
    if (this.cronRecheckTimer) clearTimeout(this.cronRecheckTimer);
    this.cronRecheckTimer = undefined;
  }

  private cronRecheckTimer?: NodeJS.Timeout;

  /** A cron job fired on a task key. Returns true when the task took it. */
  onCronFire(key: string, prompt: string, depth = 0): boolean {
    const record = this.host.safeByKey(key);
    if (!record) {
      log.warn({ key }, "Cron fired on an unknown sub-session; dropping it");
      return false;
    }
    if (!this.host.available()) {
      log.warn({ key }, "Cron fired on a sub-session while sub-sessions are off; dropping it");
      return false;
    }
    if (TERMINAL_STATUSES.has(record.status) || record.status === "finished") {
      if (this.host.mayCleanUp(record)) {
        log.info({ id: record.id, status: record.status }, "Cron fired on an ended sub-session; removing its jobs");
        this.host.safely(() => this.deps.removeCronJobs(key), "remove cron jobs");
      } else {
        log.warn({ id: record.id, status: record.status }, "Cron fired on a sub-session whose ending came from a backup; ignored, its jobs kept");
      }
      return false;
    }
    if (record.status === "waiting" && record.waitingOn === "owner") return this.deferCheckBack(record, prompt, depth);
    const outcome = this.host.transition(record.id, "cron_wake", {
      reason: "scheduled check-back",
      // Waiting for the owner by the time the lock is held: kept for their
      // wake instead (an unheld input there would requeue it after a restart).
      guard: (r) => (r.status === "waiting" && r.waitingOn === "owner" ? WAITING_FOR_OWNER : inputQueueFull(r)),
      patch: (r) => { appendInput(r, prompt, HARNESS); },
    });
    if (!outcome.ok) {
      if (outcome.refused === WAITING_FOR_OWNER && depth < 2) {
        const now = this.host.safeGet(record.id);
        return now ? this.deferCheckBack(now, prompt, depth + 1) : false;
      }
      if (outcome.refused) this.host.tellScope(record, ownerT("subsessions")("inputFull", { id: record.id, title: record.title, max: PENDING_INPUT_MAX }), INPUT_FULL_CAUSE);
      return false;
    }
    if (outcome.record.status === "queued") this.host.schedule();
    else this.host.kick(record.id);
    return true;
  }

  /**
   * A check-back that fires while the task waits for the owner. Only the
   * owner wakes it, so the check-back gets no turn of its own; it is kept as
   * input, held for the owner's wake (recovery must not take it for a turn
   * cut short), and the next turn sees it. It is handled, not failed: a
   * refusal here read as an error to the cron scheduler, which retried a
   * one-shot twice and then disabled it. A recurring job firing again while
   * the same check-back still waits adds nothing.
   */
  private deferCheckBack(record: SubsessionRecord, prompt: string, depth = 0): boolean {
    const text = `${formatTomoEvent("subsession-continue", "This check-back fired while you were waiting for the owner. Look at it now, with what the owner sent; act on it only if it still matters.", { name: record.id })}\n\n${prompt}`;
    const same = withoutTimes(text);
    let added = false;
    const outcome = this.host.transition(record.id, "cron_wake", {
      reason: "check-back while waiting for the owner",
      expectFrom: ["waiting"],
      guard: (r) => (r.waitingOn !== "owner" ? "no longer waiting for the owner" : r.pendingInput.some((i) => withoutTimes(i.text) === same) ? undefined : inputQueueFull(r, PENDING_INPUT_OWNER_RESERVE)),
      patch: (r) => {
        if (r.pendingInput.some((i) => withoutTimes(i.text) === same)) return;
        holdInput(r, text, HARNESS);
        added = true;
      },
    });
    if (!outcome.ok) {
      if (outcome.refused && outcome.refused !== "no longer waiting for the owner") {
        this.host.tellScope(record, ownerT("subsessions")("inputFull", { id: record.id, title: record.title, max: PENDING_INPUT_MAX - PENDING_INPUT_OWNER_RESERVE }), INPUT_FULL_CAUSE);
        return false;
      }
      // No longer waiting for the owner (the guard, or the status moved
      // before the lock): an ordinary check-back again.
      const now = this.host.safeGet(record.id);
      return now && depth < 2 && !(now.status === "waiting" && now.waitingOn === "owner") ? this.onCronFire(record.sessionKey, prompt, depth + 1) : false;
    }
    log.info({ id: record.id, added }, "Cron fired on a sub-session waiting for the owner; kept for its next wake");
    return true;
  }

  /**
   * A task waiting on its check-back whose job is gone (the cron store is
   * not fsynced, was unreadable when the task parked, or the job was disabled
   * or removed while Tomo ran) would wait forever: let it run again and
   * schedule a new one itself. Runs after restart recovery and every
   * EXTERNAL_WAIT_CHECK_MS while dispatch is open. A store that still cannot
   * be read is looked at again shortly, in this process. Never schedules:
   * the caller does, once it is safe to.
   */
  checkExternalWaits(when: string): void {
    let unknown = false;
    for (const task of this.store.list()) {
      if (task.status !== "waiting" || task.waitingOn !== "external") continue;
      if (task.waitingReason === BACKGROUND_WAIT_REASON) {
        // Waiting on its own background work: it wakes on the report. Work
        // that is gone with no report reaching it (a restart ends it; a
        // report that landed while its turn was still ending) would leave it
        // waiting forever.
        if (this.host.backendFor(task).hasBackgroundWork?.(task) === true) {
          // Background work that never ends (a dev server, a watcher left
          // running) would keep it waiting for good, uncounted by
          // maxActiveHours: once an hour it gets a turn to look.
          const since = task.transitions.at(-1)?.at ?? this.host.now();
          if (this.host.now() - since < BACKGROUND_WAIT_MAX_MS) continue;
          this.host.transition(task.id, "cron_wake", {
            reason: "its background work was still running after an hour",
            expectFrom: ["waiting"],
            guard: (r) => (r.waitingReason !== BACKGROUND_WAIT_REASON ? "no longer waiting on its background work" : inputQueueFull(r)),
            patch: (r) => { appendInput(r, formatTomoEvent("subsession-continue", "Your background work has been running for an hour without reporting back. Check on it. If it is something that never ends by itself (a server, a watcher), stop it once you no longer need it, or carry on without waiting for it: while it runs, you are only woken like this once an hour."), HARNESS); },
          });
          continue;
        }
        this.host.transition(task.id, "cron_wake", {
          reason: `its background work was no longer running ${when}`,
          expectFrom: ["waiting"],
          guard: (r) => (r.waitingReason !== BACKGROUND_WAIT_REASON ? "no longer waiting on its background work" : inputQueueFull(r)),
          patch: (r) => { appendInput(r, formatTomoEvent("subsession-continue", "The background work you were waiting for is no longer running, and its report may not have reached you (it finished as your turn ended, or a restart stopped it). Check what it produced, then carry on with the task."), HARNESS); },
        });
        continue;
      }
      const jobs = this.deps.cronJobCount(task.sessionKey);
      if (jobs === undefined) { unknown = true; continue; }
      if (jobs > 0) continue;
      this.host.transition(task.id, "cron_wake", {
        reason: `its check-back job was missing ${when}`,
        expectFrom: ["waiting"],
        guard: (r) => (r.waitingOn !== "external" ? "no longer waiting on something external" : inputQueueFull(r)),
        patch: (r) => { appendInput(r, formatTomoEvent("subsession-continue", "Your scheduled check-back is missing (removed, disabled, lost in a restart, or never saved). Check on what you were waiting for, and schedule a new check-back if you still need to wait."), HARNESS); },
      });
    }
    if (unknown) this.armCronRecheck();
  }

  armCronRecheck(): void {
    if (this.cronRecheckTimer || this.deps.isStopping()) return;
    this.cronRecheckTimer = setTimeout(() => {
      this.cronRecheckTimer = undefined;
      this.host.safely(() => this.checkExternalWaits("once the cron store could be read again"), "cron recheck");
      this.host.safely(() => this.host.schedule(), "schedule after the cron recheck");
    }, CRON_RECHECK_MS);
    this.cronRecheckTimer.unref?.();
  }
}
