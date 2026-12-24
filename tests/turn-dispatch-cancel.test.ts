import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Stop on a message waiting in the CLI's queue (P1, F8): the cancel and the
 * CLI's `command_lifecycle` account of it, under the faults and races a
 * cancel meets. Same harness as turn-dispatch-faults.test.ts.
 */

vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());
vi.mock("../src/config.js", async () => (await import("./helpers/scripted-sdk.js")).turnConfigModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/scripted-sdk.js")).turnLoggerModuleMock());
vi.mock("../src/agent/sdk-options.js", async () => (await import("./helpers/scripted-sdk.js")).turnSdkOptionsModuleMock());

const { scriptedSdk, replyTo } = await import("./helpers/scripted-sdk.js");
const {
  createTurnHarness, useTurnClock, trackUnhandledRejections, expectNoneLost, expectDeliveredAtMostOnce, expectRepliesOwned,
  expectSessionUsable, expectSerialisedPerKey, expectNoTimersLeft, freshSessionsDir, checkTrace, OWNER,
} = await import("./helpers/turn-harness.js");
const { STEER_MERGED, TurnInterruptedError, EMPTY_REPLY } = await import("../src/agent/sdk-result.js");

type Harness = ReturnType<typeof createTurnHarness>;
type Handle = ReturnType<Harness["send"]>;
type Step = import("./helpers/scripted-sdk.js").ScriptStep;
type UsageSource = import("../src/usage/ledger.js").UsageSource;

let rejections: ReturnType<typeof trackUnhandledRejections>;
let dropSessionsDir: () => void;
beforeEach(() => {
  dropSessionsDir = freshSessionsDir();
  scriptedSdk.reset();
  useTurnClock();
  rejections = trackUnhandledRejections();
});
afterEach(() => {
  dropSessionsDir();
  rejections.stop();
  expect(rejections.errors).toEqual([]);
  vi.useRealTimers();
});

async function expectHealthy(h: Harness): Promise<void> {
  expectNoneLost(h);
  expectDeliveredAtMostOnce(h);
  expectRepliesOwned(h);
  expectSerialisedPerKey(h);
  await expectSessionUsable(h, OWNER);
  expectNoTimersLeft();
}

function resolvedWith(t: Handle): string {
  expect(t.outcome?.kind, `${t.id} should have resolved: ${t.outcome?.kind === "rejected" ? t.outcome.error.message : ""}`).toBe("resolved");
  return (t.outcome as { value: string }).value;
}

function rejectedWith(t: Handle): Error {
  expect(t.outcome?.kind, `${t.id} should have failed`).toBe("rejected");
  return (t.outcome as { error: Error }).error;
}

const uuidOf = (text: string) => scriptedSdk.inputsOn(OWNER).find((i) => i.text === text)!.uuid;

/** A turn the CLI starts itself (a background task's report), held at `cli` before its block. */
const REPORT_RESULT_RAW = { type: "result", subtype: "success", is_error: false, num_turns: 1, origin: { kind: "task-notification", runId: "r1" }, total_cost_usd: 0, duration_ms: 1, usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
const RAW_INIT = { type: "system", subtype: "init", model: "test-model", tools: [], mcp_servers: [] };
const CLI_TURN: Step[] = [{ gate: "cli" }, { text: "report" }, { result: "success", uuids: "none", origin: { kind: "task-notification", runId: "r1" } }];

/** A warm session (the CLI has started a turn), then `p` pulled while the CLI runs a turn it started itself: `p` waits in the CLI's queue. */
async function queuedBehindCliTurn(h: Harness, cliSteps: Step[] = CLI_TURN, from?: UsageSource): Promise<Handle> {
  scriptedSdk.gates.arm("sdk.pull");
  const warm = h.send("warm");
  await h.settle();
  scriptedSdk.gates.release("sdk.pull");
  scriptedSdk.gates.arm("sdk.pull");
  await h.settle();
  expect(resolvedWith(warm)).toBe(replyTo("warm"));
  const t = h.send("p", from ? { from } : {});
  await h.settle();
  scriptedSdk.current(OWNER)!.cliTurn(cliSteps);
  scriptedSdk.gates.release("sdk.pull");
  await h.settle();
  expect(t.promptHandedOff).toBe(1);
  return t;
}

/** Replace the current CLI's cancel with one that answers as `answer` says. */
function cancelAnswering(answer: (uuid: string) => Promise<unknown>): string[] {
  const asked: string[] = [];
  Object.defineProperty(scriptedSdk.current(OWNER)!, "cancelAsyncMessage", { value: (uuid: string) => { asked.push(uuid); return answer(uuid); } });
  return asked;
}

describe("a cancel that does not answer true", () => {
  const NOT_TRUE: Array<[string, () => Promise<unknown>]> = [
    ["throws", async () => { throw new Error("Unsupported control request subtype: cancel_async_message"); }],
    ["answers something other than true (no `cancelled` in the response)", async () => undefined],
  ];

  // Behind the CLI's own turn an interrupt would end that turn and leave the
  // message to run (observed, F9): none is sent, and Stop says it could not stop it.
  it.each(NOT_TRUE)("a cancel that %s, the message waiting behind the CLI's own turn: no interrupt, the message runs after that turn, not marked not run [P1, F9]", async (_name, answer) => {
    const h = createTurnHarness();
    const t = await queuedBehindCliTurn(h);
    cancelAnswering(answer);
    expect(await h.stop(OWNER)).toBe(false);
    expect(h.stops.at(-1)!.outcome).toBe("still-running");
    await h.settle();
    expect(scriptedSdk.queries[0].interrupts).toEqual([]);
    expect(t.outcome).toBeUndefined();
    scriptedSdk.gates.release("cli");
    await h.settle();
    expect(resolvedWith(t)).toBe(replyTo("p"));
    expect(t.replyContext.notRun).toBeUndefined();
    await expectHealthy(h);
  });

  it.each(NOT_TRUE)("a cancel that %s on a message whose own turn runs: the interrupt stops that turn, as before [P1]", async (_name, answer) => {
    const h = createTurnHarness();
    h.send("warm");
    await h.settle();
    scriptedSdk.scriptFor("p", [{ text: "x1" }, { gate: "hold" }, { text: "x2" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    cancelAnswering(answer);
    expect(await h.stop(OWNER)).toBe(true);
    await h.settle();
    expect(scriptedSdk.queries[0].interrupts).toEqual([scriptedSdk.turnsOn(OWNER).at(-1)!.n]);
    expect(resolvedWith(t)).toBe("x1");
    expect(t.replyContext.stopped).toBe(true);
    await expectHealthy(h);
  });

  it("a cancel and an interrupt the CLI leaves unanswered share one 5 s budget: then the turn ends the hard way [P1]", async () => {
    const h = createTurnHarness();
    const t = await queuedBehindCliTurn(h);
    scriptedSdk.gates.arm("sdk.cancel");
    scriptedSdk.gates.arm("sdk.interrupt");
    let answered: boolean | undefined;
    void h.stop(OWNER).then((ok) => { answered = ok; });
    await h.settle();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(answered).toBeUndefined();
    // The cancel's 5 s are up: the interrupt is left none (separate budgets would give it 5 s more).
    await vi.advanceTimersByTimeAsync(10);
    await h.settle();
    expect(answered).toBe(true);
    expect(rejectedWith(t)).toBeInstanceOf(TurnInterruptedError);
    expect(scriptedSdk.queries[0].closed).toBe(true);
    scriptedSdk.gates.release("sdk.cancel");
    scriptedSdk.gates.release("sdk.interrupt");
    scriptedSdk.gates.release("cli");
    await h.settle();
    await expectHealthy(h);
  });
});

describe("the CLI's `cancelled` frame for a stopped message, no result to come", () => {
  it("a cancel answered false though the CLI dropped the message: Stop ends the turn stopped, not run, with no interrupt and no wait [P1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.cancelDropsSilently = true;
    const t = await queuedBehindCliTurn(h);
    expect(await h.stop(OWNER)).toBe(true);
    await h.settle();
    expect(scriptedSdk.queries[0].cancels).toEqual([uuidOf("p")]);
    expect(scriptedSdk.queries[0].interrupts).toEqual([]);
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.replyContext.stopped).toBe(true);
    expect(t.replyContext.notRun).toBe(true);
    scriptedSdk.gates.release("cli");
    await h.settle();
    await expectHealthy(h);
  });

  it("the frame arriving while the cancel's false answer is still on its way: the turn ends then, not at the inactivity timeout, and Stop says it stopped it, with no interrupt [P1]", async () => {
    const h = createTurnHarness();
    const t = await queuedBehindCliTurn(h);
    let answer!: (v: boolean) => void;
    cancelAnswering(() => new Promise<boolean>((r) => { answer = r; }));
    const stopped = h.stop(OWNER);
    await h.settle();
    scriptedSdk.current(OWNER)!.dropQueued(uuidOf("p"));
    await h.settle();
    // Read once the cancel answers: its answer decides first.
    expect(t.outcome).toBeUndefined();
    answer(false);
    expect(await stopped).toBe(true);
    await h.settle();
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.replyContext.notRun).toBe(true);
    expect(scriptedSdk.queries[0].interrupts).toEqual([]);
    scriptedSdk.gates.release("cli");
    await h.settle();
    await expectHealthy(h);
  });

  it("a Stop that answered false (the CLI kept the message), then the CLI's drop of it: the turn ends then, stopped, not run [P1]", async () => {
    const h = createTurnHarness();
    const t = await queuedBehindCliTurn(h);
    cancelAnswering(async () => false);
    scriptedSdk.interruptAnswer = "reject";
    expect(await h.stop(OWNER)).toBe(false);
    expect(h.stops.at(-1)!.outcome).toBe("still-running");
    await h.settle();
    expect(t.outcome).toBeUndefined();
    scriptedSdk.current(OWNER)!.dropQueued(uuidOf("p"));
    await h.settle();
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.replyContext.stopped).toBe(true);
    expect(t.replyContext.notRun).toBe(true);
    // Marked stopped though its Stop said still-running: the CLI's drop ended it (P1).
    expect(checkTrace(h)).toEqual([]);
    scriptedSdk.gates.release("cli");
    await h.settle();
    await expectHealthy(h);
  });

  it.each([["the stopped message's frame first", ["p", "s"]], ["the steer's frame first", ["s", "p"]]] as const)(
    "the CLI dropping the stopped message and a steer queued behind it together (%s): both end, the steer not left waiting [P1, ST1]", async (_name, order) => {
      const h = createTurnHarness();
      const t = await queuedBehindCliTurn(h);
      const st = h.steer("s");
      await h.settle();
      cancelAnswering(async () => false);
      scriptedSdk.interruptAnswer = "reject";
      expect(await h.stop(OWNER)).toBe(false);
      expect(h.stops.at(-1)!.outcome).toBe("still-running");
      await h.settle();
      for (const text of order) scriptedSdk.current(OWNER)!.dropQueued(uuidOf(text));
      await h.settle();
      expect(resolvedWith(t)).toBe("NO_REPLY");
      expect(resolvedWith(st)).toBe("NO_REPLY");
      expect(st.replyContext.stopped).toBe(true);
      expect(st.replyContext.notRun).toBe(true);
      scriptedSdk.gates.release("cli");
      await h.settle();
      await expectHealthy(h);
    });

  it("two steers dropped with the stopped message, their frames first: each steer promoted in turn ends not run too [P1, ST1]", async () => {
    const h = createTurnHarness();
    const t = await queuedBehindCliTurn(h);
    const s1 = h.steer("s1");
    const s2 = h.steer("s2");
    await h.settle();
    cancelAnswering(async () => false);
    scriptedSdk.interruptAnswer = "reject";
    expect(await h.stop(OWNER)).toBe(false);
    expect(h.stops.at(-1)!.outcome).toBe("still-running");
    await h.settle();
    for (const text of ["s1", "s2", "p"]) scriptedSdk.current(OWNER)!.dropQueued(uuidOf(text));
    await h.settle();
    expect([t, s1, s2].map(resolvedWith)).toEqual(["NO_REPLY", "NO_REPLY", "NO_REPLY"]);
    expect([s1, s2].map((x) => x.replyContext.notRun)).toEqual([true, true]);
    scriptedSdk.gates.release("cli");
    await h.settle();
    await expectHealthy(h);
  });

  it("a `cancelled` frame read after the turn's result had arrived, its block still being delivered: ignored, the turn answers [P1]", async () => {
    const h = createTurnHarness();
    h.send("warm");
    await h.settle();
    scriptedSdk.scriptFor("p", [{ gate: "g0" }, { text: "x" }, { gate: "g" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    // A Stop the CLI refuses: the turn runs on, and Stop asked about it.
    scriptedSdk.interruptAnswer = "reject";
    expect(await h.stop(OWNER)).toBe(false);
    expect(h.stops.at(-1)!.outcome).toBe("still-running");
    scriptedSdk.gates.arm("sink.block");
    scriptedSdk.gates.release("g0");
    await h.settle();
    expect(scriptedSdk.gates.isWaiting("sink.block")).toBe(true);
    // Held delivering p's block: the frame, then the result, arrive behind it.
    scriptedSdk.current(OWNER)!.lifecycle(uuidOf("p"), "cancelled");
    scriptedSdk.gates.release("g");
    await h.settle();
    scriptedSdk.gates.release("sink.block");
    await h.settle();
    expect(resolvedWith(t)).toBe("x");
    expect(t.replyContext.stopped).toBeUndefined();
    expect(t.replyContext.notRun).toBeUndefined();
    await expectHealthy(h);
  });

  it("a `cancelled` frame for the message of a turn no Stop asked about: left alone, the turn answers [P1]", async () => {
    const h = createTurnHarness();
    h.send("warm");
    await h.settle();
    scriptedSdk.scriptFor("p", [{ gate: "g" }, { text: "x" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    scriptedSdk.current(OWNER)!.lifecycle(uuidOf("p"), "cancelled");
    await h.settle();
    expect(t.outcome).toBeUndefined();
    scriptedSdk.gates.release("g");
    await h.settle();
    expect(resolvedWith(t)).toBe("x");
    expect(t.replyContext.stopped).toBeUndefined();
    await expectHealthy(h);
  });

  it("a `cancelled` frame for another message changes nothing [P1]", async () => {
    const h = createTurnHarness();
    h.send("warm");
    await h.settle();
    scriptedSdk.scriptFor("p", [{ text: "x1" }, { gate: "hold" }, { text: "x2" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    scriptedSdk.gates.arm("sdk.interrupt");
    const stopped = h.stop(OWNER);
    await h.settle();
    scriptedSdk.current(OWNER)!.lifecycle("someone-else", "cancelled");
    await h.settle();
    expect(t.outcome).toBeUndefined();
    scriptedSdk.gates.release("sdk.interrupt");
    expect(await stopped).toBe(true);
    await h.settle();
    expect(resolvedWith(t)).toBe("x1");
    expect(t.replyContext.notRun).toBeUndefined();
    await expectHealthy(h);
  });

  it("a `cancelled` frame after `started` for the message is left to the result it is owed [P1]", async () => {
    const h = createTurnHarness();
    h.send("warm");
    await h.settle();
    scriptedSdk.scriptFor("p", [{ text: "x1" }, { gate: "hold" }, { text: "x2" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    scriptedSdk.gates.arm("sdk.interrupt");
    const stopped = h.stop(OWNER);
    await h.settle();
    scriptedSdk.current(OWNER)!.lifecycle(uuidOf("p"), "started");
    scriptedSdk.current(OWNER)!.lifecycle(uuidOf("p"), "cancelled");
    await h.settle();
    expect(t.outcome).toBeUndefined();
    scriptedSdk.gates.release("sdk.interrupt");
    expect(await stopped).toBe(true);
    await h.settle();
    expect(resolvedWith(t)).toBe("x1");
    expect(t.replyContext.notRun).toBeUndefined();
    await expectHealthy(h);
  });
});

describe("a cancel racing the rest of the turn path", () => {
  it("a cancel answered true after the turn moved on leaves the turn now running alone [P1]", async () => {
    const h = createTurnHarness();
    // A CLI turn with no block of its own, so only the turn's own reply is read.
    const t = await queuedBehindCliTurn(h, [{ gate: "cli" }, { result: "success", uuids: "none", origin: { kind: "task-notification", runId: "r1" } }]);
    let answer!: (v: boolean) => void;
    cancelAnswering(() => new Promise<boolean>((r) => { answer = r; }));
    const stopped = h.stop(OWNER);
    await h.settle();
    scriptedSdk.gates.release("cli");
    await h.settle();
    expect(resolvedWith(t)).toBe(replyTo("p"));
    scriptedSdk.scriptFor("n", [{ gate: "nh" }, { text: "n1" }, { result: "success" }]);
    const n = h.send("n");
    await h.settle();
    answer(true);
    await stopped;
    await h.settle();
    expect(n.outcome).toBeUndefined();
    scriptedSdk.gates.release("nh");
    await h.settle();
    expect(resolvedWith(n)).toBe("n1");
    await expectHealthy(h);
  });

  it("Stop on the next message, sent while the CLI's own turn still runs: that one is cancelled too, and the CLI's turn is left alone [P1]", async () => {
    const h = createTurnHarness();
    const t = await queuedBehindCliTurn(h, [{ gate: "cli" }, { result: "success", uuids: "none", origin: { kind: "task-notification", runId: "r1" } }]);
    expect(await h.stop(OWNER)).toBe(true);
    await h.settle();
    expect(t.replyContext.notRun).toBe(true);
    // The session is idle to Tomo; the CLI is still on its own turn, so `n` waits in its queue.
    const n = h.send("n");
    await h.settle();
    expect(n.promptHandedOff).toBe(1);
    expect(await h.stop(OWNER)).toBe(true);
    await h.settle();
    expect(resolvedWith(n)).toBe("NO_REPLY");
    expect(n.replyContext.notRun).toBe(true);
    expect(scriptedSdk.queries[0].interrupts).toEqual([]);
    scriptedSdk.gates.release("cli");
    await h.settle();
    expect(scriptedSdk.turnsOn(OWNER).filter((x) => x.inputs.includes(uuidOf("p")) || x.inputs.includes(uuidOf("n")))).toEqual([]);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("a second Stop while the first one's cancel is in flight: one cancel takes it out, no interrupt [P1]", async () => {
    const h = createTurnHarness();
    const t = await queuedBehindCliTurn(h);
    scriptedSdk.gates.arm("sdk.cancel");
    const first = h.stop(OWNER);
    await h.settle();
    const second = h.stop(OWNER);
    await h.settle();
    scriptedSdk.gates.release("sdk.cancel");
    await h.settle();
    expect([await first, await second]).toEqual([true, false]);
    expect(scriptedSdk.queries[0].interrupts).toEqual([]);
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.replyContext.notRun).toBe(true);
    scriptedSdk.gates.release("cli");
    await h.settle();
    await expectHealthy(h);
  });

  it("shutdown while the cancel is in flight: the turn is settled once, Stop answers false [P1, X1]", async () => {
    const h = createTurnHarness();
    const t = await queuedBehindCliTurn(h);
    scriptedSdk.gates.arm("sdk.cancel");
    const stopped = h.stop(OWNER);
    await h.settle();
    const shutdown = h.manager.stop();
    await h.settle();
    scriptedSdk.gates.release("sdk.cancel");
    await h.settle();
    expect(await stopped).toBe(false);
    expect(h.stops.at(-1)!.outcome).toBe("nothing-running");
    expect(await shutdown).toBe(true);
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(scriptedSdk.queries[0].interrupts).toEqual([]);
  });

  for (const cleanupLate of [false, true]) {
    it(`the CLI crashing while the cancel is in flight${cleanupLate ? ", its rejection reaching Stop after the session's failure" : ""}: Stop says it stopped, and the turn ends stopped, never retried on a new CLI (P2) [P1, P2, R1]`, async () => {
      const h = createTurnHarness();
      const t = await queuedBehindCliTurn(h);
      scriptedSdk.gates.arm("sdk.cancel");
      if (cleanupLate) scriptedSdk.gates.arm("sdk.cleanup");
      const stopped = h.stop(OWNER);
      await h.settle();
      scriptedSdk.current(OWNER)!.crash(0, "SIGKILL");
      await h.settle();
      if (cleanupLate) {
        // The session's failure came first: the turn has already ended stopped.
        expect(resolvedWith(t)).toBe("NO_REPLY");
        scriptedSdk.gates.release("sdk.cleanup");
        await h.settle();
      }
      scriptedSdk.gates.release("sdk.cancel");
      await h.settle();
      expect(await stopped).toBe(true);
      expect(h.stops.at(-1)!.outcome).toBe("stopped");
      expect(resolvedWith(t)).toBe("NO_REPLY");
      // Handed to the CLI, so not "not run", though it waited behind the CLI's own turn.
      expect(t.replyContext).toMatchObject({ stopped: true });
      expect(t.replyContext.notRun).toBeUndefined();
      expect(scriptedSdk.queries).toHaveLength(1);
      expect(checkTrace(h)).toEqual([]);
      await expectHealthy(h);
    });
  }

  it("the CLI crashing while the cancel of the parked message is in flight, the rejection reaching Stop before the stream's error is read: Stop says stopped at once, not that the CLI kept it, and the turn ends stopped [P1, P2, R1]", async () => {
    const h = createTurnHarness();
    const t = await queuedBehindCliTurn(h);
    scriptedSdk.cleanupAtCrash = true;
    scriptedSdk.gates.arm("sdk.cancel");
    const stopped = h.stop(OWNER);
    await h.settle();
    scriptedSdk.gates.arm("sdk.read");
    scriptedSdk.current(OWNER)!.crash(1);
    await h.settle();
    expect(await stopped).toBe(true);
    expect(h.stops.at(-1)!.outcome).toBe("stopped");
    expect(t.outcome).toBeUndefined();
    scriptedSdk.gates.release("sdk.read");
    scriptedSdk.gates.release("sdk.cancel");
    await h.settle();
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.replyContext.stopped).toBe(true);
    expect(scriptedSdk.queries).toHaveLength(1);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("the boundary: a Stop the CLI answered by keeping the parked message leaves nothing pending, so a crash after it is retried as any session error is [P1, R1]", async () => {
    const h = createTurnHarness();
    const t = await queuedBehindCliTurn(h);
    cancelAnswering(() => Promise.resolve(false));
    expect(await h.stop(OWNER)).toBe(false);
    expect(h.stops.at(-1)!.outcome).toBe("still-running");
    scriptedSdk.current(OWNER)!.crash(1);
    await h.settle();
    expect(resolvedWith(t)).toBe(replyTo("p"));
    expect(t.replyContext.stopped).toBeUndefined();
    expect(scriptedSdk.queries).toHaveLength(2);
    await expectHealthy(h);
  });

  it("a /rewind while the cancel is in flight: the turn ends rewound, Stop answers false [P1, I1]", async () => {
    const h = createTurnHarness();
    const t = await queuedBehindCliTurn(h);
    scriptedSdk.gates.arm("sdk.cancel");
    const stopped = h.stop(OWNER);
    await h.settle();
    const { release } = await h.manager.suspendForRewind(OWNER);
    await h.settle();
    scriptedSdk.gates.release("sdk.cancel");
    await h.settle();
    release();
    await h.settle();
    expect(await stopped).toBe(false);
    expect(h.stops.at(-1)!.outcome).toBe("nothing-running");
    expect(rejectedWith(t)).toBeInstanceOf(TurnInterruptedError);
    expect(t.rewound).toBe(true);
    await expectHealthy(h);
  });

  it("a steer the CLI folded into its own turn while the stopped message waited: merged, not left pending [P1, ST1]", async () => {
    const h = createTurnHarness();
    // The CLI's own turn takes only the steer at its tool boundary; `p` keeps waiting.
    const t = await queuedBehindCliTurn(h, [{ gate: "cli0" }, { tool: "Bash" }, { echo: true, of: ["s"] }, { toolResult: "ok" }, ...CLI_TURN]);
    const s = h.steer("s");
    await h.settle();
    scriptedSdk.gates.release("cli0");
    await h.settle();
    expect(s.folded).toBe(true);
    expect(await h.stop(OWNER)).toBe(true);
    await h.settle();
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.replyContext.notRun).toBe(true);
    // Merged into the CLI's turn, it resolves with that turn.
    expect(s.outcome).toBeUndefined();
    scriptedSdk.gates.release("cli");
    await h.settle();
    expect(resolvedWith(s)).toBe(STEER_MERGED);
    expectNoneLost(h);
    await expectSessionUsable(h, OWNER);
  });
});

describe("a turn the CLI started itself, running ahead of a queued message (F9, fixed) [B2, P1]", () => {
  const REPORT_RESULT: Step = { result: "success", uuids: "none", origin: { kind: "task-notification", runId: "r1" } };

  it("its blocks and its reply go to the unowned-turn target, never to the request whose message waits behind it; that one gets its own turn [B2]", async () => {
    const h = createTurnHarness({ unowned: true });
    const t = await queuedBehindCliTurn(h, [{ text: "early" }, { gate: "cli" }, { text: "late" }, REPORT_RESULT]);
    expect(t.shipped).toEqual([]);
    expect(h.unowned.map((u) => u.shipped)).toEqual([["early"]]);
    scriptedSdk.gates.release("cli");
    await h.settle();
    expect(h.unowned.map((u) => [u.shipped, u.outcome])).toEqual([[["early", "late"], { kind: "resolved", value: "early\nlate" }]]);
    expect(t.shipped).toEqual([replyTo("p")]);
    expect(resolvedWith(t)).toBe(replyTo("p"));
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("a message sent after the CLI's turn opened, before its first block (the order observed): it waits behind that turn too [B2]", async () => {
    const h = createTurnHarness({ unowned: true });
    h.send("warm");
    await h.settle();
    scriptedSdk.current(OWNER)!.cliTurn([{ gate: "cli" }, { text: "report" }, REPORT_RESULT]);
    await h.settle();
    // Only the CLI's init so far: nothing claimed the session.
    expect(h.manager.isBusy(OWNER)).toBe(false);
    const t = h.send("p");
    await h.settle();
    expect(t.promptHandedOff).toBe(1);
    scriptedSdk.gates.release("cli");
    await h.settle();
    expect(h.unowned.map((u) => u.shipped)).toEqual([["report"]]);
    expect(t.shipped).toEqual([replyTo("p")]);
    expect(resolvedWith(t)).toBe(replyTo("p"));
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("…with no unowned-turn target for the key (as a group's may have none): the report reaches no request, and the message's reply is its own [B2]", async () => {
    const h = createTurnHarness();
    const t = await queuedBehindCliTurn(h, [{ text: "early" }, { gate: "cli" }, { text: "late" }, REPORT_RESULT]);
    scriptedSdk.gates.release("cli");
    await h.settle();
    expect(t.shipped).toEqual([replyTo("p")]);
    expect(resolvedWith(t)).toBe(replyTo("p"));
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("folded into the CLI's turn at its tool boundary (observed): what came before is the target's, the rest and the result the message's [B2]", async () => {
    const h = createTurnHarness({ unowned: true });
    const t = await queuedBehindCliTurn(h, [
      { text: "before" }, { tool: "Bash", id: "c1" }, { gate: "cli" }, { echo: true }, { toolResult: "ok", id: "c1" },
      { text: "after" }, { result: "success", origin: { kind: "task-notification", runId: "r1" } },
    ]);
    expect(h.unowned.map((u) => u.shipped)).toEqual([["before"]]);
    scriptedSdk.gates.release("cli");
    await h.settle();
    expect(h.unowned.map((u) => [u.shipped, u.outcome])).toEqual([[["before"], { kind: "resolved", value: "before" }]]);
    expect(t.shipped).toEqual(["after"]);
    expect(resolvedWith(t)).toBe("after");
    expect(scriptedSdk.turnsOn(OWNER)).toHaveLength(2);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("Stop once the CLI's turn has said something: the waiting message is cancelled in the CLI's queue, that turn runs on to its target, no interrupt [P1, B2]", async () => {
    const h = createTurnHarness({ unowned: true });
    const t = await queuedBehindCliTurn(h, [{ text: "early" }, { gate: "cli" }, { text: "late" }, REPORT_RESULT]);
    expect(await h.stop(OWNER)).toBe(true);
    await h.settle();
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.replyContext.stopped).toBe(true);
    expect(t.replyContext.notRun).toBe(true);
    expect(scriptedSdk.queries[0].interrupts).toEqual([]);
    scriptedSdk.gates.release("cli");
    await h.settle();
    expect(h.unowned.map((u) => u.shipped)).toEqual([["early", "late"]]);
    expect(t.shipped).toEqual([]);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("…and the steer promoted after the cancelled message waits behind that turn too: the report is never its [B2, P1, ST1]", async () => {
    const h = createTurnHarness({ unowned: true });
    const t = await queuedBehindCliTurn(h);
    const s = h.steer("s");
    await h.settle();
    expect(await h.stop(OWNER)).toBe(true);
    await h.settle();
    expect(resolvedWith(t)).toBe("NO_REPLY");
    scriptedSdk.gates.release("cli");
    await h.settle();
    expect(h.unowned.map((u) => u.shipped)).toEqual([["report"]]);
    expect(s.shipped).toEqual([replyTo("s")]);
    expect(resolvedWith(s)).toBe(replyTo("s"));
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("…and a second Stop then cancels that steer as well: the CLI's turn is never interrupted [P1, ST1]", async () => {
    const h = createTurnHarness({ unowned: true });
    const t = await queuedBehindCliTurn(h);
    const s = h.steer("s");
    await h.settle();
    expect(await h.stop(OWNER)).toBe(true);
    await h.settle();
    expect(await h.stop(OWNER)).toBe(true);
    await h.settle();
    expect([t, s].map(resolvedWith)).toEqual(["NO_REPLY", "NO_REPLY"]);
    expect([t, s].map((x) => x.replyContext.notRun)).toEqual([true, true]);
    expect(scriptedSdk.queries[0].interrupts).toEqual([]);
    scriptedSdk.gates.release("cli");
    await h.settle();
    expect(h.unowned.map((u) => u.shipped)).toEqual([["report"]]);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("Stop while a send waits in Tomo's session behind the CLI's turn (which has the session): the send is taken back, never run; the CLI's turn runs on, not interrupted [P1]", async () => {
    const h = createTurnHarness({ unowned: true });
    h.send("warm");
    await h.settle();
    scriptedSdk.current(OWNER)!.cliTurn([{ text: "early" }, { gate: "cli" }, { text: "late" }, REPORT_RESULT]);
    await h.settle();
    const t = h.send("p");
    await h.settle();
    expect(t.promptHandedOff).toBe(0);
    expect(await h.stop(OWNER)).toBe(true);
    await h.settle();
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.replyContext.stopped).toBe(true);
    expect(t.replyContext.notRun).toBe(true);
    expect(scriptedSdk.queries[0].interrupts).toEqual([]);
    scriptedSdk.gates.release("cli");
    await h.settle();
    expect(h.unowned.map((u) => [u.shipped, u.outcome?.kind])).toEqual([[["early", "late"], "resolved"]]);
    expect(scriptedSdk.inputsOn(OWNER).map((i) => i.text)).not.toContain("p");
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("shutdown while a message the CLI took waits behind the CLI's own turn: cut short, nothing of the report is its [X1, B2]", async () => {
    const h = createTurnHarness({ unowned: true });
    const t = await queuedBehindCliTurn(h, [{ text: "early" }, { gate: "cli" }, REPORT_RESULT]);
    expect(await h.manager.stop()).toBe(true);
    await h.settle();
    expect(h.unowned.map((u) => u.shipped)).toEqual([["early"]]);
    expect(t.shipped).toEqual([]);
    expect(t.shutdownInterrupted).toBe(true);
    expect(checkTrace(h)).toEqual([]);
  });

  it.each(["rewind", "new"] as const)("a %s while a message is parked behind the CLI's own turn ends it rewound, never retried [I1]", async (how) => {
    const h = createTurnHarness({ unowned: true });
    const t = await queuedBehindCliTurn(h, [{ text: "early" }, { gate: "cli" }, REPORT_RESULT]);
    if (how === "rewind") (await h.manager.suspendForRewind(OWNER)).release();
    else h.manager.closeForNewSession(OWNER);
    await h.settle();
    expect(rejectedWith(t)).toBeInstanceOf(TurnInterruptedError);
    expect(t.rewound).toBe(true);
    expect(t.shipped).toEqual([]);
    expect(scriptedSdk.queries).toHaveLength(1);
    scriptedSdk.gates.release("cli");
    await h.settle();
    await expectHealthy(h);
  });

  it("an init naming none of ours mid-turn (read, not observed: a CLI may send one again) opens no turn: the turn's blocks stay its own [B2]", async () => {
    const h = createTurnHarness({ unowned: true });
    h.send("warm");
    await h.settle();
    scriptedSdk.scriptFor("p", [
      { text: "x1" }, { event: { type: "system", subtype: "init", session_id: "s", model: "test-model", tools: [], mcp_servers: [] } }, { text: "x2" }, { result: "success" },
    ]);
    const t = h.send("p");
    await h.settle();
    expect(t.shipped).toEqual(["x1", "x2"]);
    expect(resolvedWith(t)).toBe("x1\nx2");
    expect(h.unowned).toEqual([]);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("…with no unowned-turn target, the send claims the session at once and waits in the CLI's queue: Stop cancels it there, no interrupt [P1, B2]", async () => {
    const h = createTurnHarness();
    h.send("warm");
    await h.settle();
    scriptedSdk.current(OWNER)!.cliTurn([{ text: "early" }, { gate: "cli" }, { text: "late" }, REPORT_RESULT]);
    await h.settle();
    const t = h.send("p");
    await h.settle();
    expect(t.promptHandedOff).toBe(1);
    expect(await h.stop(OWNER)).toBe(true);
    await h.settle();
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.replyContext.notRun).toBe(true);
    expect(scriptedSdk.queries[0].cancels).toHaveLength(1);
    expect(scriptedSdk.queries[0].interrupts).toEqual([]);
    scriptedSdk.gates.release("cli");
    await h.settle();
    expect(t.shipped).toEqual([]);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("a Stop whose cancel the CLI answered false, then the CLI's drop of that message: it ends not run then, still no interrupt [P1]", async () => {
    const h = createTurnHarness({ unowned: true });
    const t = await queuedBehindCliTurn(h);
    cancelAnswering(async () => false);
    expect(await h.stop(OWNER)).toBe(false);
    expect(h.stops.at(-1)!.outcome).toBe("still-running");
    await h.settle();
    expect(t.outcome).toBeUndefined();
    scriptedSdk.current(OWNER)!.dropQueued(uuidOf("p"));
    await h.settle();
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.replyContext.notRun).toBe(true);
    expect(scriptedSdk.queries[0].interrupts).toEqual([]);
    scriptedSdk.gates.release("cli");
    await h.settle();
    expect(h.unowned.map((u) => u.shipped)).toEqual([["report"]]);
    await expectHealthy(h);
  });

  it("on a CLI whose init names no messages (older, assumed): no turn is read as the CLI's own, so a plain turn's blocks stay its own [B2]", async () => {
    const h = createTurnHarness({ unowned: true });
    scriptedSdk.initNamesMessages = false;
    scriptedSdk.script([{ text: "w1" }, { result: "success" }], [{ text: "x1" }, { text: "x2" }, { result: "success" }]);
    const warm = h.send("warm");
    await h.settle();
    const t = h.send("p");
    await h.settle();
    expect(resolvedWith(warm)).toBe("w1");
    expect(t.shipped).toEqual(["x1", "x2"]);
    expect(resolvedWith(t)).toBe("x1\nx2");
    expect(h.unowned).toEqual([]);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  // The CLI's turn ended and started the parked message's own while the event
  // loop still delivers that turn's last block: a cancel finds the message
  // taken, and only an interrupt stops its turn now.
  it.each([
    ["before the CLI's turn has ended: no interrupt, which would end that turn; Stop says it could not stop the message", false],
    ["once that turn's result has arrived (read ahead of the event loop): the interrupt stops the message's own turn", true],
  ] as const)("a Stop whose cancel the CLI answers false, %s [P1, F9]", async (_name, ended) => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const report: string[] = [];
    const h = createTurnHarness({ deps: { createUnownedTurnRequest: () => ({
      onBlock: async (b: string) => { report.push(b); if (b === "late") await held; },
      resolve: () => {}, reject: () => {},
    }) as never } });
    scriptedSdk.scriptFor("p", [{ gate: "mine" }, { text: "pp" }, { result: "success" }]);
    const t = await queuedBehindCliTurn(h, [{ text: "early" }, { gate: "cli" }, { text: "late" }, REPORT_RESULT]);
    if (ended) {
      scriptedSdk.gates.release("cli");
      await h.settle();
      // The CLI has started the message's own turn; Tomo is still delivering "late".
      expect(scriptedSdk.turnsOn(OWNER).map((x) => [x.selfStarted, x.end ?? "running"])).toEqual([[false, "result"], [true, "result"], [false, "running"]]);
    } else {
      cancelAnswering(async () => false);
    }
    const stopped = await h.stop(OWNER);
    await h.settle();
    release();
    scriptedSdk.gates.release("cli");
    await h.settle();
    scriptedSdk.gates.release("mine");
    await h.settle();
    expect(report).toEqual(["early", "late"]);
    if (ended) {
      expect(stopped).toBe(true);
      expect(scriptedSdk.queries[0].interrupts).toHaveLength(1);
      expect(scriptedSdk.turnsOn(OWNER).at(-1)!.end).toBe("interrupted");
      expect(t.replyContext.stopped).toBe(true);
      expect(t.shipped).toEqual([]);
    } else {
      expect(stopped).toBe(false);
      expect(h.stops.at(-1)!.outcome).toBe("still-running");
      expect(scriptedSdk.queries[0].interrupts).toEqual([]);
      expect(resolvedWith(t)).toBe("pp");
      expect(t.replyContext.stopped).toBeUndefined();
    }
    await expectHealthy(h);
  });

  // Stop is the owner's: every other turn on the owner's key waiting behind
  // the CLI's turn is not taken back; Stop ends the CLI's turn, as it did
  // before F9, and that one runs. Spelled out, not read off the harness.
  const NOT_THE_OWNERS: ReadonlyArray<readonly [string, UsageSource]> = [
    ["a cron job's run", "cron"], ["a harness turn with no job", "system"], ["a heartbeat", "heartbeat"], ["a delegate's turn", "delegate"],
    ["a turn working for its tasks", "task-relay"], ["a restart notice's turn", "restart"], ["a background turn", "background"], ["a summoned group's message", "group"],
  ];
  it.each(NOT_THE_OWNERS)("Stop while %s waits in Tomo's session behind the CLI's turn: the CLI's turn is interrupted, the waiting one runs [P1]", async (_name, from) => {
    const h = createTurnHarness({ unowned: true });
    h.send("warm");
    await h.settle();
    scriptedSdk.current(OWNER)!.cliTurn([{ text: "early" }, { gate: "cli" }, { text: "late" }, REPORT_RESULT]);
    await h.settle();
    const t = h.send("p", { from });
    await h.settle();
    expect(t.promptHandedOff).toBe(0);
    expect(await h.stop(OWNER)).toBe(true);
    await h.settle();
    expect(scriptedSdk.queries[0].interrupts).toHaveLength(1);
    expect(scriptedSdk.turnsOn(OWNER).map((x) => x.end)).toEqual(["result", "interrupted", "result"]);
    expect(resolvedWith(t)).toBe(replyTo("p"));
    expect(t.replyContext.stopped).toBeUndefined();
    expect(h.unowned.map((u) => u.shipped)).toEqual([["early"]]);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it.each(NOT_THE_OWNERS)("Stop while %s waits in the CLI's queue behind the CLI's turn: not cancelled; the CLI's turn is interrupted, the waiting one runs [P1]", async (_name, from) => {
    const h = createTurnHarness({ unowned: true });
    const t = await queuedBehindCliTurn(h, [{ text: "early" }, { gate: "cli" }, { text: "late" }, REPORT_RESULT], from);
    expect(await h.stop(OWNER)).toBe(true);
    await h.settle();
    expect(scriptedSdk.queries[0].cancels).toEqual([]);
    expect(scriptedSdk.queries[0].interrupts).toHaveLength(1);
    expect(resolvedWith(t)).toBe(replyTo("p"));
    expect(t.replyContext.stopped).toBeUndefined();
    expect(t.replyContext.notRun).toBeUndefined();
    expect(h.unowned.map((u) => u.shipped)).toEqual([["early"]]);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("a second turn the CLI starts itself ahead of the parked message, after the first one ended: a Stop the CLI's cancel does not answer true leaves it running [P1, F9]", async () => {
    const h = createTurnHarness({ unowned: true });
    const t = await queuedBehindCliTurn(h, [
      { text: "r1" }, { gate: "g0" }, { event: REPORT_RESULT_RAW }, { gate: "mid" }, { event: RAW_INIT }, { text: "r2a" }, { gate: "cli2" }, { text: "r2b" }, REPORT_RESULT,
    ]);
    scriptedSdk.gates.release("g0");
    await h.settle();
    scriptedSdk.gates.release("mid");
    await h.settle();
    cancelAnswering(async () => false);
    expect(await h.stop(OWNER)).toBe(false);
    expect(h.stops.at(-1)!.outcome).toBe("still-running");
    await h.settle();
    expect(scriptedSdk.queries[0].interrupts).toEqual([]);
    scriptedSdk.gates.release("cli2");
    await h.settle();
    expect(h.unowned.map((u) => u.shipped)).toEqual([["r1"], ["r2a", "r2b"]]);
    expect(resolvedWith(t)).toBe(replyTo("p"));
    expect(t.replyContext.stopped).toBeUndefined();
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("a Stop sent once the CLI's turn ahead ended, which a second turn the CLI started itself met instead (a receipt naming nothing still queued): the parked message then runs whole, not marked stopped [P1, F9]", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const h = createTurnHarness({ deps: { createUnownedTurnRequest: () => ({
      onBlock: async (b: string) => { if (b === "r1") await held; },
      resolve: () => {}, reject: () => {},
    }) as never } });
    const t = await queuedBehindCliTurn(h, [{ text: "r1" }, { gate: "g0" }, { event: REPORT_RESULT_RAW }, { event: RAW_INIT }, { text: "r2a" }, { gate: "cli2" }, REPORT_RESULT]);
    scriptedSdk.gates.release("g0");
    await h.settle();
    const q = scriptedSdk.current(OWNER)!;
    const interrupt = q.interrupt.bind(q);
    Object.defineProperty(q, "interrupt", { value: async () => { await interrupt(); return {}; } });
    cancelAnswering(async () => false);
    // Read ahead: the first turn's result; Tomo still delivers its block.
    expect(await h.stop(OWNER)).toBe(true);
    release();
    await h.settle();
    scriptedSdk.gates.release("cli2");
    await h.settle();
    expect(scriptedSdk.turnsOn(OWNER).map((x) => x.end)).toEqual(["result", "interrupted", "result"]);
    expect(resolvedWith(t)).toBe(replyTo("p"));
    expect(t.replyContext.stopped).toBeUndefined();
    await expectHealthy(h);
  });

  it.each(["is refused", "lists the message as still queued"] as const)("two Stops on a parked message: the first's interrupt %s after the second settled it as dropped by the CLI, and the first still answers stopped [P1]", async (answer) => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const h = createTurnHarness({ deps: { createUnownedTurnRequest: () => ({
      onBlock: async (b: string) => { if (b === "r1") await held; },
      resolve: () => {}, reject: () => {},
    }) as never } });
    const t = await queuedBehindCliTurn(h, [{ text: "r1" }, { gate: "g0" }, { event: REPORT_RESULT_RAW }, { event: RAW_INIT }, { text: "r2a" }, { gate: "cli2" }, REPORT_RESULT]);
    scriptedSdk.gates.release("g0");
    await h.settle();
    const q = scriptedSdk.current(OWNER)!;
    const p = uuidOf("p");
    let answerInterrupt!: () => void;
    const interruptAnswered = new Promise<void>((r) => { answerInterrupt = r; });
    let interrupts = 0;
    Object.defineProperty(q, "interrupt", { value: async () => {
      interrupts++;
      await interruptAnswered;
      if (answer === "is refused") throw new Error("interrupt refused");
      return { still_queued: [p] };
    } });
    let answerSecondCancel!: () => void;
    const secondCancelAnswered = new Promise<void>((r) => { answerSecondCancel = r; });
    const asked = cancelAnswering(async () => { if (asked.length > 1) await secondCancelAnswered; return false; });
    // Read ahead, the first turn's result: the CLI may be running the message, so the first Stop interrupts.
    const first = h.stop(OWNER);
    await h.settle();
    expect(interrupts).toBe(1);
    // The loop reaches that result and a second turn the CLI started itself: the message waits behind it.
    release();
    await h.settle();
    const second = h.stop(OWNER);
    await h.settle();
    q.dropQueued(p);
    await h.settle();
    answerSecondCancel();
    expect(await second).toBe(true);
    await h.settle();
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.replyContext).toMatchObject({ stopped: true, notRun: true });
    answerInterrupt();
    expect(await first).toBe(true);
    scriptedSdk.gates.release("cli2");
    await h.settle();
    await expectHealthy(h);
  });

  it.each(["its echo", "`started`"] as const)("a Stop once %s, read ahead, says the CLI took the parked message: the interrupt, as on a turn of its own [P1, F9]", async (signal) => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const h = createTurnHarness({ deps: { createUnownedTurnRequest: () => ({
      onBlock: async (b: string) => { if (b === "before") await held; },
      resolve: () => {}, reject: () => {},
    }) as never } });
    if (signal === "its echo") scriptedSdk.noLifecycle = true;
    const t = await queuedBehindCliTurn(h, [
      { text: "before" }, { tool: "Bash", id: "c1" }, { gate: "cli" }, { echo: true }, { toolResult: "ok", id: "c1" }, { gate: "late" }, { text: "after" }, REPORT_RESULT,
    ]);
    scriptedSdk.gates.release("cli");
    await h.settle();
    cancelAnswering(async () => false);
    expect(await h.stop(OWNER)).toBe(true);
    expect(scriptedSdk.queries[0].interrupts).toHaveLength(1);
    release();
    scriptedSdk.gates.release("late");
    await h.settle();
    expect(t.replyContext.stopped).toBe(true);
    expect(t.shipped).toEqual([]);
    await expectHealthy(h);
  });

  it.each([
    ["another command the CLI started and ended", "other-ended"],
    ["another command the CLI started, not yet ended", "other-open"],
    ["the waiting message reported started, then dropped (read, not observed)", "own-dropped"],
  ] as const)("between turns, %s: the next turn the CLI starts itself is not the waiting message's [B2, F9]", async (_name, how) => {
    const h = createTurnHarness({ unowned: true });
    scriptedSdk.gates.arm("sdk.pull");
    h.send("warm");
    await h.settle();
    scriptedSdk.gates.release("sdk.pull");
    scriptedSdk.gates.arm("sdk.pull");
    await h.settle();
    const q = scriptedSdk.current(OWNER)!;
    if (how !== "own-dropped") {
      q.lifecycle("local-cmd", "started");
      if (how === "other-ended") q.lifecycle("local-cmd", "completed");
      await h.settle();
    }
    const t = h.send("p");
    await h.settle();
    if (how === "own-dropped") {
      // Its uuid, while the SDK has yet to pull it: from the session's own request.
      const live = (h.manager as unknown as { liveSessions: Map<string, { currentRequest: { message: { uuid: string } } }> }).liveSessions.get(OWNER)!;
      const uuid = live.currentRequest.message.uuid;
      q.lifecycle(uuid, "started");
      q.lifecycle(uuid, "cancelled");
      await h.settle();
    }
    q.cliTurn([{ text: "early" }, { gate: "cli" }, { text: "late" }, REPORT_RESULT]);
    scriptedSdk.gates.release("sdk.pull");
    await h.settle();
    scriptedSdk.gates.release("cli");
    await h.settle();
    expect(h.unowned.map((u) => u.shipped)).toEqual([["early", "late"]]);
    expect(t.shipped).toEqual([replyTo("p")]);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  // A sub-session's turn is the owner's work: its Stop is the owner's.
  it.each(["in Tomo's session", "in the CLI's queue"] as const)("Stop while a sub-session's turn waits %s behind the CLI's turn: taken back as the owner's own, never run; no interrupt [P1]", async (where) => {
    const h = createTurnHarness({ unowned: true });
    let t: ReturnType<typeof h.send>;
    if (where === "in the CLI's queue") {
      t = await queuedBehindCliTurn(h, [{ text: "early" }, { gate: "cli" }, { text: "late" }, REPORT_RESULT], "task");
    } else {
      h.send("warm");
      await h.settle();
      scriptedSdk.current(OWNER)!.cliTurn([{ text: "early" }, { gate: "cli" }, { text: "late" }, REPORT_RESULT]);
      await h.settle();
      t = h.send("p", { from: "task" });
      await h.settle();
      expect(t.promptHandedOff).toBe(0);
    }
    expect(await h.stop(OWNER)).toBe(true);
    await h.settle();
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.replyContext.notRun).toBe(true);
    expect(scriptedSdk.queries[0].interrupts).toEqual([]);
    scriptedSdk.gates.release("cli");
    await h.settle();
    expect(h.unowned.map((u) => u.shipped)).toEqual([["early", "late"]]);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("a Stop on a parked message once the turn ahead has ended, whose interrupt the CLI leaves unanswered: the turn ends the hard way [P1, F9]", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const h = createTurnHarness({ deps: { createUnownedTurnRequest: () => ({
      onBlock: async (b: string) => { if (b === "late") await held; },
      resolve: () => {}, reject: () => {},
    }) as never } });
    scriptedSdk.scriptFor("p", [{ gate: "mine" }, { text: "pp" }, { result: "success" }]);
    const t = await queuedBehindCliTurn(h, [{ text: "early" }, { gate: "cli" }, { text: "late" }, REPORT_RESULT]);
    scriptedSdk.gates.release("cli");
    await h.settle();
    scriptedSdk.gates.arm("sdk.interrupt");
    let answered: boolean | undefined;
    void h.stop(OWNER).then((ok) => { answered = ok; });
    await h.settle();
    await vi.advanceTimersByTimeAsync(5_010);
    await h.settle();
    expect(answered).toBe(true);
    expect(rejectedWith(t)).toBeInstanceOf(TurnInterruptedError);
    expect(scriptedSdk.queries[0].closed).toBe(true);
    release();
    scriptedSdk.gates.release("sdk.interrupt");
    scriptedSdk.gates.release("mine");
    await h.settle();
    expect(t.shipped).toEqual([]);
    await expectHealthy(h);
  });

  it("a fold that only the result names (steering off, no lifecycle, unstamped frames: none of it observed): the message is answered at that result, not left waiting for a turn that never comes [B2, F9]", async () => {
    const h = createTurnHarness({ unowned: true, steering: false });
    scriptedSdk.noLifecycle = true;
    scriptedSdk.noFrameStamps = true;
    const t = await queuedBehindCliTurn(h, [
      { text: "before" }, { tool: "Bash", id: "c1" }, { gate: "cli" }, { echo: true }, { toolResult: "ok", id: "c1" },
      { text: "after" }, { result: "success", origin: { kind: "task-notification", runId: "r1" } },
    ]);
    scriptedSdk.gates.release("cli");
    await h.settle();
    // No frame told: what the turn said before its result went to the target,
    // "after" included, though it was the message's (the codes allowed here).
    expect(h.unowned.map((u) => u.shipped)).toEqual([["before", "after"]]);
    expect(checkTrace(h)).toEqual(["foreign-block:U1:after", "foreign-reply:U1"]);
    // Its own text went to the target: it ends with nothing of its own, at once.
    expect(t.outcome).toEqual({ kind: "resolved", value: EMPTY_REPLY });
    expect(scriptedSdk.turnsOn(OWNER)).toHaveLength(2);
    expect(scriptedSdk.queries).toHaveLength(1);
    expectNoneLost(h);
    await expectSessionUsable(h, OWNER);
    expectNoTimersLeft();
  });

  // A turn of ours whose init names none of ours (never observed: a cron run's,
  // origin `unclassified`, is named like any other) is still read as ours by
  // the other signals; with none of them, its result folds it in at the end.
  describe("an init that names none of ours for a turn that is ours (not observed)", () => {
    async function cronTurn(knobs: { steering: boolean; noFrameStamps?: true; noLifecycle?: true }): Promise<{ h: Harness; t: Handle }> {
      const h = createTurnHarness({ unowned: true, steering: knobs.steering });
      h.send("warm");
      await h.settle();
      scriptedSdk.initOmits.add("cron");
      if (knobs.noFrameStamps) scriptedSdk.noFrameStamps = true;
      if (knobs.noLifecycle) scriptedSdk.noLifecycle = true;
      const t = h.send("cron", { from: "system" });
      await h.settle();
      return { h, t };
    }

    it.each([
      ["steering on", { steering: true }],
      ["steering off", { steering: false }],
      ["steering off, frames unstamped: the `started` before its init says so", { steering: false, noFrameStamps: true }],
      ["steering on, no lifecycle: its echo says so", { steering: true, noLifecycle: true }],
      ["steering off, no lifecycle: its first frame's stamp says so", { steering: false, noLifecycle: true }],
    ] as const)("%s: answered as its own [B2]", async (_name, knobs) => {
      const { h, t } = await cronTurn(knobs);
      expect(resolvedWith(t)).toBe(replyTo("cron"));
      expect(t.shipped).toEqual([replyTo("cron")]);
      expect(h.unowned).toEqual([]);
      expect(checkTrace(h)).toEqual([]);
      await expectHealthy(h);
    });

    it("steering off, no lifecycle, frames unstamped: no signal before its result, which then folds it in: answered at once, its text gone to the target [B2]", async () => {
      const { h, t } = await cronTurn({ steering: false, noFrameStamps: true, noLifecycle: true });
      expect(t.outcome).toEqual({ kind: "resolved", value: EMPTY_REPLY });
      expect(h.unowned.map((u) => u.shipped)).toEqual([[replyTo("cron")]]);
      expectNoneLost(h);
      await expectSessionUsable(h, OWNER);
      expectNoTimersLeft();
    });
  });

  it("a reply the CLI's turn left cut off before the fold goes to the target, with its mark, not to the message folded in after it [B2]", async () => {
    const h = createTurnHarness({ unowned: true });
    const t = await queuedBehindCliTurn(h, [
      { text: "cut", aborted: true }, { gate: "cli" }, { echo: true }, { text: "after" }, { result: "success", origin: { kind: "task-notification", runId: "r1" } },
    ]);
    expect(h.unowned.map((u) => u.shipped)).toEqual([[]]);
    scriptedSdk.gates.release("cli");
    await h.settle();
    expect(h.unowned.map((u) => u.shipped)).toEqual([["cut\n…(reply cut off)"]]);
    expect(t.shipped).toEqual(["after"]);
    expect(resolvedWith(t)).toBe("after");
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  // Each fold signal alone is enough (observed together: echo, then
  // `started`, then the stamped frame; with replays off, no echo).
  it.each([
    ["its echo alone (no lifecycle, unstamped frames)", { steering: true, noLifecycle: true, noFrameStamps: true }],
    ["its `started` alone (replays off, unstamped frames)", { steering: false, noFrameStamps: true }],
    ["the next frame's stamp alone (replays off, no lifecycle)", { steering: false, noLifecycle: true }],
  ] as const)("a fold told by %s: what follows it is the message's [B2]", async (_name, knobs) => {
    const h = createTurnHarness({ unowned: true, steering: knobs.steering });
    if ("noLifecycle" in knobs) scriptedSdk.noLifecycle = true;
    if ("noFrameStamps" in knobs) scriptedSdk.noFrameStamps = true;
    const t = await queuedBehindCliTurn(h, [
      { text: "before" }, { tool: "Bash", id: "c1" }, { gate: "cli" }, { echo: true }, { toolResult: "ok", id: "c1" },
      { text: "after" }, { result: "success", origin: { kind: "task-notification", runId: "r1" } },
    ]);
    scriptedSdk.gates.release("cli");
    await h.settle();
    expect(h.unowned.map((u) => [u.shipped, u.outcome])).toEqual([[["before"], { kind: "resolved", value: "before" }]]);
    expect(t.shipped).toEqual(["after"]);
    expect(resolvedWith(t)).toBe("after");
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("the CLI dying while a message is parked behind its own turn: the message is retried once on a new CLI, the report's target fails [R1, B2]", async () => {
    const h = createTurnHarness({ unowned: true });
    const t = await queuedBehindCliTurn(h, [{ text: "early" }, { gate: "cli" }, { text: "late" }, REPORT_RESULT]);
    scriptedSdk.current(OWNER)!.crash(1);
    await h.settle();
    expect(resolvedWith(t)).toBe(replyTo("p"));
    expect(h.unowned.map((u) => u.outcome?.kind)).toEqual(["rejected"]);
    expect(scriptedSdk.queries).toHaveLength(2);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });
});
