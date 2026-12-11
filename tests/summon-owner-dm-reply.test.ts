import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import {
  Agent,
  MockChannel,
  drainQueue,
  installAgentTestHooks,
  makeMsg,
  mockSdk,
  resetConfig,
  waitFor,
} from "./helpers/agent-harness.js";

installAgentTestHooks();

// ===== The owner's private message while a group is summoned in =====
//
// A summoned group's turn runs on the owner's dm: session, and its reminder
// says plain text goes to the owner's DM and to reply NO_REPLY otherwise. The
// owner's own DM message can share that turn: coalesced into one batch with
// the group's message, or steered into the group's turn mid-flight. Plain text
// in such a turn DOES reach the owner's DM (pinned below); what lost the
// owner's answer was the framing. The batch called the owner's message a group
// message, the reminder said "reply NO_REPLY", and a block ending in NO_REPLY
// is dropped whole. These tests pin the delivery and the hint that now tells
// the model how to answer the owner in such a turn.

const OWNER_CHAT = "12345";
const GROUP_CHAT = "-100270";

type AgentInstance = InstanceType<typeof Agent>;
interface Internals {
  router: { summonGroup(channel: string, chatId: string): void };
  liveSessionManager: { liveSessions: Map<string, { isBusy(): boolean; pendingSteers: unknown[] }> };
}
const internals = (agent: AgentInstance) => agent as unknown as Internals;

let seq = 0;
const ownerMsg = (text: string) => makeMsg({ id: `o${++seq}`, chatId: OWNER_CHAT, text });
const groupMsg = (text: string) => makeMsg({
  id: `g${++seq}`, chatId: GROUP_CHAT, isGroup: true, isMentioned: true, senderName: "Alice", chatTitle: "Book club", text,
});

function setup(overrides: Parameters<typeof resetConfig>[0] = {}): { agent: AgentInstance; tg: MockChannel } {
  resetConfig({
    identities: [{ name: "shuai", channels: { telegram: OWNER_CHAT }, replyPolicy: "last-active" }],
    passiveGroups: { telegram: [GROUP_CHAT] },
    ...overrides,
  });
  const agent = new Agent();
  const tg = new MockChannel("telegram");
  agent.addChannel(tg);
  return { agent, tg };
}

/** The text of the user message the model received that contains `match`
 *  (a turn's prompt, or a message steered into one). */
const promptWith = (match: string): string => {
  const texts = mockSdk.userContents.map((content) => content.filter((b) => b.type === "text").map((b) => b.text ?? "").join(""));
  const hit = texts.find((t) => t.includes(match));
  expect(hit, `no model turn saw ${match}`).toBeDefined();
  return hit!;
};

/** Hold one turn open on `hold`, let `pile` arrive behind it, then release:
 *  with steering off, what piled up runs as ONE coalesced batch. */
async function coalesce(agent: AgentInstance, tg: MockChannel, pile: ReturnType<typeof makeMsg>[], answer: (text: string) => string): Promise<void> {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  mockSdk.responseFn = async (text) => {
    if (text.includes("HOLD")) { await gate; return "NO_REPLY"; }
    return answer(text);
  };
  await tg.simulateMessage(ownerMsg("HOLD"));
  await waitFor(() => expect(internals(agent).liveSessionManager.liveSessions.get("dm:shuai")?.isBusy()).toBe(true));
  internals(agent).router.summonGroup("telegram", GROUP_CHAT);
  for (const m of pile) await tg.simulateMessage(m);
  release();
  await drainQueue(agent);
}

describe("a batch that mixes the owner's DM with a summoned group's message", () => {
  it("tells the model the untagged messages are the owner's DM, answered in plain text, not ending in NO_REPLY", async () => {
    const { agent, tg } = setup({ steering: false });
    await coalesce(agent, tg, [ownerMsg("OWNER-Q"), groupMsg("GROUP-CHAT")], () => "NO_REPLY");

    const prompt = promptWith("OWNER-Q");
    expect(prompt).toContain("GROUP-CHAT"); // one turn, both messages
    // Not "N messages arrived from this group": the owner's question is not a group message.
    expect(prompt).not.toContain("arrived from this group");
    expect(prompt).toContain("from your owner's private DM (untagged) and summoned groups");
    expect(prompt).toContain("the untagged messages here are your owner's own private DM: answer them in plain text, and don't end that answer with NO_REPLY");
    expect(prompt).not.toContain("reply NO_REPLY unless");
    await agent.stop();
  });

  it("delivers the turn's plain text to the owner's DM, never to the group", async () => {
    const { agent, tg } = setup({ steering: false });
    await coalesce(agent, tg, [groupMsg("GROUP-CHAT"), ownerMsg("OWNER-Q")], (text) => (text.includes("OWNER-Q") ? "DM-ANSWER" : "NO_REPLY"));

    expect(tg.delivered.filter((d) => d.text === "DM-ANSWER").map((d) => d.chatId)).toEqual([OWNER_CHAT]);
    expect(tg.delivered.filter((d) => d.chatId === GROUP_CHAT)).toEqual([]);
    await agent.stop();
  });

  it("drops an answer that ends in NO_REPLY: why the hint says not to", async () => {
    const { agent, tg } = setup({ steering: false });
    await coalesce(agent, tg, [ownerMsg("OWNER-Q"), groupMsg("GROUP-CHAT")], (text) => (text.includes("OWNER-Q") ? "DM-ANSWER\n\nNO_REPLY" : "NO_REPLY"));

    expect(tg.delivered.filter((d) => d.text.includes("DM-ANSWER"))).toEqual([]);
    await agent.stop();
  });
});

describe("the owner's DM steered into a summoned group's turn", () => {
  it("is told to answer in plain text, and that answer reaches the owner's DM", async () => {
    const { agent, tg } = setup({ steering: true });
    mockSdk.steerEcho = true;
    mockSdk.responseFn = async () => "NO_REPLY";
    await tg.simulateMessage(ownerMsg("SEED"));
    await drainQueue(agent);
    internals(agent).router.summonGroup("telegram", GROUP_CHAT);

    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    mockSdk.responseFn = async (text) => {
      if (text.includes("GROUP-LONG")) { await gate; return "NO_REPLY"; }
      if (text.includes("OWNER-MIDTURN")) return "DM-ANSWER";
      return "NO_REPLY";
    };
    await tg.simulateMessage(groupMsg("GROUP-LONG"));
    const live = () => internals(agent).liveSessionManager.liveSessions.get("dm:shuai");
    await waitFor(() => expect(live()?.isBusy()).toBe(true));
    await tg.simulateMessage(ownerMsg("OWNER-MIDTURN"));
    await waitFor(() => expect(live()!.pendingSteers).toHaveLength(1));
    release();
    await drainQueue(agent);

    // The group's turn told the model "reply NO_REPLY"; the owner's message
    // joining it says otherwise for this one.
    expect(promptWith("GROUP-LONG")).toContain("reply NO_REPLY unless you have a private side-note for them, or your owner's own private message (untagged) is in this turn too");
    expect(promptWith("OWNER-MIDTURN")).toContain("Answer this one in plain text (it goes to the private DM), not ending in NO_REPLY.");
    await waitFor(() => expect(tg.delivered.filter((d) => d.text === "DM-ANSWER").map((d) => d.chatId)).toEqual([OWNER_CHAT]));
    expect(tg.delivered.filter((d) => d.chatId === GROUP_CHAT)).toEqual([]);
    await agent.stop();
  });
});
