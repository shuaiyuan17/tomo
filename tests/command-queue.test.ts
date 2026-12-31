/** Who waits for memory, for how long, and what lets a command go (src/agent/command-queue.ts). The real CLI: command-queue-cli.test.ts. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { CommandQueue, GATE_TIMEOUT_S, RESTARTING, type CommandQueueDeps } from "../src/agent/command-queue.js";
import type { Pressure } from "../src/machine/parse.js";
import type { RuntimeSession } from "../src/runtime/session.js";
import { deny, type ToolCall } from "../src/runtime/tool-gate.js";

const MINUTE = 60_000;
let pressure: Pressure | null;
let owners: Set<string>;
let changes: number;
const make = (over: Partial<CommandQueueDeps> = {}) => new CommandQueue({
  strain: async () => ({ swap: null, pressure }), hasOwnersWords: (key) => owners.has(key), changed: () => { changes++; }, ...over,
});

beforeEach(() => {
  vi.stubEnv("TOMO_LOAD_AWARE", undefined);
  vi.useFakeTimers();
  pressure = "warning";
  owners = new Set();
  changes = 0;
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

/** A task's session as far as the queue uses it. */
function task(queue: CommandQueue, key: string) {
  let turn = new AbortController();
  let suspended = 0;
  const session = { turnSignal: () => turn.signal, suspendTimeout: () => { suspended++; return () => { suspended--; }; } } as unknown as RuntimeSession;
  const gate = queue.gate(key, () => session);
  return {
    /** Ask for a command; `answer` is set once the queue has answered. */
    async ask(over: Partial<ToolCall> = {}) {
      const asked: { answer?: unknown } = {};
      void Promise.resolve(gate({ kind: "shell", name: "Bash", input: {}, background: false, ...over } as ToolCall)).then((answer) => { asked.answer = answer; });
      await vi.advanceTimersByTimeAsync(0);
      return asked;
    },
    endTurn: () => { turn.abort(); turn = new AbortController(); },
    suspended: () => suspended,
  };
}
const RUNS = { answer: { allow: true } };
const WAITS = {};

describe("with memory to spare", () => {
  it.each<[string, Pressure | null]>([["normal", "normal"], ["not readable", null]])("pressure %s: every command starts at once", async (_name, now) => {
    pressure = now;
    const queue = make();
    for (const key of ["task:1", "task:2", "task:3"]) expect(await task(queue, key).ask()).toEqual(RUNS);
    expect([changes, vi.getTimerCount()]).toEqual([0, 0]);
  });
});

describe("while memory is short", () => {
  it.each<Pressure>(["warning", "critical"])("%s: one command runs, the others go in the order they came as each is answered", async (now) => {
    pressure = now;
    const queue = make();
    const [a, b, c] = [task(queue, "task:a"), task(queue, "task:b"), task(queue, "task:c")];
    expect(await a.ask()).toEqual(RUNS);
    const second = await b.ask(), third = await c.ask();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect([second, third]).toEqual([WAITS, WAITS]);
    expect([queue.isWaiting("task:a"), queue.isWaiting("task:b")]).toEqual([false, true]);
    queue.finished("task:a");
    await vi.advanceTimersByTimeAsync(0);
    expect([second, third]).toEqual([RUNS, WAITS]);
    expect(queue.isWaiting("task:b")).toBe(false);
    queue.finished("task:b");
    await vi.advanceTimersByTimeAsync(0);
    expect(third).toEqual(RUNS);
  });

  it("a command that started before memory ran short counts as running", async () => {
    pressure = "normal";
    const queue = make();
    await task(queue, "task:a").ask();
    pressure = "warning";
    expect(await task(queue, "task:b").ask()).toEqual(WAITS);
  });

  it("lets them go one after another once memory is back, not all at once", async () => {
    const queue = make();
    await task(queue, "task:a").ask();
    const asked = [await task(queue, "task:b").ask(), await task(queue, "task:c").ask()];
    pressure = "normal";
    await vi.advanceTimersByTimeAsync(3_000);
    expect(asked).toEqual([RUNS, WAITS]);
    // One that comes now does not go ahead of the one in line.
    const late = await task(queue, "task:d").ask();
    expect(late).toEqual(WAITS);
    await vi.advanceTimersByTimeAsync(3_000);
    expect([asked[1], late]).toEqual([RUNS, WAITS]);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(late).toEqual(RUNS);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("holds the session's silence clock while it waits, no longer", async () => {
    const queue = make();
    const a = task(queue, "task:a"), b = task(queue, "task:b");
    await a.ask();
    await b.ask();
    expect([a.suspended(), b.suspended()]).toEqual([0, 1]);
    queue.finished("task:a");
    await vi.advanceTimersByTimeAsync(0);
    expect(b.suspended()).toBe(0);
  });

  it("says when a task begins and stops waiting", async () => {
    const queue = make();
    await task(queue, "task:a").ask();
    await task(queue, "task:b").ask();
    expect(changes).toBe(1);
    queue.finished("task:a");
    await vi.advanceTimersByTimeAsync(0);
    expect(changes).toBe(2);
  });

  it("a turn with the owner's words does not wait, whether they came before the command or after", async () => {
    const queue = make();
    await task(queue, "task:a").ask();
    const waiting = await task(queue, "task:b").ask();
    owners.add("task:c");
    expect(await task(queue, "task:c").ask()).toEqual(RUNS);
    owners.add("task:b");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(waiting).toEqual(RUNS);
  });

  it("a turn that ends gives up its place, waiting or running", async () => {
    const queue = make();
    const a = task(queue, "task:a"), b = task(queue, "task:b"), c = task(queue, "task:c");
    await a.ask();
    await b.ask();
    const third = await c.ask();
    b.endTurn();
    await vi.advanceTimersByTimeAsync(3_000);
    expect([queue.isWaiting("task:b"), b.suspended(), third]).toEqual([false, 0, WAITS]);
    a.endTurn();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(third).toEqual(RUNS);
  });

  it("so does a call the runtime takes back", async () => {
    const queue = make();
    const call = new AbortController();
    await task(queue, "task:a").ask();
    await task(queue, "task:b").ask({ signal: call.signal });
    call.abort();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(queue.isWaiting("task:b")).toBe(false);
  });

  it("only shell commands wait", async () => {
    const queue = make();
    const a = task(queue, "task:a");
    await a.ask();
    expect(await task(queue, "task:b").ask({ kind: "read", name: "Read" })).toEqual(RUNS);
  });

  it("TOMO_LOAD_AWARE=0: nothing waits", async () => {
    vi.stubEnv("TOMO_LOAD_AWARE", "0");
    const queue = make();
    for (const key of ["task:1", "task:2"]) expect(await task(queue, key).ask()).toEqual(RUNS);
  });
});

describe("nothing is refused for it", () => {
  it("the longest wait is 30 minutes, inside what the runtime gives the gate", async () => {
    const queue = make();
    await task(queue, "task:a").ask();
    const asked = await task(queue, "task:b").ask();
    await vi.advanceTimersByTimeAsync(29 * MINUTE);
    expect(asked).toEqual(WAITS);
    await vi.advanceTimersByTimeAsync(MINUTE + 3_000);
    expect(asked).toEqual(RUNS);
    expect(GATE_TIMEOUT_S * 1000).toBeGreaterThan(30 * MINUTE + 3_000);
  });

  it("a command runs when the reading fails, on the way in", async () => {
    const queue = make({ strain: () => Promise.reject(new Error("no sysctl")) });
    for (const key of ["task:1", "task:2"]) expect(await task(queue, key).ask()).toEqual(RUNS);
  });

  it("and what waits runs when it fails later", async () => {
    let broken = false;
    const queue = make({ strain: () => broken ? Promise.reject(new Error("no sysctl")) : Promise.resolve({ swap: null, pressure }) });
    await task(queue, "task:a").ask();
    const asked = [await task(queue, "task:b").ask(), await task(queue, "task:c").ask()];
    broken = true;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(asked).toEqual([RUNS, RUNS]);
  });
});

describe("at a restart", () => {
  it("what waits is told it did not run, and stopping waits for that to be answered", async () => {
    const queue = make();
    await task(queue, "task:a").ask();
    const asked = await task(queue, "task:b").ask();
    let stopped = false;
    void queue.stop().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect([asked.answer, stopped]).toEqual([deny(RESTARTING), false]);
    queue.finished("task:b");
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(true);
    // A model that tries again at once is told the same, not cut off.
    expect(await task(queue, "task:b").ask()).toEqual({ answer: deny(RESTARTING) });
  });

  it("a stop with nothing waiting is immediate, and one never answered is bounded", async () => {
    await make().stop();
    const queue = make();
    await task(queue, "task:a").ask();
    await task(queue, "task:b").ask();
    let stopped = false;
    void queue.stop().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(stopped).toBe(true);
  });
});
