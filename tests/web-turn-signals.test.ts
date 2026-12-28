import { describe, expect, it } from "vitest";
import { TOOL_PROGRESS_EVERY_MS } from "../src/channels/web.js";
import { TEST_OWNER, useWebChannels, type WebChannelOptions } from "./helpers/web-channel.js";
import { rawSessionKey } from "../src/sessions/keys.js";
import { selectOwnerSessionKey } from "../src/web/data.js";
import { webSessionId } from "../src/web/owner.js";
import type { SdkSignal } from "../src/agent/sdk-signals.js";
import type { WebStopResult } from "../src/web/protocol.js";

const webChannel = useWebChannels();
function setup(options: WebChannelOptions = {}) {
  const { channel, bus, events } = webChannel(options);
  const signal = (value: SdkSignal, sessionKey: string | null = "dm:owner") => bus.publish({ type: "sdk", ...(sessionKey ? { sessionKey } : {}), signal: value });
  return { channel, bus, events, signal, id: channel.ownerId! };
}

describe("SDK signals in the browser", () => {
  it("turn statuses reach the conversation they belong to, and a new turn clears them", () => {
    const { bus, events, signal, id } = setup();
    signal({ kind: "retry", attempt: 1, maxRetries: 10, delayMs: 2000, error: "overloaded", status: 529 });
    signal({ kind: "refusal", model: "claude-fable-5-1", fallbackModel: "claude-opus-5-5" });
    signal({ kind: "error", error: "billing_error" });
    signal({ kind: "stopped" });
    bus.publish({ type: "turn.start", sessionKey: "dm:owner", source: "user" });
    expect(events.filter((event) => event.type === "turn")).toEqual([
      { type: "turn", sessionId: id, status: { kind: "retry", attempt: 1, max: 10, delayMs: 2000, error: "overloaded" } },
      { type: "turn", sessionId: id, status: { kind: "refusal", model: "claude-fable-5-1", fallbackModel: "claude-opus-5-5" } },
      { type: "turn", sessionId: id, status: { kind: "error", error: "billing_error" } },
      { type: "turn", sessionId: id, status: { kind: "stopped" } },
      { type: "turn", sessionId: id, status: null },
    ]);
  });

  it("a session the browser cannot see gets nothing", () => {
    const { events, signal } = setup();
    signal({ kind: "error", error: "overloaded" }, "telegram:12345");
    signal({ kind: "error", error: "overloaded" }, null);
    expect(events).toEqual([]);
  });

  it("tool progress is sent at the first report and then at most every ten seconds per call", () => {
    let now = 1_000;
    const { events, signal } = setup({ now: () => now });
    const progress = (elapsedSeconds: number, toolUseId = "t1") => signal({ kind: "tool_progress", toolUseId, tool: "Bash", elapsedSeconds });
    progress(1); now += 2_000; progress(3); now += 2_000; progress(5, "t2");
    now += TOOL_PROGRESS_EVERY_MS; progress(15);
    expect(events.map((event) => event.type === "turn" && event.status?.kind === "tool" ? event.status.elapsed : null)).toEqual([1, 5, 15]);
  });

  it("the rate-limit state is the account's: sent on change only, and kept for a page that loads later", () => {
    let now = 5_000;
    const { channel, events, signal } = setup({ now: () => now });
    const warning: SdkSignal = { kind: "rate_limit", status: "allowed_warning", limit: "five_hour", resetsAt: 9_000_000, utilization: 90 };
    signal(warning, "telegram:-100"); now += 1; signal(warning); signal({ ...warning, status: "rejected" });
    expect(events).toEqual([
      { type: "rate-limit", limit: { status: "allowed_warning", limit: "five_hour", resetsAt: 9_000_000, utilization: 90, at: 5_000 } },
      { type: "rate-limit", limit: { status: "rejected", limit: "five_hour", resetsAt: 9_000_000, utilization: 90, at: 5_001 } },
    ]);
    expect(channel.snapshot().rateLimit).toMatchObject({ status: "rejected" });
  });

  it("a suggestion stands until the next turn starts", () => {
    const { channel, bus, events, signal, id } = setup();
    signal({ kind: "suggestion", text: "and tomorrow?" });
    signal({ kind: "suggestion", text: "and tomorrow?" });
    expect(channel.snapshot().suggestions).toEqual({ [id]: "and tomorrow?" });
    bus.publish({ type: "turn.start", sessionKey: "dm:owner", source: "user" });
    expect(channel.snapshot().suggestions).toBeUndefined();
    expect(events.filter((event) => event.type === "suggestion")).toEqual([
      { type: "suggestion", sessionId: id, text: "and tomorrow?" }, { type: "suggestion", sessionId: id, text: null }]);
  });
});

describe("Stop from the browser", () => {
  it("stops the owner conversation's turn and says which of three things happened, `stopped` kept for clients that read only that (F10)", async () => {
    const keys: string[] = [];
    let outcome: WebStopResult["outcome"] = "stopped";
    const { channel } = setup({ stop: async (key) => { keys.push(key); return outcome; } });
    await expect(channel.stopOwnerTurn()).resolves.toEqual({ stopped: true, outcome: "stopped" });
    outcome = "nothing-running";
    await expect(channel.stopOwnerTurn()).resolves.toEqual({ stopped: false, outcome: "nothing-running" });
    outcome = "still-running";
    await expect(channel.stopOwnerTurn()).resolves.toEqual({ stopped: false, outcome: "still-running" });
    expect(keys).toEqual(["dm:owner", "dm:owner", "dm:owner"]);
  });

  it("stops a group's turn by the group's own conversation id: only a group the catalog shows, and only with an owner", async () => {
    const keys: string[] = [];
    const options: WebChannelOptions = { sessionKeys: () => ["dm:owner", "telegram:-100"], stop: async (key) => { keys.push(key); return "stopped"; } };
    const { channel } = setup(options);
    await expect(channel.stopOwnerTurn(webSessionId("telegram:-100"))).resolves.toEqual({ stopped: true, outcome: "stopped" });
    await expect(channel.stopOwnerTurn(webSessionId("telegram:-200"))).rejects.toMatchObject({ status: 404, code: "session_not_found" });
    await expect(webChannel(options, null).channel.stopOwnerTurn(webSessionId("telegram:-100"))).rejects.toMatchObject({ status: 409, code: "owner_setup_required" });
    expect(keys).toEqual(["telegram:-100"]);
  });

  it("shows a group as working while any of its turns runs, a steer's inside the one it joined included, so the read-only view can offer Stop", () => {
    const { bus, events } = setup();
    const group = webSessionId("telegram:-100");
    const turn = (type: "turn.start" | "turn.end") => bus.publish(type === "turn.start"
      ? { type, sessionKey: "telegram:-100", source: "user" }
      : { type, sessionKey: "telegram:-100", source: "user", ok: true, durationMs: 1 });
    turn("turn.start"); turn("turn.start"); turn("turn.end");
    expect(events.filter((event) => event.type === "typing")).toEqual([{ type: "typing", sessionId: group, active: true }]);
    turn("turn.end"); turn("turn.end");
    expect(events.filter((event) => event.type === "typing")).toEqual([{ type: "typing", sessionId: group, active: true }, { type: "typing", sessionId: group, active: false }]);
    // The owner's conversation shows its turns by their requests, not this way.
    bus.publish({ type: "turn.start", sessionKey: "dm:owner", source: "user" });
    expect(events.filter((event) => event.type === "typing")).toHaveLength(2);
  });

  it("stops the owner's lone legacy DM key while it has no dm: key, and the dm: key once it has one", async () => {
    const keys: string[] = [];
    let registry = [rawSessionKey("telegram", "test-owner"), "telegram:-100"];
    const { channel } = setup({ ownerKey: () => selectOwnerSessionKey(TEST_OWNER, registry), stop: async (key) => { keys.push(key); return "stopped"; } });
    await expect(channel.stopOwnerTurn()).resolves.toEqual({ stopped: true, outcome: "stopped" });
    registry = [...registry, "dm:owner"];
    await channel.stopOwnerTurn();
    expect(keys).toEqual([rawSessionKey("telegram", "test-owner"), "dm:owner"]);
  });

  it("is refused without an owner or a stop hook, and a failing hook reads as could not stop, never as nothing running", async () => {
    await expect(setup().channel.stopOwnerTurn()).rejects.toMatchObject({ status: 409, code: "owner_setup_required" });
    await expect(setup({ stop: async () => { throw new Error("gone"); } }).channel.stopOwnerTurn()).resolves.toEqual({ stopped: false, outcome: "still-running" });
  });
});

describe("Stopping a task and moving one to the background from the browser", () => {
  const task = (taskId: string, extra = {}) => ({ taskId, taskType: "local_agent", description: taskId, ambient: false, background: true, startedAt: 1, ...extra });
  function controlled() {
    const calls: string[] = [];
    let answer = true;
    const made = setup({ taskControl: {
      stop: async (key, taskId) => { calls.push(`stop ${key} ${taskId}`); return answer; },
      background: async (key, toolUseId) => { calls.push(`background ${key} ${toolUseId}`); return answer; } } });
    made.bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [
      task("bg"), task("fg", { background: false, toolUseId: "toolu_fg" }), task("bare", { background: false }), task("over", { status: "completed" })] });
    return { ...made, calls, refuse: () => { answer = false; } };
  }

  it("stops any running owner task, and moves a foreground one by the tool call that started it", async () => {
    const { channel, id, calls, refuse } = controlled();
    await expect(channel.taskAction(id, "bg", "stop")).resolves.toEqual({ done: true });
    await expect(channel.taskAction(id, "fg", "stop")).resolves.toEqual({ done: true });
    await expect(channel.taskAction(id, "fg", "background")).resolves.toEqual({ done: true });
    expect(calls).toEqual(["stop dm:owner bg", "stop dm:owner fg", "background dm:owner toolu_fg"]);
    refuse();
    await expect(channel.taskAction(id, "fg", "background")).resolves.toEqual({ done: false });
  });

  it("refuses what cannot be done: unknown, ended, already in the background, or with no tool call to name", async () => {
    const { channel, id, calls } = controlled();
    await expect(channel.taskAction(id, "nope", "stop")).rejects.toMatchObject({ status: 404, code: "task_not_found" });
    await expect(channel.taskAction(id, "over", "stop")).rejects.toMatchObject({ status: 409, code: "task_not_running" });
    await expect(channel.taskAction(id, "bg", "background")).rejects.toMatchObject({ status: 409, code: "task_already_background" });
    await expect(channel.taskAction(id, "bare", "background")).rejects.toMatchObject({ status: 409, code: "task_not_backgroundable" });
    expect(calls).toEqual([]);
  });

  it("is refused without the hooks, and a failing hook reads as not done", async () => {
    const plain = setup();
    plain.bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [task("bg")] });
    await expect(plain.channel.taskAction(plain.id, "bg", "stop")).rejects.toMatchObject({ status: 409, code: "owner_setup_required" });
    const failing = setup({ taskControl: { stop: async () => { throw new Error("gone"); }, background: async () => { throw new Error("gone"); } } });
    failing.bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [task("bg"), task("fg", { background: false, toolUseId: "t" })] });
    await expect(failing.channel.taskAction(failing.id, "bg", "stop")).resolves.toEqual({ done: false });
    await expect(failing.channel.taskAction(failing.id, "fg", "background")).resolves.toEqual({ done: false });
  });
});
