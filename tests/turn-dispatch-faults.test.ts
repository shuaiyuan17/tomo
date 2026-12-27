import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The turn path's failure, retry, stop, rewind, replace and shutdown branches
 * (LiveSessionManager.runWithRetry / dispatchTurn, LiveSession), each run
 * deterministically on the real manager and session over the scripted SDK.
 * Every test names the invariant it holds (docs/turn-dispatch-invariants.md).
 */

vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());
vi.mock("../src/config.js", async () => (await import("./helpers/scripted-sdk.js")).turnConfigModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/scripted-sdk.js")).turnLoggerModuleMock());
vi.mock("../src/agent/sdk-options.js", async () => (await import("./helpers/scripted-sdk.js")).turnSdkOptionsModuleMock());

const { scriptedSdk, replyTo, signalMessage } = await import("./helpers/scripted-sdk.js");
const {
  createTurnHarness, useTurnClock, trackUnhandledRejections, expectNoneLost, expectDeliveredAtMostOnce, expectRepliesOwned,
  expectSessionUsable, expectSerialisedPerKey, expectNoTimersLeft, pinned, freshSessionsDir, checkTrace, OWNER,
} = await import("./helpers/turn-harness.js");
const { SdkResultError, StopOutlivedError, TurnInterruptedError, EMPTY_REPLY, EXECUTION_ERROR_RESPONSE, QUERY_TIMEOUT_ERROR_PREFIX, STEER_MERGED } = await import("../src/agent/sdk-result.js");
const { SHUTDOWN_NOT_PROCESSED } = await import("../src/agent/block-transcript.js");
const { getCompactTriggerPath } = await import("../src/lcm/compact.js");
const { config } = await import("../src/config.js");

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

/** The invariants every test ends on (D1–D4, S1, R1, T1 in the document). */
async function expectHealthy(h: Harness, key = OWNER): Promise<void> {
  expectNoneLost(h);
  expectDeliveredAtMostOnce(h);
  expectRepliesOwned(h);
  expectSerialisedPerKey(h);
  await expectSessionUsable(h, key);
  expectNoTimersLeft();
}

function rejectedWith(t: Handle): Error {
  expect(t.outcome?.kind, `${t.id} should have failed`).toBe("rejected");
  return (t.outcome as { error: Error }).error;
}

function resolvedWith(t: Handle): string {
  expect(t.outcome?.kind, `${t.id} should have resolved: ${t.outcome?.kind === "rejected" ? t.outcome.error.message : ""}`).toBe("resolved");
  return (t.outcome as { value: string }).value;
}

describe("a turn's own ending (one attempt, no retry)", () => {
  it("resolves with the text of its blocks, each block handed to the sink once, in order [B1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ text: "a1" }, { tool: "Bash" }, { toolResult: "ok" }, { text: "a2" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    expect(t.delivered).toEqual(["a1", "a2"]);
    expect(resolvedWith(t)).toContain("a1");
    expect(scriptedSdk.turnsOn(OWNER)).toHaveLength(1);
    await expectHealthy(h);
  });

  it("an error_during_execution result fails the turn once, is recorded as a failed turn, and is never retried [R2]", async () => {
    const overflow = vi.fn(() => false);
    const h = createTurnHarness({ deps: { onContextOverflow: overflow } });
    scriptedSdk.script([{ text: "b1" }, { result: "error_during_execution" }]);
    const t = h.send("p");
    await h.settle();
    const err = rejectedWith(t);
    expect(err).toBeInstanceOf(SdkResultError);
    expect(err.message).toBe(EXECUTION_ERROR_RESPONSE);
    expect(t.delivered).toEqual(["b1"]);
    expect(scriptedSdk.turnsOn(OWNER)).toHaveLength(1);
    expect(overflow).toHaveBeenCalledWith(OWNER, expect.anything(), "turn-failed");
    expect(h.links.get(OWNER)).toBe(scriptedSdk.sessionIdFor(OWNER));
    await expectHealthy(h);
  });

  it("an error result with nothing shipped is still not retried: blocks may have shipped and tools run [R2]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ tool: "Bash" }, { toolResult: "done" }, { result: "error_during_execution", errors: ["tool crashed"] }]);
    const t = h.send("p");
    await h.settle();
    expect(rejectedWith(t)).toBeInstanceOf(SdkResultError);
    expect(scriptedSdk.inputsOn(OWNER).filter((i) => i.text === "p")).toHaveLength(1);
    await expectHealthy(h);
  });

  it("a budget result fails with the budget message; a max-turns result without an API error is an ordinary end [R2]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ text: "c1" }, { result: "error_max_budget_usd" }], [{ text: "c2" }, { result: "error_max_turns" }]);
    const budget = h.send("p1");
    await h.settle();
    expect(rejectedWith(budget).message).toMatch(/spending limit/);
    const turns = h.send("p2");
    await h.settle();
    expect(resolvedWith(turns)).toBe("c2");
    await expectHealthy(h);
  });

  it("an API error frame is the turn's failure, never a reply: its text is not shipped [R2]", async () => {
    const overflow = vi.fn(() => false);
    const h = createTurnHarness({ deps: { onContextOverflow: overflow } });
    scriptedSdk.script([{ apiError: "overloaded", text: "API Error: 529 overloaded" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    const err = rejectedWith(t) as InstanceType<typeof SdkResultError>;
    expect(err.message).toBe("API Error: 529 overloaded");
    expect(err.apiError).toEqual({ kind: "overloaded", nothingRan: true });
    expect(t.shipped).toEqual([]);
    expect(overflow).toHaveBeenCalledWith(OWNER, expect.anything(), "turn-failed");
    await expectHealthy(h);
  });

  it("\"Prompt is too long\" is recorded as such, so the harness compacts instead of nudging [R2]", async () => {
    const overflow = vi.fn(() => true);
    const nudge = vi.fn();
    const h = createTurnHarness({ deps: { onContextOverflow: overflow, maybeNudgeCompact: nudge } });
    scriptedSdk.script([{ result: "success", isError: true, text: "Prompt is too long" }]);
    const t = h.send("p");
    await h.settle();
    expect(rejectedWith(t).message).toBe("Prompt is too long");
    expect(overflow).toHaveBeenCalledWith(OWNER, expect.anything(), "prompt-too-long");
    expect(nudge).not.toHaveBeenCalled();
    await expectHealthy(h);
  });

  it("a login refused before any work is sent once more on the same session, and a second refusal fails the turn [R2]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script(
      [{ apiError: "authentication_failed", text: "Not logged in" }, { result: "success" }],
      [{ text: "d1" }, { result: "success" }],
    );
    const ok = h.send("p1");
    await h.settle();
    expect(resolvedWith(ok)).toBe("d1");
    expect(scriptedSdk.queries).toHaveLength(1);
    expect(scriptedSdk.inputsOn(OWNER).filter((i) => i.text === "p1")).toHaveLength(2);

    scriptedSdk.script(
      [{ apiError: "authentication_failed", text: "Not logged in" }, { result: "success" }],
      [{ apiError: "authentication_failed", text: "Not logged in" }, { result: "success" }],
    );
    const refused = h.send("p2");
    await h.settle();
    expect(rejectedWith(refused).message).toBe("Not logged in");
    expect(scriptedSdk.inputsOn(OWNER).filter((i) => i.text === "p2")).toHaveLength(2);
    await expectHealthy(h);
  });

  it("a thrown stream error that is not a session error fails the turn with that error, not retried [R2]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ throws: "socket hang up" }]);
    const t = h.send("p");
    await h.settle();
    expect(rejectedWith(t).message).toBe("socket hang up");
    expect(scriptedSdk.inputsOn(OWNER).filter((i) => i.text === "p")).toHaveLength(1);
    await expectHealthy(h);
  });

  it("a result that names no request of ours and carries nothing is ignored; the turn's own result ends it [A1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([
      // The CLI closing a re-delivered task notification on resume: its own result, mid-stream.
      { event: { type: "result", subtype: "success", is_error: false, num_turns: 0, origin: { kind: "task-notification" }, session_id: "x" } },
      { text: "e1" },
      { result: "success" },
    ]);
    const t = h.send("p");
    await h.settle();
    expect(resolvedWith(t)).toBe("e1");
    await expectHealthy(h);
  });

  it("a turn with no text resolves as an empty reply, not a success with text [B1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ tool: "Bash" }, { toolResult: "x" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    expect(resolvedWith(t)).toBe(EMPTY_REPLY);
    await expectHealthy(h);
  });

  it("a reply cut short by an early stream end is shipped once with the cut-off mark before the turn fails [B1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ text: "half a sente", aborted: true }, { exit: 1 }]);
    const t = h.send("p");
    await h.settle();
    expect(t.shipped).toHaveLength(1);
    expect(t.shipped[0]).toContain("half a sente");
    expect(rejectedWith(t).message).toMatch(/process exited/);
    expect(scriptedSdk.inputsOn(OWNER).filter((i) => i.text === "p")).toHaveLength(1);
    await expectHealthy(h);
  });
});

describe("the retry policy (one reset-and-retry, only for session errors, never after a block shipped)", () => {
  for (const [name, step] of [
    ["the CLI process exits", { exit: 1 }],
    ["the stream ends with no result", { end: true }],
    ["the stream throws \"Session is closed\"", { throws: "Session is closed" }],
  ] as const) {
    it(`${name} before anything shipped: retried once on a new session that resumes the same conversation [R1]`, async () => {
      const h = createTurnHarness();
      scriptedSdk.script([{ tool: "Bash" }, step], [{ text: "f1" }, { result: "success" }]);
      const t = h.send("p");
      await h.settle();
      expect(resolvedWith(t)).toBe("f1");
      expect(scriptedSdk.queries).toHaveLength(2);
      expect(scriptedSdk.queries[0].closed).toBe(true);
      // The prompt went to the CLI twice: the first attempt's tool call may
      // have run, and the retry re-runs the whole turn (accepted: see R1).
      expect(scriptedSdk.inputsOn(OWNER).filter((i) => i.text === "p")).toHaveLength(2);
      expect(t.promptHandedOff).toBe(2);
      // The retry resumes the conversation the first CLI started: prepared,
      // opened with its id, through the resume build's baseline read.
      const first = h.opens[0]!.plannedId!;
      expect(first).toBe(scriptedSdk.queries[0].sessionId);
      expect(h.opens[1]).toEqual({ key: OWNER, resumeId: first });
      expect(h.prepared).toEqual([first]);
      expect(scriptedSdk.gates.log.filter((g) => g === "build.baseline")).toHaveLength(1);
      expect(scriptedSdk.queries[1].sessionId).toBe(first);
      expect(h.links.get(OWNER)).toBe(first);
      expect(h.completions).toEqual([OWNER]);
      await expectHealthy(h);
    });

    it(`${name} after a block shipped: no retry, the block is not sent again, the turn fails [R3]`, async () => {
      const h = createTurnHarness();
      scriptedSdk.script([{ text: "g1" }, step]);
      const t = h.send("p");
      await h.settle();
      expect(t.shipped).toEqual(["g1"]);
      expect(t.outcome?.kind).toBe("rejected");
      expect(scriptedSdk.queries).toHaveLength(1);
      await expectHealthy(h);
    });
  }

  it.each([false, true])("a steer that ran a turn of its own, retried: the retry is a send, with the request's delivery (silent: %s) [R1]", async (silent) => {
    const h = createTurnHarness();
    scriptedSdk.script([{ tool: "Bash" }, { exit: 1 }], [{ gate: "retry.turn" }, { text: "f1" }, { result: "success" }]);
    scriptedSdk.gates.arm("retry.turn");
    const t = h.steer("p", { interactive: true, silent });
    await h.settle();
    expect(scriptedSdk.queries).toHaveLength(2);
    expect(scriptedSdk.gates.isWaiting("retry.turn")).toBe(true);
    // A steer into an idle session is sent as a plain interactive turn: only a send carries silentDelivery.
    expect(h.manager.isInteractiveTurn(OWNER)).toBe(!silent);
    scriptedSdk.gates.release("retry.turn");
    await h.settle();
    expect(resolvedWith(t)).toBe("f1");
    await expectHealthy(h);
  });

  it("a session error on the retry too fails the turn with the retry's error: exactly one retry [R1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ exit: 1 }], [{ exit: 2 }]);
    const t = h.send("p");
    await h.settle();
    expect(rejectedWith(t).message).toMatch(/code 2/);
    expect(scriptedSdk.queries).toHaveLength(2);
    await expectHealthy(h);
  });

  it("a resume that finds no conversation drops the link and retries on a new conversation [R1]", async () => {
    const h = createTurnHarness();
    h.links.set(OWNER, "gone-id");
    // The fake refuses the resume as the CLI does: no file holds the conversation.
    scriptedSdk.script([{ text: "h1" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    expect(resolvedWith(t)).toBe("h1");
    expect(scriptedSdk.queries).toHaveLength(2);
    expect(scriptedSdk.queries[0].options.resume).toBe("gone-id");
    expect(scriptedSdk.queries[0].turns, "refused before any turn").toEqual([]);
    expect(scriptedSdk.queries[1].options.resume).toBeUndefined();
    expect(h.links.get(OWNER)).toBe(scriptedSdk.sessionIdFor(OWNER));
    await expectHealthy(h);
  });

  it("an inactivity timeout fails the turn, closes the CLI, keeps the link, and the next turn resumes it [R4]", async () => {
    const h = createTurnHarness({ timeoutMs: 60_000 });
    scriptedSdk.script([{ text: "i1" }, { hang: true }]);
    const t = h.send("p");
    await h.settle();
    expect(t.outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60_000);
    await h.settle();
    expect(rejectedWith(t).message.startsWith(QUERY_TIMEOUT_ERROR_PREFIX)).toBe(true);
    expect(scriptedSdk.queries[0].closed).toBe(true);
    expect(scriptedSdk.queries).toHaveLength(1);
    await expectHealthy(h);
    expect(scriptedSdk.queries).toHaveLength(2);
  });

  it("an inactivity timeout does not run while a block is being delivered, however slow the channel [R4]", async () => {
    // A window well inside the delivery budget (60 s), so the held delivery
    // outlasts the window twice over and is still not abandoned.
    const h = createTurnHarness({ timeoutMs: 20_000 });
    scriptedSdk.gates.arm("sink.block");
    scriptedSdk.script([{ text: "j1" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    await vi.advanceTimersByTimeAsync(50_000);
    await h.settle();
    expect(t.outcome, "the inactivity timer ran during a delivery").toBeUndefined();
    expect(t.abandoned).toBe(0);
    scriptedSdk.gates.release("sink.block");
    await h.settle();
    expect(resolvedWith(t)).toBe("j1");
    await expectHealthy(h);
  });

  it("a block whose delivery outlives the delivery budget is abandoned in order and the turn goes on [B1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.gates.arm("sink.block");
    scriptedSdk.script([{ text: "k1" }, { text: "k2" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    await vi.advanceTimersByTimeAsync(60_000);
    await h.settle();
    expect(t.abandoned).toBe(1);
    expect(t.shipped).toEqual(["k1", "k2"]);
    scriptedSdk.gates.release("sink.block");
    await h.settle();
    expect(resolvedWith(t)).toContain("k2");
    await expectHealthy(h);
  });
});

describe("await points before the hand-over", () => {
  it("shutdown while the session is being built: refused, nothing handed to the CLI, nothing left open [X1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.gates.arm("build.mcp");
    const t = h.send("p");
    await h.settle();
    const stopped = h.manager.stop();
    scriptedSdk.gates.release("build.mcp");
    await h.settle();
    expect(await stopped).toBe(true);
    expect(resolvedWith(t)).toBe(SHUTDOWN_NOT_PROCESSED);
    expect(t.promptHandedOff).toBe(0);
    expect(t.shutdownInterrupted).toBe(false);
    expect(scriptedSdk.queries.every((q) => q.closed)).toBe(true);
    expect(scriptedSdk.inputsOn(OWNER)).toEqual([]);
    expectNoneLost(h);
  });

  it("a turn admitted after shutdown began is refused before any session is built [X1]", async () => {
    const h = createTurnHarness();
    await h.manager.stop();
    const t = h.send("p");
    await h.settle();
    expect(resolvedWith(t)).toBe(SHUTDOWN_NOT_PROCESSED);
    expect(scriptedSdk.queries).toHaveLength(0);
    expect(h.completions).toEqual([OWNER]);
  });

  it("a /rewind while the session is being built ends the turn as rewound, and the build is discarded [I1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.gates.arm("build.mcp");
    const t = h.send("p");
    await h.settle();
    const suspended = h.manager.suspendForRewind(OWNER);
    scriptedSdk.gates.release("build.mcp");
    await h.settle();
    const { stoppedTurn, release } = await suspended;
    expect(stoppedTurn).toBe(true);
    expect(rejectedWith(t)).toBeInstanceOf(TurnInterruptedError);
    expect(t.rewound).toBe(true);
    expect(scriptedSdk.inputsOn(OWNER)).toEqual([]);
    expect(scriptedSdk.queries.every((q) => q.closed)).toBe(true);
    release();
    await expectHealthy(h);
  });

  it("a /rewind, then shutdown, while the session is being built: the turn ends rewound, not refused by the shutdown that closed its build [I1, X1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.gates.arm("build.mcp");
    const t = h.send("p");
    await h.settle();
    const suspended = h.manager.suspendForRewind(OWNER);
    const stopped = h.manager.stop();
    scriptedSdk.gates.release("build.mcp");
    await h.settle();
    expect(await stopped).toBe(true);
    const { stoppedTurn, release } = await suspended;
    expect(stoppedTurn).toBe(true);
    expect(rejectedWith(t)).toBeInstanceOf(TurnInterruptedError);
    expect(t.rewound).toBe(true);
    expect(scriptedSdk.inputsOn(OWNER)).toEqual([]);
    expect(scriptedSdk.queries.every((q) => q.closed)).toBe(true);
    release();
    expectNoneLost(h);
  });

  it("a /rewind, then shutdown, while the R1 retry's session is being built: the turn ends rewound, not refused or cut short by the shutdown [I1, X1, R1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ gate: "hold" }, { exit: 1 }]);
    const t = h.send("p");
    await h.settle();
    scriptedSdk.gates.arm("build.mcp");
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(scriptedSdk.gates.isWaiting("build.mcp")).toBe(true);
    const suspended = h.manager.suspendForRewind(OWNER);
    const stopped = h.manager.stop();
    scriptedSdk.gates.release("build.mcp");
    await h.settle();
    expect(await stopped).toBe(true);
    const { stoppedTurn, release } = await suspended;
    expect(stoppedTurn).toBe(true);
    expect(rejectedWith(t)).toBeInstanceOf(TurnInterruptedError);
    expect(t.rewound).toBe(true);
    expect(t.shutdownInterrupted).toBe(false);
    expect(scriptedSdk.inputsOn(OWNER).map((i) => i.text)).toEqual(["p"]);
    expect(scriptedSdk.queries.every((q) => q.closed)).toBe(true);
    release();
    expectNoneLost(h);
  });

  it("/new while the session is being built ends the turn without running it on the new conversation [I1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.gates.arm("build.mcp");
    const t = h.send("p");
    await h.settle();
    h.manager.closeForNewSession(OWNER);
    scriptedSdk.gates.release("build.mcp");
    await h.settle();
    expect(rejectedWith(t)).toBeInstanceOf(TurnInterruptedError);
    expect(scriptedSdk.inputsOn(OWNER)).toEqual([]);
    await expectHealthy(h);
  });

  it("/new while the R1 retry's session is being built ends the turn rewound, its error naming no /rewind (Q7) [I1, R1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ tool: "Bash" }, { exit: 1 }]);
    const t = h.send("p");
    scriptedSdk.gates.arm("build.mcp");
    await h.settle();
    expect(scriptedSdk.gates.isWaiting("build.mcp")).toBe(true);
    h.manager.closeForNewSession(OWNER);
    scriptedSdk.gates.release("build.mcp");
    await h.settle();
    const err = rejectedWith(t);
    expect(err).toBeInstanceOf(TurnInterruptedError);
    expect(err.message).not.toMatch(/rewind/);
    expect(t.rewound).toBe(true);
    expect(scriptedSdk.queries.flatMap((q) => q.inputs.map((i) => i.text))).toEqual(["p"]);
    await expectHealthy(h);
  });

  it("a prompt retirement during the build discards that session and the turn runs on a fresh build [S2]", async () => {
    const h = createTurnHarness();
    scriptedSdk.gates.arm("build.mcp");
    const t = h.send("p");
    await h.settle();
    h.manager.retirePrompt(OWNER);
    scriptedSdk.gates.release("build.mcp");
    await h.settle();
    expect(resolvedWith(t)).toBe(replyTo("p"));
    expect(scriptedSdk.queries).toHaveLength(2);
    expect(scriptedSdk.queries[0].closed).toBe(true);
    expect(scriptedSdk.queries[0].inputs).toEqual([]);
    await expectHealthy(h);
  });

  it("the resume build's second await (the usage baseline) is guarded the same way: shutdown there refuses [X1]", async () => {
    const h = createTurnHarness();
    h.links.set(OWNER, "linked");
    scriptedSdk.gates.arm("build.baseline");
    const t = h.send("p");
    await h.settle();
    const stopped = h.manager.stop();
    scriptedSdk.gates.release("build.baseline");
    await h.settle();
    await stopped;
    expect(resolvedWith(t)).toBe(SHUTDOWN_NOT_PROCESSED);
    expect(scriptedSdk.inputsOn(OWNER)).toEqual([]);
  });

  it("two turns asking for one key's first session share one build [S1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.gates.arm("build.mcp");
    const a = h.send("pa");
    const b = h.send("pb");
    await h.settle();
    scriptedSdk.gates.release("build.mcp");
    await h.settle();
    expect(scriptedSdk.queries).toHaveLength(1);
    expect(resolvedWith(a)).toBe(replyTo("pa"));
    expect(resolvedWith(b)).toBe(replyTo("pb"));
    // Finding F4, current behaviour: the turn that started the build resumes
    // after the one that joined it (it awaits startCreate()'s wrapper, the
    // joiner the build itself), so the later turn claims the session first.
    // S1 expects dispatch order ("pa" first). The agent's session queue keeps
    // two plain turns of a key from meeting here; a steer or a retry does not.
    expect(scriptedSdk.inputsOn(OWNER).map((i) => i.text), pinned("F4/S1")).toEqual(["pb", "pa"]);
    await expectHealthy(h);
  });

  it("the CLI dying during the pre-turn MCP read: the send finds the session closed and the turn is retried on a new one [R1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.answersMcpStatus = true;
    h.send("warm");
    await h.settle();
    scriptedSdk.gates.arm("sdk.mcpStatus");
    const t = h.send("p");
    await h.settle();
    expect(scriptedSdk.gates.isWaiting("sdk.mcpStatus")).toBe(true);
    scriptedSdk.current(OWNER)!.crash(1);
    await h.settle();
    scriptedSdk.gates.release("sdk.mcpStatus");
    await h.settle();
    expect(resolvedWith(t)).toBe(replyTo("p"));
    expect(scriptedSdk.queries).toHaveLength(2);
    expect(scriptedSdk.queries[0].inputs.map((i) => i.text)).toEqual(["warm"]);
    await expectHealthy(h);
  });

  /** A warm session, then `p` held in its pre-turn MCP read, where Stop finds nothing to stop. */
  async function heldInMcpRead(h: ReturnType<typeof createTurnHarness>, ...scripts: import("./helpers/scripted-sdk.js").ScriptStep[][]): Promise<Handle> {
    scriptedSdk.answersMcpStatus = true;
    h.send("warm");
    await h.settle();
    if (scripts.length > 0) scriptedSdk.script(...scripts);
    scriptedSdk.gates.arm("sdk.mcpStatus");
    const t = h.send("p");
    await h.settle();
    expect(scriptedSdk.gates.isWaiting("sdk.mcpStatus")).toBe(true);
    return t;
  }

  it("a stopped task's turn in the pre-turn MCP read, the read ending within 30 s: it ends stopped there, its prompt never reaching the CLI (F11) [R1]", async () => {
    const h = createTurnHarness();
    const t = await heldInMcpRead(h);
    const stopping = h.manager.stopTurnsForGood(OWNER, 30_000);
    await h.settle();
    await vi.advanceTimersByTimeAsync(5_000);
    scriptedSdk.gates.release("sdk.mcpStatus");
    await h.settle();
    await vi.advanceTimersByTimeAsync(250);
    await stopping;
    await h.settle();
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.replyContext).toMatchObject({ stopped: true, notRun: true });
    expect(scriptedSdk.queries.map((q) => q.inputs.map((i) => i.text))).toEqual([["warm"]]);
    expect(checkTrace(h)).toEqual([]);
  });

  it("a stopped task's turn still in the pre-turn MCP read at 30 s: the close does not send it to a new CLI; it ends stopped when the read returns (F11) [R1]", async () => {
    const h = createTurnHarness();
    const t = await heldInMcpRead(h, [{ tool: "Bash" }, { text: "h" }, { result: "success" }]);
    const stopping = h.manager.stopTurnsForGood(OWNER, 30_000);
    await h.settle();
    await vi.advanceTimersByTimeAsync(30_250);
    await stopping;
    expect(h.manager.hasLiveSession(OWNER)).toBe(false);
    scriptedSdk.gates.release("sdk.mcpStatus");
    await h.settle();
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.replyContext).toMatchObject({ stopped: true, notRun: true });
    expect(scriptedSdk.queries.map((q) => q.inputs.map((i) => i.text))).toEqual([["warm"]]);
    expect(checkTrace(h)).toEqual([]);
  });

  it("a stopped task's first session build still running at 30 s: the build is discarded when it finishes, no CLI is left on the key, and the turn ends stopped, not run (F11) [R1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.gates.arm("build.mcp");
    const t = h.send("p");
    await h.settle();
    const stopping = h.manager.stopTurnsForGood(OWNER, 30_000);
    await h.settle();
    await vi.advanceTimersByTimeAsync(30_250);
    await stopping;
    scriptedSdk.gates.release("build.mcp");
    await h.settle();
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.replyContext).toMatchObject({ stopped: true, notRun: true });
    expect(h.manager.hasLiveSession(OWNER)).toBe(false);
    expect(scriptedSdk.queries.every((q) => q.closed)).toBe(true);
    expect(scriptedSdk.queries.flatMap((q) => q.inputs)).toEqual([]);
  });

  it("a stopped task's R1 retry build still running at 30 s: discarded when it finishes, no CLI left, the prompt sent once; stopped, not marked not run (F11) [R1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ tool: "Bash" }, { exit: 1 }]);
    const t = h.send("p");
    scriptedSdk.gates.arm("build.mcp");
    await h.settle();
    expect(scriptedSdk.gates.isWaiting("build.mcp")).toBe(true);
    const stopping = h.manager.stopTurnsForGood(OWNER, 30_000);
    await h.settle();
    await vi.advanceTimersByTimeAsync(30_250);
    await stopping;
    scriptedSdk.gates.release("build.mcp");
    await h.settle();
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.replyContext.stopped).toBe(true);
    expect(t.replyContext.notRun).toBeUndefined();
    expect(h.manager.hasLiveSession(OWNER)).toBe(false);
    // The first CLI died; the retry's was discarded.
    expect(scriptedSdk.queries).toHaveLength(2);
    expect(scriptedSdk.queries[1].closed).toBe(true);
    expect(scriptedSdk.queries.flatMap((q) => q.inputs.map((i) => i.text))).toEqual(["p"]);
  });

  it("a stopped task's R1 retry running on its new CLI, refusing the soft Stop: the close ends it stopped, not failed as a closed session (F11) [R1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ tool: "Bash" }, { exit: 1 }], [{ tool: "Bash" }, { hang: true }]);
    const t = h.send("p");
    await h.settle();
    expect(scriptedSdk.queries).toHaveLength(2);
    scriptedSdk.interruptAnswer = "reject";
    const stopping = h.manager.stopTurnsForGood(OWNER, 30_000);
    await h.settle();
    await vi.advanceTimersByTimeAsync(30_250);
    await stopping;
    await h.settle();
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.replyContext.stopped).toBe(true);
    expect(scriptedSdk.queries[1].closed).toBe(true);
    expect(scriptedSdk.queries).toHaveLength(2);
  });

  it("a turn dispatched while a stop waits is marked too: the close ends it stopped, never retried on a new CLI (F11) [R1]", async () => {
    const h = createTurnHarness();
    const t = await heldInMcpRead(h);
    const stopping = h.manager.stopTurnsForGood(OWNER, 30_000);
    await h.settle();
    // Runs a tool and hangs on the open session, past the stop's 30 s.
    scriptedSdk.scriptFor("late", [{ tool: "Bash" }, { hang: true }]);
    const late = h.send("late");
    await h.settle();
    await vi.advanceTimersByTimeAsync(30_250);
    await stopping;
    scriptedSdk.gates.release("sdk.mcpStatus");
    await h.settle();
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(resolvedWith(late)).toBe("NO_REPLY");
    expect(late.replyContext).toMatchObject({ stopped: true });
    expect(late.replyContext.notRun).toBeUndefined();
    expect(scriptedSdk.queries.map((q) => q.inputs.map((i) => i.text))).toEqual([["warm", "late"]]);
  });

  it("Stop pressed during the pre-turn MCP read says it could not stop: the turn will still run, and does (F10) [P1]", async () => {
    const h = createTurnHarness();
    const t = await heldInMcpRead(h);
    expect(await h.stop(OWNER)).toBe(false);
    expect(h.stops[0].outcome).toBe("still-running");
    scriptedSdk.gates.release("sdk.mcpStatus");
    await h.settle();
    expect(resolvedWith(t)).toBe(replyTo("p"));
    expect(t.replyContext.stopped).toBeUndefined();
    // Nothing in flight on the key: nothing to stop.
    expect(await h.stop(OWNER)).toBe(false);
    expect(h.stops[1].outcome).toBe("nothing-running");
  });

  it("a stopped task's turn whose soft Stop the CLI refuses gets the close at once, not after the 30 s wait, and ends stopped (F11, F10) [R1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.interruptAnswer = "reject";
    scriptedSdk.script([{ tool: "Bash" }, { hang: true }]);
    const t = h.send("p");
    await h.settle();
    let done = false;
    void h.manager.stopTurnsForGood(OWNER, 30_000).then(() => { done = true; });
    await h.settle();
    expect(done).toBe(true);
    expect(scriptedSdk.queries[0].closed).toBe(true);
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.replyContext).toMatchObject({ stopped: true });
    expect(scriptedSdk.queries).toHaveLength(1);
  });

  it("a stopped turn that had delivered a block, ended by the hard stop: what it delivered is flushed before it resolves stopped (F11) [R1, B1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ text: "x1" }, { tool: "Bash" }, { hang: true }]);
    const t = h.send("p");
    await h.settle();
    expect(t.delivered).toEqual(["x1"]);
    scriptedSdk.gates.arm("sdk.interrupt");
    const stopping = h.manager.stopTurnsForGood(OWNER, 30_000);
    await h.settle();
    await vi.advanceTimersByTimeAsync(5_250);
    await stopping;
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.flushedOnShutdown).toBe(1);
    expect(t.replyContext).toMatchObject({ stopped: true });
    expect(t.replyContext.notRun).toBeUndefined();
    expect(scriptedSdk.queries).toHaveLength(1);
  });

  it("a /rewind that marked the turn first keeps its ending when a task stop comes after: rewound, not stopped (F11) [I1, I2]", async () => {
    const h = createTurnHarness();
    const t = await heldInMcpRead(h);
    const suspended = h.manager.suspendForRewind(OWNER);
    await h.settle();
    const stopping = h.manager.stopTurnsForGood(OWNER, 30_000);
    await h.settle();
    scriptedSdk.gates.release("sdk.mcpStatus");
    await h.settle();
    (await suspended).release();
    await vi.advanceTimersByTimeAsync(250);
    await stopping;
    expect(rejectedWith(t)).toBeInstanceOf(TurnInterruptedError);
    expect(t.rewound).toBe(true);
    expect(t.replyContext.stopped).toBeUndefined();
  });

  it("shutdown beginning while a task stop waits does not take over the stopped turn: it ends stopped, not refused for shutdown (F11) [I2, X1]", async () => {
    const h = createTurnHarness();
    const t = await heldInMcpRead(h);
    const stopping = h.manager.stopTurnsForGood(OWNER, 30_000);
    await h.settle();
    h.manager.beginShutdown();
    const shutdown = h.manager.stop();
    await h.settle();
    scriptedSdk.gates.release("sdk.mcpStatus");
    await h.settle();
    await vi.advanceTimersByTimeAsync(30_250);
    await stopping;
    await shutdown;
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.replyContext).toMatchObject({ stopped: true, notRun: true });
    expect(scriptedSdk.queries.map((q) => q.inputs.map((i) => i.text))).toEqual([["warm"]]);
  });

  it("a /rewind during the pre-turn MCP read ends the turn before its prompt reaches the CLI [I1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.answersMcpStatus = true;
    h.send("warm");
    await h.settle();
    scriptedSdk.gates.arm("sdk.mcpStatus");
    const t = h.send("p");
    await h.settle();
    const suspended = h.manager.suspendForRewind(OWNER);
    await h.settle();
    scriptedSdk.gates.release("sdk.mcpStatus");
    await h.settle();
    (await suspended).release();
    expect(rejectedWith(t)).toBeInstanceOf(TurnInterruptedError);
    expect(t.rewound).toBe(true);
    expect(t.promptHandedOff).toBe(0);
    await expectHealthy(h);
  });
});

describe("shutdown and the hand-off", () => {
  it("shutdown during the retry's rebuild refuses a turn whose prompt no CLI ever took [X1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.gates.arm("sdk.pull");
    const t = h.send("p");
    await h.settle();
    scriptedSdk.gates.arm("build.mcp");
    scriptedSdk.current(OWNER)!.crash(1);
    await h.settle();
    const stopped = h.manager.stop();
    scriptedSdk.gates.release("build.mcp");
    await h.settle();
    expect(await stopped).toBe(true);
    expect(resolvedWith(t)).toBe(SHUTDOWN_NOT_PROCESSED);
    expect(t.promptHandedOff).toBe(0);
    expect(t.shutdownInterrupted).toBe(false);
  });

  it("shutdown during the retry's rebuild reports a turn the first CLI took as cut short [X1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ gate: "hold" }, { exit: 1 }]);
    scriptedSdk.gates.arm("build.mcp");
    scriptedSdk.gates.release("build.mcp");
    const t = h.send("p");
    await h.settle();
    scriptedSdk.gates.arm("build.mcp");
    scriptedSdk.gates.release("hold");
    await h.settle();
    const stopped = h.manager.stop();
    scriptedSdk.gates.release("build.mcp");
    await h.settle();
    expect(await stopped).toBe(true);
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.promptHandedOff).toBe(1);
    expect(t.shutdownInterrupted).toBe(true);
  });

  it("shutdown during the pre-turn MCP read refuses the turn: no CLI took its prompt [X1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.answersMcpStatus = true;
    h.send("warm");
    await h.settle();
    scriptedSdk.gates.arm("sdk.mcpStatus");
    const t = h.send("p");
    await h.settle();
    const stopped = h.manager.stop();
    scriptedSdk.gates.release("sdk.mcpStatus");
    await h.settle();
    expect(await stopped).toBe(true);
    expect(t.promptHandedOff).toBe(0);
    expect(scriptedSdk.inputsOn(OWNER).map((i) => i.text)).toEqual(["warm"]);
    // send() on the closed session throws "Session is closed": refused, so a
    // cron run stays due and a group's deferred turn row is kept.
    expect(t.outcome).toEqual({ kind: "resolved", value: SHUTDOWN_NOT_PROCESSED });
    expect(t.shutdownInterrupted).toBe(false);
    expect(t.flushedOnShutdown).toBe(1);
    expect(checkTrace(h)).toEqual([]);
  });

  it("shutdown while a turn waits behind a turn the CLI started itself refuses it: no CLI took its prompt [X1]", async () => {
    const unowned: string[] = [];
    const h = createTurnHarness({
      deps: {
        createUnownedTurnRequest: () => ({
          replyContext: { turnId: "cli", channel: "telegram" },
          onBlock: async (b: string) => { unowned.push(b); },
          resolve: () => {},
          reject: () => {},
        }),
      },
    });
    h.send("warm");
    await h.settle();
    scriptedSdk.current(OWNER)!.cliTurn([{ text: "report" }, { gate: "hold" }, { result: "success", uuids: "none", origin: { kind: "task-notification", runId: "r1" } }]);
    await h.settle();
    expect(unowned).toEqual(["report"]);
    expect(h.manager.isBusy(OWNER)).toBe(true);
    const cron = h.send("cron job");
    await h.settle();
    const stopped = h.manager.stop();
    await h.settle();
    expect(await stopped).toBe(true);
    expect(cron.promptHandedOff).toBe(0);
    expect(scriptedSdk.inputsOn(OWNER).map((i) => i.text)).toEqual(["warm"]);
    expect(cron.outcome).toEqual({ kind: "resolved", value: SHUTDOWN_NOT_PROCESSED });
    expect(cron.shutdownInterrupted).toBe(false);
    expect(checkTrace(h)).toEqual([]);
  });

  it("shutdown while a turn waits behind a steer promoted to run next refuses it; the steer the CLI took is cut short [X1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ text: "a1" }, { gate: "hold" }, { result: "success" }]);
    scriptedSdk.scriptFor("s", [{ gate: "s-hold" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    // Not echoed before the result: it runs as the next turn of its own.
    const s = h.steer("s");
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(resolvedWith(t)).toBe("a1");
    expect(scriptedSdk.gates.isWaiting("s-hold")).toBe(true);
    const next = h.send("next");
    await h.settle();
    expect(next.outcome).toBeUndefined();
    const stopped = h.manager.stop();
    await h.settle();
    expect(await stopped).toBe(true);
    expect(s.promptHandedOff).toBe(1);
    expect(s.shutdownInterrupted).toBe(true);
    expect(next.promptHandedOff).toBe(0);
    expect(next.outcome).toEqual({ kind: "resolved", value: SHUTDOWN_NOT_PROCESSED });
    expect(next.shutdownInterrupted).toBe(false);
    expect(checkTrace(h)).toEqual([]);
  });

  it("shutdown waits for a turn cut short to flush what it delivered, and closes every CLI [X2]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ text: "m1" }, { gate: "hold" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    expect(await h.manager.stop()).toBe(true);
    expect(t.flushedOnShutdown).toBe(1);
    expect(t.delivered).toEqual(["m1"]);
    expect(scriptedSdk.queries.every((q) => q.closed)).toBe(true);
    expect(h.completions).toEqual([OWNER]);
  });
});

describe("a session replaced, retired or held mid-turn", () => {
  it("a compact that rewrote the file during a turn reloads the session at the turn's end; the next turn resumes on a new CLI [S2]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ text: "n1" }, { gate: "hold" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    writeFileSync(getCompactTriggerPath(scriptedSdk.sessionIdFor(OWNER), config.sdkSessionsDir), "compact\n");
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(resolvedWith(t)).toBe("n1");
    expect(scriptedSdk.queries[0].closed).toBe(true);
    await expectHealthy(h);
    expect(scriptedSdk.queries).toHaveLength(2);
  });

  it("that reload waits while a steer promoted from the turn is still running on the session [S2]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ text: "o1" }, { gate: "hold" }, { result: "success" }], [{ text: "o2" }, { gate: "hold2" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    const s = h.steer("s");
    await h.settle();
    writeFileSync(getCompactTriggerPath(scriptedSdk.sessionIdFor(OWNER), config.sdkSessionsDir), "compact\n");
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(resolvedWith(t)).toBe("o1");
    expect(s.delivered).toEqual(["o2"]);
    expect(scriptedSdk.queries[0].closed).toBe(false);
    scriptedSdk.gates.release("hold2");
    await h.settle();
    expect(resolvedWith(s)).toBe("o2");
    expect(scriptedSdk.queries[0].closed).toBe(true);
    await expectHealthy(h);
  });

  it("a forced compaction waits for the running turn to end, then closes the CLI before it hands back the id; turns sent meanwhile wait for the hold [C1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ text: "q1" }, { gate: "hold" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    const hold = h.manager.holdForForceCompact(OWNER)!;
    expect(hold).not.toBeNull();
    let quiesced: string | null | undefined;
    void h.manager.quiesceForForceCompact(hold, () => true).then((id) => { quiesced = id; });
    const waiting = h.send("after");
    await h.settle();
    expect(quiesced).toBeUndefined();
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(resolvedWith(t)).toBe("q1");
    expect(quiesced).toBe(scriptedSdk.sessionIdFor(OWNER));
    expect(scriptedSdk.queries[0].closed).toBe(true);
    expect(waiting.outcome).toBeUndefined();
    expect(scriptedSdk.inputsOn(OWNER).map((i) => i.text)).toEqual(["p"]);
    hold.release();
    await h.settle();
    expect(resolvedWith(waiting)).toBe(replyTo("after"));
    expect(scriptedSdk.queries).toHaveLength(2);
    await expectHealthy(h);
  });

  it("a forced compaction interrupts a turn that outlives its wait; the turn ends interrupted, not rewound [C1, I1]", async () => {
    const h = createTurnHarness();
    h.send("warm");
    await h.settle();
    scriptedSdk.script([{ text: "r1" }, { hang: true }]);
    const t = h.send("p");
    await h.settle();
    const hold = h.manager.holdForForceCompact(OWNER)!;
    const quiesce = h.manager.quiesceForForceCompact(hold, () => true);
    await h.settle();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await h.settle();
    expect(await quiesce).toBe(scriptedSdk.sessionIdFor(OWNER));
    expect(rejectedWith(t)).toBeInstanceOf(TurnInterruptedError);
    expect(t.rewound).toBe(false);
    hold.release();
    await expectHealthy(h);
  });

  it("a forced compaction whose CLI does not exit in time rewrites nothing and keeps the key held until it does [C1]", async () => {
    const h = createTurnHarness();
    h.send("warm");
    await h.settle();
    scriptedSdk.gates.arm("sdk.childExit");
    const hold = h.manager.holdForForceCompact(OWNER)!;
    const quiesce = h.manager.quiesceForForceCompact(hold, () => true);
    await h.settle();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await quiesce).toBeNull();
    hold.release();
    const waiting = h.send("after");
    await h.settle();
    expect(waiting.outcome).toBeUndefined();
    scriptedSdk.gates.release("sdk.childExit");
    await h.settle();
    expect(resolvedWith(waiting)).toBe(replyTo("after"));
    await expectHealthy(h);
  });

  it("a compact reservation is refused while a background task runs, and while its report is owed [C2]", async () => {
    const h = createTurnHarness();
    const bg = (tasks: Array<{ task_id: string; run_id: string }>) => ({ event: { type: "system", subtype: "background_tasks_changed", tasks } });
    scriptedSdk.script([{ tool: "Bash" }, bg([{ task_id: "k1", run_id: "run1" }]), { text: "s1" }, { result: "success" }]);
    h.send("p");
    await h.settle();
    const sid = scriptedSdk.sessionIdFor(OWNER);
    expect(h.manager.reserveCompact(OWNER, sid)).toMatchObject({ ok: false, reason: "background-tasks" });
    scriptedSdk.current(OWNER)!.cliTurn([bg([]), { gate: "hold" }, { result: "success", uuids: "none" }]);
    await h.settle();
    expect(h.manager.reserveCompact(OWNER, sid)).toMatchObject({ ok: false, reason: "awaiting-task-report" });
    scriptedSdk.gates.release("hold");
    await h.settle();
    scriptedSdk.current(OWNER)!.cliTurn([{ text: "task done" }, { result: "success", uuids: "none", origin: { kind: "task-notification", runId: "run1" } }]);
    await h.settle();
    const reservation = h.manager.reserveCompact(OWNER, sid);
    expect(reservation).toMatchObject({ ok: true });
    h.manager.finishCompact(reservation);
    await expectHealthy(h);
  });
});

describe("a CLI killed by a signal", () => {
  it("before anything shipped: retried once on a new session that resumes the same conversation, like any other exit [R1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ tool: "Bash" }, { signal: "SIGKILL" }], [{ text: "f1" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    expect(resolvedWith(t)).toBe("f1");
    expect(scriptedSdk.queries).toHaveLength(2);
    expect(scriptedSdk.queries[0].transport.process.signalCode).toBe("SIGKILL");
    expect(t.promptHandedOff).toBe(2);
    const first = h.opens[0]!.plannedId!;
    expect(h.opens[1]).toEqual({ key: OWNER, resumeId: first });
    expect(h.prepared).toEqual([first]);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("a kill from outside the turn's script is the same: one retry [R1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ tool: "Bash" }, { gate: "hold" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    scriptedSdk.current(OWNER)!.crash(0, "SIGTERM");
    await h.settle();
    expect(resolvedWith(t)).toBe(replyTo("p"));
    expect(scriptedSdk.queries).toHaveLength(2);
    await expectHealthy(h);
  });

  it("a kill on the retry too fails the turn with the signal: exactly one retry [R1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ signal: "SIGKILL" }], [{ signal: "SIGKILL" }]);
    const t = h.send("p");
    await h.settle();
    expect(rejectedWith(t).message).toBe(signalMessage("SIGKILL"));
    expect(scriptedSdk.queries).toHaveLength(2);
    await expectHealthy(h);
  });

  /** The user lines of a CLI's transcript, by uuid. */
  const userLines = (id: string): string[] => readFileSync(join(config.sdkSessionsDir, `${id}.jsonl`), "utf8").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { type: string; uuid: string }).filter((record) => record.type === "user").map((record) => record.uuid);

  it("a new conversation's CLI killed before it wrote the message down (no eager flush): the retry starts a new conversation with the message, once [R1, F18]", async () => {
    const h = createTurnHarness({ eagerFlush: false });
    scriptedSdk.script([{ signal: "SIGKILL" }], [{ text: "f1" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    expect(resolvedWith(t)).toBe("f1");
    expect(scriptedSdk.queries).toHaveLength(2);
    const first = h.opens[0]!.plannedId!;
    // Linked at init: the file existed, holding no conversation.
    expect(userLines(first)).toEqual([]);
    // Not resumed (the CLI would refuse it), nor started again under the dead id (the CLI refuses that too).
    const second = h.opens[1]!;
    expect(second.resumeId).toBeUndefined();
    expect(second.plannedId).toBeDefined();
    expect(second.plannedId).not.toBe(first);
    expect(h.prepared).toEqual([]);
    expect(h.links.get(OWNER)).toBe(second.plannedId);
    // The message reached one conversation, once.
    const [, retried] = scriptedSdk.inputsOn(OWNER);
    expect(userLines(second.plannedId!)).toEqual([retried!.uuid]);
    expect(t.promptHandedOff).toBe(2);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("a later turn's CLI killed, its transcript not where Tomo looks: the retry resumes the conversation, whose history it would otherwise lose [R1, F18]", async () => {
    const h = createTurnHarness({ eagerFlush: false });
    // The CLI writes elsewhere than Tomo derives (an inherited config dir, a renamed volume).
    const elsewhere = join(config.sdkSessionsDir, "elsewhere");
    mkdirSync(elsewhere);
    scriptedSdk.sessionsDir = elsewhere;
    scriptedSdk.script([{ text: "a1" }, { result: "success" }], [{ signal: "SIGKILL" }], [{ text: "b1" }, { result: "success" }]);
    const first = h.send("one");
    await h.settle();
    expect(resolvedWith(first)).toBe("a1");
    const t = h.send("two");
    await h.settle();
    expect(resolvedWith(t)).toBe("b1");
    const id = h.opens[0]!.plannedId!;
    expect(h.opens[1]).toEqual({ key: OWNER, resumeId: id });
    expect(h.links.get(OWNER)).toBe(id);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("the same with eager flush: the message was written by init, and the retry resumes the conversation [R1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ signal: "SIGKILL" }], [{ text: "f1" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    expect(resolvedWith(t)).toBe("f1");
    const first = h.opens[0]!.plannedId!;
    expect(h.opens[1]).toEqual({ key: OWNER, resumeId: first });
    expect(h.links.get(OWNER)).toBe(first);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("a new conversation's transcript that cannot be read is not taken for empty: the retry resumes it, and fails when the CLI refuses [R1, F18]", async () => {
    const h = createTurnHarness({ eagerFlush: false });
    scriptedSdk.script([{ gate: "hold" }, { signal: "SIGKILL" }]);
    const t = h.send("p");
    await h.settle();
    const first = h.opens[0]!.plannedId!;
    const file = join(config.sdkSessionsDir, `${first}.jsonl`);
    // A directory where the file was: reading it fails, and not with ENOENT.
    rmSync(file);
    mkdirSync(file);
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(h.opens[1]).toEqual({ key: OWNER, resumeId: first });
    // The CLI's refusal on the retry is an error result there (R1: exactly one retry).
    const failure = rejectedWith(t);
    expect(failure).toBeInstanceOf(SdkResultError);
    expect((failure as InstanceType<typeof SdkResultError>).isResumeMissing).toBe(true);
    expect(h.links.get(OWNER)).toBe(first);
    expect(checkTrace(h)).toEqual([]);
  });

  it("after a block shipped: no retry, the block is not sent again, the turn fails with the signal [R3]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ text: "g1" }, { signal: "SIGKILL" }]);
    const t = h.send("p");
    await h.settle();
    expect(t.shipped).toEqual(["g1"]);
    expect(rejectedWith(t).message).toBe(signalMessage("SIGKILL"));
    expect(scriptedSdk.queries).toHaveLength(1);
    await expectHealthy(h);
  });
});

describe("a CLI that dies once shutdown began, before the manager closed anything (a terminal's Ctrl-C reaches the CLI children too)", () => {
  it("after the SDK took the prompt: cut short, not retried on a new CLI [X1, R1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ tool: "Bash" }, { gate: "hold" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    h.manager.beginShutdown();
    scriptedSdk.current(OWNER)!.crash(0, "SIGINT");
    await h.settle();
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.shutdownInterrupted).toBe(true);
    expect(scriptedSdk.queries).toHaveLength(1);
  });

  it("dying just before shutdown began, its retry's session still building: cut short, the retry not run on the new CLI [X1, R1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ tool: "Bash" }, { gate: "hold" }, { exit: 1 }]);
    const t = h.send("p");
    await h.settle();
    scriptedSdk.gates.arm("build.mcp");
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(scriptedSdk.gates.isWaiting("build.mcp")).toBe(true);
    h.manager.beginShutdown();
    scriptedSdk.gates.release("build.mcp");
    await h.settle();
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.shutdownInterrupted).toBe(true);
    expect(scriptedSdk.queries[1]?.inputs ?? []).toEqual([]);
  });

  it("before it took the prompt: refused as never processed, not retried [X1, R1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.gates.arm("sdk.pull");
    const t = h.send("p");
    await h.settle();
    h.manager.beginShutdown();
    scriptedSdk.current(OWNER)!.crash(0, "SIGHUP");
    await h.settle();
    expect(resolvedWith(t)).toBe(SHUTDOWN_NOT_PROCESSED);
    expect(t.promptHandedOff).toBe(0);
    expect(scriptedSdk.queries).toHaveLength(1);
  });

  it("without beginShutdown the same death is retried: the gate is what holds it [R1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ tool: "Bash" }, { gate: "hold" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    scriptedSdk.current(OWNER)!.crash(0, "SIGINT");
    await h.settle();
    expect(resolvedWith(t)).toBe(replyTo("p"));
    expect(scriptedSdk.queries).toHaveLength(2);
  });

  it("a session error during the manager's own stop() is not retried either: the stopping gate [X1, R1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ tool: "Bash" }, { gate: "hold" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    // Held at its first await (the hot-mount drain), before it closes anything.
    let drained!: () => void;
    (h.manager as unknown as { mcp: { drain(): Promise<void> } }).mcp.drain = () => new Promise<void>((r) => { drained = r; });
    const stopped = h.manager.stop();
    scriptedSdk.current(OWNER)!.crash(0, "SIGTERM");
    await h.settle();
    // Settled while stop() still waits: by the gate, not by stop()'s close.
    expect(t.outcome).toBeDefined();
    drained();
    await stopped;
    await h.settle();
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.shutdownInterrupted).toBe(true);
    expect(scriptedSdk.queries).toHaveLength(1);
  });
});

describe("what the SDK reports when it, not the CLI, ended the process: never a retry", () => {
  it.each([
    "Claude Code process aborted by user",
    "Claude Code process ended by the SDK before it finished",
  ])("%s [R1]", async (message) => {
    const h = createTurnHarness();
    scriptedSdk.script([{ tool: "Bash" }, { throws: message }]);
    const t = h.send("p");
    await h.settle();
    expect(rejectedWith(t).message).toBe(message);
    expect(scriptedSdk.queries).toHaveLength(1);
  });
});

describe("a CLI Tomo closes itself, which the SDK then reports killed by a signal", () => {
  // The SDK ends a closed child with SIGTERM (SIGKILL 5 s later), and its
  // stream then rejects with "terminated by signal": the close must have
  // ended the turn first, in its own way, or that would now be retried. No
  // turn here ships a block, so nothing else stands in the retry's way.
  beforeEach(() => { scriptedSdk.closeSignal = "SIGTERM"; });

  async function heldTurn(h: Harness, steps: import("./helpers/scripted-sdk.js").ScriptStep[] = [{ tool: "Bash" }, { gate: "hold" }, { result: "success" }]): Promise<Handle> {
    scriptedSdk.script(steps);
    const t = h.send("p");
    await h.settle();
    return t;
  }

  /** The closed CLI died by the signal, and no second CLI took the turn's prompt. */
  function expectKilledNotRetried(t: Handle): void {
    expect(scriptedSdk.queries[0].transport.process.signalCode).toBe("SIGTERM");
    expect(scriptedSdk.inputsOn(OWNER).filter((i) => i.text === t.prompt)).toHaveLength(1);
  }

  it("shutdown: the turn is cut short, not retried [X1, R1]", async () => {
    const h = createTurnHarness();
    const t = await heldTurn(h);
    expect(await h.manager.stop()).toBe(true);
    await h.settle();
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.shutdownInterrupted).toBe(true);
    expect(scriptedSdk.queries).toHaveLength(1);
    expectKilledNotRetried(t);
  });

  it("/new: the turn ends interrupted, not retried [I1, R1]", async () => {
    const h = createTurnHarness();
    const t = await heldTurn(h);
    h.manager.closeForNewSession(OWNER);
    await h.settle();
    expect(rejectedWith(t)).toBeInstanceOf(TurnInterruptedError);
    expect(t.rewound).toBe(true);
    expectKilledNotRetried(t);
    await expectHealthy(h);
  });

  it("/rewind: the turn ends interrupted, not retried [I1, R1]", async () => {
    const h = createTurnHarness();
    const t = await heldTurn(h);
    const { release } = await h.manager.suspendForRewind(OWNER);
    await h.settle();
    expect(rejectedWith(t)).toBeInstanceOf(TurnInterruptedError);
    expect(t.rewound).toBe(true);
    release();
    expectKilledNotRetried(t);
    await expectHealthy(h);
  });

  it("the inactivity timeout: the turn fails timed out, not retried; the next turn resumes [R4, R1]", async () => {
    const h = createTurnHarness({ timeoutMs: 60_000 });
    const t = await heldTurn(h, [{ tool: "Bash" }, { hang: true }]);
    await vi.advanceTimersByTimeAsync(60_000);
    await h.settle();
    expect(rejectedWith(t).message.startsWith(QUERY_TIMEOUT_ERROR_PREFIX)).toBe(true);
    expectKilledNotRetried(t);
    expect(scriptedSdk.queries).toHaveLength(1);
    await expectHealthy(h);
    expect(scriptedSdk.queries).toHaveLength(2);
  });

  it("Stop's hard stop (the CLI left the interrupt unanswered): the turn fails stopped, not retried [P1, R1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.gates.arm("sdk.interrupt");
    const t = await heldTurn(h, [{ tool: "Bash" }, { hang: true }]);
    const stopped = h.stop(OWNER);
    await vi.advanceTimersByTimeAsync(5_000);
    await h.settle();
    expect(await stopped).toBe(true);
    expect(rejectedWith(t)).toBeInstanceOf(TurnInterruptedError);
    expectKilledNotRetried(t);
    scriptedSdk.gates.release("sdk.interrupt");
    await expectHealthy(h);
  });

  it("a forced compaction's interrupt: the turn ends interrupted, not retried [C1, R1]", async () => {
    const h = createTurnHarness();
    const t = await heldTurn(h, [{ tool: "Bash" }, { hang: true }]);
    const hold = h.manager.holdForForceCompact(OWNER)!;
    const quiesce = h.manager.quiesceForForceCompact(hold, () => true);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await h.settle();
    expect(await quiesce).toBe(scriptedSdk.queries[0].sessionId);
    expect(rejectedWith(t)).toBeInstanceOf(TurnInterruptedError);
    expectKilledNotRetried(t);
    hold.release();
    await expectHealthy(h);
  });

  it("a session replaced between turns (a compact reload, a retired prompt): the finished turn stays finished and the next runs once [S2, R1]", async () => {
    const h = createTurnHarness();
    const t = await heldTurn(h);
    writeFileSync(getCompactTriggerPath(scriptedSdk.sessionIdFor(OWNER), config.sdkSessionsDir), "compact\n");
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(resolvedWith(t)).toBe(EMPTY_REPLY);
    expectKilledNotRetried(t);
    h.manager.retirePrompt(OWNER);
    const next = h.send("p2");
    await h.settle();
    expect(resolvedWith(next)).toBe(replyTo("p2"));
    expect(scriptedSdk.inputsOn(OWNER).filter((i) => i.text === "p2")).toHaveLength(1);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });
});

describe("Stop and what the CLI answers", () => {
  it("a soft stop the CLI does not answer in 5 s becomes the hard stop: the turn fails as stopped and the session closes [P1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.gates.arm("sdk.interrupt");
    scriptedSdk.script([{ text: "q1" }, { hang: true }]);
    const t = h.send("p");
    await h.settle();
    const stopped = h.stop(OWNER);
    await h.settle();
    expect(t.outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(5_000);
    await h.settle();
    expect(await stopped).toBe(true);
    expect(rejectedWith(t)).toBeInstanceOf(TurnInterruptedError);
    expect(rejectedWith(t).message).toMatch(/stopped by the owner/);
    expect(t.shipped).toEqual(["q1"]);
    expect(scriptedSdk.queries[0].closed).toBe(true);
    scriptedSdk.gates.release("sdk.interrupt");
    await expectHealthy(h);
  });

  it("the CLI dying while the soft stop waits for its answer: the SDK rejects the interrupt, Stop says it stopped, and the turn ends stopped, never retried (P2) [P1, P2, R1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ tool: "Bash" }, { hang: true }]);
    const t = h.send("p");
    await h.settle();
    scriptedSdk.gates.arm("sdk.interrupt");
    const stopped = h.stop(OWNER);
    await h.settle();
    scriptedSdk.current(OWNER)!.crash(1);
    await h.settle();
    expect(await stopped).toBe(true);
    expect(h.stops[0].outcome).toBe("stopped");
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.replyContext.stopped).toBe(true);
    expect(t.replyContext.notRun).toBeUndefined();
    expect(scriptedSdk.queries.map((q) => q.inputs.map((i) => i.text))).toEqual([["p"]]);
    scriptedSdk.gates.release("sdk.interrupt");
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("shutdown closing the session while the soft stop waits for its answer: the SDK rejects the interrupt and Stop says nothing is left running; the turn is cut short, not retried (F10) [P1, X1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ tool: "Bash" }, { hang: true }]);
    const t = h.send("p");
    await h.settle();
    scriptedSdk.gates.arm("sdk.interrupt");
    const stopped = h.stop(OWNER);
    await h.settle();
    h.manager.beginShutdown();
    const shutdown = h.manager.stop();
    await h.settle();
    expect(await stopped).toBe(false);
    expect(h.stops[0].outcome).toBe("nothing-running");
    await shutdown;
    expect(t.shutdownInterrupted).toBe(true);
    expect(scriptedSdk.queries).toHaveLength(1);
    scriptedSdk.gates.release("sdk.interrupt");
  });

  it("a result that arrives while the CLI leaves the stop unanswered ends the turn: the hard stop neither fails it nor closes the session [P1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.gates.arm("sdk.interrupt");
    scriptedSdk.gates.arm("sdk.contextUsage");
    scriptedSdk.script([{ text: "q1" }, { gate: "hold" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    const stopped = h.stop(OWNER);
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(scriptedSdk.gates.isWaiting("sdk.contextUsage")).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    await h.settle();
    expect(await stopped).toBe(true);
    expect(scriptedSdk.queries[0].closed).toBe(false);
    scriptedSdk.gates.release("sdk.contextUsage");
    await h.settle();
    expect(resolvedWith(t)).toBe("q1");
    expect(t.replyContext.stopped).toBe(true);
    scriptedSdk.gates.release("sdk.interrupt");
    await expectHealthy(h);
  });

  it("a foreign result arriving during the owner's turn does not mark it over: Stop still ends that turn [P1, A1]", async () => {
    const h = createTurnHarness();
    const foreign = { type: "result", subtype: "success", is_error: false, num_turns: 1, origin: { kind: "task-notification", runId: "r9" }, session_id: "x", total_cost_usd: 0, duration_ms: 1, usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
    scriptedSdk.script([{ text: "x1" }, { event: foreign }, { gate: "hold" }, { text: "x2" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    expect(scriptedSdk.gates.isWaiting("hold")).toBe(true);
    expect(await h.stop(OWNER)).toBe(true);
    await h.settle();
    expect(scriptedSdk.queries[0].interrupts).toHaveLength(1);
    expect(resolvedWith(t)).toBe("x1");
    expect(t.replyContext.stopped).toBe(true);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("a subagent's result naming the owner's message does not mark the turn over: Stop still ends it [P1]", async () => {
    const h = createTurnHarness();
    const sub: Record<string, unknown> = { type: "result", subtype: "success", is_error: false, num_turns: 1, parent_tool_use_id: "t1", session_id: "x", total_cost_usd: 0, duration_ms: 1, usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
    scriptedSdk.script([{ text: "x1" }, { gate: "named" }, { event: sub }, { gate: "hold" }, { text: "x2" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    sub.user_message_uuids = [scriptedSdk.inputsOn(OWNER)[0]!.uuid];
    scriptedSdk.gates.release("named");
    await h.settle();
    expect(scriptedSdk.gates.isWaiting("hold")).toBe(true);
    expect(await h.stop(OWNER)).toBe(true);
    await h.settle();
    expect(scriptedSdk.queries[0].interrupts).toHaveLength(1);
    expect(t.replyContext.stopped).toBe(true);
    await expectHealthy(h);
  });

  it("the second run of a message resent after a refused login is one Stop can end [P1, R2]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script(
      [{ apiError: "authentication_failed", text: "Not logged in" }, { result: "success" }],
      [{ text: "d1" }, { gate: "hold" }, { text: "d2" }, { result: "success" }],
    );
    const t = h.send("p");
    await h.settle();
    expect(scriptedSdk.inputsOn(OWNER).filter((i) => i.text === "p")).toHaveLength(2);
    expect(scriptedSdk.gates.isWaiting("hold")).toBe(true);
    expect(await h.stop(OWNER)).toBe(true);
    await h.settle();
    expect(scriptedSdk.queries[0].interrupts).toHaveLength(1);
    expect(resolvedWith(t)).toBe("d1");
    expect(t.replyContext.stopped).toBe(true);
    await expectHealthy(h);
  });

  it("Stop pressed in the same tick the CLI's pull is released is decided first: the prompt never reaches the CLI, the turn resolves stopped [P1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.gates.arm("sdk.pull");
    scriptedSdk.scriptFor("p", [{ text: "x1" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    expect(scriptedSdk.gates.isWaiting("sdk.pull")).toBe(true);
    scriptedSdk.gates.release("sdk.pull");
    // No await between: the pull resumes only after Stop has decided.
    const stopped = h.stop(OWNER);
    await h.settle();
    expect(await stopped).toBe(true);
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.replyContext.stopped).toBe(true);
    expect(t.promptHandedOff).toBe(0);
    expect(scriptedSdk.inputsOn(OWNER)).toEqual([]);
    expect(scriptedSdk.queries[0].interrupts).toEqual([]);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("a turn Stop took back publishes no stats: the previous turn's cost is not counted again [P1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.gates.arm("sdk.pull");
    scriptedSdk.scriptFor("p1", [{ text: "a1" }, { result: "success" }]);
    const first = h.send("p1");
    await h.settle();
    // Let the CLI pull p1, then hold its next pull: p2 waits in the input queue.
    scriptedSdk.gates.release("sdk.pull");
    scriptedSdk.gates.arm("sdk.pull");
    await h.settle();
    expect(resolvedWith(first)).toBe("a1");
    expect(h.stats).toHaveLength(1);
    scriptedSdk.scriptFor("p2", [{ text: "a2" }, { result: "success" }]);
    const second = h.send("p2");
    await h.settle();
    expect(scriptedSdk.gates.isWaiting("sdk.pull")).toBe(true);
    expect(await h.stop(OWNER)).toBe(true);
    await h.settle();
    expect(resolvedWith(second)).toBe("NO_REPLY");
    expect(second.promptHandedOff).toBe(0);
    expect(h.stats).toHaveLength(1);
    scriptedSdk.gates.release("sdk.pull");
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("Stop pressed after the hand-off is sent to the CLI as the interrupt, not taken back; the turn it started ends stopped [P1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.gates.arm("sdk.pull");
    scriptedSdk.scriptFor("p", [{ text: "x1" }, { gate: "hold" }, { text: "x2" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    scriptedSdk.gates.release("sdk.pull");
    await h.settle();
    expect(t.promptHandedOff).toBe(1);
    const stopped = h.stop(OWNER);
    await h.settle();
    expect(await stopped).toBe(true);
    expect(scriptedSdk.queries[0].interrupts).toEqual([scriptedSdk.turnsOn(OWNER)[0]!.n]);
    expect(resolvedWith(t)).toBe("x1");
    expect(t.replyContext.stopped).toBe(true);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("Stop pressed after the pull but before the CLI's first turn starts: the interrupt is latched, the turn starts aborted and runs nothing [P1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.gates.arm("sdk.pull");
    scriptedSdk.scriptFor("p", [{ text: "x1" }, { gate: "hold" }, { text: "x2" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    scriptedSdk.gates.release("sdk.pull");
    // Only microtasks: Stop lands once the hand-off has happened, before the CLI's turn starts.
    while (t.promptHandedOff === 0) await Promise.resolve();
    const stopped = h.stop(OWNER);
    await h.settle();
    expect(await stopped).toBe(true);
    // No cancel on a CLI that has started no turn: there it drops the message with no result.
    expect(scriptedSdk.queries[0].cancels).toEqual([]);
    // The receipt lists the message (still_queued); in this window that does not mean it runs.
    expect(scriptedSdk.queries[0].interrupts).toEqual([0]);
    expect(scriptedSdk.turnsOn(OWNER).map((turn) => turn.end)).toEqual(["interrupted"]);
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.shipped).toEqual([]);
    expect(t.replyContext.stopped).toBe(true);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  /** How many CLI turns took a message with this text. */
  function turnsTaking(text: string): number {
    const uuids = scriptedSdk.inputsOn(OWNER).filter((i) => i.text === text).map((i) => i.uuid);
    return scriptedSdk.turnsOn(OWNER).filter((turn) => uuids.some((u) => turn.inputs.includes(u) || turn.echoed.includes(u))).length;
  }

  /** A warm session (the CLI has started a turn), then `p` pulled while the CLI runs a turn it started itself: `p` waits in the CLI's queue. */
  async function queuedBehindCliTurn(h: Harness): Promise<Handle> {
    scriptedSdk.gates.arm("sdk.pull");
    const warm = h.send("warm");
    await h.settle();
    // Let the CLI pull "warm", then hold its next pull.
    scriptedSdk.gates.release("sdk.pull");
    scriptedSdk.gates.arm("sdk.pull");
    await h.settle();
    expect(resolvedWith(warm)).toBe(replyTo("warm"));
    const t = h.send("p");
    await h.settle();
    expect(t.promptHandedOff).toBe(0);
    scriptedSdk.current(OWNER)!.cliTurn([{ gate: "cli" }, { text: "report" }, { result: "success", uuids: "none", origin: { kind: "task-notification", runId: "r1" } }]);
    scriptedSdk.gates.release("sdk.pull");
    await h.settle();
    expect(t.promptHandedOff).toBe(1);
    expect(scriptedSdk.current(OWNER)!.runningTurn?.inputs).toEqual([]);
    return t;
  }

  it("Stop pressed while the message waits in the CLI's queue behind a turn the CLI started: cancelled there, it never runs, and the other turn is not interrupted [P1]", async () => {
    const h = createTurnHarness();
    const t = await queuedBehindCliTurn(h);
    const statsBefore = h.stats.length;
    expect(await h.stop(OWNER)).toBe(true);
    await h.settle();
    const q = scriptedSdk.queries[0];
    expect(q.cancels).toEqual([scriptedSdk.inputsOn(OWNER).find((i) => i.text === "p")!.uuid]);
    expect(q.interrupts).toEqual([]);
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.replyContext.stopped).toBe(true);
    expect(t.replyContext.notRun).toBe(true);
    scriptedSdk.gates.release("cli");
    await h.settle();
    expect(scriptedSdk.turnsOn(OWNER).at(-1)!.end).toBe("result");
    expect(turnsTaking("p")).toBe(0);
    expect(t.shipped).toEqual([]);
    // Nothing of it ran: the previous result is not published again.
    expect(h.stats).toHaveLength(statsBefore);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("on an SDK without the cancel, that Stop says it could not stop the message: no interrupt, which would end the CLI's own turn and leave the message to run (observed, F9) [P1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.cancelsQueued = false;
    const t = await queuedBehindCliTurn(h);
    expect(await h.stop(OWNER)).toBe(false);
    expect(h.stops.at(-1)!.outcome).toBe("still-running");
    await h.settle();
    expect(scriptedSdk.queries[0].interrupts).toEqual([]);
    scriptedSdk.gates.release("cli");
    await h.settle();
    expect(scriptedSdk.turnsOn(OWNER).map((turn) => turn.end)).toEqual(["result", "result", "result"]);
    expect(resolvedWith(t)).toBe(replyTo("p"));
    expect(t.replyContext.stopped).toBeUndefined();
    expect(turnsTaking("p")).toBe(1);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("a cancel the CLI answers false (a turn took the message) falls back to the interrupt, which stops that turn [P1]", async () => {
    const h = createTurnHarness();
    h.send("warm");
    await h.settle();
    scriptedSdk.scriptFor("p", [{ text: "x1" }, { gate: "hold" }, { text: "x2" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    expect(await h.stop(OWNER)).toBe(true);
    await h.settle();
    const q = scriptedSdk.queries[0];
    expect(q.cancels).toHaveLength(1);
    expect(q.interrupts).toEqual([scriptedSdk.turnsOn(OWNER).at(-1)!.n]);
    expect(resolvedWith(t)).toBe("x1");
    expect(t.replyContext.stopped).toBe(true);
    expect(t.replyContext.notRun).toBeUndefined();
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("a cancel answered after the turn's result: Stop answers false and sends no interrupt [P1]", async () => {
    const h = createTurnHarness();
    h.send("warm");
    await h.settle();
    scriptedSdk.scriptFor("p", [{ text: "x1" }, { gate: "hold" }, { text: "x2" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    scriptedSdk.gates.arm("sdk.cancel");
    const stopped = h.stop(OWNER);
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    scriptedSdk.gates.release("sdk.cancel");
    expect(await stopped).toBe(false);
    await h.settle();
    expect(scriptedSdk.queries[0].interrupts).toEqual([]);
    expect(resolvedWith(t)).toBe("x1\nx2");
    expect(t.replyContext.stopped).toBeUndefined();
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("a steer queued behind a prompt Stop took back runs as the next turn of its own [P1, ST1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.gates.arm("sdk.pull");
    const t = h.send("p");
    await h.settle();
    const s = h.steer("s");
    await h.settle();
    expect(s.outcome).toBeUndefined();
    expect(await h.stop(OWNER)).toBe(true);
    await h.settle();
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.replyContext.stopped).toBe(true);
    scriptedSdk.gates.release("sdk.pull");
    await h.settle();
    expect(resolvedWith(s)).toBe(replyTo("s"));
    expect(s.replyContext.stopped).toBeUndefined();
    expect(scriptedSdk.inputsOn(OWNER).map((i) => i.text)).toEqual(["s"]);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("a turn Stop took back before the pull is not run by the retry when the CLI then dies [P1, R1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.gates.arm("sdk.pull");
    const t = h.send("p");
    await h.settle();
    expect(await h.stop(OWNER)).toBe(true);
    scriptedSdk.current(OWNER)!.crash(1);
    scriptedSdk.gates.release("sdk.pull");
    await h.settle();
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.replyContext.stopped).toBe(true);
    expect(scriptedSdk.queries).toHaveLength(1);
    expect(scriptedSdk.inputsOn(OWNER)).toEqual([]);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("the R1 retry's prompt taken back after the first attempt's CLI ran a tool and died: stopped, not marked not run (it ran), no stats [P1, R1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ tool: "Bash" }, { toolResult: "ok" }, { gate: "hold" }, { exit: 1 }]);
    const t = h.send("p");
    await h.settle();
    expect(scriptedSdk.gates.isWaiting("hold")).toBe(true);
    scriptedSdk.gates.arm("sdk.pull");
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(scriptedSdk.queries).toHaveLength(2);
    expect(await h.stop(OWNER)).toBe(true);
    await h.settle();
    scriptedSdk.gates.release("sdk.pull");
    await h.settle();
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.replyContext.stopped).toBe(true);
    expect(t.replyContext.notRun).toBeUndefined();
    expect(t.promptHandedOff).toBe(1);
    expect(scriptedSdk.queries[1].inputs).toEqual([]);
    // The retry's attempt ran nothing: no result's stats are published for it.
    expect(h.stats).toEqual([]);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("the same Stop on a request no attempt handed off (the first CLI died before its pull): not run [P1, R1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.gates.arm("sdk.pull");
    const t = h.send("p");
    await h.settle();
    scriptedSdk.current(OWNER)!.crash(1);
    await h.settle();
    expect(scriptedSdk.queries).toHaveLength(2);
    expect(t.promptHandedOff).toBe(0);
    expect(await h.stop(OWNER)).toBe(true);
    await h.settle();
    scriptedSdk.gates.release("sdk.pull");
    await h.settle();
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.replyContext.notRun).toBe(true);
    expect(scriptedSdk.inputsOn(OWNER)).toEqual([]);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("a stop the CLI refuses answers that it could not stop; the turn goes on to its end, not marked stopped [P1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.interruptAnswer = "reject";
    scriptedSdk.script([{ text: "r1" }, { gate: "hold" }, { text: "r2" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    expect(await h.stop(OWNER)).toBe(false);
    expect(h.stops[0].outcome).toBe("still-running");
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(resolvedWith(t)).toBe("r1\nr2");
    expect(t.replyContext.stopped).toBeUndefined();
    expect(scriptedSdk.queries[0].closed).toBe(false);
    await expectHealthy(h);
  });
});

describe("a CLI that dies with the owner's Stop pending (P2)", () => {
  /** A turn running a tool; Stop pressed, its interrupt held unanswered at `sdk.interrupt`. */
  async function stopPending(h: Harness, steps: import("./helpers/scripted-sdk.js").ScriptStep[] = [{ tool: "Bash" }, { hang: true }]): Promise<{ t: Handle; stopped: Promise<boolean> }> {
    scriptedSdk.script(steps);
    const t = h.send("p");
    await h.settle();
    scriptedSdk.gates.arm("sdk.interrupt");
    const stopped = h.stop(OWNER);
    await h.settle();
    expect(scriptedSdk.current(OWNER)!.interrupts).toHaveLength(1);
    return { t, stopped };
  }

  function expectEndedStopped(h: Harness, t: Handle): void {
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.replyContext.stopped).toBe(true);
    expect(t.replyContext.notRun).toBeUndefined();
    expect(scriptedSdk.queries.flatMap((q) => q.inputs.map((i) => i.text)).filter((x) => x === "p")).toHaveLength(1);
    expect(checkTrace(h)).toEqual([]);
  }

  it("the interrupt's rejection reaching Stop while the event loop still delivers a block, the session's failure after: Stop says stopped at once, and the turn ends stopped with what it delivered [P2, R1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.gates.arm("sink.block");
    const { t, stopped } = await stopPending(h, [{ text: "q1" }, { hang: true }]);
    expect(scriptedSdk.gates.isWaiting("sink.block")).toBe(true);
    scriptedSdk.current(OWNER)!.crash(1);
    await h.settle();
    expect(await stopped).toBe(true);
    expect(t.outcome).toBeUndefined();
    scriptedSdk.gates.release("sink.block");
    await h.settle();
    expectEndedStopped(h, t);
    expect(t.delivered).toEqual(["q1"]);
    // NO_REPLY is a success to TurnRunner: what it delivered is flushed to the transcript first.
    expect(t.flushedOnShutdown).toBe(1);
    scriptedSdk.gates.release("sdk.interrupt");
    await expectHealthy(h);
  });

  it("the session's failure first, the interrupt's rejection after (the SDK's cleanup and the stream's error reach Tomo in no fixed order): the turn ends stopped, then Stop says stopped [P2, R1]", async () => {
    const h = createTurnHarness();
    const { t, stopped } = await stopPending(h);
    scriptedSdk.gates.arm("sdk.cleanup");
    scriptedSdk.current(OWNER)!.crash(0, "SIGKILL");
    await h.settle();
    expectEndedStopped(h, t);
    let answer: boolean | undefined;
    void stopped.then((v) => { answer = v; });
    await h.settle();
    expect(answer).toBeUndefined();
    scriptedSdk.gates.release("sdk.cleanup");
    await h.settle();
    expect(answer).toBe(true);
    expect(h.stops[0].outcome).toBe("stopped");
    scriptedSdk.gates.release("sdk.interrupt");
    await expectHealthy(h);
  });

  it("the CLI's stream ending with no error (no exit error reported) while the Stop waits: the same, stopped [P2, R1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ tool: "Bash" }, { gate: "hold" }, { end: true }]);
    const t = h.send("p");
    await h.settle();
    scriptedSdk.gates.arm("sdk.interrupt");
    const stopped = h.stop(OWNER);
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(await stopped).toBe(true);
    expectEndedStopped(h, t);
    scriptedSdk.gates.release("sdk.interrupt");
    await expectHealthy(h);
  });

  for (const pending of ["interrupt", "cancel"] as const) {
    it(`a result the CLI sent before it died, read only after the SDK rejected Stop's ${pending}: the turn settles stopped with its reply, as Stop said [P1, P2]`, async () => {
      const h = createTurnHarness();
      scriptedSdk.cleanupAtCrash = true;
      scriptedSdk.script([{ text: "r1" }, { gate: "hold" }, { text: "r2" }, { result: "success" }]);
      const t = h.send("p");
      await h.settle();
      scriptedSdk.gates.arm(`sdk.${pending}`);
      const stopped = h.stop(OWNER);
      await h.settle();
      expect(scriptedSdk.gates.isWaiting(`sdk.${pending}`)).toBe(true);
      scriptedSdk.gates.arm("sdk.read");
      scriptedSdk.gates.release("hold");
      await h.settle();
      scriptedSdk.current(OWNER)!.crash(1);
      await h.settle();
      expect(await stopped).toBe(true);
      expect(t.outcome).toBeUndefined();
      scriptedSdk.gates.release("sdk.read");
      await h.settle();
      expect(resolvedWith(t)).toBe("r1\nr2");
      expect(t.replyContext.stopped).toBe(true);
      expect(scriptedSdk.queries).toHaveLength(1);
      expect(checkTrace(h)).toEqual([]);
      scriptedSdk.gates.release(`sdk.${pending}`);
      await expectHealthy(h);
    });
  }

  it("an interrupt the CLI acknowledged, its result not out yet when the CLI dies: the turn ends stopped, not retried [P2, R1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.interruptAnswer = "receipt-only";
    scriptedSdk.script([{ tool: "Bash" }, { hang: true }]);
    const t = h.send("p");
    await h.settle();
    expect(await h.stop(OWNER)).toBe(true);
    expect(t.outcome).toBeUndefined();
    scriptedSdk.current(OWNER)!.crash(1);
    await h.settle();
    expectEndedStopped(h, t);
    expect(scriptedSdk.queries).toHaveLength(1);
    await expectHealthy(h);
  });

  // The known cost of a `stopped` answer that stands (P2): a turn that ran on after it and
  // shipped text, then died, ends stopped with no error notice. Shipped after the answer on
  // the event loop is not produced after it in the CLI, as H1 and H3 show.
  it("H1: a block the CLI sent before the interrupt's receipt, shipped only after Stop said stopped (the channel slow on the one before), then the CLI dying: the turn ends stopped [P2]", async () => {
    const h = createTurnHarness();
    scriptedSdk.interruptAnswer = "receipt-only";
    scriptedSdk.gates.arm("sink.block");
    scriptedSdk.script([{ text: "a" }, { text: "b" }, { hang: true }]);
    const t = h.send("p");
    await h.settle();
    expect(await h.stop(OWNER)).toBe(true);
    scriptedSdk.gates.release("sink.block");
    await h.settle();
    expect(t.delivered).toEqual(["a", "b"]);
    scriptedSdk.current(OWNER)!.crash(1);
    await h.settle();
    expectEndedStopped(h, t);
    expect(scriptedSdk.queries).toHaveLength(1);
    await expectHealthy(h);
  });

  for (const ackFirst of [true, false]) {
    it(`H3: the interrupt took (its receipt ${ackFirst ? "before" : "after"} the cut-off reply it causes, held as cut off), Stop said stopped, the CLI dying before the result: the turn ends stopped, the cut-off reply shipped [P2]`, async () => {
      const h = createTurnHarness();
      scriptedSdk.interruptAnswer = "receipt-only";
      scriptedSdk.script([{ tool: "Bash" }, { gate: "hold" }, { text: "half a sente", aborted: true }, { hang: true }]);
      const t = h.send("p");
      await h.settle();
      let said: boolean;
      if (ackFirst) {
        said = await h.stop(OWNER);
        scriptedSdk.gates.release("hold");
        await h.settle();
      } else {
        scriptedSdk.gates.arm("sdk.interrupt");
        const pending = h.stop(OWNER);
        await h.settle();
        scriptedSdk.gates.release("hold");
        await h.settle();
        scriptedSdk.answerOneInterrupt("receipt-only");
        said = await pending;
      }
      expect(said).toBe(true);
      scriptedSdk.current(OWNER)!.crash(1);
      await h.settle();
      expectEndedStopped(h, t);
      expect(t.delivered).toEqual(["half a sente\n…(reply cut off)"]);
      scriptedSdk.gates.release("sdk.interrupt");
      await expectHealthy(h);
    });
  }

  it("two Stops' interrupts answered together end the turn once, as the real CLI does, and the next message runs as its own turn (F16) [B2]", async () => {
    const h = createTurnHarness({ unowned: true });
    scriptedSdk.script([{ text: "a1" }, { gate: "hold" }, { text: "a2" }, { result: "success" }]);
    const t = h.send("p1");
    await h.settle();
    scriptedSdk.gates.arm("sdk.interrupt");
    const first = h.stop(OWNER);
    const second = h.stop(OWNER);
    await h.settle();
    expect(scriptedSdk.current(OWNER)!.interrupts).toEqual([1, 1]);
    // The first result's settling waits on the context read meanwhile, so p2 is sent behind it.
    scriptedSdk.gates.arm("sdk.contextUsage");
    scriptedSdk.gates.release("sdk.interrupt");
    await h.settle();
    expect([await first, await second]).toEqual([true, true]);
    const t2 = h.send("p2");
    await h.settle();
    scriptedSdk.gates.release("sdk.contextUsage");
    await h.settle();
    expect(t.replyContext.stopped).toBe(true);
    expect(scriptedSdk.current(OWNER)!.turns.map((turn) => turn.results)).toEqual([1, 1]);
    expect(resolvedWith(t2)).toBe("re:p2");
    expect(h.unowned).toEqual([]);
    expect(checkTrace(h)).toEqual([]);
    scriptedSdk.gates.release("hold");
    await expectHealthy(h);
  });

  it("two Stops' interrupts answered together while a steer waits in the CLI's queue: both receipts list it, the turn ends once, and the steer then runs whole as its own turn, as observed [B2, P1, ST1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ text: "a1" }, { gate: "hold" }, { text: "a2" }, { result: "success" }]);
    const t = h.send("p1");
    await h.settle();
    const s = h.steer("s");
    await h.settle();
    const q = scriptedSdk.current(OWNER)!;
    const steerUuid = q.inputs.find((i) => i.text === "s")!.uuid;
    const receipts: string[][] = [];
    const interrupt = q.interrupt.bind(q);
    q.interrupt = async () => { const r = await interrupt(); receipts.push(r.still_queued); return r; };
    scriptedSdk.gates.arm("sdk.interrupt");
    const first = h.stop(OWNER);
    const second = h.stop(OWNER);
    await h.settle();
    scriptedSdk.gates.release("sdk.interrupt");
    await h.settle();
    expect([await first, await second]).toEqual([true, true]);
    expect(receipts).toEqual([[steerUuid], [steerUuid]]);
    expect(t.replyContext.stopped).toBe(true);
    expect(resolvedWith(s)).toBe("re:s");
    expect(q.turns.map((turn) => [turn.end, turn.results])).toEqual([["interrupted", 1], ["result", 1]]);
    expect(checkTrace(h)).toEqual([]);
    scriptedSdk.gates.release("hold");
    await expectHealthy(h);
  });

  it("Stop's interrupt held while the turn finishes on its own and a steer queued in the CLI starts its turn: answered then, it ends the steer's turn, which fails having run nothing, and the finished turn is recorded stopped (F17) [P1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ tool: "Bash" }, { gate: "hold" }, { text: "done" }, { result: "success" }], [{ gate: "hold2" }, { text: "s-reply" }, { result: "success" }]);
    const t = h.send("p1");
    await h.settle();
    const s = h.steer("s");
    await h.settle();
    scriptedSdk.gates.arm("sdk.interrupt");
    const said = h.stop(OWNER);
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    // p1 ran whole; the steer's turn has started on the CLI.
    expect(resolvedWith(t)).toBe("done");
    const q = scriptedSdk.current(OWNER)!;
    expect(q.turns.map((turn) => turn.end)).toEqual(["result", undefined]);
    // The interrupt reaches the CLI now, and ends the turn running then (observed: afterResultQueued).
    scriptedSdk.answerOneInterrupt("answer");
    await h.settle();
    expect(await said).toBe(true);
    expect(q.turns.map((turn) => turn.end)).toEqual(["result", "interrupted"]);
    expect(q.interruptsEnded).toEqual([q.turns[1]!.n]);
    // P1 wants Stop to end only p1's turn: F17 records p1, which ran whole, stopped, and fails the steer, which ran nothing.
    expect(t.replyContext.stopped, pinned("F17/P1")).toBe(true);
    expect(t.delivered).toEqual(["done"]);
    expect(rejectedWith(s).message, pinned("F17/P1")).toMatch(/stopped early/);
    expect(s.delivered).toEqual([]);
    expect(checkTrace(h)).toEqual(["F17:stray-interrupt:T1"]);
    scriptedSdk.gates.release("hold2");
    scriptedSdk.gates.release("sdk.interrupt");
    await expectHealthy(h);
  });

  for (const ticks of [0, 1, 2, 4, 8]) {
    it(`H2 (${ticks} microtasks between): two Stops' interrupts out, the first answered and the second refused all but at once: the first said stopped, so the turn's result settles stopped [P1, P2]`, async () => {
      const h = createTurnHarness();
      scriptedSdk.script([{ text: "a" }, { gate: "hold" }, { text: "b" }, { result: "success" }]);
      const t = h.send("p");
      await h.settle();
      scriptedSdk.gates.arm("sdk.interrupt");
      const first = h.stop(OWNER);
      await h.settle();
      const second = h.stop(OWNER);
      await h.settle();
      expect(scriptedSdk.current(OWNER)!.interrupts).toHaveLength(2);
      scriptedSdk.answerOneInterrupt("answer");
      for (let i = 0; i < ticks; i++) await Promise.resolve();
      scriptedSdk.answerOneInterrupt("reject");
      await h.settle();
      // The interrupted turn's result has arrived (or settled stopped) when Stop reads the refusal: the turn is over,
      // the first Stop's `stopped` holds its slot, and the second Stop says so too.
      expect([await first, await second]).toEqual([true, true]);
      scriptedSdk.gates.release("hold");
      await h.settle();
      expect(t.replyContext.stopped).toBe(true);
      expect(checkTrace(h)).toEqual([]);
      scriptedSdk.gates.release("sdk.interrupt");
      await expectHealthy(h);
    });
  }

  it("the turn's result arriving while Stop's interrupt is held, then the CLI dying before it answers: Stop says stopped, as the turn ended [P1, P2]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ tool: "Bash" }, { gate: "hold" }, { text: "done" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    scriptedSdk.gates.arm("sdk.interrupt");
    const said = h.stop(OWNER);
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(resolvedWith(t)).toBe("done");
    expect(t.replyContext.stopped).toBe(true);
    scriptedSdk.current(OWNER)!.crash(1);
    await h.settle();
    expect(await said).toBe(true);
    expect(checkTrace(h)).toEqual([]);
    scriptedSdk.gates.release("sdk.interrupt");
    await expectHealthy(h);
  });

  it("the turn's result settling stopped while Stop's interrupt is held, then the CLI refusing it: Stop says stopped, as recorded (F15) [P1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ tool: "Bash" }, { gate: "hold" }, { text: "done" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    scriptedSdk.gates.arm("sdk.interrupt");
    const said = h.stop(OWNER);
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(resolvedWith(t)).toBe("done");
    expect(t.replyContext.stopped).toBe(true);
    scriptedSdk.answerOneInterrupt("reject");
    await h.settle();
    expect(await said).toBe(true);
    expect(h.stops.map((x) => x.outcome)).toEqual(["stopped"]);
    expect(h.stops[0]!.resultBeforeAnswer).toBe(true);
    expect(t.replyContext.stopped).toBe(true);
    expect(checkTrace(h)).toEqual([]);
    scriptedSdk.gates.release("sdk.interrupt");
    await expectHealthy(h);
  });

  it("the CLI refusing the interrupt once the turn's result arrived but before it settled: the slot clears, the turn settles unstopped, and Stop says nothing was left running (F15) [P1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ tool: "Bash" }, { text: "almost" }, { gate: "hold" }, { text: "done" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    scriptedSdk.gates.arm("sdk.interrupt");
    const said = h.stop(OWNER);
    await h.settle();
    // The result arrives while "almost" is still being delivered, so it is not yet settled.
    scriptedSdk.gates.arm("sink.block");
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(t.outcome).toBeUndefined();
    scriptedSdk.answerOneInterrupt("reject");
    await h.settle();
    expect(await said).toBe(false);
    expect(h.stops[0]!.outcome).toBe("nothing-running");
    scriptedSdk.gates.release("sink.block");
    await h.settle();
    expect(resolvedWith(t)).toBe("almost\ndone");
    expect(t.replyContext.stopped).toBeUndefined();
    expect(checkTrace(h)).toEqual([]);
    scriptedSdk.gates.release("sdk.interrupt");
    await expectHealthy(h);
  });

  it("the boundary: an interrupt a live CLI refused leaves nothing pending, so a crash long after is retried as any session error is [P1, R1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.interruptAnswer = "reject";
    scriptedSdk.script([{ tool: "Bash" }, { hang: true }], [{ text: "again" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    expect(await h.stop(OWNER)).toBe(false);
    expect(h.stops[0].outcome).toBe("still-running");
    // Refused with no result between: the harness does not record F15's shape.
    expect(h.stops[0].resultBeforeAnswer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(30_000);
    scriptedSdk.current(OWNER)!.crash(1);
    await h.settle();
    expect(resolvedWith(t)).toBe("again");
    expect(t.replyContext.stopped).toBeUndefined();
    expect(scriptedSdk.queries.map((q) => q.inputs.map((i) => i.text))).toEqual([["p"], ["p"]]);
    await expectHealthy(h);
  });

  it("a second Stop after a refused one is pending again: the crash under it ends the turn stopped [P2]", async () => {
    const h = createTurnHarness();
    scriptedSdk.interruptAnswer = "reject";
    scriptedSdk.script([{ tool: "Bash" }, { hang: true }]);
    const t = h.send("p");
    await h.settle();
    expect(await h.stop(OWNER)).toBe(false);
    scriptedSdk.interruptAnswer = "answer";
    scriptedSdk.gates.arm("sdk.interrupt");
    const second = h.stop(OWNER);
    await h.settle();
    scriptedSdk.current(OWNER)!.crash(1);
    await h.settle();
    expect(await second).toBe(true);
    expectEndedStopped(h, t);
    scriptedSdk.gates.release("sdk.interrupt");
    await expectHealthy(h);
  });

  it("the CLI dying before Stop is pressed: Stop, pressed while the retry's session builds, says it could not stop, and the retry runs (F10) [P1, R1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ tool: "Bash" }, { exit: 1 }]);
    const t = h.send("p");
    scriptedSdk.gates.arm("build.mcp");
    await h.settle();
    // The first CLI went; the retry's build is under way.
    expect(scriptedSdk.gates.isWaiting("build.mcp")).toBe(true);
    expect(await h.stop(OWNER)).toBe(false);
    expect(h.stops[0].outcome).toBe("still-running");
    scriptedSdk.gates.release("build.mcp");
    await h.settle();
    expect(resolvedWith(t)).toBe(replyTo("p"));
    expect(t.replyContext.stopped).toBeUndefined();
    await expectHealthy(h);
  });

  it("on the R1 retry's own CLI: the retry ends stopped, never a third run; stopped, not \"not run\" [P2, R1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ tool: "Bash" }, { exit: 1 }], [{ tool: "Bash" }, { hang: true }]);
    const t = h.send("p");
    await h.settle();
    expect(scriptedSdk.queries).toHaveLength(2);
    scriptedSdk.gates.arm("sdk.interrupt");
    const stopped = h.stop(OWNER);
    await h.settle();
    scriptedSdk.current(OWNER)!.crash(1);
    await h.settle();
    expect(await stopped).toBe(true);
    expect(resolvedWith(t)).toBe("NO_REPLY");
    expect(t.replyContext.stopped).toBe(true);
    expect(t.replyContext.notRun).toBeUndefined();
    expect(scriptedSdk.queries).toHaveLength(2);
    expect(checkTrace(h)).toEqual([]);
    scriptedSdk.gates.release("sdk.interrupt");
    await expectHealthy(h);
  });

  for (const web of [false, true]) {
    it(`a ${web ? "web" : "chat"} steer the CLI folded into the stopped turn: merged into it, as into any turn Stop reached; not run again [P2, R3, ST1]`, async () => {
      const h = createTurnHarness();
      scriptedSdk.script([{ gate: "hold" }, { echo: true }, { tool: "Read" }, { hang: true }]);
      const t = h.send("p", { web, interactive: true });
      await h.settle();
      const s = h.steer("s", { web });
      await h.settle();
      scriptedSdk.gates.release("hold");
      await h.settle();
      expect(s.folded).toBe(true);
      scriptedSdk.gates.arm("sdk.interrupt");
      const stopped = h.stop(OWNER);
      await h.settle();
      scriptedSdk.current(OWNER)!.crash(1);
      await h.settle();
      expect(await stopped).toBe(true);
      expect(resolvedWith(t)).toBe("NO_REPLY");
      expect(resolvedWith(s)).toBe(STEER_MERGED);
      expect(s.replyContext.joinedFailure).toBeUndefined();
      expect(scriptedSdk.queries).toHaveLength(1);
      expect(checkTrace(h)).toEqual([]);
      scriptedSdk.gates.release("sdk.interrupt");
      await expectHealthy(h);
    });
  }

  it("a steer still pending behind the stopped turn runs as a turn of its own on the next CLI, as after any Stop [P2, ST1]", async () => {
    const h = createTurnHarness();
    const { t, stopped } = await stopPending(h);
    const s = h.steer("s");
    await h.settle();
    scriptedSdk.current(OWNER)!.crash(1);
    await h.settle();
    expect(await stopped).toBe(true);
    expectEndedStopped(h, t);
    expect(resolvedWith(s)).toBe(replyTo("s"));
    expect(scriptedSdk.queries.map((q) => q.inputs.map((i) => i.text))).toEqual([["p", "s"], ["s"]]);
    scriptedSdk.gates.release("sdk.interrupt");
    await expectHealthy(h);
  });

  it("a stopped task's turn whose CLI dies while the soft Stop waits: stopped, never retried (I2, through the token) [I2, P2]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ tool: "Bash" }, { hang: true }]);
    const t = h.send("p");
    await h.settle();
    scriptedSdk.gates.arm("sdk.interrupt");
    const stopping = h.manager.stopTurnsForGood(OWNER, 30_000);
    await h.settle();
    scriptedSdk.current(OWNER)!.crash(1);
    await h.settle();
    await vi.advanceTimersByTimeAsync(500);
    await stopping;
    expectEndedStopped(h, t);
    expect(scriptedSdk.queries).toHaveLength(1);
    scriptedSdk.gates.release("sdk.interrupt");
  });

  it("the CLI dying once shutdown began, with a Stop pending: the Stop's ending stands, not shutdown's cut short (as a stopped task's, I2) [P2, X1]", async () => {
    const h = createTurnHarness();
    const { t, stopped } = await stopPending(h);
    h.manager.beginShutdown();
    scriptedSdk.current(OWNER)!.crash(0, "SIGINT");
    await h.settle();
    expect(await stopped).toBe(true);
    expectEndedStopped(h, t);
    expect(t.shutdownInterrupted).toBe(false);
    scriptedSdk.gates.release("sdk.interrupt");
  });

  it("a chat steer folded into the turn, the CLI dying once shutdown began with a Stop pending: the steer follows its turn, merged into it, not cut short [P2, X1, R3]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ gate: "hold" }, { echo: true }, { tool: "Read" }, { hang: true }]);
    const t = h.send("p", { interactive: true });
    await h.settle();
    const s = h.steer("s");
    await h.settle();
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(s.folded).toBe(true);
    scriptedSdk.gates.arm("sdk.interrupt");
    const stopped = h.stop(OWNER);
    await h.settle();
    h.manager.beginShutdown();
    scriptedSdk.current(OWNER)!.crash(0, "SIGINT");
    await h.settle();
    expect(await stopped).toBe(true);
    expectEndedStopped(h, t);
    expect(resolvedWith(s)).toBe(STEER_MERGED);
    expect(s.shutdownInterrupted).toBe(false);
    expect(scriptedSdk.queries).toHaveLength(1);
    scriptedSdk.gates.release("sdk.interrupt");
  });

  // Two Stops overlap on one attempt: one Stop's answer says nothing of the other's.
  /** A turn running a tool (nothing shipped), with two Stops whose interrupts are held at `sdk.interrupt`. */
  async function twoStopsPending(h: Harness): Promise<{ t: Handle; first: Promise<boolean>; second: Promise<boolean> }> {
    scriptedSdk.script([{ tool: "Bash" }, { gate: "hold" }, { tool: "Read" }, { hang: true }]);
    const t = h.send("p");
    await h.settle();
    scriptedSdk.gates.arm("sdk.interrupt");
    const first = h.stop(OWNER);
    await h.settle();
    const second = h.stop(OWNER);
    await h.settle();
    expect(scriptedSdk.current(OWNER)!.interrupts).toHaveLength(2);
    return { t, first, second };
  }

  for (const firstAnswer of ["reject", "keeps"] as const) {
    it(`two Stops in flight, the first answered (${firstAnswer === "reject" ? "refused" : "its receipt lists the message"}), the CLI dying before the second's answer, its rejection reaching Stop before the stream's error: the second says stopped, and the turn ends stopped, never retried [P2, R1]`, async () => {
      const h = createTurnHarness();
      scriptedSdk.cleanupAtCrash = true;
      const { t, first, second } = await twoStopsPending(h);
      const q = scriptedSdk.current(OWNER)!;
      scriptedSdk.answerOneInterrupt(firstAnswer);
      await h.settle();
      expect(await first).toBe(false);
      expect(h.stops[0].outcome).toBe("still-running");
      scriptedSdk.gates.arm("sdk.read");
      scriptedSdk.gates.release("hold");
      await h.settle();
      q.crash(1);
      await h.settle();
      expect(await second).toBe(true);
      expect(t.outcome).toBeUndefined();
      scriptedSdk.gates.release("sdk.read");
      await h.settle();
      expectEndedStopped(h, t);
      expect(t.shipped).toEqual([]);
      scriptedSdk.gates.release("sdk.interrupt");
      await expectHealthy(h);
    });
  }

  for (const firstAnswer of ["reject", "keeps", "receipt-only"] as const) {
    it(`two Stops in flight while a block is delivered, the first answered (${firstAnswer}), the CLI dying before the second's answer: the second says stopped, and the turn ends stopped with what it delivered [P2, R1]`, async () => {
      const h = createTurnHarness();
      scriptedSdk.gates.arm("sink.block");
      scriptedSdk.script([{ text: "q1" }, { hang: true }]);
      const t = h.send("p");
      await h.settle();
      expect(scriptedSdk.gates.isWaiting("sink.block")).toBe(true);
      scriptedSdk.gates.arm("sdk.interrupt");
      const first = h.stop(OWNER);
      await h.settle();
      const second = h.stop(OWNER);
      await h.settle();
      scriptedSdk.answerOneInterrupt(firstAnswer);
      await h.settle();
      const firstSaid = await first;
      scriptedSdk.current(OWNER)!.crash(1);
      await h.settle();
      expect(await second).toBe(true);
      scriptedSdk.gates.release("sink.block");
      await h.settle();
      expectEndedStopped(h, t);
      expect(t.delivered).toEqual(["q1"]);
      // A refusal, or a receipt listing it, kept the message running; an empty receipt said it stopped.
      expect(firstSaid).toBe(firstAnswer === "receipt-only");
      scriptedSdk.gates.release("sdk.interrupt");
      await expectHealthy(h);
    });
  }

  it("two Stops in flight at the death, the stream's error read first: the turn ends stopped, and both Stops say stopped, the first's refusal coming after it [P2, R1]", async () => {
    const h = createTurnHarness();
    const { t, first, second } = await twoStopsPending(h);
    scriptedSdk.gates.release("hold");
    await h.settle();
    scriptedSdk.gates.arm("sdk.cleanup");
    scriptedSdk.current(OWNER)!.crash(1);
    await h.settle();
    expectEndedStopped(h, t);
    // A refusal the CLI wrote before it died, read after the death: the attempt already ended stopped.
    scriptedSdk.interruptAnswers.push("reject");
    scriptedSdk.gates.release("sdk.cleanup");
    await h.settle();
    expect([await first, await second]).toEqual([true, true]);
    expect(h.stops.map((s) => s.outcome)).toEqual(["stopped", "stopped"]);
    scriptedSdk.gates.release("sdk.interrupt");
    await expectHealthy(h);
  });

  it("two Stops in flight, the first refused, the turn's result arriving while the second waits: one Stop's refusal does not clear the other's slot, so the turn ends marked stopped and the second says stopped [P1, P2]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ tool: "Bash" }, { gate: "hold" }, { text: "done" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    scriptedSdk.gates.arm("sdk.interrupt");
    const first = h.stop(OWNER);
    await h.settle();
    const second = h.stop(OWNER);
    await h.settle();
    scriptedSdk.answerOneInterrupt("reject");
    await h.settle();
    expect(await first).toBe(false);
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(t.replyContext.stopped).toBe(true);
    scriptedSdk.gates.release("sdk.interrupt");
    await h.settle();
    expect(await second).toBe(true);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });

  it("two Stops, the first's interrupt refused while the second's cancel is still out (no interrupt of its own yet): the first's slot clears, so the turn that then runs to its result is not marked stopped [P1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ tool: "Bash" }, { gate: "hold" }, { text: "done" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    scriptedSdk.gates.arm("sdk.interrupt");
    const first = h.stop(OWNER);
    await h.settle();
    scriptedSdk.gates.arm("sdk.cancel");
    const second = h.stop(OWNER);
    await h.settle();
    expect(scriptedSdk.current(OWNER)!.interrupts).toHaveLength(1);
    scriptedSdk.answerOneInterrupt("reject");
    await h.settle();
    expect(await first).toBe(false);
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(resolvedWith(t)).toBe("done");
    expect(t.replyContext.stopped).toBeUndefined();
    scriptedSdk.gates.release("sdk.cancel");
    await h.settle();
    expect(await second).toBe(false);
    expect(h.stops.map((x) => x.outcome)).toEqual(["still-running", "nothing-running"]);
    expect(checkTrace(h)).toEqual([]);
    scriptedSdk.gates.release("sdk.interrupt");
    await expectHealthy(h);
  });

  it("a Stop that throws before it answers (the SDK's interrupt throwing as it is called) leaves nothing pending: a crash after it is retried as any session error is [P2, R1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ tool: "Bash" }, { gate: "hold" }, { hang: true }], [{ text: "again" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    const q = scriptedSdk.current(OWNER)!;
    Object.defineProperty(q, "interrupt", { value: () => { throw new Error("interrupt threw"); } });
    await expect(h.stop(OWNER)).rejects.toThrow("interrupt threw");
    scriptedSdk.gates.release("hold");
    await h.settle();
    q.crash(1);
    await h.settle();
    expect(resolvedWith(t)).toBe("again");
    expect(t.replyContext.stopped).toBeUndefined();
    expect(scriptedSdk.queries).toHaveLength(2);
    await expectHealthy(h);
  });

  it("two Stops, both answered that the CLI keeps the message, then the CLI dies: nothing pending, so the death is retried as any session error is [P2, R1]", async () => {
    const h = createTurnHarness();
    const { t, first, second } = await twoStopsPending(h);
    scriptedSdk.script([{ text: "again" }, { result: "success" }]);
    scriptedSdk.answerOneInterrupt("reject");
    scriptedSdk.answerOneInterrupt("keeps");
    await h.settle();
    expect([await first, await second]).toEqual([false, false]);
    scriptedSdk.gates.release("hold");
    await h.settle();
    scriptedSdk.current(OWNER)!.crash(1);
    await h.settle();
    expect(resolvedWith(t)).toBe("again");
    expect(scriptedSdk.queries).toHaveLength(2);
    scriptedSdk.gates.release("sdk.interrupt");
    await expectHealthy(h);
  });

  // Each way the SDK fails a control request sent to a child that already exited, before Tomo read its stream's error.
  const WRITE_TO_DEAD: ReadonlyArray<readonly [string, () => Error]> = [
    ["process_gone (killed or exited)", () => Object.assign(new Error("Cannot write to terminated process"), { transportError: "process_gone" })],
    ["process_gone (a write to stdin that threw)", () => Object.assign(new Error("Failed to write to process stdin: EPIPE"), { transportError: "process_gone" })],
    ["process_not_ready (the exit cleared the transport)", () => Object.assign(new Error("ProcessTransport is not ready for writing"), { transportError: "process_not_ready" })],
    ["query_closed (the query already ended)", () => Object.assign(new Error("Query closed before response received"), { transportError: "query_closed" })],
  ];
  it.each(WRITE_TO_DEAD)("Stop pressed after the child exited, the SDK rejecting its interrupt as %s: Stop says stopped, and the turn ends stopped, never retried [P2, R1]", async (_name, err) => {
    const h = createTurnHarness();
    scriptedSdk.script([{ tool: "Bash" }, { hang: true }]);
    const t = h.send("p");
    await h.settle();
    const q = scriptedSdk.current(OWNER)!;
    Object.defineProperty(q, "interrupt", { value: () => Promise.reject(err()) });
    expect(await h.stop(OWNER)).toBe(true);
    q.crash(0, "SIGKILL");
    await h.settle();
    expectEndedStopped(h, t);
    await expectHealthy(h);
  });

  it("the same with the fake's own write to a child that exited (no override): Stop says stopped, and the turn ends stopped [P2, R1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ tool: "Bash" }, { hang: true }]);
    const t = h.send("p");
    await h.settle();
    scriptedSdk.gates.arm("sdk.read");
    scriptedSdk.current(OWNER)!.crash(1);
    await h.settle();
    expect(await h.stop(OWNER)).toBe(true);
    expect(scriptedSdk.current(OWNER)!.lostControls).toBe(0);
    scriptedSdk.gates.release("sdk.read");
    await h.settle();
    expectEndedStopped(h, t);
    await expectHealthy(h);
  });

  it("a turn the CLI started itself, Stop pending on it, then the CLI dies: its unowned-turn target is told it ended stopped (StopOutlivedError), not that it failed [P2]", async () => {
    const h = createTurnHarness({ unowned: true });
    h.send("warm");
    await h.settle();
    scriptedSdk.current(OWNER)!.cliTurn([{ text: "early" }, { hang: true }]);
    await h.settle();
    scriptedSdk.gates.arm("sdk.interrupt");
    const stopped = h.stop(OWNER);
    await h.settle();
    scriptedSdk.current(OWNER)!.crash(1);
    await h.settle();
    expect(await stopped).toBe(true);
    const report = h.unowned[0]!;
    expect(report.shipped).toEqual(["early"]);
    expect(report.outcome?.kind).toBe("rejected");
    expect(report.outcome?.kind === "rejected" && report.outcome.error).toBeInstanceOf(StopOutlivedError);
    scriptedSdk.gates.release("sdk.interrupt");
    await expectHealthy(h);
  });

  it("a stream error that is not the CLI's death (the SDK's error result in place of it), with a Stop pending: the turn fails with it, not stopped, and Stop says nothing is left [P2]", async () => {
    const h = createTurnHarness();
    const { t, stopped } = await stopPending(h, [{ tool: "Bash" }, { gate: "hold" }, { throws: "Claude Code returned an error result: boom" }]);
    scriptedSdk.gates.release("hold");
    await h.settle();
    expect(await stopped).toBe(false);
    expect(rejectedWith(t).message).toMatch(/returned an error result/);
    expect(t.replyContext.stopped).toBeUndefined();
    scriptedSdk.gates.release("sdk.interrupt");
    await expectHealthy(h);
  });
});

describe("results the SDK leaves unstamped", () => {
  it("Stop while an unstamped result is being settled answers false and sends no interrupt; the turn resolves as finished [P1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ text: "u1" }, { result: "success", uuids: "none" }]);
    scriptedSdk.gates.arm("sdk.contextUsage");
    const t = h.send("p");
    await h.settle();
    expect(scriptedSdk.gates.isWaiting("sdk.contextUsage")).toBe(true);
    expect(await h.stop(OWNER)).toBe(false);
    expect(scriptedSdk.queries[0].interrupts).toEqual([]);
    scriptedSdk.gates.release("sdk.contextUsage");
    await h.settle();
    expect(resolvedWith(t)).toBe("u1");
    expect(t.replyContext.stopped).toBeUndefined();
    await expectHealthy(h);
  });

  it("Stop while an unstamped result waits behind a block still being delivered answers false and sends no interrupt [P1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ text: "u1" }, { result: "success", uuids: "none" }]);
    scriptedSdk.gates.arm("sink.block");
    const t = h.send("p");
    await h.settle();
    expect(scriptedSdk.gates.isWaiting("sink.block")).toBe(true);
    expect(await h.stop(OWNER)).toBe(false);
    expect(scriptedSdk.queries[0].interrupts).toEqual([]);
    scriptedSdk.gates.release("sink.block");
    await h.settle();
    expect(resolvedWith(t)).toBe("u1");
    expect(t.replyContext.stopped).toBeUndefined();
    await expectHealthy(h);
  });

  it("a zeroed error result (a crashed worker's: no uuids, no turns) ends the turn as failed, not retried [R2, A1]", async () => {
    const h = createTurnHarness();
    scriptedSdk.script([{ result: "error_during_execution", zeroed: true }]);
    const t = h.send("p");
    await h.settle();
    expect(rejectedWith(t)).toBeInstanceOf(SdkResultError);
    expect(scriptedSdk.queries).toHaveLength(1);
    await expectHealthy(h);
  });

  it("a turn the CLI starts on its own, with no unowned request to claim it, delivers its block to no request [B2, A1]", async () => {
    const h = createTurnHarness();
    h.send("warm");
    await h.settle();
    scriptedSdk.current(OWNER)!.cliTurn([{ text: "report" }, { result: "success", uuids: "none" }]);
    await h.settle();
    expect(h.handles.flatMap((t) => t.shipped)).toEqual([replyTo("warm")]);
    expect(checkTrace(h)).toEqual([]);
    await expectHealthy(h);
  });
});
