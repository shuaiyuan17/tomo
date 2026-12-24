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
  expectSessionUsable, expectSerialisedPerKey, expectNoTimersLeft, pinned, freshSessionsDir, checkTrace, OWNER,
} = await import("./helpers/turn-harness.js");
const { STEER_MERGED, TurnInterruptedError } = await import("../src/agent/sdk-result.js");

type Harness = ReturnType<typeof createTurnHarness>;
type Handle = ReturnType<Harness["send"]>;
type Step = import("./helpers/scripted-sdk.js").ScriptStep;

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
const CLI_TURN: Step[] = [{ gate: "cli" }, { text: "report" }, { result: "success", uuids: "none", origin: { kind: "task-notification", runId: "r1" } }];

/** A warm session (the CLI has started a turn), then `p` pulled while the CLI runs a turn it started itself: `p` waits in the CLI's queue. */
async function queuedBehindCliTurn(h: Harness, cliSteps: Step[] = CLI_TURN): Promise<Handle> {
  scriptedSdk.gates.arm("sdk.pull");
  const warm = h.send("warm");
  await h.settle();
  scriptedSdk.gates.release("sdk.pull");
  scriptedSdk.gates.arm("sdk.pull");
  await h.settle();
  expect(resolvedWith(warm)).toBe(replyTo("warm"));
  const t = h.send("p");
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

describe("a cancel that does not answer true: the interrupt, as before", () => {
  it("a cancel that throws falls back to the interrupt; the message is not marked not run [P1]", async () => {
    const h = createTurnHarness();
    const t = await queuedBehindCliTurn(h);
    cancelAnswering(async () => { throw new Error("Unsupported control request subtype: cancel_async_message"); });
    expect(await h.stop(OWNER)).toBe(false);
    expect(h.stops.at(-1)!.outcome).toBe("still-running");
    await h.settle();
    expect(scriptedSdk.queries[0].interrupts).toHaveLength(1);
    expect(resolvedWith(t)).toBe(replyTo("p"));
    expect(t.replyContext.notRun).toBeUndefined();
    await expectHealthy(h);
  });

  it("a cancel that answers something other than true (no `cancelled` in the response) falls back to the interrupt [P1]", async () => {
    const h = createTurnHarness();
    const t = await queuedBehindCliTurn(h);
    cancelAnswering(async () => undefined);
    expect(await h.stop(OWNER)).toBe(false);
    expect(h.stops.at(-1)!.outcome).toBe("still-running");
    await h.settle();
    expect(scriptedSdk.queries[0].interrupts).toHaveLength(1);
    expect(resolvedWith(t)).toBe(replyTo("p"));
    expect(t.replyContext.notRun).toBeUndefined();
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

  it.each(["answer", "reject"] as const)("the frame arriving while Stop waits on the interrupt (as observed): the turn ends then, not at the inactivity timeout, and Stop says so whatever the interrupt then does (%s) [P1]", async (interruptAnswer) => {
    const h = createTurnHarness();
    const t = await queuedBehindCliTurn(h);
    cancelAnswering(async () => false);
    scriptedSdk.interruptAnswer = interruptAnswer;
    scriptedSdk.gates.arm("sdk.interrupt");
    const stopped = h.stop(OWNER);
    await h.settle();
    expect(t.outcome).toBeUndefined();
    scriptedSdk.current(OWNER)!.dropQueued(uuidOf("p"));
    await h.settle();
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.replyContext.notRun).toBe(true);
    scriptedSdk.gates.release("sdk.interrupt");
    expect(await stopped).toBe(true);
    // A refused interrupt left the CLI's own turn running.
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
    // A CLI turn with no block of its own (F9 would hand it to `p`).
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

  it("the CLI crashing while the cancel is in flight: the SDK rejects the cancel, Stop says it could not stop, and the turn is retried once on a new CLI (F10) [P1, R1]", async () => {
    const h = createTurnHarness();
    const t = await queuedBehindCliTurn(h);
    scriptedSdk.gates.arm("sdk.cancel");
    const stopped = h.stop(OWNER);
    await h.settle();
    scriptedSdk.current(OWNER)!.crash(0, "SIGKILL");
    await h.settle();
    scriptedSdk.gates.release("sdk.cancel");
    await h.settle();
    expect(await stopped).toBe(false);
    // The session died under the Stop, and its turn goes on to the R1 retry.
    expect(h.stops.at(-1)!.outcome).toBe("still-running");
    expect(resolvedWith(t)).toBe(replyTo("p"));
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
    expect(resolvedWith(s)).toBe(STEER_MERGED);
    scriptedSdk.gates.release("cli");
    await h.settle();
    expectNoneLost(h);
    await expectSessionUsable(h, OWNER);
  });
});

describe("a turn the CLI started itself, running ahead of a queued message (finding F9, current behaviour)", () => {
  it("its blocks go to the owner's request whose message waits behind it [B2]", async () => {
    const h = createTurnHarness();
    const t = await queuedBehindCliTurn(h, [{ text: "early" }, { gate: "cli" }, { text: "late" }, { result: "success", uuids: "none", origin: { kind: "task-notification", runId: "r1" } }]);
    expect(t.shipped, pinned("F9/B2")).toEqual(["early"]);
    scriptedSdk.gates.release("cli");
    await h.settle();
    expect(checkTrace(h), pinned("F9/B2")).toContain("foreign-block:T2:early");
  });

  it("…and, once Stop cancelled that message, to the steer promoted after it [B2]", async () => {
    const h = createTurnHarness();
    const t = await queuedBehindCliTurn(h);
    const s = h.steer("s");
    await h.settle();
    expect(await h.stop(OWNER)).toBe(true);
    await h.settle();
    expect(resolvedWith(t)).toBe("NO_REPLY");
    scriptedSdk.gates.release("cli");
    await h.settle();
    expect(s.shipped, pinned("F9/B2")).toEqual(["report", replyTo("s")]);
    expect(checkTrace(h), pinned("F9/B2")).toContain("foreign-block:T3:report");
  });
});
