import type { TurnInFlight, TurnTally } from "./turn-plan.js";

/**
 * What SubsessionService holds in memory about ONE task, between the writes to
 * its record. One object per task, so a task's whole in-memory state reads in
 * one place, and a new fact about a task is a field here, not another
 * collection keyed by task.
 *
 * Never persisted. A restart starts every task with none of it: what has to
 * outlive the process is on the record, and recovery rebuilds the rest.
 *
 * Absent and all-default mean the same, so an entry is dropped once it holds
 * nothing (`clear`): the process would otherwise keep one for every task it
 * ever ran. Hold no reference to an entry across an await: write through `of`.
 */
export interface TaskRuntime {
  /** A driver is running its turns, one after another, until none is due. */
  driving: boolean;
  /** Its turn in flight (see TurnInFlight): set when the driver starts the turn, gone when it ends. */
  inflight?: TurnInFlight;
  /** What it did since its turn began (see TurnTally). */
  tally?: TurnTally;
  /** A "continue" is owed: its next turn starts with no input to mark it. */
  continueOwed: boolean;
  /** Its last turn did not complete (its start or "continue" runs again, with no input to mark it). */
  lastTurnFailed: boolean;
  /** Inputs of a completed turn whose result could not be written: the next turn says they may have been acted on. */
  unsavedSeen?: number;
  /** The last turn's messages that could not be delivered: the next turn is shown them. */
  answerLost?: string[];
  /** Its last result could not be written: no turn until this timer asks again. */
  settleTimer?: NodeJS.Timeout;
}

/**
 * Every task's `TaskRuntime`, by task id. The service writes through `of`
 * and reads through `peek`; its collaborators get the read-only views below,
 * each shaped like the Set or Map it stands for.
 */
export class TaskRuntimes {
  private readonly byId = new Map<string, TaskRuntime>();

  /** The task's state to change, made on first use. */
  of(id: string): TaskRuntime {
    let runtime = this.byId.get(id);
    if (!runtime) {
      runtime = { driving: false, continueOwed: false, lastTurnFailed: false };
      this.byId.set(id, runtime);
    }
    return runtime;
  }

  /** Forget one fact about the task; once nothing is left, the task's entry goes. */
  clear(id: string, field: keyof TaskRuntime): void {
    const runtime = this.byId.get(id);
    if (!runtime) return;
    if (field === "driving" || field === "continueOwed" || field === "lastTurnFailed") runtime[field] = false;
    else delete runtime[field];
    this.dropIfEmpty(id, runtime);
  }

  /** Every field false or unset: what `of` would make. A field added later keeps its entry while it holds anything. */
  private dropIfEmpty(id: string, runtime: TaskRuntime): void {
    if (Object.values(runtime).every((value) => value === false || value === undefined)) this.byId.delete(id);
  }

  /** The task's state to read: undefined for a task nothing has been noted about. */
  peek(id: string): Readonly<TaskRuntime> | undefined {
    return this.byId.get(id);
  }

  /** The turns in flight, whichever task's. */
  turns(): TurnInFlight[] {
    return [...this.byId.values()].flatMap((runtime) => (runtime.inflight ? [runtime.inflight] : []));
  }

  /**
   * What is held for a turn or a retry right now, as `<task>.<field>`: none once
   * nothing runs and no write is owed another try.
   */
  busy(): string[] {
    return [...this.byId].flatMap(([id, runtime]) => [
      ...(runtime.driving ? [`${id}.driving`] : []),
      ...(runtime.inflight ? [`${id}.inflight`] : []),
      ...(runtime.settleTimer ? [`${id}.settleTimer`] : []),
    ]);
  }

  /** Stop every retry timer (shutdown): nothing asks again in this process. */
  clearSettleTimers(): void {
    for (const [id, runtime] of this.byId) {
      if (runtime.settleTimer) clearTimeout(runtime.settleTimer);
      delete runtime.settleTimer;
      this.dropIfEmpty(id, runtime);
    }
  }

  readonly driving: Pick<ReadonlySet<string>, "has"> = { has: (id) => this.byId.get(id)?.driving === true };
  readonly inflight: Pick<ReadonlyMap<string, TurnInFlight>, "get" | "has"> = {
    get: (id) => this.byId.get(id)?.inflight,
    has: (id) => this.byId.get(id)?.inflight !== undefined,
  };
  readonly tally: Pick<ReadonlyMap<string, TurnTally>, "get"> = { get: (id) => this.byId.get(id)?.tally };
  readonly unsavedSeen: Pick<ReadonlyMap<string, number>, "get"> = { get: (id) => this.byId.get(id)?.unsavedSeen };
  /** For the collaborators that settle a "continue" themselves (a task's own words, its finish). */
  readonly continueOwed: Pick<Set<string>, "delete"> = {
    delete: (id) => {
      const owed = this.byId.get(id)?.continueOwed === true;
      this.clear(id, "continueOwed");
      return owed;
    },
  };
}
