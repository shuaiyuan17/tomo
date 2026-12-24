import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fc from "fast-check";

/**
 * Model-based test of the turn path: random sequences of turns (each on a
 * random script: plain, held at a gate, failing in each way, hanging) mixed
 * with steers, gate releases, stops, /rewind, /new, crashes, retirements and
 * time passing, on the real manager and session over the scripted SDK. After
 * each sequence everything is released, the clock runs past every bounded
 * wait, and the invariants of docs/turn-dispatch-invariants.md are checked
 * (tests/helpers/interleavings.ts), allowing only the known findings F2, F4.
 *
 * Reproducible: fixed seed (FC_SEED), FC_RUNS runs, FC_TIME_LIMIT_MS real
 * time after which the remaining runs are skipped without failing. A failure
 * prints the seed, the path and the shrunk op list.
 */

vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());
vi.mock("../src/config.js", async () => (await import("./helpers/scripted-sdk.js")).turnConfigModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/scripted-sdk.js")).turnLoggerModuleMock());
vi.mock("../src/agent/sdk-options.js", async () => (await import("./helpers/scripted-sdk.js")).turnSdkOptionsModuleMock());

const { scriptedSdk } = await import("./helpers/scripted-sdk.js");
const { createTurnHarness, useTurnClock, OWNER } = await import("./helpers/turn-harness.js");
const { violations } = await import("./helpers/interleavings.js");
type ScriptStep = import("./helpers/scripted-sdk.js").ScriptStep;
type Harness = ReturnType<typeof createTurnHarness>;

const SEED = Number(process.env.FC_SEED ?? 20261223);
const RUNS = Number(process.env.FC_RUNS ?? 100);
const TIME_LIMIT_MS = Number(process.env.FC_TIME_LIMIT_MS ?? 8_000);

/** How a turn's script goes. */
const SHAPES = ["plain", "held", "heldEcho", "crashEarly", "crashLate", "errorResult", "apiError", "streamEnd", "hang"] as const;
type Shape = (typeof SHAPES)[number];

type Op =
  | { k: "send"; shape: Shape }
  | { k: "steer"; web: boolean }
  | { k: "release" }
  | { k: "stop" }
  | { k: "rewind" }
  | { k: "new" }
  | { k: "crash" }
  | { k: "retire" }
  | { k: "advance"; ms: number };

function scriptFor(shape: Shape, n: number): ScriptStep[] {
  const b = (i: number): ScriptStep => ({ text: `b${n}-${i}` });
  const gate: ScriptStep = { gate: `m${n}` };
  switch (shape) {
    case "plain": return [b(1), { result: "success" }];
    case "held": return [b(1), gate, b(2), { result: "success" }];
    case "heldEcho": return [b(1), gate, { tool: "Bash" }, { echo: true }, { toolResult: "ok" }, b(2), { result: "success" }];
    case "crashEarly": return [{ tool: "Bash" }, gate, { exit: 1 }];
    case "crashLate": return [b(1), gate, { exit: 1 }];
    case "errorResult": return [b(1), gate, { result: "error_during_execution" }];
    case "apiError": return [{ apiError: "overloaded" }, { result: "success" }];
    case "streamEnd": return [gate, { end: true }];
    case "hang": return [b(1), { hang: true }];
  }
}

const opArb: fc.Arbitrary<Op> = fc.oneof(
  { arbitrary: fc.record({ k: fc.constant("send" as const), shape: fc.constantFrom(...SHAPES) }), weight: 6 },
  { arbitrary: fc.record({ k: fc.constant("steer" as const), web: fc.boolean() }), weight: 3 },
  { arbitrary: fc.constant<Op>({ k: "release" }), weight: 6 },
  { arbitrary: fc.constant<Op>({ k: "stop" }), weight: 1 },
  { arbitrary: fc.constant<Op>({ k: "rewind" }), weight: 1 },
  { arbitrary: fc.constant<Op>({ k: "new" }), weight: 1 },
  { arbitrary: fc.constant<Op>({ k: "crash" }), weight: 1 },
  { arbitrary: fc.constant<Op>({ k: "retire" }), weight: 1 },
  { arbitrary: fc.record({ k: fc.constant("advance" as const), ms: fc.constantFrom(1_000, 6_000, 61_000, 10 * 60_000) }), weight: 2 },
);

async function apply(h: Harness, op: Op, n: number): Promise<void> {
  switch (op.k) {
    case "send":
      scriptedSdk.scriptFor(`p${n}`, scriptFor(op.shape, n));
      h.send(`p${n}`, { interactive: true });
      break;
    case "steer": h.steer(`s${n}`, op.web ? { web: true } : {}); break;
    case "release": {
      // The oldest gate something waits at.
      for (let i = 0; i < n; i++) if (scriptedSdk.gates.isWaiting(`m${i}`)) { scriptedSdk.gates.release(`m${i}`); break; }
      break;
    }
    case "stop": void h.manager.stopTurn(OWNER); break;
    case "rewind": void h.manager.suspendForRewind(OWNER).then((r) => r.release(), () => {}); break;
    case "new": h.manager.closeForNewSession(OWNER); break;
    case "crash": scriptedSdk.current(OWNER)?.crash(1); break;
    case "retire": h.manager.retirePrompt(OWNER); break;
    case "advance": await vi.advanceTimersByTimeAsync(op.ms); break;
  }
  await h.settle();
}

/** Run one op list; the violations outside the known findings. */
async function runOps(ops: Op[]): Promise<string[]> {
  scriptedSdk.reset();
  const h = createTurnHarness();
  const unhandled: unknown[] = [];
  const onRejection = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onRejection);
  try {
    for (const [n, op] of ops.entries()) await apply(h, op, n);
    // Drain: every gate open, the clock past every timeout (a hung turn's inactivity window included).
    for (let i = 0; i < ops.length; i++) scriptedSdk.gates.release(`m${i}`);
    await h.settle();
    // Each hung turn needs its own inactivity window: they time out one after another.
    for (let i = 0; i <= ops.length && h.handles.some((t) => !t.outcome); i++) {
      await vi.advanceTimersByTimeAsync(11 * 60_000);
      await h.settle();
    }
    await vi.advanceTimersByTimeAsync(11_000);
    await h.settle();
    const found = await violations(h, false);
    return found.filter((code) => !code.startsWith("F2:") && !code.startsWith("F4:"));
  } finally {
    process.off("unhandledRejection", onRejection);
    if (unhandled.length) throw new Error(`unhandled rejection: ${String(unhandled[0])}`);
  }
}

beforeEach(() => { useTurnClock(); });
afterEach(() => { vi.useRealTimers(); });

describe("turn path model", () => {
  it("keeps every invariant over random sequences of turns, steers, stops, rewinds, crashes and time", { timeout: TIME_LIMIT_MS + 10_000 }, async () => {
    const started = performance.now();
    let skipped = 0;
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 4, maxLength: 24 }), async (ops) => {
        if (performance.now() - started > TIME_LIMIT_MS) { skipped++; return; }
        expect(await runOps(ops), JSON.stringify(ops)).toEqual([]);
      }),
      { seed: SEED, numRuns: RUNS },
    );
    if (skipped > 0) console.warn(`turn path model: ${skipped} of ${RUNS} runs skipped past FC_TIME_LIMIT_MS`);
  });
});
