import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Stopping a sub-session's task (finding F11, docs/turn-dispatch-invariants.md):
 * its turn ends stopped wherever it is and never runs again. Through the real
 * wiring (SubsessionWiring's task turn and stop, a real TurnRunner) on the real
 * LiveSessionManager and LiveSession over the scripted SDK.
 */

vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());
vi.mock("../src/config.js", async () => {
  const { config } = await (await import("./helpers/scripted-sdk.js")).turnConfigModuleMock();
  return { config: { ...config, subsessions: { enabled: false } } };
});
vi.mock("../src/logger.js", async () => (await import("./helpers/scripted-sdk.js")).turnLoggerModuleMock());
vi.mock("../src/agent/sdk-options.js", async () => (await import("./helpers/scripted-sdk.js")).turnSdkOptionsModuleMock());

const { scriptedSdk } = await import("./helpers/scripted-sdk.js");
const { createTurnHarness, useTurnClock, trackUnhandledRejections, freshSessionsDir } = await import("./helpers/turn-harness.js");
const { TurnRunner } = await import("../src/agent/turn-runner.js");
const { DeliveryPipeline } = await import("../src/agent/delivery-pipeline.js");
const { SubsessionWiring } = await import("../src/agent/subsessions/wiring.js");

type Harness = ReturnType<typeof createTurnHarness>;
type TaskTurnOutcome = import("../src/agent/subsessions/service-types.js").TaskTurnOutcome;
type Step = import("./helpers/scripted-sdk.js").ScriptStep;

const KEY = "task:s1";
/** What SubsessionService waits for a stop (STOP_TIMEOUT_MS). */
const STOP_MS = 30_000;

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

interface TaskWorld {
  h: Harness;
  /** SubsessionWiring.runTaskTurn: the task's turn as the service starts it. */
  run(prompt: string): { outcome?: TaskTurnOutcome; done: Promise<TaskTurnOutcome> };
  /** SubsessionWiring.stopTaskSession, as SubsessionService.cancel calls it. */
  stop(): Promise<void>;
}

/** The wiring's task path over the harness's manager: per-key queue, TurnRunner, manager. */
function taskWorld(deps: Parameters<typeof createTurnHarness>[0] = {}): TaskWorld {
  const h = createTurnHarness(deps);
  const runner = new TurnRunner({
    drainPendingNotes: () => "",
    runWithRetry: (req) => h.manager.runWithRetry(req),
    appendAssistantTranscript: () => {},
    queuePendingErrorNote: () => {},
    startTurnTyping: () => async () => {},
    isPrivateMemoryBarred: () => false,
    isAttachmentBarred: () => false,
    delivery: new DeliveryPipeline({ queuePendingErrorNote: () => {} }),
  });
  const queues = new Map<string, Promise<unknown>>();
  const wiring = new SubsessionWiring({
    turnRunner: runner,
    liveSessionManager: h.manager,
    enqueueForSession: <T>(key: string, task: () => Promise<T>): Promise<T> => {
      const next = (queues.get(key) ?? Promise.resolve()).then(task, task);
      queues.set(key, next.catch(() => {}));
      return next;
    },
    isStopping: () => false,
  } as unknown as ConstructorParameters<typeof SubsessionWiring>[0]);
  const inner = wiring as unknown as {
    runTaskTurn(key: string, prompt: string, opts: { bare: boolean }): Promise<TaskTurnOutcome>;
    stopTaskSession(key: string, timeoutMs: number): Promise<void>;
  };
  return {
    h,
    run: (prompt) => {
      const handle: { outcome?: TaskTurnOutcome; done: Promise<TaskTurnOutcome> } = { done: inner.runTaskTurn(KEY, prompt, { bare: true }) };
      void handle.done.then((o) => { handle.outcome = o; });
      return handle;
    },
    stop: () => inner.stopTaskSession(KEY, STOP_MS),
  };
}

/** The prompts each CLI of the task's session was handed, one list per CLI. */
const inputsPerCli = () => scriptedSdk.queries.map((q) => q.inputs.map((i) => i.text));
/** How many turns the CLIs ran, across every CLI. */
const cliTurns = () => scriptedSdk.queries.flatMap((q) => q.turns).length;

async function warm(w: TaskWorld): Promise<void> {
  const t = w.run("warm");
  await w.h.settle();
  expect(t.outcome).toMatchObject({ ok: true });
}

const STOPPED = { ok: false, stopped: true, shutdown: false };

describe("a stopped task's turn ends stopped and never runs again (F11)", () => {
  it("in its pre-turn MCP read: it ends there, its prompt never reaching the CLI [R1]", async () => {
    const w = taskWorld();
    scriptedSdk.answersMcpStatus = true;
    await warm(w);
    scriptedSdk.gates.arm("sdk.mcpStatus");
    const t = w.run("p");
    await w.h.settle();
    const stopping = w.stop();
    await w.h.settle();
    await vi.advanceTimersByTimeAsync(5_000);
    scriptedSdk.gates.release("sdk.mcpStatus");
    await w.h.settle();
    await vi.advanceTimersByTimeAsync(250);
    await stopping;
    await w.h.settle();
    expect(t.outcome).toMatchObject(STOPPED);
    expect(inputsPerCli()).toEqual([["warm"]]);
  });

  it("waiting in acquireTurn behind a turn the CLI started itself: the soft Stop takes it back, a second one ends that turn, and this one never takes the session [R1, F9]", async () => {
    const w = taskWorld({ deps: { createUnownedTurnRequest: () => ({ resolve: () => {}, reject: () => {} }) as never } });
    await warm(w);
    const cliTurn: Step[] = [{ text: "report" }, { gate: "cli" }, { result: "success", uuids: "none", origin: { kind: "task-notification", runId: "r1" } }];
    scriptedSdk.current(KEY)!.cliTurn(cliTurn);
    await w.h.settle();
    const t = w.run("p");
    await w.h.settle();
    expect(scriptedSdk.inputsOn(KEY).map((i) => i.text)).toEqual(["warm"]);
    const stopping = w.stop();
    await w.h.settle();
    // One poll for the taken-back turn to end, one more for the CLI's turn.
    await vi.advanceTimersByTimeAsync(500);
    await stopping;
    await w.h.settle();
    expect(scriptedSdk.queries[0].interrupts).toHaveLength(1);
    expect(t.outcome).toMatchObject(STOPPED);
    expect(inputsPerCli()).toEqual([["warm"]]);
  });

  it("mid-tool, the CLI taking the soft Stop: ends stopped on the same CLI, its tool run once [R1]", async () => {
    const w = taskWorld();
    await warm(w);
    scriptedSdk.scriptFor("p", [{ tool: "Bash" }, { gate: "mid" }, { text: "after" }, { result: "success" }]);
    const t = w.run("p");
    await w.h.settle();
    const stopping = w.stop();
    await w.h.settle();
    await vi.advanceTimersByTimeAsync(250);
    await stopping;
    await w.h.settle();
    expect(t.outcome).toMatchObject(STOPPED);
    expect(inputsPerCli()).toEqual([["warm", "p"]]);
    expect(cliTurns()).toBe(2);
  });

  it("mid-tool, the CLI leaving the soft Stop unanswered: the hard stop after 5 s ends it stopped, not failed, and nothing runs again [R1]", async () => {
    const w = taskWorld();
    await warm(w);
    scriptedSdk.scriptFor("p", [{ tool: "Bash" }, { hang: true }]);
    const t = w.run("p");
    await w.h.settle();
    scriptedSdk.gates.arm("sdk.interrupt");
    const stopping = w.stop();
    await w.h.settle();
    await vi.advanceTimersByTimeAsync(5_250);
    await stopping;
    await w.h.settle();
    expect(t.outcome).toMatchObject(STOPPED);
    expect(inputsPerCli()).toEqual([["warm", "p"]]);
  });

  it("a stop racing a crash: the CLI dies while the soft Stop waits for its answer; the turn ends stopped, never retried on a new CLI [R1]", async () => {
    const w = taskWorld();
    await warm(w);
    scriptedSdk.scriptFor("p", [{ tool: "Bash" }, { hang: true }]);
    const t = w.run("p");
    await w.h.settle();
    scriptedSdk.gates.arm("sdk.interrupt");
    const stopping = w.stop();
    await w.h.settle();
    scriptedSdk.current(KEY)!.crash(1);
    await w.h.settle();
    await vi.advanceTimersByTimeAsync(5_250);
    await stopping;
    await w.h.settle();
    expect(t.outcome).toMatchObject(STOPPED);
    expect(inputsPerCli().flat().filter((p) => p === "p")).toEqual(["p"]);
  });

  it("while its R1 retry's session is being built: the retry never gets the prompt; stopped, not marked not run (the first CLI ran it) [R1]", async () => {
    const w = taskWorld();
    await warm(w);
    scriptedSdk.scriptFor("p", [{ tool: "Bash" }, { exit: 1 }]);
    scriptedSdk.gates.arm("build.mcp");
    const t = w.run("p");
    await w.h.settle();
    expect(scriptedSdk.gates.isWaiting("build.mcp")).toBe(true);
    const stopping = w.stop();
    await w.h.settle();
    scriptedSdk.gates.release("build.mcp");
    await w.h.settle();
    await vi.advanceTimersByTimeAsync(250);
    await stopping;
    await w.h.settle();
    expect(t.outcome).toMatchObject(STOPPED);
    expect(inputsPerCli().flat().filter((p) => p === "p")).toEqual(["p"]);
    expect(w.h.manager.hasLiveSession(KEY)).toBe(false);
  });
});
