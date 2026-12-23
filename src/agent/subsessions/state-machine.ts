import type { SubsessionStatus, WaitingOn } from "./types.js";

/**
 * Every way a task's lifecycle can change, and the table of what each does
 * from each status. Pure: ./store.ts applies it under the lock (compare-and-set
 * on the status), and nothing else writes `status`. Rules:
 * - Autonomous work lands in `queued`, and `start` (the scheduler) is its only
 *   way to `active`, so the slot cap and quota gate apply in one place.
 *   `owner_message` or the answer to a question from waiting, and `reopen`
 *   (inside a running turn) take no slot; a finished task's turn without the
 *   owner's words waits in the driver (`waitsForSlot`).
 * - The owner is never queued. Only the owner, or the owning session's answer
 *   to the task's question, wakes waiting(owner): a cron firing there is kept
 *   ("same").
 * - Otherwise the owning session's `note` is autonomous: it wakes
 *   waiting(external) into `queued`; to a task paused at a limit it is a
 *   `release`, also into `queued`.
 */
export const SUBSESSION_EVENTS = [
  "start",
  "wait_external",
  "stuck",
  "ask",
  "finish",
  "reopen",
  "owner_message",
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

export interface TransitionTarget {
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

/** One event's row of the table: where it takes a task from `status`. */
type TransitionRule = (status: SubsessionStatus, waitingOn: WaitingOn | undefined) => TransitionResult;

/** Open and not waiting: a message to such a task is legal and moves nothing. */
const takesInputAsIs = (status: SubsessionStatus): boolean => status === "queued" || status === "active" || status === "finished";
/** Not yet ended: queued, active, waiting or finished. */
const notEnded = (status: SubsessionStatus): boolean => takesInputAsIs(status) || status === "waiting";

/** Every event's rule. A Record over the event union: a new event does not compile without its row. */
const TRANSITIONS: Record<SubsessionEvent, TransitionRule> = {
  start: (status) => status === "queued" ? ACTIVE : null,
  wait_external: (status) => status === "active" ? WAIT_EXTERNAL : null,
  stuck: (status) => status === "active" ? WAIT_OWNER : null,
  ask: (status) => status === "active" || status === "waiting" ? WAIT_OWNER : null,
  finish: (status) => status === "active" || status === "waiting" ? { status: "finished" } : null,
  reopen: (status) => status === "finished" ? ACTIVE : null,
  owner_message: (status) => {
    if (status === "waiting") return ACTIVE;
    return takesInputAsIs(status) ? "same" : null;
  },
  // To waiting(owner) only as the answer to the task's question: a note
  // to any other owner wait is held or is a `release` (the service's guard
  // refuses it under the lock).
  note: (status, waitingOn) => {
    if (status === "waiting") return waitingOn === "external" ? QUEUED : ACTIVE;
    return takesInputAsIs(status) ? "same" : null;
  },
  // The owning session lifts a pause the harness made (the service checks
  // which pauses it may). Its own act, not the owner's message: through
  // the scheduler, like its note to a task waiting on something external.
  release: (status, waitingOn) => status === "waiting" && waitingOn === "owner" ? QUEUED : null,
  cron_wake: (status, waitingOn) => {
    if (status === "waiting") return waitingOn === "external" ? QUEUED : "same";
    return status === "queued" || status === "active" ? "same" : null;
  },
  // The report turn itself already ran (the SDK starts it; it cannot be
  // held). What follows it is autonomous work, so it goes through the
  // scheduler like a cron check-back.
  background_report: (status, waitingOn) => {
    if (status === "waiting") return waitingOn === "external" ? QUEUED : "same";
    return takesInputAsIs(status) ? "same" : null;
  },
  restart: (status) => status === "active" ? QUEUED : null,
  // Not a wake: the task's own turn moved it to waiting (task_ask, a
  // pause) and a crash cut that turn short. Its inputs are still owed a
  // completed turn, and only restart recovery sends this.
  recover_cut_short: (status) => status === "waiting" ? QUEUED : null,
  self_restart: (status) => status === "active" ? WAIT_OWNER : null,
  // Idempotent: cancelling a cancelled task is a legal no-op.
  cancel: (status) => {
    if (status === "cancelled") return "same";
    return notEnded(status) ? { status: "cancelled" } : null;
  },
  fail: (status) => notEnded(status) ? { status: "failed" } : null,
  archive: (status) => status === "finished" ? { status: "archived" } : null,
};

export function nextStatus(status: SubsessionStatus, waitingOn: WaitingOn | undefined, event: SubsessionEvent): TransitionResult {
  // An event outside the union (read from data another build wrote) has no
  // row, and nothing a plain object inherits may stand in for one: undefined,
  // which the type does not admit and no caller can act on.
  if (!Object.hasOwn(TRANSITIONS, event)) return undefined as unknown as TransitionResult;
  return TRANSITIONS[event](status, waitingOn);
}

export class IllegalTransitionError extends Error {
  constructor(readonly id: string, readonly from: SubsessionStatus, readonly event: SubsessionEvent) {
    super(`Sub-session ${id}: "${event}" is not allowed from ${from}`);
    this.name = "IllegalTransitionError";
  }
}
