import type { SubsessionStatus, WaitingOn } from "./types.js";

/**
 * Every way a task's lifecycle can change, and the table of what each does
 * from each status. Pure: ./store.ts applies it under the lock (compare-and-set
 * on the status), and nothing else writes `status`. Rules:
 * - Autonomous work lands in `queued`, and `start` (the scheduler) is its only
 *   way to `active`, so the slot cap and quota gate apply in one place.
 *   `owner_message`/`relay` from waiting and `reopen` (inside a running turn)
 *   take no slot; a finished task's turn without the owner's words waits in
 *   the driver (`waitsForSlot`).
 * - The owner is never queued, and only the owner wakes waiting(owner): a
 *   cron firing there is kept ("same").
 * - The owning session's `note` is autonomous: it wakes waiting(external)
 *   into `queued`; to a task paused at a limit it is a `release`, also into
 *   `queued`. A question to the owner never ends that way.
 */
export const SUBSESSION_EVENTS = [
  "start",
  "wait_external",
  "stuck",
  "ask",
  "finish",
  "reopen",
  "owner_message",
  "relay",
  "note",
  "release",
  "cron_wake",
  "background_report",
  "restart",
  "self_restart",
  "recover_cut_short",
  "cancel",
  "fail",
  "archive",
] as const;
export type SubsessionEvent = typeof SUBSESSION_EVENTS[number];

interface TransitionTarget {
  status: SubsessionStatus;
  waitingOn?: WaitingOn;
}

/**
 * - a target: the event moves the task there;
 * - `"same"`: the event is legal and leaves the status as it is (a message to
 *   a task that is already active still gets its turn);
 * - `null`: illegal from here. The caller refuses it (tests throw).
 */
export type TransitionResult = TransitionTarget | "same" | null;

const ACTIVE: TransitionTarget = { status: "active" };
const QUEUED: TransitionTarget = { status: "queued" };
const WAIT_OWNER: TransitionTarget = { status: "waiting", waitingOn: "owner" };
const WAIT_EXTERNAL: TransitionTarget = { status: "waiting", waitingOn: "external" };

export function nextStatus(status: SubsessionStatus, waitingOn: WaitingOn | undefined, event: SubsessionEvent): TransitionResult {
  const waiting = status === "waiting";
  switch (event) {
    case "start":
      return status === "queued" ? ACTIVE : null;
    case "wait_external":
      return status === "active" ? WAIT_EXTERNAL : null;
    case "stuck":
      return status === "active" ? WAIT_OWNER : null;
    case "ask":
      return status === "active" || waiting ? WAIT_OWNER : null;
    case "finish":
      return status === "active" || waiting ? { status: "finished" } : null;
    case "reopen":
      return status === "finished" ? ACTIVE : null;
    case "owner_message":
    case "relay":
      if (waiting) return ACTIVE;
      return status === "queued" || status === "active" || status === "finished" ? "same" : null;
    case "note":
      // A note to a waiting(owner) task is held for the owner's wake before
      // any transition (relay() appends it held); refused here, so nothing
      // could append it unheld and let restart recovery end that wait.
      if (waiting) return waitingOn === "external" ? QUEUED : null;
      return status === "queued" || status === "active" || status === "finished" ? "same" : null;
    case "release":
      // The owning session lifts a pause the harness made (the service checks
      // which pauses it may). Its own act, not the owner's message: through
      // the scheduler, like its note to a task waiting on something external.
      return waiting && waitingOn === "owner" ? QUEUED : null;
    case "cron_wake":
      if (waiting) return waitingOn === "external" ? QUEUED : "same";
      return status === "queued" || status === "active" ? "same" : null;
    case "background_report":
      // The report turn itself already ran (the SDK starts it; it cannot be
      // held). What follows it is autonomous work, so it goes through the
      // scheduler like a cron check-back.
      if (waiting) return waitingOn === "external" ? QUEUED : "same";
      return status === "queued" || status === "active" || status === "finished" ? "same" : null;
    case "restart":
      return status === "active" ? QUEUED : null;
    case "recover_cut_short":
      // Not a wake: the task's own turn moved it to waiting (task_ask, a
      // pause) and a crash cut that turn short. Its inputs are still owed a
      // completed turn, and only restart recovery sends this.
      return waiting ? QUEUED : null;
    case "self_restart":
      return status === "active" ? WAIT_OWNER : null;
    case "cancel":
      // Idempotent: cancelling a cancelled task is a legal no-op.
      if (status === "cancelled") return "same";
      return status === "queued" || status === "active" || waiting || status === "finished" ? { status: "cancelled" } : null;
    case "fail":
      return status === "queued" || status === "active" || waiting || status === "finished" ? { status: "failed" } : null;
    case "archive":
      return status === "finished" ? { status: "archived" } : null;
  }
}

export class IllegalTransitionError extends Error {
  constructor(readonly id: string, readonly from: SubsessionStatus, readonly event: SubsessionEvent) {
    super(`Sub-session ${id}: "${event}" is not allowed from ${from}`);
    this.name = "IllegalTransitionError";
  }
}
