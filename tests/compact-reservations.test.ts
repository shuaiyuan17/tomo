import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const {
  CompactReservations, backgroundLaunchGate, backgroundLaunchGuardHooks,
  BACKGROUND_LAUNCH_SETTLE_MS, COMPACT_RESERVATION_REWRITE_SAFETY_MS,
} = await import("../src/agent/compact-reservations.js");
const { claudeToolCall } = await import("../src/agent/claude-tool-call.js");

const IDLE = { activeBackgroundTasks: 0, awaitingTaskReport: false, backgroundingInFlight: 0 };

describe("CompactReservations", () => {
  let reloadPending: boolean;
  let r: InstanceType<typeof CompactReservations>;

  beforeEach(() => {
    vi.useFakeTimers();
    reloadPending = false;
    r = new CompactReservations(() => reloadPending);

  });
  afterEach(() => {
    r.dispose();
    vi.useRealTimers();
  });

  it("reserveForced ignores background work but never shares the session's rewrite slot", () => {
    const forced = r.reserveForced("k");
    expect(forced.ok).toBe(true);
    expect(r.reserve("k", "sid", IDLE)).toMatchObject({ ok: false, reason: "already-pending" });
    expect(r.reserveForced("k")).toMatchObject({ ok: false, reason: "already-pending" });
    expect(r.launchDenial("k")).not.toBeNull();
    if (forced.ok) r.finish("k", forced.reservationId);
    expect(r.isPending("k")).toBe(false);

    const normal = r.reserve("k", "sid", IDLE);
    expect(normal.ok).toBe(true);
    expect(r.reserveForced("k")).toMatchObject({ ok: false, reason: "already-pending" });
  });

  it("refuses with background tasks, and in the report window", () => {
    expect(r.reserve("k", "sid", { ...IDLE, activeBackgroundTasks: 1 }))
      .toMatchObject({ ok: false, reason: "background-tasks" });
    expect(r.reserve("k", "sid", { ...IDLE, awaitingTaskReport: true }))
      .toMatchObject({ ok: false, reason: "awaiting-task-report" });
    expect(r.isPending("k")).toBe(false);
  });

  it("approval marks the session pending; while it stands every launch is denied (TOCTOU closed)", () => {
    const res = r.reserve("k", "sid", IDLE);
    expect(res.ok).toBe(true);
    expect(r.launchDenial("k")).toContain("pending");
    // Other sessions are unaffected.
    expect(r.launchDenial("other")).toBeNull();
    // A second compact of the same session is refused while one is pending.
    expect(r.reserve("k", "sid", IDLE)).toMatchObject({ ok: false, reason: "already-pending" });
  });

  it("a launch allowed moments ago blocks a reservation until it has had time to register", () => {
    expect(r.launchDenial("k")).toBeNull();
    expect(r.reserve("k", "sid", IDLE)).toMatchObject({ ok: false, reason: "recent-launch" });
    vi.advanceTimersByTime(BACKGROUND_LAUNCH_SETTLE_MS);
    expect(r.reserve("k", "sid", IDLE).ok).toBe(true);
  });

  it("finish with no reload pending (the rewrite failed) releases at once", () => {
    const res = r.reserve("k", "sid", IDLE);
    if (!res.ok) throw new Error("expected approval");
    r.finish("k", res.reservationId);
    expect(r.isPending("k")).toBe(false);
    expect(r.launchDenial("k")).toBeNull();
  });

  it("refuses while a task is being moved to the background", () => {
    expect(r.reserve("k", "sid", { ...IDLE, backgroundingInFlight: 1 })).toMatchObject({ ok: false, reason: "backgrounding" });
  });

  it("finish with the trigger on disk holds the mark for as long as the trigger exists — no timeout", () => {
    const res = r.reserve("k", "sid", IDLE);
    if (!res.ok) throw new Error("expected approval");
    reloadPending = true;
    r.finish("k", res.reservationId);
    // An idle session can go a long time without the turn that reloads it.
    vi.advanceTimersByTime(7 * 24 * 60 * 60 * 1000);
    expect(r.isPending("k")).toBe(true);
    expect(r.launchDenial("k")).not.toBeNull();
    // The turn-end path consumes the trigger and holds the mark through the close.
    r.holdForReload("k");
    reloadPending = false;
    expect(r.isPending("k")).toBe(true);
    r.clear("k");
    expect(r.isPending("k")).toBe(false);
  });

  it("an awaiting-reload mark ends when its trigger is gone (consumed, or the key moved to another session)", () => {
    const res = r.reserve("k", "sid", IDLE);
    if (!res.ok) throw new Error("expected approval");
    reloadPending = true;
    r.finish("k", res.reservationId);
    reloadPending = false;
    expect(r.isPending("k")).toBe(false);
  });

  it("a rewriter that never reports back keeps the mark until the long safety timeout", () => {
    expect(r.reserve("k", "sid", IDLE).ok).toBe(true);
    vi.advanceTimersByTime(COMPACT_RESERVATION_REWRITE_SAFETY_MS - 1);
    expect(r.isPending("k")).toBe(true);
    vi.advanceTimersByTime(1);
    // No trigger appeared: the rewrite never happened, release.
    expect(r.isPending("k")).toBe(false);
  });

  it("the safety timeout never releases a mark whose trigger is on disk", () => {
    expect(r.reserve("k", "sid", IDLE).ok).toBe(true);
    reloadPending = true; // the crashed CLI got as far as the rename
    vi.advanceTimersByTime(COMPACT_RESERVATION_REWRITE_SAFETY_MS);
    expect(r.isPending("k")).toBe(true);
  });

  it("holdForReload protects a reload even when the rewrite bypassed the gate", () => {
    r.holdForReload("k");
    expect(r.launchDenial("k")).not.toBeNull();
    r.clear("k");
    expect(r.launchDenial("k")).toBeNull();
  });

  it("a stale finish does not release a newer reservation", () => {
    const first = r.reserve("k", "sid", IDLE);
    if (!first.ok) throw new Error("expected approval");
    r.clear("k");
    vi.advanceTimersByTime(BACKGROUND_LAUNCH_SETTLE_MS);
    const second = r.reserve("k", "sid", IDLE);
    expect(second.ok).toBe(true);
    r.finish("k", first.reservationId);
    expect(r.isPending("k")).toBe(true);
  });
});

describe("background launch guard hook", () => {
  it("knows which calls start a background task", () => {
    expect(claudeToolCall("Agent", { prompt: "x", run_in_background: true }).background).toBe(true);
    expect(claudeToolCall("Task", { prompt: "x", run_in_background: true }).background).toBe(true);
    expect(claudeToolCall("Bash", { command: "sleep 9", run_in_background: true }).background).toBe(true);
    expect(claudeToolCall("Monitor", {}).background).toBe(true);
    // The SDK's Agent tool runs in the background unless told otherwise.
    expect(claudeToolCall("Agent", { prompt: "x" }).background).toBe(true);
    expect(claudeToolCall("Agent", { prompt: "x", run_in_background: false }).background).toBe(false);
    expect(claudeToolCall("Agent", { prompt: "x", run_in_background: false, isolation: "remote" }).background).toBe(true);
    expect(claudeToolCall("Bash", { command: "ls" }).background).toBe(false);
    expect(claudeToolCall("Read", null).background).toBe(false);
  });

  it("denies a background launch with a readable reason while pending, lets everything else through", async () => {
    let reason: string | null = "a rollup is pending";
    const { PreToolUse } = backgroundLaunchGuardHooks("dm:owner", () => reason);
    expect(PreToolUse[0].onFailure).toBe("block");
    const hook = PreToolUse[0].hooks[0];
    expect(await hook({ tool_name: "Agent", tool_input: { prompt: "x", run_in_background: true } })).toEqual({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "a rollup is pending" },
    });
    expect(await hook({ tool_name: "Agent", tool_input: { prompt: "x" } })).toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });
    expect(await hook({ tool_name: "Agent", tool_input: { prompt: "x", run_in_background: false } })).toEqual({});
    reason = null;
    expect(await hook({ tool_name: "Agent", tool_input: { prompt: "x", run_in_background: true } })).toEqual({});
  });

  it("a foreground call does not start the settle window", async () => {
    const r = new CompactReservations(() => false);
    const hook = backgroundLaunchGuardHooks("k", () => r.launchDenial("k")).PreToolUse[0].hooks[0];
    await hook({ tool_name: "Bash", tool_input: { command: "ls" } });
    expect(r.reserve("k", "sid", IDLE).ok).toBe(true);
    r.dispose();
  });
});

// The hook's answers, captured by running it rather than derived from its
// code: the outputs and log lines here must never change.
describe("backgroundLaunchGuardHooks: the recorded answers", () => {
  const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
  const PENDING = deny("a rollup is pending");
  const FULL = deny("context is full");
  const ALLOWED = {};
  const PENDING_LOG = "Denied a background launch while a compact is pending";
  const FULL_LOG = "Denied a new background subagent: context over lcm.blockSpawnAtPct";
  type Row = [label: string, input: Record<string, unknown>, expected: object, asked: { spawn: number; compact: number }];
  // Both refusals are armed. `asked`: how often each was read for the call.
  const table: Row[] = [
    ["Agent, no flag", { tool_name: "Agent", tool_input: { prompt: "x" } }, FULL, { spawn: 1, compact: 0 }],
    ["Agent in the background", { tool_name: "Agent", tool_input: { prompt: "x", run_in_background: true } }, FULL, { spawn: 1, compact: 0 }],
    ["Task", { tool_name: "Task", tool_input: { prompt: "x" } }, FULL, { spawn: 1, compact: 0 }],
    ["Agent, flag not a boolean", { tool_name: "Agent", tool_input: { run_in_background: "false" } }, FULL, { spawn: 1, compact: 0 }],
    ["Agent, remote isolation", { tool_name: "Agent", tool_input: { run_in_background: false, isolation: "remote" } }, FULL, { spawn: 1, compact: 0 }],
    ["Agent, null input", { tool_name: "Agent", tool_input: null }, FULL, { spawn: 1, compact: 0 }],
    ["Agent, no input", { tool_name: "Agent" }, FULL, { spawn: 1, compact: 0 }],
    ["Agent, string input", { tool_name: "Agent", tool_input: "x" }, FULL, { spawn: 1, compact: 0 }],
    ["a subagent's Agent", { tool_name: "Agent", tool_input: {}, agent_id: "a1", agent_type: "Explore" }, FULL, { spawn: 1, compact: 0 }],
    ["Agent in the foreground", { tool_name: "Agent", tool_input: { prompt: "x", run_in_background: false } }, ALLOWED, { spawn: 0, compact: 0 }],
    ["Bash in the background", { tool_name: "Bash", tool_input: { command: "sleep 9", run_in_background: true } }, PENDING, { spawn: 0, compact: 1 }],
    ["an MCP tool in the background", { tool_name: "mcp__x__run", tool_input: { run_in_background: true } }, PENDING, { spawn: 0, compact: 1 }],
    ["Monitor", { tool_name: "Monitor", tool_input: {} }, PENDING, { spawn: 0, compact: 1 }],
    ["Monitor, null input", { tool_name: "Monitor", tool_input: null }, PENDING, { spawn: 0, compact: 1 }],
    ["Monitor, flag off", { tool_name: "Monitor", tool_input: { run_in_background: false } }, PENDING, { spawn: 0, compact: 1 }],
    ["Bash", { tool_name: "Bash", tool_input: { command: "ls" } }, ALLOWED, { spawn: 0, compact: 0 }],
    ["Bash, flag off", { tool_name: "Bash", tool_input: { command: "ls", run_in_background: false } }, ALLOWED, { spawn: 0, compact: 0 }],
    ["Bash, flag not a boolean", { tool_name: "Bash", tool_input: { command: "ls", run_in_background: "true" } }, ALLOWED, { spawn: 0, compact: 0 }],
    ["Bash, null input", { tool_name: "Bash", tool_input: null }, ALLOWED, { spawn: 0, compact: 0 }],
    ["Bash, string input", { tool_name: "Bash", tool_input: "run_in_background" }, ALLOWED, { spawn: 0, compact: 0 }],
    ["Read, null input", { tool_name: "Read", tool_input: null }, ALLOWED, { spawn: 0, compact: 0 }],
    ["SendMessage", { tool_name: "SendMessage", tool_input: { to: "a1", message: "go on" } }, ALLOWED, { spawn: 0, compact: 0 }],
  ];

  it("answers every call as before, asks each refusal as often, and logs the same way", async () => {
    const { log } = await import("../src/logger.js");
    const compact = vi.fn((): string | null => "a rollup is pending");
    const spawn = vi.fn((): string | null => "context is full");
    const hook = backgroundLaunchGuardHooks("dm:owner", compact, spawn).PreToolUse[0].hooks[0] as unknown as (input: Record<string, unknown>) => Promise<unknown>;
    for (const [label, input, expected, asked] of table) {
      for (const mock of [compact, spawn, vi.mocked(log.info)]) mock.mockClear();
      expect(await hook(input), label).toStrictEqual(expected);
      expect({ spawn: spawn.mock.calls.length, compact: compact.mock.calls.length }, label).toEqual(asked);
      const logged = expected === ALLOWED ? [] : [[{ key: "dm:owner", tool: input.tool_name }, expected === FULL ? FULL_LOG : PENDING_LOG]];
      expect(vi.mocked(log.info).mock.calls, label).toEqual(logged);
    }
  });

  it("a launch the spawn gate lets through is still asked about the pending compact", async () => {
    const compact = vi.fn((): string | null => "a rollup is pending");
    const hook = backgroundLaunchGuardHooks("dm:owner", compact, () => null).PreToolUse[0].hooks[0];
    expect(await hook({ tool_name: "Agent", tool_input: { prompt: "x" } })).toStrictEqual(PENDING);
    compact.mockReturnValue("");
    expect(await hook({ tool_name: "Agent", tool_input: { prompt: "x" } })).toStrictEqual(ALLOWED);
    expect(compact).toHaveBeenCalledTimes(2);
  });

  it("a refusal that throws fails the hook, which the entry turns into a refusal", async () => {
    const boom = () => { throw new Error("no reading"); };
    await expect(backgroundLaunchGuardHooks("k", boom).PreToolUse[0].hooks[0]({ tool_name: "Monitor", tool_input: {} })).rejects.toThrow("no reading");
    await expect(backgroundLaunchGuardHooks("k", () => null, boom).PreToolUse[0].hooks[0]({ tool_name: "Agent", tool_input: {} })).rejects.toThrow("no reading");
    expect(await backgroundLaunchGuardHooks("k", boom, boom).PreToolUse[0].hooks[0]({ tool_name: "Bash", tool_input: { command: "ls" } })).toStrictEqual(ALLOWED);
  });
});

// The point of judging a ToolCall: a call from a runtime that names its tools
// and fields its own way is held to the same rule.
describe("backgroundLaunchGate: a call that is not Claude's", () => {
  it("reads only the call's kind and `background`, never its name or input", async () => {
    const compact = vi.fn((): string | null => "a rollup is pending");
    const spawn = vi.fn((): string | null => "context is full");
    const gate = backgroundLaunchGate("dm:owner", compact, spawn);
    // A new background subagent: the spawn gate answers, and the pending compact is not asked.
    expect(await gate({ name: "spawn_agent", kind: "subagent", input: { task: "x" }, background: true })).toEqual({ allow: false, reason: "context is full" });
    expect(compact).not.toHaveBeenCalled();
    // Any other background work: only the pending compact.
    expect(await gate({ name: "shell", kind: "shell", command: "sleep 9", input: { cmd: "sleep 9", detach: true }, background: true }))
      .toEqual({ allow: false, reason: "a rollup is pending" });
    expect(await gate({ name: "watch", kind: "other", input: {}, background: true })).toEqual({ allow: false, reason: "a rollup is pending" });
    expect(spawn).toHaveBeenCalledTimes(1);
    // Foreground work is never asked about, a Claude background flag in the raw input included.
    compact.mockClear();
    expect(await gate({ name: "spawn_agent", kind: "subagent", input: {}, background: false })).toEqual({ allow: true });
    expect(await gate({ name: "shell", kind: "shell", command: "ls", input: { run_in_background: true }, background: false })).toEqual({ allow: true });
    // Monitor is a background tool because Claude's adapter says so on the call, not because the gate knows the name.
    expect(await gate({ name: "Monitor", kind: "other", input: {}, background: false })).toEqual({ allow: true });
    expect(compact).not.toHaveBeenCalled();
  });
});
