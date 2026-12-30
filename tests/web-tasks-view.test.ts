import { describe, expect, it } from "vitest";
import { buildTaskView, subsessionWork, modelLabel, runningCount, elapsed, rowElapsed, formatElapsed, lastStep, railTaskRows, replaceSessionTasks, startedRows, taskKind } from "../web/src/tasks.js";
import type { WebSession, WebTask } from "../src/web/protocol.js";

const session = (id: string, title: string, kind: "dm" | "group"): WebSession =>
  ({ id, title, kind, writable: kind === "dm", lastActiveAt: null, lastReplyAt: null, stats: { contextUsed: 0, contextMax: 0 } });
const sessions = [session("g2", "Zebra group", "group"), session("dm", "Owner conversation", "dm"), session("g1", "Alpha group", "group")];
const task = (taskId: string, extra: Partial<WebTask> = {}): WebTask => ({
  sessionId: "dm", taskId, taskType: "local_agent", description: taskId, ambient: false, startedAt: 0, state: "running", ...extra });
const rows = (view: ReturnType<typeof buildTaskView>, i = 0) => view.groups[i].rows.map((r) => r.task.taskId);

describe("task panel view", () => {
  it("groups by session: the DM first, then groups by title", () => {
    const view = buildTaskView([task("x", { sessionId: "g2" }), task("y", { sessionId: "g1" }), task("z")], sessions, false);
    expect(view.groups.map((g) => g.title)).toEqual(["Owner conversation", "Alpha group", "Zebra group"]);
    expect(buildTaskView([task("q", { sessionId: "unknown" })], sessions, false).groups[0].title).toBe("Conversation");
  });

  it("sorts every conversation's rows by state for the rail: one with anything it started still running under working, the oldest first; the others under done, the latest to end first; a conversation not the owner's is named", () => {
    const view = buildTaskView([
      task("late", { startedAt: 30 }), task("early", { sessionId: "g1", startedAt: 10 }),
      // Ended itself, a command it started still runs: it stays at work, and the command has no row.
      task("parent", { startedAt: 20, state: "completed", endedAt: 25 }), task("child", { parentTaskId: "parent", startedAt: 22 }),
      task("old", { startedAt: 1, state: "completed", endedAt: 40 }), task("failed", { sessionId: "g2", startedAt: 2, state: "failed", endedAt: 50 }),
      // Settled when the last of what it started ended; that one failed, and is not listed.
      task("root", { startedAt: 3, state: "completed", endedAt: 5 }), task("leaf", { parentTaskId: "root", startedAt: 4, state: "failed", endedAt: 60 }),
      // Two finished commands of a group, folded: the fold is the group's too.
      task("c1", { sessionId: "g1", taskType: "local_bash", state: "completed", startedAt: 5, endedAt: 6 }), task("c2", { sessionId: "g1", taskType: "local_bash", state: "completed", startedAt: 6, endedAt: 7 }),
    ], sessions, false);
    const { working, done } = railTaskRows(view.groups);
    const drawn = (list: typeof working) => list.map((row) => `${row.folded ? `fold:${row.folded.map((t) => t.taskId).join(",")}` : row.task.taskId}${row.place ? ` (${row.place})` : ""}`);
    expect(drawn(working)).toEqual(["early (Alpha group)", "parent", "late"]);
    expect(drawn(done)).toEqual(["root", "failed (Zebra group)", "old", "fold:c1,c2 (Alpha group)"]);
    expect(working[1]!.childrenRunning).toBe(true);
    // The same id in two conversations is two rows.
    const twice = railTaskRows(buildTaskView([task("a"), task("a", { sessionId: "g1" })], sessions, false).groups);
    expect(new Set(twice.working.map((row) => row.key)).size).toBe(2);
    expect(railTaskRows([])).toEqual({ working: [], done: [] });
  });

  it("is one level: what a task started has no row of its own; a missing parent makes a top-level row; what a task started is listed for that task alone", () => {
    const list = [
      task("child", { parentTaskId: "root", startedAt: 2 }), task("root", { startedAt: 1 }),
      task("grand", { parentTaskId: "child", startedAt: 3 }), task("orphan", { parentTaskId: "gone", startedAt: 4 }),
      task("elsewhere", { sessionId: "g1", parentTaskId: "root" }),
    ];
    expect(rows(buildTaskView(list, sessions, false))).toEqual(["root", "orphan"]);
    const started = (id: string) => startedRows(list, list.find((t) => t.taskId === id)!, false).map((r) => r.task.taskId);
    expect(started("root")).toEqual(["child"]);
    expect(started("child")).toEqual(["grand"]);
    expect(started("grand")).toEqual([]);
    // A watcher it started is among them only when watchers are shown.
    const watched = [task("p"), task("w", { parentTaskId: "p", ambient: true, taskType: "monitor" })];
    expect(startedRows(watched, watched[0]!, false)).toEqual([]);
    expect(startedRows(watched, watched[0]!, true).map((r) => r.task.taskId)).toEqual(["w"]);
  });

  it("survives a parent cycle: its members are rows, not dropped", () => {
    const cycle = buildTaskView([task("a", { parentTaskId: "b" }), task("b", { parentTaskId: "a" })], sessions, false);
    expect(cycle.groups[0].rows).toHaveLength(2);
  });

  it("hides ambient tasks by default and counts them; the toggle shows them", () => {
    const list = [task("w", { ambient: true }), task("c", { parentTaskId: "w" })];
    const hidden = buildTaskView(list, sessions, false);
    expect(rows(hidden)).toEqual(["c"]);
    expect(hidden.hiddenAmbient).toBe(1);
    expect(rows(buildTaskView(list, sessions, true))).toEqual(["w"]);
    expect(buildTaskView([task("w", { ambient: true })], sessions, false).groups).toEqual([]);
  });

  it("ended tasks stop the clock", () => {
    expect(elapsed(task("b", { startedAt: 1_000, endedAt: 31_000 }), 99_000)).toBe(30_000);
    expect(elapsed(task("a", { startedAt: 1_000 }), 4_500)).toBe(3_500);
  });

  it("a task that ended while what it started still runs reads as working, its time running until the last of that ends", () => {
    const view = buildTaskView([
      task("agent", { state: "completed", startedAt: 0, endedAt: 6_000 }),
      task("sleep", { taskType: "local_bash", parentTaskId: "agent", startedAt: 2_000 }),
      task("done", { state: "completed", startedAt: 0, endedAt: 1_000 }),
    ], sessions, false);
    const row = (id: string) => view.groups[0].rows.find((r) => r.task.taskId === id)!;
    expect(row("agent").childrenRunning).toBe(true);
    expect(rowElapsed(row("agent"), 240_000)).toBe(240_000);
    expect(row("done").childrenRunning).toBeUndefined();
    expect(rowElapsed(row("done"), 240_000)).toBe(1_000);
    // A grandchild counts too; once all of it ended, the time stops at the last end.
    const deep = buildTaskView([
      task("agent", { state: "completed", startedAt: 0, endedAt: 6_000 }),
      task("sub", { state: "completed", parentTaskId: "agent", startedAt: 1_000, endedAt: 7_000 }),
      task("sleep", { taskType: "local_bash", parentTaskId: "sub", startedAt: 2_000 }),
    ], sessions, false).groups[0].rows;
    expect(deep.find((r) => r.task.taskId === "agent")?.childrenRunning).toBe(true);
    const ended = buildTaskView([
      task("agent", { state: "completed", startedAt: 0, endedAt: 6_000 }),
      task("sleep", { taskType: "local_bash", state: "completed", parentTaskId: "agent", startedAt: 2_000, endedAt: 245_000 }),
    ], sessions, false).groups[0].rows[0];
    expect(ended.childrenRunning).toBeUndefined();
    expect(ended.settledAt).toBe(245_000);
    expect(rowElapsed(ended, 300_000)).toBe(245_000);
    // A watcher under it does not count, shown or not.
    const watched = buildTaskView([task("agent", { state: "completed", endedAt: 6_000 }), task("w", { taskType: "monitor", ambient: true, parentTaskId: "agent" })], sessions, true);
    expect(watched.groups[0].rows[0].childrenRunning).toBeUndefined();
    // A parent cycle does not loop.
    expect(() => buildTaskView([task("a", { state: "completed", endedAt: 1, parentTaskId: "b" }), task("b", { state: "completed", endedAt: 1, parentTaskId: "a" })], sessions, false)).not.toThrow();
  });

  it("formats elapsed time, kind and last step", () => {
    expect([formatElapsed(-5), formatElapsed(9_999), formatElapsed(65_000), formatElapsed(3_725_000)]).toEqual(["0s", "9s", "1m 05s", "1h 02m"]);
    expect(taskKind(task("a", { subagentType: "Explore" }))).toBe("Explore");
    expect(taskKind(task("a", { taskType: "local_bash" }))).toBe("shell");
    expect(taskKind(task("a", { taskType: "something_new" }))).toBe("something_new");
    expect(lastStep(task("a"))).toBeUndefined();
    expect(lastStep(task("a", { lastTool: "Grep", toolUses: 3 }))).toBe("Grep · 3 tool uses");
    expect(lastStep(task("a", { lastTool: "Grep", summary: "Reading the config" }))).toBe("Reading the config");
  });

  it("a tasks update replaces one session and keeps the others", () => {
    const old = [task("a"), task("b", { sessionId: "g1" })];
    expect(replaceSessionTasks(old, "dm", [task("c")]).map((t) => t.taskId)).toEqual(["b", "c"]);
    expect(replaceSessionTasks(old, "g1", []).map((t) => t.taskId)).toEqual(["a"]);
  });

  it("the topbar counts the rows at work, as the list shows them: not watchers, not what a task started, and a task that ended with something it started still running", () => {
    expect(runningCount([task("a"), task("b", { ambient: true }), task("c", { state: "completed", endedAt: 1 }), task("d", { sessionId: "g1" })], false)).toBe(2);
    // One row, however many it started.
    expect(runningCount([task("p"), task("c1", { parentTaskId: "p" }), task("c2", { parentTaskId: "p" }), task("g", { parentTaskId: "c1" })], false)).toBe(1);
    expect(runningCount([task("p", { state: "completed", endedAt: 1 }), task("c1", { parentTaskId: "p" })], false)).toBe(1);
    expect(runningCount([task("p", { state: "completed", endedAt: 1 }), task("c1", { parentTaskId: "p", state: "failed", endedAt: 2 })], false)).toBe(0);
    // A watcher's own work is a row: its parent is not in the list.
    expect(runningCount([task("w", { ambient: true }), task("c", { parentTaskId: "w" })], false)).toBe(1);
  });

  it("a sub-session's own tasks are no conversation's: out of the rail's groups and the topbar count, in that sub-session's view", () => {
    const own = (id: string, extra: Partial<WebTask> = {}) => task(id, { sessionId: "sub-12", subsessionId: "s12", ...extra });
    const all = [task("a"), own("p"), own("sh", { taskType: "local_bash", parentTaskId: "p" }), own("done", { state: "completed", endedAt: 5 }),
      own("w", { ambient: true }), task("other", { sessionId: "sub-13", subsessionId: "s13" })];
    const view = buildTaskView(all, sessions, true);
    expect(view.groups.map((g) => g.sessionId)).toEqual(["dm"]);
    expect(view.hiddenAmbient).toBe(0);
    expect(runningCount(all, false)).toBe(1);
    const work = subsessionWork(all, "s12");
    expect(work.rows.map((r) => r.task.taskId)).toEqual(["done", "p"]);
    expect(work.running).toBe(1);
    expect(work.latest?.taskId).toBe("p");
    expect(subsessionWork(all, "s13").rows.map((r) => r.task.taskId)).toEqual(["other"]);
    expect(subsessionWork(all, "s99")).toEqual({ rows: [], running: 0 });
  });

  it("labels model ids briefly and leaves unknown ids readable", () => {
    expect(modelLabel("claude-opus-5-5")).toBe("Opus 5.5");
    expect(modelLabel("claude-fable-5-2")).toBe("Fable 5.2");
    expect(modelLabel("claude-sonnet-4-5-20250929")).toBe("Sonnet 4.5");
    expect(modelLabel("claude-haiku-5")).toBe("Haiku 5");
    expect(modelLabel("claude-3-5-sonnet-20241022")).toBe("3-5-sonnet-20241022");
    expect(modelLabel("gpt-5.6-sol")).toBe("gpt-5.6-sol");
  });

  it("folds two or more finished shell commands one task started into one row; running ones stay", () => {
    const sh = (id: string, extra: Partial<WebTask> = {}) => task(id, { taskType: "local_bash", parentTaskId: "p", state: "completed", endedAt: 1, ...extra });
    const list = [task("p"), sh("s1", { startedAt: 1 }), sh("s2", { startedAt: 2 }), sh("s3", { startedAt: 3, state: "running", endedAt: undefined }), sh("s4", { startedAt: 4 })];
    const drawn = (rows: ReturnType<typeof startedRows>) => rows.map((r) => r.folded ? `folded:${r.folded.map((t) => t.taskId).join(",")}` : r.task.taskId);
    // In the list they are behind the task that started them; in its view, folded.
    expect(drawn(buildTaskView(list, sessions, false).groups[0].rows)).toEqual(["p"]);
    expect(drawn(startedRows(list, list[0]!, false))).toEqual(["s3", "folded:s1,s2,s4"]);
    // A single finished command is not folded.
    expect(drawn(startedRows([task("p"), sh("s1")], task("p"), false))).toEqual(["s1"]);
    // Top-level ones fold in the list.
    expect(drawn(buildTaskView([sh("s1", { parentTaskId: undefined }), sh("s2", { parentTaskId: undefined }), task("x", { startedAt: 9 })], sessions, false).groups[0].rows)).toEqual(["x", "folded:s1,s2"]);
  });

  it("orphaned finished shells fold per original parent, with keys that survive updates", () => {
    const sh = (id: string, parent: string, startedAt: number) => task(id, { taskType: "local_bash", parentTaskId: parent, state: "completed", endedAt: 1, startedAt });
    const first = buildTaskView([sh("a1", "gone-A", 1), sh("a2", "gone-A", 2), sh("b1", "gone-B", 3), sh("b2", "gone-B", 4)], sessions, false).groups[0].rows;
    expect(first.map((r) => [r.foldKey, r.folded?.map((t) => t.taskId)])).toEqual([["gone-A", ["a1", "a2"]], ["gone-B", ["b1", "b2"]]]);
    const later = buildTaskView([sh("a1", "gone-A", 1), sh("a2", "gone-A", 2), sh("a3", "gone-A", 5), sh("b1", "gone-B", 3), sh("b2", "gone-B", 4)], sessions, false).groups[0].rows;
    expect(later.map((r) => [r.foldKey, r.folded?.length])).toEqual([["gone-A", 3], ["gone-B", 2]]);
    // Parent listed → parent gone: the fold keeps the same key.
    const nested = startedRows([task("p"), sh("c1", "p", 1), sh("c2", "p", 2)], task("p"), false);
    const orphaned = buildTaskView([sh("c1", "p", 1), sh("c2", "p", 2)], sessions, false).groups[0].rows;
    expect([nested.at(-1)!.foldKey, orphaned.at(-1)!.foldKey]).toEqual(["p", "p"]);
  });
});
