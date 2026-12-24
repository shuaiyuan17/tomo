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
const { STEER_MERGED } = await import("../src/agent/sdk-result.js");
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
function takenAgain(text: string, end: "result" | "exit"): void {
  const q = scriptedSdk.queries[0]!;
  q.inputs.push({ uuid: `again-${text}`, text, steered: false, turn: 99 });
  q.turns.push({ n: 99, inputs: [`again-${text}`], echoed: [], unechoed: [], errors: [], end });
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
      h.stops.push({ key: OWNER, ok: true, target: "T3", beforePull: false, queued: false, afterResult: false, interruptedTurn: p1Turn, cli: 0 });
    }, "stop-hit-other:T3"],
    ["a Stop that took a queued prompt back and still sent an interrupt", (h) => {
      h.handles[2]!.replyContext.stopped = true;
      h.stops.push({ key: OWNER, ok: true, target: "T3", beforePull: true, queued: true, afterResult: false, interruptedTurn: 0, cli: 0 });
    }, "stop-withdrawn-interrupt:T3"],
    ["a result's stats published twice", (h) => { h.stats.push({ ...h.stats.at(-1)! }); }, "stats-repeated:dm:owner"],
    ["a turn that failed with a signal, nothing shipped", (h) => {
      h.handles[2]!.shipped = [];
      h.handles[2]!.outcome = { kind: "rejected", error: new Error("Claude Code process terminated by signal SIGKILL") };
    }, "F6:signal-not-retried:T3"],
  ];

  for (const [name, mutate, code] of cases) {
    it(`${name}: ${code}`, async () => {
      const h = await trace();
      mutate(h);
      expect(checkTrace(h)).toContain(code);
    });
  }

  it("a finding's code is given only for its exact shape: a steer taken twice another way gets the generic code", async () => {
    const h = await trace();
    // s1 was folded into p1's turn, which ended cleanly: not F2's shape.
    takenAgain("s1", "exit");
    expect(checkTrace(h).filter((c) => c.includes("T2"))).toEqual(["steer-rerun:T2"]);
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
