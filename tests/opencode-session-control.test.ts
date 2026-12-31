// OpencodeSession on the fake host (world: helpers/opencode-session-world.ts): the inactivity
// timeout, stop, interrupt and steer, and the rule that nothing runs without a turn of
// Tomo's, each turn taking only its own execution.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReplyContext } from "../src/agent/turn-request.js";
import { QUERY_TIMEOUT_ERROR_PREFIX, SdkResultError, SteerDeclinedError, TurnInterruptedError } from "../src/agent/sdk-result.js";
import type { RuntimeSession } from "../src/runtime/session.js";
import { deny } from "../src/runtime/tool-gate.js";
import { CLOSE_SETTLE_MS, OpencodeSession as SessionClass } from "../src/runtime/opencode/session.js";
import { FakeOpencodeHost } from "./helpers/fake-opencode-host.js";
import { useOpencodeWorld, MODEL, prepareBlock, tick, request, type Opened, opened, turn, step } from "./helpers/opencode-session-world.js";

useOpencodeWorld();

describe("the inactivity timeout", () => {
  it("fails the turn with the timeout the manager keys on, and interrupts the execution so a hung command is killed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const o = await opened({ open: { timeoutMs: 5_000 } });
    const done = o.session.send({ text: "run it" });
    const outcome = done.catch((err: Error) => err);
    await tick();
    o.emit("session.execution.started");
    await tick();
    // Each event of the turn gives it a full window again.
    await vi.advanceTimersByTimeAsync(4_000);
    o.emit("session.tool.input.started", { id: "call_1", name: "shell" });
    await o.modelCall();
    await tick();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(o.session.isAlive()).toBe(true);
    expect(o.interrupts()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    const err = await outcome as Error;
    expect(err.message).toBe(`${QUERY_TIMEOUT_ERROR_PREFIX} 5 seconds`);
    expect(err).not.toBeInstanceOf(SdkResultError);
    expect(o.session.isAlive()).toBe(false);
    await tick();
    expect(o.interrupts()).toBe(1);
    await expect(o.gate()).rejects.toThrow("not one Tomo runs");
    // Nobody saw the execution end: the wait is bounded.
    await vi.advanceTimersByTimeAsync(CLOSE_SETTLE_MS);
    vi.useRealTimers();
    await o.session.whenClosed();
  });

  it("is not running while a block is being delivered", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const o = await opened({ open: { timeoutMs: 5_000 } });
    let release!: () => void;
    const done = o.session.send({ text: "hi", onBlock: () => new Promise<void>((resolve) => { release = resolve; }) });
    await tick();
    await o.modelCall();
    o.emit("session.text.ended", { text: "Slow channel." });
    o.emit("session.step.ended", step(1, 1));
    await tick();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(o.session.isAlive()).toBe(true);
    release();
    o.emit("session.execution.succeeded");
    await tick();
    vi.useRealTimers();
    await expect(done).resolves.toBe("Slow channel.");
    o.session.close();
  });
});

describe("stop, interrupt and steer", () => {
  let o: Opened;
  beforeEach(async () => { o = await opened(); });
  afterEach(() => { o.session.close(); });

  it("stop() interrupts the execution, and the turn resolves with what was said, marked stopped; the session stays", async () => {
    expect(await o.session.stop()).toBe("nothing-running");
    const replyContext: ReplyContext = { turnId: "t1", channel: "telegram" };
    const t = await turn(o, { text: "long job", replyContext });
    o.emit("session.text.ended", { text: "Starting." });
    await tick();
    expect(await o.session.stop()).toBe("stopped");
    expect(o.interrupts()).toBe(1);
    expect(t.settled()).toBe("pending");
    o.emit("session.execution.interrupted", { reason: "user" });
    await expect(t.done).resolves.toBe("Starting.");
    expect(replyContext.stopped).toBe(true);
    expect(replyContext.notRun).toBeUndefined();
    expect(o.session.isAlive()).toBe(true);

    const quiet: ReplyContext = { turnId: "t2", channel: "telegram" };
    const second = await turn(o, { text: "again", replyContext: quiet });
    await o.session.stop();
    o.emit("session.execution.interrupted", { reason: "user" });
    await expect(second.done).resolves.toBe("NO_REPLY");
    expect(quiet.stopped).toBe(true);
  });

  it("stop() that could not interrupt says so, and the turn is not taken for a stopped one", async () => {
    const replyContext: ReplyContext = { turnId: "t1", channel: "telegram" };
    const t = await turn(o, { text: "long job", replyContext });
    o.host.interruptError = new Error("host busy");
    expect(await o.session.stop()).toBe("still-running");
    o.host.interruptError = undefined;
    o.emit("session.execution.interrupted", { reason: "other" });
    await expect(t.done).rejects.toBeInstanceOf(SdkResultError);
    expect(replyContext.stopped).toBeUndefined();
  });

  it("stop() in the same tick as send(): the turn is stopped before it starts, and the next one runs", async () => {
    const replyContext: ReplyContext = { turnId: "t-now", channel: "telegram" };
    const onNotRun = vi.fn();
    const done = o.session.send({ text: "never sent", replyContext, onNotRun });
    expect(await o.session.stop()).toBe("stopped");
    expect(await done).toBe("NO_REPLY");
    expect(replyContext.stopped).toBe(true);
    // This attempt ran nothing (whether the request did is the dispatch's: ReplyContext.notRun).
    expect(onNotRun).toHaveBeenCalledTimes(1);
    await tick();
    expect(o.prompts()).toEqual([]);
    expect(o.session.isBusy()).toBe(false);
    // Nothing to stop now.
    expect(await o.session.stop()).toBe("nothing-running");
    const next = await turn(o, { text: "the next one" });
    o.emit("session.text.ended", { text: "ran" });
    o.emit("session.execution.succeeded");
    expect(await next.done).toBe("ran");
    expect(o.prompts().map((prompt) => prompt.text)).toEqual(["the next one"]);
  });

  it("a send its dispatch abandons while it waits behind another turn never takes the session: TurnInterruptedError, its prompt never sent (a stopped task, F11)", async () => {
    const first = await turn(o, { text: "running" });
    let abandoned = false;
    const waiting = o.session.send({ text: "never sent", abandoned: () => abandoned }).catch((err: Error) => err);
    await tick();
    abandoned = true;
    o.emit("session.text.ended", { text: "done" });
    o.emit("session.execution.succeeded");
    expect(await first.done).toBe("done");
    expect(await waiting).toBeInstanceOf(TurnInterruptedError);
    await tick();
    expect(o.prompts().map((prompt) => prompt.text)).toEqual(["running"]);
    expect(o.session.isBusy()).toBe(false);
  });

  it("stop() before the prompt was sent: it is never sent, and the turn ends as stopped", async () => {
    const replyContext: ReplyContext = { turnId: "t-early", channel: "telegram" };
    const onNotRun = vi.fn();
    const done = o.session.send({ text: "never sent", replyContext, onNotRun });
    for (let i = 0; i < 50 && !o.session.isBusy(); i++) await Promise.resolve();
    expect(o.session.isBusy()).toBe(true);
    expect(o.prompts()).toEqual([]);
    expect(await o.session.stop()).toBe("stopped");
    expect(await done).toBe("NO_REPLY");
    expect(replyContext.stopped).toBe(true);
    // This attempt ran nothing (whether the request did is the dispatch's: ReplyContext.notRun).
    expect(onNotRun).toHaveBeenCalledTimes(1);
    await tick();
    expect(o.prompts()).toEqual([]);
    expect(o.session.isAlive()).toBe(true);
    expect(o.session.isBusy()).toBe(false);
  });

  it("stop() while the prompt call is still out interrupts again once the host has the prompt", async () => {
    let admit!: () => void;
    o.host.promptGate = new Promise<void>((resolve) => { admit = resolve; });
    const done = o.session.send({ text: "hi" });
    await tick();
    expect(o.prompts()).toHaveLength(1);
    expect(await o.session.stop()).toBe("stopped");
    expect(o.interrupts()).toBe(1);
    admit();
    await tick();
    // The first interrupt found nothing to interrupt.
    expect(o.interrupts()).toBe(2);
    o.emit("session.execution.started");
    o.emit("session.execution.interrupted", { reason: "user" });
    expect(await done).toBe("NO_REPLY");
  });

  it("closed while the prompt call is still out: not settled before the call returned, and what it started is interrupted", async () => {
    let admit!: () => void;
    o.host.promptGate = new Promise<void>((resolve) => { admit = resolve; });
    const done = o.session.send({ text: "hi" }).catch((err: unknown) => err);
    await tick();
    o.session.close();
    await done;
    let settled = false;
    void o.session.whenClosed().then(() => { settled = true; });
    await tick();
    expect(settled).toBe(false);
    expect(o.interrupts()).toBe(1);
    admit();
    await tick();
    expect(o.interrupts()).toBe(2);
    o.emit("session.execution.interrupted", { reason: "user" });
    await o.session.whenClosed();
    expect(settled).toBe(true);
  });

  it("a prompt call that fails after its execution started does not free the session: the turn ends with the execution", async () => {
    let admit!: () => void;
    o.host.promptGate = new Promise<void>((resolve) => { admit = resolve; });
    let handedOff = 0;
    const done = o.session.send({ text: "hi", onPromptHandedOff: () => { handedOff += 1; } });
    let state = "pending";
    done.then(() => { state = "resolved"; }, () => { state = "rejected"; });
    await tick();
    o.emit("session.execution.started");
    await tick();
    o.host.promptError = new Error("connection reset");
    // A Stop whose interrupt came before the host reported anything is repeated now.
    expect(await o.session.stop()).toBe("stopped");
    admit();
    await tick();
    expect(o.interrupts()).toBe(2);
    expect(state).toBe("pending");
    expect(o.session.isBusy()).toBe(true);
    expect(handedOff).toBe(1);
    await o.modelCall();
    o.emit("session.step.started", { model: MODEL });
    o.emit("session.text.ended", { text: "ran anyway" });
    o.emit("session.execution.interrupted", { reason: "user" });
    expect(await done).toBe("ran anyway");
  });

  it("its events ending under a turn the host has: an error result, never 'Session is closed' (that would run the message again)", async () => {
    const t = await turn(o);
    const outcome = t.done.catch((err: unknown) => err);
    // The pump stops under the session, with nobody having closed it.
    await (await (o.runtime as unknown as { started: Promise<{ pump: { stop(): Promise<void> } }> }).started).pump.stop();
    const failed = await outcome;
    expect(failed).toBeInstanceOf(SdkResultError);
    expect((failed as Error).message).not.toBe("Session is closed");
    expect((failed as SdkResultError).errors[0]).toContain("event queue ended");
    expect(o.session.isAlive()).toBe(false);
  });

  it("a conversation prepared again while a session on it is open: the earlier one is retired, turn and execution, before the new binding", async () => {
    const t = await turn(o);
    const outcome = t.done.catch((err: unknown) => err);
    const again = o.runtime.prepare(request({ resumeId: o.id, gates: () => [{ name: "second", gate: () => deny("the second session's gate") }] }));
    const failed = await outcome;
    expect(failed).toBeInstanceOf(SdkResultError);
    expect((failed as SdkResultError).errors[0]).toContain("prepared again");
    expect(o.session.isAlive()).toBe(false);
    expect(o.interrupts()).toBe(1);
    await tick();
    // Not bound again until the earlier execution was seen to end.
    await expect(o.gate()).rejects.toThrow("not one Tomo runs");
    o.emit("session.execution.interrupted", { reason: "user" });
    const second = await again;
    expect(second.sessionID).toBe(o.id);
    // A prepared session nobody opened is retired by the next prepare too.
    // Two at once on one conversation run one after the other: the later one's rules and environment are the last set.
    let letGo!: () => void;
    const realEnvironment = o.host.sessions.environment;
    let held = 0;
    const asked: string[] = [];
    o.host.sessions.environment = async (input) => { asked.push(String(input.variables.WHOSE)); if (held++ === 0) await new Promise<void>((resolve) => { letGo = resolve; }); return realEnvironment(input); };
    const slow = o.runtime.prepare(request({ resumeId: o.id, shellEnv: () => ({ WHOSE: "earlier" }) }));
    await tick();
    const later = o.runtime.prepare(request({ resumeId: o.id, shellEnv: () => ({ WHOSE: "later" }) }));
    await tick();
    // The later one has not touched the host while the earlier one's call is out.
    expect(asked).toEqual(["earlier"]);
    letGo();
    const earlier = await slow;
    const third = await later;
    expect(o.host.environments.get(o.id)).toMatchObject({ WHOSE: "later" });
    expect(() => o.runtime.open({ prepared: earlier, timeoutMs: 1_000, showThinking: false, prepareBlock: prepareBlock(false) })).toThrow("already opened or given back");
    const live = o.runtime.open({ prepared: third, timeoutMs: 60_000, showThinking: false, prepareBlock: prepareBlock(false) });
    await tick();
    expect(live.isAlive()).toBe(true);
    live.close();
    await tick();
    expect(() => o.runtime.open({ prepared: second, timeoutMs: 1_000, showThinking: false, prepareBlock: prepareBlock(false) })).toThrow("already opened or given back");
  });

  it("closed with a prompt call that outlasts the wait: the conversation is not opened again until it returned, and what it started is interrupted", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let admit!: () => void;
    o.host.promptGate = new Promise<void>((resolve) => { admit = resolve; });
    const done = o.session.send({ text: "hi" }).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(0);
    o.session.close();
    await done;
    await vi.advanceTimersByTimeAsync(CLOSE_SETTLE_MS * 2);
    await o.session.whenClosed();
    expect(o.interrupts()).toBe(1);
    vi.useRealTimers();
    // Its interrupt, when it comes, must not hit a turn of a new session on the same conversation.
    await expect(o.runtime.prepare(request({ resumeId: o.id }))).rejects.toThrow("an earlier prompt to the host has not returned");
    await expect(o.harness.fire("session context", { sessionID: o.id, system: [], tools: {} })).rejects.toThrow("not one Tomo runs");
    admit();
    await tick();
    expect(o.interrupts()).toBe(2);
    const again = await o.runtime.prepare(request({ resumeId: o.id }));
    again.discard();
  });

  it("interrupt(err) rejects the turn with that error and retires the session", async () => {
    const t = await turn(o);
    const reason = new Error("Turn stopped by /rewind.");
    o.session.interrupt(reason);
    await expect(t.done).rejects.toBe(reason);
    expect(o.session.isAlive()).toBe(false);
    await tick();
    expect(o.interrupts()).toBe(1);
  });

  it("steer() runs as a turn of its own when idle, and declines while a turn is in flight", async () => {
    const handedOff = vi.fn();
    const holds = vi.fn();
    const idle = o.session.steer({ text: "first", join: { replyContext: { turnId: "t1", channel: "telegram" }, onPromptHandedOff: handedOff }, onModelHolds: holds });
    await tick();
    expect(o.prompts().map((prompt) => prompt.text)).toEqual(["first"]);
    expect(handedOff).toHaveBeenCalledTimes(1);
    expect(holds.mock.calls).toEqual([[true, true]]);
    const declined = vi.fn();
    await expect(o.session.steer({ text: "second", onModelHolds: declined })).rejects.toBeInstanceOf(SteerDeclinedError);
    expect(declined).not.toHaveBeenCalled();
    expect(o.prompts()).toHaveLength(1);
    expect(o.session.steeredRequestCount()).toBe(0);
    o.emit("session.execution.started");
    o.emit("session.execution.succeeded");
    await idle;
    expect(holds.mock.calls).toEqual([[true, true], [false, false]]);
    // The owner's browser input goes through the queue, never around it.
    await expect(o.session.steer({ text: "web", join: { replyContext: { turnId: "t2", channel: "web" } } })).rejects.toBeInstanceOf(SteerDeclinedError);
    expect(o.prompts()).toHaveLength(1);
  });

  it("keeps the manager's bookkeeping: idle and turn-start waits, activity, the interactive flag, the id", async () => {
    expect(o.session.getSessionId()).toBe(o.id);
    const asManaged: RuntimeSession = o.session;
    expect(asManaged.tasks).toBeUndefined();
    expect(asManaged.tooling).toBeUndefined();
    expect(await o.session.waitForTurnStart(20)).toBe(false);
    const waiting = o.session.waitForTurnStart(5_000);
    const before = o.session.lastActivityAt();
    const t = await turn(o, { text: "hi", replyContext: { turnId: "t1", channel: "telegram", interactive: true } });
    expect(await waiting).toBe(true);
    expect(o.session.isInteractiveTurn()).toBe(true);
    expect(o.session.lastActivityAt()).toBeGreaterThanOrEqual(before);
    let idle = false;
    void o.session.waitForIdle().then(() => { idle = true; });
    await tick();
    expect(idle).toBe(false);
    o.emit("session.execution.succeeded");
    await t.done;
    await tick();
    expect(idle).toBe(true);
    expect(o.session.isInteractiveTurn()).toBe(false);
  });
});

describe("nothing runs without a turn of Tomo's", () => {
  let o: Opened;
  beforeEach(async () => { o = await opened(); });
  afterEach(() => { o.session.close(); });

  it("bars the session's tools unless a turn is in flight", async () => {
    await expect(o.gate()).rejects.toThrow("Tools are not available on this turn.");
    const t = await turn(o);
    await expect(o.gate()).resolves.toBeDefined();
    o.emit("session.execution.succeeded");
    await t.done;
    await expect(o.gate()).rejects.toThrow("Tools are not available on this turn.");
  });

  it("still bars a turn the request itself bars", async () => {
    let barred = true;
    const own = await opened({ request: { barred: () => barred } });
    const t = await turn(own);
    await expect(own.gate()).rejects.toThrow("Tools are not available on this turn.");
    barred = false;
    await expect(own.gate()).resolves.toBeDefined();
    own.emit("session.execution.succeeded");
    await t.done;
    own.session.close();
  });

  it("interrupts an execution nobody prompted and delivers nothing of it", async () => {
    const shipped: string[] = [];
    const t = await turn(o, { text: "hi", onBlock: (block) => { shipped.push(block); } });
    o.emit("session.text.ended", { text: "Mine." });
    o.emit("session.execution.succeeded");
    await t.done;

    o.emit("session.execution.started");
    o.emit("session.text.ended", { text: "Nobody asked." });
    o.emit("session.tool.success", { id: "call_9", content: [{ type: "text", text: "ran" }] });
    o.emit("session.execution.succeeded");
    await tick();
    expect(o.interrupts()).toBe(1);
    expect(shipped).toEqual(["Mine."]);
    expect(o.toolResults).toEqual([]);
    expect(o.rows).toHaveLength(1);
    expect(o.session.isAlive()).toBe(true);
    expect(o.session.isBusy()).toBe(false);
  });

  it("a command left in the background: cancelled, the turn fails loudly and the session closes", async () => {
    const t = await turn(o);
    await o.harness.fire("tool execute.after", { tool: "shell", sessionID: o.id, status: "completed", result: { content: [], metadata: { status: "running", shellID: "sh_left" } } });
    const failed = await t.done.catch((err: unknown) => err);
    expect(failed).toBeInstanceOf(SdkResultError);
    expect((failed as SdkResultError).message).toContain("left running in the background");
    expect((failed as SdkResultError).errors).toEqual(["background shell sh_left"]);
    await tick();
    expect(o.host.calls.filter(([name]) => name === "experimental.job.cancel").map(([, input]) => input)).toEqual([{ id: "sh_left" }]);
    expect(o.interrupts()).toBe(1);
    expect(o.session.isAlive()).toBe(false);
    // What OpenCode then starts to report the cancellation finds no binding.
    await expect(o.modelCall()).rejects.toThrow("not one Tomo runs");
  });

  it("the model answered without the plugin being asked for the prompt: the turn fails and the session closes", async () => {
    const done = o.session.send({ text: "hi", onBlock: () => { throw new Error("must not ship"); } });
    const outcome = done.catch((err: unknown) => err);
    await tick();
    o.emit("session.execution.started");
    o.emit("session.step.started", { model: MODEL });
    await tick();
    expect(o.session.isAlive()).toBe(true);
    o.emit("session.text.ended", { text: "From a host with no gate." });
    const failed = await outcome;
    expect(failed).toBeInstanceOf(SdkResultError);
    expect((failed as SdkResultError).errors[0]).toContain("plugin is not active");
    expect(o.session.isAlive()).toBe(false);
    await tick();
    expect(o.interrupts()).toBe(1);
  });

  it("does not prompt when the plugin is not live in the workspace: the turn is refused and the session closes", async () => {
    const first = await turn(o);
    o.emit("session.execution.succeeded");
    await first.done;
    // OpenCode took the hooks out (a reload, an unload).
    o.harness.cleanup();
    let handedOff = false;
    const blocks: string[] = [];
    const failed = await o.session.send({ text: "again", onPromptHandedOff: () => { handedOff = true; }, onBlock: async (text) => { blocks.push(text); } }).catch((err: unknown) => err);
    // "Session is closed" and never handed over: the caller may run the message on a new session, which waits for the plugin.
    expect(failed).toBeInstanceOf(Error);
    expect(failed).not.toBeInstanceOf(SdkResultError);
    expect((failed as Error).message).toBe("Session is closed");
    expect(handedOff).toBe(false);
    expect(o.prompts().map((prompt) => prompt.text)).toEqual(["hi"]);
    expect(blocks).toEqual([]);
    expect(o.session.isAlive()).toBe(false);
    await expect(o.gate()).rejects.toThrow();
  });

  it("a permission question the plugin did not decide: the turn fails with an error result, nothing more is delivered, the execution is interrupted and the session closes", async () => {
    const blocks: string[] = [];
    const t = await turn(o, { text: "hi", onBlock: async (text) => { blocks.push(text); } });
    const outcome = t.done.catch((err: unknown) => err);
    o.emit("session.tool.input.started", { id: "call_1", name: "shell" });
    o.host.emit("permission.asked", { sessionID: o.id, id: "per_1", action: "shell", resources: ["rm -rf x"] });
    await tick();
    const failed = await outcome;
    expect(failed).toBeInstanceOf(SdkResultError);
    expect(failed).toMatchObject({ subtype: "error_during_execution" });
    expect((failed as SdkResultError).errors[0]).toContain("did not decide a tool call (shell)");
    // The pump said no to the question, so the call does not run.
    expect(o.host.calls.filter(([name]) => name === "permission.reply").map(([, input]) => input)).toEqual([{ sessionID: o.id, requestID: "per_1", decision: "reject" }]);
    expect(o.interrupts()).toBe(1);
    expect(o.session.isAlive()).toBe(false);
    // What the execution says afterwards reaches nobody.
    o.emit("session.text.ended", { text: "done anyway" });
    o.emit("session.execution.succeeded");
    await tick();
    expect(blocks).toEqual([]);
    await expect(o.gate()).rejects.toThrow();
  });

  it("a permission question while no turn is in flight closes the session too", async () => {
    o.host.emit("permission.asked", { sessionID: o.id, id: "per_2", action: "read", resources: ["x"] });
    await tick();
    expect(o.session.isAlive()).toBe(false);
    expect(o.interrupts()).toBe(0);
    await expect(o.session.send({ text: "hi" })).rejects.toThrow("Session is closed");
  });

  it("checks the plugin for every model call of a turn: a later call the plugin was not asked about delivers nothing", async () => {
    const blocks: string[] = [];
    const t = await turn(o, { text: "hi", onBlock: async (text) => { blocks.push(text); } });
    const outcome = t.done.catch((err: unknown) => err);
    o.emit("session.text.ended", { text: "first call" });
    o.emit("session.step.ended", step(1, 1));
    // The second model call, with no context hook before it: the plugin went away in between.
    o.emit("session.step.started", { model: MODEL });
    o.emit("session.text.ended", { text: "second call, without Tomo's prompt" });
    await tick();
    const failed = await outcome;
    expect(failed).toBeInstanceOf(SdkResultError);
    expect((failed as SdkResultError).errors[0]).toContain("plugin is not active");
    expect(blocks).toEqual(["first call"]);
    expect(o.session.isAlive()).toBe(false);
  });

  it("a turn whose every model call the plugin was asked about goes through", async () => {
    const blocks: string[] = [];
    const t = await turn(o, { text: "hi", onBlock: async (text) => { blocks.push(text); } });
    o.emit("session.text.ended", { text: "one" });
    await o.modelCall();
    o.emit("session.step.started", { model: MODEL });
    o.emit("session.text.ended", { text: "two" });
    o.emit("session.execution.succeeded");
    await t.done;
    expect(blocks).toEqual(["one", "two"]);
  });

  it("checks the plugin again on every turn", async () => {
    const first = await turn(o);
    o.emit("session.execution.succeeded");
    await first.done;
    const second = o.session.send({ text: "again" });
    const outcome = second.catch((err: unknown) => err);
    await tick();
    o.emit("session.step.ended", step(1, 1));
    expect(await outcome).toBeInstanceOf(SdkResultError);
  });

  it("the event stream lost during a turn fails that turn and closes the session; lost while idle changes nothing", async () => {
    o.host.endStream();
    await tick();
    expect(o.session.isAlive()).toBe(true);

    const other = await opened();
    const done = other.session.send({ text: "hi" });
    const outcome = done.catch((err: unknown) => err);
    await tick();
    other.host.failStream(new Error("stream reset"));
    const failed = await outcome;
    expect(failed).toBeInstanceOf(SdkResultError);
    expect(failed).toMatchObject({ subtype: "error_during_execution", errors: ["stream reset"] });
    expect((failed as Error).message).toContain("event stream was lost");
    expect(other.session.isAlive()).toBe(false);
    await other.runtime.shutdown();
  });

  it("a turn sent while the stream is down waits for it, however many tries to subscribe again fail: its prompt goes out once attached", async () => {
    // If this fails, every failed try to subscribe again reports `lost` and fails a turn nothing of which was sent.
    o.host.endStream();
    await tick();
    o.host.subscribeError = new Error("still down");
    const done = o.session.send({ text: "hi" });
    const outcome = done.then(() => "ended", (err: unknown) => String(err));
    await vi.waitFor(() => expect(o.host.subscribeError).toBeUndefined(), { timeout: 5_000 });
    await tick();
    expect(o.session.isAlive()).toBe(true);
    expect(o.host.calls.filter(([name]) => name === "sessions.prompt")).toHaveLength(0);
    await vi.waitFor(() => expect(o.host.calls.filter(([name]) => name === "sessions.prompt")).toHaveLength(1), { timeout: 5_000 });
    expect(o.session.isAlive()).toBe(true);
    // Sent now: a loss from here on does fail it.
    o.host.failStream(new Error("stream reset"));
    expect(await outcome).toContain("event stream was lost");
  }, 15_000);

  it("ends with the pump: a session whose events stopped is not alive", async () => {
    const t = await turn(o);
    await o.runtime.shutdown();
    await expect(t.done).rejects.toThrow("Session is closed");
    expect(o.session.isAlive()).toBe(false);
  });
});

describe("a turn takes only its own execution (session.ts, A TURN TAKES ONLY ITS OWN EXECUTION)", () => {
  let o: Opened;
  beforeEach(async () => { o = await opened(); o.host.promptIds = true; });
  afterEach(() => { o.session.close(); });

  /** A turn sent, its prompt admitted (`msg_prompt<n>`), and nothing of any execution seen yet. */
  async function sent(text: string): Promise<{ done: Promise<string>; settled: () => string }> {
    let state = "pending";
    const done = o.session.send({ text });
    done.then(() => { state = "resolved"; }, () => { state = "rejected"; });
    await tick();
    return { done, settled: () => state };
  }
  /** The turn's own execution: it delivers `inboxID` first, says `text` and succeeds. */
  async function ownExecution(inboxID: string | undefined, text: string): Promise<void> {
    o.emit("session.execution.started");
    if (inboxID) o.emit("session.inbox.delivered", { inboxID });
    await o.modelCall();
    o.emit("session.step.started", { model: { ...MODEL, variant: "default" } });
    o.emit("session.text.ended", { text });
    o.emit("session.step.ended", step(1, 1));
    o.emit("session.execution.succeeded");
    await tick();
  }

  it("a turn that claims the session while an execution nobody prompted is still ending does not take that end", async () => {
    // A compaction asked for while idle: enqueued, started (interrupted: no turn), and not ended yet.
    o.emit("session.inbox.enqueued", { inboxID: "msg_compaction", item: { type: "compaction" } });
    o.emit("session.execution.started");
    await tick();
    const t = await sent("hello");
    o.emit("session.inbox.delivered", { inboxID: "msg_compaction" });
    o.emit("session.execution.failed", { error: { message: "OpenCode's own compaction is refused" } });
    await tick();
    expect(t.settled()).toBe("pending");
    await ownExecution("msg_prompt1", "Mine.");
    await expect(t.done).resolves.toBe("Mine.");
  });

  it("an execution that starts in the turn and delivers an item that is not the turn's: its events and end go to no turn", async () => {
    const shipped: string[] = [];
    let state = "pending";
    const done = o.session.send({ text: "hello", onBlock: (block) => { shipped.push(block); } });
    done.then(() => { state = "resolved"; }, () => { state = "rejected"; });
    await tick();
    // Enqueued with the turn in flight, but not a user prompt: not the turn's.
    o.emit("session.inbox.enqueued", { inboxID: "msg_compaction", item: { type: "compaction" } });
    o.emit("session.execution.started");
    o.emit("session.inbox.delivered", { inboxID: "msg_compaction" });
    o.emit("session.text.ended", { text: "Not mine." });
    o.emit("session.execution.failed", { error: { message: "refused" } });
    await tick();
    expect(state).toBe("pending");
    // Once the turn's prompts are all back with their ids, an item that is none of them is not the turn's either.
    o.emit("session.execution.started");
    o.emit("session.inbox.delivered", { inboxID: "msg_somebody" });
    o.emit("session.execution.interrupted", { reason: "user" });
    await tick();
    expect(state).toBe("pending");
    o.emit("session.inbox.enqueued", { inboxID: "msg_prompt1", item: { type: "user" } });
    await ownExecution("msg_prompt1", "Mine.");
    await expect(done).resolves.toBe("Mine.");
    expect(shipped).toEqual(["Mine."]);
    expect(o.rows).toHaveLength(1);
  });

  it("waits for the id of a prompt still out to tell, but not past the bound: then the execution is the turn's", async () => {
    let admit!: () => void;
    o.host.promptGate = new Promise<void>((resolve) => { admit = resolve; });
    const t = await sent("hello");
    // Admitted later: the item turns out to be the turn's.
    o.emit("session.execution.started");
    o.emit("session.inbox.delivered", { inboxID: "msg_prompt1" });
    await tick();
    admit();
    await tick();
    await o.modelCall();
    o.emit("session.step.started", { model: { ...MODEL, variant: "default" } });
    o.emit("session.text.ended", { text: "Mine." });
    o.emit("session.step.ended", step(1, 1));
    o.emit("session.execution.succeeded");
    await expect(t.done).resolves.toBe("Mine.");

    // A prompt call that never returns: told after the bound, as the turn's.
    o.host.promptGate = new Promise<void>(() => {});
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const second = o.session.send({ text: "again" });
    await vi.advanceTimersByTimeAsync(0);
    o.emit("session.execution.started");
    o.emit("session.inbox.delivered", { inboxID: "msg_unknown" });
    await vi.advanceTimersByTimeAsync(4_000);
    // Not decided before the bound: what comes meanwhile waits behind it.
    o.emit("session.step.started", { model: { ...MODEL, variant: "default" } });
    await vi.advanceTimersByTimeAsync(1_500);
    vi.useRealTimers();
    await o.modelCall();
    o.emit("session.text.ended", { text: "Again." });
    o.emit("session.step.ended", step(1, 1));
    o.emit("session.execution.succeeded");
    await tick();
    await expect(second).resolves.toBe("Again.");
  });

  it("the turn's own item delivered into an execution that was not its own makes it the turn's", async () => {
    o.emit("session.inbox.enqueued", { inboxID: "msg_other", item: { type: "user" } });
    o.emit("session.execution.started");
    await tick();
    const t = await sent("hello");
    o.emit("session.inbox.delivered", { inboxID: "msg_prompt1" });
    await o.modelCall();
    o.emit("session.step.started", { model: { ...MODEL, variant: "default" } });
    o.emit("session.text.ended", { text: "Mine." });
    o.emit("session.step.ended", step(1, 1));
    o.emit("session.execution.succeeded");
    await expect(t.done).resolves.toBe("Mine.");
  });

  it("an execution not the turn's whose end is never seen ends at the next start: the turn's own execution is not lost", async () => {
    o.emit("session.inbox.enqueued", { inboxID: "msg_other", item: { type: "user" } });
    o.emit("session.execution.started");
    await tick();
    const t = await sent("hello");
    // No end of it is ever seen; the host starts the next one, which delivers nothing the turn could tell by.
    await ownExecution(undefined, "Mine.");
    await expect(t.done).resolves.toBe("Mine.");
  });

  it("an item enqueued while no turn was in flight is told at once as not the turn's, with the turn's prompt still out", async () => {
    o.emit("session.inbox.enqueued", { inboxID: "msg_other", item: { type: "user" } });
    await tick();
    let admit!: () => void;
    o.host.promptGate = new Promise<void>((resolve) => { admit = resolve; });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let state = "pending";
    const done = o.session.send({ text: "hello" });
    done.then(() => { state = "resolved"; }, () => { state = "rejected"; });
    await vi.advanceTimersByTimeAsync(0);
    o.emit("session.execution.started");
    o.emit("session.inbox.delivered", { inboxID: "msg_other" });
    o.emit("session.execution.failed", { error: { message: "not the turn's" } });
    // Past the bound with the prompt call still out: nothing to wait for, it was known.
    await vi.advanceTimersByTimeAsync(6_000);
    vi.useRealTimers();
    expect(state).toBe("pending");
    admit();
    await tick();
    await ownExecution("msg_prompt1", "Mine.");
    await expect(done).resolves.toBe("Mine.");
  });

  it("the turn's own item delivered into an execution that was not its own before its prompt call returned: the id is waited for, and the execution is the turn's", async () => {
    o.emit("session.inbox.enqueued", { inboxID: "msg_other", item: { type: "user" } });
    o.emit("session.execution.started");
    await tick();
    let admit!: () => void;
    o.host.promptGate = new Promise<void>((resolve) => { admit = resolve; });
    const t = await sent("hello");
    o.emit("session.inbox.delivered", { inboxID: "msg_prompt1" });
    await tick();
    admit();
    await tick();
    await o.modelCall();
    o.emit("session.step.started", { model: { ...MODEL, variant: "default" } });
    o.emit("session.text.ended", { text: "Mine." });
    o.emit("session.step.ended", step(1, 1));
    o.emit("session.execution.succeeded");
    await expect(t.done).resolves.toBe("Mine.");
  });

  it("Stop while an execution that is not the turn's runs: sent again once the turn's own execution runs, and the turn ends as stopped", async () => {
    o.emit("session.inbox.enqueued", { inboxID: "msg_compaction", item: { type: "compaction" } });
    o.emit("session.execution.started");
    await tick();
    const before = o.interrupts();
    const t = await sent("hello");
    expect(await o.session.stop()).toBe("stopped");
    expect(o.interrupts()).toBe(before + 1);
    // That interrupt hit the foreign execution: its end is no turn's.
    o.emit("session.inbox.delivered", { inboxID: "msg_compaction" });
    o.emit("session.execution.interrupted", { reason: "user" });
    await tick();
    expect(t.settled()).toBe("pending");
    // The turn's own execution starts: the Stop is sent again.
    o.emit("session.execution.started");
    o.emit("session.inbox.delivered", { inboxID: "msg_prompt1" });
    await tick();
    expect(o.interrupts()).toBe(before + 2);
    o.emit("session.execution.interrupted", { reason: "user" });
    await expect(t.done).resolves.toBe("NO_REPLY");
  });

  it("Stop whose interrupt call is still out when the turn's own execution is told: that execution is interrupted too", async () => {
    o.emit("session.inbox.enqueued", { inboxID: "msg_compaction", item: { type: "compaction" } });
    o.emit("session.execution.started");
    await tick();
    const before = o.interrupts();
    const t = await sent("hello");
    let release!: () => void;
    o.host.interruptGate = new Promise<void>((resolve) => { release = resolve; });
    const stopping = o.session.stop();
    await tick();
    expect(o.interrupts()).toBe(before + 1);
    o.emit("session.inbox.delivered", { inboxID: "msg_compaction" });
    o.emit("session.execution.interrupted", { reason: "user" });
    // The turn's own execution is told while the Stop's call has not returned.
    o.emit("session.execution.started");
    o.emit("session.inbox.delivered", { inboxID: "msg_prompt1" });
    await tick();
    expect(o.interrupts()).toBe(before + 2);
    release();
    o.host.interruptGate = undefined;
    await expect(stopping).resolves.toBe("stopped");
    o.emit("session.execution.interrupted", { reason: "user" });
    await expect(t.done).resolves.toBe("NO_REPLY");
  });

  it("Stop while the item an execution delivers is being told, and it is not the turn's: the turn's own execution is interrupted once it runs", async () => {
    o.emit("session.inbox.enqueued", { inboxID: "msg_x", item: { type: "user" } });
    await tick();
    let admit!: () => void;
    o.host.promptGate = new Promise<void>((resolve) => { admit = resolve; });
    const t = await sent("hello");
    o.emit("session.execution.started");
    o.emit("session.inbox.delivered", { inboxID: "msg_unknown" });
    await tick();
    // Told only once the prompt's id is back: the Stop comes meanwhile.
    expect(await o.session.stop()).toBe("stopped");
    admit();
    await tick();
    // That execution was not the turn's: its end is no turn's.
    o.emit("session.execution.interrupted", { reason: "user" });
    await tick();
    expect(t.settled()).toBe("pending");
    const sentSoFar = o.interrupts();
    o.emit("session.execution.started");
    o.emit("session.inbox.delivered", { inboxID: "msg_prompt1" });
    await tick();
    expect(o.interrupts()).toBe(sentSoFar + 1);
    o.emit("session.execution.interrupted", { reason: "user" });
    await expect(t.done).resolves.toBe("NO_REPLY");
  });

  it("a turn that fails after an execution not its own ended, with its prompt admitted and its execution still to come: the close still interrupts", async () => {
    o.emit("session.inbox.enqueued", { inboxID: "msg_compaction", item: { type: "compaction" } });
    o.emit("session.execution.started");
    await tick();
    const t = await sent("hello");
    o.emit("session.inbox.delivered", { inboxID: "msg_compaction" });
    o.emit("session.execution.failed", { error: { message: "refused" } });
    await tick();
    expect(t.settled()).toBe("pending");
    const before = o.interrupts();
    // Failed by Tomo (as a lost stream or the timeout would): the queued prompt must not run after the close.
    o.session.interrupt(new Error("given up"));
    await expect(t.done).rejects.toThrow("given up");
    await tick();
    expect(o.interrupts()).toBeGreaterThan(before);
  });

  it("the wait for a prompt's id stays well inside a short inactivity timeout", async () => {
    const short = await opened({ open: { timeoutMs: 400 } });
    short.host.promptIds = true;
    short.emit("session.inbox.enqueued", { inboxID: "msg_x", item: { type: "user" } });
    await tick();
    short.host.promptGate = new Promise<void>(() => {});
    let state = "pending";
    const done = short.session.send({ text: "hello" });
    done.then(() => { state = "resolved"; }, () => { state = "rejected"; });
    await tick();
    short.emit("session.execution.started");
    short.emit("session.inbox.delivered", { inboxID: "msg_unknown" });
    // Told (as the turn's: its prompt is still out) after at most a quarter of the timeout, and the turn goes on.
    await new Promise((resolve) => setTimeout(resolve, 200));
    await short.modelCall();
    short.emit("session.step.started", { model: { ...MODEL, variant: "default" } });
    short.emit("session.text.ended", { text: "In time." });
    short.emit("session.step.ended", step(1, 1));
    short.emit("session.execution.succeeded");
    await expect(done).resolves.toBe("In time.");
    expect(state).toBe("resolved");
    short.session.close();
  });

  it("a prompt call that rejects while the item an execution delivers is being told fails the turn at once, as a prompt the host did not take", async () => {
    o.emit("session.inbox.enqueued", { inboxID: "msg_x", item: { type: "user" } });
    await tick();
    let admit!: () => void;
    o.host.promptGate = new Promise<void>((resolve) => { admit = resolve; });
    const t = await sent("hello");
    o.emit("session.execution.started");
    o.emit("session.inbox.delivered", { inboxID: "msg_unknown" });
    await tick();
    o.host.promptError = new Error("the host refused it");
    admit();
    await tick();
    expect(t.settled()).toBe("rejected");
    await expect(t.done).rejects.toMatchObject({ errors: expect.arrayContaining(["the OpenCode host did not take the prompt", "the host refused it"]) });
    expect(o.session.isAlive()).toBe(false);
  });

  it("with no inbox events at all, an execution nobody prompted that a turn claims runs it", async () => {
    o.emit("session.execution.started");
    await tick();
    const t = await sent("hello");
    await o.modelCall();
    o.emit("session.step.started", { model: { ...MODEL, variant: "default" } });
    o.emit("session.text.ended", { text: "Mine." });
    o.emit("session.step.ended", step(1, 1));
    o.emit("session.execution.succeeded");
    await expect(t.done).resolves.toBe("Mine.");
  });

  it("with no inbox events at all, a turn takes the execution", async () => {
    const t = await sent("hello");
    await ownExecution(undefined, "Mine.");
    await expect(t.done).resolves.toBe("Mine.");
  });

  // A turn is handed over only once the host has ITS prompt: an execution that starts before the prompt is sent,
  // and turns out to be another's, hands over nothing, so a turn refused before anything was sent may run again.
  it("an execution that is not the turn's, started before the turn's prompt was sent, does not hand the turn over", async () => {
    const items: unknown[] = [];
    let wake: (() => void) | undefined;
    let closed = false;
    const events = {
      close() { closed = true; wake?.(); },
      async *[Symbol.asyncIterator]() {
        for (;;) {
          if (items.length > 0) { yield items.shift() as never; continue; }
          if (closed) return;
          await new Promise<void>((resolve) => { wake = resolve; });
          wake = undefined;
        }
      },
    };
    const push = (type: string, data: Record<string, unknown> = {}) => { items.push({ kind: "event", event: { type, data: { sessionID: "ses_x", ...data } } }); wake?.(); };
    let attach!: () => void;
    const attached = new Promise<void>((resolve) => { attach = resolve; });
    let live = true;
    const host = new FakeOpencodeHost();
    const session = new SessionClass({
      key: "dm:owner", sessionID: "ses_x", model: "openai/gpt-test", host, events, whenAttached: () => attached,
      prepareBlock: prepareBlock(false), timeoutMs: 60_000, showThinking: false, live: () => live,
      plugin: { arm() {}, consulted: () => 0 }, unbind() {},
    });
    try {
      // Taken by the host while no turn was in flight: not a prompt of Tomo's.
      push("session.inbox.enqueued", { inboxID: "msg_other", item: { type: "user" } });
      await tick();
      let handedOff = false;
      const done = session.send({ text: "hello", onPromptHandedOff: () => { handedOff = true; } }).catch((err: unknown) => err);
      await tick();
      // Dispatch still waits for the stream; meanwhile the other item's execution starts and delivers it.
      push("session.execution.started");
      push("session.inbox.delivered", { inboxID: "msg_other" });
      await tick();
      expect(handedOff).toBe(false);
      // Then the plugin is found gone: nothing was sent, so the turn is not handed over and may run again.
      live = false;
      attach();
      const failed = await done;
      expect(failed).toBeInstanceOf(Error);
      expect(failed).not.toBeInstanceOf(SdkResultError);
      expect((failed as Error).message).toBe("Session is closed");
      expect(handedOff).toBe(false);
      expect(host.calls.filter(([name]) => name === "sessions.prompt")).toEqual([]);
    } finally {
      session.close();
    }
  });
});
