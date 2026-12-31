import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { ModelHolds } from "../src/agent/model-holds.js";
import type { LiveSessionSettings } from "../src/agent/live-session.js";
import type { McpAuthRefreshOutcome } from "../src/agent/mcp-auth-refresh.js";
import type { ReplyContext } from "../src/agent/turn-request.js";
import type { WatchTask } from "../src/watch/protocol.js";

// Controllable mock SDK — the test pushes events by hand and inspects the
// user messages LiveSession feeds through its input generator. Mirrors the
// real SDK's eager input pump: messages are consumed from the generator as
// soon as they're yielded, independent of turn state (that's what makes
// mid-turn steering possible).

type AnyEvent = Record<string, unknown>;

interface Harness {
  /** How many times the query was closed. */
  closes: number;
  inputs: string[];
  uuids: Array<string | undefined>;
  priorities: Array<string | undefined>;
  origins: Array<unknown>;
  pushEvent: (e: AnyEvent) => void;
  fail: (err: Error) => void;
}

const harnessRef = vi.hoisted(() => ({ current: null as Harness | null }));
const mcpRuntime = vi.hoisted(() => ({
  available: true,
  calls: [] as Array<Record<string, unknown>>,
}));

const interruptState = vi.hoisted(() => ({ calls: 0, fail: false, hang: false }));
/** The CLI child's exit, as the SDK's asyncDispose waits for it; null: already exited. */
const exitState = vi.hoisted(() => ({
  gate: null as Promise<void> | null,
  /** The CLI child the runtime Query holds (q.transport.process); undefined: none exposed. */
  child: undefined as undefined | { exitCode: number | null; signalCode: string | null; once(e: string, l: () => void): unknown },
}));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: vi.fn(({ prompt }: { prompt: AsyncGenerator<{ message: { content: Array<{ type: string; text?: string }> }; priority?: string; origin?: unknown; uuid?: string }> }) => {
    const inputs: string[] = [];
    const uuids: Array<string | undefined> = [];
    const priorities: Array<string | undefined> = [];
    const origins: Array<unknown> = [];
    const eventQueue: AnyEvent[] = [];
    let wake: (() => void) | null = null;
    let done = false;
    let error: Error | null = null;

    // Eager input pump, like the real SDK's streamInput.
    (async () => {
      for await (const msg of prompt) {
        let text = "";
        for (const b of msg.message.content) {
          if (b.type === "text") text += b.text ?? "";
        }
        inputs.push(text);
        uuids.push(msg.uuid);
        priorities.push(msg.priority);
        origins.push(msg.origin);
      }
    })().catch(() => {});

    harnessRef.current = {
      closes: 0,
      inputs,
      uuids,
      priorities,
      origins,
      pushEvent: (e) => { eventQueue.push(e); wake?.(); },
      fail: (err) => { error = err; wake?.(); },
    };

    const queryHandle: Record<string, unknown> = {
      async *[Symbol.asyncIterator]() {
        while (true) {
          while (eventQueue.length === 0 && !done && !error) {
            await new Promise<void>((r) => { wake = r; });
            wake = null;
          }
          if (eventQueue.length > 0) { yield eventQueue.shift()!; continue; }
          if (error) throw error;
          return;
        }
      },
      close: () => { harnessRef.current!.closes++; done = true; wake?.(); },
      [Symbol.asyncDispose]: async () => { await exitState.gate; },
      transport: { process: exitState.child },
      interrupt: async () => {
        interruptState.calls++;
        if (interruptState.fail) throw new Error("not connected");
        if (interruptState.hang) await new Promise(() => {});
      },
      getContextUsage: async () => ({ totalTokens: 100, maxTokens: 1000, percentage: 10, categories: [] }),
      getTaskOutput: async (taskId: string) => taskId === "b1" ? { output: "line 1\nline 2", size: 4096 } : { output: 7 },
    };
    if (mcpRuntime.available) {
      queryHandle.setMcpServers = async (servers: Record<string, unknown>) => {
        mcpRuntime.calls.push(servers);
        return { added: Object.keys(servers), removed: [], errors: {} };
      };
    }
    return queryHandle;
  }),
}));

vi.mock("../src/agent/sdk-options.js", () => ({
}));

vi.mock("../src/logger.js", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { LiveSession } = await import("../src/agent/live-session.js");
const { MAX_MCP_AUTH_REFRESHES_PER_WINDOW, MCP_AUTH_REFRESH_WINDOW_MS } = await import("../src/agent/mcp-auth-refresh.js");
const { EMPTY_REPLY, STEER_MERGED, SdkResultError, TurnInterruptedError, typedApiErrorOf } = await import("../src/agent/sdk-result.js");
const { log } = await import("../src/logger.js");
type UsageLedgerRow = import("../src/usage/ledger.js").UsageLedgerRow;
const TIMEOUT_MS = 10 * 60 * 1000;
type AuthRefresh = (serverName: string) => Promise<McpAuthRefreshOutcome>;

function makeSession(settings?: LiveSessionSettings, options: { model?: string } = {}) {
  const session = new LiveSession(options as never, "test:session", undefined, settings);
  const harness = harnessRef.current!;
  return { session, harness };
}

describe("LiveSession event loop", () => {
  it("an event it cannot handle ends the session, and the query with it", async () => {
    const { session, harness } = makeSession();
    const done = session.send({ text: "first" });
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent({ type: "system", get subtype() { throw new Error("cannot handle this"); } });
    await expect(done).rejects.toThrow("cannot handle this");
    await session.whenEventLoopDone();
    expect(session.isAlive()).toBe(false);
    expect(harness.closes).toBe(1);
  });
});

describe("LiveSession Stop settling a dropped message", () => {
  // The harness reaches no state where the slot names another request at
  // this step; main's order is pinned here (docs/turn-dispatch-invariants.md, Q10).
  it("a settle-dropped Stop on the current request takes the interrupt's slot first, so a slot naming another request is cleared [P1] (Q10)", async () => {
    const { session, harness } = makeSession();
    const done = session.send({ text: "p" });
    await waitFor(() => harness.inputs.length === 1);
    type Inner = {
      currentRequest: unknown;
      cliTurns: { stopInterrupting(r: unknown): void; stopRequestedFor: unknown; asking(r: unknown): object };
      applyStop(r: unknown, ask: object, action: { do: "settle-dropped"; parked: boolean }): unknown;
    };
    const inner = session as unknown as Inner;
    const current = inner.currentRequest;
    const other = { resolve: async () => {}, reject: () => {} };
    inner.cliTurns.stopInterrupting(other);
    expect(inner.applyStop(current, inner.cliTurns.asking(current), { do: "settle-dropped", parked: false })).toBe("stopped");
    expect(inner.cliTurns.stopRequestedFor).toBeNull();
    await expect(done).resolves.toBe("NO_REPLY");
    session.close();
  });
});

describe("LiveSession.interrupt (/rewind)", () => {
  it("rejects the turn with TurnInterruptedError and ships nothing the SDK hands over afterwards", async () => {
    const unownedBlocks: string[] = [];
    const factory = vi.fn(() => ({
      resolve: () => {},
      reject: () => {},
      onBlock: (block: string) => { unownedBlocks.push(block); },
    }));
    const session = new LiveSession({} as never, "dm:owner", factory);
    const harness = harnessRef.current!;
    const shipped: string[] = [];
    let unblock!: () => void;
    const blocked = new Promise<void>((resolve) => { unblock = resolve; });
    const turn = session.send({ text: "Work", onBlock: async (block) => {
      shipped.push(block);
      if (shipped.length === 1) await blocked; // a slow channel send, mid-turn
    } });
    const outcome = turn.then(() => null, (err: Error) => err);

    harness.pushEvent(assistantEvent("First block"));
    await waitFor(() => shipped.length === 1);
    // Already buffered when /rewind arrives.
    harness.pushEvent(assistantEvent("Second block"));
    session.interrupt(new TurnInterruptedError());
    expect(await outcome).toBeInstanceOf(TurnInterruptedError);

    unblock();
    await session.whenEventLoopDone();
    expect(shipped).toEqual(["First block"]);
    expect(factory).not.toHaveBeenCalled();
    expect(unownedBlocks).toEqual([]);
  });
});

describe("LiveSession tool-result observation", () => {
  it("notifies after the SDK emits a named tool result", async () => {
    const onToolResult = vi.fn();
    const { session, harness } = makeSession({ onToolResult });

    harness.pushEvent(assistantToolEvent("Bash", "tool-1"));
    harness.pushEvent(toolResultEvent("tool-1", "scheduled"));

    await waitFor(() => onToolResult.mock.calls.length === 1);
    // No turn is running here, so there is no reply context to hand over.
    expect(onToolResult).toHaveBeenCalledWith("Bash", "scheduled", false, undefined);
    session.close();
  });
});

describe("LiveSession shell calls", () => {
  it("hands over the command behind a Bash result, a subagent's too, and none for another tool", async () => {
    const onToolResult = vi.fn();
    const { session, harness } = makeSession({ onToolResult });
    const use = (id: string, name: string, parent: string | null) => ({ type: "assistant", parent_tool_use_id: parent, session_id: "s",
      message: { role: "assistant", content: [{ type: "tool_use", id, name, input: { command: `run ${id}` } }] } });
    const result = (id: string, parent: string | null) => ({ ...toolResultEvent(id, "out"), parent_tool_use_id: parent });
    harness.pushEvent(use("t1", "Bash", null));
    harness.pushEvent(result("t1", null));
    harness.pushEvent(use("t2", "Bash", "agent-1"));
    harness.pushEvent(result("t2", "agent-1"));
    harness.pushEvent(use("t3", "Read", null));
    harness.pushEvent(result("t3", null));
    await waitFor(() => onToolResult.mock.calls.length === 3);
    expect(onToolResult.mock.calls.map((call) => [call[0], call[4]])).toEqual([
      ["Bash", { command: "run t1", startedAt: expect.any(Number) }], ["Bash", { command: "run t2", startedAt: expect.any(Number) }], ["Read", undefined]]);
    session.close();
  });
});

describe("LiveSession background-task tracking", () => {
  it("tracks non-ambient tasks from background_tasks_changed and wakes waiters when the set empties", async () => {
    const { session, harness } = makeSession({});
    expect(session.hasActiveBackgroundTasks()).toBe(false);

    harness.pushEvent({
      type: "system", subtype: "background_tasks_changed", session_id: "s", uuid: "u1",
      tasks: [
        { task_id: "a1", task_type: "local_agent", description: "review" },
        { task_id: "w1", task_type: "monitor", description: "watcher", ambient: true },
      ],
    });
    await waitFor(() => session.hasActiveBackgroundTasks());

    const drained = session.waitForBackgroundIdle(5_000);
    // Only the ambient watcher left: that is not activity.
    harness.pushEvent({
      type: "system", subtype: "background_tasks_changed", session_id: "s", uuid: "u2",
      tasks: [{ task_id: "w1", task_type: "monitor", description: "watcher", ambient: true }],
    });
    expect(await drained).toBe(true);
    expect(session.hasActiveBackgroundTasks()).toBe(false);
    session.close();
  });

  it("counts ambient watchers as live tasks for the idle reaper, and SDK events as activity", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { session, harness } = makeSession({});
      const created = session.lastActivityAt();
      expect(session.hasAnyLiveTasks()).toBe(false);

      vi.setSystemTime(created + 60_000);
      harness.pushEvent({
        type: "system", subtype: "background_tasks_changed", session_id: "s", uuid: "u1",
        tasks: [{ task_id: "w1", task_type: "monitor", description: "watcher", ambient: true }],
      });
      await waitFor(() => session.hasAnyLiveTasks());
      expect(session.hasActiveBackgroundTasks()).toBe(false);
      expect(session.lastActivityAt()).toBe(created + 60_000);

      harness.pushEvent({ type: "system", subtype: "background_tasks_changed", session_id: "s", uuid: "u2", tasks: [] });
      await waitFor(() => !session.hasAnyLiveTasks());

      vi.setSystemTime(created + 120_000);
      session.noteActivity();
      expect(session.lastActivityAt()).toBe(created + 120_000);
      session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("whenClosed() waits for the CLI child to exit after close()", async () => {
    let exit!: () => void;
    exitState.gate = new Promise<void>((r) => { exit = r; });
    try {
      const { session } = makeSession({});
      session.close();
      let gone = false;
      void session.whenClosed().then(() => { gone = true; });
      await session.whenEventLoopDone();
      await new Promise((r) => setTimeout(r, 5));
      expect(gone).toBe(false); // event loop over, child still exiting
      exit();
      await session.whenClosed();
      expect(gone).toBe(true);
    } finally {
      exitState.gate = null;
    }
  });

  it("whenClosed() waits for the CLI child itself, past the SDK's own bounded exit wait", async () => {
    const { EventEmitter } = await import("node:events");
    const child = Object.assign(new EventEmitter(), { exitCode: null as number | null, signalCode: null as string | null });
    exitState.child = child;
    try {
      const { session } = makeSession({});
      session.close(); // the SDK's dispose resolves at once (its ~2s wait already gave up)
      let gone = false;
      void session.whenClosed().then(() => { gone = true; });
      await new Promise((r) => setTimeout(r, 5));
      expect(gone).toBe(false); // the child is still running: it may still write the transcript
      child.exitCode = 0;
      child.emit("exit", 0, null);
      await session.whenClosed();
      expect(gone).toBe(true);
    } finally {
      exitState.child = undefined;
    }
  });

  it("whenClosed() does not wait on a child that has already exited", async () => {
    exitState.child = { exitCode: 0, signalCode: null, once: () => undefined };
    try {
      const { session } = makeSession({});
      session.close();
      await session.whenClosed();
    } finally {
      exitState.child = undefined;
    }
  });

  it("marks a drain as awaiting the report turn; a user turn doesn't clear it, the report's own turn does", async () => {
    const factory = vi.fn(() => ({ resolve: () => {}, reject: () => {}, onBlock: () => {} }));
    const session = new LiveSession({} as never, "dm:owner", factory);
    const harness = harnessRef.current!;
    harness.pushEvent({
      type: "system", subtype: "background_tasks_changed", session_id: "s", uuid: "u1",
      tasks: [{ task_id: "a1", task_type: "local_agent", description: "review" }],
    });
    await waitFor(() => session.hasActiveBackgroundTasks());
    expect(session.isAwaitingTaskReport()).toBe(false);
    harness.pushEvent({ type: "system", subtype: "background_tasks_changed", session_id: "s", uuid: "u2", tasks: [] });
    await waitFor(() => !session.hasActiveBackgroundTasks());
    expect(session.isAwaitingTaskReport()).toBe(true);

    // A user message claims the session first: waiters wake, flag stays.
    const started = session.waitForTurnStart(5_000);
    const turn = session.send({ text: "hi", onBlock: () => {} });
    expect(await started).toBe(true);
    expect(session.isAwaitingTaskReport()).toBe(true);
    harness.pushEvent(assistantEvent("hello"));
    harness.pushEvent(resultEvent());
    await turn;

    // The only report due and nothing live: the CLI's own turn is that report, from its first event.
    harness.pushEvent(assistantEvent("the review finished"));
    await waitFor(() => factory.mock.calls.length === 1);
    expect(session.isAwaitingTaskReport()).toBe(false);
    session.close();
  });

  // The frames below are in the order and shape the CLI sends them.
  const level = (...tasks: Array<[runId: string, taskType: string]>) => ({
    type: "system", subtype: "background_tasks_changed", session_id: "s", uuid: "u-level",
    tasks: tasks.map(([runId, taskType]) => ({ task_id: `task-${runId}`, run_id: runId, task_type: taskType, description: "work" })),
  });
  const ended = (runId: string, status: "completed" | "stopped") => ({
    type: "system", subtype: "task_notification", session_id: "s", uuid: "u-end",
    task_id: `task-${runId}`, run_id: runId, status, output_file: "", summary: "work",
  });
  const reportOrigin = (runId: string) => ({ kind: "task-notification", producer: "session-task", runId });
  const folded = (runId: string) => ({
    type: "user", session_id: "s", uuid: "u-fold", parent_tool_use_id: null, isReplay: true, origin: reportOrigin(runId),
    message: { role: "user", content: `<task-notification>\n<task-id>task-${runId}</task-id>\n</task-notification>` },
  });
  function pushing() {
    let handled = 0;
    const session = new LiveSession({} as never, "test:session", () => ({ resolve: () => {}, reject: () => {}, onBlock: () => {} }), { onInit: () => { handled++; } });
    const harness = harnessRef.current!;
    /** Push frames and wait until all are handled: `init` changes no task state and calls back. */
    const push = async (...events: AnyEvent[]) => {
      const before = handled;
      for (const event of [...events, { type: "system", subtype: "init", session_id: "s" }]) harness.pushEvent(event);
      await waitFor(() => handled > before);
    };
    return { session, harness, push };
  }
  /** A session with a user turn running, so nothing the CLI sends is a turn of its own. */
  async function midTurn() {
    const { session, harness, push } = pushing();
    const turn = session.send({ text: "go", onBlock: () => {} });
    await waitFor(() => harness.inputs.length === 1);
    const finish = async () => { harness.pushEvent(resultEvent()); await turn; session.close(); };
    return { session, push, finish };
  }

  it("owes no report for a shell task that was stopped", async () => {
    const { session, push, finish } = await midTurn();
    await push(level(["r1", "local_bash"]));
    await push(ended("r1", "stopped"), level());
    expect(session.hasActiveBackgroundTasks()).toBe(false);
    expect(session.isAwaitingTaskReport()).toBe(false);
    await finish();
  });

  it("still waits for a stopped subagent's report, which the CLI does send", async () => {
    const { session, push, finish } = await midTurn();
    await push(level(["r1", "local_agent"]));
    await push(ended("r1", "stopped"), level());
    expect(session.isAwaitingTaskReport()).toBe(true);
    await push(folded("r1"));
    expect(session.isAwaitingTaskReport()).toBe(false);
    await finish();
  });

  it("stops waiting once the report is folded into the running turn, and for that task only", async () => {
    const { session, push, finish } = await midTurn();
    await push(level(["r1", "local_bash"], ["r2", "local_bash"]));
    await push(ended("r1", "completed"), level(["r2", "local_bash"]));
    await push(ended("r2", "completed"), level());
    expect(session.isAwaitingTaskReport()).toBe(true);
    await push(folded("r1"));
    expect(session.isAwaitingTaskReport()).toBe(true);
    await push(folded("r2"));
    expect(session.isAwaitingTaskReport()).toBe(false);
    await finish();
  });

  it("stopping one task neither ends the others nor drops a finished one's report", async () => {
    const { session, push, finish } = await midTurn();
    await push(level(["r1", "local_bash"], ["r2", "local_bash"], ["r3", "local_bash"]));
    await push(ended("r2", "stopped"), level(["r1", "local_bash"], ["r3", "local_bash"]));
    expect(session.activeBackgroundTaskCount()).toBe(2);
    await push(ended("r1", "completed"), level(["r3", "local_bash"]));
    await push(ended("r3", "stopped"), level());
    expect(session.hasActiveBackgroundTasks()).toBe(false);
    expect(session.isAwaitingTaskReport()).toBe(true);
    await push(folded("r1"));
    expect(session.isAwaitingTaskReport()).toBe(false);
    await finish();
  });

  it("two reports due, each with a turn of its own: the first turn settles only its own", async () => {
    const { session, push } = pushing();
    await push(level(["r1", "local_bash"], ["r2", "local_bash"]));
    await push(ended("r1", "completed"), level(["r2", "local_bash"]));
    await push(ended("r2", "completed"), level());
    await push(assistantEvent("one is done"));
    expect(session.isBusy()).toBe(true);
    expect(session.isAwaitingTaskReport()).toBe(true);
    await push({ ...resultEvent(), origin: reportOrigin("r1") });
    expect(session.isBusy()).toBe(false);
    expect(session.isAwaitingTaskReport()).toBe(true);
    await push(assistantEvent("both are done"), { ...resultEvent(), origin: reportOrigin("r2") });
    expect(session.isAwaitingTaskReport()).toBe(false);
    session.close();
  });

  it.each([false, true])("a turn for a live Monitor's event settles no task's report (ambient: %s)", async (ambient) => {
    const { session, push } = pushing();
    const monitor = { task_id: "m1", run_id: "m1", task_type: "local_bash", description: "watch", ambient };
    const live = (...tasks: unknown[]) => ({ type: "system", subtype: "background_tasks_changed", session_id: "s", uuid: "u-live", tasks });
    await push(live(monitor, { task_id: "task-r1", run_id: "r1", task_type: "local_bash", description: "work" }));
    await push(ended("r1", "completed"), live(monitor));
    await push(assistantEvent("tick"));
    expect(session.isAwaitingTaskReport()).toBe(true);
    await push({ ...resultEvent(), origin: { kind: "task-notification", producer: "session-task" } });
    expect(session.isAwaitingTaskReport()).toBe(true);
    await push(assistantEvent("done"), { ...resultEvent(), origin: reportOrigin("r1") });
    expect(session.isAwaitingTaskReport()).toBe(false);
    session.close();
  });

  it("a task that goes on under a new run still owes the last run's report", async () => {
    const { session, push, finish } = await midTurn();
    const run = (runId: string) => ({ type: "system", subtype: "background_tasks_changed", session_id: "s", uuid: "u-run",
      tasks: [{ task_id: "a1", run_id: runId, task_type: "local_agent", description: "work" }] });
    await push(run("r1"));
    await push(run("r2"));
    expect(session.isAwaitingTaskReport()).toBe(true);
    await push(folded("r1"));
    expect(session.isAwaitingTaskReport()).toBe(false);
    await finish();
  });

  it("stops waiting when the report's own turn ran while a user message held the session", async () => {
    const { session, push, finish } = await midTurn();
    await push(level(["r1", "local_bash"]));
    await push(ended("r1", "completed"), level());
    await push({ ...resultEvent(), result: "noted", origin: reportOrigin("r1") });
    expect(session.isBusy()).toBe(true);
    expect(session.isAwaitingTaskReport()).toBe(false);
    await finish();
  });

  it("logs a turn's async failure handler that rejects instead of leaving the rejection unhandled", async () => {
    const factory = vi.fn(() => ({ resolve: () => {}, reject: async () => { throw new Error("handler blew up"); }, onBlock: () => {} }));
    const session = new LiveSession({} as never, "dm:owner", factory);
    const harness = harnessRef.current!;
    harness.pushEvent(assistantEvent("unprompted"));
    await waitFor(() => factory.mock.calls.length === 1);
    vi.mocked(log.warn).mockClear();

    session.close();
    await flushMicrotasks();

    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.objectContaining({ message: "handler blew up" }) }),
      "A turn's failure handler threw",
    );
  });

  it.each([["dm:owner", "Look in on the cat"], ["telegram:-100123", undefined]])("a call in %s starts with title %s, and its end names the same call", async (key, title) => {
    const { watchBus } = await import("../src/watch/bus.js");
    const seen: unknown[] = [];
    const unsubscribe = watchBus.subscribe((e) => { if ((e.type === "tool.start" || e.type === "tool.end") && e.sessionKey === key) seen.push([e.type, e.toolUseId, "title" in e ? e.title : undefined]); });
    const session = new LiveSession({} as never, key);
    const harness = harnessRef.current!;
    const turn = session.send({ text: "hello" });
    await flushMicrotasks();
    harness.pushEvent({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls", description: "Look in on the cat" } }] } });
    harness.pushEvent(toolResultEvent("t1"));
    harness.pushEvent(assistantEvent("done"));
    harness.pushEvent(resultEvent());
    await turn;
    expect(seen).toEqual([["tool.start", "t1", title], ["tool.end", "t1", undefined]]);
    unsubscribe();
    session.close();
  });

  it("hands on a main-thread call's result with all its transcript line holds, not a subagent's", async () => {
    const onToolContent = vi.fn();
    const session = new LiveSession({} as never, "dm:owner", undefined, { onToolContent });
    const harness = harnessRef.current!;
    const turn = session.send({ text: "hello" });
    await flushMicrotasks();
    const event = { ...toolResultEvent("t1"), tool_use_result: { type: "image", file: { base64: "again" } } };
    harness.pushEvent(event);
    harness.pushEvent({ ...toolResultEvent("t2"), parent_tool_use_id: "agent-1" });
    harness.pushEvent(assistantEvent("done"));
    harness.pushEvent(resultEvent());
    await turn;
    expect(onToolContent.mock.calls).toEqual([["t1", "ok", [event.message.content, event.tool_use_result]]]);
    session.close();
  });

  it("publishes full task records to the watch bus, REPLACE per change, and an empty set on close", async () => {
    const { watchBus } = await import("../src/watch/bus.js");
    const seen: Array<{ tasks: WatchTask[]; ended?: unknown }> = [];
    const unsubscribe = watchBus.subscribe((e) => { if (e.type === "tasks" && e.sessionKey === "test:session") seen.push(e); });
    const { session, harness } = makeSession({});
    harness.pushEvent({
      type: "system", subtype: "background_tasks_changed", session_id: "s", uuid: "u1",
      tasks: [
        { task_id: "a1", run_id: "r1", task_type: "local_agent", subagent_type: "Explore", description: "review", parent_task_id: "p0" },
        { task_id: "w1", task_type: "monitor", description: "watcher", ambient: true },
      ],
    });
    await waitFor(() => seen.length === 1);
    expect(seen[0].tasks).toMatchObject([
      { taskId: "a1", runId: "r1", taskType: "local_agent", subagentType: "Explore", description: "review", parentTaskId: "p0", ambient: false },
      { taskId: "w1", taskType: "monitor", ambient: true },
    ]);
    expect(typeof seen[0].tasks[0].startedAt).toBe("number");
    harness.pushEvent({ type: "system", subtype: "task_progress", session_id: "s", uuid: "u2", task_id: "a1", run_id: "r1",
      description: "review", last_tool_name: "Grep", usage: { total_tokens: 5, tool_uses: 1, duration_ms: 1 } });
    await waitFor(() => seen.length === 2);
    expect(seen[1].tasks[0]).toMatchObject({ lastTool: "Grep", toolUses: 1 });
    harness.pushEvent({ type: "system", subtype: "task_notification", session_id: "s", uuid: "u3", task_id: "a1", status: "completed",
      output_file: "", summary: "" });
    harness.pushEvent({
      type: "system", subtype: "background_tasks_changed", session_id: "s", uuid: "u4",
      tasks: [{ task_id: "w1", task_type: "monitor", description: "watcher", ambient: true }],
    });
    await waitFor(() => seen.length === 4);
    expect(seen[3]).toMatchObject({ tasks: [{ taskId: "w1" }], ended: [{ taskId: "a1", status: "completed" }] });
    // The ambient watcher is not activity for the retire logic.
    expect(session.hasActiveBackgroundTasks()).toBe(false);
    session.close();
    expect(seen.at(-1)!.tasks).toEqual([]);
    unsubscribe();
  });

  it("reads a shell task's output tail through the runtime Query, and nothing once closed", async () => {
    const { session } = makeSession({});
    expect(await session.getTaskOutput("b1")).toEqual({ output: "line 1\nline 2", size: 4096 });
    expect(await session.getTaskOutput("bad-shape")).toBeUndefined();
    session.close();
    expect(await session.getTaskOutput("b1")).toBeUndefined();
  });

  it("close() wakes a pending background waiter", async () => {
    const { session, harness } = makeSession({});
    harness.pushEvent({
      type: "system", subtype: "background_tasks_changed", session_id: "s", uuid: "u1",
      tasks: [{ task_id: "a1", task_type: "local_agent", description: "review" }],
    });
    await waitFor(() => session.hasActiveBackgroundTasks());
    const waiting = session.waitForBackgroundIdle(60_000);
    session.close();
    expect(await waiting).toBe(true);
  });

  it("waitForBackgroundIdle times out while a task is still live", async () => {
    const { session, harness } = makeSession({});
    harness.pushEvent({
      type: "system", subtype: "background_tasks_changed", session_id: "s", uuid: "u1",
      tasks: [{ task_id: "a1", task_type: "local_agent", description: "review" }],
    });
    await waitFor(() => session.hasActiveBackgroundTasks());
    expect(await session.waitForBackgroundIdle(5)).toBe(false);
    session.close();
  });
});

async function waitFor(cond: () => boolean, ms = 500): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 1));
  }
}

async function flushMicrotasks(times = 5): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

const textBlock = (text: string) => ({ type: "text", text });
const thinkingBlock = (thinking: string) => ({ type: "thinking", thinking, signature: "sig" });
const assistantEvent = (text: string) => ({ type: "assistant", message: { content: [textBlock(text)] } });
const toolUseBlock = (name: string, id: string, input: Record<string, unknown> = {}) => ({ type: "tool_use", id, name, input });
const assistantToolEvent = (name: string, id: string, input?: Record<string, unknown>) => ({
  type: "assistant",
  message: { content: [toolUseBlock(name, id, input)] },
});
const toolResultEvent = (id: string, content = "ok") => ({
  type: "user",
  message: { content: [{ type: "tool_result", tool_use_id: id, content }] },
});
// The CLI only echoes consumed steered messages as isReplay user events
// (and only with --replay-user-messages); plain user events are tool
// results or synthetic context and must never trigger merge detection.
const userEcho = (text: string) => ({ type: "user", isReplay: true, message: { content: [textBlock(text)] } });
const nonReplayUserEvent = (text: string) => ({ type: "user", message: { content: [textBlock(text)] } });
const resultEvent = () => ({
  type: "result",
  subtype: "success",
  session_id: "sid-1",
  total_cost_usd: 0,
  num_turns: 1,
  duration_ms: 1,
  usage: { input_tokens: 1, output_tokens: 1 },
});

beforeEach(() => {
  vi.clearAllMocks();
  harnessRef.current = null;
  mcpRuntime.available = true;
  mcpRuntime.calls = [];
  interruptState.calls = 0;
  interruptState.fail = false;
  interruptState.hang = false;
});

afterEach(() => {
  vi.useRealTimers();
});

// A live session's Bearer header is minted once, at session build time. When
// the mounted server rejects a call because that token expired, the host has
// to hear about it or the session stays broken until a restart.
describe("LiveSession MCP authorization errors", () => {
  const errorResult = (id: string, content: string) => ({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error: true }] },
  });

  it("reports an expired-token tool failure to the host and re-mounts", async () => {
    const onMcpAuthError = vi.fn<AuthRefresh>(async () => "refreshed");
    const { session, harness } = makeSession({ onMcpAuthError });

    harness.pushEvent(assistantToolEvent("mcp__cloudflare-api__docs", "t1"));
    harness.pushEvent(errorResult("t1", 'MCP server "cloudflare-api" requires re-authorization (token expired)'));
    await waitFor(() => onMcpAuthError.mock.calls.length > 0);
    expect(onMcpAuthError).toHaveBeenCalledWith("cloudflare-api");
    session.close();
  });

  // A skipped refresh (a login owns the credential, or there is nothing to
  // refresh) leaves the budget untouched: 401s arriving during /mcp login must
  // not use up the session's attempts.
  it("does not charge the retry budget when the host skips the refresh", async () => {
    const onMcpAuthError = vi.fn<AuthRefresh>(async () => "skipped");
    const { session, harness } = makeSession({ onMcpAuthError });

    for (const id of ["t1", "t2", "t3", "t4", "t5"]) {
      harness.pushEvent(assistantToolEvent("mcp__cloudflare-api__docs", id));
      harness.pushEvent(errorResult(id, "HTTP 401 Unauthorized"));
      await waitFor(() => onMcpAuthError.mock.calls.length >= Number(id.slice(1)));
    }

    // Every one of them got through: `skipped` costs nothing.
    expect(onMcpAuthError).toHaveBeenCalledTimes(5);
    session.close();
  });

  it("recovers after a transient refresh failure instead of latching forever", async () => {
    const outcomes: McpAuthRefreshOutcome[] = ["failed", "refreshed"];
    const onMcpAuthError = vi.fn<AuthRefresh>(async () => outcomes.shift() ?? "refreshed");
    const { session, harness } = makeSession({ onMcpAuthError });

    harness.pushEvent(assistantToolEvent("mcp__cloudflare-api__docs", "t1"));
    harness.pushEvent(errorResult("t1", "HTTP 401 Unauthorized"));
    await waitFor(() => onMcpAuthError.mock.calls.length === 1);

    harness.pushEvent(assistantToolEvent("mcp__cloudflare-api__docs", "t2"));
    harness.pushEvent(errorResult("t2", "HTTP 401 Unauthorized"));
    await waitFor(() => onMcpAuthError.mock.calls.length === 2);

    expect(onMcpAuthError).toHaveBeenCalledTimes(2);
    session.close();
  });

  it("bounds refreshes per server inside the rate window", async () => {
    const onMcpAuthError = vi.fn<AuthRefresh>(async () => "refreshed");
    const { session, harness } = makeSession({ onMcpAuthError, now: () => 1_000_000 });

    for (let i = 0; i < MAX_MCP_AUTH_REFRESHES_PER_WINDOW + 3; i++) {
      harness.pushEvent(assistantToolEvent("mcp__cloudflare-api__docs", `t${i}`));
      harness.pushEvent(errorResult(`t${i}`, "unauthorized"));
      await flushMicrotasks(10);
    }
    await flushMicrotasks(20);

    expect(onMcpAuthError).toHaveBeenCalledTimes(MAX_MCP_AUTH_REFRESHES_PER_WINDOW);
    // A different server keeps its own budget.
    harness.pushEvent(assistantToolEvent("mcp__docs__search", "d1"));
    harness.pushEvent(errorResult("d1", "unauthorized"));
    await waitFor(() => onMcpAuthError.mock.calls.some((c) => c[0] === "docs"));
    session.close();
  });

  // A lifetime quota would strand a long-lived session forever: a token stored
  // without `expiresAt` is invisible to the proactive sweep, so this backstop
  // is the only thing that can renew it.
  it("allows refreshes again once the rate window has rolled over", async () => {
    let clock = 1_000_000;
    const onMcpAuthError = vi.fn<AuthRefresh>(async () => "refreshed");
    const { session, harness } = makeSession({ onMcpAuthError, now: () => clock });

    for (let i = 0; i < MAX_MCP_AUTH_REFRESHES_PER_WINDOW + 2; i++) {
      harness.pushEvent(assistantToolEvent("mcp__cloudflare-api__docs", `t${i}`));
      harness.pushEvent(errorResult(`t${i}`, "unauthorized"));
      await flushMicrotasks(10);
    }
    await flushMicrotasks(20);
    expect(onMcpAuthError).toHaveBeenCalledTimes(MAX_MCP_AUTH_REFRESHES_PER_WINDOW);

    // Hours later, the same session hits an expired token again.
    clock += MCP_AUTH_REFRESH_WINDOW_MS + 1;
    harness.pushEvent(assistantToolEvent("mcp__cloudflare-api__docs", "later"));
    harness.pushEvent(errorResult("later", "unauthorized"));
    await waitFor(() => onMcpAuthError.mock.calls.length === MAX_MCP_AUTH_REFRESHES_PER_WINDOW + 1);

    expect(onMcpAuthError).toHaveBeenCalledTimes(MAX_MCP_AUTH_REFRESHES_PER_WINDOW + 1);
    session.close();
  });

  it("does not ask twice while a refresh is still in flight", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const onMcpAuthError = vi.fn<AuthRefresh>(async () => { await gate; return "refreshed"; });
    const { session, harness } = makeSession({ onMcpAuthError });

    harness.pushEvent(assistantToolEvent("mcp__cloudflare-api__docs", "t1"));
    harness.pushEvent(errorResult("t1", "HTTP 401 Unauthorized"));
    await waitFor(() => onMcpAuthError.mock.calls.length === 1);
    harness.pushEvent(assistantToolEvent("mcp__cloudflare-api__docs", "t2"));
    harness.pushEvent(errorResult("t2", "HTTP 401 Unauthorized"));
    await flushMicrotasks(20);

    expect(onMcpAuthError).toHaveBeenCalledTimes(1);
    release();
    session.close();
  });

  it("ignores tool failures that are not MCP authorization errors", async () => {
    const onMcpAuthError = vi.fn();
    const { session, harness } = makeSession({ onMcpAuthError });

    harness.pushEvent(assistantToolEvent("mcp__cloudflare-api__docs", "t1"));
    harness.pushEvent(errorResult("t1", "zone not found"));
    harness.pushEvent(assistantToolEvent("Bash", "t2"));
    harness.pushEvent(errorResult("t2", "401 Unauthorized"));
    harness.pushEvent(assistantToolEvent("mcp__cloudflare-api__docs", "t3"));
    harness.pushEvent(toolResultEvent("t3", "401 Unauthorized"));
    await flushMicrotasks(20);

    expect(onMcpAuthError).not.toHaveBeenCalled();
    session.close();
  });
});

describe("LiveSession runtime MCP management", () => {
  it("delegates the complete server map to a capable live query", async () => {
    const { session } = makeSession();
    const servers = {
      docs: { type: "http" as const, url: "https://docs.example/mcp" },
      internal: { type: "sdk" as const, name: "internal", instance: {} as never },
    };

    await expect(session.tooling.setMcpServers(servers)).resolves.toEqual({
      added: ["docs", "internal"],
      removed: [],
      errors: {},
    });
    expect(mcpRuntime.calls).toEqual([servers]);
    session.close();
  });

  it("returns null when an older live query lacks setMcpServers", async () => {
    mcpRuntime.available = false;
    const { session } = makeSession();

    await expect(session.tooling.setMcpServers({})).resolves.toBeNull();
    expect(mcpRuntime.calls).toHaveLength(0);
    session.close();
  });
});

describe("LiveSession timeouts", () => {
  it("uses a configured inactivity timeout", async () => {
    vi.useFakeTimers();
    const { session, harness } = makeSession({ timeoutMs: 250 });

    const p = session.send({ text: "short timeout" });
    const rejected = expect(p).rejects.toThrow("Query timed out after 250ms");
    await flushMicrotasks();
    expect(harness.inputs).toEqual(["short timeout"]);

    await vi.advanceTimersByTimeAsync(249);
    expect(session.isAlive()).toBe(true);
    expect(session.isBusy()).toBe(true);

    await vi.advanceTimersByTimeAsync(1);
    await rejected;

    expect(session.isAlive()).toBe(false);
    expect(session.isBusy()).toBe(false);
  });

  it("closes the live session when a send times out", async () => {
    vi.useFakeTimers();
    const { session, harness } = makeSession();

    const p = session.send({ text: "slow" });
    const rejected = expect(p).rejects.toThrow("Query timed out after 10 minutes");
    await flushMicrotasks();
    expect(harness.inputs).toEqual(["slow"]);

    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    await rejected;

    expect(session.isAlive()).toBe(false);
    expect(session.isBusy()).toBe(false);
    await expect(session.send({ text: "next" })).rejects.toThrow("Session is closed");
    expect(harness.inputs).toEqual(["slow"]);
  });

  it("resets the timeout when SDK activity arrives during a long send", async () => {
    vi.useFakeTimers();
    const { session, harness } = makeSession();

    const p = session.send({ text: "research" });
    await flushMicrotasks();
    expect(harness.inputs).toEqual(["research"]);

    await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 2000);
    harness.pushEvent(assistantToolEvent("WebSearch", "tool-1", { query: "long research" }));
    await flushMicrotasks(20);
    expect(vi.mocked(log.info)).toHaveBeenCalledWith({ tool: "WebSearch" }, "WebSearch: long research");
    await vi.advanceTimersByTimeAsync(1000);

    expect(session.isAlive()).toBe(true);
    expect(session.isBusy()).toBe(true);
    await flushMicrotasks(20);

    await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 2000);
    harness.pushEvent(toolResultEvent("tool-1", "done"));
    await flushMicrotasks(20);
    expect(vi.mocked(log.info)).toHaveBeenCalledWith(
      { tool: "WebSearch" },
      "WebSearch result: done",
    );
    await vi.advanceTimersByTimeAsync(1000);

    expect(session.isAlive()).toBe(true);
    expect(session.isBusy()).toBe(true);

    harness.pushEvent(assistantEvent("done"));
    harness.pushEvent(resultEvent());
    await expect(p).resolves.toBe("done");
    expect(session.isBusy()).toBe(false);
  });

  it("counts a tool's progress frames as activity only while the call is younger than the window", async () => {
    vi.useFakeTimers();
    const { session, harness } = makeSession({ timeoutMs: 1000 });
    const p = session.send({ text: "call a server that hangs" });
    const rejected = expect(p).rejects.toThrow("Query timed out after 1 second");
    await flushMicrotasks();
    const progress = (elapsedSeconds: number) => harness.pushEvent({
      type: "tool_progress", tool_use_id: "t1", tool_name: "mcp__slow__call", parent_tool_use_id: null, elapsed_time_seconds: elapsedSeconds, heartbeat: true,
    });
    // Young: each frame keeps the turn going.
    await vi.advanceTimersByTimeAsync(900);
    progress(0.9);
    await flushMicrotasks(20);
    await vi.advanceTimersByTimeAsync(900);
    expect(session.isAlive()).toBe(true);
    // A full window old: the frames go on, the clock does not reset.
    progress(1.8);
    await flushMicrotasks(20);
    await vi.advanceTimersByTimeAsync(50);
    progress(1.85);
    await flushMicrotasks(20);
    await vi.advanceTimersByTimeAsync(50);
    await rejected;
    expect(session.isAlive()).toBe(false);
  });

  it("closes the live session when a promoted steered turn goes inactive", async () => {
    vi.useFakeTimers();
    const { session, harness } = makeSession();

    const p1 = session.send({ text: "first" });
    await flushMicrotasks();
    expect(harness.inputs).toEqual(["first"]);

    const p2 = session.steer({ text: "second" });
    const p2Rejected = expect(p2).rejects.toThrow("Query timed out after 10 minutes");
    await flushMicrotasks();
    expect(harness.inputs).toEqual(["first", "second"]);

    await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 1);
    harness.pushEvent(assistantEvent("reply one"));
    harness.pushEvent(resultEvent());
    await expect(p1).resolves.toBe("reply one");
    expect(session.isBusy()).toBe(true);

    await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 1);
    expect(session.isAlive()).toBe(true);

    await vi.advanceTimersByTimeAsync(1);
    await p2Rejected;

    expect(session.isAlive()).toBe(false);
    expect(session.isBusy()).toBe(false);
    await expect(session.send({ text: "third" })).rejects.toThrow("Session is closed");
    expect(harness.inputs).toEqual(["first", "second"]);
  });
});

describe("LiveSession steering", () => {
  it("merges a steered message into the in-flight turn when the CLI echoes it", async () => {
    const { session, harness } = makeSession();

    const p1 = session.send({ text: "first" });
    await waitFor(() => harness.inputs.length === 1);

    const p2 = session.steer({ text: "second" });
    await waitFor(() => harness.inputs.length === 2);
    expect(session.isBusy()).toBe(true);

    harness.pushEvent(assistantEvent("part one"));
    harness.pushEvent(userEcho("second"));
    harness.pushEvent(assistantEvent("part two"));
    harness.pushEvent(resultEvent());

    await expect(p1).resolves.toBe("part one\npart two");
    await expect(p2).resolves.toBe(STEER_MERGED);
    expect(session.isBusy()).toBe(false);
    // Plain sends carry no priority; steered messages are explicit "next".
    expect(harness.priorities[0]).toBeUndefined();
    expect(harness.priorities[1]).toBe("next");
  });

  it("a steered message that joins hands the turn its voice-in flag (the latest message decides)", async () => {
    const { session, harness } = makeSession();
    const typed = { turnId: "t1", channel: "telegram", voice: false };
    const p1 = session.send({ text: "typed", replyContext: typed });
    await waitFor(() => harness.inputs.length === 1);
    const p2 = session.steer({ text: "spoken", join: { replyContext: { turnId: "t2", channel: "telegram", voice: true } } });
    await waitFor(() => harness.inputs.length === 2);
    harness.pushEvent(userEcho("spoken"));
    await waitFor(() => typed.voice === true);
    const p3 = session.steer({ text: "typed again", join: { replyContext: { turnId: "t3", channel: "telegram", voice: false } } });
    await waitFor(() => harness.inputs.length === 3);
    harness.pushEvent(userEcho("typed again"));
    await waitFor(() => typed.voice === false);
    harness.pushEvent(assistantEvent("answer"));
    harness.pushEvent(resultEvent());
    await expect(p1).resolves.toBe("answer");
    await expect(p2).resolves.toBe(STEER_MERGED);
    await expect(p3).resolves.toBe(STEER_MERGED);
  });

  /**
   * A user message steered into a turn whose OWN output is suppressed
   * (heartbeat, LCM rollup, context nudge) is answered in that turn's reply
   * text — which the host drops before it reaches the chat ("Cron output
   * suppressed from chat delivery"). The model has to be told, on the message
   * itself, that send_message is the only way to answer it.
   */
  it("tells a steered message it landed in a silent turn", async () => {
    const { session, harness } = makeSession();

    const p1 = session.send({ text: "heartbeat", silentDelivery: true });
    await waitFor(() => harness.inputs.length === 1);

    const p2 = session.steer({ text: "what's on my calendar?" });
    await waitFor(() => harness.inputs.length === 2);

    expect(harness.inputs[1]).toBe(
      "what's on my calendar?\n[harness: this message arrived during a silent turn — "
      + "your reply text will NOT be delivered, whatever the notes above say about plain text. Answer it with send_message "
      + "(target: test:session, mode: direct).]",
    );

    // The CLI echoes back what it received — note included — so merge
    // detection still recognises it.
    harness.pushEvent(userEcho(harness.inputs[1]));
    harness.pushEvent(assistantEvent("done"));
    harness.pushEvent(resultEvent());
    await expect(p1).resolves.toBe("done");
    await expect(p2).resolves.toBe(STEER_MERGED);
  });

  it("leaves a steered message alone when the in-flight turn does deliver", async () => {
    const { session, harness } = makeSession();

    // No silentDelivery: an ordinary user (or plain cron) turn ships its
    // reply text, so the steered question is answered in the chat.
    const p1 = session.send({ text: "first" });
    await waitFor(() => harness.inputs.length === 1);

    const p2 = session.steer({ text: "what's on my calendar?" });
    await waitFor(() => harness.inputs.length === 2);

    expect(harness.inputs[1]).toBe("what's on my calendar?");
    expect(harness.inputs[1]).not.toContain("[harness:");

    harness.pushEvent(userEcho("what's on my calendar?"));
    harness.pushEvent(assistantEvent("nothing until 3pm"));
    harness.pushEvent(resultEvent());
    await expect(p1).resolves.toBe("nothing until 3pm");
    await expect(p2).resolves.toBe(STEER_MERGED);
  });

  describe("onModelHolds", () => {
    const setup = () => {
      const { session, harness } = makeSession();
      const seen: string[] = [];
      const join = (name: string) => ({ onModelHolds: (holds: boolean) => { seen.push(`${name} ${holds ? "held" : "over"}`); }, join: { onPromptHandedOff: () => { seen.push(`${name} taken`); } } });
      const echo = (text: string, at: number) => ({ ...userEcho(text), uuid: harness.uuids[at] });
      return { session, harness, seen, join, echo };
    };

    it("a steered message is held once its own uuid is echoed, not when it is handed off, and until the run it joined ends", async () => {
      const { session, harness, seen, join, echo } = setup();
      // Idle: a turn of its own, held as it is handed off.
      const turns = [session.steer({ text: "first", ...join("own") })];
      await waitFor(() => harness.inputs.length === 1);
      expect(seen).toEqual(["own held", "own taken"]);
      // Two people write the same words; the text says nothing of whose was read.
      turns.push(session.steer({ text: "ok", ...join("a") }), session.steer({ text: "ok", ...join("b") }));
      await waitFor(() => harness.inputs.length === 3);
      harness.pushEvent(userEcho("ok"));
      harness.pushEvent(echo("ok", 2));
      await waitFor(() => seen.includes("b held"));
      expect(seen.slice(2)).toEqual(["a taken", "b taken", "b held"]);
      // One that missed the turn runs next, and is held once that turn echoes it.
      turns.push(session.steer({ text: "late", ...join("late") }));
      await waitFor(() => harness.inputs.length === 4);
      harness.pushEvent(assistantEvent("one"));
      harness.pushEvent(resultEvent());
      await expect(turns[0]).resolves.toBe("one");
      expect(seen.slice(5)).toEqual(["late taken", "own over", "b over"]);
      harness.pushEvent(echo("late", 3));
      await waitFor(() => seen.includes("late held"));
      harness.pushEvent(assistantEvent("two"));
      harness.pushEvent(resultEvent());
      await Promise.all(turns);
      expect(seen.at(-1)).toBe("late over");
      // Never confirmed, and settled: a later echo of it says nothing.
      harness.pushEvent(echo("ok", 1));
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(seen).not.toContain("a held");
    });

    it("says whether the run began with the message: a turn of its own and a steer that missed the turn, not one steered into a run", async () => {
      const { session, harness, echo } = setup();
      const seen: string[] = [];
      const tell = (name: string) => ({ onModelHolds: (holds: boolean, startedRun: boolean) => { if (holds) seen.push(`${name} ${startedRun ? "started" : "joined"}`); } });
      // Nobody is told of the first: a scheduled job's.
      const turns = [session.send({ text: "job" })];
      await waitFor(() => harness.inputs.length === 1);
      turns.push(session.steer({ text: "in", ...tell("in") }));
      await waitFor(() => harness.inputs.length === 2);
      harness.pushEvent(echo("in", 1));
      await waitFor(() => seen.length === 1);
      turns.push(session.steer({ text: "late", ...tell("late") }), session.steer({ text: "later", ...tell("later") }));
      await waitFor(() => harness.inputs.length === 4);
      harness.pushEvent(assistantEvent("one"));
      harness.pushEvent(resultEvent());
      await turns[0];
      harness.pushEvent(echo("late", 2));
      harness.pushEvent(echo("later", 3));
      harness.pushEvent(assistantEvent("two"));
      harness.pushEvent(resultEvent());
      await Promise.all(turns);
      turns.push(session.send({ text: "own", ...tell("own") }));
      await waitFor(() => harness.inputs.length === 5);
      // Another run's result, then its own echo.
      harness.pushEvent({ ...resultEvent(), num_turns: 0, origin: { kind: "task-notification" } });
      harness.pushEvent(echo("own", 4));
      harness.pushEvent(assistantEvent("three"));
      harness.pushEvent(resultEvent());
      await Promise.all(turns);
      expect(seen).toEqual(["in joined", "late started", "later joined", "own started", "own started"]);
    });

    it("a message handed off while the CLI runs a turn of its own did not start that one", () => {
      const holds = new ModelHolds();
      const seen: boolean[][] = [];
      holds.observe({ type: "assistant", parent_tool_use_id: null });
      holds.handedOff("u1", (...said) => { seen.push(said); });
      holds.observe({ type: "result" });
      holds.observe({ type: "assistant", parent_tool_use_id: null });
      holds.observe({ type: "user", isReplay: true, uuid: "u1" });
      expect(seen).toEqual([[true, false], [false, false], [true, true]]);
      // A subagent's events are no run of the session's.
      holds.observe({ type: "result" });
      holds.observe({ type: "assistant", parent_tool_use_id: "toolu_1" });
      holds.handedOff("u2", (...said) => { seen.push(said); });
      expect(seen.at(-1)).toEqual([true, true]);
      // A session that failed runs nothing.
      holds.endAll();
      holds.handedOff("u3", (...said) => { seen.push(said); });
      expect(seen.slice(-2)).toEqual([[false, false], [true, true]]);
    });

    it("is over as the result arrives, though a block of the reply is still being delivered", async () => {
      const { session, harness, seen, join } = setup();
      let deliver!: () => void;
      const done = session.send({ text: "first", ...join("own"), onBlock: () => new Promise<void>((resolve) => { deliver = resolve; }) });
      await waitFor(() => harness.inputs.length === 1);
      harness.pushEvent(assistantEvent("one"));
      await waitFor(() => deliver !== undefined);
      expect(seen).toEqual(["own held"]);
      harness.pushEvent(resultEvent());
      await waitFor(() => seen.includes("own over"));
      deliver();
      await expect(done).resolves.toBe("one");
      expect(seen).toEqual(["own held", "own over"]);
    });

    it.each<[string, (h: ReturnType<typeof setup>) => void]>([
      ["an error result", ({ harness }) => harness.pushEvent({ ...resultEvent(), subtype: "error_during_execution", is_error: true, errors: ["boom"] })],
      ["a crash", ({ harness }) => harness.fail(new Error("boom"))],
      ["an interrupt", ({ session }) => session.interrupt(new Error("stopped"))],
      ["a close", ({ session }) => session.close()],
    ])("is over after %s", async (_name, end) => {
      const h = setup();
      const done = h.session.send({ text: "first", ...h.join("own") }).catch(() => "failed");
      await waitFor(() => h.harness.inputs.length === 1);
      end(h);
      await expect(done).resolves.toBe("failed");
      expect(h.seen).toEqual(["own held", "own over"]);
    });

    it("is over after a timeout", async () => {
      const seen: boolean[] = [];
      const { session, harness } = makeSession({ timeoutMs: 20 });
      const done = session.send({ text: "first", onModelHolds: (holds) => { seen.push(holds); } }).catch(() => "failed");
      await waitFor(() => harness.inputs.length === 1);
      await expect(done).resolves.toBe("failed");
      expect(seen).toEqual([true, false]);
    });

    it.each<[string, Record<string, unknown>]>([
      ["a task notification's", { num_turns: 0, origin: { kind: "task-notification" } }],
      ["an empty one", { num_turns: 0, result: "" }],
    ])("a result that may be another run's ends it all the same, until its own echo: %s", async (_name, over) => {
      const { session, harness, seen, join, echo } = setup();
      const done = session.send({ text: "first", ...join("own") });
      await waitFor(() => harness.inputs.length === 1);
      harness.pushEvent({ ...resultEvent(), ...over });
      await waitFor(() => seen.includes("own over"));
      expect(session.isBusy()).toBe(true);
      harness.pushEvent(echo("first", 0));
      await waitFor(() => seen.length === 3);
      expect(seen).toEqual(["own held", "own over", "own held"]);
      harness.pushEvent(assistantEvent("one"));
      harness.pushEvent(resultEvent());
      await expect(done).resolves.toBe("one");
      expect(seen.slice(3)).toEqual(["own over"]);
      // Echoed once: a second says nothing.
      harness.pushEvent(echo("first", 0));
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(seen).toHaveLength(4);
    });

    it("a steer assumed to be in the promoted turn, which the CLI runs after it, is never held", async () => {
      const { session, harness, seen, join, echo } = setup();
      const turns = [session.send({ text: "first", ...join("own") })];
      await waitFor(() => harness.inputs.length === 1);
      turns.push(session.steer({ text: "a", ...join("a") }));
      await waitFor(() => harness.inputs.length === 2);
      harness.pushEvent(assistantEvent("one"));
      harness.pushEvent(resultEvent());
      await turns[0];
      // "a" runs now, and has not been echoed yet.
      turns.push(session.steer({ text: "b", ...join("b") }));
      await waitFor(() => harness.inputs.length === 3);
      harness.pushEvent(echo("a", 1));
      harness.pushEvent(assistantEvent("two"));
      harness.pushEvent(resultEvent());
      await expect(Promise.all(turns)).resolves.toEqual(["one", "two", STEER_MERGED]);
      harness.pushEvent(echo("b", 2));
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(seen.filter((line) => !line.endsWith("taken"))).toEqual(["own held", "own over", "a held", "a over"]);
    });

    it("a result that cannot be read ends it as well, and no echo brings it back", async () => {
      const { session, harness, seen, join, echo } = setup();
      const turns = [session.send({ text: "first", ...join("own") })];
      await waitFor(() => harness.inputs.length === 1);
      turns.push(session.steer({ text: "a", ...join("a") }));
      await waitFor(() => harness.inputs.length === 2);
      let reads = 0;
      // Throws as it arrives, and reads well once the event loop gets to it.
      harness.pushEvent(Object.defineProperty({ ...resultEvent() }, "parent_tool_use_id", { get: () => { if (reads++ === 0) throw new Error("unreadable"); return null; } }));
      await waitFor(() => seen.includes("own over"));
      harness.pushEvent(echo("a", 1));
      harness.pushEvent(assistantEvent("two"));
      harness.pushEvent(resultEvent());
      await Promise.all(turns);
      expect(seen.filter((line) => !line.endsWith("taken"))).toEqual(["own held", "own over"]);
    });

    it("a message that settled with no echo is not held by a late one", async () => {
      const { session, harness, seen, join, echo } = setup();
      const done = session.send({ text: "first", ...join("own") });
      await waitFor(() => harness.inputs.length === 1);
      harness.pushEvent(assistantEvent("one"));
      harness.pushEvent(resultEvent());
      await done;
      harness.pushEvent(echo("first", 0));
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(seen).toEqual(["own held", "own over"]);
    });
  });

  it("ignores non-replay user events for merge detection", async () => {
    const { session, harness } = makeSession();

    const p1 = session.send({ text: "first" });
    await waitFor(() => harness.inputs.length === 1);
    const p2 = session.steer({ text: "second" });
    await waitFor(() => harness.inputs.length === 2);

    // Same text but not an isReplay event — must not count as merged.
    harness.pushEvent(nonReplayUserEvent("second"));
    harness.pushEvent(assistantEvent("reply one"));
    harness.pushEvent(resultEvent());
    await expect(p1).resolves.toBe("reply one");

    // The steer spills to its own follow-up turn instead.
    expect(session.isBusy()).toBe(true);
    harness.pushEvent(assistantEvent("reply two"));
    harness.pushEvent(resultEvent());
    await expect(p2).resolves.toBe("reply two");
  });

  it("resolves doubly-spilled steers in order across separate follow-up turns", async () => {
    const { session, harness } = makeSession();

    const p1 = session.send({ text: "first" });
    await waitFor(() => harness.inputs.length === 1);
    const p2 = session.steer({ text: "second" });
    const p3 = session.steer({ text: "third" });
    await waitFor(() => harness.inputs.length === 3);

    harness.pushEvent(assistantEvent("reply one"));
    harness.pushEvent(resultEvent());
    await expect(p1).resolves.toBe("reply one");

    // No echoes — the CLI ran each spilled steer as its own turn. The
    // second steer must NOT be mis-resolved as merged into the first
    // follow-up turn.
    harness.pushEvent(assistantEvent("reply two"));
    harness.pushEvent(resultEvent());
    await expect(p2).resolves.toBe("reply two");
    expect(session.isBusy()).toBe(true);

    harness.pushEvent(assistantEvent("reply three"));
    harness.pushEvent(resultEvent());
    await expect(p3).resolves.toBe("reply three");
    expect(session.isBusy()).toBe(false);
  });

  it("folds remaining steers into the promoted turn when its batch echo arrives", async () => {
    const { session, harness } = makeSession();

    const p1 = session.send({ text: "first" });
    await waitFor(() => harness.inputs.length === 1);
    const p2 = session.steer({ text: "second" });
    const p3 = session.steer({ text: "third" });
    await waitFor(() => harness.inputs.length === 3);

    harness.pushEvent(assistantEvent("reply one"));
    harness.pushEvent(resultEvent());
    await expect(p1).resolves.toBe("reply one");

    // Turn 2 starts with the CLI batching the queued steers into one turn;
    // the batch echo includes the promoted steer's own text.
    harness.pushEvent(userEcho("second"));
    harness.pushEvent(assistantEvent("reply two+three"));
    harness.pushEvent(resultEvent());
    await expect(p2).resolves.toBe("reply two+three");
    await expect(p3).resolves.toBe(STEER_MERGED);
    expect(session.isBusy()).toBe(false);
  });

  it("tells a steer joined by its own echo from one only assumed batched behind a promoted steer", async () => {
    const { session, harness } = makeSession();
    const joins: Array<[string, boolean]> = [];
    const join = (name: string) => ({ join: { onJoined: (_parent: unknown, echoed: boolean) => { joins.push([name, echoed]); return false; } } });

    const p1 = session.send({ text: "first" });
    await waitFor(() => harness.inputs.length === 1);
    const p2 = session.steer({ text: "second", ...join("second") });
    await waitFor(() => harness.inputs.length === 2);
    // Its own text echoed mid-turn: seen.
    harness.pushEvent(userEcho("second"));
    const p3 = session.steer({ text: "third", ...join("third") });
    const p4 = session.steer({ text: "fourth", ...join("fourth") });
    await waitFor(() => harness.inputs.length === 4);
    harness.pushEvent(assistantEvent("reply one"));
    harness.pushEvent(resultEvent());
    await expect(p1).resolves.toBe("reply one");
    await expect(p2).resolves.toBe(STEER_MERGED);
    // "third" is promoted; its echo folds "fourth" in by assumption only.
    harness.pushEvent(userEcho("third"));
    harness.pushEvent(assistantEvent("reply three+four"));
    harness.pushEvent(resultEvent());
    await expect(p3).resolves.toBe("reply three+four");
    await expect(p4).resolves.toBe(STEER_MERGED);
    expect(joins).toEqual([["second", true], ["fourth", false]]);
  });

  it("runs a steered message as its own follow-up turn when it misses the in-flight turn", async () => {
    const { session, harness } = makeSession();

    const p1 = session.send({ text: "first" });
    await waitFor(() => harness.inputs.length === 1);

    const p2 = session.steer({ text: "second" });
    await waitFor(() => harness.inputs.length === 2);

    // Turn 1 ends without the steered message being echoed → it spilled to
    // the CLI's queue and becomes the next turn, owned by the steered request.
    harness.pushEvent(assistantEvent("reply one"));
    harness.pushEvent(resultEvent());
    await expect(p1).resolves.toBe("reply one");
    expect(session.isBusy()).toBe(true);

    harness.pushEvent(assistantEvent("reply two"));
    harness.pushEvent(resultEvent());
    await expect(p2).resolves.toBe("reply two");
    expect(session.isBusy()).toBe(false);
  });

  it("send() waits for a promoted steered turn to finish before dispatching", async () => {
    const { session, harness } = makeSession();

    const p1 = session.send({ text: "first" });
    await waitFor(() => harness.inputs.length === 1);
    const p2 = session.steer({ text: "second" });
    await waitFor(() => harness.inputs.length === 2);

    // End turn 1 — the steered request is promoted to own the next turn.
    harness.pushEvent(assistantEvent("reply one"));
    harness.pushEvent(resultEvent());
    await expect(p1).resolves.toBe("reply one");

    // A queued send() must not stomp the promoted turn.
    const p3 = session.send({ text: "third" });
    await new Promise((r) => setTimeout(r, 20));
    expect(harness.inputs.length).toBe(2);

    harness.pushEvent(assistantEvent("reply two"));
    harness.pushEvent(resultEvent());
    await expect(p2).resolves.toBe("reply two");

    await waitFor(() => harness.inputs.length === 3);
    harness.pushEvent(assistantEvent("reply three"));
    harness.pushEvent(resultEvent());
    await expect(p3).resolves.toBe("reply three");
  });

  it("steer() on an idle session behaves like send()", async () => {
    const { session, harness } = makeSession();

    const p = session.steer({ text: "solo" });
    await waitFor(() => harness.inputs.length === 1);
    expect(session.isBusy()).toBe(true);

    harness.pushEvent(assistantEvent("hi"));
    harness.pushEvent(resultEvent());
    await expect(p).resolves.toBe("hi");
    expect(session.isBusy()).toBe(false);
  });

  it("a stream failure rejects the owner and all steered requests", async () => {
    const { session, harness } = makeSession();

    const p1 = session.send({ text: "first" });
    await waitFor(() => harness.inputs.length === 1);
    const p2 = session.steer({ text: "second" });
    await waitFor(() => harness.inputs.length === 2);

    harness.fail(new Error("boom"));

    await expect(p1).rejects.toThrow("boom");
    await expect(p2).rejects.toThrow("boom");
    await waitFor(() => !session.isAlive());
  });

  it("multiple steered messages can merge and spill independently", async () => {
    const { session, harness } = makeSession();

    const p1 = session.send({ text: "first" });
    await waitFor(() => harness.inputs.length === 1);
    const p2 = session.steer({ text: "second" });
    const p3 = session.steer({ text: "third" });
    await waitFor(() => harness.inputs.length === 3);

    // "second" merges into turn 1; "third" misses it and spills.
    harness.pushEvent(userEcho("second"));
    harness.pushEvent(assistantEvent("reply one+two"));
    harness.pushEvent(resultEvent());
    await expect(p1).resolves.toBe("reply one+two");
    await expect(p2).resolves.toBe(STEER_MERGED);
    expect(session.isBusy()).toBe(true);

    harness.pushEvent(assistantEvent("reply three"));
    harness.pushEvent(resultEvent());
    await expect(p3).resolves.toBe("reply three");
    expect(session.isBusy()).toBe(false);
  });
});

// Subagent events carry parent_tool_use_id. Their narration must never reach
// the channel callbacks or the resolved response — only the main agent's own
// blocks are deliverable.
const subagentAssistantEvent = (text: string) => ({
  type: "assistant",
  parent_tool_use_id: "toolu_parent",
  message: { content: [textBlock(text)] },
});

describe("LiveSession subagent events", () => {
  it("keeps subagent narration out of the response", async () => {
    const { session, harness } = makeSession();

    const p = session.send({ text: "first" });
    await waitFor(() => harness.inputs.length === 1);

    harness.pushEvent(subagentAssistantEvent("inner monologue"));
    harness.pushEvent(assistantEvent("real reply"));
    harness.pushEvent(resultEvent());

    await expect(p).resolves.toBe("real reply");
  });

  it("keeps a subagent's thinking out of the response even when showThinking is on", async () => {
    const { session, harness } = makeSession({ showThinking: true });

    const p = session.send({ text: "first" });
    await waitFor(() => harness.inputs.length === 1);

    harness.pushEvent({
      type: "assistant",
      parent_tool_use_id: "toolu_parent",
      message: { content: [thinkingBlock("subagent reasoning")] },
    });
    harness.pushEvent(assistantEvent("real reply"));
    harness.pushEvent(resultEvent());

    await expect(p).resolves.toBe("real reply");
  });

  it("ignores subagent replay echoes for steer merge detection", async () => {
    const { session, harness } = makeSession();

    const p1 = session.send({ text: "first" });
    await waitFor(() => harness.inputs.length === 1);
    const p2 = session.steer({ text: "second" });
    await waitFor(() => harness.inputs.length === 2);

    // Same text, replay-flagged, but from inside a subagent — must not merge.
    harness.pushEvent({
      type: "user",
      isReplay: true,
      parent_tool_use_id: "toolu_parent",
      message: { content: [textBlock("second")] },
    });
    harness.pushEvent(assistantEvent("reply one"));
    harness.pushEvent(resultEvent());
    await expect(p1).resolves.toBe("reply one");

    // The steer spills to its own follow-up turn instead of resolving merged.
    expect(session.isBusy()).toBe(true);
    harness.pushEvent(assistantEvent("reply two"));
    harness.pushEvent(resultEvent());
    await expect(p2).resolves.toBe("reply two");
  });
});

// Thinking blocks: delivery is decided by SDK content-block TYPE, never by inspecting text.
// `text` blocks always ship, even when their text happens to look like
// thinking (`Thinking:`) or like tool debris (`count`). A `thinking` block with the
// flag OFF is dropped whatever its length, still never judged by its prose:
// empty is the signature-only residue of `display: "omitted"`, and non-empty
// under `omitted` is a summary of what the model wrote, not its words, so
// shipping it would put words in the model's mouth. With the flag ON,
// thinking is kept and marked.

describe("LiveSession thinking blocks", () => {
  it("drops an empty thinking block, keeping only the text block", async () => {
    const { session, harness } = makeSession();

    const p = session.send({ text: "hi" });
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent({
      type: "assistant",
      message: { content: [thinkingBlock(""), textBlock("Sure — here's X.")] },
    });
    harness.pushEvent(resultEvent());

    await expect(p).resolves.toBe("Sure — here's X.");
  });

  it("drops a non-empty thinking block from the response when showThinking is off — under `omitted` it is a summary", async () => {
    const { session, harness } = makeSession();

    const p = session.send({ text: "hi" });
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent({
      type: "assistant",
      message: { content: [thinkingBlock("the user probably wants X"), textBlock("Sure — here's X.")] },
    });
    harness.pushEvent(resultEvent());

    // Never delivered, so it must not be in the turn response the transcript
    // and the silence checks read either: only the text block is.
    await expect(p).resolves.toBe("Sure — here's X.");
  });

  it("includes thinking blocks, marked, when showThinking is on", async () => {
    const { session, harness } = makeSession({ showThinking: true });

    const p = session.send({ text: "hi" });
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent({
      type: "assistant",
      message: { content: [thinkingBlock("the user probably wants X"), textBlock("Sure — here's X.")] },
    });
    harness.pushEvent(resultEvent());

    await expect(p).resolves.toBe("💭 the user probably wants X\nSure — here's X.");
  });

  it("never truncates a text block that looks like thinking or tool debris", async () => {
    const { session, harness } = makeSession();

    const p = session.send({ text: "translate Zählung to English, one word" });
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent(assistantEvent("count"));
    harness.pushEvent(resultEvent());

    await expect(p).resolves.toBe("count");
  });

  it("skips redacted_thinking blocks even when showThinking is on", async () => {
    const { session, harness } = makeSession({ showThinking: true });

    const p = session.send({ text: "hi" });
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent({
      type: "assistant",
      message: { content: [{ type: "redacted_thinking", data: "opaque" }, textBlock("done")] },
    });
    harness.pushEvent(resultEvent());

    await expect(p).resolves.toBe("done");
  });
});

// The scaffold filter and the bare-NO_REPLY rule run on each block BEFORE the
// join (one block, one channel send). Applied to the joined string instead,
// the scaffold cut swallows every later block and the NO_REPLY drop only fires
// when the token is the whole turn.

describe("LiveSession per-block filtering", () => {
  const multiBlockTurn = async (blockTexts: string[]) => {
    const { session, harness } = makeSession();
    const p = session.send({ text: "go" });
    await waitFor(() => harness.inputs.length === 1);
    for (const text of blockTexts) harness.pushEvent(assistantEvent(text));
    harness.pushEvent(resultEvent());
    return p;
  };

  // A trailing NO_REPLY stays on the END of the response; stripTrailingNoReply
  // then silences the whole turn, narration included. Only a mid-turn
  // NO_REPLY block is dropped here.
  it.each([
    ["drops a mid-turn block whose trailing line is NO_REPLY, keeping the rest", ["A", "housekeeping\nNO_REPLY", "B"], "A\nB"],
    ["drops a mid-turn NO_REPLY block that also carried an attachment tag", ["A", "MEDIA:/tmp/x.png\nNO_REPLY", "B"], "A\nB"],
    ["keeps a trailing NO_REPLY so the delivery layer suppresses the turn", ["did the housekeeping", "NO_REPLY"], "did the housekeeping\nNO_REPLY"],
    ["cuts only the block that leaked scaffold", ["A", "leaked\n_end_of_dialog_\nUser: hi", "B"], "A\nleaked\nB"],
  ])("%s", async (_title, blocks, joined) => {
    await expect(multiBlockTurn(blocks)).resolves.toBe(joined);
  });

  it("warns once when any block leaked scaffold", async () => {
    vi.mocked(log.warn).mockClear();
    await multiBlockTurn(["A", "<system-reminder>note</system-reminder>", "B", "<system-reminder>again</system-reminder>"]);
    // Two blocks leaked; the turn still warns exactly once.
    expect(vi.mocked(log.warn).mock.calls.filter(([, msg]) => msg === "model scaffold leak filtered")).toHaveLength(1);
  });
});

describe("LiveSession close during an outstanding block delivery", () => {
  it("abandons the open block synchronously and rejects the turn without waiting out the delivery budget", async () => {
    // Shutdown's whole budget is a few seconds. A block whose send is parked
    // holds an open transcript slot (and every slot behind it), and the only
    // other thing that closes it is the 60s per-block delivery timeout — which
    // is also what keeps the event loop parked, so `consumeEvents` cannot end
    // and reject the turn either. Both have to happen inside close() itself.
    const { session, harness } = makeSession();
    const events: string[] = [];
    let releaseSend!: () => void;
    const parked = new Promise<void>((r) => { releaseSend = r; });

    const turn = session.send({
      text: "go",
      onBlock: async () => { events.push("send-parked"); await parked; events.push("send-late-completed"); },
      onBlockAbandoned: () => events.push("abandoned"),
    });
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent(assistantEvent("A"));
    await waitFor(() => events.includes("send-parked"));

    session.close();

    // Synchronous: the slot is closed before close() returns, not a microtask
    // or a minute later.
    expect(events).toEqual(["send-parked", "abandoned"]);
    await expect(turn).rejects.toThrow("Session is closed");

    // The parked send has no cancellation to be handed; it completes late and
    // must not be reported as this block's outcome a second time.
    releaseSend();
    await flushMicrotasks(10);
    expect(events).toEqual(["send-parked", "abandoned", "send-late-completed"]);
  });

  it("a sink whose onBlockAbandoned throws does not stop the close", async () => {
    const { session, harness } = makeSession();
    let parkedAt = false;
    const turn = session.send({
      text: "go",
      onBlock: () => { parkedAt = true; return new Promise<void>(() => {}); },
      onBlockAbandoned: () => { throw new Error("sink broke"); },
    });
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent(assistantEvent("A"));
    await waitFor(() => parkedAt);

    expect(() => session.close()).not.toThrow();
    await expect(turn).rejects.toThrow("Session is closed");
  });
});

// Turn-ending results that are NOT clean successes. The SDK yields these like
// any other result (nothing throws), so the handler has to read `subtype` /
// `is_error` itself, or each one resolves as an ordinary turn. The turn
// REJECTS with a typed SdkResultError so the failure travels the same path as
// any other turn error: TurnRunner's error policy decides what the chat sees,
// and cron records the run as failed.

describe("LiveSession error results", () => {
  const errorResult = (subtype: string, extra: Record<string, unknown> = {}) => ({
    ...resultEvent(),
    subtype,
    is_error: true,
    errors: [`${subtype} happened`],
    ...extra,
  });

  // No session sets maxTurns, so the CLI has no cap to hit. A result
  // that says it hit one anyway is an ordinary end of turn: what shipped
  // stands, nothing fails, and the session takes the next message.
  it("ends an error_max_turns turn like any other, with the blocks that did ship", async () => {
    const { session, harness } = makeSession();
    const blocks: string[] = [];
    const p = session.send({ text: "do a lot", onBlock: async (b) => { blocks.push(b); } });
    await waitFor(() => harness.inputs.length === 1);

    harness.pushEvent(assistantEvent("partial progress"));
    harness.pushEvent(errorResult("error_max_turns"));

    await expect(p).resolves.toBe("partial progress");
    expect(blocks).toEqual(["partial progress"]);
    expect(log.warn).not.toHaveBeenCalledWith(expect.anything(), "SDK turn ended on an error result");
    expect(session.lastResult).not.toBeNull();
    expect(session.isBusy()).toBe(false);
    expect(session.isAlive()).toBe(true);
  });

  it("still fails an error_max_turns turn that ended on an API error", async () => {
    const { session, harness } = makeSession();
    const p = session.send({ text: "do a lot" });
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent({ ...assistantEvent("API Error: 400 bad request"), error: "invalid_request" });
    harness.pushEvent(errorResult("error_max_turns"));
    await expect(p).rejects.toBeInstanceOf(SdkResultError);
  });

  // Every other error_* subtype is a failed turn too (the budget one names
  // its limit), and the session takes the next message as usual.
  it.each([
    ["error_max_budget_usd", "I hit the spending limit for this turn before finishing."],
    ["error_during_execution", /stopped early/],
    ["error_max_structured_output_retries", /stopped early/],
  ])("rejects a %s result as a failed turn, and the session stays usable", async (subtype, message) => {
    const { session, harness } = makeSession();
    const p = session.send({ text: "go" });
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent(errorResult(subtype));
    await expect(p).rejects.toThrow(message);

    const again = session.send({ text: "again" });
    await waitFor(() => harness.inputs.length === 2);
    harness.pushEvent(assistantEvent("fine now"));
    harness.pushEvent(resultEvent());
    await expect(again).resolves.toBe("fine now");
  });

  it("rejects a success result flagged is_error with the API error text, even after earlier blocks", async () => {
    const { session, harness } = makeSession();
    const blocks: string[] = [];
    const p = session.send({ text: "hi", onBlock: async (b) => { blocks.push(b); } });
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent(assistantEvent("working on it"));
    harness.pushEvent({ ...resultEvent(), is_error: true, result: "API Error: 429 rate limited" });

    await expect(p).rejects.toMatchObject({ subtype: "success", message: "API Error: 429 rate limited" });
    expect(blocks).toEqual(["working on it"]);
  });

  it("resolves merged steers and promotes pending ones after a failed turn", async () => {
    const { session, harness } = makeSession();
    const p1 = session.send({ text: "first" });
    await waitFor(() => harness.inputs.length === 1);
    const p2 = session.steer({ text: "second" });
    await waitFor(() => harness.inputs.length === 2);

    harness.pushEvent(userEcho("second"));
    harness.pushEvent(errorResult("error_during_execution"));

    await expect(p1).rejects.toBeInstanceOf(SdkResultError);
    await expect(p2).resolves.toBe(STEER_MERGED);
    expect(session.isBusy()).toBe(false);
  });

  it.each([
    ["an error result", () => [errorResult("error_during_execution")], undefined],
    ["an API error as its text", () => [assistantEvent("API Error: 529 overloaded"), resultEvent()], undefined],
    ["an error result on a turn that shows it", () => [errorResult("error_during_execution")], { turnId: "t", channel: "imessage", interactive: true }],
  ])("tells a merged steer that its turn failed: %s", async (_what, events, hostContext) => {
    const { session, harness } = makeSession();
    const host = session.send({ text: "first", silentDelivery: false, replyContext: hostContext }).catch(() => undefined);
    await waitFor(() => harness.inputs.length === 1);
    const replyContext: ReplyContext = { turnId: "s", channel: "imessage" };
    const steered = session.steer({ text: "second", join: { replyContext } });
    const another: ReplyContext = { turnId: "s2", channel: "imessage" };
    void session.steer({ text: "third", join: { replyContext: another } });
    await waitFor(() => harness.inputs.length === 3);

    harness.pushEvent(userEcho("second"));
    harness.pushEvent(userEcho("third"));
    for (const event of events()) harness.pushEvent(event);

    await host;
    await expect(steered).resolves.toBe(STEER_MERGED);
    expect(replyContext.joinedFailure).toMatchObject({ error: expect.any(Error), shown: hostContext !== undefined });
    expect(another.joinedFailure?.shown).toBe(true);
  });

  it("leaves a clean success result untouched", async () => {
    const { session, harness } = makeSession();
    const p = session.send({ text: "hi" });
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent(assistantEvent("fine"));
    harness.pushEvent({ ...resultEvent(), is_error: false });
    await expect(p).resolves.toBe("fine");
    expect(log.warn).not.toHaveBeenCalledWith(expect.anything(), "SDK turn ended on an error result");
  });
});

describe("LiveSession token accounting", () => {
  const modelUsage = (n: number) => ({
    "claude-x": { inputTokens: 10 * n, outputTokens: 5 * n, cacheReadInputTokens: 100 * n, cacheCreationInputTokens: n },
    "claude-sub": { inputTokens: 1000 * n, outputTokens: 500 * n, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
  });

  it("differences cumulative modelUsage per turn across every model, not the main-loop-only usage", async () => {
    const { session, harness } = makeSession();

    const p1 = session.send({ text: "one" });
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent({ ...resultEvent(), usage: { input_tokens: 10, output_tokens: 5 }, modelUsage: modelUsage(1) });
    await p1;
    expect(session.lastResult).toMatchObject({ inputTokens: 1010, outputTokens: 505, cacheReadTokens: 100, cacheCreationTokens: 1 });

    const p2 = session.send({ text: "two" });
    await waitFor(() => harness.inputs.length === 2);
    harness.pushEvent({ ...resultEvent(), usage: { input_tokens: 10, output_tokens: 5 }, modelUsage: modelUsage(3) });
    await p2;
    // Cumulative 3× minus the 1× already recorded.
    expect(session.lastResult).toMatchObject({ inputTokens: 2020, outputTokens: 1010, cacheReadTokens: 200, cacheCreationTokens: 2 });
  });

  it("never records a negative turn cost when the cumulative total resets", async () => {
    const { session, harness } = makeSession();

    const p1 = session.send({ text: "one" });
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent({ ...resultEvent(), total_cost_usd: 0.5 });
    await p1;
    expect(session.lastResult?.costUsd).toBeCloseTo(0.5);

    // A crash result carries zeroed totals; a /clear restarts the running sum.
    const p2 = session.send({ text: "two" });
    await waitFor(() => harness.inputs.length === 2);
    harness.pushEvent({ ...resultEvent(), total_cost_usd: 0.1 });
    await p2;
    expect(session.lastResult?.costUsd).toBeCloseTo(0.1);
  });

  // Totals of modelUsage(n) summed across both models.
  const tokensAt = (n: number) => ({ input: 1010 * n, output: 505 * n, cacheRead: 100 * n, cacheCreated: n });

  async function runTurn(
    session: InstanceType<typeof LiveSession>,
    harness: Harness,
    n: number,
    result: Record<string, unknown>,
  ) {
    const p = session.send({ text: `turn ${n}` });
    await waitFor(() => harness.inputs.length === n);
    harness.pushEvent({ ...resultEvent(), ...result });
    await p;
    return session.lastResult!;
  }

  describe("resumed sessions (SDK totals carry the transcript's earlier turns)", () => {
    it("differences the first result against the persisted baseline, not zero", async () => {
      const { session, harness } = makeSession({
        resumeFrom: {
          sdkSessionId: "sid-1",
          baseline: { sdkSessionId: "sid-1", totalCostUsd: 275.47, tokens: tokensAt(50) },
        },
      });

      // The carried total is exactly what we last recorded: this turn (e.g.
      // a crash-free restart and a turn that cost nothing new) is ~0.
      const r1 = await runTurn(session, harness, 1, { total_cost_usd: 275.47, modelUsage: modelUsage(50) });
      expect(r1.costUsd).toBeCloseTo(0, 10);
      expect(r1).toMatchObject({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 });

      const r2 = await runTurn(session, harness, 2, { total_cost_usd: 276.0, modelUsage: modelUsage(51) });
      expect(r2.costUsd).toBeCloseTo(0.53, 10);
      expect(r2).toMatchObject({ inputTokens: 1010, outputTokens: 505, cacheReadTokens: 100, cacheCreationTokens: 1 });
      expect(r2.usageBaseline).toEqual({ sdkSessionId: "sid-1", totalCostUsd: 276.0, tokens: tokensAt(51), models: expect.any(Object) });
    });

    it("does not charge the carried total when there is no baseline yet", async () => {
      const { session, harness } = makeSession({ resumeFrom: { sdkSessionId: "sid-1" } });

      const r1 = await runTurn(session, harness, 1, {
        total_cost_usd: 275.47,
        modelUsage: modelUsage(50),
        usage: { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 2 },
      });
      // Cost unknown for this one turn: 0, not the session's lifetime.
      // Tokens from `usage`, which the SDK reports per turn.
      expect(r1.costUsd).toBe(0);
      expect(r1).toMatchObject({ inputTokens: 7, outputTokens: 3, cacheReadTokens: 2, cacheCreationTokens: 0 });
      // ... and that first result becomes the baseline.
      expect(r1.usageBaseline).toEqual({ sdkSessionId: "sid-1", totalCostUsd: 275.47, tokens: tokensAt(50), models: expect.any(Object) });

      const r2 = await runTurn(session, harness, 2, { total_cost_usd: 276.0, modelUsage: modelUsage(51) });
      expect(r2.costUsd).toBeCloseTo(0.53, 10);
      expect(r2).toMatchObject({ inputTokens: 1010, outputTokens: 505, cacheReadTokens: 100, cacheCreationTokens: 1 });
    });

    it("ignores a baseline recorded for a different SDK session", async () => {
      const { session, harness } = makeSession({
        resumeFrom: {
          sdkSessionId: "sid-1",
          baseline: { sdkSessionId: "sid-old", totalCostUsd: 1, tokens: tokensAt(1) },
        },
      });
      const r1 = await runTurn(session, harness, 1, { total_cost_usd: 275.47, modelUsage: modelUsage(50) });
      expect(r1.costUsd).toBe(0);
    });

    it("treats a first result BELOW the baseline as unknown, not as a reset charging the whole total", async () => {
      const { session, harness } = makeSession({
        resumeFrom: {
          sdkSessionId: "sid-1",
          baseline: { sdkSessionId: "sid-1", totalCostUsd: 275.47, tokens: tokensAt(50) },
        },
      });
      const r1 = await runTurn(session, harness, 1, { total_cost_usd: 270.0, modelUsage: modelUsage(49) });
      expect(r1.costUsd).toBe(0);
      const r2 = await runTurn(session, harness, 2, { total_cost_usd: 270.25, modelUsage: modelUsage(50) });
      expect(r2.costUsd).toBeCloseTo(0.25, 10);
    });

    it("still treats a total that goes backwards mid-session as a reset (/clear), and drops the baseline", async () => {
      const { session, harness } = makeSession({
        resumeFrom: {
          sdkSessionId: "sid-1",
          baseline: { sdkSessionId: "sid-1", totalCostUsd: 275.47, tokens: tokensAt(50) },
        },
      });
      await runTurn(session, harness, 1, { total_cost_usd: 276.0, modelUsage: modelUsage(51) });

      // A mid-session /clear restarts the SDK's running sum.
      const r2 = await runTurn(session, harness, 2, { total_cost_usd: 0.2, modelUsage: modelUsage(1) });
      expect(r2.costUsd).toBeCloseTo(0.2, 10);
      expect(r2).toMatchObject({ inputTokens: 1010, outputTokens: 505 });
      // What total the transcript now holds is unknown: persist no baseline.
      expect(r2.usageBaseline).toBeNull();

      const r3 = await runTurn(session, harness, 3, { total_cost_usd: 0.5, modelUsage: modelUsage(2) });
      expect(r3.costUsd).toBeCloseTo(0.3, 10);
      expect(r3.usageBaseline).toEqual({ sdkSessionId: "sid-1", totalCostUsd: 0.5, tokens: tokensAt(2), models: expect.any(Object) });
    });
  });

  it("after a reset, every cumulative counter is the turn's own — even one that came back larger", async () => {
    const { session, harness } = makeSession();
    await runTurn(session, harness, 1, { total_cost_usd: 1.0, modelUsage: modelUsage(1) });
    // /clear: cost and input restart, but this first cleared turn happens to
    // read more cache than the whole previous run did (100 → 1000).
    const r2 = await runTurn(session, harness, 2, {
      total_cost_usd: 0.2,
      modelUsage: {
        "claude-x": { inputTokens: 5, outputTokens: 2, cacheReadInputTokens: 1000, cacheCreationInputTokens: 0 },
      },
    });
    expect(r2.costUsd).toBeCloseTo(0.2, 10);
    expect(r2).toMatchObject({ inputTokens: 5, outputTokens: 2, cacheReadTokens: 1000, cacheCreationTokens: 0 });
  });

  it("keeps a zero-cost result with real tokens as a baseline (a route that reports no price)", async () => {
    const { session, harness } = makeSession({ resumeFrom: { sdkSessionId: "sid-1" } });
    const r1 = await runTurn(session, harness, 1, { total_cost_usd: 0, modelUsage: modelUsage(3) });
    expect(r1.costUsd).toBe(0);
    expect(r1.usageBaseline).toEqual({ sdkSessionId: "sid-1", totalCostUsd: 0, tokens: tokensAt(3), models: expect.any(Object) });
  });

  it("a fresh session charges the first result in full and reports it as the baseline", async () => {
    const { session, harness } = makeSession();
    const r1 = await runTurn(session, harness, 1, { total_cost_usd: 0.5, modelUsage: modelUsage(1) });
    expect(r1.costUsd).toBeCloseTo(0.5, 10);
    expect(r1).toMatchObject({ inputTokens: 1010, outputTokens: 505, cacheReadTokens: 100, cacheCreationTokens: 1 });
    expect(r1.usageBaseline).toEqual({ sdkSessionId: "sid-1", totalCostUsd: 0.5, tokens: tokensAt(1), models: expect.any(Object) });

    const r2 = await runTurn(session, harness, 2, { total_cost_usd: 0.75, modelUsage: modelUsage(2) });
    expect(r2.costUsd).toBeCloseTo(0.25, 10);
  });

  it("falls back to usage when a result carries no modelUsage", async () => {
    const { session, harness } = makeSession();
    const p = session.send({ text: "one" });
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent({ ...resultEvent(), usage: { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 2 } });
    await p;
    expect(session.lastResult).toMatchObject({ inputTokens: 7, outputTokens: 3, cacheReadTokens: 2, cacheCreationTokens: 0 });
  });
});

describe("LiveSession message origin", () => {
  it("stamps the given origin on send() and steer() messages and omits it otherwise", async () => {
    const { session, harness } = makeSession();

    const p1 = session.send({ text: "typed", origin: { kind: "human" } });
    await waitFor(() => harness.inputs.length === 1);
    const p2 = session.steer({ text: "more", origin: { kind: "unclassified" } });
    await waitFor(() => harness.inputs.length === 2);
    expect(harness.origins).toEqual([{ kind: "human" }, { kind: "unclassified" }]);

    harness.pushEvent(assistantEvent("ok"));
    harness.pushEvent(userEcho("more"));
    harness.pushEvent(resultEvent());
    await p1;
    await p2;

    const p3 = session.send({ text: "bare" });
    await waitFor(() => harness.inputs.length === 3);
    expect(harness.origins[2]).toBeUndefined();
    harness.pushEvent(resultEvent());
    await p3;
  });
});

describe("LiveSession: which request a result belongs to (2026-11-14 lost reply)", () => {
  // What the real CLI emits on resume for a background task the previous
  // process left running (reproduced against the CLI): a stopped
  // task_notification, then a result of its own that ran nothing.
  const staleNotification = { type: "system", subtype: "task_notification", task_id: "b1", status: "stopped", output_file: "/tmp/x", summary: "previous session ended" };
  const staleResult = { ...resultEvent(), num_turns: 0, result: "", usage: { input_tokens: 0, output_tokens: 0 }, origin: { kind: "task-notification" } };
  const answering = (...uuids: Array<string | undefined>) => ({ ...resultEvent(), user_message_uuids: uuids, user_message_uuid: uuids.at(-1) });

  it("stamps a client uuid on every message it sends", async () => {
    const { session, harness } = makeSession();
    void session.send({ text: "one" }).catch(() => {});
    await flushMicrotasks();
    void session.steer({ text: "two" }).catch(() => {});
    await flushMicrotasks();
    expect(harness.uuids).toHaveLength(2);
    expect(new Set(harness.uuids).size).toBe(2);
    for (const id of harness.uuids) expect(id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("the resume-time task-notification result does not end the web request; a nudge from another channel gets its own turn and none of the reply", async () => {
    const { session, harness } = makeSession();
    const web: string[] = [];
    const nudge: string[] = [];
    const p1 = session.send({ text: "Nice, it looks great now!", onBlock: (b) => { web.push(b); } });
    await flushMicrotasks();
    harness.pushEvent(staleNotification);
    harness.pushEvent(staleResult);
    await flushMicrotasks(20);
    expect(session.isBusy()).toBe(true);

    // The context nudge arrives now. Were the session to look idle here, the
    // nudge would take the turn and the real reply would resolve IT (output
    // suppressed) while the web got the fallback line.
    const p2 = session.send({ text: "<tomo-event type=\"context-nudge\">", onBlock: (b) => { nudge.push(b); } });
    await flushMicrotasks(20);
    expect(harness.inputs).toHaveLength(1);

    harness.pushEvent(assistantEvent("Glad it works 😁"));
    harness.pushEvent(answering(harness.uuids[0]));
    await expect(p1).resolves.toBe("Glad it works 😁");
    expect(web).toEqual(["Glad it works 😁"]);
    expect(vi.mocked(log.warn)).toHaveBeenCalledWith(expect.objectContaining({ why: "task-notification turn" }), expect.any(String));

    await flushMicrotasks(20);
    expect(harness.inputs).toHaveLength(2);
    harness.pushEvent(assistantEvent("NO_REPLY"));
    harness.pushEvent(answering(harness.uuids[1]));
    await expect(p2).resolves.toBe("NO_REPLY");
    expect(nudge).not.toContain("Glad it works 😁");
  });

  it("a task-notification result that NAMES our message is ours: it ends the request (s58/s62 hung 10 minutes on it)", async () => {
    // The CLI can fold the wake prompt into the turn it runs for a background
    // task's notification and stamp that result with our uuid. Dropped on
    // origin alone, the request stays open while the CLI sits idle waiting
    // on the next background job, until the query timeout fires.
    const { session, harness } = makeSession();
    const p1 = session.send({ text: "<tomo-event type=\"subsession-relay\">a background task reported back" });
    await flushMicrotasks();
    harness.pushEvent(assistantEvent("Started the simulator run; waiting for it."));
    harness.pushEvent({ ...answering(harness.uuids[0]), origin: { kind: "task-notification" }, num_turns: 2 });
    await expect(p1).resolves.toBe("Started the simulator run; waiting for it.");
    expect(session.isBusy()).toBe(false);
    expect(vi.mocked(log.warn)).not.toHaveBeenCalledWith(expect.objectContaining({ why: "task-notification turn" }), expect.any(String));
  });

  it("a task-notification result naming only an earlier message is still not ours", async () => {
    const { session, harness } = makeSession();
    const p1 = session.send({ text: "hello" });
    await flushMicrotasks();
    harness.pushEvent({ ...answering("00000000-0000-4000-8000-000000000000"), origin: { kind: "task-notification" }, num_turns: 3 });
    await flushMicrotasks(20);
    expect(session.isBusy()).toBe(true);
    harness.pushEvent(assistantEvent("hi"));
    harness.pushEvent(answering(harness.uuids[0]));
    await expect(p1).resolves.toBe("hi");
  });

  it("backstop: an unstamped success that ran nothing and said nothing is nobody's answer", async () => {
    const { session, harness } = makeSession();
    const p1 = session.send({ text: "hello" });
    await flushMicrotasks();
    harness.pushEvent({ ...resultEvent(), num_turns: 0, result: "" });
    await flushMicrotasks(20);
    expect(session.isBusy()).toBe(true);
    harness.pushEvent(assistantEvent("hi"));
    harness.pushEvent(resultEvent());
    await expect(p1).resolves.toBe("hi");
  });

  it("a stamped result naming a different request is reported (error, both uuids) but still ends the current request", async () => {
    const { session, harness } = makeSession();
    const p1 = session.send({ text: "hello" });
    await flushMicrotasks();
    harness.pushEvent(assistantEvent("reply"));
    const other = "00000000-0000-4000-8000-000000000000";
    harness.pushEvent(answering(other));
    await expect(p1).resolves.toBe("reply");
    expect(vi.mocked(log.error)).toHaveBeenCalledWith(
      expect.objectContaining({ current: harness.uuids[0], resultUuids: [other] }),
      expect.stringContaining("out of step"),
    );
  });

  it("a stamped result naming the current request raises no alarm", async () => {
    const { session, harness } = makeSession();
    const p1 = session.send({ text: "hello", onBlock: () => {} });
    await flushMicrotasks();
    harness.pushEvent(assistantEvent("reply"));
    harness.pushEvent(answering(harness.uuids[0]));
    await expect(p1).resolves.toBe("reply");
    expect(vi.mocked(log.error)).not.toHaveBeenCalled();
  });

  it("a turn whose text came only in the result ships it as a block and resolves with it", async () => {
    const { session, harness } = makeSession();
    const shipped: string[] = [];
    const p1 = session.send({ text: "hello", onBlock: (b) => { shipped.push(b); } });
    await flushMicrotasks();
    harness.pushEvent(assistantToolEvent("Bash", "t1"));
    harness.pushEvent(toolResultEvent("t1"));
    harness.pushEvent({ ...answering(harness.uuids[0]), result: "done, all green" });
    await expect(p1).resolves.toBe("done, all green");
    expect(shipped).toEqual(["done, all green"]);
  });

  it("result-only text goes through the same render: a scaffold leak in it is filtered", async () => {
    const { session, harness } = makeSession();
    const shipped: string[] = [];
    const p1 = session.send({ text: "hello", onBlock: (b) => { shipped.push(b); } });
    await flushMicrotasks();
    harness.pushEvent(assistantToolEvent("Bash", "t1"));
    harness.pushEvent({ ...answering(harness.uuids[0]), result: "leaked\n_end_of_dialog_\nUser: hi" });
    await expect(p1).resolves.toBe("leaked");
    expect(shipped).toEqual(["leaked"]);
    expect(vi.mocked(log.warn).mock.calls.some(([, msg]) => msg === "model scaffold leak filtered")).toBe(true);
  });

  it("result text is not used when the turn's frames already carried text", async () => {
    const { session, harness } = makeSession();
    const p1 = session.send({ text: "hello", onBlock: () => {} });
    await flushMicrotasks();
    harness.pushEvent(assistantEvent("the reply"));
    harness.pushEvent({ ...answering(harness.uuids[0]), result: "the reply" });
    await expect(p1).resolves.toBe("the reply");
  });

  it("a turn with no text anywhere resolves EMPTY_REPLY (silent, not a success) and warns", async () => {
    const { session, harness } = makeSession();
    const p1 = session.send({ text: "hello" });
    await flushMicrotasks();
    harness.pushEvent(assistantToolEvent("Bash", "t1"));
    harness.pushEvent(toolResultEvent("t1"));
    harness.pushEvent(answering(harness.uuids[0]));
    await expect(p1).resolves.toBe(EMPTY_REPLY);
    expect(vi.mocked(log.warn)).toHaveBeenCalledWith(expect.anything(), "Turn ended with no reply text; resolving as an empty reply");
  });

  it("a literal NO_REPLY from the model is an ordinary silent reply, not an empty one", async () => {
    const { session, harness } = makeSession();
    const p1 = session.send({ text: "hello", onBlock: () => {} });
    await flushMicrotasks();
    harness.pushEvent(assistantEvent("NO_REPLY"));
    harness.pushEvent(answering(harness.uuids[0]));
    await expect(p1).resolves.toBe("NO_REPLY");
    expect(vi.mocked(log.warn)).not.toHaveBeenCalledWith(expect.anything(), "Turn ended with no reply text; resolving as an empty reply");
  });
});

describe("LiveSession.stop (owner Stop) and SDK signals", () => {
  const interrupted = (uuid: string | undefined) => ({ ...resultEvent(), subtype: "error_during_execution", is_error: true,
    user_message_uuids: [uuid], user_message_uuid: uuid });
  const signals = async () => {
    const { watchBus } = await import("../src/watch/bus.js");
    const seen: unknown[] = [];
    const off = watchBus.subscribe((event) => { if (event.type === "sdk") seen.push(event.signal); });
    return { seen, off };
  };

  it("asks the SDK to interrupt and settles the stopped turn with what it had said, not as a failure", async () => {
    const { session, harness } = makeSession();
    const { seen, off } = await signals();
    const turn = session.send({ text: "long job", onBlock: () => {} });
    await flushMicrotasks();
    harness.pushEvent(assistantEvent("Starting on it."));
    await flushMicrotasks();
    await expect(session.stop()).resolves.toBe("stopped");
    expect(interruptState.calls).toBe(1);
    harness.pushEvent(interrupted(harness.uuids[0]));
    await expect(turn).resolves.toBe("Starting on it.");
    expect(seen).toContainEqual({ kind: "stopped" });
    expect(session.isAlive()).toBe(true);
    off();
  });

  it("a stopped turn that had said nothing is silent, and the next turn's failure is still a failure", async () => {
    const { session, harness } = makeSession();
    const first = session.send({ text: "one" });
    await flushMicrotasks();
    await session.stop();
    harness.pushEvent(interrupted(harness.uuids[0]));
    await expect(first).resolves.toBe("NO_REPLY");
    const second = session.send({ text: "two" });
    await flushMicrotasks();
    harness.pushEvent(interrupted(harness.uuids[1]));
    await expect(second).rejects.toBeInstanceOf(SdkResultError);
  });

  it("stops nothing when idle, and a failed interrupt leaves the turn's own outcome in place", async () => {
    const { session, harness } = makeSession();
    await expect(session.stop()).resolves.toBe("nothing-running");
    expect(interruptState.calls).toBe(0);
    const turn = session.send({ text: "one" });
    await flushMicrotasks();
    interruptState.fail = true;
    await expect(session.stop()).resolves.toBe("still-running");
    harness.pushEvent(interrupted(harness.uuids[0]));
    await expect(turn).rejects.toBeInstanceOf(SdkResultError);
  });

  it("a CLI that never takes the stop gets the hard stop, so the owner's Stop returns", async () => {
    vi.useFakeTimers();
    const { session } = makeSession();
    const turn = session.send({ text: "long job" });
    const failed = expect(turn).rejects.toBeInstanceOf(TurnInterruptedError);
    await flushMicrotasks();
    interruptState.hang = true;
    let answer: string | undefined;
    void session.stop().then((stopped) => { answer = stopped; });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(answer).toBe("stopped");
    await failed;
    expect(session.isAlive()).toBe(false);
  });

  it("only hard account-wide quota windows notify the profile the child used", async () => {
    const onSubscriptionLimit = vi.fn();
    const { session, harness } = makeSession({ onSubscriptionLimit });
    const turn = session.send({ text: "hello" });
    await flushMicrotasks();
    for (const [status, rateLimitType] of [
      ["allowed_warning", "five_hour"], ["rejected", "seven_day_opus"], ["rejected", "overage"],
      ["rejected", "five_hour"], ["rejected", "seven_day"],
    ]) {
      harness.pushEvent({ type: "rate_limit_event", rate_limit_info: { status, rateLimitType, resetsAt: 1_800_000_000 } });
    }
    harness.pushEvent(assistantEvent("Hi."));
    harness.pushEvent(resultEvent());
    await expect(turn).resolves.toBe("Hi.");
    expect(onSubscriptionLimit.mock.calls).toEqual([["five_hour", 1_800_000_000_000], ["seven_day", 1_800_000_000_000]]);
  });

  it("a turn that fails on a usage limit carries the reset time the SDK's last rejected rate-limit event named", async () => {
    const LIMIT = "You've hit your 5-hour limit · resets 10:30pm (America/Los_Angeles)";
    const future = Math.floor(Date.now() / 1000) + 3 * 3600;
    const failOn = async (events: Array<Record<string, unknown>>): Promise<{ limitResetsAt?: number; limitWindow?: string }> => {
      const { session, harness } = makeSession();
      const turn = session.send({ text: "hello" });
      const caught = turn.then(() => undefined, (err: unknown) => err);
      await flushMicrotasks();
      for (const event of events) harness.pushEvent(event);
      harness.pushEvent({ ...assistantEvent(LIMIT), error: "rate_limit" });
      harness.pushEvent({ ...resultEvent(), is_error: true, result: LIMIT });
      const err = await caught;
      expect(err).toBeInstanceOf(SdkResultError);
      return err as { limitResetsAt?: number; limitWindow?: string };
    };
    const rejected = (resetsAt: number, rateLimitType = "five_hour") => ({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType, resetsAt } });

    expect(await failOn([rejected(future)])).toMatchObject({ limitResetsAt: future * 1000, limitWindow: "five_hour" });
    expect(await failOn([rejected(future, "seven_day_opus")])).toMatchObject({ limitResetsAt: future * 1000, limitWindow: "seven_day_opus" });
    // A window is named only with the reset time it belongs to.
    expect((await failOn([rejected(Math.floor(Date.now() / 1000) - 60)])).limitWindow).toBeUndefined();
    // No event before the failure, an event for a reset already past, or one the account has since been allowed past: the text is all there is.
    expect((await failOn([])).limitResetsAt).toBeUndefined();
    expect((await failOn([rejected(Math.floor(Date.now() / 1000) - 60)])).limitResetsAt).toBeUndefined();
    expect((await failOn([rejected(future), { type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "five_hour", resetsAt: future } }])).limitResetsAt).toBeUndefined();
  });

  it("a usage limit's window is ended by its own events and by a turn that works, not by another window's", async () => {
    const LIMIT = "You've hit your limit";
    const at = (hours: number) => Math.floor(Date.now() / 1000) + hours * 3600;
    const { session, harness } = makeSession(undefined, { model: "claude-sonnet-5-6" });
    const event = (rateLimitType: string, status: string, resetsAt: number) => { harness.pushEvent({ type: "rate_limit_event", rate_limit_info: { status, rateLimitType, resetsAt } }); };
    const fail = async (events: () => void = () => {}) => {
      const caught = session.send({ text: "hello" }).then(() => undefined, (err: unknown) => err as { limitWindow?: string });
      await flushMicrotasks();
      events();
      harness.pushEvent({ ...assistantEvent(LIMIT), error: "rate_limit" });
      harness.pushEvent({ ...resultEvent(), is_error: true, result: LIMIT });
      return (await caught)?.limitWindow;
    };
    expect(await fail(() => {
      event("five_hour", "rejected", at(3));
      event("seven_day", "allowed_warning", at(90));
      event("seven_day_opus", "rejected", at(90)); // A subagent's; this session is on Sonnet.
    })).toBe("five_hour");
    // Not said again with the next failure.
    expect(await fail()).toBe("five_hour");
    expect(await fail(() => { event("seven_day", "rejected", at(90)); })).toBe("seven_day");
    const works = session.send({ text: "again" });
    await flushMicrotasks();
    harness.pushEvent(assistantEvent("fine"));
    harness.pushEvent(resultEvent());
    await works;
    expect(await fail()).toBeUndefined();
  });

  it("a turn's error carries the CLI's plan-limit mark from its frame, and only when the frame has it", async () => {
    const failWith = async (frame: Record<string, unknown>): Promise<InstanceType<typeof SdkResultError>> => {
      const { session, harness } = makeSession();
      const turn = session.send({ text: "hello" });
      const caught = turn.then(() => undefined, (err: unknown) => err);
      await flushMicrotasks();
      harness.pushEvent({ ...assistantEvent("API Error: some words"), ...frame });
      harness.pushEvent({ ...resultEvent(), is_error: true, result: "API Error: some words" });
      const err = await caught;
      expect(err).toBeInstanceOf(SdkResultError);
      return err as InstanceType<typeof SdkResultError>;
    };
    expect((await failWith({ error: "rate_limit", api_error: "usage_limit_reached" })).apiError).toEqual({ kind: "rate_limit", nothingRan: true, planLimit: true });
    expect((await failWith({ error: "rate_limit" })).apiError).toEqual({ kind: "rate_limit", nothingRan: true });
  });

  it("an overload while an earlier rejected rate-limit event's reset is still ahead carries no reset: it is not the plan's limit", async () => {
    const future = Math.floor(Date.now() / 1000) + 3 * 3600;
    const failAfterRejected = async (kind: string) => {
      const { session, harness } = makeSession();
      const turn = session.send({ text: "hello" });
      const caught = turn.then(() => undefined, (err: unknown) => err);
      await flushMicrotasks();
      harness.pushEvent({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: future } });
      harness.pushEvent({ ...assistantEvent("API Error: 529 Overloaded."), error: kind });
      harness.pushEvent({ ...resultEvent(), is_error: true, result: "API Error: 529 Overloaded." });
      return await caught as InstanceType<typeof SdkResultError>;
    };
    const overload = await failAfterRejected("server_error");
    expect(overload.limitResetsAt).toBeUndefined();
    expect(typedApiErrorOf(overload)).toEqual({ kind: "server_error" });
    // The control: the same event before a rate_limit frame is the plan's limit.
    expect(typedApiErrorOf(await failAfterRejected("rate_limit"))).toEqual({ kind: "rate_limit", planLimit: true });
  });

  it("publishes retries, rate limits, tool progress and suggestions without touching the turn", async () => {
    const { session, harness } = makeSession();
    const { seen, off } = await signals();
    const turn = session.send({ text: "hello", onBlock: () => {} });
    await flushMicrotasks();
    harness.pushEvent({ type: "system", subtype: "api_retry", attempt: 2, max_retries: 10, retry_delay_ms: 4000, error_status: 529, error: "overloaded" });
    harness.pushEvent({ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", rateLimitType: "five_hour", resetsAt: 1_800_000_000, utilization: 0.9 } });
    harness.pushEvent({ type: "tool_progress", tool_use_id: "t1", tool_name: "Bash", parent_tool_use_id: null, elapsed_time_seconds: 31 });
    harness.pushEvent({ type: "tool_progress", tool_use_id: "t2", tool_name: "Read", parent_tool_use_id: "agent-1", elapsed_time_seconds: 5 });
    harness.pushEvent(assistantEvent("Hi."));
    harness.pushEvent({ ...resultEvent(), user_message_uuids: [harness.uuids[0]], user_message_uuid: harness.uuids[0] });
    await expect(turn).resolves.toBe("Hi.");
    harness.pushEvent({ type: "prompt_suggestion", suggestion: "[web · Wed 09/02 20:50 PDT] and tomorrow?" });
    await flushMicrotasks();
    expect(seen).toEqual([
      { kind: "retry", attempt: 2, maxRetries: 10, delayMs: 4000, error: "overloaded", status: 529 },
      { kind: "rate_limit", status: "allowed_warning", limit: "five_hour", resetsAt: 1_800_000_000_000, utilization: 90, rawUtilization: 0.9 },
      { kind: "tool_progress", toolUseId: "t1", tool: "Bash", elapsedSeconds: 31 },
      { kind: "suggestion", text: "and tomorrow?" },
    ]);
    expect(session.isBusy()).toBe(false);
    off();
  });

  it("drops a suggestion that lands after the next message was sent", async () => {
    const { session, harness } = makeSession();
    const { seen, off } = await signals();
    const first = session.send({ text: "hello", onBlock: () => {} });
    await flushMicrotasks();
    harness.pushEvent(assistantEvent("Hi."));
    harness.pushEvent(resultEvent());
    await expect(first).resolves.toBe("Hi.");
    const second = session.send({ text: "and tomorrow?", onBlock: () => {} });
    await flushMicrotasks();
    harness.pushEvent({ type: "prompt_suggestion", suggestion: "and tomorrow?" });
    await flushMicrotasks();
    expect(seen.filter((s) => (s as { kind: string }).kind === "suggestion")).toEqual([]);
    harness.pushEvent(assistantEvent("Sunny."));
    harness.pushEvent(resultEvent());
    await expect(second).resolves.toBe("Sunny.");
    harness.pushEvent({ type: "prompt_suggestion", suggestion: "and Friday?" });
    await flushMicrotasks();
    expect(seen.filter((s) => (s as { kind: string }).kind === "suggestion")).toEqual([{ kind: "suggestion", text: "and Friday?" }]);
    off();
  });
});

describe("LiveSession: read receipts (user_message_uuids)", () => {
  type ReadEvent = { uuids: string[]; requestIds: string[] };
  const ctx = (requestId: string) => ({ turnId: requestId, channel: "web", requestId, interactive: true });
  const stamped = (text: string, ...uuids: Array<string | undefined>) => ({ ...assistantEvent(text), user_message_uuids: uuids, user_message_uuid: uuids.at(-1) });
  let reads: ReadEvent[] = [];
  let unsubscribe: () => void = () => {};
  beforeEach(async () => {
    const { watchBus } = await import("../src/watch/bus.js");
    reads = [];
    unsubscribe = watchBus.subscribe((e) => { if (e.type === "read" && e.sessionKey === "test:session") reads.push({ uuids: e.uuids, requestIds: e.requestIds }); });
  });
  afterEach(() => unsubscribe());

  it("marks a message read the first frame that names it, and only once", async () => {
    const { session, harness } = makeSession();
    const p = session.send({ text: "hi", silentDelivery: false, replyContext: ctx("req-1") });
    await flushMicrotasks();
    const uuid = harness.uuids[0]!;
    expect(uuid).toMatch(/^[0-9a-f-]{36}$/);
    expect(reads).toEqual([]);
    harness.pushEvent(stamped("one", uuid));
    harness.pushEvent(stamped("two", uuid));
    harness.pushEvent({ ...resultEvent(), user_message_uuids: [uuid], user_message_uuid: uuid });
    await p;
    expect(reads).toEqual([{ uuids: [uuid], requestIds: ["req-1"] }]);
  });

  it("a message folded in mid-turn is marked read when the turn reports it, the first not again", async () => {
    const { session, harness } = makeSession();
    const p1 = session.send({ text: "first", silentDelivery: false, replyContext: ctx("req-1") });
    await flushMicrotasks();
    harness.pushEvent(stamped("working", harness.uuids[0]));
    await flushMicrotasks(10);
    const p2 = session.steer({ text: "second", join: { replyContext: ctx("req-2"), canJoin: () => true } });
    await flushMicrotasks();
    expect(reads).toEqual([{ uuids: [harness.uuids[0]], requestIds: ["req-1"] }]);
    harness.pushEvent(userEcho("second"));
    harness.pushEvent(stamped("saw it", harness.uuids[0], harness.uuids[1]));
    harness.pushEvent(resultEvent());
    await p1; await p2;
    expect(reads).toEqual([{ uuids: [harness.uuids[0]], requestIds: ["req-1"] }, { uuids: [harness.uuids[1]], requestIds: ["req-2"] }]);
  });

  it("every member of a batch the CLI merged into the next turn is marked read, queued ones only when that turn reads them", async () => {
    const { session, harness } = makeSession();
    const p1 = session.send({ text: "first", silentDelivery: false, replyContext: ctx("req-1") });
    await flushMicrotasks();
    const p2 = session.steer({ text: "second", join: { replyContext: ctx("req-2"), canJoin: () => true } });
    const p3 = session.steer({ text: "third", join: { replyContext: ctx("req-3"), canJoin: () => true } });
    await flushMicrotasks();
    harness.pushEvent(stamped("one", harness.uuids[0]));
    harness.pushEvent(resultEvent());
    await p1;
    // Queued behind the turn: not read yet.
    expect(reads.flatMap((r) => r.requestIds)).toEqual(["req-1"]);
    harness.pushEvent(stamped("both", harness.uuids[1], harness.uuids[2]));
    harness.pushEvent(resultEvent());
    await flushMicrotasks(10);
    expect(reads.at(-1)).toEqual({ uuids: [harness.uuids[1], harness.uuids[2]], requestIds: ["req-2", "req-3"] });
    session.close();
    await Promise.allSettled([p2, p3]);
  });

  it("an older producer that stamps nothing: no receipt and no error; one that stamps only user_message_uuid still works", async () => {
    const { session, harness } = makeSession();
    const p1 = session.send({ text: "old", silentDelivery: false, replyContext: ctx("req-1") });
    await flushMicrotasks();
    harness.pushEvent(assistantEvent("reply"));
    harness.pushEvent(resultEvent());
    await expect(p1).resolves.toBe("reply");
    expect(reads).toEqual([]);
    const p2 = session.send({ text: "newer", silentDelivery: false, replyContext: ctx("req-2") });
    await flushMicrotasks();
    harness.pushEvent({ ...assistantEvent("ok"), user_message_uuid: harness.uuids[1] });
    harness.pushEvent(resultEvent());
    await p2;
    expect(reads).toEqual([{ uuids: [harness.uuids[1]], requestIds: ["req-2"] }]);
  });

  it("ignores uuids it did not send, and subagent frames", async () => {
    const { session, harness } = makeSession();
    const p = session.send({ text: "hi" });
    await flushMicrotasks();
    harness.pushEvent({ ...stamped("sub", harness.uuids[0]), parent_tool_use_id: "tool-1" });
    harness.pushEvent(stamped("x", "00000000-0000-0000-0000-000000000000"));
    await flushMicrotasks(10);
    expect(reads).toEqual([]);
    harness.pushEvent(stamped("main", harness.uuids[0]));
    harness.pushEvent(resultEvent());
    await p;
    expect(reads).toEqual([{ uuids: [harness.uuids[0]], requestIds: [] }]);
  });
});

/** A recorder that lands every row at once, like a ledger whose writes all succeed. */
const into = (rows: UsageLedgerRow[]) => (build: () => UsageLedgerRow | undefined, onWritten: () => void) => {
  const row = build();
  if (row) { rows.push(row); onWritten(); }
};

describe("LiveSession usage ledger rows", () => {
  // Cumulative modelUsage after n turns: an opus main loop plus a haiku subagent.
  const sdkModels = (n: number, haiku = n) => ({
    "claude-opus": {
      inputTokens: 10 * n, outputTokens: 5 * n, cacheReadInputTokens: 100 * n, cacheCreationInputTokens: 4 * n,
      cacheCreationEphemeral5mInputTokens: 3 * n, cacheCreationEphemeral1hInputTokens: n,
      thinkingTokens: 2 * n, webSearchRequests: n, costUSD: 0.5 * n, costBasis: "list",
    },
    "claude-haiku": {
      inputTokens: 1000 * haiku, outputTokens: 50 * haiku, cacheReadInputTokens: 0, cacheCreationInputTokens: 0,
      webSearchRequests: 0, costUSD: 0.01 * haiku,
    },
  });
  const opusAt = (n: number) => ({
    input: 10 * n, output: 5 * n, cacheRead: 100 * n, cacheCreated: 4 * n,
    cacheCreated5m: 3 * n, cacheCreated1h: n, thinking: 2 * n, webSearch: n, costUsd: 0.5 * n,
  });
  const haikuAt = (n: number) => ({ input: 1000 * n, output: 50 * n, cacheRead: 0, cacheCreated: 0, webSearch: 0, costUsd: 0.01 * n });
  const totalsAt = (n: number) => ({ input: 1010 * n, output: 55 * n, cacheRead: 100 * n, cacheCreated: 4 * n });
  // Field-by-field b - a, exactly as JS computes it: the ledger keeps the raw delta, float noise and all.
  const diff = <T extends Record<string, number>>(b: T, a: T): T =>
    Object.fromEntries(Object.entries(b).map(([k, v]) => [k, v - a[k]])) as T;

  async function turn(
    session: InstanceType<typeof LiveSession>,
    harness: Harness,
    n: number,
    result: Record<string, unknown>,
    replyContext?: Record<string, unknown>,
  ) {
    const p = session.send({ text: `turn ${n}`, replyContext: replyContext as never });
    await waitFor(() => harness.inputs.length === n);
    harness.pushEvent({ ...resultEvent(), ...result });
    return p;
  }

  it("writes one versioned row per result with the turn's own cost, tokens, timings and attribution", async () => {
    const rows: UsageLedgerRow[] = [];
    const { session, harness } = makeSession({ recordUsage: into(rows) });
    const owner = { turnId: "t1", channel: "web", requestId: "req-1", usage: { source: "owner", trigger: "what did I spend" } };

    await turn(session, harness, 1, { total_cost_usd: 0.51, modelUsage: sdkModels(1), duration_ms: 900, duration_api_ms: 700, num_turns: 3 }, owner);
    await turn(session, harness, 2, { total_cost_usd: 1.02, modelUsage: sdkModels(2), duration_ms: 400, duration_api_ms: 300, num_turns: 1 }, owner);

    expect(rows).toHaveLength(2);
    expect(rows[1]).toEqual({
      v: 1,
      ts: expect.any(Number),
      sessionKey: "test:session",
      source: "owner",
      requestId: "req-1",
      trigger: "what did I spend",
      costUsd: 0.51,
      tokens: totalsAt(1),
      durationMs: 400,
      durationApiMs: 300,
      numTurns: 1,
      tools: 0,
      models: {
        "claude-opus": { ...opusAt(1), costBasis: "list" },
        "claude-haiku": haikuAt(1),
      },
      // The cumulative counters this turn ends on: the next resume's baseline.
      sdkSessionId: "sid-1",
      snapshot: {
        sdkSessionId: "sid-1", totalCostUsd: 1.02, tokens: totalsAt(2),
        models: { "claude-opus": opusAt(2), "claude-haiku": haikuAt(2) },
      },
    });
    expect(JSON.stringify(rows[1])).not.toContain("noBaseline");
  });

  it("counts the main loop's tool calls since the previous result, and starts again at zero", async () => {
    const rows: UsageLedgerRow[] = [];
    const { session, harness } = makeSession({ recordUsage: into(rows) });
    const p = session.send({ text: "turn 1" });
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent(assistantToolEvent("Bash", "tu-1"));
    harness.pushEvent(toolResultEvent("tu-1"));
    harness.pushEvent({ type: "assistant", message: { content: [toolUseBlock("Read", "tu-2"), toolUseBlock("Grep", "tu-3")] } });
    harness.pushEvent(toolResultEvent("tu-2"));
    harness.pushEvent(toolResultEvent("tu-3"));
    // A subagent's own call is not the turn's.
    harness.pushEvent({ ...assistantToolEvent("Bash", "sub-1"), parent_tool_use_id: "tu-x" });
    harness.pushEvent({ ...resultEvent(), total_cost_usd: 0.1 });
    await p;
    await turn(session, harness, 2, { total_cost_usd: 0.2 });
    expect(rows.map((row) => row.tools)).toEqual([3, 0]);
  });

  it("leaves a model that did nothing this turn out, and the costs per model add up to the turn's", async () => {
    const rows: UsageLedgerRow[] = [];
    const { session, harness } = makeSession({ recordUsage: into(rows) });
    await turn(session, harness, 1, { total_cost_usd: 0.51, modelUsage: sdkModels(1, 1) });
    // The haiku subagent did not run on turn 2.
    await turn(session, harness, 2, { total_cost_usd: 1.01, modelUsage: sdkModels(2, 1) });

    expect(Object.keys(rows[1].models!)).toEqual(["claude-opus"]);
    expect(rows[1].models!["claude-opus"]).toEqual({ ...opusAt(1), costBasis: "list" });
    const perModel = Object.values(rows[1].models!).reduce((sum, m) => sum + m.costUsd, 0);
    expect(perModel).toBeCloseTo(rows[1].costUsd, 6);
  });

  it("splits the first turn after a resume by model against the per-model baseline", async () => {
    const rows: UsageLedgerRow[] = [];
    const { session, harness } = makeSession({
      recordUsage: into(rows),
      resumeFrom: {
        sdkSessionId: "sid-1",
        baseline: {
          sdkSessionId: "sid-1", totalCostUsd: 25.5, tokens: totalsAt(50),
          models: { "claude-opus": opusAt(50), "claude-haiku": haikuAt(50) },
        },
      },
    });
    await turn(session, harness, 1, { total_cost_usd: 26.01, modelUsage: sdkModels(51) });

    expect(rows[0]).toMatchObject({ costUsd: 26.01 - 25.5, tokens: totalsAt(1) });
    expect(rows[0].noBaseline).toBeUndefined();
    expect(rows[0].models).toEqual({
      "claude-opus": { ...diff(opusAt(51), opusAt(50)), costBasis: "list" },
      "claude-haiku": diff(haikuAt(51), haikuAt(50)),
    });
    // ... and the baseline it hands on carries the per-model counters too.
    expect(session.lastResult!.usageBaseline!.models).toEqual({ "claude-opus": opusAt(51), "claude-haiku": haikuAt(51) });
  });

  it("does not guess a per-model split when the resume baseline predates per-model counters", async () => {
    const rows: UsageLedgerRow[] = [];
    const { session, harness } = makeSession({
      recordUsage: into(rows),
      resumeFrom: { sdkSessionId: "sid-1", baseline: { sdkSessionId: "sid-1", totalCostUsd: 25.5, tokens: totalsAt(50) } },
    });
    await turn(session, harness, 1, { total_cost_usd: 26.01, modelUsage: sdkModels(51) });
    await turn(session, harness, 2, { total_cost_usd: 26.52, modelUsage: sdkModels(52) });

    // Totals are still exact; only the split is unknown, for this one turn.
    expect(rows[0]).toMatchObject({ costUsd: 26.01 - 25.5, tokens: totalsAt(1) });
    expect(rows[0].models).toBeUndefined();
    expect(rows[1].models).toEqual({
      "claude-opus": { ...diff(opusAt(52), opusAt(51)), costBasis: "list" },
      "claude-haiku": diff(haikuAt(52), haikuAt(51)),
    });
  });

  it("flags the first turn after a resume with no baseline, with no per-model split", async () => {
    const rows: UsageLedgerRow[] = [];
    const { session, harness } = makeSession({ recordUsage: into(rows), resumeFrom: { sdkSessionId: "sid-1" } });
    await turn(session, harness, 1, { total_cost_usd: 26.01, modelUsage: sdkModels(51), usage: { input_tokens: 7, output_tokens: 3 } });
    await turn(session, harness, 2, { total_cost_usd: 26.52, modelUsage: sdkModels(52) });

    expect(rows[0]).toMatchObject({ costUsd: 0, noBaseline: true, tokens: { input: 7, output: 3, cacheRead: 0, cacheCreated: 0 } });
    expect(rows[0].models).toBeUndefined();
    expect(rows[1].noBaseline).toBeUndefined();
    expect(rows[1].models!["claude-opus"]).toEqual({ ...opusAt(1), costBasis: "list" });
  });

  it("attributes cron turns to their job and SDK-initiated turns to background", async () => {
    const rows: UsageLedgerRow[] = [];
    const factory = vi.fn(() => ({ resolve: () => {}, reject: () => {}, onBlock: () => {} }));
    const session = new LiveSession({} as never, "dm:owner", factory, { recordUsage: into(rows) });
    const harness = harnessRef.current!;
    await turn(session, harness, 1, { total_cost_usd: 0.2 }, {
      turnId: "t", channel: "telegram",
      usage: { source: "cron", jobId: "job-7", jobName: "Morning digest", trigger: "Scheduled task \"Morning digest\" triggered." },
    });
    expect(rows[0]).toMatchObject({ source: "cron", jobId: "job-7", jobName: "Morning digest", sessionKey: "dm:owner", costUsd: 0.2 });

    // The CLI starts a turn on its own (a background task reported back).
    harness.pushEvent(assistantEvent("the review finished"));
    await waitFor(() => factory.mock.calls.length === 1);
    harness.pushEvent({ ...resultEvent(), total_cost_usd: 0.5, origin: { kind: "task-notification" }, num_turns: 1 });
    await waitFor(() => rows.length === 2);
    expect(rows[1]).toMatchObject({ source: "background", costUsd: 0.3 });
    expect(rows[1].jobId).toBeUndefined();
    session.close();
  });

  it("records costs exactly as differenced from the SDK's totals, never rounded", async () => {
    const rows: UsageLedgerRow[] = [];
    const { session, harness } = makeSession({ recordUsage: into(rows) });
    const models = (usd: number) => ({ "claude-opus": { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: usd } });
    await turn(session, harness, 1, { total_cost_usd: 0.0000001234, modelUsage: models(0.0000001234) });
    await turn(session, harness, 2, { total_cost_usd: 0.1234567891, modelUsage: models(0.1234567891) });

    expect(rows[0].costUsd).toBe(0.0000001234);
    expect(rows[0].models!["claude-opus"].costUsd).toBe(0.0000001234);
    expect(rows[1].costUsd).toBe(0.1234567891 - 0.0000001234);
    expect(rows[1].models!["claude-opus"].costUsd).toBe(0.1234567891 - 0.0000001234);
  });

  it("a row that fails to land does not advance the ledger's counters: the next row carries both turns", async () => {
    const rows: UsageLedgerRow[] = [];
    let fail = true;
    const { session, harness } = makeSession({
      recordUsage: (build, onWritten) => {
        const row = build();
        if (!row) return;
        if (fail) { fail = false; return; } // the append failed: never on disk, onWritten not called
        rows.push(row);
        onWritten();
      },
    });
    await turn(session, harness, 1, { total_cost_usd: 0.51, modelUsage: sdkModels(1) });
    await turn(session, harness, 2, { total_cost_usd: 1.02, modelUsage: sdkModels(2) });

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ costUsd: 1.02, tokens: totalsAt(2), snapshot: { totalCostUsd: 1.02 } });
    expect(rows[0].models).toEqual({ "claude-opus": { ...opusAt(2), costBasis: "list" }, "claude-haiku": haikuAt(2) });
    // Session stats are a separate counter and still saw each turn once.
    expect(session.lastResult?.costUsd).toBeCloseTo(0.51);
  });

  it("a recorder that throws costs a warn, never the turn", async () => {
    const { session, harness } = makeSession({ recordUsage: () => { throw new Error("disk full"); } });
    const p = session.send({ text: "hi" });
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent(assistantEvent("fine"));
    harness.pushEvent({ ...resultEvent(), total_cost_usd: 0.4 });
    await expect(p).resolves.toBe("fine");
    expect(session.lastResult?.costUsd).toBeCloseTo(0.4);
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ session: "test:session" }), "Usage ledger row failed; turn unaffected");
  });
});

describe("LiveSession system/informational", () => {
  const informational = (over: Record<string, unknown>) => ({
    type: "system", subtype: "informational", uuid: "u-info", session_id: "s1", content: "hook X failed", level: "warning", ...over,
  });

  it("logs a warning line as warn with tag, text and session, and hands it to the callback", async () => {
    const seen: unknown[] = [];
    const { session, harness } = makeSession({ onInformational: (m) => seen.push(m) });
    const p = session.send({ text: "hi" });
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent(informational({ tag: "hook_callback_failed" }));
    harness.pushEvent(assistantEvent("fine"));
    harness.pushEvent(resultEvent());
    await expect(p).resolves.toBe("fine");
    expect(log.warn).toHaveBeenCalledWith(
      { session: "test:session", tag: "hook_callback_failed", level: "warning", text: "hook X failed" },
      "SDK informational warning",
    );
    expect(seen).toEqual([expect.objectContaining({ tag: "hook_callback_failed" })]);
  });

  it("logs an unknown tag at its level and does not end the turn", async () => {
    const { session, harness } = makeSession();
    const p = session.send({ text: "hi" });
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent(informational({ tag: "something_new", level: "notice", content: "fyi" }));
    harness.pushEvent(assistantEvent("fine"));
    harness.pushEvent(resultEvent());
    await expect(p).resolves.toBe("fine");
    expect(log.info).toHaveBeenCalledWith(
      { session: "test:session", tag: "something_new", level: "notice", text: "fyi" },
      "SDK informational",
    );
    expect(log.warn).not.toHaveBeenCalledWith(expect.anything(), "SDK informational warning");
  });
});

describe("LiveSession compactedSinceLastResult (spawn gate)", () => {
  it("an SDK compact_boundary marks the last reading stale; the next turn's result clears it", async () => {
    const { session, harness } = makeSession();
    const p1 = session.send({ text: "hi" });
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent(assistantEvent("one"));
    harness.pushEvent(resultEvent());
    await expect(p1).resolves.toBe("one");
    expect(session.compactedSinceLastResult).toBe(false);

    const p2 = session.send({ text: "again" });
    await waitFor(() => harness.inputs.length === 2);
    const { watchBus } = await import("../src/watch/bus.js");
    const compacts: unknown[] = [];
    const off = watchBus.subscribe((e) => { if (e.type === "compact") compacts.push(e); });
    harness.pushEvent({ type: "system", subtype: "compact_boundary", uuid: "u-cb", session_id: "s1", compact_metadata: { trigger: "auto", pre_tokens: 900, post_tokens: 100 } });
    await waitFor(() => session.compactedSinceLastResult);
    off();
    // The bus says who asked for it (a task's record keeps only the SDK's own).
    expect(compacts).toMatchObject([{ type: "compact", sessionKey: "test:session", preTokens: 900, postTokens: 100, trigger: "auto" }]);
    harness.pushEvent(assistantEvent("two"));
    harness.pushEvent(resultEvent());
    await expect(p2).resolves.toBe("two");
    expect(session.compactedSinceLastResult).toBe(false);
  });
});

// SDK 0.3.339+: an assistant message cut by an interrupt or a broken stream
// comes as `aborted: true` (possibly mid-word), and a later message can name
// earlier ones it replaces in `supersedes`.
describe("LiveSession cut-off (aborted) and superseded replies", () => {
  const frame = (text: string, extra: Record<string, unknown> = {}) => ({ ...assistantEvent(text), ...extra });
  const failedResult = () => ({ ...resultEvent(), subtype: "error_during_execution", is_error: true });

  it("holds a cut-off reply and ships it with the mark when the turn ends cleanly; the response is marked too", async () => {
    const { session, harness } = makeSession();
    const shipped: string[] = [];
    const turn = session.send({ text: "go", onBlock: (block) => { shipped.push(block); } });
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent(frame("Here is the plan: first we refa", { uuid: "a1", aborted: true }));
    await flushMicrotasks(20);
    expect(shipped).toEqual([]);
    harness.pushEvent(resultEvent());
    const response = await turn;
    expect(shipped).toEqual(["Here is the plan: first we refa\n…(reply cut off)"]);
    expect(response).toBe("Here is the plan: first we refa\n…(reply cut off)");
  });

  it("ships a held cut-off reply, marked, before the turn's next block", async () => {
    const { session, harness } = makeSession();
    const shipped: string[] = [];
    const turn = session.send({ text: "go", onBlock: (block) => { shipped.push(block); } });
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent(frame("Half a thou", { uuid: "a1", aborted: true }));
    harness.pushEvent(frame("Second answer", { uuid: "a2" }));
    await waitFor(() => shipped.length === 2);
    expect(shipped).toEqual(["Half a thou\n…(reply cut off)", "Second answer"]);
    harness.pushEvent(resultEvent());
    await turn;
  });

  it("on a failed turn hands the cut-off reply to the failure instead of shipping it", async () => {
    const { session, harness } = makeSession();
    const shipped: string[] = [];
    const turn = session.send({ text: "go", onBlock: (block) => { shipped.push(block); },
      replyContext: { turnId: "turn-1", channel: "telegram" } as never });
    const outcome = turn.then(() => null, (err: unknown) => err);
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent(frame("The answer is", { uuid: "a1", aborted: true }));
    harness.pushEvent(failedResult());
    const err = await outcome;
    expect(err).toBeInstanceOf(SdkResultError);
    expect((err as InstanceType<typeof SdkResultError>).partialReply).toEqual({
      text: "The answer is\n…(reply cut off)", outgoing: "The answer is\n…(reply cut off)", turnIds: ["turn-1"] });
    expect(shipped).toEqual([]);
  });

  it("drops superseded blocks from the response and takes back the ones it shipped", async () => {
    const { session, harness } = makeSession();
    const shipped: string[] = [];
    const retracted: string[] = [];
    const turn = session.send({ text: "go", onBlock: (block) => { shipped.push(block); },
      onBlockRetract: (block, _outgoing, seq) => { retracted.push(`${seq}:${block}`); } });
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent(frame("Keep me", { uuid: "a0" }));
    harness.pushEvent(frame("Dropped draft", { uuid: "a1" }));
    harness.pushEvent(frame("Replacement", { uuid: "a2", supersedes: ["a1", "user-x"] }));
    harness.pushEvent(resultEvent());
    expect(await turn).toBe("Keep me\nReplacement");
    expect(shipped).toEqual(["Keep me", "Dropped draft", "Replacement"]);
    expect(retracted).toEqual(["1:Dropped draft"]);
  });

  it("never ships a held cut-off reply that a later message supersedes", async () => {
    const { session, harness } = makeSession();
    const shipped: string[] = [];
    const retracted: string[] = [];
    const turn = session.send({ text: "go", onBlock: (block) => { shipped.push(block); },
      onBlockRetract: (block, _outgoing, seq) => { retracted.push(`${seq}:${block}`); } });
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent(frame("Cut sho", { uuid: "a1", aborted: true }));
    harness.pushEvent(frame("Full answer", { uuid: "a2", supersedes: ["a1"] }));
    harness.pushEvent(resultEvent());
    expect(await turn).toBe("Full answer");
    expect(shipped).toEqual(["Full answer"]);
    expect(retracted).toEqual([]);
  });

  it("puts the mark on after the filters: a cut-off NO_REPLY still ships nothing", async () => {
    const { session, harness } = makeSession();
    const shipped: string[] = [];
    const turn = session.send({ text: "go", onBlock: (block) => { shipped.push(block); } });
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent(frame("NO_REPLY", { uuid: "a1", aborted: true }));
    harness.pushEvent(resultEvent());
    expect(await turn).toBe("NO_REPLY");
    expect(shipped).toEqual([]);
  });

  it("ships a held cut-off reply before the turn fails when the stream dies with no result", async () => {
    const { session, harness } = makeSession();
    const shipped: string[] = [];
    const turn = session.send({ text: "go", onBlock: (block) => { shipped.push(block); } });
    const outcome = turn.then(() => null, (err: unknown) => err);
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent(frame("Partly the", { uuid: "a1", aborted: true }));
    await flushMicrotasks(20);
    harness.fail(new Error("socket hang up"));
    expect(await outcome).toBeInstanceOf(Error);
    expect(shipped).toEqual(["Partly the\n…(reply cut off)"]);
  });

  it("ships a failed autonomous turn's cut-off reply itself: no TurnRunner request to hand it to", async () => {
    const shipped: string[] = [];
    const factory = vi.fn(() => ({ resolve: () => {}, reject: () => {}, onBlock: (block: string) => { shipped.push(block); } }));
    const session = new LiveSession({} as never, "dm:owner", factory);
    const harness = harnessRef.current!;
    harness.pushEvent(frame("Background new", { uuid: "a1", aborted: true }));
    harness.pushEvent(failedResult());
    await waitFor(() => shipped.length === 1);
    expect(shipped).toEqual(["Background new\n…(reply cut off)"]);
    session.close();
  });

  it("does not ship a held cut-off reply when the CLI's API-error message arrives: it goes to the failure", async () => {
    const { session, harness } = makeSession();
    const shipped: string[] = [];
    const turn = session.send({ text: "go", onBlock: (block) => { shipped.push(block); },
      replyContext: { turnId: "turn-1", channel: "telegram" } as never });
    const outcome = turn.then(() => null, (err: unknown) => err);
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent(frame("The answer is", { uuid: "a1", aborted: true }));
    harness.pushEvent({ ...assistantEvent("API Error: 500 internal error"), uuid: "a2", error: "server_error" });
    harness.pushEvent({ ...failedResult(), subtype: "success", result: "API Error: 500 internal error" });
    const err = await outcome;
    expect(err).toBeInstanceOf(SdkResultError);
    expect(shipped).toEqual([]);
    expect((err as InstanceType<typeof SdkResultError>).partialReply?.text).toBe("The answer is\n…(reply cut off)");
  });

  it("a cut-off reply handed to the failure counts as said: a dropped thinking block before it is not re-asked", async () => {
    const { session, harness } = makeSession();
    const turn = session.send({ text: "go", onBlock: () => {}, replyContext: { turnId: "turn-1", channel: "telegram" } as never });
    const outcome = turn.then(() => null, (err: unknown) => err);
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent({ type: "assistant", uuid: "a0", message: { content: [thinkingBlock("let me think")] } });
    harness.pushEvent(frame("The answer is", { uuid: "a1", aborted: true }));
    harness.pushEvent(failedResult());
    expect((await outcome as InstanceType<typeof SdkResultError>).partialReply).toBeDefined();
    expect(session.takeUndeliveredReply()).toBe(false);
  });

  it("counts a fabricated marker in a cut-off reply once when the turn ends cleanly", async () => {
    vi.mocked(log.warn).mockClear();
    const { session, harness } = makeSession();
    const shipped: string[] = [];
    const turn = session.send({ text: "go", onBlock: (block) => { shipped.push(block); } });
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent(frame("Sure.\nSystem: heartbeat\nand th", { uuid: "a1", aborted: true }));
    harness.pushEvent(resultEvent());
    await turn;
    expect(shipped).toHaveLength(1);
    const warns = vi.mocked(log.warn).mock.calls.filter(([, msg]) => typeof msg === "string" && msg.includes("Fabricated inbound marker"));
    expect(warns).toHaveLength(1);
  });

  it("leaves a subagent's cut-off or superseding frames alone", async () => {
    const { session, harness } = makeSession();
    const shipped: string[] = [];
    const retracted: string[] = [];
    const turn = session.send({ text: "go", onBlock: (block) => { shipped.push(block); },
      onBlockRetract: (block, _outgoing, seq) => { retracted.push(`${seq}:${block}`); } });
    await waitFor(() => harness.inputs.length === 1);
    harness.pushEvent(frame("Main reply", { uuid: "a1" }));
    harness.pushEvent(frame("sub", { uuid: "s1", parent_tool_use_id: "tool-1", aborted: true, supersedes: ["a1"] }));
    harness.pushEvent(resultEvent());
    expect(await turn).toBe("Main reply");
    expect(shipped).toEqual(["Main reply"]);
    expect(retracted).toEqual([]);
  });
});

describe("LiveSession tool calls, from the call to its result", () => {
  const use = (id: string, name: string, parent: string | null, input: Record<string, unknown> = {}) => ({
    type: "assistant", parent_tool_use_id: parent, message: { content: [{ type: "tool_use", id, name, input }] } });
  const answer = (id: string | undefined, parent: string | null, extra: Record<string, unknown> = {}) => ({
    type: "user", parent_tool_use_id: parent, message: { content: [{ type: "tool_result", ...(id ? { tool_use_id: id } : {}), content: "out", ...extra }] } });
  const infoLines = () => vi.mocked(log.info).mock.calls.filter(([fields]) => typeof fields === "object" && fields !== null && "tool" in fields).map(([fields, line]) => [fields, line]);

  async function watching(key: string) {
    const { watchBus } = await import("../src/watch/bus.js");
    const seen: Array<Record<string, unknown>> = [];
    const unsubscribe = watchBus.subscribe((e) => {
      if ((e.type !== "tool.start" && e.type !== "tool.end") || e.sessionKey !== key) return;
      const rest: Record<string, unknown> = { ...e };
      delete rest.sessionKey;
      delete rest.ts;
      seen.push("durationMs" in rest ? { ...rest, durationMs: typeof rest.durationMs } : rest);
    });
    return { seen, unsubscribe };
  }

  it("names a subagent's calls by the agent that made them, nested ones too, in the log and on the bus", async () => {
    const key = "telegram:-100777";
    const { seen, unsubscribe } = await watching(key);
    const session = new LiveSession({} as never, key);
    const harness = harnessRef.current!;
    const turn = session.send({ text: "go" });
    await flushMicrotasks();
    vi.mocked(log.info).mockClear();
    harness.pushEvent(use("a1", "Agent", null, { subagent_type: "Explore" }));
    harness.pushEvent(use("t2", "Read", "a1", { file_path: "/tmp/x" }));
    harness.pushEvent(use("a2", "Task", "a1", { subagent_type: "Plan" }));
    harness.pushEvent(use("t3", "Grep", "a2", { pattern: "x" }));
    harness.pushEvent(use("t4", "Read", "unknown-parent", { file_path: "/tmp/y" }));
    harness.pushEvent(answer("t3", "a2"));
    harness.pushEvent(answer("a2", "a1"));
    harness.pushEvent(answer("t2", "a1", { is_error: true }));
    harness.pushEvent(answer("a1", null));
    // Its Agent call answered: a late frame of that agent's is no longer named by its type.
    harness.pushEvent(use("t5", "Read", "a1", { file_path: "/tmp/z" }));
    harness.pushEvent(assistantEvent("done"));
    harness.pushEvent(resultEvent());
    await turn;
    unsubscribe();
    expect(seen.map((e) => [e.type, e.tool, e.toolUseId, e.agent, e.ok, e.durationMs])).toEqual([
      ["tool.start", "Agent", "a1", undefined, undefined, undefined],
      ["tool.start", "Read", "t2", "Explore", undefined, undefined],
      ["tool.start", "Task", "a2", "Explore", undefined, undefined],
      ["tool.start", "Grep", "t3", "Plan", undefined, undefined],
      ["tool.start", "Read", "t4", "subagent", undefined, undefined],
      ["tool.end", "Grep", "t3", "Plan", true, "number"],
      ["tool.end", "Task", "a2", "Explore", true, "number"],
      ["tool.end", "Read", "t2", "Explore", false, "number"],
      ["tool.end", "Agent", "a1", undefined, true, "number"],
      ["tool.start", "Read", "t5", "subagent", undefined, undefined],
    ]);
    expect(infoLines().map(([fields]) => fields)).toEqual([
      { tool: "Agent" }, { tool: "Read", agent: "Explore" }, { tool: "Task", agent: "Explore" }, { tool: "Grep", agent: "Plan" }, { tool: "Read", agent: "subagent" },
      { tool: "Grep", agent: "Plan" }, { tool: "Task", agent: "Explore" }, { tool: "Read", is_error: true, agent: "Explore" }, { tool: "Agent" },
      { tool: "Read", agent: "subagent" },
    ]);
    session.close();
  });

  it("a result is reported once under its call's name; one with no call on record, or no id, is unnamed and untimed", async () => {
    const key = "telegram:-100778";
    const { seen, unsubscribe } = await watching(key);
    const onToolResult = vi.fn();
    const onToolAnswered = vi.fn();
    const session = new LiveSession({} as never, key, undefined, { onToolResult, onToolAnswered });
    const harness = harnessRef.current!;
    const turn = session.send({ text: "go" });
    await flushMicrotasks();
    harness.pushEvent(use("t1", "Read", null));
    harness.pushEvent(answer("t1", null));
    harness.pushEvent(answer("t1", null, { is_error: true }));
    harness.pushEvent(answer("never-called", null));
    harness.pushEvent(answer(undefined, null));
    harness.pushEvent(assistantEvent("done"));
    harness.pushEvent(resultEvent());
    await turn;
    unsubscribe();
    expect(seen.filter((e) => e.type === "tool.end")).toEqual([
      { type: "tool.end", tool: "Read", toolUseId: "t1", ok: true, durationMs: "number" },
      { type: "tool.end", tool: "?", toolUseId: "t1", ok: false },
      { type: "tool.end", tool: "?", toolUseId: "never-called", ok: true },
      { type: "tool.end", tool: "?", ok: true },
    ]);
    expect(onToolResult.mock.calls).toEqual([["Read", "out", false, undefined], ["?", "out", true, undefined], ["?", "out", false, undefined], ["?", "out", false, undefined]]);
    expect(onToolAnswered.mock.calls).toEqual([["t1", false], ["t1", true], ["never-called", false]]);
    session.close();
  });

  it("tells each listener of a main-thread result in one order, and a subagent's result only the ones that hear of every call", async () => {
    const order: string[] = [];
    const { watchBus } = await import("../src/watch/bus.js");
    const unsubscribe = watchBus.subscribe((e) => { if (e.type === "tool.end" && e.sessionKey === "dm:order") order.push(`bus:${e.toolUseId}`); });
    const session = new LiveSession({} as never, "dm:order", undefined, {
      onToolAnswered: (id) => { order.push(`answered:${id}`); },
      onToolContent: (id) => { order.push(`content:${id}`); },
      onToolResult: (name) => { order.push(`result:${name}`); },
    });
    const harness = harnessRef.current!;
    const toolCalls = { started: (call: { id: string | undefined }) => { order.push(`turn-started:${call.id}`); }, answered: (result: { id: string }) => { order.push(`turn-answered:${result.id}`); } };
    const turn = session.send({ text: "go", toolCalls });
    await flushMicrotasks();
    harness.pushEvent(use("t1", "Read", null));
    harness.pushEvent(use("t2", "Read", "agent-1"));
    harness.pushEvent(answer("t1", null));
    harness.pushEvent(answer("t2", "agent-1"));
    harness.pushEvent(assistantEvent("done"));
    harness.pushEvent(resultEvent());
    await turn;
    unsubscribe();
    expect(order).toEqual([
      "turn-started:t1",
      "answered:t1", "content:t1", "turn-answered:t1", "bus:t1", "result:Read",
      "answered:t2", "bus:t2", "result:Read",
    ]);
    session.close();
  });

  it("a throwing answered-listener does not keep the rest from hearing of the result", async () => {
    const onToolResult = vi.fn();
    const session = new LiveSession({} as never, "dm:owner", undefined, { onToolAnswered: () => { throw new Error("listener blew up"); }, onToolResult });
    const harness = harnessRef.current!;
    const turn = session.send({ text: "go" });
    await flushMicrotasks();
    harness.pushEvent(use("t1", "Read", null));
    harness.pushEvent(answer("t1", null));
    harness.pushEvent(assistantEvent("done"));
    harness.pushEvent(resultEvent());
    await expect(turn).resolves.toBe("done");
    expect(onToolResult.mock.calls).toEqual([["Read", "out", false, undefined]]);
    session.close();
  });

  it("a Bash result belongs to the turn that issued the call only while that turn runs", async () => {
    const onToolResult = vi.fn();
    const session = new LiveSession({} as never, "dm:owner", undefined, { onToolResult });
    const harness = harnessRef.current!;
    const first: ReplyContext = { turnId: "turn-1", channel: "telegram" };
    const second: ReplyContext = { turnId: "turn-2", channel: "telegram" };
    const one = session.send({ text: "one", replyContext: first });
    await flushMicrotasks();
    harness.pushEvent(use("b1", "Bash", null, { command: "sleep 1" }));
    harness.pushEvent(use("b2", "Bash", null, { command: "sleep 2", run_in_background: true }));
    harness.pushEvent(use("r1", "Read", null));
    harness.pushEvent(use("b3", "Bash", "agent-1", { command: "sleep 3" }));
    harness.pushEvent(answer("b1", null));
    harness.pushEvent(answer("r1", null));
    harness.pushEvent(answer("b3", "agent-1"));
    harness.pushEvent(assistantEvent("done"));
    harness.pushEvent(resultEvent());
    await one;
    const two = session.send({ text: "two", replyContext: second });
    await flushMicrotasks();
    harness.pushEvent(answer("b2", null));
    harness.pushEvent(assistantEvent("done"));
    harness.pushEvent(resultEvent());
    await two;
    expect(onToolResult.mock.calls.map(([name, , , turn, call]) => [name, turn, (call as { command?: string } | undefined)?.command])).toEqual([
      ["Bash", first, "sleep 1"], ["Read", undefined, undefined], ["Bash", undefined, "sleep 3"], ["Bash", undefined, "sleep 2"]]);
    session.close();
  });

  it("keeps a Bash call's command after its result, a subagent's too, the most recent 256, cut at 64 KiB", async () => {
    const session = new LiveSession({} as never, "telegram:-100779");
    const harness = harnessRef.current!;
    const turn = session.send({ text: "go" });
    await flushMicrotasks();
    harness.pushEvent(use("first", "Bash", null, { command: "echo first" }));
    harness.pushEvent(answer("first", null));
    harness.pushEvent(use("inner", "Bash", "agent-1", { command: "echo inner" }));
    harness.pushEvent(use("read", "Read", null, { command: "not a shell" }));
    harness.pushEvent(use("odd", "Bash", null, { command: 7 }));
    harness.pushEvent(use("long", "Bash", null, { command: "x".repeat(70 * 1024) }));
    await waitFor(() => session.getToolCommand("long") !== undefined);
    expect(session.getToolCommand("first")).toBe("echo first");
    expect(session.getToolCommand("inner")).toBe("echo inner");
    expect(session.getToolCommand("read")).toBeUndefined();
    expect(session.getToolCommand("odd")).toBeUndefined();
    expect(session.getToolCommand("long")).toHaveLength(64 * 1024);
    for (let i = 0; i < 254; i++) harness.pushEvent(use(`fill-${i}`, "Bash", null, { command: `echo ${i}` }));
    await waitFor(() => session.getToolCommand("fill-253") !== undefined);
    expect(session.getToolCommand("first")).toBeUndefined();
    expect(session.getToolCommand("inner")).toBe("echo inner");
    harness.pushEvent(assistantEvent("done"));
    harness.pushEvent(resultEvent());
    await turn;
    session.close();
  });
});

// Where one turn's reply starts and where it is cleared: what a request
// resolves with holds what was said for it, and nothing said before or after.
describe("LiveSession: what a turn's reply holds", () => {
  const init = (uuids: string[] = []) => ({ type: "system", subtype: "init", session_id: "s", ...(uuids.length ? { user_message_uuids: uuids } : {}) });
  const named = (uuid: string | undefined) => ({ ...resultEvent(), user_message_uuids: [uuid] });
  const hiddenThinking = (text: string) => ({ type: "assistant", message: { content: [thinkingBlock(text)] } });
  const apiError = (text: string, error: string) => ({ ...assistantEvent(text), error });
  const settled = (p: Promise<string>) => p.then((value) => ({ value }), (error: unknown) => ({ error }));

  it("a result that is not the turn's own clears nothing: the reply keeps what was said before it", async () => {
    const { session, harness } = makeSession();
    const shipped: string[] = [];
    const turn = session.send({ text: "hello", onBlock: (block) => { shipped.push(block); } });
    await flushMicrotasks();
    harness.pushEvent(assistantEvent("First."));
    harness.pushEvent({ ...resultEvent(), num_turns: 0, result: "", origin: { kind: "task-notification" } });
    harness.pushEvent(assistantEvent("Second."));
    harness.pushEvent(named(harness.uuids[0]));
    await expect(turn).resolves.toBe("First.\nSecond.");
    expect(shipped).toEqual(["First.", "Second."]);
    session.close();
  });

  it("a compaction in the middle of a turn clears nothing", async () => {
    const { session, harness } = makeSession();
    const turn = session.send({ text: "hello" });
    await flushMicrotasks();
    harness.pushEvent(assistantEvent("Before."));
    harness.pushEvent({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 9, post_tokens: 1 } });
    harness.pushEvent(assistantEvent("After."));
    harness.pushEvent(resultEvent());
    await expect(turn).resolves.toBe("Before.\nAfter.");
    session.close();
  });

  it("a stopped turn's words, a reply it left cut off included, are not in the next turn's reply", async () => {
    const { session, harness } = makeSession();
    const shipped: string[] = [];
    const first = session.send({ text: "one", onBlock: (block) => { shipped.push(block); } });
    await flushMicrotasks();
    harness.pushEvent(assistantEvent("Working."));
    harness.pushEvent({ ...assistantEvent("Half a sen"), uuid: "a2", aborted: true });
    await flushMicrotasks(20);
    await session.stop();
    harness.pushEvent({ ...resultEvent(), subtype: "error_during_execution", is_error: true, user_message_uuids: [harness.uuids[0]] });
    const firstReply = await first;
    expect(firstReply).toBe("Working.\nHalf a sen\n…(reply cut off)");
    const shippedByFirst = shipped.length;
    const second = session.send({ text: "two", onBlock: (block) => { shipped.push(block); } });
    await flushMicrotasks();
    harness.pushEvent(assistantEvent("Fresh."));
    harness.pushEvent(named(harness.uuids[1]));
    await expect(second).resolves.toBe("Fresh.");
    expect(shipped.slice(shippedByFirst)).toEqual(["Fresh."]);
    session.close();
  });

  it("a steer that missed the turn starts its own with nothing of the turn before it", async () => {
    const { session, harness } = makeSession();
    const first = session.send({ text: "one" });
    await flushMicrotasks();
    const steered = session.steer({ text: "two" });
    await flushMicrotasks();
    harness.pushEvent(hiddenThinking("a reply written in thinking"));
    harness.pushEvent(assistantEvent("Answer one."));
    harness.pushEvent(resultEvent());
    await expect(first).resolves.toBe("Answer one.");
    // Its own turn said nothing: an empty reply, not the silence of the thinking block dropped a turn earlier.
    harness.pushEvent(resultEvent());
    await expect(steered).resolves.toBe(EMPTY_REPLY);
    session.close();
  });

  describe("a steer that missed the turn, after that turn's result", () => {
    /** A turn that ends on `frames` and its result, with a steer that missed it left to run its own. */
    async function afterTurn(frames: AnyEvent[]) {
      const made = makeSession();
      const first = settled(made.session.send({ text: "one" }));
      await flushMicrotasks();
      const steered = settled(made.session.steer({ text: "two" }));
      await flushMicrotasks();
      for (const frame of frames) made.harness.pushEvent(frame);
      made.harness.pushEvent(resultEvent());
      return { ...made, first: await first, steered };
    }

    it("the turn's model frames do not count as work of the steer's turn", async () => {
      const { session, harness, first, steered } = await afterTurn([assistantEvent("Answer one.")]);
      expect(first).toEqual({ value: "Answer one." });
      harness.pushEvent(apiError("API Error: 529", "overloaded"));
      harness.pushEvent({ ...resultEvent(), is_error: true });
      const { error } = await steered as { error: unknown };
      expect((error as InstanceType<typeof SdkResultError>).apiError).toEqual({ kind: "overloaded", nothingRan: true });
      session.close();
    });

    it("the turn's API error does not fail the steer's turn", async () => {
      const { session, harness, first, steered } = await afterTurn([apiError("API Error: 500", "server_error")]);
      expect(first).toHaveProperty("error");
      harness.pushEvent({ ...resultEvent(), result: "Fine." });
      await expect(steered).resolves.toEqual({ value: "Fine." });
      session.close();
    });

    it("the turn's frames do not make an empty result the steer's own", async () => {
      const { session, harness, first, steered } = await afterTurn([assistantEvent("Answer one.")]);
      expect(first).toEqual({ value: "Answer one." });
      harness.pushEvent({ ...resultEvent(), num_turns: 0, result: "" });
      await flushMicrotasks(20);
      expect(session.isBusy()).toBe(true);
      harness.pushEvent(assistantEvent("Answer two."));
      harness.pushEvent(resultEvent());
      await expect(steered).resolves.toEqual({ value: "Answer two." });
      session.close();
    });
  });

  describe("frames that reached no request, then a message", () => {
    // Frames arrive while the session has no request, and no result of
    // theirs comes before the next message is sent.
    it.each([
      ["its text is not in the message's reply", [assistantEvent("Nobody's words.")], [assistantEvent("Mine.")], { value: "Mine." }],
      ["its API error does not fail the message's turn", [apiError("API Error: 500", "server_error")], [{ ...resultEvent(), result: "Fine." }], { value: "Fine." }],
    ])("%s", async (_what, stray, own, outcome) => {
      const { session, harness } = makeSession();
      for (const event of stray) harness.pushEvent(event);
      await flushMicrotasks(20);
      const turn = settled(session.send({ text: "hello" }));
      await flushMicrotasks();
      for (const event of own) harness.pushEvent(event);
      if (!own.some((event) => event.type === "result")) harness.pushEvent(resultEvent());
      await expect(turn).resolves.toEqual(outcome);
      session.close();
    });

    it("its frame does not make an empty result the message's own", async () => {
      const { session, harness } = makeSession();
      harness.pushEvent(assistantEvent("Nobody's words."));
      await flushMicrotasks(20);
      const turn = session.send({ text: "hello" });
      await flushMicrotasks();
      harness.pushEvent({ ...resultEvent(), num_turns: 0, result: "" });
      await flushMicrotasks(20);
      expect(session.isBusy()).toBe(true);
      harness.pushEvent(assistantEvent("Mine."));
      harness.pushEvent(resultEvent());
      await expect(turn).resolves.toBe("Mine.");
      session.close();
    });

    it("its model frame does not count as work of the message's turn", async () => {
      const { session, harness } = makeSession();
      harness.pushEvent(assistantEvent("Nobody's words."));
      await flushMicrotasks(20);
      const turn = settled(session.send({ text: "hello" }));
      await flushMicrotasks();
      harness.pushEvent(apiError("API Error: 529", "overloaded"));
      harness.pushEvent({ ...resultEvent(), is_error: true });
      const { error } = await turn as { error: unknown };
      expect((error as InstanceType<typeof SdkResultError>).apiError).toEqual({ kind: "overloaded", nothingRan: true });
      session.close();
    });

    // Known wrong, recorded so a fix shows up here: the block was not this
    // turn's, so the turn said nothing and should resolve EMPTY_REPLY. When
    // the start of a turn clears the mark, change the expectation.
    it("a thinking block dropped there still makes the message's empty turn a silent one", async () => {
      const { session, harness } = makeSession();
      harness.pushEvent(hiddenThinking("a reply written in thinking"));
      await flushMicrotasks(20);
      const turn = session.send({ text: "hello" });
      await flushMicrotasks();
      harness.pushEvent(resultEvent());
      await expect(turn).resolves.toBe("NO_REPLY");
      session.close();
    });
  });

  describe("a message the CLI folds into a turn it started itself", () => {
    /** A CLI that names messages at init, a turn of its own under way, and `send`'s message waiting behind it. */
    async function parkedBehindCliTurn(before: AnyEvent[]) {
      const unowned: Array<Promise<string>> = [];
      const factory = () => {
        let resolve!: (response: string) => void, reject!: (err: Error) => void;
        unowned.push(new Promise<string>((res, rej) => { resolve = res; reject = rej; }));
        return { resolve, reject };
      };
      const session = new LiveSession({} as never, "dm:owner", factory);
      const harness = harnessRef.current!;
      const opening = session.send({ text: "opening" });
      await flushMicrotasks();
      for (const event of [init([harness.uuids[0]!]), assistantEvent("Hello."), named(harness.uuids[0])]) harness.pushEvent(event);
      await opening;
      harness.pushEvent(init());
      await flushMicrotasks(20);
      const waiting = settled(session.send({ text: "waiting" }));
      await flushMicrotasks();
      for (const event of before) harness.pushEvent(event);
      await flushMicrotasks(20);
      const uuid = harness.uuids[1]!;
      harness.pushEvent({ type: "user", isReplay: true, uuid, message: { content: [textBlock("waiting")] } });
      return { session, harness, waiting, unowned, uuid };
    }

    it("what the turn said before goes to the CLI's own turn, the rest to the message", async () => {
      const { session, harness, waiting, unowned, uuid } = await parkedBehindCliTurn([assistantEvent("The report.")]);
      harness.pushEvent(assistantEvent("Your answer."));
      harness.pushEvent(named(uuid));
      await expect(waiting).resolves.toEqual({ value: "Your answer." });
      await expect(unowned[0]).resolves.toBe("The report.");
      session.close();
    });

    it("a thinking block dropped before the fold does not make the message's empty reply a silent one", async () => {
      const { session, harness, waiting, unowned, uuid } = await parkedBehindCliTurn([hiddenThinking("the report, written in thinking")]);
      harness.pushEvent(named(uuid));
      await expect(waiting).resolves.toEqual({ value: EMPTY_REPLY });
      await expect(unowned[0]).resolves.toBe("NO_REPLY");
      session.close();
    });

    it("the model's frames before the fold still count as work of the turn the message ends with", async () => {
      const { session, harness, waiting, uuid } = await parkedBehindCliTurn([assistantEvent("The report.")]);
      harness.pushEvent(apiError("API Error: 529", "overloaded"));
      harness.pushEvent({ ...named(uuid), is_error: true });
      const { error } = await waiting as { error: unknown };
      expect((error as InstanceType<typeof SdkResultError>).apiError).toEqual({ kind: "overloaded", nothingRan: false });
      session.close();
    });

    it("an API error before the fold still fails the turn the message ends with", async () => {
      const { session, harness, waiting, uuid } = await parkedBehindCliTurn([apiError("API Error: 529", "overloaded")]);
      harness.pushEvent(named(uuid));
      const { error } = await waiting as { error: unknown };
      expect((error as InstanceType<typeof SdkResultError>).apiError).toEqual({ kind: "overloaded", nothingRan: true });
      session.close();
    });
  });
});
