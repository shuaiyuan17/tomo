import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";

/**
 * The turn path's failure, retry, stop, rewind, replace and shutdown branches
 * (LiveSessionManager.runWithRetry / dispatchTurnOnce, LiveSession), each run
 * deterministically on the real manager and session over the scripted SDK.
 * Every test names the invariant it holds (docs/turn-dispatch-invariants.md).
 */

vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());
vi.mock("../src/config.js", async () => (await import("./helpers/scripted-sdk.js")).turnConfigModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/scripted-sdk.js")).turnLoggerModuleMock());
vi.mock("../src/agent/sdk-options.js", async () => (await import("./helpers/scripted-sdk.js")).turnSdkOptionsModuleMock());

const { scriptedSdk, replyTo } = await import("./helpers/scripted-sdk.js");
const {
  createTurnHarness, useTurnClock, trackUnhandledRejections, expectNoneLost, expectDeliveredAtMostOnce, expectRepliesOwned,
  expectSessionUsable, expectSerialisedPerKey, expectNoTimersLeft, OWNER,
} = await import("./helpers/turn-harness.js");
const { SdkResultError, TurnInterruptedError, SteerDeclinedError, STEER_MERGED, EMPTY_REPLY, EXECUTION_ERROR_RESPONSE, QUERY_TIMEOUT_ERROR_PREFIX } = await import("../src/agent/sdk-result.js");
const { SHUTDOWN_NOT_PROCESSED } = await import("../src/agent/block-transcript.js");
const { getCompactTriggerPath } = await import("../src/lcm/compact.js");
const { config } = await import("../src/config.js");

type Harness = ReturnType<typeof createTurnHarness>;
type Handle = ReturnType<Harness["send"]>;

let rejections: ReturnType<typeof trackUnhandledRejections>;
beforeEach(() => {
  scriptedSdk.reset();
  useTurnClock();
  rejections = trackUnhandledRejections();
});
afterEach(() => {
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
      expect(h.links.get(OWNER)).toBe(scriptedSdk.sessionIdFor(OWNER));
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
    scriptedSdk.script(
      [{ result: "error_during_execution", numTurns: 0, errors: ["No conversation found with session ID: gone-id"] }],
      [{ text: "h1" }, { result: "success" }],
    );
    const t = h.send("p");
    await h.settle();
    expect(resolvedWith(t)).toBe("h1");
    expect(scriptedSdk.queries).toHaveLength(2);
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
    const h = createTurnHarness({ timeoutMs: 60_000 });
    scriptedSdk.gates.arm("sink.block");
    scriptedSdk.script([{ text: "j1" }, { result: "success" }]);
    const t = h.send("p");
    await h.settle();
    await vi.advanceTimersByTimeAsync(59_000);
    expect(t.outcome).toBeUndefined();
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
