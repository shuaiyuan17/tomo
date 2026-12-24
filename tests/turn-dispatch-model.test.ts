import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fc from "fast-check";

/**
 * Model-based test of the turn path: random sequences of turns (each on a
 * random script: plain, held at a gate, failing in each way, killed by a
 * signal, hanging) mixed with steers, gate releases, Stop, /rewind, /new,
 * crashes, retirements, turns the CLI starts itself and time passing, on the
 * real manager and session over the scripted SDK. After each sequence
 * everything is released, the clock runs past every bounded wait, and the
 * invariants of docs/turn-dispatch-invariants.md are checked (`checkTrace`),
 * allowing only the exact codes of the known findings (ALLOWED).
 *
 * Reproducible: fixed seed (FC_SEED) and exactly FC_RUNS runs, every one
 * checked (no wall-clock cut-off). A failure prints the seed, the path and
 * the shrunk op list.
 */

vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());
vi.mock("../src/config.js", async () => (await import("./helpers/scripted-sdk.js")).turnConfigModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/scripted-sdk.js")).turnLoggerModuleMock());
vi.mock("../src/agent/sdk-options.js", async () => (await import("./helpers/scripted-sdk.js")).turnSdkOptionsModuleMock());

const { scriptedSdk } = await import("./helpers/scripted-sdk.js");
const { createTurnHarness, useTurnClock, freshSessionsDir, OWNER } = await import("./helpers/turn-harness.js");
const { violations } = await import("./helpers/interleavings.js");
type ScriptStep = import("./helpers/scripted-sdk.js").ScriptStep;
type Harness = ReturnType<typeof createTurnHarness>;

const SEED = Number(process.env.FC_SEED ?? 20261223);
const RUNS = Number(process.env.FC_RUNS ?? 150);

/** The findings' exact codes (kinds), docs/turn-dispatch-invariants.md. Anything else fails. */
const ALLOWED = [
  "F1:cut-short-before-hand-off", "F2:folded-chat-steer-rerun", "F3:stop-after-result", "F3:interrupt-hit-next-turn",
  "F4:build-order", "F5:stop-before-pull", "F5:stop-before-pull-lost-on-retry", "F6:signal-not-retried",
];

/** How a turn's script goes. */
const SHAPES = ["plain", "held", "heldEcho", "crashEarly", "crashLate", "errorResult", "apiError", "streamEnd", "signal", "hang"] as const;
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
  | { k: "cliTurn" }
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
    case "signal": return [gate, { signal: "SIGKILL" }];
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
  { arbitrary: fc.constant<Op>({ k: "cliTurn" }), weight: 1 },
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
    case "stop": void h.stop(OWNER); break;
    case "rewind": void h.manager.suspendForRewind(OWNER).then((r) => r.release(), () => {}); break;
    case "new": h.manager.closeForNewSession(OWNER); break;
    case "crash": scriptedSdk.current(OWNER)?.crash(1); break;
    case "retire": h.manager.retirePrompt(OWNER); break;
    // A turn the CLI starts on its own, with no unowned request to claim it: its block reaches no request.
    case "cliTurn": scriptedSdk.current(OWNER)?.cliTurn([{ text: `c${n}` }, { result: "success", uuids: "none" }]); break;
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
    if (unhandled.length) found.push(`unhandled-rejection:${String(unhandled[0])}`);
    return found.filter((code) => !ALLOWED.includes(code.replace(/:[^:]*$/, "")));
  } finally {
    process.off("unhandledRejection", onRejection);
  }
}

let dropSessionsDir: () => void;
beforeEach(() => { useTurnClock(); dropSessionsDir = freshSessionsDir(); });
afterEach(() => { vi.useRealTimers(); dropSessionsDir(); });

describe("turn path model", () => {
  it("keeps every invariant over random sequences of turns, steers, stops, rewinds, crashes and time", { timeout: 120_000 }, async () => {
    let checked = 0;
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 4, maxLength: 24 }), async (ops) => {
        expect(await runOps(ops), `${JSON.stringify(ops)} (FC_SEED=${SEED} FC_RUNS=${RUNS})`).toEqual([]);
        checked++;
      }),
      { seed: SEED, numRuns: RUNS },
    );
    expect(checked, "every run was checked").toBe(RUNS);
  });
});
