import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, agentInternals, drainQueue, installAgentTestHooks, makeMsg, mockSdk, resetConfig } from "./helpers/agent-harness.js";
import type { OwnerAction } from "../src/owner-actions/note.js";

// Which turns are told what the owner did by hand in the app, through the Agent's own wiring.

installAgentTestHooks();

const OWNER_CHAT = "12345";
const GROUP_CHAT = "-100270";
const SPACE_MADE: OwnerAction = { kind: "space", id: "c1", label: "Drafts", aspect: "exists", before: null, after: "there", did: "created" };
const TOLD = 'Space "Drafts": created';

function setup(): { agent: InstanceType<typeof Agent>; tg: MockChannel } {
  resetConfig({ identities: [{ name: "shuai", channels: { telegram: OWNER_CHAT }, replyPolicy: "last-active" }] });
  const agent = new Agent();
  const tg = new MockChannel("telegram");
  agent.addChannel(tg);
  return { agent, tg };
}
const ownerMsg = (text: string) => makeMsg({ chatId: OWNER_CHAT, text });
const groupMsg = (text: string) => makeMsg({ chatId: GROUP_CHAT, isGroup: true, isMentioned: true, senderName: "Alice", chatTitle: "Book club", text });
const promptOf = (mark: string) => mockSdk.promptsBySession.filter((p) => p.text.includes(mark)).map((p) => p.text).join("\n");

describe("what the owner did in the app", () => {
  it("starts no turn, and rides the owner's next one, once", async () => {
    const { agent, tg } = setup();
    agent.ownerActions.record(SPACE_MADE);
    await drainQueue(agent);
    expect(mockSdk.promptsBySession).toEqual([]);
    await tg.simulateMessage(ownerMsg("FIRST")); await drainQueue(agent);
    await tg.simulateMessage(ownerMsg("SECOND")); await drainQueue(agent);
    expect(promptOf("FIRST")).toContain(TOLD);
    expect(promptOf("SECOND")).not.toContain(TOLD);
    await agent.stop();
  });

  it("is kept from a group, summoned or not, and waits for the owner", async () => {
    const { agent, tg } = setup();
    agent.ownerActions.record(SPACE_MADE);
    await tg.simulateMessage(groupMsg("@tomo OWN-SESSION")); await drainQueue(agent);
    agentInternals(agent).router.summonGroup("telegram", GROUP_CHAT);
    await tg.simulateMessage(groupMsg("@tomo SUMMONED")); await drainQueue(agent);
    agentInternals(agent).router.dismissGroup("telegram", GROUP_CHAT);
    await tg.simulateMessage(ownerMsg("OWNER")); await drainQueue(agent);
    expect(promptOf("OWN-SESSION")).not.toBe("");
    expect(promptOf("SUMMONED")).not.toBe("");
    expect(promptOf("OWN-SESSION") + promptOf("SUMMONED")).not.toContain("Drafts");
    expect(promptOf("OWNER")).toContain(TOLD);
    await agent.stop();
  });

  it("is told again after a restart in the middle of the turn that had it", async () => {
    const { agent } = setup();
    agent.ownerActions.record(SPACE_MADE);
    expect(agentInternals(agent).drainPendingNotes("dm:shuai")).toContain(TOLD);
    const next = new Agent();
    const tg = new MockChannel("telegram");
    next.addChannel(tg);
    await tg.simulateMessage(ownerMsg("AFTER")); await drainQueue(next);
    expect(promptOf("AFTER")).toContain(TOLD);
    await next.stop(); await agent.stop();
  });
});
