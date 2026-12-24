import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Every order of a running turn's four gates against sets of concurrent
 * actions (steers, a second turn, stop, /rewind, /new, a crash, shutdown, a
 * prompt retirement), on the real manager and session over the scripted SDK.
 * After each schedule the invariants of docs/turn-dispatch-invariants.md are
 * checked (tests/helpers/interleavings.ts); a scenario allows only the
 * violations of the findings it names, and fails on any other.
 *
 * Sets with more than LIMIT schedules run a sample drawn with SEED
 * (TURN_SEED / TURN_LIMIT override them); the seed is in the failure message.
 */

vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());
vi.mock("../src/config.js", async () => (await import("./helpers/scripted-sdk.js")).turnConfigModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/scripted-sdk.js")).turnLoggerModuleMock());
vi.mock("../src/agent/sdk-options.js", async () => (await import("./helpers/scripted-sdk.js")).turnSdkOptionsModuleMock());

const { useTurnClock } = await import("./helpers/turn-harness.js");
const { allSchedules, schedules, explore, describeSchedule } = await import("./helpers/interleavings.js");
type Action = import("./helpers/interleavings.js").Action;

const SEED = Number(process.env.TURN_SEED ?? 20261223);
const LIMIT = Number(process.env.TURN_LIMIT ?? 210);

beforeEach(() => { useTurnClock(); });
afterEach(() => { vi.useRealTimers(); });

/**
 * Runs the schedules of `actions`; fails on a violation outside `allowed`
 * (known findings, by code prefix) and, so the explorer is known to reach
 * them, when a finding in `reaches` never shows.
 */
async function expectOnly(actions: Action[], allowed: string[], reaches: string[] = []): Promise<void> {
  const list = schedules(4, actions, LIMIT, SEED);
  const seen = await explore(list);
  const unexpected = [...seen].filter(([code]) => !allowed.some((a) => code.startsWith(a)));
  expect(
    unexpected.map(([code, { count, example }]) => `${code} ×${count}, e.g. ${describeSchedule(example)} (seed ${SEED})`),
    `${list.length} schedules of [${actions.join(", ")}]`,
  ).toEqual([]);
  for (const finding of reaches) expect([...seen.keys()].some((code) => code.startsWith(finding)), `${finding} not reached`).toBe(true);
}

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

// Each scenario takes well under a second; the timeout is for a loaded CI
// machine. A scenario cut off by a timeout would keep running beside the next
// one on the shared scripted SDK, so it must not be cut off.
describe("every interleaving keeps the turn path's invariants", { timeout: 120_000 }, () => {
  // Three actions: all 210 schedules each.
  it("two steers and a stop: every steer answered once, merged or on its own [ST1, P1]", async () => {
    await expectOnly(["steer", "steer2", "stop"], []);
  });

  it("a steer, a second turn and a /rewind: nothing pending, nothing shipped twice, the key usable after [I1, S1]", async () => {
    await expectOnly(["steer", "send", "rewind"], []);
  });

  it("a web steer, a chat steer and /new [ST1, ST3, I1]", async () => {
    await expectOnly(["webSteer", "steer", "new"], []);
  });

  it("a second turn, a retirement and a stop [S2, P1]", async () => {
    await expectOnly(["send", "retire", "stop"], []);
  });

  it("a steer, a second turn and a crash: only a chat steer retried after its echo (F2) [R1, R3, ST1]", async () => {
    await expectOnly(["steer", "send", "crash"], ["F2:"], ["F2:"]);
  });

  it("a steer, a crash and shutdown: only F2 [X1, X2, R1]", async () => {
    await expectOnly(["steer", "crash", "shutdown"], ["F2:"], ["F2:"]);
  });

  it("a second turn waiting on the session, a steer and shutdown: only a turn cut short before its hand-off (F1) [X1]", async () => {
    await expectOnly(["send", "steer", "shutdown"], ["F1:"], ["F1:"]);
  });

  // Four actions: 1680 schedules each, a seeded sample of LIMIT.
  it("a steer, a second turn, a stop and a crash (sampled) [R1, R3, P1, ST1]", async () => {
    await expectOnly(["steer", "send", "stop", "crash"], ["F2:"]);
  });

  it("a web steer, a second turn, a /rewind and a crash (sampled) [I1, R1, ST1]", async () => {
    await expectOnly(["webSteer", "send", "rewind", "crash"], []);
  });

  it("two steers, a retirement and /new (sampled) [ST1, S2, I1]", async () => {
    await expectOnly(["steer", "steer2", "retire", "new"], []);
  });
});
