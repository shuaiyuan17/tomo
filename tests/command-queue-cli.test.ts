/**
 * A task's command held for memory, on the real CLI under Tomo's own session
 * and options (docs/cli-contract.md). Only the memory pressure and the model
 * are the test's.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createSdkMcpServer, type Options } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandQueue, RESTARTING } from "../src/agent/command-queue.js";
import { LiveSession } from "../src/agent/live-session.js";
import { sdkOptions } from "../src/agent/sdk-options.js";
import { config } from "../src/config.js";
import type { Pressure } from "../src/machine/parse.js";
import type { RuntimeSession } from "../src/runtime/session.js";
import { closeProbes, fakeApi, probeDirs, probeEnv, toolResults } from "./helpers/cli-probe.js";

const TASK = "task:s2";
let pressure: Pressure;
let ownersWords: boolean;
let queue: CommandQueue;
let live: LiveSession | undefined;

beforeEach(() => {
  vi.stubEnv("TOMO_LOAD_AWARE", undefined);
  config.web = { ...config.web, enabled: false };
  pressure = "warning";
  ownersWords = false;
  queue = new CommandQueue({ strain: async () => ({ swap: null, pressure }), hasOwnersWords: () => ownersWords, changed: () => {} });
});
afterEach(async () => {
  live?.close();
  await live?.whenClosed();
  live = undefined;
  await closeProbes();
  vi.unstubAllEnvs();
});

/** The task's session on the real CLI, its one command queued behind another task's. */
async function queuedCommand(timeoutMs = 60_000) {
  const other = { turnSignal: () => new AbortController().signal, suspendTimeout: () => () => {} } as unknown as RuntimeSession;
  await queue.gate("task:s1", () => other)({ kind: "shell", name: "Bash", input: {}, background: false });

  const api = await fakeApi();
  const dirs = probeDirs(config.workspaceDir);
  const internal = createSdkMcpServer({ name: "tomo-internal", version: "0.0.1", tools: [] });
  const options = sdkOptions(internal, undefined, "claude-sonnet-4-6", {
    sessionKey: TASK, subsession: { staticPrompt: "a task", groupScope: false, commandGate: queue.gate(TASK, () => live) },
  }) as unknown as Options;
  live = new LiveSession({ ...options, env: probeEnv(dirs, api) } as never, TASK, undefined, {
    timeoutMs, onToolResult: (name) => { if (name === "Bash") queue.finished(TASK); },
  });
  const turn = live.send({ text: "go" } as never).then((said) => ({ said }), (err: Error) => ({ failed: err.message }));
  const file = join(dirs.root, "ran.txt");
  await api.answer({ calls: [{ name: "Bash", input: { command: `echo RAN | tee "${file}"`, description: "probe" } }] });
  await vi.waitFor(() => expect(queue.isWaiting(TASK)).toBe(true), { timeout: 20_000 });
  return {
    api, live, turn, ran: () => existsSync(file),
    /** What the CLI wrote down of the conversation. */
    record: () => readdirSync(dirs.config, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".jsonl")).map((name) => readFileSync(join(dirs.config, name), "utf8")).join(""),
  };
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("a task's command held for memory", { timeout: 60_000 }, () => {
  it("waits past the session's silence limit, then runs, and the turn goes on", async () => {
    const task = await queuedCommand(4_000);
    const signal = task.live.turnSignal();
    await pause(5_500);
    expect([task.live.isAlive(), task.ran(), signal.aborted]).toEqual([true, false, false]);
    queue.finished("task:s1");
    expect(toolResults(await task.api.answer({ text: "done" }))).toMatchObject([{ text: "RAN", isError: false }]);
    expect(await task.turn).toEqual({ said: "done" });
    // What a turn left running no longer counts once it is over.
    await vi.waitFor(() => expect(signal.aborted).toBe(true));
  });

  it("runs as soon as the owner writes to the task, whoever is ahead", async () => {
    const task = await queuedCommand();
    ownersWords = true;
    expect(toolResults(await task.api.answer({ text: "done" }))).toMatchObject([{ text: "RAN", isError: false }]);
    expect(await task.turn).toEqual({ said: "done" });
  });

  it("is out of the queue once the turn is stopped, and never runs", async () => {
    const task = await queuedCommand();
    expect(await task.live.stop()).toBe("stopped");
    await task.turn;
    await vi.waitFor(() => expect(queue.isWaiting(TASK)).toBe(false), { timeout: 10_000 });
    pressure = "normal";
    queue.finished("task:s1");
    await pause(1_000);
    expect(task.ran()).toBe(false);
  });

  it("is told at a restart that it did not run, and the conversation keeps that", async () => {
    const task = await queuedCommand();
    await queue.stop();
    task.live.close();
    await task.live.whenClosed();
    expect(task.ran()).toBe(false);
    expect(task.record()).toContain(RESTARTING);
    expect(task.record()).not.toContain("The user doesn't want");
  });
});
