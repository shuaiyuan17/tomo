import { describe, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { SteerDeclinedError } from "../src/agent/sdk-result.js";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import {
  Agent,
  MockChannel,
  SessionStore,
  agentEnv,
  drainQueue,
  installAgentTestHooks,
  makeMsg,
  mockConfig,
  mockSdk,
  ownerIdentity,
  resetConfig,
  seedSession,
  waitFor,
} from "./helpers/agent-harness.js";

installAgentTestHooks();

const PING = "Something new for you. Open the app to read it.";
const OWNER_KEY = "dm:shuai";

/** The web channel as the doorbell sees it: serving the owner's conversation, or not. */
class FakeWeb extends MockChannel {
  serving = true;
  constructor() { super("web"); }
  ownerConversationServing(): boolean { return this.serving; }
}

async function setup(mode: "chat" | "app" | "app-only", opts: { web?: "serving" | "down" | "absent" } = {}) {
  resetConfig({ identities: [ownerIdentity("shuai", { telegram: "12345" })], proactiveDelivery: mode });
  const agent = new Agent();
  const tg = new MockChannel("telegram");
  agent.addChannel(tg);
  const web = new FakeWeb();
  if (opts.web !== "absent") {
    web.serving = opts.web !== "down";
    agent.addChannel(web);
  }
  await seedSession(agent, tg);
  return { agent, tg, web };
}

function lastAssistant(): { content: string; channel?: string } | undefined {
  const messages = new SessionStore(mockConfig.sessionsDir, 50, mockConfig.sdkSessionsDir).get(OWNER_KEY).messages;
  return [...messages].reverse().find((m) => m.role === "assistant") as { content: string; channel?: string } | undefined;
}

/** Ring what is waiting to ring now, instead of after the gather delay. */
async function ringNow(agent: Agent): Promise<void> {
  await (agent as unknown as { doorbell: { flush(): Promise<void> } }).doorbell.flush();
}

describe("proactiveDelivery: chat (the default)", () => {
  it("delivers a scheduled job's reply to the chat in full, as before, and never pings", async () => {
    const { agent, tg, web } = await setup("chat");
    mockSdk.responseFn = () => "Daily briefing";

    await agent.handleCronMessage("Morning briefing", OWNER_KEY);
    await ringNow(agent);

    expect(tg.sent.map((m) => m.text)).toEqual(["Daily briefing"]);
    expect(web.sent).toEqual([]);
    expect(lastAssistant()).toMatchObject({ content: "Daily briefing", channel: "telegram" });
    await agent.stop();
  });

  it("sends a send_message and a notice to the chat in full", async () => {
    const { agent, tg } = await setup("chat");

    await expect(agent.sendToSession("owner", "heartbeat note")).resolves.toMatchObject({ ok: true });
    await agent.notifyOwner("login expired" as never);
    await ringNow(agent);

    expect(tg.sent.map((m) => m.text)).toEqual(["heartbeat note", "login expired"]);
    await agent.stop();
  });
});

describe("proactiveDelivery: app", () => {
  it("records a scheduled job's reply in the conversation and sends the chat only the ping", async () => {
    const { agent, tg } = await setup("app");
    mockSdk.responseFn = () => "Daily briefing: three meetings";

    await agent.handleCronMessage("Morning briefing", OWNER_KEY);

    // The text never reached the chat; the conversation (what the app reads) has it.
    expect(tg.sent).toEqual([]);
    expect(lastAssistant()).toMatchObject({ content: "Daily briefing: three meetings", channel: "app" });

    await ringNow(agent);
    expect(tg.sent).toEqual([expect.objectContaining({ chatId: "12345", text: PING })]);
    expect(tg.sent[0]!.text).not.toContain("Daily briefing");
    await agent.stop();
  });

  it("rings once for several messages close together", async () => {
    const { agent, tg } = await setup("app");
    mockSdk.responseFn = () => "one";
    await agent.handleCronMessage("job one", OWNER_KEY);
    mockSdk.responseFn = () => "two";
    await agent.handleCronMessage("job two", OWNER_KEY);
    await agent.sendToSession("owner", "three");

    await ringNow(agent);
    expect(tg.sent.map((m) => m.text)).toEqual([PING]);
    await agent.stop();
  });

  it("routes a send_message from outside the owner's own turn, and says so in the tool result", async () => {
    const { agent, tg } = await setup("app");

    const result = await agent.sendToSession("owner", "report: the build is green");

    expect(result.ok).toBe(true);
    expect((result as { note?: string }).note).toContain("app and web UI");
    expect(tg.sent).toEqual([]);
    expect(lastAssistant()).toMatchObject({ content: "[proactive] report: the build is green", channel: "app" });
    await ringNow(agent);
    expect(tg.sent.map((m) => m.text)).toEqual([PING]);
    await agent.stop();
  });

  it("still sends pictures to the chat, without the text, and mirrors them into the app", async () => {
    const { agent, tg, web } = await setup("app");
    const mirrored: string[] = [];
    (web as unknown as { mirrorMedia: (k: string, r: string, p: string) => void }).mirrorMedia = (_k, _r, p) => { mirrored.push(p); };
    const imagePath = join(agentEnv.tmpDir, "chart.png");
    writeFileSync(imagePath, "fake image");

    const result = await agent.sendToSession("owner", `the chart MEDIA:"${imagePath}"`);

    expect(result.ok).toBe(true);
    expect(tg.delivered).toEqual([{ chatId: "12345", text: "", photo: imagePath, sticker: undefined }]);
    expect(mirrored).toEqual([imagePath]);
    expect(lastAssistant()?.content).toBe(`[proactive] the chart MEDIA:"${imagePath}"`);
    await ringNow(agent);
    expect(tg.sent.map((m) => m.text)).toEqual(["", PING]);
    await agent.stop();
  });

  it("leaves a send_message during the owner's own turn in the chat (a reply, not proactive)", async () => {
    const { agent, tg } = await setup("app");
    let sendResult: unknown;
    mockSdk.responseFn = async () => {
      sendResult = await agent.sendToSession("owner", "part of my answer", OWNER_KEY);
      return "and the rest";
    };

    await tg.simulateMessage(makeMsg({ chatId: "12345", text: "what's up?" }));
    await drainQueue(agent);
    await ringNow(agent);

    expect(sendResult).toMatchObject({ ok: true });
    expect(tg.sent.map((m) => m.text)).toEqual(["part of my answer", "and the rest"]);
    await agent.stop();
  });

  it("leaves the reply to the owner's own message in the chat", async () => {
    const { agent, tg } = await setup("app");
    mockSdk.responseFn = () => "hello back";

    await tg.simulateMessage(makeMsg({ chatId: "12345", text: "hello" }));
    await drainQueue(agent);
    await ringNow(agent);

    expect(tg.sent.map((m) => m.text)).toEqual(["hello back"]);
    await agent.stop();
  });

  it("records an owner notice in the conversation and pings", async () => {
    const { agent, tg } = await setup("app");

    await expect(agent.notifyOwner("login expired" as never)).resolves.toBe(true);

    expect(tg.sent).toEqual([]);
    expect(lastAssistant()).toMatchObject({ content: "[proactive] login expired", channel: "app" });
    await ringNow(agent);
    expect(tg.sent.map((m) => m.text)).toEqual([PING]);
    await agent.stop();
  });

  it("sends a notice to the chat in full when it cannot be recorded in the conversation", async () => {
    const { agent, tg } = await setup("app");
    const sessions = (agent as unknown as { sessions: { append: (...args: unknown[]) => void } }).sessions;
    vi.spyOn(sessions, "append").mockImplementation(() => { throw new Error("ENOSPC"); });

    await expect(agent.notifyOwner("disk full" as never)).resolves.toBe(true);
    await ringNow(agent);

    expect(tg.sent.map((m) => m.text)).toEqual(["disk full"]);
    await agent.stop();
  });

  it("falls back to the chat in full while the web UI is not serving", async () => {
    const { agent, tg } = await setup("app", { web: "down" });
    mockSdk.responseFn = () => "Daily briefing";

    await agent.handleCronMessage("Morning briefing", OWNER_KEY);
    await agent.sendToSession("owner", "heartbeat note");
    await agent.notifyOwner("login expired" as never);
    await ringNow(agent);

    expect(tg.sent.map((m) => m.text)).toEqual(["Daily briefing", "heartbeat note", "login expired"]);
    expect(lastAssistant()?.channel).toBe("telegram");
    await agent.stop();
  });

  it("falls back to the chat in full with no web channel at all", async () => {
    const { agent, tg } = await setup("app", { web: "absent" });
    mockSdk.responseFn = () => "Daily briefing";

    await agent.handleCronMessage("Morning briefing", OWNER_KEY);
    await ringNow(agent);

    expect(tg.sent.map((m) => m.text)).toEqual(["Daily briefing"]);
    await agent.stop();
  });

  it("routes a background turn the SDK started after a turn ended", async () => {
    const { agent, tg } = await setup("app");
    const request = (agent as unknown as { backgroundTurns: { createUnownedTurnRequest(key: string): { onBlock(b: string): Promise<void>; resolve(r: string): Promise<void> } } })
      .backgroundTurns.createUnownedTurnRequest(OWNER_KEY);

    await request.onBlock("the subagent finished: all tests pass");
    await request.resolve("the subagent finished: all tests pass");

    expect(tg.sent).toEqual([]);
    expect(lastAssistant()).toMatchObject({ content: "the subagent finished: all tests pass", channel: "app" });
    await ringNow(agent);
    expect(tg.sent.map((m) => m.text)).toEqual([PING]);
    await agent.stop();
  });

  it("keeps the owner's own message out of a routed turn: it waits and is answered in the chat", async () => {
    const { agent, tg } = await setup("app");
    const live = () => (agent as unknown as { liveSessionManager: { liveSessions: Map<string, { isBusy(): boolean; pendingSteers: unknown[] }> } })
      .liveSessionManager.liveSessions.get(OWNER_KEY)!;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    mockSdk.responseFn = async (text) => {
      if (text.includes("Morning briefing")) { await gate; return "Daily briefing"; }
      return "dinner is at seven";
    };

    const job = agent.handleCronMessage("Morning briefing", OWNER_KEY);
    await waitFor(() => expect(live().isBusy()).toBe(true));
    await tg.simulateMessage(makeMsg({ chatId: "12345", text: "when is dinner?" }));
    await new Promise((r) => setTimeout(r, 50));
    expect(live().pendingSteers).toHaveLength(0);

    release();
    await job;
    await drainQueue(agent);
    await ringNow(agent);

    // The briefing went to the app (the ping), the answer to the owner's message to the chat.
    expect(tg.sent.map((m) => m.text)).toEqual(["dinner is at seven", PING]);
    await agent.stop();
  });

  it("stamps a routed scheduled job's prompt with the chat's channel, as before", async () => {
    const { agent } = await setup("app");
    let prompt = "";
    mockSdk.responseFn = (text) => { prompt = text; return "ok"; };

    await agent.handleCronMessage("Morning briefing", OWNER_KEY);

    expect(prompt).toMatch(/\[telegram /);
    await agent.stop();
  });

  it("sends a routed send_message to the chat in full when the conversation cannot be written", async () => {
    const { agent, tg } = await setup("app");
    const sessions = (agent as unknown as { sessions: { append: (...args: unknown[]) => void } }).sessions;
    vi.spyOn(sessions, "append").mockImplementation(() => { throw new Error("ENOSPC"); });

    const result = await agent.sendToSession("owner", "report: the build is green");
    await ringNow(agent);

    expect(result.ok).toBe(true);
    expect((result as { note?: string }).note).toContain("could not be written");
    // In full, and no ping after it.
    expect(tg.sent.map((m) => m.text)).toEqual(["report: the build is green"]);
    await agent.stop();
  });

  it("leaves a group's scheduled job in the group", async () => {
    const { agent, tg } = await setup("app");
    mockSdk.responseFn = () => "seeded";
    await tg.simulateMessage(makeMsg({ chatId: "-100group", text: "@tomo hi", isGroup: true, isMentioned: true }));
    await drainQueue(agent);
    tg.clearDelivered();
    tg.sent = [];
    mockSdk.responseFn = () => "group digest";

    await agent.handleCronMessage("Group digest", "telegram:-100group");
    await ringNow(agent);

    expect(tg.sent.map((m) => [m.chatId, m.text])).toEqual([["-100group", "group digest"]]);
    await agent.stop();
  });

  it("records a scheduled job's error in the conversation, so the ping points at something", async () => {
    const { agent, tg } = await setup("app");
    mockSdk.responseFn = () => "API Error: 529 overloaded";

    await expect(agent.handleCronMessage("Morning briefing", OWNER_KEY)).resolves.toBe(false);

    expect(tg.sent).toEqual([]);
    expect(lastAssistant()).toMatchObject({ channel: "app" });
    expect(lastAssistant()!.content).toContain("[error]");
    await ringNow(agent);
    expect(tg.sent.map((m) => m.text)).toEqual([PING]);
    await agent.stop();
  });

  it("records a background turn's error in the conversation", async () => {
    const { agent, tg } = await setup("app");
    const request = (agent as unknown as { backgroundTurns: { createUnownedTurnRequest(key: string): { resolve(r: string): Promise<void> } } })
      .backgroundTurns.createUnownedTurnRequest(OWNER_KEY);

    await request.resolve("API Error: 529 overloaded");

    expect(lastAssistant()).toMatchObject({ channel: "app" });
    expect(lastAssistant()!.content).toContain("[error]");
    await ringNow(agent);
    expect(tg.sent.map((m) => m.text)).toEqual([PING]);
    await agent.stop();
  });

  it("mirrors a scheduled job's picture into the app, as for the chat", async () => {
    const { agent, tg, web } = await setup("app");
    const mirrored: string[] = [];
    (web as unknown as { mirrorMedia: (k: string, r: string, p: string) => void }).mirrorMedia = (_k, _r, p) => { mirrored.push(p); };
    const imagePath = join(agentEnv.tmpDir, "chart.png");
    writeFileSync(imagePath, "fake image");
    mockSdk.responseFn = () => `the chart MEDIA:"${imagePath}"`;

    await agent.handleCronMessage("Weekly chart", OWNER_KEY);

    expect(mirrored).toEqual([imagePath]);
    expect(tg.delivered.filter((d) => d.photo)).toEqual([{ chatId: "12345", text: "", photo: imagePath, sticker: undefined }]);
    await agent.stop();
  });

  it("sends a routed turn's reply to the chat in full, without the ping, when it cannot be recorded", async () => {
    const { agent, tg } = await setup("app");
    const sessions = (agent as unknown as { sessions: { append: (...args: unknown[]) => void } }).sessions;
    vi.spyOn(sessions, "append").mockImplementation(() => { throw new Error("ENOSPC"); });
    mockSdk.responseFn = () => "Daily briefing";

    await agent.handleCronMessage("Morning briefing", OWNER_KEY);
    await ringNow(agent);

    expect(tg.sent.map((m) => m.text)).toEqual(["Daily briefing"]);
    await agent.stop();
  });

  it("does the same for a background turn, without throwing", async () => {
    const { agent, tg } = await setup("app");
    const sessions = (agent as unknown as { sessions: { append: (...args: unknown[]) => void } }).sessions;
    vi.spyOn(sessions, "append").mockImplementation(() => { throw new Error("ENOSPC"); });
    const request = (agent as unknown as { backgroundTurns: { createUnownedTurnRequest(key: string): { onBlock(b: string): Promise<void>; resolve(r: string): Promise<void> } } })
      .backgroundTurns.createUnownedTurnRequest(OWNER_KEY);

    await expect(request.onBlock("the subagent finished")).resolves.toBeUndefined();
    await request.resolve("the subagent finished");
    await new Promise((r) => setTimeout(r, 10));
    await ringNow(agent);

    expect(tg.sent.map((m) => m.text)).toEqual(["the subagent finished"]);
    await agent.stop();
  });

  it("refuses a steer at injection while a routed turn is in flight", async () => {
    const { agent } = await setup("app");
    const refuses = () => (agent as unknown as { liveSessionManager: { deps: { refusesSteer(k: string): boolean } } })
      .liveSessionManager.deps.refusesSteer(OWNER_KEY);
    let during: boolean | undefined;
    mockSdk.responseFn = () => { during = refuses(); return "Daily briefing"; };

    await agent.handleCronMessage("Morning briefing", OWNER_KEY);

    expect(during).toBe(true);
    expect(refuses()).toBe(false);
    await agent.stop();
  });

  it("sends a fallback without the record's delivery markers", async () => {
    const { agent, tg } = await setup("app");
    const internals = agent as unknown as {
      sessions: { append: (...args: unknown[]) => void };
      deliveryRouting: { appendAssistantRecord(key: string, content: string, channel: string): void };
    };
    vi.spyOn(internals.sessions, "append").mockImplementation(() => { throw new Error("ENOSPC"); });

    internals.deliveryRouting.appendAssistantRecord(OWNER_KEY, 'the chart\n[delivery failed] MEDIA:"/tmp/chart.png"', "app");
    internals.deliveryRouting.appendAssistantRecord(OWNER_KEY, "[delivery failed] a caption", "app");
    internals.deliveryRouting.appendAssistantRecord(OWNER_KEY, '[delivery failed] MEDIA:"/tmp/only.png"', "app");
    await new Promise((r) => setTimeout(r, 10));

    expect(tg.sent.map((m) => m.text)).toEqual(["the chart", "a caption"]);
    await agent.stop();
  });

  it("declines a steer that reaches the live session while a routed turn runs", async () => {
    const { agent } = await setup("app");
    const manager = (agent as unknown as { liveSessionManager: {
      runWithRetry(req: { key: string; prompt: string; steer?: boolean }): Promise<string>;
      liveSessions: Map<string, { isBusy(): boolean; pendingSteers: unknown[] }>;
    } }).liveSessionManager;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    mockSdk.responseFn = async (text) => {
      if (text.includes("Morning briefing")) { await gate; return "Daily briefing"; }
      return "ok";
    };

    const job = agent.handleCronMessage("Morning briefing", OWNER_KEY);
    await waitFor(() => expect(manager.liveSessions.get(OWNER_KEY)!.isBusy()).toBe(true));
    // Past the batcher's check, as a message is after its awaits: refused at injection.
    await expect(manager.runWithRetry({ key: OWNER_KEY, prompt: "when is dinner?", steer: true }))
      .rejects.toBeInstanceOf(SteerDeclinedError);
    expect(manager.liveSessions.get(OWNER_KEY)!.pendingSteers).toHaveLength(0);

    release();
    await job;
    await agent.stop();
  });

  it("never edits or unsends the ping when no match is given", async () => {
    const { agent, tg } = await setup("app");
    const edited: string[] = [];
    Object.assign(tg, {
      recentMessages: () => [
        { id: "ping-1", text: PING, fromMe: true, timestamp: 2 },
        { id: "mine-1", text: "the report", fromMe: true, timestamp: 1 },
      ],
      editMessage: async (_chat: string, id: string) => { edited.push(id); },
      unsendMessage: async (_chat: string, id: string) => { edited.push(`unsend:${id}`); },
    });

    await agent.editSentMessage("owner", "the corrected report");
    await agent.unsendMessage("owner");

    expect(edited).toEqual(["mine-1", "unsend:mine-1"]);
    await agent.stop();
  });

  it("routes sendNotification like any notice", async () => {
    const { agent, tg } = await setup("app");

    await agent.sendNotification("a new version is out" as never);

    expect(tg.sent).toEqual([]);
    expect(lastAssistant()).toMatchObject({ content: "[proactive] a new version is out", channel: "app" });
    await ringNow(agent);
    expect(tg.sent.map((m) => m.text)).toEqual([PING]);
    await agent.stop();
  });

  it("leaves a job pinned to a chat, and one with a group audience, in the chat", async () => {
    const { agent, tg } = await setup("app");
    mockSdk.responseFn = () => "pinned";
    await agent.handleCronMessage("pinned job", OWNER_KEY, { deliveryTarget: { channelName: "telegram", chatId: "12345" } });
    mockSdk.responseFn = () => "for the group";
    await agent.handleCronMessage("group job", OWNER_KEY, { audiences: ["telegram:-100group"] });
    await ringNow(agent);

    expect(tg.sent.map((m) => m.text)).toEqual(["pinned", "for the group"]);
    await agent.stop();
  });

  it("pins nothing for a restatement of a routed turn, so it is routed too", async () => {
    const { agent } = await setup("app");
    const calls: Array<{ deliveryTarget?: unknown }> = [];
    const internals = agent as unknown as {
      handleCronMessage: (m: string, k: string, o: { deliveryTarget?: unknown }) => Promise<boolean>;
      backgroundTurns: { restateUndeliveredReply: (k: string, t: unknown) => void };
      doorbell: { route(t: unknown): { channel: unknown; chatId: string } };
    };
    // The restate turn goes through the agent's own entry, as every other scheduled turn does.
    internals.handleCronMessage = async (_m, _k, o) => { calls.push(o); return true; };
    const tg = new MockChannel("telegram");
    internals.backgroundTurns.restateUndeliveredReply(OWNER_KEY, internals.doorbell.route({ channel: tg, chatId: "12345" }));
    internals.backgroundTurns.restateUndeliveredReply(OWNER_KEY, { channel: tg, chatId: "12345" });

    expect(calls[0]!.deliveryTarget).toBeUndefined();
    expect(calls[1]!.deliveryTarget).toEqual({ channelName: "telegram", chatId: "12345" });
    await agent.stop();
  });

  it("sends nothing, records nothing and rings nothing for a send_message that is only NO_REPLY", async () => {
    const { agent, tg, web } = await setup("app");
    const pendingNotes = vi.spyOn(agent as unknown as { queuePendingNote(key: string, note: string): void }, "queuePendingNote");
    const before = lastAssistant();

    const result = await agent.sendToSession("owner", "  NO_REPLY\n");
    await ringNow(agent);

    expect(result).toMatchObject({ ok: true });
    expect((result as { note?: string }).note).toContain("nothing was sent");
    expect(tg.sent).toEqual([]);
    expect(web.sent).toEqual([]);
    expect(lastAssistant()).toEqual(before);
    expect(pendingNotes).not.toHaveBeenCalled();
    await agent.stop();
  });

  it("keeps a lone NO_REPLY a relay turn sends out of the conversation (a sub-session's message reaching the owner)", async () => {
    // A task's task_reply wakes a silent task-relay turn on the owner's
    // session; that turn's own text is dropped, so it speaks through
    // send_message, which the doorbell routes to the app.
    const { agent, tg } = await setup("app");
    mockSdk.responseFn = async () => {
      await agent.sendToSession("owner", "Progress: the sub-session is halfway.", OWNER_KEY);
      await agent.sendToSession("owner", "NO_REPLY", OWNER_KEY);
      return "NO_REPLY";
    };

    await (agent as unknown as { backgroundTurns: { processContinuity(prompt: string, key: string, audiences: undefined, turnKind: string, usageSource: string): Promise<unknown> } })
      .backgroundTurns.processContinuity("a sub-session sent a message", OWNER_KEY, undefined, "relay", "task-relay");
    await drainQueue(agent);
    await ringNow(agent);

    const messages = new SessionStore(mockConfig.sessionsDir, 50, mockConfig.sdkSessionsDir).get(OWNER_KEY).messages;
    const routed = messages.filter((m) => m.role === "assistant" && (m as { channel?: string }).channel === "app").map((m) => m.content);
    expect(routed).toEqual(["[proactive] Progress: the sub-session is halfway."]);
    expect(tg.sent.map((m) => m.text)).toEqual([PING]);
    await agent.stop();
  });

  it("records a delegated turn's progress block but not its closing NO_REPLY block (already so on the turn path)", async () => {
    const { agent, tg } = await setup("app");
    mockSdk.responseFn = () => ["Progress: half done.", "NO_REPLY"];

    await expect(agent.delegateToSession("owner", "tell them how it is going", "task:s1")).resolves.toMatchObject({ ok: true });
    await waitFor(() => expect(lastAssistant()).toMatchObject({ content: "Progress: half done.", channel: "app" }));
    await drainQueue(agent);
    await ringNow(agent);

    expect(lastAssistant()).toMatchObject({ content: "Progress: half done.", channel: "app" });
    expect(tg.sent.map((m) => m.text)).toEqual([PING]);
    await agent.stop();
  });

  it("still routes a send_message that only mentions NO_REPLY or ends with it after real words", async () => {
    const { agent, tg } = await setup("app");

    await expect(agent.sendToSession("owner", "Progress: half the tests pass.\n\nNO_REPLY")).resolves.toMatchObject({ ok: true });
    expect(lastAssistant()).toMatchObject({ content: "[proactive] Progress: half the tests pass.\n\nNO_REPLY", channel: "app" });
    await expect(agent.sendToSession("owner", "The job answered NO_REPLY, so the group heard nothing.")).resolves.toMatchObject({ ok: true });
    expect(lastAssistant()).toMatchObject({ content: "[proactive] The job answered NO_REPLY, so the group heard nothing.", channel: "app" });

    await ringNow(agent);
    expect(tg.sent.map((m) => m.text)).toEqual([PING]);
    await agent.stop();
  });

  it("sends a pending ping when Tomo stops", async () => {
    const { agent, tg } = await setup("app");
    await agent.sendToSession("owner", "report");
    expect(tg.sent).toEqual([]);

    await agent.stop();

    expect(tg.sent.map((m) => m.text)).toEqual([PING]);
  });
});

describe("proactiveDelivery: app-only", () => {
  it("records the message in the conversation and sends the chat nothing", async () => {
    const { agent, tg } = await setup("app-only");
    mockSdk.responseFn = () => "Daily briefing";

    await agent.handleCronMessage("Morning briefing", OWNER_KEY);
    await agent.notifyOwner("login expired" as never);
    await ringNow(agent);

    expect(tg.sent).toEqual([]);
    expect(lastAssistant()).toMatchObject({ content: "[proactive] login expired", channel: "app" });
    await agent.stop();
  });

  it("keeps a send_message that is only NO_REPLY out of the conversation, while a real one is recorded", async () => {
    const { agent, tg } = await setup("app-only");

    await agent.sendToSession("owner", "report: the build is green");
    await agent.sendToSession("owner", "NO_REPLY");
    await ringNow(agent);

    expect(tg.sent).toEqual([]);
    expect(lastAssistant()).toMatchObject({ content: "[proactive] report: the build is green", channel: "app" });
    await agent.stop();
  });
});
