import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Steering against each state of the running turn, and the hand-off-sensitive
 * paths around it, on the real manager and session over the scripted SDK. A
 * steer either joins the running turn (merged) or runs as a turn of its own,
 * and the CLI takes its text into exactly one turn (docs/turn-dispatch-invariants.md, ST1–ST3).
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
const { SdkResultError, SteerDeclinedError, TurnInterruptedError, STEER_MERGED } = await import("../src/agent/sdk-result.js");

type Harness = ReturnType<typeof createTurnHarness>;
type Handle = ReturnType<Harness["send"]>;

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
  await expectSessionUsable(h);
  expectNoTimersLeft();
}

function value(t: Handle): string {
  expect(t.outcome?.kind, `${t.id}: ${t.outcome?.kind === "rejected" ? t.outcome.error.message : "pending"}`).toBe("resolved");
  return (t.outcome as { value: string }).value;
}

function error(t: Handle): Error {
  expect(t.outcome?.kind, `${t.id} should have failed`).toBe("rejected");
  return (t.outcome as { error: Error }).error;
}

/** How many CLI turns took the message `text` (echoed in, or started with it). */
function turnsTaking(text: string): number {
  const uuids = scriptedSdk.inputsOn(OWNER).filter((i) => i.text === text).map((i) => i.uuid);
  return scriptedSdk.turnsOn(OWNER).filter((turn) => uuids.some((u) => turn.inputs.includes(u) || turn.echoed.includes(u))).length;
}

/** Start a turn held at its `hold` gate after one block. */
async function heldTurn(h: Harness, steps: import("./helpers/scripted-sdk.js").ScriptStep[], opts?: { web?: boolean; interactive?: boolean }): Promise<Handle> {
  scriptedSdk.script(steps);
  const t = h.send("p", opts);
  await h.settle();
  expect(scriptedSdk.gates.isWaiting("hold")).toBe(true);
  return t;
}

describe("a steer against each state of the turn", () => {
  it("on an idle session it runs as its own turn [ST1]", async () => {
    const h = createTurnHarness();
    const s = h.steer("s");
    await h.settle();
    expect(value(s)).toBe(replyTo("s"));
    expect(turnsTaking("s")).toBe(1);
    await expectHealthy(h);
  });

  it("taken at a tool boundary it joins the running turn: merged, answered by that turn, never run again [ST1]", async () => {
    const h = createTurnHarness();
    const t = await heldTurn(h, [{ text: "a1" }, { gate: "hold" }, { tool: "Bash" }, { echo: true }, { toolResult: "ok" }, { text: "a2" }, { result: "success" }]);
    const s = h.steer("s");
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(value(s)).toBe(STEER_MERGED);
    expect(value(t)).toContain("a2");
    expect(turnsTaking("s")).toBe(1);
    expect(scriptedSdk.turnsOn(OWNER)).toHaveLength(1);
    // A merged steer is not a turn ending: only the owning turn reports one.
    expect(h.completions).toEqual([OWNER]);
    await expectHealthy(h);
  });

  it("missing every tool boundary it runs next as its own turn, after the running turn's result [ST1]", async () => {
    const h = createTurnHarness();
    const t = await heldTurn(h, [{ text: "b1" }, { gate: "hold" }, { text: "b2" }, { result: "success" }]);
    const s = h.steer("s");
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(value(t)).toContain("b2");
    expect(value(s)).toBe(replyTo("s"));
    expect(turnsTaking("s")).toBe(1);
    expect(t.delivered).toEqual(["b1", "b2"]);
    expect(s.delivered).toEqual([replyTo("s")]);
    await expectHealthy(h);
  });

  it("arriving while the result is being processed it runs as its own turn next [ST1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.gates.arm("sdk.contextUsage");
    scriptedSdk.script([{ text: "c1" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    expect(scriptedSdk.gates.isWaiting("sdk.contextUsage")).toBe(true);
    const s = h.steer("s");
    await h.settle();
    scriptedSdk.gates.release("sdk.contextUsage");
    await h.settle();
    expect(value(t)).toBe("c1");
    expect(value(s)).toBe(replyTo("s"));
    expect(turnsTaking("s")).toBe(1);
    await expectHealthy(h);
  });

  it("two steers that miss the turn run as one batch: the first owns it, the second is merged into it [ST1]", async () => {
    const h = createTurnHarness();
    const t = await heldTurn(h, [{ text: "d1" }, { gate: "hold" }, { result: "success" }]);
    const s1 = h.steer("s1");
    const s2 = h.steer("s2");
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(value(t)).toBe("d1");
    expect(value(s1)).toBe(replyTo("s1\ns2"));
    expect(value(s2)).toBe(STEER_MERGED);
    expect(turnsTaking("s1")).toBe(1);
    expect(turnsTaking("s2")).toBe(1);
    await expectHealthy(h);
  });

  it("merged into a turn that then fails: a chat steer resolves merged with the failure noted, a web steer is failed with it [ST2]", async () => {
    const h = createTurnHarness();
    const t = await heldTurn(h, [{ text: "e1" }, { gate: "hold" }, { echo: true }, { result: "error_during_execution" }], { web: true });
    const chat = h.steer("chat");
    const web = h.steer("web", { web: true });
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(error(t)).toBeInstanceOf(SdkResultError);
    expect(value(chat)).toBe(STEER_MERGED);
    expect(chat.replyContext.joinedFailure?.error).toBeInstanceOf(SdkResultError);
    expect(error(web)).toBeInstanceOf(SdkResultError);
    expect(web.joined).toBe(true);
    await expectHealthy(h);
  });

  it("still pending when the turn fails, it runs as its own turn next [ST1]", async () => {
    const h = createTurnHarness();
    const t = await heldTurn(h, [{ text: "f1" }, { gate: "hold" }, { result: "error_during_execution" }]);
    const s = h.steer("s");
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(error(t)).toBeInstanceOf(SdkResultError);
    expect(value(s)).toBe(replyTo("s"));
    await expectHealthy(h);
  });

  it("refused by the session's steering rule it is declined before injection: nothing reaches the CLI, no turn ending is reported [ST3]", async () => {
    const h = createTurnHarness({ deps: { refusesSteer: () => true } });
    const t = await heldTurn(h, [{ text: "g1" }, { gate: "hold" }, { result: "success" }]);
    const s = h.steer("s");
    await h.settle();
    expect(error(s)).toBeInstanceOf(SteerDeclinedError);
    expect(scriptedSdk.inputsOn(OWNER).map((i) => i.text)).toEqual(["p"]);
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(value(t)).toBe("g1");
    expect(h.completions).toEqual([OWNER]);
    await expectHealthy(h);
  });

  it("a web steer into a turn that is not interactive is declined at injection [ST3]", async () => {
    const h = createTurnHarness();
    const t = await heldTurn(h, [{ text: "h1" }, { gate: "hold" }, { result: "success" }]);
    const s = h.steer("s", { web: true });
    await h.settle();
    expect(error(s)).toBeInstanceOf(SteerDeclinedError);
    expect(s.steerHandedOff).toBe(false);
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(value(t)).toBe("h1");
    await expectHealthy(h);
  });

  it("pending when the owner stops the turn, it runs next as its own turn [ST1]", async () => {
    const h = createTurnHarness();
    const t = await heldTurn(h, [{ text: "i1" }, { gate: "hold" }, { result: "success" }]);
    const s = h.steer("s");
    await h.settle();
    expect(await h.manager.stopTurn(OWNER)).toBe("stopped");
    await h.settle();
    expect(t.replyContext.stopped).toBe(true);
    expect(value(t)).toBe("i1");
    expect(value(s)).toBe(replyTo("s"));
    await expectHealthy(h);
  });

  it("a /rewind ends the turn and every steer riding on it, merged or pending, as rewound [I1]", async () => {
    const h = createTurnHarness();
    const t = await heldTurn(h, [{ text: "j1" }, { gate: "hold" }, { echo: true }, { gate: "hold2" }, { result: "success" }]);
    const merged = h.steer("merged");
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    const pending = h.steer("pending");
    await h.settle();
    const suspended = h.manager.suspendForRewind(OWNER);
    await h.settle();
    const { droppedMessages, release } = await suspended;
    expect(droppedMessages).toBe(2);
    for (const r of [t, merged, pending]) expect(error(r)).toBeInstanceOf(TurnInterruptedError);
    expect(error(t).message).toBe("Turn stopped by /rewind.");
    release();
    await expectHealthy(h);
  });
});

describe("Stop while the result is being processed, with a steer queued behind the turn", () => {
  it("Stop answers false and sends no interrupt: the finished turn resolves as finished, and the steer's turn runs normally [P1, ST1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ text: "c1" }, { gate: "hold" }, { result: "success" }], [{ text: "s1" }, { gate: "hold2" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    const s = h.steer("s");
    await h.settle();
    scriptedSdk.gates.arm("sdk.contextUsage");
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(scriptedSdk.gates.isWaiting("sdk.contextUsage")).toBe(true);
    // The CLI has started the steer's turn; the session still reads the
    // context usage for the turn whose result is in.
    expect(scriptedSdk.current(OWNER)!.runningTurn).not.toBeNull();
    expect(await h.stop(OWNER)).toBe(false);
    expect(scriptedSdk.current(OWNER)!.interrupts).toEqual([]);
    expect((h.session() as unknown as { cliTurns: { stopRequestedFor: unknown } }).cliTurns.stopRequestedFor).toBeNull();
    scriptedSdk.gates.release("sdk.contextUsage");
    await h.settle();
    expect(value(t)).toBe("c1");
    expect(t.replyContext.stopped).toBeUndefined();
    scriptedSdk.gates.release("hold2");
    await h.settle();
    expect(value(s)).toBe("s1");
    expect(s.replyContext.stopped).toBeUndefined();
    expect(checkTrace(h)).toEqual([]);
    await expectSessionUsable(h);
  });

  it("the same while a block is still being delivered and the result waits behind it: Stop answers false, the steer's turn runs [P1, ST1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ gate: "hold" }, { text: "c1" }, { result: "success" }], [{ text: "s1" }, { gate: "hold2" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    const s = h.steer("s");
    await h.settle();
    scriptedSdk.gates.arm("sink.block");
    scriptedSdk.gates.release("hold");
    await h.settle();
    // c1's delivery holds the event loop; the result arrived behind it, and
    // the CLI has started the steer's turn.
    expect(scriptedSdk.gates.isWaiting("sink.block")).toBe(true);
    expect(scriptedSdk.current(OWNER)!.runningTurn).not.toBeNull();
    expect(t.outcome).toBeUndefined();
    expect(await h.stop(OWNER)).toBe(false);
    expect(scriptedSdk.current(OWNER)!.interrupts).toEqual([]);
    scriptedSdk.gates.release("sink.block");
    await h.settle();
    expect(value(t)).toBe("c1");
    expect(t.replyContext.stopped).toBeUndefined();
    scriptedSdk.gates.release("hold2");
    await h.settle();
    expect(value(s)).toBe("s1");
    expect(checkTrace(h)).toEqual([]);
    await expectSessionUsable(h);
  });

  it("once the turn it was pressed on has resolved, Stop reaches the steer's turn, which ends stopped [P1, ST1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ text: "c1" }, { gate: "hold" }, { result: "success" }], [{ text: "s1" }, { gate: "hold2" }, { text: "s2" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    const s = h.steer("s");
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(value(t)).toBe("c1");
    expect(await h.stop(OWNER)).toBe(true);
    await h.settle();
    expect(value(s)).toBe("s1");
    expect(s.replyContext.stopped).toBe(true);
    expect(t.replyContext.stopped).toBeUndefined();
    expect(checkTrace(h)).toEqual([]);
    scriptedSdk.gates.release("hold2");
    await expectSessionUsable(h);
  });
});

describe("a steer sent just after a promoted steer's turn started (Q5)", () => {
  /** t's result is in and its context read held; the CLI has started s1's turn. Then s2 is steered. */
  async function steerAfterPromotedTurnStarted(h: Harness, texts: [string, string] = ["s1", "s2"]): Promise<{ t: Handle; s1: Handle; s2: Handle }> {
    scriptedSdk.script([{ text: "c1" }, { gate: "hold" }, { result: "success" }], [{ text: "r1" }, { gate: "hold1" }, { result: "success" }], [{ text: "r2" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    const s1 = h.steer(texts[0]);
    await h.settle();
    scriptedSdk.gates.arm("sdk.contextUsage");
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(scriptedSdk.gates.isWaiting("sdk.contextUsage")).toBe(true);
    expect(scriptedSdk.current(OWNER)!.runningTurn).not.toBeNull();
    const s2 = h.steer(texts[1]);
    await h.settle();
    scriptedSdk.gates.release("sdk.contextUsage");
    await h.settle();
    return { t, s1, s2 };
  }

  it("the same with both steers saying the same words: the promoted steer's echo is its own, not the later one's [ST1, B2]", async () => {
    const h = createTurnHarness({ unowned: true });
    const { s1, s2 } = await steerAfterPromotedTurnStarted(h, ["ok", "ok"]);
    expect(s2.outcome).toBeUndefined();
    scriptedSdk.gates.release("hold1");
    await h.settle();
    expect([value(s1), value(s2)]).toEqual(["r1", "r2"]);
    expect(h.unowned).toEqual([]);
    expect(scriptedSdk.turnsOn(OWNER)).toHaveLength(3);
    // Not checkTrace: its checkers tell messages apart by their text.
    await expectSessionUsable(h);
  });

  it("the turn's init names only the promoted steer: the later one is not taken as batched, and runs as the turn of its own the CLI gives it [ST1, B2]", async () => {
    const h = createTurnHarness({ unowned: true });
    const { t, s1, s2 } = await steerAfterPromotedTurnStarted(h);
    expect(s2.outcome).toBeUndefined();
    scriptedSdk.gates.release("hold1");
    await h.settle();
    expect(value(t)).toBe("c1");
    expect(value(s1)).toBe("r1");
    expect(value(s2)).toBe("r2");
    expect(h.unowned).toEqual([]);
    expect(turnsTaking("s2")).toBe(1);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("two steers batched into the promoted turn with no echoes (replays off): the init naming both joins the second, before any frame of that turn [ST1]", async () => {
    const h = createTurnHarness({ timeoutMs: 60_000, steering: false });
    const t = await heldTurn(h, [{ text: "d1" }, { gate: "hold" }, { result: "success" }]);
    scriptedSdk.script([{ gate: "hold2" }, { text: replyTo("s1\ns2") }, { result: "success" }]);
    const s1 = h.steer("s1");
    const s2 = h.steer("s2");
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(scriptedSdk.gates.isWaiting("hold2")).toBe(true);
    expect(s2.folded).toBe(true);
    scriptedSdk.gates.release("hold2");
    await h.settle();
    expect(value(t)).toBe("d1");
    expect(value(s1)).toBe(replyTo("s1\ns2"));
    expect(value(s2)).toBe(STEER_MERGED);
    expect(scriptedSdk.turnsOn(OWNER)).toHaveLength(2);
    await expectHealthy(h);
  });

  it("two steers sent after the promoted steer's turn started, before its echo: neither is taken as batched; the CLI runs them after it [ST1, B2]", async () => {
    const h = createTurnHarness({ unowned: true });
    scriptedSdk.script([{ text: "c1" }, { gate: "hold" }, { result: "success" }], [{ text: "r1" }, { gate: "hold1" }, { result: "success" }], [{ text: "r23" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    const s1 = h.steer("s1");
    await h.settle();
    scriptedSdk.gates.arm("sdk.contextUsage");
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(scriptedSdk.gates.isWaiting("sdk.contextUsage")).toBe(true);
    const s2 = h.steer("s2");
    const s3 = h.steer("s3");
    await h.settle();
    scriptedSdk.gates.release("sdk.contextUsage");
    await h.settle();
    expect([s2.outcome, s3.outcome]).toEqual([undefined, undefined]);
    scriptedSdk.gates.release("hold1");
    await h.settle();
    expect([value(t), value(s1)]).toEqual(["c1", "r1"]);
    // The CLI runs the two as one batch: the first owns it, the second is merged into it.
    expect([value(s2), value(s3)]).toEqual(["r23", STEER_MERGED]);
    expect(h.unowned).toEqual([]);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("an init naming none on a CLI that names them (a guard; not observed): not taken as batched either [ST1, B2]", async () => {
    scriptedSdk.initOmits = new Set(["s1"]);
    const h = createTurnHarness({ unowned: true });
    const { s1, s2 } = await steerAfterPromotedTurnStarted(h);
    scriptedSdk.gates.release("hold1");
    await h.settle();
    expect([value(s1), value(s2)]).toEqual(["r1", "r2"]);
    expect(h.unowned).toEqual([]);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("an init naming nothing (a CLI that never names them): taken as batched into the promoted turn; its own turn's reply then goes to the unowned-turn target (Q5, what is left) [ST1]", async () => {
    scriptedSdk.initNamesMessages = false;
    const h = createTurnHarness({ unowned: true });
    const { s1, s2 } = await steerAfterPromotedTurnStarted(h);
    scriptedSdk.gates.release("hold1");
    await h.settle();
    expect(value(s1)).toBe("r1");
    expect(value(s2)).toBe(STEER_MERGED);
    expect(h.unowned.flatMap((u) => u.shipped)).toEqual(["r2"]);
    await expectSessionUsable(h);
  });
});

describe("a steer whose echo does not come back as sent", () => {
  it("a steer the CLI takes, with no echo, into a turn it started itself while no request was claimed (no unowned-turn target, the owner's message parked): it joins that turn on the CLI's word, and the parked message runs on its own [ST1, B2, F7]", async () => {
    const h = createTurnHarness();
    h.send("warm");
    await h.settle();
    scriptedSdk.current(OWNER)!.cliTurn([{ gate: "cli" }, { echo: true, silent: true, of: ["s"] }, { text: "x" }, { result: "success", uuids: "none" }]);
    await h.settle();
    const t = h.send("p");
    await h.settle();
    const st = h.steer("s");
    await h.settle();
    scriptedSdk.gates.release("cli");
    await h.settle();
    expect(value(st)).toBe(STEER_MERGED);
    expect(value(t)).toBe(replyTo("p"));
    expect(scriptedSdk.turnsOn(OWNER).map((x) => x.selfStarted)).toEqual([false, true, false]);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  async function foldedWithEcho(echo: import("./helpers/scripted-sdk.js").ScriptStep, steering = true, result: import("./helpers/scripted-sdk.js").ScriptStep = { result: "success" }) {
    const h = createTurnHarness({ timeoutMs: 60_000, steering });
    const t = await heldTurn(h, [{ text: "a1" }, { gate: "hold" }, { tool: "Bash" }, echo, { toolResult: "ok" }, { text: "a2" }, result]);
    const s = h.steer("s");
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    return { h, t, s };
  }

  const ECHOES = [
    ["no echo at all (a lost replay frame)", { echo: true, silent: true }],
    ["an echo with other text than was sent", { echo: true, text: "s, reworded" }],
  ] as const;

  for (const [name, echo] of ECHOES) {
    it(`${name}: the CLI's \`started\` for it says it took it, and it joins the turn (F7) [ST1]`, async () => {
      scriptedSdk.noFrameStamps = true;
      const { h, t, s } = await foldedWithEcho(echo);
      expect(value(t)).toBe("a1\na2");
      expect(value(s)).toBe(STEER_MERGED);
      expect(turnsTaking("s")).toBe(1);
      expect(scriptedSdk.turnsOn(OWNER)).toHaveLength(1);
      expect(checkTrace(h)).toEqual([]);
      await expectHealthy(h);
    });

    it(`${name}, and no \`started\` either: the result naming it says so, and it joins the turn there (F7) [ST1]`, async () => {
      scriptedSdk.noLifecycle = true;
      scriptedSdk.noFrameStamps = true;
      const { h, t, s } = await foldedWithEcho(echo);
      expect(value(t)).toBe("a1\na2");
      expect(value(s)).toBe(STEER_MERGED);
      expect(scriptedSdk.turnsOn(OWNER)).toHaveLength(1);
      expect(checkTrace(h)).toEqual([]);
      await expectHealthy(h);
    });
  }

  it("two steers folded at one boundary, nothing naming them before the result: the result names both, and both join there [ST1]", async () => {
    scriptedSdk.noLifecycle = true;
    scriptedSdk.noFrameStamps = true;
    const h = createTurnHarness({ timeoutMs: 60_000 });
    const t = await heldTurn(h, [{ text: "a1" }, { gate: "hold" }, { tool: "Bash" }, { echo: true, silent: true }, { toolResult: "ok" }, { text: "a2" }, { result: "success" }]);
    const s1 = h.steer("s1");
    const s2 = h.steer("s2");
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(value(t)).toBe("a1\na2");
    expect([value(s1), value(s2)]).toEqual([STEER_MERGED, STEER_MERGED]);
    expect(scriptedSdk.turnsOn(OWNER)).toHaveLength(1);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("one steer taken on its `started`, a second sent after the tool round: only the first joins; the second runs as a turn of its own [ST1]", async () => {
    scriptedSdk.noFrameStamps = true;
    const h = createTurnHarness({ timeoutMs: 60_000 });
    const t = await heldTurn(h, [{ text: "a1" }, { gate: "hold" }, { tool: "Bash" }, { echo: true, silent: true }, { toolResult: "ok" }, { gate: "hold2" }, { text: "a2" }, { result: "success" }]);
    const s1 = h.steer("s1");
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    const s2 = h.steer("s2");
    await h.settle();
    scriptedSdk.gates.release("hold2");
    await h.settle();
    expect(value(t)).toBe("a1\na2");
    expect(value(s1)).toBe(STEER_MERGED);
    expect(value(s2)).toBe(replyTo("s2"));
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("a web steer taken so is joined as the CLI took it: its receipt says the model has it [ST1]", async () => {
    scriptedSdk.noFrameStamps = true;
    const h = createTurnHarness({ timeoutMs: 60_000 });
    const t = await heldTurn(h, [{ text: "a1" }, { gate: "hold" }, { tool: "Bash" }, { echo: true, silent: true }, { toolResult: "ok" }, { text: "a2" }, { result: "success" }], { web: true, interactive: true });
    const s = h.steer("s", { web: true });
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(value(t)).toBe("a1\na2");
    expect(value(s)).toBe(STEER_MERGED);
    expect(s.joined).toBe(true);
    expect(s.joinedEchoed).toBe(true);
    await expectHealthy(h);
  });

  it("nothing from the CLI naming it (no echo, no `started`, an unstamped result): it still waits for a turn of its own that never comes, and fails at the inactivity timeout (finding F7, what is left of it) [ST1]", async () => {
    scriptedSdk.noLifecycle = true;
    scriptedSdk.noFrameStamps = true;
    const { h, t, s } = await foldedWithEcho({ echo: true, silent: true }, true, { result: "success", uuids: "none" });
    expect(value(t)).toBe("a1\na2");
    expect(turnsTaking("s")).toBe(1);
    expect(s.outcome, pinned("F7/ST1")).toBeUndefined();
    expect(h.manager.isBusy(OWNER)).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    await h.settle();
    expect(error(s).message, pinned("F7/ST1")).toMatch(/timed out/);
    expect(scriptedSdk.current(OWNER)!.closed).toBe(true);
    await expectSessionUsable(h);
  });

  it("an echo carrying a task-notification origin is still matched: the steer joins the turn [ST1]", async () => {
    const { h, t, s } = await foldedWithEcho({ echo: true, origin: { kind: "task-notification", runId: "r1" } });
    expect(value(t)).toBe("a1\na2");
    expect(value(s)).toBe(STEER_MERGED);
    await expectHealthy(h);
  });

  it("with steering off the CLI echoes nothing, but its `started` (sent with replays off too, F9) says it took a steer injected anyway, which joins; ingress never steers then (config.steering gates both paths) [ST1]", async () => {
    const { h, t, s } = await foldedWithEcho({ echo: true }, false);
    expect(scriptedSdk.current(OWNER)!.options.replays).toBe(false);
    expect(value(t)).toBe("a1\na2");
    expect(value(s)).toBe(STEER_MERGED);
    await expectHealthy(h);
  });
});

describe("a steer when the CLI dies under the turn", () => {
  it("still in the CLI's queue: the turn and the steer each run again on the new session, the later one first (finding F4, current behaviour) [ST1, R1, S1]", async () => {
    const h = createTurnHarness();
    const t = await heldTurn(h, [{ gate: "hold" }, { exit: 1 }]);
    const s = h.steer("s");
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(value(t)).toBe(replyTo("p"));
    expect(value(s)).toBe(replyTo("s"));
    expect(scriptedSdk.queries).toHaveLength(2);
    // Current behaviour: both wait for one rebuild; the turn that started it
    // awaits startCreate()'s wrapper, the steer awaits the build itself and
    // resumes a microtask earlier, so it claims the new session first. S1
    // expects the order they were sent in: "p" then "s".
    expect(scriptedSdk.queries[1].inputs.map((i) => i.text), pinned("F4/S1")).toEqual(["s", "p"]);
    await expectHealthy(h);
  });

  it("a chat steer the dead CLI had folded in and written down: merged into the turn's retry, which resumes a conversation holding it; no error, not run again [ST1, R3]", async () => {
    const h = createTurnHarness();
    // The tool call after the echo is the next model frame: the CLI writes the folded steer down there.
    const t = await heldTurn(h, [{ gate: "hold" }, { echo: true }, { tool: "Read" }, { gate: "hold2" }, { exit: 1 }]);
    const s = h.steer("s");
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(s.folded).toBe(true);
    scriptedSdk.gates.release("hold2");
    await h.settle();
    expect(value(s)).toBe(STEER_MERGED);
    expect(turnsTaking("s")).toBe(1);
    expect(value(t)).toBe(replyTo("p"));
    expect(scriptedSdk.queries[1].inputs.map((i) => i.text)).toEqual(["p"]);
    expect(scriptedSdk.queries[1].options.resume).toBe(scriptedSdk.queries[0].sessionId);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("a chat steer the dead CLI had echoed but not yet written down (killed before its next model frame): run once as a turn of its own [ST1, R3]", async () => {
    const h = createTurnHarness();
    const t = await heldTurn(h, [{ gate: "hold" }, { echo: true }, { gate: "hold2" }, { exit: 1 }]);
    const s = h.steer("s");
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(s.folded).toBe(true);
    scriptedSdk.gates.release("hold2");
    await h.settle();
    expect(value(t)).toBe(replyTo("p"));
    expect(value(s)).toBe(replyTo("s"));
    expect(turnsTaking("s")).toBe(2);
    expect(scriptedSdk.queries).toHaveLength(2);
    expect(scriptedSdk.queries[1].inputs.map((i) => i.text).sort()).toEqual(["p", "s"]);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("a chat steer folded into the retry's own turn, which then dies too: no further retry holds it, so it runs once on its own [ST1, R3]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script(
      [{ gate: "hold" }, { exit: 1 }],
      [{ gate: "r1" }, { echo: true }, { tool: "Read" }, { gate: "r2" }, { exit: 1 }],
    );
    const t = h.send("p");
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(scriptedSdk.gates.isWaiting("r1")).toBe(true);
    const s = h.steer("s");
    await h.settle();
    scriptedSdk.gates.release("r1");
    await h.settle();
    expect(s.folded).toBe(true);
    scriptedSdk.gates.release("r2");
    await h.settle();
    // Written down in the conversation the retry ran, but nothing resumes it to answer.
    expect(t.outcome?.kind).toBe("rejected");
    expect(value(s)).toBe(replyTo("s"));
    expect(turnsTaking("s")).toBe(2);
    expect(checkTrace(h)).toEqual([]);
    await expectSessionUsable(h);
  });

  it("a chat steer folded in and written down, shutdown's stop() landing while the turn's retry session builds: cut short, not merged into a retry that never runs [ST1, R3, X1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ gate: "hold" }, { echo: true }, { tool: "Read" }, { gate: "hold2" }, { exit: 1 }]);
    const t = h.send("p");
    await h.settle();
    const s = h.steer("s");
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    scriptedSdk.gates.arm("build.mcp");
    scriptedSdk.gates.release("hold2");
    await h.settle();
    expect(scriptedSdk.gates.isWaiting("build.mcp")).toBe(true);
    const stopped = h.manager.stop();
    scriptedSdk.gates.release("build.mcp");
    await h.settle();
    await stopped;
    await h.settle();
    expect(t.shutdownInterrupted).toBe(true);
    expect(s.outcome).toEqual({ kind: "resolved", value: "NO_REPLY" });
    expect(s.shutdownInterrupted).toBe(true);
  });

  it("a folded steer whose CLI dies once shutdown began: cut short with its turn, not run on a fresh CLI [ST1, R3, X1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ gate: "hold" }, { echo: true }, { gate: "hold2" }, { exit: 1 }]);
    const t = h.send("p");
    await h.settle();
    const s = h.steer("s");
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    h.manager.beginShutdown();
    scriptedSdk.gates.release("hold2");
    await h.settle();
    expect(scriptedSdk.queries).toHaveLength(1);
    expect(t.shutdownInterrupted).toBe(true);
    expect(s.shutdownInterrupted).toBe(true);
  });

  it("a steer whose turn's retry started before shutdown began is merged into it, though shutdown begins as it learns so [ST1, R3, X1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ gate: "hold" }, { echo: true }, { tool: "Read" }, { gate: "hold2" }, { exit: 1 }]);
    const t = h.send("p");
    await h.settle();
    const s = h.steer("s");
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    // Shutdown begins in the tick the retry starts, before the steer learns of the retry: the retry runs, and holds it.
    const manager = h.manager as unknown as { runTurnOnSession: (...args: unknown[]) => Promise<string> };
    const run = manager.runTurnOnSession.bind(h.manager);
    manager.runTurnOnSession = (...args: unknown[]) => { h.manager.beginShutdown(); manager.runTurnOnSession = run; return run(...args); };
    scriptedSdk.gates.release("hold2");
    await h.settle();
    expect(value(s)).toBe(STEER_MERGED);
    expect(value(t)).toBe(replyTo("p"));
    expect(turnsTaking("s")).toBe(1);
  });

  it("two chat steers batched into a promoted steer's turn: both merged into its retry, the transcript holding each [ST1, R3]", async () => {
    const h = createTurnHarness();
    const t = await heldTurn(h, [{ gate: "hold" }, { text: "t1" }, { result: "success" }]);
    scriptedSdk.script([{ gate: "hold2" }, { exit: 1 }]);
    const a = h.steer("a");
    await h.settle();
    const b = h.steer("b");
    const c = h.steer("c");
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(value(t)).toBe("t1");
    expect([a.folded, b.folded, c.folded]).toEqual([false, true, true]);
    scriptedSdk.gates.release("hold2");
    await h.settle();
    expect(value(a)).toBe(replyTo("a"));
    expect(value(b)).toBe(STEER_MERGED);
    expect(value(c)).toBe(STEER_MERGED);
    expect(turnsTaking("b")).toBe(1);
    expect(turnsTaking("c")).toBe(1);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("the same without eager flush: the CLI died before writing the batch down, so the retry's conversation holds neither and each runs once on its own [ST1, R3]", async () => {
    const h = createTurnHarness({ eagerFlush: false });
    const t = await heldTurn(h, [{ gate: "hold" }, { text: "t1" }, { result: "success" }]);
    scriptedSdk.script([{ gate: "hold2" }, { exit: 1 }]);
    const a = h.steer("a");
    await h.settle();
    const b = h.steer("b");
    const c = h.steer("c");
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(value(t)).toBe("t1");
    expect([a.folded, b.folded, c.folded]).toEqual([false, true, true]);
    scriptedSdk.gates.release("hold2");
    await h.settle();
    expect(value(a)).toBe(replyTo("a"));
    expect(value(b)).toBe(replyTo("b"));
    expect(value(c)).toBe(replyTo("c"));
    expect(turnsTaking("b")).toBe(2);
    expect(turnsTaking("c")).toBe(2);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("two chat steers batched into a promoted steer's turn that shipped before it died: no retry to merge into, each runs once on its own [ST1, R3]", async () => {
    const h = createTurnHarness();
    const t = await heldTurn(h, [{ gate: "hold" }, { text: "t1" }, { result: "success" }]);
    scriptedSdk.script([{ text: "a1" }, { gate: "hold2" }, { exit: 1 }]);
    const a = h.steer("a");
    await h.settle();
    const b = h.steer("b");
    const c = h.steer("c");
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(value(t)).toBe("t1");
    scriptedSdk.gates.release("hold2");
    await h.settle();
    expect(error(a).message).toMatch(/process exited/);
    expect(value(b)).toBe(replyTo("b"));
    expect(value(c)).toBe(replyTo("c"));
    expect(turnsTaking("a")).toBe(1);
    expect(turnsTaking("b")).toBe(2);
    expect(turnsTaking("c")).toBe(2);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("a chat steer merged into a turn that had already shipped a block: the turn is not retried, so the steer runs once on its own, though the model has it already [ST1, R3]", async () => {
    const h = createTurnHarness();
    const t = await heldTurn(h, [{ text: "a1" }, { gate: "hold" }, { tool: "Bash" }, { echo: true }, { toolResult: "ok" }, { tool: "Read" }, { gate: "hold2" }, { exit: 1 }]);
    const s = h.steer("s");
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(turnsTaking("s")).toBe(1);
    scriptedSdk.gates.release("hold2");
    await h.settle();
    expect(t.shipped).toEqual(["a1"]);
    expect(error(t).message).toMatch(/process exited/);
    expect(value(s)).toBe(replyTo("s"));
    expect(turnsTaking("s")).toBe(2);
    expect(turnsTaking("p")).toBe(1);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("a web steer the dead CLI had folded in and written down: merged into the turn's retry [ST1, R3]", async () => {
    const h = createTurnHarness();
    const t = await heldTurn(h, [{ gate: "hold" }, { echo: true }, { tool: "Read" }, { gate: "hold2" }, { exit: 1 }], { web: true });
    const s = h.steer("s", { web: true });
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    scriptedSdk.gates.release("hold2");
    await h.settle();
    expect(value(s)).toBe(STEER_MERGED);
    expect(turnsTaking("s")).toBe(1);
    expect(value(t)).toBe(replyTo("p"));
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("a steer folded into a turn that died finding no conversation: the retry starts a new one without it, the steer runs on its own, and neither drops the other's session [ST1, R1, R3]", async () => {
    const h = createTurnHarness();
    h.links.set(OWNER, "gone-id");
    // A file holding a conversation, so the fake resumes it and the turn gets as far as the fold.
    writeFileSync(join(scriptedSdk.sessionsDir!, "gone-id.jsonl"), `${JSON.stringify({ type: "user", uuid: "earlier" })}\n`);
    scriptedSdk.script(
      [{ gate: "hold" }, { echo: true }, { tool: "Read" }, { throws: "No conversation found with session ID: gone-id" }],
      [{ text: "h1" }, { result: "success" }],
      [{ text: "h2" }, { result: "success" }],
    );
    const t = h.send("p");
    await h.settle();
    const s = h.steer("s");
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(value(t)).toBe("h1");
    expect(value(s)).toBe("h2");
    // Sent again as a steer of its own, on the retry's session: one CLI, the new conversation.
    expect(scriptedSdk.queries.map((q) => q.inputs.map((i) => i.text))).toEqual([["p", "s"], ["p", "s"]]);
    expect(turnsTaking("s")).toBe(2);
    expect(h.links.get(OWNER)).toBe(scriptedSdk.sessionIdFor(OWNER));
    expect(checkTrace(h)).toEqual([]);
  });

  it("a steer folded into a new conversation's first turn whose CLI died before writing either down (no eager flush): the retry starts a new conversation, and the steer runs once on its own [ST1, R1, R3, F18]", async () => {
    const h = createTurnHarness({ eagerFlush: false });
    scriptedSdk.script(
      [{ gate: "hold" }, { echo: true }, { signal: "SIGKILL" }],
      [{ text: "h1" }, { result: "success" }],
      [{ text: "h2" }, { result: "success" }],
    );
    const t = h.send("p");
    await h.settle();
    const s = h.steer("s");
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(value(t)).toBe("h1");
    expect(value(s)).toBe("h2");
    expect(turnsTaking("s")).toBe(2);
    // The retry's CLI started a new conversation: nothing to resume.
    expect(h.opens[1]!.resumeId).toBeUndefined();
    expect(h.links.get(OWNER)).toBe(h.opens[1]!.plannedId);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it.each([false, true])("a steer merged into its turn's retry, which then dies too, is told its turn failed (web %s) [ST1, R3]", async (web) => {
    const h = createTurnHarness();
    scriptedSdk.script(
      [{ gate: "hold" }, { echo: true }, { tool: "Read" }, { gate: "hold2" }, { exit: 1 }],
      [{ gate: "r1" }, { exit: 1 }],
    );
    const t = h.send("p", { web });
    await h.settle();
    const s = h.steer("s", { web });
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    scriptedSdk.gates.release("hold2");
    await h.settle();
    expect(scriptedSdk.gates.isWaiting("r1")).toBe(true);
    // Merged into the retry, so it waits on it.
    expect(s.outcome).toBeUndefined();
    scriptedSdk.gates.release("r1");
    await h.settle();
    expect(error(t).message).toMatch(/exited/);
    if (web) {
      expect(error(s).message).toMatch(/exited/);
    } else {
      expect(value(s)).toBe(STEER_MERGED);
      expect(s.replyContext.joinedFailure?.error.message).toMatch(/exited/);
      expect(s.replyContext.joinedFailure?.shown).toBe(false);
    }
    expect(turnsTaking("s")).toBe(1);
    expect(checkTrace(h)).toEqual([]);
  });

  /** A turn that died with a steer folded in, written down: its retry, holding the steer merged into it, waits at `r1`. */
  async function mergedIntoHeldRetry(web: boolean, retry: import("./helpers/scripted-sdk.js").ScriptStep[] = [{ gate: "r1" }, { text: "late" }, { result: "success" }], interactive?: boolean, timeoutMs?: number) {
    const h = createTurnHarness(timeoutMs === undefined ? {} : { timeoutMs });
    scriptedSdk.script([{ gate: "hold" }, { echo: true }, { tool: "Read" }, { gate: "hold2" }, { exit: 1 }], retry);
    const t = h.send("p", { web, ...(interactive === undefined ? {} : { interactive }) });
    await h.settle();
    const s = h.steer("s", { web });
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    scriptedSdk.gates.release("hold2");
    await h.settle();
    expect(scriptedSdk.gates.isWaiting("r1")).toBe(true);
    expect(s.outcome).toBeUndefined();
    return { h, t, s };
  }

  it.each([
    ["an error result", false], ["an error result", true], ["the inactivity timeout", false], ["the inactivity timeout", true],
  ] as const)("a steer merged into its turn's retry, which ends on %s: told its turn failed, with that error (web %s) [ST1, R2, R3, R4]", async (ending, web) => {
    const timeout = ending === "the inactivity timeout";
    const { h, t, s } = await mergedIntoHeldRetry(web, [{ gate: "r1" }, timeout ? { hang: true } : { result: "error_during_execution" }], undefined, timeout ? 60_000 : undefined);
    scriptedSdk.gates.release("r1");
    await h.settle();
    if (timeout) {
      await vi.advanceTimersByTimeAsync(60_000);
      await h.settle();
    }
    const failure = error(t);
    expect(failure.message).toMatch(timeout ? /^Query timed out/ : /^Something went wrong/);
    expect(t.shutdownInterrupted).toBe(false);
    if (web) {
      expect(error(s)).toBe(failure);
    } else {
      expect(value(s)).toBe(STEER_MERGED);
      expect(s.replyContext.joinedFailure?.error).toBe(failure);
    }
    expect(scriptedSdk.queries).toHaveLength(2);
    expect(checkTrace(h)).toEqual([]);
  });

  it.each([false, true])("a steer merged into its turn's retry, which shutdown's stop() closes: cut short with it, as a steer merged into a first attempt is (web %s) [ST1, R3, X1]", async (web) => {
    const { h, t, s } = await mergedIntoHeldRetry(web);
    const stopping = h.manager.stop();
    await h.settle();
    scriptedSdk.gates.release("r1");
    await h.settle();
    await stopping;
    await h.settle();
    expect(value(t)).toBe("NO_REPLY");
    expect(t.shutdownInterrupted).toBe(true);
    expect(value(s)).toBe("NO_REPLY");
    expect(s.shutdownInterrupted).toBe(true);
    expect(s.replyContext.joinedFailure).toBeUndefined();
  });

  it.each([false, true])("a steer merged into its turn's retry, whose CLI dies once shutdown began: cut short with it (web %s) [ST1, R1, X1]", async (web) => {
    const { h, t, s } = await mergedIntoHeldRetry(web);
    h.manager.beginShutdown();
    scriptedSdk.current(OWNER)!.crash(1);
    await h.settle();
    expect(value(t)).toBe("NO_REPLY");
    expect(t.shutdownInterrupted).toBe(true);
    expect(value(s)).toBe("NO_REPLY");
    expect(s.shutdownInterrupted).toBe(true);
    expect(scriptedSdk.queries).toHaveLength(2);
  });

  it.each([
    ["/rewind", false], ["/rewind", true], ["/new", false], ["/new", true],
  ] as const)("a steer merged into its turn's retry, which %s ends: rewound with it, no unanswered note (web %s) [ST1, R3, I1]", async (command, web) => {
    const { h, t, s } = await mergedIntoHeldRetry(web);
    let release: (() => void) | undefined;
    if (command === "/rewind") {
      const suspended = h.manager.suspendForRewind(OWNER);
      await h.settle();
      release = (await suspended).release;
    } else {
      h.manager.closeForNewSession(OWNER);
    }
    await h.settle();
    expect(error(t)).toBeInstanceOf(TurnInterruptedError);
    expect(t.rewound).toBe(true);
    expect(error(s)).toBeInstanceOf(TurnInterruptedError);
    expect(s.rewound).toBe(true);
    expect(s.replyContext.joinedFailure).toBeUndefined();
    release?.();
  });

  it.each([true, false])("a chat steer merged into a turn's retry that dies: its failure counts as shown exactly when the owner's turn is interactive, as for a steer merged into a first attempt (interactive %s) [ST1, R3]", async (interactive) => {
    const { h, t, s } = await mergedIntoHeldRetry(false, [{ gate: "r1" }, { exit: 1 }], interactive);
    scriptedSdk.gates.release("r1");
    await h.settle();
    expect(error(t).message).toMatch(/exited/);
    expect(value(s)).toBe(STEER_MERGED);
    expect(s.replyContext.joinedFailure?.shown).toBe(interactive);
  });

  it("a web steer the dead CLI had taken but not written down is not run again: it fails as handed off [ST1, R3]", async () => {
    const h = createTurnHarness();
    const t = await heldTurn(h, [{ gate: "hold" }, { echo: true }, { gate: "hold2" }, { exit: 1 }], { web: true });
    const s = h.steer("s", { web: true });
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    scriptedSdk.gates.release("hold2");
    await h.settle();
    expect(s.steerHandedOff).toBe(true);
    expect(error(s).message).toMatch(/process exited/);
    expect(turnsTaking("s")).toBe(1);
    expect(value(t)).toBe(replyTo("p"));
    await expectHealthy(h);
  });
});
