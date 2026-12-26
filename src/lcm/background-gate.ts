/**
 * A rewrite's reload closes the live session, killing its background work;
 * delaying the reload instead would let the stale session append orphaned
 * records. So the daemon approves the rewrite and marks it pending in one
 * step, refusing while background work runs and blocking new launches until
 * the reload (agent/compact-reservations.ts).
 */

type CompactRefusalReason =
  | "background-tasks"
  | "awaiting-task-report"
  | "backgrounding"
  | "recent-launch"
  | "already-pending"
  | "session-closing"
  | "daemon-unreachable";

/** A rewrite that published without its reload trigger (the append failed): the session is reloaded all the same. */
export interface UntriggeredRewrite {
  sdkSessionId: string;
  kind: "compact" | "prune";
}

/** `key` and `reservationId` null when no live session is behind it. */
export type CompactReservation =
  | { ok: true; key: string | null; reservationId: string | null }
  | {
    ok: false;
    key: string | null;
    reason: Exclude<CompactRefusalReason, "daemon-unreachable">;
    state: { activeBackgroundTasks: number; awaitingTaskReport: boolean; backgroundingInFlight?: number };
  };

export interface CompactRefusal {
  status: "deferred";
  reason: CompactRefusalReason;
  activeBackgroundTasks?: number;
  error: string;
}

const RETRY = "Nothing was changed — retry later (the next nudge will ask again).";

/** `what` names the operation ("daily rollup", "prune"). */
export function compactRefusal(
  res: Extract<CompactReservation, { ok: false }>,
  what = "rollup",
): CompactRefusal {
  switch (res.reason) {
    case "background-tasks": {
      const n = res.state.activeBackgroundTasks;
      const tasks = n === 1 ? "1 background task is" : `${n} background tasks are`;
      return {
        status: "deferred",
        reason: res.reason,
        activeBackgroundTasks: n,
        error: `${tasks} still running in this session. Not running the ${what}: it reloads the session, which would kill them. Nothing was changed — retry after they finish (the next nudge will ask again).`,
      };
    }
    case "awaiting-task-report":
      return {
        status: "deferred",
        reason: res.reason,
        activeBackgroundTasks: 0,
        error: `A background task just finished and its result has not been reported to this session yet. Not running the ${what}: it reloads the session, which would lose that report. ${RETRY}`,
      };
    case "backgrounding":
      return {
        status: "deferred",
        reason: res.reason,
        error: `A task in this session is being moved to the background right now. Not running the ${what}: it reloads the session, which would kill it. ${RETRY}`,
      };
    case "recent-launch":
      return {
        status: "deferred",
        reason: res.reason,
        error: `A background task was launched in this session moments ago. Not running the ${what}: it reloads the session, which would kill it. ${RETRY}`,
      };
    case "already-pending":
      return {
        status: "deferred",
        reason: res.reason,
        error: `Another compact/rollup of this session is already in progress. Not running the ${what}: two back-to-back rewrites can orphan the chain. ${RETRY}`,
      };
    case "session-closing":
      return {
        status: "deferred",
        reason: res.reason,
        error: `This session was just closed for being idle and its process is still exiting (it may still write the session file). Not running the ${what} until it is gone, a few seconds at most. ${RETRY}`,
      };
  }
}

/** The CLI could not get an answer from a daemon that may be running. */
export function daemonUnreachableRefusal(detail: string, what = "rollup"): CompactRefusal {
  return {
    status: "deferred",
    reason: "daemon-unreachable",
    error:
      `Could not confirm with the running daemon that this session has no background tasks (${detail}). ` +
      `Not running the ${what}: its reload could kill them. Retry later; pass --no-daemon-check only when you are sure no daemon is running.`,
  };
}
