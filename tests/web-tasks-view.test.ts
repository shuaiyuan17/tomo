import { describe, expect, it } from "vitest";
import { conversationWork, subsessionWork, modelLabel, elapsed, rowElapsed, formatElapsed, lastStep, replaceSessionTasks, startedRows, taskKind } from "../web/src/tasks.js";
import type { WebTask } from "../src/web/protocol.js";

const task = (taskId: string, extra: Partial<WebTask> = {}): WebTask => ({
  sessionId: "dm", taskId, taskType: "local_agent", description: taskId, ambient: false, startedAt: 0, state: "running", ...extra });
const own = (list: WebTask[], sessionId = "dm") => conversationWork(list, sessionId).rows;
const ids = (rows: ReturnType<typeof own>) => rows.flatMap((row) => (row.folded ?? [row.task]).map((t) => t.taskId));

describe("a list of tasks", () => {
  it("is one level: what a task started has no row of its own; a missing parent makes a top-level row; what a task started is listed for that task alone", () => {
    const list = [
      task("child", { parentTaskId: "root", startedAt: 2 }), task("root", { startedAt: 1 }),
      task("grand", { parentTaskId: "child", startedAt: 3 }), task("orphan", { parentTaskId: "gone", startedAt: 4 }),
      task("elsewhere", { sessionId: "g1", parentTaskId: "root" }),
    ];
    expect(ids(own(list))).toEqual(["root", "orphan"]);
    expect(ids(own(list, "g1"))).toEqual(["elsewhere"]);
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
    expect(own([task("a", { parentTaskId: "b" }), task("b", { parentTaskId: "a" })])).toHaveLength(2);
  });

  it("ended tasks stop the clock", () => {
    expect(elapsed(task("b", { startedAt: 1_000, endedAt: 31_000 }), 99_000)).toBe(30_000);
    expect(elapsed(task("a", { startedAt: 1_000 }), 4_500)).toBe(3_500);
  });

  it("a task that ended while what it started still runs reads as working, its time running until the last of that ends", () => {
    const list = own([
      task("agent", { state: "completed", startedAt: 0, endedAt: 6_000 }),
      task("sleep", { taskType: "local_bash", parentTaskId: "agent", startedAt: 2_000 }),
      task("done", { state: "completed", startedAt: 0, endedAt: 1_000 }),
    ]);
    const row = (id: string) => list.find((r) => r.task.taskId === id)!;
    expect(row("agent").childrenRunning).toBe(true);
    expect(rowElapsed(row("agent"), 240_000)).toBe(240_000);
    expect(row("done").childrenRunning).toBeUndefined();
    expect(rowElapsed(row("done"), 240_000)).toBe(1_000);
    // A grandchild counts too; once all of it ended, the time stops at the last end.
    const deep = own([
      task("agent", { state: "completed", startedAt: 0, endedAt: 6_000 }),
      task("sub", { state: "completed", parentTaskId: "agent", startedAt: 1_000, endedAt: 7_000 }),
      task("sleep", { taskType: "local_bash", parentTaskId: "sub", startedAt: 2_000 }),
    ]);
    expect(deep.find((r) => r.task.taskId === "agent")?.childrenRunning).toBe(true);
    const ended = own([
      task("agent", { state: "completed", startedAt: 0, endedAt: 6_000 }),
      task("sleep", { taskType: "local_bash", state: "completed", parentTaskId: "agent", startedAt: 2_000, endedAt: 245_000 }),
    ])[0]!;
    expect(ended.childrenRunning).toBeUndefined();
    expect(ended.settledAt).toBe(245_000);
    expect(rowElapsed(ended, 300_000)).toBe(245_000);
    // A watcher under it does not count.
    const watched = own([task("agent", { state: "completed", endedAt: 6_000 }), task("w", { taskType: "monitor", ambient: true, parentTaskId: "agent" })]);
    expect(watched[0]!.childrenRunning).toBeUndefined();
    // A parent cycle does not loop.
    expect(() => own([task("a", { state: "completed", endedAt: 1, parentTaskId: "b" }), task("b", { state: "completed", endedAt: 1, parentTaskId: "a" })])).not.toThrow();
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

  it("a sub-session's own tasks are no conversation's: not in its line, in that sub-session's view", () => {
    const own = (id: string, extra: Partial<WebTask> = {}) => task(id, { sessionId: "sub-12", subsessionId: "s12", ...extra });
    const all = [task("a"), own("p"), own("sh", { taskType: "local_bash", parentTaskId: "p" }), own("done", { state: "completed", endedAt: 5 }),
      own("w", { ambient: true }), task("other", { sessionId: "sub-13", subsessionId: "s13" })];
    expect(ids(conversationWork(all, "dm").rows)).toEqual(["a"]);
    expect(conversationWork(all, "sub-12")).toEqual({ rows: [], running: 0 });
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
    expect(drawn(own(list))).toEqual(["p"]);
    expect(drawn(startedRows(list, list[0]!, false))).toEqual(["s3", "folded:s1,s2,s4"]);
    // A single finished command is not folded.
    expect(drawn(startedRows([task("p"), sh("s1")], task("p"), false))).toEqual(["s1"]);
    // A conversation's own fold in its line.
    expect(drawn(conversationWork([sh("s1", { parentTaskId: undefined }), sh("s2", { parentTaskId: undefined }), sh("s3", { parentTaskId: undefined, state: "running", startedAt: 9 })], "dm").rows)).toEqual(["s3", "folded:s1,s2"]);
  });

  describe("what a conversation started", () => {
    const sh = (id: string, extra: Partial<WebTask> = {}) => task(id, { taskType: "local_bash", background: true, ...extra });
    const agent = (id: string, extra: Partial<WebTask> = {}) => task(id, { background: true, ...extra });

    it("is its own conversation's alone: subagents, commands, Monitors and watchers; an empty one has none", () => {
      const all = [sh("run", { startedAt: 1 }), task("w", { taskType: "monitor", background: true, ambient: true, startedAt: 2 }), agent("a"), sh("theirs", { sessionId: "g1" }), sh("sub", { sessionId: "sub-12", subsessionId: "s12" })];
      expect(ids(own(all))).toEqual(["a", "run", "w"]);
      expect(ids(own(all, "g1"))).toEqual(["theirs"]);
      expect(conversationWork(all, "g2")).toEqual({ rows: [], running: 0 });
    });

    it("counts the rows at work: not what one of them started, one that ended with something under it still running, none that ended", () => {
      const over = { state: "completed" as const, endedAt: 1 };
      expect(conversationWork([agent("p"), sh("c1", { parentTaskId: "p" }), agent("c2", { parentTaskId: "p" }), sh("g", { parentTaskId: "c2" })], "dm").running).toBe(1);
      expect(conversationWork([agent("p", over), sh("c1", { parentTaskId: "p" })], "dm")).toMatchObject({ running: 1, latest: { taskId: "p" } });
      expect(conversationWork([agent("p", over), sh("c1", { parentTaskId: "p", state: "failed", endedAt: 2 })], "dm").running).toBe(0);
      expect(conversationWork([sh("over", over)], "dm")).toMatchObject({ running: 0 });
    });

    it("is named by the newest of the rows at work, a subagent before a command; never by what a subagent started", () => {
      expect(conversationWork([sh("s1", { startedAt: 1 }), sh("s2", { startedAt: 2 })], "dm").latest?.taskId).toBe("s2");
      const all = [agent("a1", { startedAt: 1 }), agent("a2", { startedAt: 2 }), agent("inner", { parentTaskId: "a1", startedAt: 3 }), sh("s", { startedAt: 4 })];
      expect(conversationWork(all, "dm").latest?.taskId).toBe("a2");
    });

    it("says when the turn waits on one of them, not when a subagent in the background waits on its own", () => {
      const waited = { background: undefined };
      expect(conversationWork([sh("bg"), sh("fg", waited)], "dm").foreground).toBe(true);
      expect(conversationWork([sh("bg"), sh("fg", { ...waited, state: "completed", endedAt: 1 })], "dm").foreground).toBeUndefined();
      expect(conversationWork([agent("a"), sh("c", { ...waited, parentTaskId: "a" })], "dm").foreground).toBeUndefined();
    });
  });

  it("orphaned finished shells fold per original parent, with keys that survive updates", () => {
    const sh = (id: string, parent: string, startedAt: number) => task(id, { taskType: "local_bash", parentTaskId: parent, state: "completed", endedAt: 1, startedAt });
    const first = conversationWork([sh("a1", "gone-A", 1), sh("a2", "gone-A", 2), sh("b1", "gone-B", 3), sh("b2", "gone-B", 4)], "dm").rows;
    expect(first.map((r) => [r.foldKey, r.folded?.map((t) => t.taskId)])).toEqual([["gone-A", ["a1", "a2"]], ["gone-B", ["b1", "b2"]]]);
    const later = conversationWork([sh("a1", "gone-A", 1), sh("a2", "gone-A", 2), sh("a3", "gone-A", 5), sh("b1", "gone-B", 3), sh("b2", "gone-B", 4)], "dm").rows;
    expect(later.map((r) => [r.foldKey, r.folded?.length])).toEqual([["gone-A", 3], ["gone-B", 2]]);
    // Parent listed → parent gone: the fold keeps the same key.
    const nested = startedRows([task("p"), sh("c1", "p", 1), sh("c2", "p", 2)], task("p"), false);
    const orphaned = conversationWork([sh("c1", "p", 1), sh("c2", "p", 2)], "dm").rows;
    expect([nested.at(-1)!.foldKey, orphaned.at(-1)!.foldKey]).toEqual(["p", "p"]);
  });
});
