import { clip, type TaskEndStatus, type WatchTask } from "../watch/protocol.js";
import { redactCommand } from "./redact-command.js";
import { BOARD_TASK_ID, type WebTask } from "./protocol.js";

/** An ended task stays on the board this long, shown as ended, then goes. */
export const TASK_RETENTION_MS = 60_000;
/** Per session; live tasks are kept before ended ones. */
export const MAX_SESSION_TASKS = 64;
/** Across all sessions, so the snapshot below has a fixed worst-case size. */
export const MAX_BOARD_TASKS = 128;
/** Text length in the snapshot (live updates carry up to 200). */
export const SNAPSHOT_DESCRIPTION_LIMIT = 80;
export const SNAPSHOT_SUMMARY_LIMIT = 120;
/** channels/web.ts reserves this much of the IPC frame, so the snapshot is never truncated. */
export const MAX_SNAPSHOT_TASK_BYTES = MAX_BOARD_TASKS * 3 * 1024;
/** Ended tasks kept per session for the `/tasks` chat command (never published). */
const MAX_SESSION_HISTORY = 100;
/** An ended task older than this leaves the `/tasks` history. */
export const HISTORY_RETENTION_MS = 36 * 60 * 60 * 1000;

/** One session's tasks as the `/tasks` chat command reads them (see `TaskBoard.listFor`). */
export interface SessionTaskList {
  /** Running, non-ambient, oldest first. */
  running: Array<WebTask & { lastActiveAt?: number }>;
  /** Ended at or after `since`, non-ambient, newest first. */
  ended: WebTask[];
}
const LABEL_LIMIT = 40;

export interface TaskBoardOptions {
  now?: () => number;
  retainMs?: number;
  /**
   * Called once per send: every slot in it is routed by the same snapshot, so a
   * rule change mid-send cannot merge two sources. Never cached across sends.
   * Hidden slots keep receiving events.
   */
  router?: () => (slot: string) => string | undefined;
  /** The sub-session a slot is the session of (`s12` for `task:s12`), stamped on its tasks as `subsessionId`. */
  subsessionOf?: (slot: string) => string | undefined;
}

/** In the daemon, so a browser that connects late still sees what just finished. */
export class TaskBoard {
  /** Everything known, per session (bounded by MAX_SESSION_TASKS). */
  private sessions = new Map<string, Map<string, WebTask>>();
  /** What the browser was last sent, per session (bounded by MAX_BOARD_TASKS). */
  private shown = new Map<string, WebTask[]>();
  /** For each shown browser session: task id → the slot it came from. */
  private shownSlots = new Map<string, Map<string, string>>();
  /** tool_use id per slot and task (never published; used to read a shell's full command). */
  private toolUses = new Map<string, Map<string, string>>();
  /** Models learned per slot and task (kept when an update replaces the live tasks). */
  private models = new Map<string, Map<string, string>>();
  /** Ended tasks kept past the panel's window for `/tasks`; never published. */
  private history = new Map<string, Map<string, WebTask>>();
  /** Per slot and task: when progress last changed (for `/tasks`; never published). */
  private activity = new Map<string, Map<string, number>>();
  /** Fires when the oldest history entry is past its retention (see forget). */
  private historyTimer: ReturnType<typeof setTimeout> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly now: () => number;
  private readonly retainMs: number;

  private readonly router: () => (slot: string) => string | undefined;
  private readonly subsessionOf: (slot: string) => string | undefined;

  constructor(private readonly send: (sessionId: string, tasks: WebTask[]) => void, options: TaskBoardOptions = {}) {
    this.now = options.now ?? Date.now;
    this.retainMs = options.retainMs ?? TASK_RETENTION_MS;
    this.router = options.router ?? (() => (slot) => slot);
    this.subsessionOf = options.subsessionOf ?? (() => undefined);
  }

  /** Through the same gate as every update, compact and bounded by MAX_SNAPSHOT_TASK_BYTES. */
  snapshot(): WebTask[] {
    this.publish();
    return [...this.shown.values()].flat()
      .map((task) => ({ ...task, description: clip(task.description, SNAPSHOT_DESCRIPTION_LIMIT),
        ...(task.summary !== undefined ? { summary: clip(task.summary, SNAPSHOT_SUMMARY_LIMIT) } : {}) }));
  }


  /** Exactly what the last `publish` sent (re-run first): nothing the panel does not show can be opened. */
  locate(sessionId: string, taskId: string): { slot: string; task: WebTask } | undefined {
    this.publish();
    const slot = this.shownSlots.get(sessionId)?.get(taskId);
    const task = this.shown.get(sessionId)?.find((t) => t.taskId === taskId);
    return slot !== undefined && task ? { slot, task: { ...task } } : undefined;
  }

  /** Record a task's model (read from its transcript) and republish. */
  setModel(slot: string, taskId: string, model: string): void {
    const models = this.models.get(slot) ?? new Map<string, string>();
    if (models.get(taskId) === model) return;
    models.set(taskId, model);
    this.models.set(slot, models);
    const task = this.sessions.get(slot)?.get(taskId);
    if (task) { this.sessions.get(slot)!.set(taskId, { ...task, model }); this.publish(); }
  }

  /** The tool_use id a task was started by, if known. */
  toolUseOf(slot: string, taskId: string): string | undefined { return this.toolUses.get(slot)?.get(taskId); }

  /** Does the board hold any task (live or retained) under a slot `match` accepts? */
  holdsAny(match: (slot: string) => boolean): boolean {
    for (const slot of this.sessions.keys()) if (match(slot)) return true;
    return false;
  }

  /** Whether the board holds any task of this slot (live or recently ended). */
  hasSlot(slot: string): boolean { return this.sessions.has(slot); }

  /** Whether the board still holds this task (live or recently ended). */
  holds(slot: string, taskId: string): boolean { return this.sessions.get(slot)?.has(taskId) ?? false; }

  /** Whether a task's model is already known. */
  hasModel(slot: string, taskId: string): boolean { return this.models.get(slot)?.has(taskId) ?? false; }

  apply(sessionId: string, live: WatchTask[], ended: { taskId: string; status: TaskEndStatus }[] = []): void {
    const now = this.now();
    const old = this.sessions.get(sessionId) ?? new Map<string, WebTask>();
    const next = new Map<string, WebTask>();
    for (const task of live) {
      // Bounded fields keep the snapshot size a guarantee (see above).
      if (!BOARD_TASK_ID.test(task.taskId)) continue;
      if (task.toolUseId) slotMap(this.toolUses, sessionId).set(task.taskId, task.toolUseId);
      const previous = old.get(task.taskId);
      if (previous && progressed(previous, task)) slotMap(this.activity, sessionId).set(task.taskId, now);
      next.set(task.taskId, boardTask(sessionId, task, this.models.get(sessionId)?.get(task.taskId), previous?.endedAt ?? now));
    }
    for (const [id, task] of old) {
      if (next.has(id)) continue;
      // Left the live set: keep it, ended, for the retention window.
      next.set(id, task.state === "running" ? { ...task, state: "ended", endedAt: now } : task);
    }
    for (const report of ended) {
      const task = next.get(report.taskId);
      if (task && task.state === "ended") next.set(task.taskId, { ...task, state: report.status });
    }
    this.store(sessionId, next);
  }

  /** Exactly the slot asked for (the caller picks one the chat may see); watchers left out, as on the panel. */
  listFor(slot: string, since: number): SessionTaskList {
    const activity = this.activity.get(slot);
    const running = [...(this.sessions.get(slot)?.values() ?? [])]
      .filter((task) => task.state === "running" && task.endedAt === undefined && !task.ambient)
      .sort((a, b) => a.startedAt - b.startedAt || a.taskId.localeCompare(b.taskId))
      .map((task) => ({ ...task, ...(activity?.get(task.taskId) !== undefined ? { lastActiveAt: activity.get(task.taskId)! } : {}) }));
    const live = new Set(running.map((task) => task.taskId));
    const ended = [...(this.history.get(slot)?.values() ?? [])]
      // A resumed task (same id) is listed as running, not also as done.
      .filter((task) => !task.ambient && !live.has(task.taskId) && task.endedAt! >= since)
      .sort((a, b) => b.endedAt! - a.endedAt!)
      .map((task) => ({ ...task }));
    return { running, ended };
  }

  dispose(): void { clearTimeout(this.timer); this.timer = undefined; clearTimeout(this.historyTimer); this.historyTimer = undefined; }

  private store(sessionId: string, next: Map<string, WebTask>): void {
    // Per session, live tasks first, then the most recently ended.
    const list = [...next.values()];
    // An ended task whose work runs on counts as live here, so the cap never drops it before that work.
    const settled = settledTimes(next);
    const live = list.filter((task) => settled.get(task.taskId) === undefined).sort(capOrder(next));
    const done = list.filter((task) => settled.get(task.taskId) !== undefined).sort(settledOrder(next, settled));
    const kept = [...live, ...done].slice(0, MAX_SESSION_TASKS);
    this.remember(sessionId, list.filter((task) => task.endedAt !== undefined));
    if (kept.length) this.sessions.set(sessionId, new Map(kept.map((task) => [task.taskId, task])));
    else this.sessions.delete(sessionId);
    this.publish();
  }

  /** Record ended tasks (and later status patches) in the slot's `/tasks` history. */
  private remember(slot: string, done: WebTask[]): void {
    const cutoff = this.now() - HISTORY_RETENTION_MS;
    const history = this.history.get(slot) ?? new Map<string, WebTask>();
    for (const task of done) history.set(task.taskId, task);
    const list = [...history.values()].filter((task) => task.endedAt! >= cutoff)
      .sort((a, b) => b.endedAt! - a.endedAt!).slice(0, MAX_SESSION_HISTORY);
    if (list.length) this.history.set(slot, new Map(list.map((task) => [task.taskId, task])));
    else this.history.delete(slot);
    this.scheduleForget();
  }

  /** On its own timer: a slot that never hears of a task again would otherwise keep its history while the board idles. */
  private forget(): void {
    const cutoff = this.now() - HISTORY_RETENTION_MS;
    for (const [slot, history] of [...this.history]) {
      for (const [id, task] of [...history]) if (task.endedAt! < cutoff) history.delete(id);
      if (!history.size) this.history.delete(slot);
    }
    this.scheduleForget();
  }

  /** Sets the history timer, unless one is waiting: what is remembered later is due later. */
  private scheduleForget(): void {
    if (this.historyTimer) return;
    let oldest = Infinity;
    for (const history of this.history.values()) for (const task of history.values()) oldest = Math.min(oldest, task.endedAt!);
    if (oldest === Infinity) return;
    this.historyTimer = setTimeout(() => { this.historyTimer = undefined; this.forget(); }, Math.max(0, oldest + HISTORY_RETENTION_MS - this.now()) + 1);
    this.historyTimer.unref?.();
  }

  /**
   * The gate: nowhere else calls `send`. Expires ended tasks, routes each slot
   * once, and shares capacity among visible slots only: running tasks first,
   * round-robin across sessions, then ended, then watchers. A hidden session
   * is sent as empty; a running task that does not fit appears when there is room.
   */
  publish(): void {
    this.expire();
    dropUnless(this.toolUses, (slot, id) => this.sessions.get(slot)?.has(id) ?? false);
    dropUnless(this.activity, (slot, id) => this.sessions.get(slot)?.get(id)?.state === "running");
    dropUnless(this.models, (slot, id) => this.sessions.get(slot)?.has(id) ?? false);
    const route = this.router();
    const targets = new Map<string, string>();
    for (const slot of this.sessions.keys()) {
      const target = route(slot);
      if (target !== undefined) targets.set(slot, target);
    }
    const { out, slots } = this.byTarget(this.pick([...targets.keys()].sort()), targets);
    this.shownSlots = slots;
    for (const id of new Set([...this.shown.keys(), ...out.keys()])) {
      const list = out.get(id) ?? [];
      const before = this.shown.get(id) ?? [];
      if (JSON.stringify(before) === JSON.stringify(list)) continue;
      if (list.length) this.shown.set(id, list); else this.shown.delete(id);
      this.send(id, list.map((task) => ({ ...task })));
    }
    this.schedule();
  }

  /** Drops what settled a retention window ago, and a session left with nothing. */
  private expire(): void {
    const now = this.now();
    for (const [sessionId, tasks] of [...this.sessions]) {
      const settled = settledTimes(tasks);
      for (const [id, task] of tasks) {
        const at = settled.get(id);
        if (at !== undefined && task.state !== "running" && now - at >= this.retainMs) tasks.delete(id);
      }
      if (!tasks.size) this.sessions.delete(sessionId);
    }
  }

  /**
   * The tasks each visible slot may show, within MAX_BOARD_TASKS. Activity
   * first: running (an ended task whose work runs on included), then recently
   * ended; watchers (ambient) only get what is left, so they never take a
   * running task's place.
   */
  private pick(ids: string[]): Map<string, WebTask[]> {
    const picked = new Map<string, WebTask[]>(ids.map((id) => [id, []]));
    let room = MAX_BOARD_TASKS;
    const settled = new Map(ids.map((id) => [id, settledTimes(this.sessions.get(id)!)]));
    for (const [ambient, ended] of [[false, false], [false, true], [true, false], [true, true]] as const) {
      const queues = ids.map((id) => {
        const at = settled.get(id)!;
        const tasks = [...this.sessions.get(id)!.values()]
          .filter((task) => (at.get(task.taskId) !== undefined) === ended && task.ambient === ambient);
        return { id, tasks: ended ? tasks.sort(settledOrder(this.sessions.get(id)!, at)) : tasks.sort(capOrder(this.sessions.get(id)!)) };
      });
      for (let round = 0; room > 0 && queues.some((q) => q.tasks.length > round); round++) {
        for (const queue of queues) {
          const task = queue.tasks[round];
          if (room > 0 && task) { picked.get(queue.id)!.push(task); room--; }
        }
      }
    }
    return picked;
  }

  /** The picked tasks under the browser session each slot routes to, and each one's slot. */
  private byTarget(picked: Map<string, WebTask[]>, targets: Map<string, string>): { out: Map<string, WebTask[]>; slots: Map<string, Map<string, string>> } {
    const out = new Map<string, WebTask[]>();
    const slots = new Map<string, Map<string, string>>();
    for (const [slot, tasks] of picked) {
      const target = targets.get(slot)!;
      const subsessionId = this.subsessionOf(slot);
      out.set(target, [...(out.get(target) ?? []), ...tasks.map((task) => ({ ...task, sessionId: target, ...(subsessionId ? { subsessionId } : {}) }))]);
      const bySlot = slots.get(target) ?? new Map<string, string>();
      for (const task of tasks) bySlot.set(task.taskId, slot);
      slots.set(target, bySlot);
    }
    return { out, slots };
  }

  private schedule(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    let next = Infinity;
    for (const tasks of this.sessions.values()) {
      for (const at of settledTimes(tasks).values()) if (at !== undefined) next = Math.min(next, at + this.retainMs);
    }
    if (next === Infinity) return;
    this.timer = setTimeout(() => { this.timer = undefined; this.publish(); }, Math.max(0, next - this.now()));
    this.timer.unref?.();
  }
}

/** The slot's own map in a per-slot map, made and stored when missing. */
function slotMap<V>(bySlot: Map<string, Map<string, V>>, slot: string): Map<string, V> {
  const map = bySlot.get(slot) ?? new Map<string, V>();
  bySlot.set(slot, map);
  return map;
}

/** Drops each task entry `keep` refuses, and a slot left with none. */
function dropUnless<V>(bySlot: Map<string, Map<string, V>>, keep: (slot: string, taskId: string) => boolean): void {
  for (const [slot, map] of [...bySlot]) {
    for (const id of [...map.keys()]) if (!keep(slot, id)) map.delete(id);
    if (!map.size) bySlot.delete(slot);
  }
}

/** Did the update move the task on (a tool, a summary, tokens)? */
function progressed(previous: WebTask, task: WatchTask): boolean {
  return previous.toolUses !== task.toolUses || previous.lastTool !== task.lastTool
    || previous.summary !== task.summary || previous.totalTokens !== task.totalTokens;
}

/** A live task as the board keeps it, every field bounded. `endedAt`: used only when the task reported its end. */
function boardTask(sessionId: string, task: WatchTask, model: string | undefined, endedAt: number): WebTask {
  const reported = task.status;
  return {
    sessionId,
    taskId: task.taskId,
    taskType: clip(task.taskType, LABEL_LIMIT),
    ...(task.subagentType ? { subagentType: clip(task.subagentType, LABEL_LIMIT) } : {}),
    ...(model ? { model } : {}),
    // Shell commands are redacted here, before any send (see redact-command.ts).
    description: clip(task.taskType === "local_bash" ? redactCommand(task.description) : task.description, 200),
    ...(task.parentTaskId && BOARD_TASK_ID.test(task.parentTaskId) ? { parentTaskId: task.parentTaskId } : {}),
    ambient: task.ambient,
    ...(task.background ? { background: true as const } : {}),
    startedAt: task.startedAt,
    // The end report can arrive while the task is still in the SDK's set.
    state: reported ?? "running",
    ...(reported ? { endedAt } : {}),
    ...(task.lastTool ? { lastTool: clip(task.lastTool, LABEL_LIMIT) } : {}),
    ...(task.summary ? { summary: clip(task.summary, 200) } : {}),
    ...(task.totalTokens !== undefined ? { totalTokens: task.totalTokens } : {}),
    ...(task.toolUses !== undefined ? { toolUses: task.toolUses } : {}),
  };
}

/**
 * Running first (oldest first), then ended ones whose work runs on, deepest
 * first. A parent is kept only with everything between it and its running
 * work, so the rail can trace it. Parent cycles are cut.
 */
function capOrder(tasks: ReadonlyMap<string, WebTask>): (a: WebTask, b: WebTask) => number {
  const depth = treeDepth(tasks);
  return (a, b) => {
    const ended = Number(a.endedAt !== undefined) - Number(b.endedAt !== undefined);
    if (ended !== 0) return ended;
    if (a.endedAt === undefined) return a.startedAt - b.startedAt;
    return depth(b) - depth(a) || b.startedAt - a.startedAt;
  };
}

/** Most recently settled first; ties deeper first, so a parent is never kept without the task holding its settled time. */
function settledOrder(tasks: ReadonlyMap<string, WebTask>, settled: ReadonlyMap<string, number | undefined>): (a: WebTask, b: WebTask) => number {
  const depth = treeDepth(tasks);
  return (a, b) => settled.get(b.taskId)! - settled.get(a.taskId)! || depth(b) - depth(a);
}

/** A task's depth in its session's task tree (listed ancestors only; parent cycles cut). */
function treeDepth(tasks: ReadonlyMap<string, WebTask>): (task: WebTask) => number {
  const depths = new Map<string, number>();
  return (task) => {
    const known = depths.get(task.taskId);
    if (known !== undefined) return known;
    let n = 0;
    const seen = new Set([task.taskId]);
    for (let parent = task.parentTaskId; parent && !seen.has(parent) && tasks.has(parent); parent = tasks.get(parent)!.parentTaskId) {
      seen.add(parent);
      n += 1;
    }
    depths.set(task.taskId, n);
    return n;
  };
}

/**
 * Its own end or its descendants' last end, whichever is later; undefined
 * while any still runs. Watchers are not counted (as web/src/tasks.ts).
 * Parent cycles are cut.
 */
export function settledTimes(tasks: ReadonlyMap<string, WebTask>): Map<string, number | undefined> {
  const children = new Map<string, WebTask[]>();
  for (const task of tasks.values()) {
    const parent = task.parentTaskId;
    if (parent && parent !== task.taskId && tasks.has(parent) && !task.ambient) children.set(parent, [...(children.get(parent) ?? []), task]);
  }
  const result = new Map<string, number | undefined>();
  const visiting = new Set<string>();
  const settle = (task: WebTask): number | undefined => {
    if (result.has(task.taskId)) return result.get(task.taskId);
    if (task.endedAt === undefined || visiting.has(task.taskId)) return task.endedAt;
    visiting.add(task.taskId);
    let at: number | undefined = task.endedAt;
    for (const child of children.get(task.taskId) ?? []) {
      const sub = settle(child);
      if (sub === undefined) { at = undefined; break; }
      at = Math.max(at, sub);
    }
    visiting.delete(task.taskId);
    result.set(task.taskId, at);
    return at;
  };
  for (const task of tasks.values()) settle(task);
  return result;
}
