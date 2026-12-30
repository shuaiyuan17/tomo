import { describe, expect, it, vi } from "vitest";
import { OWNER_KEY_CHECK_MS, type WebSubsessionAccess } from "../src/channels/web.js";
import { webSessionId } from "../src/web/owner.js";
import { WebError } from "../src/web/protocol.js";
import { useWebChannels } from "./helpers/web-channel.js";

/**
 * A sub-session's own subagents and background commands (`tasks` events on
 * its `task:<id>` key) reach the browser only for a task the owner's own
 * conversation started, marked with the sub-session they belong to.
 */
const webChannel = useWebChannels();
const live = (taskId: string, extra: Record<string, unknown> = {}) =>
  ({ taskId, taskType: "local_agent", description: `task ${taskId}`, ambient: false, background: true, startedAt: 1, ...extra });

/** The owner's own tasks are `mine`; any other id is another session's (a group's). */
function access(mine: string[], calls: string[] = []): WebSubsessionAccess {
  return {
    list: () => ({ available: true, tasks: [] }),
    get: () => undefined,
    message: () => ({ ok: false, reason: "unknown" }),
    done: () => ({ ok: false, reason: "unknown" }),
    answer: () => ({ ok: false, reason: "no_question" }),
    owns: (id, ownerKey) => { calls.push(id); return ownerKey === "dm:owner" && mine.includes(id); },
  };
}

describe("a sub-session's background work in the browser", () => {
  it("shows the tasks of the owner's own sub-session, marked with it, and never a group's sub-session's", () => {
    const { channel, bus, events } = webChannel({ subsessions: access(["s12"]), ownerKey: () => "dm:owner" });
    bus.publish({ type: "tasks", sessionKey: "task:s12", tasks: [live("a"), live("sh", { taskType: "local_bash", description: "npm test" })] });
    bus.publish({ type: "tasks", sessionKey: "task:s40", tasks: [live("g", { description: "a group's task's private work" })] });
    const updates = events.filter((e) => e.type === "tasks");
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ sessionId: webSessionId("task:s12"), tasks: [{ taskId: "a", subsessionId: "s12", state: "running" }, { taskId: "sh", subsessionId: "s12" }] });
    expect(channel.snapshot().tasks.map((t) => [t.sessionId, t.subsessionId, t.taskId])).toEqual([
      [webSessionId("task:s12"), "s12", "a"], [webSessionId("task:s12"), "s12", "sh"]]);
    expect(JSON.stringify(events)).not.toContain("private work");
    expect(JSON.stringify(channel.snapshot())).not.toContain("private work");
    // The owner conversation's own tasks carry no sub-session.
    bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [live("o")] });
    expect(channel.snapshot().tasks.find((t) => t.taskId === "o")).not.toHaveProperty("subsessionId");
    // Ended: reported like any task's.
    bus.publish({ type: "tasks", sessionKey: "task:s12", tasks: [live("sh", { taskType: "local_bash" })], ended: [{ taskId: "a", status: "completed" }] });
    expect(channel.snapshot().tasks.find((t) => t.taskId === "a")).toMatchObject({ state: "completed", subsessionId: "s12" });
  });

  it("opens such a task through the task routes (its transcript and output are read from the sub-session's key), and refuses to act on it", async () => {
    const output = vi.fn(async (key: string, id: string) => ({ output: `${key}/${id} out`, size: 9 }));
    const { channel, bus } = webChannel({ subsessions: access(["s12"]), ownerKey: () => "dm:owner", taskOutput: output,
      taskControl: { stop: async () => true, background: async () => true } });
    bus.publish({ type: "tasks", sessionKey: "task:s12", tasks: [live("a"), live("sh", { taskType: "local_bash", description: "npm test" })] });
    bus.publish({ type: "tasks", sessionKey: "task:s40", tasks: [live("g")] });
    const sid = webSessionId("task:s12");
    await expect(channel.task(sid, "a", false)).resolves.toEqual({ sessionKey: "task:s12", taskType: "local_agent" });
    await expect(channel.task(sid, "sh", true)).resolves.toMatchObject({ sessionKey: "task:s12", output: { output: "task:s12/sh out" } });
    // Another session's sub-session: nothing to open, by its own id or under the owner's.
    await expect(channel.task(webSessionId("task:s40"), "g", false)).rejects.toMatchObject({ status: 404 });
    await expect(channel.task(sid, "g", false)).rejects.toMatchObject({ status: 404 });
    // Read-only: Stop and "to background" stay the owner conversation's.
    await expect(channel.taskAction(sid, "a", "stop")).rejects.toBeInstanceOf(WebError);
    await expect(channel.taskAction(sid, "a", "stop")).rejects.toMatchObject({ status: 403 });
  });

  it("shows nothing without the sub-sessions' table, while it cannot be read, or with no owner conversation", () => {
    const none = webChannel({ ownerKey: () => "dm:owner" });
    none.bus.publish({ type: "tasks", sessionKey: "task:s12", tasks: [live("a")] });
    expect(none.channel.snapshot().tasks).toEqual([]);

    let readable = false;
    const flaky = webChannel({ subsessions: { ...access(["s12"]), owns: () => (readable ? true : undefined) }, ownerKey: () => "dm:owner" });
    flaky.bus.publish({ type: "tasks", sessionKey: "task:s12", tasks: [live("a")] });
    expect(flaky.channel.snapshot().tasks).toEqual([]);
    // Not kept as "not the owner's": shown once the table reads again.
    readable = true;
    expect(flaky.channel.snapshot().tasks.map((t) => t.taskId)).toEqual(["a"]);

    const hidden = webChannel({ subsessions: access(["s12"]), ownerKey: () => undefined });
    hidden.bus.publish({ type: "tasks", sessionKey: "task:s12", tasks: [live("a")] });
    expect(hidden.channel.snapshot().tasks).toEqual([]);
  });

  it("asks who started a sub-session once, not on every send", () => {
    const calls: string[] = [];
    const { channel, bus } = webChannel({ subsessions: access(["s12"], calls), ownerKey: () => "dm:owner" });
    for (let i = 0; i < 5; i++) bus.publish({ type: "tasks", sessionKey: "task:s12", tasks: [live("a", { toolUses: i })] });
    bus.publish({ type: "tasks", sessionKey: "task:s40", tasks: [live("g")] });
    for (let i = 0; i < 3; i++) channel.snapshot();
    expect(calls).toEqual(["s12", "s40"]);
  });

  it("asks for the owner conversation the browser shows: one that did not start the task shows none of its work", () => {
    let current = "dm:legacy";
    const { channel, bus } = webChannel({ subsessions: access(["s12"]), ownerKey: () => current });
    bus.publish({ type: "tasks", sessionKey: "task:s12", tasks: [live("a")] });
    expect(channel.snapshot().tasks).toEqual([]);
    // Not kept for another key: the conversation that started it is shown its work.
    current = "dm:owner";
    expect(channel.snapshot().tasks.map((t) => t.taskId)).toEqual(["a"]);
    current = "dm:legacy";
    expect(channel.snapshot().tasks).toEqual([]);
  });

  it("keeps the answers of a board with many sub-sessions: a send does not ask for all of them again", () => {
    const calls: string[] = [];
    const { channel, bus } = webChannel({ subsessions: access([], calls), ownerKey: () => "dm:owner" });
    // More slots than the kept answers are tidied at: none of a key the board still has is dropped.
    for (let i = 1; i <= 600; i++) bus.publish({ type: "tasks", sessionKey: `task:s${i}`, tasks: [live("a")] });
    calls.length = 0;
    for (let i = 0; i < 3; i++) channel.snapshot();
    bus.publish({ type: "tasks", sessionKey: "task:s1", tasks: [live("a", { toolUses: 1 })] });
    expect(calls).toEqual([]);
  });

  it("withdraws them when the owner conversation is no longer shown, with no new event", () => {
    vi.useFakeTimers({ now: 0 });
    try {
      let current: string | undefined = "dm:owner";
      const { channel, bus, events } = webChannel({ subsessions: access(["s12"]), ownerKey: () => current });
      bus.publish({ type: "tasks", sessionKey: "task:s12", tasks: [live("a")] });
      expect(channel.snapshot().tasks).toHaveLength(1);
      current = undefined;
      vi.advanceTimersByTime(OWNER_KEY_CHECK_MS);
      expect(events.filter((e) => e.type === "tasks").at(-1)).toMatchObject({ sessionId: webSessionId("task:s12"), tasks: [] });
    } finally { vi.useRealTimers(); }
  });

  it("the home still learns nothing of a sub-session's work", () => {
    const { channel } = webChannel({ subsessions: access(["s12"]), ownerKey: () => "dm:owner" });
    expect(channel.mayShowTask("task:s12")).toBe(false);
    expect(channel.mayShowTask("dm:owner")).toBe(true);
  });
});
