/** The queue for memory in a whole Agent: a task's own hook, the owner's words, the task's row, the end of a command, a restart. */
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
const machine = vi.hoisted(() => ({ pressure: "warning" }));
vi.mock("../src/machine/source.js", () => ({ systemSource: () => ({ strain: async () => ({ swap: null, pressure: machine.pressure }) }) }));

import { Agent, MockChannel, agentInternals, installAgentTestHooks, mockConfig, mockSdk, resetConfig, seedSession, waitFor } from "./helpers/agent-harness.js";
import { GATE_TIMEOUT_S, RESTARTING } from "../src/agent/command-queue.js";

installAgentTestHooks();
let agent: Agent;
beforeEach(async () => {
  vi.stubEnv("TOMO_LOAD_AWARE", undefined);
  machine.pressure = "warning";
  resetConfig({
    identities: [{ name: "alex", channels: { telegram: "12345" }, replyPolicy: "last-active" }],
    subsessions: { ...mockConfig.subsessions, enabled: true, maxRunning: 3 },
    tomoHome: mockConfig.tomoHome,
  });
  agent = new Agent();
  agent.addChannel(new MockChannel("telegram"));
  await agent.start();
  // Turns hang, so a task stays at work while the test looks at it.
  mockSdk.responseFn = () => new Promise(() => {});
});
afterEach(async () => {
  await agent.stop();
  vi.unstubAllEnvs();
});

type Entry = { timeout?: number; hooks: Array<(input: unknown, id: string, context: { signal: AbortSignal }) => Promise<{ hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } }>> };
/** The CLI asks the hooks of `key`'s session about a shell command. `answer`: what they said, once all have. */
function bash(key: string, signal = new AbortController().signal) {
  const { PreToolUse } = (mockSdk.optionsBySession.filter((o) => o.sessionKey === key).at(-1)!.options as unknown as { hooks: { PreToolUse: Entry[] } }).hooks;
  const asked: { answer?: "runs" | string } = {};
  void Promise.all(PreToolUse.flatMap((entry) => entry.hooks.map((hook) => hook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "npm test" }, tool_use_id: "t1" }, "t1", { signal }))))
    .then((outs) => { asked.answer = outs.find((out) => out.hookSpecificOutput?.permissionDecision === "deny")?.hookSpecificOutput?.permissionDecisionReason ?? "runs"; });
  return { asked, timeouts: PreToolUse.map((entry) => entry.timeout).filter((timeout) => timeout !== undefined) };
}
async function twoTasks() {
  agent.subsessions!.spawn("dm:alex", { title: "One", brief: "b" });
  agent.subsessions!.spawn("dm:alex", { title: "Two", brief: "b" });
  const web = agent.webSubsessions()!;
  await waitFor(() => expect(web.list().tasks.map((task) => task.working)).toEqual([true, true]));
  const first = bash("task:s1");
  await waitFor(() => expect(first.asked.answer).toBe("runs"));
  const second = bash("task:s2");
  const row = () => web.list().tasks.find((task) => task.id === "s2")!;
  await waitFor(() => expect(row().waitingForMemory).toBe(true));
  return { web, second, row };
}

it("the second task's command waits, its row says so, and it runs when the first one's is answered", async () => {
  const { web, second, row } = await twoTasks();
  expect(second.timeouts).toEqual([GATE_TIMEOUT_S]);
  expect(row()).toMatchObject({ status: "active", working: true });
  expect(web.list().tasks[0]).not.toHaveProperty("waitingForMemory");
  const changed = vi.fn();
  agent.onSubsessionsChanged(changed);
  agentInternals(agent).handleToolResult("task:s1", "Read", "x", false);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(second.asked).toEqual({});
  agentInternals(agent).handleToolResult("task:s1", "Bash", "x", false);
  await waitFor(() => expect(second.asked.answer).toBe("runs"));
  expect(row()).not.toHaveProperty("waitingForMemory");
  expect(changed).toHaveBeenCalled();
});

it("a word of the owner's to the task lets it run", async () => {
  const { web, second } = await twoTasks();
  expect(web.message("s2", "do it another way", randomUUID())).toMatchObject({ ok: true });
  await vi.waitFor(() => expect(second.asked.answer).toBe("runs"), { timeout: 5_000 });
});

it("a call the CLI took back leaves the queue, its turn still going", async () => {
  const { web, row } = await twoTasks();
  agent.subsessions!.spawn("dm:alex", { title: "Three", brief: "b" });
  const third = () => web.list().tasks.find((task) => task.id === "s3")!;
  await waitFor(() => expect(third().working).toBe(true));
  const call = new AbortController();
  const taken = bash("task:s3", call.signal);
  await waitFor(() => expect(third().waitingForMemory).toBe(true));
  call.abort();
  await vi.waitFor(() => expect(taken.asked.answer).toBeDefined(), { timeout: 5_000 });
  expect([third().waitingForMemory, row().waitingForMemory]).toEqual([undefined, true]);
});

it("a restart tells it that it did not run", async () => {
  const { second } = await twoTasks();
  await agent.stop();
  expect(second.asked.answer).toBe(RESTARTING);
});

it("the owner's own conversation has no such gate", async () => {
  const channel = new MockChannel("telegram");
  agent.addChannel(channel);
  mockSdk.responseFn = () => "hi";
  await seedSession(agent, channel);
  expect(bash("dm:alex").timeouts).toEqual([]);
});
