import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { randomUUID } from "node:crypto";
import { Agent, MockChannel, agentInternals, drainQueue, expectNoChangeFor, installAgentTestHooks, makeMsg, mockConfig, mockSdk, resetConfig, waitFor } from "./helpers/agent-harness.js";
import { AUTO_BACKGROUND_AFTER_MS, AUTO_BACKGROUND_RECHECK_MS } from "../src/agent/auto-background.js";
import { WebChannel } from "../src/channels/web.js";
import { webSessionId } from "../src/web/owner.js";

// Which messages move what the running turn waits for, through the Agent's
// real wiring. The judge itself: tests/auto-background.test.ts.

installAgentTestHooks();

const GROUP = "-100270";
let agent: Agent;
let telegram: MockChannel;
let web: WebChannel;
let release: () => void;
const realSetTimeout = globalThis.setTimeout;

beforeEach(() => {
  // The two waits, and only they, pass at once.
  const real = realSetTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number, ...args: unknown[]) =>
    real(run, ms === AUTO_BACKGROUND_AFTER_MS || ms === AUTO_BACKGROUND_RECHECK_MS ? 5 : ms, ...(args as []))) as typeof setTimeout);
});
afterEach(async () => { release(); await agent.stop(); globalThis.setTimeout = realSetTimeout; });

async function boot(over: Record<string, unknown> = {}): Promise<void> {
  resetConfig({
    identities: [{ name: "alex", channels: { telegram: "12345" }, replyPolicy: "last-active" }],
    subsessions: { ...mockConfig.subsessions, enabled: true },
    tomoHome: mockConfig.tomoHome,
    passiveGroups: { telegram: [GROUP] },
    ...over,
  } as never);
  agent = new Agent();
  web = new WebChannel(mockConfig.owner, undefined, { spaces: agent.webSpaces() });
  telegram = new MockChannel("telegram");
  agent.addChannel(telegram); agent.addChannel(web);
  await agent.start();
  const gate = new Promise<void>((resolve) => { release = resolve; });
  // Every turn waits at its first call until released.
  mockSdk.responseFn = async () => { await gate; return "NO_REPLY"; };
}

const sessionOf = (key: string) => (agentInternals(agent).liveSessionManager as unknown as { liveSessions: Map<string, { isBusy(): boolean; pendingSteers: unknown[] }> }).liveSessions.get(key);

/** The turn now running on `key` waits on a foreground command. */
async function runsCommand(key: string, toolUseId = "toolu_slow"): Promise<void> {
  const cli = await busyCli(key);
  cli.pushEvent({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: toolUseId, name: "Bash", input: { command: "make slow" } }] } });
  cli.pushEvent({ type: "system", subtype: "task_started", task_id: `task-${toolUseId}`, tool_use_id: toolUseId, task_type: "local_bash", description: "slow", is_backgrounded: false });
  await waitFor(() => expect(foreground(key)).toHaveLength(1));
}
const foreground = (key: string) => agentInternals(agent).liveSessionManager["liveSessions"].get(key)!.tasks!.foregroundTasks();

/** The CLI under the turn now running on `key`. */
async function busyCli(key: string) {
  await waitFor(() => expect(sessionOf(key)?.isBusy()).toBe(true));
  const at = mockSdk.optionsBySession.map((o) => o.sessionKey).lastIndexOf(key);
  return mockSdk.queryControllers[at]!;
}

/** What the CLI would hand the model at the next tool boundary of `key`. */
async function atBoundary(key: string): Promise<string[]> {
  const options = mockSdk.optionsBySession.filter((o) => o.sessionKey === key).at(-1)!.options as { hooks?: { PostToolBatch?: Array<{ hooks: Array<(input: object) => Promise<{ hookSpecificOutput?: { additionalContext?: string } }>> }> } };
  const told: string[] = [];
  for (const hook of (options.hooks?.PostToolBatch ?? []).flatMap((entry) => entry.hooks)) {
    const text = (await hook({ tool_calls: [{ tool_use_id: "toolu_slow", tool_response: "Output is being written to: /tmp/tasks/task-toolu_slow.output" }] })).hookSpecificOutput?.additionalContext;
    if (text) told.push(text);
  }
  return told;
}

const moved = () => mockSdk.backgroundedToolUses;
const write = (text: string, targetId?: string) => web.receive({ requestId: randomUUID(), text, ...(targetId ? { targetId } : {}) });
const spawn = async (parentKey: string): Promise<string> => {
  const made = agent.subsessions!.spawn(parentKey, { title: "Work", brief: "Do it." });
  if (!made.ok) throw new Error("not spawned");
  await runsCommand(made.record.sessionKey);
  return made.record.id;
};

describe("the owner's message into a running turn", () => {
  it("in the main conversation: moves the command, and the model is told what and why, once", async () => {
    await boot();
    await telegram.simulateMessage(makeMsg({ senderId: "12345", text: "FIRST" }));
    await runsCommand("dm:alex");
    expect(moved()).toEqual([]);
    await telegram.simulateMessage(makeMsg({ senderId: "12345", text: "how is it going?" }));
    await waitFor(() => expect(moved()).toEqual(["toolu_slow"]));
    const [note, ...rest] = await atBoundary("dm:alex");
    expect(note).toMatch(/^<tomo-event type="moved-to-background"/);
    expect(note).toContain("- command: make slow");
    expect(rest).toEqual([]);
    expect(await atBoundary("dm:alex")).toEqual([]);
    // Nothing of it is said to the owner, or kept as something said.
    expect(telegram.delivered).toEqual([]);
    expect(agentInternals(agent).sessions.get("dm:alex").messages.some((m) => m.content.includes("moved-to-background"))).toBe(false);
  });

  it.each([["a space", false], ["a project", true]])("on the page of %s", async (_name, project) => {
    await boot();
    const { id } = web.createSpace("Launch", undefined, project);
    const key = "space:c1";
    expect(id).toBe(webSessionId(key));
    await write("FIRST", id);
    await runsCommand(key);
    await write("one more thing", id);
    await waitFor(() => expect(moved()).toEqual(["toolu_slow"]));
    expect((await atBoundary(key))[0]).toContain("- command: make slow");
  });

  it("written to a task: the note comes ahead of the message, both with the session's nonce", async () => {
    await boot();
    const id = await spawn("dm:alex");
    expect(agent.webSubsessions()!.message(id, "use plan B", randomUUID())).toMatchObject({ ok: true });
    await waitFor(() => expect(moved()).toEqual(["toolu_slow"]));
    const [note, message, ...rest] = await atBoundary(`task:${id}`);
    const nonce = / nonce="([^"]+)"/.exec(message!)![1];
    expect(note).toMatch(new RegExp(`^<tomo-event type="moved-to-background"[^>]* nonce="${nonce}">`));
    expect(message).toContain("use plan B");
    expect(rest).toEqual([]);
  });

  it("passed to a task by its owning conversation (task_message)", async () => {
    await boot();
    const id = await spawn("dm:alex");
    expect(agent.subsessions!.relay(id, "use plan B")).toMatchObject({ ok: true });
    await waitFor(() => expect(moved()).toEqual(["toolu_slow"]));
  });

  it("two at once move the command, and it is named once", async () => {
    await boot();
    await telegram.simulateMessage(makeMsg({ senderId: "12345", text: "FIRST" }));
    await runsCommand("dm:alex");
    await write("one");
    await write("two");
    await waitFor(() => expect(moved()).toContain("toolu_slow"));
    expect((await atBoundary("dm:alex")).join("\n").match(/^- /gm)).toHaveLength(1);
  });

  it("a subagent the turn waits on, and not the command that subagent runs", async () => {
    await boot();
    await telegram.simulateMessage(makeMsg({ senderId: "12345", text: "FIRST" }));
    const cli = await busyCli("dm:alex");
    cli.pushEvent({ type: "system", subtype: "task_started", task_id: "inner", tool_use_id: "toolu_inner", parent_task_id: "agent", task_type: "local_bash", description: "make", is_backgrounded: false });
    cli.pushEvent({ type: "system", subtype: "task_started", task_id: "agent", tool_use_id: "toolu_agent", task_type: "local_agent", description: "look", is_backgrounded: false });
    await waitFor(() => expect(foreground("dm:alex")).toContainEqual(expect.objectContaining({ toolUseId: "toolu_agent" })));
    await telegram.simulateMessage(makeMsg({ senderId: "12345", text: "SECOND" }));
    await waitFor(() => expect(moved()).toContain("toolu_agent"));
    await expectNoChangeFor(() => expect(moved()).toEqual(["toolu_agent"]), 60);
  });

  it("a call the CLI cannot move leaves the message as it was: still sent into the turn, with no note", async () => {
    await boot();
    mockSdk.taskControlResult = "throw";
    await telegram.simulateMessage(makeMsg({ senderId: "12345", text: "FIRST" }));
    await runsCommand("dm:alex");
    await telegram.simulateMessage(makeMsg({ senderId: "12345", text: "SECOND" }));
    await waitFor(() => expect(sessionOf("dm:alex")!.pendingSteers).toHaveLength(1));
    await expectNoChangeFor(() => expect(sessionOf("dm:alex")!.pendingSteers).toHaveLength(1), 60);
    expect(await atBoundary("dm:alex")).toEqual([]);
    release();
    await drainQueue(agent);
    expect(mockSdk.promptsBySession.filter((p) => p.text.includes("SECOND"))).toHaveLength(1);
    expect(telegram.delivered).toEqual([]);
  });
});

describe("what moves nothing", () => {
  const nothingMoves = () => expectNoChangeFor(() => expect(moved()).toEqual([]), 80);

  it("steering off", async () => {
    await boot({ steering: false });
    const id = await spawn("dm:alex");
    await telegram.simulateMessage(makeMsg({ senderId: "12345", text: "FIRST" }));
    await runsCommand("dm:alex");
    await telegram.simulateMessage(makeMsg({ senderId: "12345", text: "SECOND" }));
    agent.webSubsessions()!.message(id, "use plan B", randomUUID());
    await nothingMoves();
  });

  it("a group's message, the owner's own there included", async () => {
    await boot();
    const inGroup = (text: string, senderId: string) => telegram.simulateMessage(makeMsg({ chatId: GROUP, isGroup: true, text, senderId }));
    await inGroup("FIRST", "777");
    await runsCommand(`telegram:${GROUP}`);
    await inGroup("and this?", "777");
    await inGroup("me too", "12345");
    await waitFor(() => expect(sessionOf(`telegram:${GROUP}`)!.pendingSteers.length).toBeGreaterThan(0));
    await nothingMoves();
  });

  it("a group summoned into the owner's conversation", async () => {
    await boot();
    agentInternals(agent).router.summonGroup("telegram", GROUP);
    await telegram.simulateMessage(makeMsg({ chatId: GROUP, isGroup: true, text: "FIRST", senderId: "777" }));
    await runsCommand("dm:alex");
    await telegram.simulateMessage(makeMsg({ chatId: GROUP, isGroup: true, text: "from me", senderId: "12345" }));
    await waitFor(() => expect(sessionOf("dm:alex")!.pendingSteers).toHaveLength(1));
    await nothingMoves();
  });

  it("the owner's words in a summoned group, with a tapback of theirs in private in the same batch; private words in one do", async () => {
    await boot();
    const { router, inboundTurns } = agentInternals(agent) as unknown as {
      router: { summonGroup(channel: string, chatId: string): void; resolve(channel: string, chatId: string, isGroup: boolean): unknown };
      inboundTurns: { handleBatchedMessages(items: unknown[], steer: boolean): Promise<void> };
    };
    router.summonGroup("telegram", GROUP);
    await telegram.simulateMessage(makeMsg({ senderId: "12345", text: "FIRST" }));
    await runsCommand("dm:alex");
    const item = (over: Parameters<typeof makeMsg>[0]) => {
      const message = makeMsg({ senderId: "12345", ...over });
      return { channel: telegram, message, resolution: router.resolve("telegram", message.chatId, message.isGroup === true) };
    };
    const inGroup = item({ chatId: GROUP, isGroup: true, text: "from me" });
    void inboundTurns.handleBatchedMessages([inGroup, item({ chatId: "12345", text: "[reacted]", isReaction: true })], true);
    await waitFor(() => expect(sessionOf("dm:alex")!.pendingSteers).toHaveLength(1));
    await nothingMoves();
    void inboundTurns.handleBatchedMessages([inGroup, item({ chatId: "12345", text: "and this" })], true);
    await waitFor(() => expect(moved()).toEqual(["toolu_slow"]));
  });

  it("a message the model has read: a command it starts after that is left alone", async () => {
    await boot();
    // The model reads SECOND at a tool boundary of the running turn, which then goes on.
    mockSdk.steerEcho = true;
    let boundary!: () => void;
    const reached = new Promise<void>((resolve) => { boundary = resolve; });
    const goesOn = new Promise<void>((resolve) => { const end = release; release = () => { end(); boundary(); resolve(); }; });
    const read = vi.fn();
    mockSdk.responseFn = async (text) => {
      if (!text.includes("SECOND")) { await reached; return "NO_REPLY"; }
      read();
      await goesOn;
      return "NO_REPLY";
    };
    await telegram.simulateMessage(makeMsg({ senderId: "12345", text: "FIRST" }));
    await busyCli("dm:alex");
    await telegram.simulateMessage(makeMsg({ senderId: "12345", text: "SECOND" }));
    await waitFor(() => expect(sessionOf("dm:alex")!.pendingSteers).toHaveLength(1));
    boundary();
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    await runsCommand("dm:alex");
    await nothingMoves();
  });

  it("a message a task has read: the same", async () => {
    await boot();
    const made = agent.subsessions!.spawn("dm:alex", { title: "Work", brief: "Do it." });
    if (!made.ok) throw new Error("not spawned");
    const { id, sessionKey } = made.record;
    await busyCli(sessionKey);
    expect(agent.webSubsessions()!.message(id, "use plan B", randomUUID())).toMatchObject({ ok: true });
    expect((await atBoundary(sessionKey)).join()).toContain("use plan B");
    await runsCommand(sessionKey);
    await nothingMoves();
  });

  it("a scheduled job, a heartbeat or a task's report that comes up while the turn runs", async () => {
    await boot();
    await telegram.simulateMessage(makeMsg({ senderId: "12345", text: "FIRST" }));
    await runsCommand("dm:alex");
    void agent.handleCronMessage('<tomo-event type="cron" name="x">go</tomo-event>', "dm:alex", {});
    void agent.handleCronMessage('<tomo-event type="heartbeat">tick</tomo-event>', "dm:alex", { suppressDelivery: true });
    agentInternals(agent).pendingNotesQueue.queueNote("dm:alex", '<tomo-event type="subsession-report" name="s1#1">done</tomo-event>');
    await nothingMoves();
  });

  it("what a group passes to its own task; the owner's word to that task from the web does", async () => {
    await boot();
    const id = await spawn(`telegram:${GROUP}`);
    expect(agent.subsessions!.relay(id, "the group says hurry")).toMatchObject({ ok: true });
    expect(agent.subsessions!.ownerMessage(`telegram:${GROUP}`, id, "hurry", {})).toMatchObject({ ok: true });
    await nothingMoves();
    expect(agent.webSubsessions()!.message(id, "use plan B", randomUUID(), { groups: true })).toMatchObject({ ok: true });
    await waitFor(() => expect(moved()).toEqual(["toolu_slow"]));
  });

  it("a Stop pressed within the wait", async () => {
    await boot();
    await telegram.simulateMessage(makeMsg({ senderId: "12345", text: "FIRST" }));
    await runsCommand("dm:alex");
    const cancel = vi.spyOn(agentInternals(agent).liveSessionManager.autoBackground, "cancel");
    const waits = vi.spyOn(agentInternals(agent).liveSessionManager.autoBackground, "messageWaits");
    await write("SECOND");
    await waitFor(() => expect(waits).toHaveBeenCalledTimes(1));
    const stopping = agent.stopTurn("dm:alex");
    expect(cancel).toHaveBeenCalledWith("dm:alex");
    expect(moved()).toEqual([]);
    await stopping;
    await nothingMoves();
  });

  it("a compaction waiting to reload the session, which would kill what is moved", async () => {
    await boot();
    await telegram.simulateMessage(makeMsg({ senderId: "12345", text: "FIRST" }));
    await runsCommand("dm:alex");
    const manager = agentInternals(agent).liveSessionManager;
    expect(manager.reserveCompact("dm:alex", "mock-sdk-session-123")).toMatchObject({ ok: true });
    await telegram.simulateMessage(makeMsg({ senderId: "12345", text: "SECOND" }));
    await waitFor(() => expect(sessionOf("dm:alex")!.pendingSteers).toHaveLength(1));
    await nothingMoves();
  });
});
