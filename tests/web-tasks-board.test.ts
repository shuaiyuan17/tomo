import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_BOARD_TASKS, MAX_SESSION_TASKS, SNAPSHOT_DESCRIPTION_LIMIT, SNAPSHOT_SUMMARY_LIMIT, TASK_RETENTION_MS, TaskBoard, settledTimes } from "../src/web/tasks.js";
import type { WatchTask } from "../src/watch/protocol.js";
import type { WebTask } from "../src/web/protocol.js";

const task = (taskId: string, extra: Partial<WatchTask> = {}): WatchTask => ({
  taskId, taskType: "local_agent", description: `task ${taskId}`, ambient: false, background: true, startedAt: 0, ...extra });

function board() {
  const published: Array<[string, WebTask[]]> = [];
  const b = new TaskBoard((sessionId, tasks) => published.push([sessionId, tasks]), { now: () => Date.now() });
  return { b, published };
}
afterEach(() => vi.useRealTimers());

describe("TaskBoard", () => {
  it("replaces one session's live set and pushes that session's full list", () => {
    const { b, published } = board();
    b.apply("s1", [task("a"), task("b")]);
    b.apply("s2", [task("c")]);
    expect(published.map(([id, tasks]) => [id, tasks.map((t) => `${t.taskId}:${t.state}`)])).toEqual([
      ["s1", ["a:running", "b:running"]], ["s2", ["c:running"]]]);
    b.apply("s1", [task("a")]);
    expect(published.at(-1)![0]).toBe("s1");
    expect(published.at(-1)![1].map((t) => `${t.taskId}:${t.state}`)).toEqual(["a:running", "b:ended"]);
    // Snapshot: every session.
    expect(b.snapshot().map((t) => t.taskId)).toEqual(["a", "b", "c"]);
    // An unchanged payload publishes nothing.
    const count = published.length;
    b.apply("s2", [task("c")]);
    expect(published.length).toBe(count);
    b.dispose();
  });

  it("keeps an ended task for the retention window, then removes it and publishes", () => {
    vi.useFakeTimers({ now: 10_000 });
    const { b, published } = board();
    b.apply("s1", [task("a", { startedAt: 1_000 })]);
    vi.advanceTimersByTime(4_000);
    b.apply("s1", []);
    expect(b.snapshot()).toMatchObject([{ taskId: "a", state: "ended", endedAt: 14_000 }]);
    vi.advanceTimersByTime(TASK_RETENTION_MS - 1);
    expect(b.snapshot()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(b.snapshot()).toEqual([]);
    expect(published.at(-1)).toEqual(["s1", []]);
    b.dispose();
  });

  it("keeps an ended subagent while a command it started runs, and lets both go a retention window after the last ends", () => {
    vi.useFakeTimers({ now: 10_000 });
    const { b } = board();
    const child = task("c", { taskType: "local_bash", parentTaskId: "p", startedAt: 2_000 });
    b.apply("s1", [task("p", { startedAt: 1_000 }), child]);
    b.apply("s1", [child]); // the subagent's own turn ended
    vi.advanceTimersByTime(TASK_RETENTION_MS * 4);
    expect(b.snapshot().map((t) => `${t.taskId}:${t.state}`).sort()).toEqual(["c:running", "p:ended"]);
    b.apply("s1", []); // the command ends
    vi.advanceTimersByTime(TASK_RETENTION_MS - 1);
    expect(b.snapshot().map((t) => t.taskId).sort()).toEqual(["c", "p"]);
    vi.advanceTimersByTime(1);
    expect(b.snapshot()).toEqual([]);
    b.dispose();
  });

  it("the per-session cap never drops an ended task whose work still runs", () => {
    vi.useFakeTimers({ now: 10_000 });
    const { b } = board();
    const child = task("c", { taskType: "local_bash", parentTaskId: "p", startedAt: 2_000 });
    b.apply("s1", [task("p", { startedAt: 1_000 }), child]);
    b.apply("s1", [child]);
    // Many more tasks end after it.
    for (let i = 0; i < MAX_SESSION_TASKS + 5; i++) {
      vi.advanceTimersByTime(10);
      b.apply("s1", [child, task(`x${i}`)]);
      b.apply("s1", [child]);
    }
    expect(b.snapshot().map((t) => t.taskId)).toContain("p");
    b.dispose();
  });

  it("the board-wide cap ranks an ended task whose work still runs with the running ones", () => {
    vi.useFakeTimers({ now: 10_000 });
    const { b } = board();
    const child = task("c", { taskType: "local_bash", parentTaskId: "p", startedAt: 2_000 });
    b.apply("a", [task("p", { startedAt: 1_000 }), child]);
    b.apply("a", [child]);
    // Its own session and others fill the board with tasks that ended later.
    for (let i = 0; i < MAX_SESSION_TASKS; i++) {
      vi.advanceTimersByTime(1);
      b.apply("a", [child, task(`x${i}`)]);
      b.apply("a", [child]);
    }
    for (let n = 0; n * MAX_SESSION_TASKS < MAX_BOARD_TASKS + MAX_SESSION_TASKS; n++) {
      vi.advanceTimersByTime(10);
      const list = Array.from({ length: MAX_SESSION_TASKS }, (_, i) => task(`y${n}_${i}`));
      b.apply(`busy${n}`, list);
      b.apply(`busy${n}`, []);
    }
    expect(b.snapshot().map((t) => t.taskId)).toContain("p");
    b.dispose();
  });

  it("past the cap, running tasks are kept before an ended parent, so a kept parent always has its running work", () => {
    vi.useFakeTimers({ now: 10_000 });
    const { b } = board();
    const child = task("c", { taskType: "local_bash", parentTaskId: "p", startedAt: 9_000 });
    const others = Array.from({ length: MAX_SESSION_TASKS }, (_, i) => task(`r${i}`, { startedAt: 5_000 + i }));
    b.apply("a", [task("p", { startedAt: 1_000 }), child, ...others]);
    b.apply("a", [child, ...others]);
    const shown = b.snapshot().map((t) => t.taskId);
    expect(shown).not.toContain("p");
    b.dispose();
  });

  it("past the cap, keeps the ended tasks between a parent and its running work before the parent", () => {
    vi.useFakeTimers({ now: 10_000 });
    const { b } = board();
    const grandchild = task("g", { taskType: "local_bash", parentTaskId: "m", startedAt: 3_000 });
    const others = Array.from({ length: MAX_SESSION_TASKS - 2 }, (_, i) => task(`r${i}`, { startedAt: 5_000 + i }));
    b.apply("a", [task("p", { startedAt: 1_000 }), task("m", { parentTaskId: "p", startedAt: 2_000 }), grandchild, ...others]);
    b.apply("a", [grandchild, ...others]); // p and m end; g runs on. One slot is left for them.
    const shown = b.snapshot().map((t) => t.taskId);
    expect(shown).toContain("m");
    expect(shown).not.toContain("p");
    b.dispose();
  });

  it("past the cap, keeps the ended task between a parent and its running work even when both started in the same millisecond", () => {
    vi.useFakeTimers({ now: 10_000 });
    const { b } = board();
    const grandchild = task("g", { taskType: "local_bash", parentTaskId: "m", startedAt: 3_000 });
    const others = Array.from({ length: MAX_SESSION_TASKS - 2 }, (_, i) => task(`r${i}`, { startedAt: 5_000 + i }));
    // The intermediate task shares its parent's start, and is listed after it.
    b.apply("a", [task("p", { startedAt: 1_000 }), task("m", { parentTaskId: "p", startedAt: 1_000 }), grandchild, ...others]);
    b.apply("a", [grandchild, ...others]);
    const shown = b.snapshot().map((t) => t.taskId);
    expect(shown).toContain("m");
    expect(shown).not.toContain("p");
    b.dispose();
  });

  it("past the cap, a parent that settled with its child is never kept without that child", () => {
    vi.useFakeTimers({ now: 10_000 });
    const { b } = board();
    const others = Array.from({ length: MAX_SESSION_TASKS - 1 }, (_, i) => task(`r${i}`, { startedAt: 5_000 + i }));
    b.apply("a", [task("p", { startedAt: 1_000 }), task("c", { parentTaskId: "p", startedAt: 2_000 }), ...others]);
    // In one update the parent reports its end while still listed and its child leaves: both settle at the same moment.
    b.apply("a", [task("p", { startedAt: 1_000, status: "completed" }), ...others]);
    const shown = b.snapshot().map((t) => t.taskId);
    expect(shown).toContain("c");
    expect(shown).not.toContain("p");
    b.dispose();
  });

  it("settles a task at its own end or its descendants' last, never while one runs", () => {
    const t = (id: string, extra: Partial<WebTask> = {}): WebTask => ({ sessionId: "s", taskId: id, taskType: "local_agent", description: id, ambient: false, startedAt: 0, state: "completed", endedAt: 5, ...extra });
    const map = (...list: WebTask[]) => new Map(list.map((x) => [x.taskId, x]));
    expect(settledTimes(map(t("p"), t("c", { parentTaskId: "p", endedAt: 9 })))).toEqual(new Map([["p", 9], ["c", 9]]));
    expect(settledTimes(map(t("p"), t("c", { parentTaskId: "p", state: "running", endedAt: undefined }))).get("p")).toBeUndefined();
    // A watcher does not hold its parent.
    expect(settledTimes(map(t("p"), t("w", { parentTaskId: "p", ambient: true, state: "running", endedAt: undefined }))).get("p")).toBe(5);
    // A parent cycle is cut, not followed forever.
    expect(settledTimes(map(t("a", { parentTaskId: "b" }), t("b", { parentTaskId: "a" }))).get("a")).toBe(5);
  });

  it("applies the reported end status whichever arrives first", () => {
    vi.useFakeTimers({ now: 0 });
    const { b } = board();
    b.apply("s", [task("a"), task("b")]);
    // Status while still live: shown as ended at once, clock stopped.
    vi.advanceTimersByTime(2_000);
    b.apply("s", [task("a", { status: "failed" }), task("b")]);
    vi.advanceTimersByTime(2_000);
    b.apply("s", [task("b")]);
    // Status after it left: patches the generic "ended".
    b.apply("s", [], [{ taskId: "b", status: "completed" }]);
    expect(b.snapshot().map((t) => [t.taskId, t.state, t.endedAt]).sort()).toEqual([["a", "failed", 2_000], ["b", "completed", 4_000]]);
    b.dispose();
  });

  it("says which tasks are in the background, and follows a foreground one that is moved there", () => {
    const { b } = board();
    b.apply("s", [task("bg"), task("fg", { background: false })]);
    expect(b.snapshot().find((t) => t.taskId === "bg")).toMatchObject({ background: true });
    expect(b.snapshot().find((t) => t.taskId === "fg")).not.toHaveProperty("background");
    b.apply("s", [task("bg"), task("fg", { background: true })]);
    expect(b.snapshot().find((t) => t.taskId === "fg")).toMatchObject({ background: true });
    b.dispose();
  });

  it("keeps the ambient flag; the snapshot is compact and complete; the board is capped across sessions", () => {
    const { b } = board();
    b.apply("s", [task("w", { ambient: true, summary: "progress text" }), task("x", { description: "d".repeat(200) })]);
    const snap = b.snapshot();
    expect(snap.find((t) => t.taskId === "w")).toMatchObject({ ambient: true });
    expect(snap.find((t) => t.taskId === "w")!.summary).toBe("progress text");
    expect(snap.find((t) => t.taskId === "x")!.description.length).toBe(SNAPSHOT_DESCRIPTION_LIMIT + 1);
    for (let i = 0; i < 5; i++) b.apply(`g${i}`, Array.from({ length: 60 }, (_, n) => task(`t${i}-${n}`)));
    expect(b.snapshot()).toHaveLength(MAX_BOARD_TASKS);
    // The watcher in "s" yields its place to running work elsewhere.
    expect(b.snapshot().filter((t) => t.sessionId === "s").map((t) => t.taskId)).toEqual(["x"]);
    b.dispose();
  });

  it("keeps a clipped summary in the snapshot, so a reconnect still shows it", () => {
    const { b } = board();
    b.apply("s", [task("a", { summary: "s".repeat(200) })]);
    expect(b.snapshot()[0].summary).toBe(`${"s".repeat(SNAPSHOT_SUMMARY_LIMIT)}…`);
    b.dispose();
  });

  it("shares capacity fairly, running tasks before ended ones, and restores a crowded-out running task", () => {
    vi.useFakeTimers({ now: 0 });
    const { b, published } = board();
    // Session "a" fills the board with ended tasks, then many running ones.
    b.apply("a", Array.from({ length: MAX_SESSION_TASKS }, (_, i) => task(`old${i}`)));
    b.apply("a", []);
    b.apply("b", Array.from({ length: MAX_SESSION_TASKS }, (_, i) => task(`b${i}`, { startedAt: i })));
    b.apply("c", Array.from({ length: MAX_SESSION_TASKS }, (_, i) => task(`c${i}`, { startedAt: i })));
    const late = Array.from({ length: 10 }, (_, i) => task(`z${i}`, { startedAt: 100 + i }));
    b.apply("z", late);
    const shown = b.snapshot();
    expect(shown).toHaveLength(MAX_BOARD_TASKS);
    // Running tasks win over ended ones, and the last session still gets all of its running tasks.
    expect(shown.filter((t) => t.state === "running")).toHaveLength(MAX_BOARD_TASKS);
    expect(shown.filter((t) => t.sessionId === "z")).toHaveLength(10);
    const counts = ["b", "c"].map((id) => shown.filter((t) => t.sessionId === id).length);
    expect(Math.abs(counts[0] - counts[1])).toBeLessThanOrEqual(1);
    const hidden = Array.from({ length: MAX_SESSION_TASKS }, (_, i) => `b${i}`).find((id) => !shown.some((t) => t.taskId === id))!;
    expect(hidden).toBeDefined();
    // Room frees up: the crowded-out running task is published without any event of its own session.
    b.apply("c", []);
    vi.advanceTimersByTime(TASK_RETENTION_MS);
    expect(b.snapshot().some((t) => t.taskId === hidden)).toBe(true);
    expect(published.filter(([id]) => id === "b").at(-1)![1].some((t) => t.taskId === hidden)).toBe(true);
    b.dispose();
  });

  it("ambient tasks never take a running task's place", () => {
    const { b } = board();
    b.apply("a", Array.from({ length: MAX_SESSION_TASKS }, (_, i) => task(`w${i}`, { ambient: true })));
    b.apply("b", Array.from({ length: MAX_SESSION_TASKS }, (_, i) => task(`b${i}`)));
    b.apply("c", Array.from({ length: MAX_SESSION_TASKS }, (_, i) => task(`c${i}`)));
    const shown = b.snapshot();
    expect(shown).toHaveLength(MAX_BOARD_TASKS);
    expect(shown.filter((t) => t.ambient)).toHaveLength(0);
    b.apply("c", []);
    // Ended tasks still outrank watchers; watchers fill only what is left.
    expect(b.snapshot().filter((t) => !t.ambient)).toHaveLength(MAX_BOARD_TASKS);
    b.dispose();
  });

  it("every send passes the visibility gate, read at send time", () => {
    vi.useFakeTimers({ now: 0 });
    let hidden = false;
    const published: Array<[string, WebTask[]]> = [];
    const b = new TaskBoard((id, tasks) => published.push([id, tasks]), { router: () => (id) => (hidden && id === "secret" ? undefined : id) });
    b.apply("secret", [task("s1")]);
    b.apply("secret", [task("s2")]); // s1 ended, retained
    hidden = true;
    const from = published.length;
    // Triggers that are not about "secret" at all: another session's event, the retention timer, a snapshot.
    b.apply("other", [task("o1")]);
    vi.advanceTimersByTime(TASK_RETENTION_MS);
    expect(b.snapshot().some((t) => t.sessionId === "secret")).toBe(false);
    const after = published.slice(from);
    expect(after.filter(([id]) => id === "secret").every(([, tasks]) => tasks.length === 0)).toBe(true);
    expect(after.some(([id, tasks]) => id === "secret" && tasks.length === 0)).toBe(true);
    // Visible again: the gate lets the stored, still-live task back out.
    hidden = false;
    b.publish();
    expect(b.snapshot().filter((t) => t.sessionId === "secret").map((t) => t.taskId)).toEqual(["s2"]);
    b.dispose();
  });

  it("locate() finds only tasks the panel shows: not crowded out, not expired, not hidden", () => {
    vi.useFakeTimers({ now: 0 });
    let hidden = false;
    const b = new TaskBoard(() => {}, { router: () => (slot) => (hidden && slot === "s" ? undefined : slot) });
    b.apply("s", Array.from({ length: MAX_SESSION_TASKS }, (_, i) => task(`s${i}`, { startedAt: i })));
    b.apply("t", Array.from({ length: MAX_SESSION_TASKS }, (_, i) => task(`t${i}`, { startedAt: i })));
    b.apply("u", Array.from({ length: MAX_SESSION_TASKS }, (_, i) => task(`u${i}`, { startedAt: i })));
    const shown = new Set(b.snapshot().map((t) => t.taskId));
    const crowded = ["s", "t", "u"].flatMap((p) => Array.from({ length: MAX_SESSION_TASKS }, (_, i) => `${p}${i}`)).find((id) => !shown.has(id))!;
    const session = crowded[0];
    expect(b.locate(session, crowded)).toBeUndefined();
    expect(b.locate("s", "s0")).toMatchObject({ slot: "s", task: { taskId: "s0" } });
    b.apply("t", []);
    vi.advanceTimersByTime(TASK_RETENTION_MS);
    expect(b.locate("t", "t0")).toBeUndefined();
    hidden = true;
    expect(b.locate("s", "s0")).toBeUndefined();
    b.dispose();
  });

  it("drops tasks with unbounded ids", () => {
    const { b } = board();
    b.apply("s", [task("ok", { parentTaskId: "p".repeat(500) }), task("x".repeat(500))]);
    expect(b.snapshot().map((t) => [t.taskId, t.parentTaskId])).toEqual([["ok", undefined]]);
    b.dispose();
  });

  it("routes slots to browser sessions and never leaks the slot name", () => {
    const published: unknown[] = [];
    const routed = new TaskBoard((id, tasks) => published.push([id, tasks]), { router: () => (slot) => (slot === "dm:secret-key" ? "owner-id" : undefined) });
    routed.apply("dm:secret-key", [task("a")]);
    routed.apply("dm:other", [task("b")]);
    expect(routed.snapshot().map((t) => [t.sessionId, t.taskId])).toEqual([["owner-id", "a"]]);
    expect(JSON.stringify(published)).not.toContain("secret-key");
    routed.dispose();
  });
});

describe("TaskBoard: a scripted run, as before", () => {
  it("records tool uses, activity and models, routes slots, and lets them go with their tasks", () => {
    vi.useFakeTimers({ now: 50_000 });
    const published: Array<[string, WebTask[]]> = [];
    const b = new TaskBoard((sessionId, tasks) => published.push([sessionId, tasks]), {
      now: () => Date.now(),
      router: () => (slot) => (slot === "hidden" ? undefined : slot.startsWith("task:") ? "dm:owner" : slot),
      subsessionOf: (slot) => (slot.startsWith("task:") ? slot.slice(5) : undefined),
    });
    const facts = () => ({
      uses: [b.toolUseOf("dm:owner", "a"), b.toolUseOf("task:t1", "s")],
      models: [b.hasModel("dm:owner", "a"), b.hasModel("task:t1", "s")],
      list: b.listFor("dm:owner", 0),
    });
    const steps: unknown[] = [];
    b.apply("dm:owner", [task("a", { toolUseId: "tu_a", startedAt: 1 }), task("w", { ambient: true, startedAt: 2 }),
      task("bash", { taskType: "local_bash", description: "curl -H 'Authorization: Bearer abc' x", parentTaskId: "a", background: false })]);
    b.apply("task:t1", [task("s", { toolUseId: "tu_s", subagentType: "Explore" })]);
    b.apply("hidden", [task("h")]);
    b.setModel("dm:owner", "a", "claude-x");
    b.setModel("task:t1", "s", "claude-y");
    steps.push(facts());
    vi.advanceTimersByTime(1_000);
    b.apply("dm:owner", [task("a", { toolUseId: "tu_a", startedAt: 1, toolUses: 3, lastTool: "Read", summary: "reading", totalTokens: 900 }),
      task("w", { ambient: true, startedAt: 2 })]);
    steps.push(facts());
    vi.advanceTimersByTime(1_000);
    b.apply("dm:owner", [task("a", { toolUseId: "tu_a", startedAt: 1, status: "completed" })], [{ taskId: "w", status: "stopped" }]);
    b.apply("task:t1", [], [{ taskId: "s", status: "failed" }]);
    steps.push(facts());
    vi.advanceTimersByTime(TASK_RETENTION_MS + 1);
    steps.push(facts());
    expect({ steps, published }).toMatchSnapshot();
    b.dispose();
  });
});
