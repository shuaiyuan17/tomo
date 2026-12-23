import type { TaskEndStatus } from "../watch/protocol.js";

/**
 * What a session's background tasks hold back, as one state.
 *
 *   quiet ──a task joins──▶ running ──the last one leaves──▶ report-due ──a report is seen──▶ quiet
 *                              │                                  │
 *                              └── and none that left owes one ──▶ quiet  ◀── (callers' own time limit)
 *
 * `running`: live non-ambient tasks. Closing the session kills them, so a
 * compact, a retirement and the reaper wait.
 *
 * `report-due`: nothing runs, and the CLI still owes the model a task's
 * report, which it gives in a turn it starts itself. Until that turn's first
 * frame the session looks idle, and a reload then would lose the report. A
 * report is owed for every task that left the set without having been stopped:
 * a stopped task (TaskStop, the owner's Stop) gets no turn of its own, and
 * neither does one that only turned ambient. A task that left with no end on
 * record is owed one: its process may have ended without a word.
 *
 * A report is seen when the CLI starts a turn by itself, when a result says
 * its turn began as a task notification (so also a notification the CLI
 * merged with a message of ours, whose turn we own), and when a notification
 * is echoed among the messages a running turn consumed. One sighting settles
 * every report owed: the session is busy from then on, and what holds a
 * reload during a turn is the turn.
 *
 * The level has replace semantics and is per CLI process (`reset`). Ambient
 * tasks (watchers) are counted apart: they hold only the reaper.
 */
export type BackgroundPhase = "quiet" | "running" | "report-due";

export interface BackgroundLevelEntry { task_id: string; ambient?: boolean }

/** A message's or a result's `origin`, as far as this reads it. */
export interface MessageOriginLike { kind?: string; subkind?: string }

/**
 * Is this the delivery of a background task's own notification? A `subkind`
 * marks a delivery of another sort (a scheduled prompt, another session's
 * message, an outside event), which reports no task.
 */
export function isTaskReportOrigin(origin: MessageOriginLike | undefined): boolean {
  return origin?.kind === "task-notification" && origin.subkind === undefined;
}

export class BackgroundTasks {
  private background = new Set<string>();
  private ambient = new Set<string>();
  /** A task that was not stopped has left the set and no report has been seen since. */
  private reportOwed = false;
  /** When the set last emptied with a report owed (ms epoch). */
  private dueSince = 0;

  constructor(private readonly now: () => number = Date.now) {}

  phase(): BackgroundPhase {
    if (this.background.size > 0) return "running";
    return this.reportOwed ? "report-due" : "quiet";
  }

  /** Live non-ambient tasks. */
  count(): number { return this.background.size; }

  /** Any live task, ambient ones included. */
  anyLive(): boolean { return this.background.size > 0 || this.ambient.size > 0; }

  /** `report-due`, and for less than `maxAgeMs`: a report this code never sees must not hold the session for good. */
  reportDueWithin(maxAgeMs: number): boolean {
    return this.phase() === "report-due" && this.now() - this.dueSince < maxAgeMs;
  }

  /**
   * The SDK's new level. `ended` is how each task that has reported an end
   * ended (the level drops a task only after its end report, when it has one).
   * True when no non-ambient task is live after it.
   */
  level(entries: readonly BackgroundLevelEntry[], ended: ReadonlyMap<string, TaskEndStatus> = new Map()): boolean {
    const background = new Set(entries.filter((entry) => !entry.ambient).map((entry) => entry.task_id));
    const ambient = new Set(entries.filter((entry) => entry.ambient).map((entry) => entry.task_id));
    let owes = false;
    for (const id of this.background) {
      if (background.has(id) || ambient.has(id)) continue;
      if (ended.get(id) !== "stopped") owes = true;
    }
    const wasRunning = this.background.size > 0;
    this.background = background;
    this.ambient = ambient;
    if (owes) this.reportOwed = true;
    if (wasRunning && background.size === 0 && this.reportOwed) this.dueSince = this.now();
    return background.size === 0;
  }

  /** A task's report reached the model, or the turn that carries it has begun. */
  reportSeen(): void {
    this.reportOwed = false;
  }

  /** The CLI process is gone, and its tasks and anything it owed with it. */
  reset(): void {
    this.background.clear();
    this.ambient.clear();
    this.reportOwed = false;
  }
}
