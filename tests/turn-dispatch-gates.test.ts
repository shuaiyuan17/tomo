import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Stop, /rewind, /new, shutdown, a CLI crash and a prompt retirement, each
 * landing at each point of a running turn, on the real manager and session
 * over the scripted SDK. One row per (action, point): what the request ends
 * with, what was handed to the CLI and shipped, and that the key runs its
 * next turn. Invariants: docs/turn-dispatch-invariants.md.
 */

vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());
vi.mock("../src/config.js", async () => (await import("./helpers/scripted-sdk.js")).turnConfigModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/scripted-sdk.js")).turnLoggerModuleMock());
vi.mock("../src/agent/sdk-options.js", async () => (await import("./helpers/scripted-sdk.js")).turnSdkOptionsModuleMock());

const { scriptedSdk, replyTo } = await import("./helpers/scripted-sdk.js");
const {
  createTurnHarness, useTurnClock, trackUnhandledRejections, expectNoneLost, expectDeliveredAtMostOnce, expectRepliesOwned,
  expectSessionUsable, expectSerialisedPerKey, expectNoTimersLeft, freshSessionsDir, OWNER,
} = await import("./helpers/turn-harness.js");
const { TurnInterruptedError } = await import("../src/agent/sdk-result.js");
const { SHUTDOWN_NOT_PROCESSED } = await import("../src/agent/block-transcript.js");

type Harness = ReturnType<typeof createTurnHarness>;
type Handle = ReturnType<Harness["send"]>;
type ScriptStep = import("./helpers/scripted-sdk.js").ScriptStep;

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

/** Where in the turn the action lands. */
const POINTS = {
  /** The session claimed the turn; the CLI has not taken the prompt (no hand-off yet). */
  "before the CLI takes the prompt": "pull",
  /** The CLI took the prompt; nothing shipped. */
  "after the hand-off, before any block": "start",
  /** The first block reached the chat; the model is working on. */
  "after the first block shipped": "afterFirst",
  /** The first block is still being sent (the channel is slow). */
  "while a block is being delivered": "delivering",
  /** Every block shipped; the result has not come. */
  "before the result": "beforeResult",
  /** The result arrived; the session is reading the context usage before it resolves the turn. */
  "while the result is being processed": "result",
} as const;
type Point = (typeof POINTS)[keyof typeof POINTS];

const ACTIONS = ["stop", "rewind", "new", "shutdown", "crash", "retire"] as const;
type Action = (typeof ACTIONS)[number];

function scriptAt(point: Point): ScriptStep[] {
  const x1: ScriptStep = { text: "x1" }, x2: ScriptStep = { text: "x2" }, hold: ScriptStep = { gate: "hold" };
  const tool: ScriptStep[] = [{ tool: "Bash", id: "t1" }, { toolResult: "ok", id: "t1" }];
  const done: ScriptStep = { result: "success" };
  switch (point) {
    case "pull": return [x1, ...tool, x2, done];
    case "start": return [hold, x1, ...tool, x2, done];
    case "afterFirst":
    case "delivering": return [x1, hold, ...tool, x2, done];
    case "beforeResult": return [x1, ...tool, x2, hold, done];
    case "result": return [x1, ...tool, x2, done];
  }
}

function armAt(point: Point): void {
  if (point === "pull") scriptedSdk.gates.arm("sdk.pull");
  if (point === "delivering") scriptedSdk.gates.arm("sink.block");
  if (point === "result") scriptedSdk.gates.arm("sdk.contextUsage");
}

function waitingAt(point: Point): boolean {
  const g = scriptedSdk.gates;
  switch (point) {
    case "pull": return g.isWaiting("sdk.pull");
    case "delivering": return g.isWaiting("sink.block") && g.isWaiting("hold");
    case "result": return g.isWaiting("sdk.contextUsage");
    default: return g.isWaiting("hold");
  }
}

function releaseAll(): void {
  for (const name of ["hold", "sink.block", "sdk.contextUsage", "sdk.pull"]) scriptedSdk.gates.release(name);
}

/** The blocks shipped by the time the turn sits at `point`. */
const SHIPPED_AT: Record<Point, string[]> = { pull: [], start: [], afterFirst: ["x1"], delivering: ["x1"], beforeResult: ["x1", "x2"], result: ["x1", "x2"] };

interface Run { h: Harness; t: Handle; stopped?: Promise<unknown> }

async function runAt(point: Point, action: Action): Promise<Run> {
  const h = createTurnHarness();
  armAt(point);
  scriptedSdk.script(scriptAt(point));
  const t = h.send("p");
  await h.settle();
  expect(waitingAt(point), `the turn should sit at ${point}`).toBe(true);
  expect(t.shipped).toEqual(SHIPPED_AT[point]);
  const run: Run = { h, t };
  switch (action) {
    case "stop": run.stopped = h.manager.stopTurn(OWNER); break;
    case "rewind": {
      const suspended = h.manager.suspendForRewind(OWNER);
      await h.settle();
      releaseAll();
      await h.settle();
      (await suspended).release();
      break;
    }
    case "new": h.manager.closeForNewSession(OWNER); break;
    case "shutdown": run.stopped = h.manager.stop(); break;
    case "crash": scriptedSdk.current(OWNER)!.crash(1); break;
    case "retire": h.manager.retirePrompt(OWNER); break;
  }
  await h.settle();
  releaseAll();
  await h.settle();
  return run;
}

function resolved(t: Handle): string {
  expect(t.outcome?.kind, `${t.id}: ${t.outcome?.kind === "rejected" ? t.outcome.error.message : "pending"}`).toBe("resolved");
  return (t.outcome as { value: string }).value;
}

function rejected(t: Handle): Error {
  expect(t.outcome?.kind, `${t.id} should have failed`).toBe("rejected");
  return (t.outcome as { error: Error }).error;
}

/** What each (action, point) ends with. */
const EXPECT: Record<Action, (run: Run, point: Point) => Promise<void> | void> = {
  // P1: the soft stop keeps the session; the turn resolves as stopped.
  async stop({ t, stopped }, point) {
    // After the result there is nothing left to stop.
    expect(await stopped).toBe(point === "result" ? "nothing-running" : "stopped");
    const value = resolved(t);
    if (point === "pull") {
      // The prompt was taken back before the CLI pulled it: no CLI turn ran,
      // no interrupt was sent, and its script is still queued.
      expect(value).toBe("NO_REPLY");
      expect(t.replyContext.stopped).toBe(true);
      expect(t.shipped).toEqual([]);
      expect(t.promptHandedOff).toBe(0);
      expect(scriptedSdk.inputsOn(OWNER).filter((i) => i.text === "p")).toEqual([]);
      expect(scriptedSdk.queries[0].interrupts).toEqual([]);
      expect(scriptedSdk.dropScripts()).toBe(1);
    } else if (point === "result") {
      // The result was in before the stop: the turn resolves as finished, and
      // no interrupt went to the CLI.
      expect(value).toContain("x2");
      expect(t.replyContext.stopped).toBeUndefined();
      expect(scriptedSdk.queries[0].interrupts).toEqual([]);
    } else {
      expect(t.replyContext.stopped).toBe(true);
      expect(t.shipped).toEqual(SHIPPED_AT[point]);
      expect(value).toEqual(SHIPPED_AT[point].length ? expect.stringContaining(SHIPPED_AT[point].at(-1)!) : "NO_REPLY");
    }
    expect(scriptedSdk.queries).toHaveLength(1);
    expect(scriptedSdk.queries[0].closed).toBe(false);
  },
  // I1: a rewind ends the turn as rewound, never retried; the session is dropped.
  rewind({ t }, point) {
    expect(rejected(t)).toBeInstanceOf(TurnInterruptedError);
    expect(t.rewound).toBe(true);
    expect(t.promptHandedOff).toBe(point === "pull" ? 0 : 1);
    expect(scriptedSdk.queries[0].closed).toBe(true);
    expect(scriptedSdk.inputsOn(OWNER).filter((i) => i.text === "p")).toHaveLength(point === "pull" ? 0 : 1);
    // Before the pull no CLI turn ran: its script is still queued.
    expect(scriptedSdk.dropScripts()).toBe(point === "pull" ? 1 : 0);
  },
  new({ t }, point) {
    expect(scriptedSdk.dropScripts()).toBe(point === "pull" ? 1 : 0);
    expect(rejected(t)).toBeInstanceOf(TurnInterruptedError);
    expect(rejected(t).message).toMatch(/\/new/);
    expect(t.rewound).toBe(true);
    expect(scriptedSdk.queries[0].closed).toBe(true);
  },
  // X1: shutdown answers every turn: refused if the CLI never had it, cut short if it did.
  async shutdown({ t, stopped }, point) {
    expect(await stopped).toBe(true);
    expect(t.flushedOnShutdown).toBe(1);
    if (point === "pull") {
      // The CLI never took the prompt: refused, never reported cut short.
      expect(t.promptHandedOff).toBe(0);
      expect(resolved(t)).toBe(SHUTDOWN_NOT_PROCESSED);
      expect(t.shutdownInterrupted).toBe(false);
    } else {
      expect(t.promptHandedOff).toBe(1);
      expect(resolved(t)).toBe("NO_REPLY");
      expect(t.shutdownInterrupted).toBe(true);
    }
    expect(scriptedSdk.queries.every((q) => q.closed)).toBe(true);
  },
  // R1 / R3: a crash is retried only while nothing shipped; after the result it costs the turn nothing.
  crash({ t }, point) {
    if (point === "pull") {
      // The first CLI never took the prompt: the retry runs the turn once.
      expect(resolved(t)).toBe("x1\nx2");
      expect(scriptedSdk.queries).toHaveLength(2);
      expect(t.promptHandedOff).toBe(1);
    } else if (point === "start") {
      expect(resolved(t)).toBe(replyTo("p"));
      expect(scriptedSdk.queries).toHaveLength(2);
      expect(t.promptHandedOff).toBe(2);
    } else if (point === "result") {
      expect(resolved(t)).toContain("x2");
      expect(scriptedSdk.queries).toHaveLength(1);
    } else {
      expect(rejected(t).message).toMatch(/process exited/);
      expect(scriptedSdk.queries).toHaveLength(1);
      expect(t.shipped).toEqual(SHIPPED_AT[point]);
    }
  },
  // S2: a retirement never cuts a running turn; the session goes at its idle boundary.
  retire({ t }) {
    expect(resolved(t)).toContain("x2");
    expect(t.shipped).toEqual(["x1", "x2"]);
    expect(scriptedSdk.queries[0].closed).toBe(true);
  },
};

describe.each(Object.entries(POINTS))("an action landing %s", (_label, point) => {
  it.each(ACTIONS)("%s: the request ends once, each block ships at most once, and the key runs its next turn", async (action) => {
    const run = await runAt(point, action);
    await EXPECT[action](run, point);
    const { h } = run;
    expectNoneLost(h);
    expectDeliveredAtMostOnce(h);
    expectRepliesOwned(h);
    expectSerialisedPerKey(h);
    if (action === "shutdown") {
      expect(h.manager.isAlive(OWNER)).toBe(false);
      return;
    }
    await expectSessionUsable(h);
    expectNoTimersLeft();
  });
});
