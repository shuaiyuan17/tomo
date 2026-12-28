import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const { Agent, MockChannel, installAgentTestHooks, mockConfig, resetConfig } = await import("./helpers/agent-harness.js");
const { markNothingSent } = await import("../src/channels/types.js");
const { log } = await import("../src/logger.js");

installAgentTestHooks();

/**
 * A reply the channel refused twice (OwnerNotices.tellReplyUndelivered): the
 * owner hears of it in private, on another of their chats, without the
 * reply's text; once per reply is the turn runner's (per-block-delivery.test.ts).
 */

type Notices = { tellReplyUndelivered(sessionKey: string, channelName: string): Promise<void> };
const noticesOf = (agent: InstanceType<typeof Agent>): Notices => (agent as unknown as { parts: { ownerNotices: Notices } }).parts.ownerNotices;

class RefusingChannel extends MockChannel {
  attempts = 0;
  override async send(): Promise<undefined> {
    this.attempts++;
    throw markNothingSent(new Error("403: Forbidden"));
  }
}

const OWNER = { name: "alex", telegram: ["111"], imessage: ["alex@example.com"] };

async function agentWith(...channels: InstanceType<typeof MockChannel>[]): Promise<InstanceType<typeof Agent>> {
  const agent = new Agent();
  for (const channel of channels) agent.addChannel(channel);
  await agent.start();
  return agent;
}

describe("a reply refused twice", () => {
  it("in the owner's conversation: told on the owner's other chat, never on the one that refused it, and without the reply", async () => {
    resetConfig({ owner: OWNER });
    const telegram = new MockChannel("telegram"), imessage = new MockChannel("imessage");
    const agent = await agentWith(telegram, imessage);
    await noticesOf(agent).tellReplyUndelivered("dm:alex", "telegram");
    expect(telegram.sent).toEqual([]);
    expect(imessage.sent.map((m) => m.chatId)).toEqual(["alex@example.com"]);
    expect(imessage.sent[0]!.text).toMatch(/could not be delivered on Telegram/);
    await agent.stop();
  });

  it("points at the web UI's history only when the web UI is on", async () => {
    resetConfig({ owner: OWNER });
    const imessage = new MockChannel("imessage");
    const agent = await agentWith(new MockChannel("telegram"), imessage);
    await noticesOf(agent).tellReplyUndelivered("dm:alex", "telegram");
    const config = mockConfig as { web?: unknown };
    const before = config.web;
    config.web = { enabled: true };
    try {
      await noticesOf(agent).tellReplyUndelivered("dm:alex", "telegram");
    } finally {
      config.web = before;
    }
    expect(imessage.sent.map((m) => /web UI/.test(m.text ?? ""))).toEqual([false, true]);
    await agent.stop();
  });

  it("in the owner's conversation with no other chat up: nothing more", async () => {
    resetConfig({ owner: OWNER });
    const telegram = new MockChannel("telegram");
    const agent = await agentWith(telegram);
    await noticesOf(agent).tellReplyUndelivered("dm:alex", "telegram");
    expect(telegram.sent).toEqual([]);
    await agent.stop();
  });

  it("in a group: the owner is told in private which group, without the reply, never in another chat", async () => {
    resetConfig({ owner: OWNER, channelAllowlists: { telegram: ["-100555"] } });
    const telegram = new MockChannel("telegram"), imessage = new MockChannel("imessage");
    const agent = await agentWith(telegram, imessage);
    await noticesOf(agent).tellReplyUndelivered("telegram:-100555", "telegram");
    const sent = [...telegram.sent, ...imessage.sent];
    expect(sent).toHaveLength(1);
    expect(["111", "alex@example.com"]).toContain(sent[0]!.chatId);
    expect(sent[0]!.text).toMatch(/A reply in group telegram:-100555 could not be delivered: Telegram refused it twice/);
    await agent.stop();
  });

  it("in a sub-session, a space or a legacy DM key: nothing", async () => {
    resetConfig({ owner: OWNER });
    const telegram = new MockChannel("telegram"), imessage = new MockChannel("imessage");
    const agent = await agentWith(telegram, imessage);
    await noticesOf(agent).tellReplyUndelivered("task:abc", "telegram");
    await noticesOf(agent).tellReplyUndelivered("space:abc", "telegram");
    await noticesOf(agent).tellReplyUndelivered("telegram:111", "telegram");
    expect([...telegram.sent, ...imessage.sent]).toEqual([]);
    await agent.stop();
  });

  it("while Tomo stops: nothing, the turn was torn down by the stop", async () => {
    resetConfig({ owner: OWNER });
    const imessage = new MockChannel("imessage");
    const agent = await agentWith(new MockChannel("telegram"), imessage);
    (agent as unknown as { state: { stopping: boolean } }).state.stopping = true;
    await noticesOf(agent).tellReplyUndelivered("dm:alex", "telegram");
    expect(imessage.sent).toEqual([]);
    (agent as unknown as { state: { stopping: boolean } }).state.stopping = false;
    await agent.stop();
  });

  it("a notice that fails too is logged, does not throw, and starts nothing else", async () => {
    resetConfig({ owner: OWNER });
    const imessage = new RefusingChannel("imessage");
    const agent = await agentWith(new MockChannel("telegram"), imessage);
    vi.mocked(log.warn).mockClear();
    await expect(noticesOf(agent).tellReplyUndelivered("dm:alex", "telegram")).resolves.toBeUndefined();
    expect(imessage.attempts).toBe(1);
    expect(vi.mocked(log.warn).mock.calls.some(([, msg]) => typeof msg === "string" && /reply was not delivered/.test(msg))).toBe(true);
    await agent.stop();
  });
});
