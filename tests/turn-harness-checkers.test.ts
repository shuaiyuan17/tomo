import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The turn harness's invariant checkers (`checkTrace`, tests/helpers/
 * turn-harness.ts) can fail: a clean recorded trace passes, and each
 * hand-edited bad trace is rejected with the code that names what is wrong.
 * A checker that cannot fail would let every test that leans on it pass
 * whatever the code does.
 */

vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());
vi.mock("../src/config.js", async () => (await import("./helpers/scripted-sdk.js")).turnConfigModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/scripted-sdk.js")).turnLoggerModuleMock());
vi.mock("../src/agent/sdk-options.js", async () => (await import("./helpers/scripted-sdk.js")).turnSdkOptionsModuleMock());

const { scriptedSdk } = await import("./helpers/scripted-sdk.js");
const {
  createTurnHarness, useTurnClock, freshSessionsDir, checkTrace, expectDeliveredAtMostOnce, expectRepliesOwned, expectNoneLost,
  expectSerialisedPerKey, OWNER,
} = await import("./helpers/turn-harness.js");
const { STEER_MERGED, TurnInterruptedError } = await import("../src/agent/sdk-result.js");
const { SHUTDOWN_NOT_PROCESSED } = await import("../src/agent/block-transcript.js");
type Harness = ReturnType<typeof createTurnHarness>;

let dropSessionsDir: () => void;
beforeEach(() => { scriptedSdk.reset(); useTurnClock(); dropSessionsDir = freshSessionsDir(); });
afterEach(() => { vi.useRealTimers(); dropSessionsDir(); });

/** A clean trace: p1 ships a1, a steer s1 is merged at a tool boundary, p1 ships a2; then p2 runs. */
async function trace(): Promise<Harness> {
  const h = createTurnHarness();
  scriptedSdk.script([{ text: "a1" }, { gate: "g" }, { tool: "Bash" }, { echo: true }, { toolResult: "ok" }, { text: "a2" }, { result: "success" }]);
  h.send("p1");
  await h.settle();
  h.steer("s1");
  await h.settle();
  scriptedSdk.gates.release("g");
  await h.settle();
  h.send("p2");
  await h.settle();
  return h;
}

/** A CLI turn taking `text` again, after the trace, ending as `end`. */
function takenAgain(text: string, end: "result" | "exit", n = 99): void {
  const q = scriptedSdk.queries[0]!;
  q.inputs.push({ uuid: `again-${text}`, text, steered: false, turn: n });
  q.turns.push({ n, inputs: [`again-${text}`], selfStarted: false, echoed: [], unechoed: [], errors: [], end });
}

describe("the clean trace", () => {
  it("passes every checker", async () => {
    const h = await trace();
    expect(h.handles.map((t) => [t.prompt, t.outcome])).toEqual([
      ["p1", { kind: "resolved", value: "a1\na2" }],
      ["s1", { kind: "resolved", value: STEER_MERGED }],
      ["p2", { kind: "resolved", value: "re:p2" }],
    ]);
    expect(checkTrace(h)).toEqual([]);
    expectDeliveredAtMostOnce(h);
    expectRepliesOwned(h);
    expectNoneLost(h);
    expectSerialisedPerKey(h);
  });
});

describe("each bad trace is rejected", () => {
  const cases: Array<[string, (h: Harness) => void, string]> = [
    ["a request handed one block twice", (h) => { h.handles[0]!.shipped.push("a1"); }, "twice:T1"],
    ["a block that reached two requests", (h) => { h.handles[2]!.shipped.push("a1"); }, "two-owners:a1"],
    ["a request's blocks moved (not copied) to another", (h) => { h.handles[2]!.shipped = [...h.handles[0]!.shipped]; h.handles[0]!.shipped = []; }, "foreign-block:T3:a1"],
    ["a block delivered after its request settled", (h) => { h.handles[2]!.lateBlocks.push("re:p2"); }, "late-block:T3:re:p2"],
    ["an accepted message never answered", (h) => { delete h.handles[2]!.outcome; }, "pending:T3"],
    ["a default reply resolved on the wrong request", (h) => { h.handles[0]!.outcome = { kind: "resolved", value: "re:p2" }; }, "foreign-reply:T1"],
    ["a scripted reply resolved on the wrong request", (h) => { h.handles[2]!.outcome = { kind: "resolved", value: "a1\na2" }; }, "foreign-reply:T3"],
    // A turn the CLI started itself (a background task's report): what it says before any message of ours is folded in is no request's (F9).
    ["a block a turn the CLI started itself said, handed to a request", (h) => {
      scriptedSdk.blocks.push({ text: "report", query: 0, turn: 99 });
      h.handles[2]!.shipped.push("report");
    }, "foreign-block:T3:report"],
    ["a request resolving with what a turn the CLI started itself said", (h) => {
      scriptedSdk.blocks.push({ text: "report", query: 0, turn: 99 });
      h.handles[2]!.outcome = { kind: "resolved", value: "report" };
    }, "foreign-reply:T3"],
    ["an unowned-turn target handed a request's block", (h) => { h.unowned.push({ id: "U1", key: OWNER, shipped: ["a1"] }); }, "foreign-block:U1:a1"],
    ["an unowned-turn target resolving with a request's reply", (h) => {
      h.unowned.push({ id: "U1", key: OWNER, shipped: [], outcome: { kind: "resolved", value: "a1\na2" } });
    }, "foreign-reply:U1"],
    ["a plain send resolved merged", (h) => { h.handles[2]!.outcome = { kind: "resolved", value: STEER_MERGED }; }, "merged-not-steer:T3"],
    ["a steer resolved merged that no CLI turn took", (h) => { h.handles[1]!.prompt = "never-sent"; }, "merged-untaken:T2"],
    ["two turns at once on one key", () => { scriptedSdk.maxConcurrentTurnsPerKey = 2; }, "concurrent-turns"],
    ["plain turns that reached the CLI out of order", () => { scriptedSdk.queries[0]!.inputs.reverse(); }, "order:T1:T3"],
    ["a plain send taken again after a turn that ended cleanly", () => { takenAgain("p2", "result"); }, "rerun:T3"],
    ["a steer taken again by a turn of its own after one it owned ended cleanly", (h) => {
      // Make s1 the owner of a clean turn first, then take it again.
      takenAgain("s1", "result");
      h.handles[1]!.replyContext = { ...h.handles[1]!.replyContext, channel: "web" };
    }, "steer-rerun:T2"],
    ["a turn reported cut short by shutdown before its prompt was taken", (h) => {
      h.handles[2]!.shutdownInterrupted = true;
      h.handles[2]!.promptHandedOff = 0;
    }, "cut-short-untaken:T3"],
    ["a turn refused by shutdown after a CLI took its prompt", (h) => {
      h.handles[2]!.outcome = { kind: "resolved", value: SHUTDOWN_NOT_PROCESSED };
    }, "refused-taken:T3"],
    ["a turn Stop landed on that resolved unstopped", (h) => {
      h.stops.push({ key: OWNER, ok: true, target: "T3", beforePull: false, queued: false, afterResult: false, cli: 0 });
    }, "stop-unmarked:T3"],
    ["a turn stopped before the CLI took its prompt that resolved unstopped", (h) => {
      h.stops.push({ key: OWNER, ok: true, target: "T3", beforePull: true, queued: false, afterResult: false, cli: 0 });
    }, "stop-unmarked:T3"],
    ["a turn stopped before the CLI took its prompt that a CLI then ran to its end", (h) => {
      h.handles[2]!.replyContext.stopped = true;
      h.stops.push({ key: OWNER, ok: true, target: "T3", beforePull: true, queued: false, afterResult: false, cli: 0 });
    }, "stop-ran:T3"],
    ["a Stop pressed after the turn's result that answered true", (h) => {
      h.stops.push({ key: OWNER, ok: true, target: "T3", beforePull: false, queued: false, afterResult: true, cli: 0 });
    }, "stop-after-result:T3"],
    ["a Stop whose interrupt ended another request's CLI turn", (h) => {
      const p1Turn = scriptedSdk.queries[0]!.turns[0]!.n;
      scriptedSdk.queries[0]!.interruptsEnded[0] = p1Turn;
      h.stops.push({ key: OWNER, ok: true, target: "T3", beforePull: false, queued: false, afterResult: false, interruptedTurn: p1Turn, interruptIndex: 0, cli: 0 });
    }, "stop-hit-other:T3"],
    ["a Stop whose interrupt, sent while its target's own turn ran, ended another turn once that one finished on its own (F17)", (h) => {
      const [p1Turn, p2Turn] = scriptedSdk.queries[0]!.turns.map((turn) => turn.n);
      scriptedSdk.queries[0]!.interruptsEnded[0] = p1Turn!;
      h.stops.push({ key: OWNER, ok: true, target: "T3", beforePull: false, queued: false, afterResult: false, interruptedTurn: p2Turn, interruptIndex: 0, cli: 0 });
    }, "F17:stray-interrupt:T3"],
    ["a Stop that took a queued prompt back and still sent an interrupt", (h) => {
      h.handles[2]!.replyContext.stopped = true;
      h.stops.push({ key: OWNER, ok: true, target: "T3", beforePull: true, queued: true, afterResult: false, interruptedTurn: 0, cli: 0 });
    }, "stop-withdrawn-interrupt:T3"],
    ["a turn Stop ended as not run that a CLI ran", (h) => {
      h.handles[2]!.replyContext.stopped = true;
      h.handles[2]!.replyContext.notRun = true;
      h.stops.push({ key: OWNER, ok: true, target: "T3", beforePull: false, queued: false, afterResult: false, cancelAsked: true, cli: 0 });
    }, "notrun-ran:T3"],
    ["a request marked not run, with no Stop of its own recorded, that a CLI took (as when an R1 retry's prompt is taken back after the first attempt ran)", (h) => {
      h.handles[0]!.replyContext.stopped = true;
      h.handles[0]!.replyContext.notRun = true;
    }, "notrun-ran:T1"],
    ["a message whose Stop the CLI never answered, its query ending under it, run on a later CLI", (h) => {
      // Recorded as sent to a CLI before the one that ran T3.
      h.stops.push({ key: OWNER, ok: true, target: "T3", beforePull: false, queued: false, afterResult: false, lost: true, cli: -1 });
    }, "stop-rerun:T3"],
    ["a turn marked stopped with no Stop on it", (h) => { h.handles[2]!.replyContext.stopped = true; }, "stop-marked-unanswered:T3"],
    ["a turn marked stopped whose only Stop said the CLI kept it", (h) => {
      h.handles[2]!.replyContext.stopped = true;
      h.stops.push({ key: OWNER, outcome: "still-running", ok: false, target: "T3", beforePull: false, queued: false, afterResult: false, cli: 0 });
    }, "stop-marked-unanswered:T3"],
    ["a turn marked stopped whose Stop found nothing running", (h) => {
      h.handles[2]!.replyContext.stopped = true;
      h.stops.push({ key: OWNER, outcome: "nothing-running", ok: false, target: "T3", beforePull: false, queued: false, afterResult: false, cli: 0 });
    }, "stop-marked-unanswered:T3"],
    ["a turn a Stop said it stopped, failed with an ordinary error", (h) => {
      h.handles[2]!.outcome = { kind: "rejected", error: new Error("Claude Code process exited with code 1") };
      h.stops.push({ key: OWNER, outcome: "stopped", ok: true, target: "T3", beforePull: false, queued: false, afterResult: false, cli: 0 });
    }, "stop-said-failed:T3"],
    ["a result's stats published twice", (h) => { h.stats.push({ ...h.stats.at(-1)! }); }, "stats-repeated:dm:owner"],
    ["a turn that failed with a signal, nothing shipped", (h) => {
      h.handles[2]!.shipped = [];
      h.handles[2]!.outcome = { kind: "rejected", error: new Error("Claude Code process terminated by signal SIGKILL") };
    }, "unretried:T3"],
  ];

  for (const [name, mutate, code] of cases) {
    it(`${name}: ${code}`, async () => {
      const h = await trace();
      mutate(h);
      expect(checkTrace(h)).toContain(code);
    });
  }

  it("a Stop's interrupt is judged by the turn it ended when answered, not the one running when it was sent", async () => {
    const h = await trace();
    const p1Turn = scriptedSdk.queries[0]!.turns[0]!.n;
    h.stops.push({ key: OWNER, ok: true, target: "T3", beforePull: false, queued: false, afterResult: false, interruptedTurn: p1Turn, interruptIndex: 0, cli: 0 });
    scriptedSdk.queries[0]!.interruptsEnded[0] = 0;
    expect(checkTrace(h).filter((c) => c.startsWith("stop-hit-other") || c.startsWith("F17"))).toEqual([]);
  });

  it("a turn marked stopped passes when a Stop on it said stopped, one is still unanswered, or a task's stop-for-good marked its key; any other marked turn is named, the F15 shape too", async () => {
    const marked = async (stop?: Partial<Harness["stops"][number]>, forGood = false) => {
      const h = await trace();
      h.handles[2]!.replyContext.stopped = true;
      if (stop) h.stops.push({ key: OWNER, target: "T3", beforePull: false, queued: false, afterResult: false, cli: 0, ...stop });
      if (forGood) h.stoppedForGood.add(OWNER);
      return checkTrace(h).filter((c) => c.includes("marked"));
    };
    expect(await marked({ outcome: "stopped", ok: true })).toEqual([]);
    // Not run because the CLI dropped its message, its Stop having answered still-running (P1): no violation.
    const dropped = await (async () => {
      const h = await trace();
      h.handles[2]!.replyContext.stopped = true;
      h.handles[2]!.replyContext.notRun = true;
      h.stops.push({ key: OWNER, outcome: "still-running", ok: false, target: "T3", beforePull: false, queued: false, afterResult: false, cli: 0 });
      const before = checkTrace(h).filter((c) => c.includes("marked"));
      scriptedSdk.inputsOn(OWNER).find((i) => i.text === "p2")!.cancelled = true;
      return [before, checkTrace(h).filter((c) => c.includes("marked"))];
    })();
    expect(dropped).toEqual([["stop-marked-unanswered:T3"], []]);
    expect(await marked({})).toEqual([]);
    expect(await marked(undefined, true)).toEqual([]);
    // The result arrived while the interrupt was held, then the CLI refused it (F15's shape): no exemption, as Stop says stopped there.
    expect(await marked({ outcome: "still-running", ok: false, interruptedTurn: 0, resultBeforeAnswer: true })).toEqual(["stop-marked-unanswered:T3"]);
    // Refused with no result between, or with no interrupt sent (the cancel kept it).
    expect(await marked({ outcome: "still-running", ok: false, interruptedTurn: 0 })).toEqual(["stop-marked-unanswered:T3"]);
    expect(await marked({ outcome: "still-running", ok: false, resultBeforeAnswer: true })).toEqual(["stop-marked-unanswered:T3"]);
    expect(await marked({ outcome: "nothing-running", ok: false, interruptedTurn: 0, resultBeforeAnswer: true })).toEqual(["stop-marked-unanswered:T3"]);
  });

  it("what a turn the CLI started itself says after a message of ours was folded into it is that message's, and before, the unowned target's", async () => {
    const h = await trace();
    const p2 = scriptedSdk.inputsOn(OWNER).find((i) => i.text === "p2")!.uuid;
    scriptedSdk.blocks.push({ text: "report", query: 0, turn: 99 }, { text: "answer", query: 0, turn: 99, owner: p2 });
    h.unowned.push({ id: "U1", key: OWNER, shipped: ["report"], outcome: { kind: "resolved", value: "report" } });
    h.handles[2]!.shipped.push("answer");
    expect(checkTrace(h)).toEqual([]);
  });

  // In the clean trace the CLI wrote s1 down (its queued_command line) at the
  // frame after the echo; these end p1's turn by a session error instead.
  it("a steer folded into a turn a session error ended, which was not run again, may run once on its own", async () => {
    const h = await trace();
    scriptedSdk.queries[0]!.turns[0]!.end = "exit";
    takenAgain("s1", "result");
    expect(checkTrace(h).filter((c) => c.includes("T2"))).toEqual([]);
  });

  it("…but not when that turn was retried on a conversation holding it: then it is a re-run", async () => {
    const h = await trace();
    scriptedSdk.queries[0]!.turns[0]!.end = "exit";
    takenAgain("p1", "result", 98);
    takenAgain("s1", "result");
    expect(checkTrace(h).filter((c) => c.includes("T2"))).toEqual(["steer-rerun:T2"]);
  });

  it("a steer resolved merged into a turn that died, with no retry to merge into, is lost", async () => {
    const h = await trace();
    scriptedSdk.queries[0]!.turns[0]!.end = "exit";
    expect(checkTrace(h).filter((c) => c.includes("T2"))).toEqual(["merged-lost:T2"]);
  });

  it("a chat steer folded into a turn that died, failed with that death and never run again, is unanswered", async () => {
    const h = await trace();
    scriptedSdk.queries[0]!.turns[0]!.end = "exit";
    h.handles[1]!.outcome = { kind: "rejected", error: new Error("Claude Code process exited with code 1") };
    expect(checkTrace(h).filter((c) => c.includes("T2"))).toEqual(["folded-unanswered:T2"]);
  });

  it("a turn a Stop said it stopped may fail only with one of Tomo's own closes", async () => {
    const said = async (error: Error, flag?: "rewound" | "shutdownInterrupted") => {
      const h = await trace();
      h.handles[2]!.outcome = { kind: "rejected", error };
      if (flag) h.handles[2]![flag] = true;
      h.stops.push({ key: OWNER, outcome: "stopped", ok: true, target: "T3", beforePull: false, queued: false, afterResult: false, cli: 0 });
      return checkTrace(h).filter((c) => c.startsWith("stop-said-failed"));
    };
    expect(await said(new TurnInterruptedError("Turn stopped by the owner."))).toEqual([]);
    expect(await said(new Error("x"), "rewound")).toEqual([]);
    expect(await said(new Error("x"), "shutdownInterrupted")).toEqual([]);
    expect(await said(new Error("Query timed out"))).toEqual(["stop-said-failed:T3"]);
  });

  it("the expect* wrappers fail on the codes they cover", async () => {
    const h = await trace();
    h.handles[2]!.shipped.push("a1");
    expect(() => expectDeliveredAtMostOnce(h)).toThrow();
    h.handles[2]!.shipped.pop();
    h.handles[2]!.outcome = { kind: "resolved", value: "a1\na2" };
    expect(() => expectRepliesOwned(h)).toThrow();
    delete h.handles[2]!.outcome;
    expect(() => expectNoneLost(h)).toThrow();
    scriptedSdk.maxConcurrentTurnsPerKey = 2;
    expect(() => expectSerialisedPerKey(h)).toThrow();
  });
});

describe("the retry note (R1, Q2 decided): a retry after a session error carries it exactly when the dead turn started a tool call", () => {
  /** p1's first CLI turn runs `steps` then dies; the retry answers. */
  async function retried(steps: import("./helpers/scripted-sdk.js").ScriptStep[]): Promise<Harness> {
    const h = createTurnHarness();
    scriptedSdk.script([...steps, { exit: 1 }]);
    h.send("p1");
    await h.settle();
    expect(h.handles[0]!.outcome).toEqual({ kind: "resolved", value: "re:p1" });
    return h;
  }
  const retryInput = () => scriptedSdk.inputsOn(OWNER).filter((i) => i.text === "p1")[1]!;

  it("passes with the note, and is named retry-unnoted without it", async () => {
    const h = await retried([{ tool: "Bash", id: "t1" }, { toolResult: "ok", id: "t1" }, { tool: "Read", id: "t2" }]);
    expect(retryInput().note).toBeDefined();
    expect(checkTrace(h)).toEqual([]);
    delete retryInput().note;
    expect(checkTrace(h)).toEqual(["retry-unnoted:T1"]);
  });

  it("passes with no note when no tool call was started, and is named retry-noted-idle with one", async () => {
    const h = await retried([{ thinking: "t" }]);
    expect(checkTrace(h)).toEqual([]);
    retryInput().note = '<tomo-event type="retry" ts="x">\n1. Tool "Bash"\n   Input: {}\n   Result seen: it completed.\n</tomo-event>';
    expect(checkTrace(h)).toEqual(["retry-noted-idle:T1"]);
  });

  it("a message's first turn passes with no note, and is named retry-noted-first with one", async () => {
    const h = await retried([{ tool: "Bash", id: "t1" }]);
    expect(checkTrace(h)).toEqual([]);
    const first = scriptedSdk.inputsOn(OWNER).find((i) => i.text === "p1")!;
    first.note = retryInput().note;
    expect(checkTrace(h)).toEqual(["retry-noted-first:T1"]);
  });

  it("is named retry-note-wrong when a call's class, its order, or a call is wrong", async () => {
    const h = await retried([{ tool: "Bash", id: "t1" }, { toolResult: "ok", id: "t1" }, { tool: "Read", id: "t2" }]);
    const note = retryInput().note!;
    const swapped = note.replace("   Result seen: it completed.", "   No result seen.");
    retryInput().note = swapped;
    expect(checkTrace(h)).toEqual(["retry-note-wrong:T1"]);
    retryInput().note = note.replace('1. Tool "Bash"', '1. Tool "Read"').replace('2. Tool "Read"', '2. Tool "Bash"');
    expect(checkTrace(h)).toEqual(["retry-note-wrong:T1"]);
    retryInput().note = note.replace(/\n2\. Tool "Read"\n[^\n]*\n[^\n]*/, "");
    expect(checkTrace(h)).toEqual(["retry-note-wrong:T1"]);
    retryInput().note = note;
    expect(checkTrace(h)).toEqual([]);
  });
});
