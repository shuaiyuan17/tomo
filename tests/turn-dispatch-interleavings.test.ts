import { afterEach, beforeEach, describe, expect, it, vi, type TestContext } from "vitest";

/**
 * A running turn held at seven gates (the CLI's pull of the prompt, four
 * script gates, the first block's delivery, the context read after the
 * result: `GATES` in tests/helpers/interleavings.ts) released in that order,
 * with a set of concurrent actions (steers, a second turn, Stop, the CLI's
 * answer to Stop's interrupt, /rewind, /new, a crash, shutdown, a prompt
 * retirement) placed in every position, on
 * the real manager and session over the scripted SDK. After each schedule
 * the invariants of docs/turn-dispatch-invariants.md are checked
 * (`checkTrace`); a scenario allows only the exact codes of the findings it
 * names, and fails on any other.
 *
 * Three actions make 720 schedules, four 7920: each scenario runs a sample of
 * LIMIT drawn with SEED (TURN_SEED / TURN_LIMIT override them; both are in a
 * failure message). TURN_LIMIT=8000 runs every schedule.
 */

vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());
vi.mock("../src/config.js", async () => (await import("./helpers/scripted-sdk.js")).turnConfigModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/scripted-sdk.js")).turnLoggerModuleMock());
vi.mock("../src/agent/sdk-options.js", async () => (await import("./helpers/scripted-sdk.js")).turnSdkOptionsModuleMock());

const { useTurnClock, freshSessionsDir } = await import("./helpers/turn-harness.js");
const { allSchedules, schedules, explore, describeSchedule, GATES } = await import("./helpers/interleavings.js");
type Action = import("./helpers/interleavings.js").Action;
type ScenarioOptions = import("./helpers/interleavings.js").ScenarioOptions;

const SEED = Number(process.env.TURN_SEED ?? 20261223);
const LIMIT = Number(process.env.TURN_LIMIT ?? 240);

let dropSessionsDir: () => void;
beforeEach(() => { useTurnClock(); dropSessionsDir = freshSessionsDir(); });
afterEach(() => { vi.useRealTimers(); dropSessionsDir(); });

/**
 * Runs the schedules of `actions`; fails on a violation whose kind (its code
 * without the request id) is not in `allowed`, and, so the explorer is known
 * to reach them, when a kind in `reaches` (a finding's code, or a `shape:`
 * code, which is never a violation) never shows.
 */
async function expectOnly(run: TestContext, actions: Action[], allowed: string[], reaches: string[] = [], options?: ScenarioOptions): Promise<void> {
  const list = schedules(GATES.length, actions, LIMIT, SEED);
  const seen = await explore(list, { name: run.task.name, signal: run.signal }, options);
  const kind = (code: string) => code.replace(/:[^:]*$/, "");
  const unexpected = [...seen].filter(([code]) => !code.startsWith("shape:") && !allowed.includes(kind(code)));
  expect(
    unexpected.map(([code, { count, example }]) => `${code} ×${count}, e.g. ${describeSchedule(example)}`),
    `${list.length} schedules of [${actions.join(", ")}] (TURN_SEED=${SEED} TURN_LIMIT=${LIMIT})`,
  ).toEqual([]);
  for (const finding of reaches) {
    expect([...seen.keys()].some((code) => kind(code) === finding), `${finding} not reached (TURN_SEED=${SEED} TURN_LIMIT=${LIMIT})`).toBe(true);
  }
}

const FOLDED_RERUN = "shape:folded-steer-rerun";
const STOP_AFTER_RESULT = "shape:stop-after-result";
const F4 = "F4:build-order";
const STOP_BEFORE_PULL = "shape:stop-before-pull";
const REFUSED_UNTAKEN = "shape:refused-untaken";
const STOP_CANCELLED = "shape:stop-cancelled-queued";
const STOP_CANCEL_REFUSED = "shape:stop-cancel-refused";
const BEHIND_CLI_TURN = "shape:behind-cli-turn";
const STOP_OUTLIVED = "shape:stop-outlived";
const F15 = "F15:marked-then-kept";
const F16 = "F16:duplicate-result";

describe("schedules", () => {
  it("are every interleaving of the gates (in order) with every order of the actions", () => {
    const all = allSchedules(2, ["a", "b"]);
    expect(all).toHaveLength(12);
    expect(new Set(all.map((s) => JSON.stringify(s))).size).toBe(12);
    for (const s of all) expect(s.filter((x) => "gate" in x)).toEqual([{ gate: 1 }, { gate: 2 }]);
  });

  it("are sampled the same way for the same seed", () => {
    expect(schedules(4, ["a", "b", "c", "d"], 10, 7)).toEqual(schedules(4, ["a", "b", "c", "d"], 10, 7));
  });
});

// A sampled scenario takes a few seconds; the timeout, scaled with LIMIT, is
// for a loaded machine. One that still times out stops at its next schedule
// (explore), and the scenario after it fails naming it while it runs.
describe("every interleaving keeps the turn path's invariants", { timeout: Math.max(120_000, LIMIT * 250) }, () => {
  it("two steers and a Stop: every steer answered once, merged or on its own; Stop ends only the turn it was pressed on [ST1, P1]", async (run) => {
    await expectOnly(run, ["steer", "steer2", "stop"], [], [STOP_BEFORE_PULL, STOP_AFTER_RESULT]);
  });

  it("a steer, a second turn and a /rewind: nothing pending, nothing shipped twice, the key usable after [I1, S1]", async (run) => {
    await expectOnly(run, ["steer", "send", "rewind"], []);
  });

  it("a web steer, a chat steer and /new [ST1, ST3, I1]", async (run) => {
    await expectOnly(run, ["webSteer", "steer", "new"], []);
  });

  it("a second turn, a retirement and a Stop [S2, P1]", async (run) => {
    await expectOnly(run, ["send", "retire", "stop"], [], [STOP_BEFORE_PULL, STOP_AFTER_RESULT]);
  });

  it("a steer, a second turn and a crash: a folded steer whose turn shipped is answered once on its own; only the rebuild's order (F4) [R1, R3, ST1, S1]", async (run) => {
    await expectOnly(run, ["steer", "send", "crash"], [F4], [FOLDED_RERUN]);
  });

  it("a steer, a crash and shutdown: a folded steer is answered once on its own; a turn no CLI took is refused, never cut short [X1, X2, R1, R3]", async (run) => {
    await expectOnly(run, ["steer", "crash", "shutdown"], [], [FOLDED_RERUN, REFUSED_UNTAKEN]);
  });

  it("a turn the CLI starts itself, a second turn and a Stop: cancelled in the CLI's queue, or the interrupt when the cancel finds it taken [P1]", async (run) => {
    await expectOnly(run, ["cliTurn", "send", "stop"], [], [STOP_CANCELLED, STOP_CANCEL_REFUSED, BEHIND_CLI_TURN]);
  });

  it("a turn the CLI starts itself ahead of a second turn, a steer and a Stop (sampled): its blocks reach no request, the waiting message and the steer get their own turns or are cancelled [B2, P1, ST1]", async (run) => {
    await expectOnly(run, ["cliTurn", "send", "steer", "stop"], [], [BEHIND_CLI_TURN, STOP_CANCELLED]);
  });

  it("a second turn waiting on the session, a steer and shutdown: refused if no CLI took it, cut short if one did [X1]", async (run) => {
    await expectOnly(run, ["send", "steer", "shutdown"], [], [REFUSED_UNTAKEN]);
  });

  it("a steer, a second turn, a Stop and a crash (sampled) [R1, R3, P1, ST1]", async (run) => {
    await expectOnly(run, ["steer", "send", "stop", "crash"], [F4], [STOP_BEFORE_PULL, STOP_AFTER_RESULT]);
  });

  it("two steers and a Stop, with an unowned-turn target: a steer the promoted steer's turn did not start with is not taken as batched, so no turn of ours speaks to that target (Q5) [ST1, B2, P1]", async (run) => {
    await expectOnly(run, ["steer", "steer2", "stop"], [], [STOP_AFTER_RESULT], { unowned: true });
  });

  it("a web steer, a chat steer and /new, with an unowned-turn target (Q5) [ST1, B2, I1]", async (run) => {
    await expectOnly(run, ["webSteer", "steer", "new"], [], [], { unowned: true });
  });

  it("two steers and a Stop, the CLI echoing no steer it folds in: each steer joins on the CLI's `started` or the result, or runs on its own; none left waiting (F7) [ST1, P1]", async (run) => {
    await expectOnly(run, ["steer", "steer2", "stop"], [], [STOP_AFTER_RESULT], { echo: "silent" });
  });

  it("a steer, a second turn and a crash, the CLI echoing other text than was sent: the same, and R3 for a fold the crash ends (F7) [ST1, R1, R3]", async (run) => {
    await expectOnly(run, ["steer", "send", "crash"], [F4], [FOLDED_RERUN], { echo: "reworded" });
  });

  it("a Stop, the CLI's answer to its interrupt, and a crash: a Stop the CLI died before answering ends the turn stopped, never run again [P1, P2, R1]", async (run) => {
    await expectOnly(run, ["stop", "answer", "crash"], [], [STOP_OUTLIVED, STOP_AFTER_RESULT]);
  });

  it("two Stops, the CLI refusing the first, and a crash (sampled): the second, unanswered at the death, ends the turn stopped, never run again [P2, R1]", async (run) => {
    await expectOnly(run, ["stop", "stop2", "refuse", "crash"], [F15], [STOP_OUTLIVED]);
  });

  it("two Stops, one refused, the rest answered, and a crash (sampled) [P2, R1]", async (run) => {
    await expectOnly(run, ["stop", "stop2", "refuse", "answer", "crash"], [F15], [STOP_OUTLIVED]);
  });

  it("a turn the CLI started itself, a second message, two Stops and the CLI's answer (sampled) [B2, P1, F9]", async (run) => {
    await expectOnly(run, ["cliTurn", "send", "stop", "stop2", "answer"], [F15, F16]);
  });

  it("two Stops, one with only its cancel out (held) while the other is refused, the turn's result arriving meanwhile (sampled): no turn is marked stopped that no Stop said was [P1, P2]", async (run) => {
    await expectOnly(run, ["stop", "stopHeld", "refuse", "cancelBack"], [F15]);
  });

  it("a steer, a Stop, the CLI's answer and a crash (sampled): a steer folded into the stopped turn goes with it [P2, R3, ST1]", async (run) => {
    await expectOnly(run, ["steer", "stop", "answer", "crash"], [F4], [STOP_OUTLIVED]);
  });

  it("a web steer, a second turn, a /rewind and a crash (sampled) [I1, R1, ST1]", async (run) => {
    await expectOnly(run, ["webSteer", "send", "rewind", "crash"], [F4]);
  });

  it("two steers, a retirement and /new (sampled) [ST1, S2, I1]", async (run) => {
    await expectOnly(run, ["steer", "steer2", "retire", "new"], []);
  });

  it("a web steer, a chat steer, a Stop and shutdown (sampled) [ST3, P1, X1]", async (run) => {
    await expectOnly(run, ["webSteer", "steer", "stop", "shutdown"], [], [STOP_BEFORE_PULL, STOP_AFTER_RESULT]);
  });
});
