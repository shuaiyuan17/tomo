import type { WebSession, WebTask } from "../../src/web/protocol.js";
import { isShellTask } from "./shell.js";
import { i18n } from "./i18n/index.js";
import { formatUnit, formatUnitPair } from "./i18n/format.js";

// i18n-dynamic: tasks:state.*

/** Render logic for the Tasks panel, kept pure so it is testable. */

/**
 * A row of a list of tasks: a task, or, for two or more finished shell commands started by the same
 * task, one folded row ("3 shell commands done") listing them in `folded`. A list is one level: what a
 * task started is not in it (it is in that task's own view, `startedRows`).
 */
export interface TaskRow { task: WebTask; folded?: WebTask[];
  /** Stable key of a folded row: the id of the task that started its commands (listed or not), or "root". */
  foldKey?: string;
  /**
   * Set on a task that itself ended while work it started (a background
   * command, a subagent: anything under it, however deep) still runs: the row reads as
   * working until the last of it ends.
   */
  childrenRunning?: true;
  /** A task that ended before work it started: when the last of that ended (its row's time runs until then). */
  settledAt?: number }
export interface TaskGroup { sessionId: string; title: string; kind: WebSession["kind"]; rows: TaskRow[] }
export interface TaskView { groups: TaskGroup[]; hiddenAmbient: number }

/** A `tasks` event replaces one session's list and leaves the others. */
export function replaceSessionTasks(old: WebTask[], sessionId: string, tasks: WebTask[]): WebTask[] {
  return [...old.filter((task) => task.sessionId !== sessionId), ...tasks];
}

const TASK_TYPES: Record<string, `tasks:type.${string}`> = {
  local_agent: "tasks:type.local_agent", local_bash: "tasks:type.local_bash", local_workflow: "tasks:type.local_workflow", monitor: "tasks:type.monitor",
  mcp_task: "tasks:type.mcp_task", remote_agent: "tasks:type.remote_agent",
};
export function taskKind(task: WebTask): string {
  // i18n-dynamic: tasks:type.*
  const type = TASK_TYPES[task.taskType] as "tasks:type.local_agent" | undefined;
  return task.subagentType || (type && i18n.t(type)) || task.taskType || i18n.t("tasks:type.task");
}

const STATE_LABELS = {
  running: "tasks:state.running", completed: "tasks:state.completed", failed: "tasks:state.failed", stopped: "tasks:state.stopped", ended: "tasks:state.ended",
} as const satisfies Record<WebTask["state"], string>;
/** A task's state in words: "Running", "Done", "Failed", "Stopped", "Ended". */
export function stateLabel(state: WebTask["state"]): string { return i18n.t(STATE_LABELS[state]); }

/** "1h 02m", "1m 05s", "9s": the clock beside a task, units through Intl, minutes and seconds padded so it does not jump. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  if (h) return formatUnitPair(formatUnit(h, "hour"), formatUnit(m, "minute", "narrow", 2));
  if (m) return formatUnitPair(formatUnit(m, "minute"), formatUnit(s, "second", "narrow", 2));
  return formatUnit(s, "second");
}

/** Ended tasks stop the clock at their end time. */
export function elapsed(task: WebTask, now: number): number {
  return (task.endedAt ?? now) - task.startedAt;
}

/** A row's time: until now while it or work it started runs, else until the last of it ended. */
export function rowElapsed(row: Pick<TaskRow, "task" | "childrenRunning" | "settledAt">, now: number): number {
  if (row.childrenRunning) return now - row.task.startedAt;
  return (row.settledAt ?? row.task.endedAt ?? now) - row.task.startedAt;
}

/** What a running task is doing now, when progress reported anything. */
export function lastStep(task: WebTask): string | undefined {
  if (task.summary) return task.summary;
  if (task.lastTool) return task.toolUses ? i18n.t("tasks:lastStep", { tool: task.lastTool, count: task.toolUses }) : task.lastTool;
  return undefined;
}

/** A row is at work while its task runs, or anything its task started does. */
const atWork = (row: TaskRow): boolean => !row.folded && (row.task.state === "running" || !!row.childrenRunning);

/**
 * Group by session (the owner's DM first, then groups by title): each session's top-level tasks, those
 * no listed task started. A task whose parent is not in the visible list (unknown, pruned, or a hidden
 * ambient task) is top-level. Ambient tasks are hidden unless `showAmbient`. A
 * sub-session's own tasks (`subsessionId`) are no conversation's: they are
 * left out here and shown in that sub-session's view (`subsessionWork`).
 */
export function buildTaskView(all: WebTask[], sessions: WebSession[], showAmbient: boolean): TaskView {
  const tasks = all.filter((task) => task.subsessionId === undefined);
  const catalog = new Map(sessions.map((session) => [session.id, session]));
  const groups: TaskGroup[] = [...bySession(tasks.filter((task) => showAmbient || !task.ambient))].map(([sessionId, list]) => {
    const session = catalog.get(sessionId);
    return { sessionId, title: session?.title ?? i18n.t("common:nav.conversation"), kind: session?.kind ?? "group", rows: rowsOf(list) };
  });
  groups.sort((a, b) => (a.kind === b.kind ? a.title.localeCompare(b.title) : a.kind === "dm" ? -1 : 1));
  return { groups, hiddenAmbient: showAmbient ? 0 : tasks.filter((task) => task.ambient).length };
}
function bySession(tasks: readonly WebTask[]): Map<string, WebTask[]> {
  const out = new Map<string, WebTask[]>();
  for (const task of tasks) {
    let bucket = out.get(task.sessionId);
    if (!bucket) { bucket = []; out.set(task.sessionId, bucket); }
    bucket.push(task);
  }
  return out;
}

/**
 * The work one sub-session has going by itself (its subagents and background
 * commands, and those that ended in the last minute), as rows: its top-level ones. Watchers (ambient) are left out.
 * `running`: how many of the rows are at work; `latest`: the newest task still running, a subagent before a command (its line says more).
 */
export function subsessionWork(tasks: readonly WebTask[], subsessionId: string): { rows: TaskRow[]; running: number; latest?: WebTask } {
  const own = tasks.filter((task) => task.subsessionId === subsessionId && !task.ambient);
  const latest = own.filter((task) => task.state === "running").reduce<WebTask | undefined>((newest, task) => !newest || (isShellTask(task.taskType) === isShellTask(newest.taskType) ? task.startedAt > newest.startedAt : isShellTask(newest.taskType)) ? task : newest, undefined);
  const rows = rowsOf(own);
  return { rows, running: rows.filter(atWork).length, ...(latest ? { latest } : {}) };
}

/** What one task started itself (not what those started in turn), as rows, for its own view; `parent` may have left `tasks`. Watchers only with `showAmbient`. */
export function startedRows(tasks: readonly WebTask[], parent: WebTask, showAmbient: boolean): TaskRow[] {
  return rowsOf([parent, ...tasks.filter((task) => task.sessionId === parent.sessionId && task.subsessionId === parent.subsessionId && task.taskId !== parent.taskId && (showAmbient || !task.ambient))], parent.taskId);
}

/** A row of the rail with the conversation it belongs to (`place`: named for any but the owner's own). */
export interface PlacedRow extends TaskRow { key: string; place?: string }
/**
 * Every conversation's subagents and commands by state, for the rail's groups: under `working` while
 * the task or anything it started runs (oldest first), else under `done` (the latest to end first).
 */
export function railTaskRows(groups: readonly TaskGroup[]): { working: PlacedRow[]; done: PlacedRow[] } {
  const rows = groups.flatMap((group) => group.rows.map((row): PlacedRow => ({ ...row, key: `${group.sessionId}/${rowKey(row)}`, ...(group.kind !== "dm" ? { place: group.title } : {}) })));
  const ended = (row: PlacedRow) => Math.max(row.settledAt ?? 0, ...(row.folded ?? [row.task]).map((task) => task.endedAt ?? task.startedAt));
  return {
    working: rows.filter(atWork).sort((a, b) => a.task.startedAt - b.task.startedAt || a.key.localeCompare(b.key)),
    done: rows.filter((row) => !atWork(row)).sort((a, b) => ended(b) - ended(a) || a.key.localeCompare(b.key)),
  };
}
/** A row's key in its conversation's list: a task's id, or its fold's. */
export const rowKey = (row: TaskRow): string => (row.folded ? `folded:${row.foldKey}` : row.task.taskId);

/**
 * One level of `list` as rows: the tasks `under` started, or with none given the top-level ones (no
 * listed task started them; the members of a parent cycle too, rather than drop them). Finished shell
 * commands started by one task fold into a single row after the others; running ones always show.
 * Top-level commands whose parent left the list fold by that parent, never with another parent's.
 */
function rowsOf(list: readonly WebTask[], under?: string): TaskRow[] {
  const ids = new Set(list.map((task) => task.taskId));
  const children = new Map<string, WebTask[]>();
  const roots: WebTask[] = [];
  for (const task of [...list].sort((a, b) => a.startedAt - b.startedAt || a.taskId.localeCompare(b.taskId))) {
    const parent = task.parentTaskId;
    if (parent && parent !== task.taskId && ids.has(parent)) {
      let bucket = children.get(parent);
      if (!bucket) { bucket = []; children.set(parent, bucket); }
      bucket.push(task);
    }
    else roots.push(task);
  }
  // A task that ended while what it started still runs: running (any
  // descendant), and when the last of them ended. Guarded against parent cycles.
  const settled = new Map<string, { running: boolean; end?: number }>();
  const settle = (task: WebTask, seen: Set<string>): { running: boolean; end?: number } => {
    const known = settled.get(task.taskId);
    if (known) return known;
    if (seen.has(task.taskId)) return { running: false };
    seen.add(task.taskId);
    let running = false;
    let end = task.endedAt;
    const later = (at: number | undefined) => { if (at !== undefined && (end === undefined || at > end)) end = at; };
    for (const child of children.get(task.taskId) ?? []) {
      // A watcher (ambient) is not work it waits on, shown or not (src/web/tasks.ts settledTimes).
      if (child.ambient) continue;
      if (child.state === "running") { running = true; continue; }
      const sub = settle(child, seen);
      if (sub.running) running = true;
      later(child.endedAt);
      later(sub.end);
    }
    const result = { running, ...(end !== undefined ? { end } : {}) };
    settled.set(task.taskId, result);
    return result;
  };
  const shown = under !== undefined ? children.get(under) ?? [] : [...roots, ...unreached(list, roots, children)];
  const foldable = shown.filter((task) => isShellTask(task.taskType) && task.state !== "running" && !children.has(task.taskId));
  const folds = new Map<string, WebTask[]>();
  for (const task of foldable) {
    // Keyed by the parent's id whether or not it is still listed, so the key does not change when a parent leaves (or comes back).
    const key = under ?? task.parentTaskId ?? "root";
    let bucket = folds.get(key);
    if (!bucket) { bucket = []; folds.set(key, bucket); }
    bucket.push(task);
  }
  const folded = new Set([...folds.values()].filter((bucket) => bucket.length >= 2).flat().map((task) => task.taskId));
  const rows: TaskRow[] = [];
  for (const task of shown) {
    if (folded.has(task.taskId)) continue;
    const row: TaskRow = { task };
    if (task.state !== "running" && children.has(task.taskId)) {
      const after = settle(task, new Set());
      if (after.running) row.childrenRunning = true;
      else if (after.end !== undefined && after.end !== task.endedAt) row.settledAt = after.end;
    }
    rows.push(row);
  }
  for (const [key, bucket] of folds) if (bucket.length >= 2) rows.push({ task: bucket[0]!, folded: bucket, foldKey: key });
  return rows;
}
/** Tasks no root leads to: the members of a parent cycle. */
function unreached(list: readonly WebTask[], roots: readonly WebTask[], children: ReadonlyMap<string, WebTask[]>): WebTask[] {
  const seen = new Set<string>();
  const walk = (task: WebTask) => { if (seen.has(task.taskId)) return; seen.add(task.taskId); for (const child of children.get(task.taskId) ?? []) walk(child); };
  for (const root of roots) walk(root);
  return list.filter((task) => !seen.has(task.taskId)).sort((a, b) => a.startedAt - b.startedAt || a.taskId.localeCompare(b.taskId));
}

/**
 * The topbar badge: the rows of the rail that are at work, so the number is what the list shows. A task
 * with something it started still running is one, however many it started; watchers count only
 * while the rail shows them (`showAmbient`).
 * Not a sub-session's own: the sub-session is counted once, as itself.
 */
export function runningCount(tasks: WebTask[], showAmbient: boolean): number {
  let count = 0;
  for (const list of bySession(tasks.filter((task) => (showAmbient || !task.ambient) && task.subsessionId === undefined)).values()) count += rowsOf(list).filter(atWork).length;
  return count;
}

/**
 * A short label for a model id: `claude-opus-5-6` → "Opus 5.6",
 * `claude-fable-5-2` → "Fable 5.2", `claude-sonnet-4-5-20250929` → "Sonnet 4.5".
 * Anything else is shown as is, minus a `claude-` prefix.
 */
export function modelLabel(raw: string): string {
  // A context-window tag (`[1m]`) is not part of the name.
  const id = raw.replace(/\[[^\]]*\]$/, "");
  const [, family, major, minor] = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id) ?? [];
  if (family !== undefined && major !== undefined) {
    return `${family.charAt(0).toUpperCase()}${family.slice(1)} ${major}${minor !== undefined ? `.${minor}` : ""}`;
  }
  return id.replace(/^claude-/, "");
}
