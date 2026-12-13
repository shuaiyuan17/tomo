import { describe, expect, it, vi } from "vitest";
import type { CodexOwnerTurnOptions } from "../src/agent/codex-owner-turn.js";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const fixture = vi.hoisted(() => ({ claudeUsed: 100, codex: vi.fn<(input: CodexOwnerTurnOptions) => Promise<string>>() }));
vi.mock("../src/agent/codex-owner-turn.js", async (original) => ({
  ...await original<typeof import("../src/agent/codex-owner-turn.js")>(), runCodexOwnerTurn: fixture.codex,
}));
vi.mock("../src/agent/provider-quotas.js", async (original) => {
  const actual = await original<typeof import("../src/agent/provider-quotas.js")>();
  return { ...actual, ProviderQuotaMonitor: class extends actual.ProviderQuotaMonitor {
    constructor(options: ConstructorParameters<typeof actual.ProviderQuotaMonitor>[0]) {
      super({ ...options, liveClaude: false,
        readClaude: async () => ({ provider: "claude", state: fixture.claudeUsed === 100 ? "exhausted" : "available",
          windows: [{ kind: "weekly", percent: fixture.claudeUsed }] }),
        readCodex: async () => ({ provider: "codex", state: "available", windows: [{ kind: "five_hour", percent: 23 }] }),
      });
    }
  } };
});

import { Agent, MockChannel, drainQueue, installAgentTestHooks, makeMsg, mockConfig, mockSdk, ownerIdentity, resetConfig, waitFor } from "./helpers/agent-harness.js";
import { getOwnerSubscriptionMonitor } from "../src/agent/owner-provider-routing.js";
import { OwnerProviderHistory } from "../src/agent/owner-provider-history.js";

installAgentTestHooks();
const owner = "12345";
const group = "-10001";
const key = "dm:owner";
async function setup(overrides: Parameters<typeof resetConfig>[0] = {}) {
  resetConfig({ identities: [ownerIdentity("owner", { telegram: owner })], subscriptionRouting: { enabled: true, preferred: "claude" }, ...overrides });
  fixture.codex.mockReset();
  fixture.codex.mockImplementation(async (input) => { input.onHandedOff?.(); return "Codex finished"; });
  fixture.claudeUsed = 100;
  await getOwnerSubscriptionMonitor()!.refresh();
  const agent = new Agent();
  const channel = new MockChannel("telegram");
  agent.addChannel(channel);
  const send = async (text: string, chatId = owner) => {
    await channel.simulateMessage(makeMsg({ chatId, text, senderId: owner, senderName: "Test 01", isGroup: chatId === group, isMentioned: chatId === group }));
    await drainQueue(agent);
  };
  return { agent, channel, send, history: new OwnerProviderHistory(mockConfig.sessionsDir) };
}

describe("owner subscriptions through the messaging channel", () => {
  it("finishes on Codex at the Claude weekly limit, returns to Claude with the delivered exchange, and clears it on /new", async () => {
    const { agent, channel, send, history } = await setup();
    try {
      mockSdk.responseFn = () => "Claude finished";
      await send("First private question");
      expect(channel.sent.at(-1)?.text).toBe("Codex finished");
      expect(fixture.codex).toHaveBeenCalledTimes(1);
      expect(mockSdk.promptsBySession).toHaveLength(0);
      expect(history.read(key)).toEqual([{ provider: "codex", input: "First private question", answer: "Codex finished" }]);
      fixture.claudeUsed = 4;
      await getOwnerSubscriptionMonitor()!.refresh();
      await send("What happened last time?");
      expect(channel.sent.at(-1)?.text).toBe("Claude finished");
      expect(fixture.codex).toHaveBeenCalledTimes(1);
      expect(mockSdk.promptsBySession.at(-1)?.text).toContain("Codex finished");
      expect(history.read(key).map((r) => r.provider)).toEqual(["codex", "claude"]);
      await channel.simulateCommand("new", owner, "Test 01", undefined, owner);
      expect(history.read(key)).toEqual([]);
      fixture.claudeUsed = 100;
      await getOwnerSubscriptionMonitor()!.refresh();
      await send("A new chat");
      expect(fixture.codex.mock.lastCall?.[0].history).toEqual([]);
    } finally { await agent.stop(); }
  });

  it("never hands a group message or a summoned group's turn to Codex or the private handoff file", async () => {
    const { agent, channel, send, history } = await setup();
    try {
      mockSdk.responseFn = () => "Group answer";
      await send("Before the group switch", group);
      await channel.simulateCommand("summon", group, "Test 01", undefined, owner);
      await send("After the group switch", group);
      expect(mockSdk.promptsBySession.find((p) => p.text.includes("Before the group switch"))?.sessionKey).toBe("telegram:" + group);
      expect(mockSdk.promptsBySession.find((p) => p.text.includes("After the group switch"))?.sessionKey).toBe(key);
      expect(fixture.codex).not.toHaveBeenCalled();
      expect(history.read(key)).toEqual([]);
    } finally { await agent.stop(); }
  });

  it("keeps a coalesced owner and summoned group batch on Claude even at its weekly limit", async () => {
    const { agent, channel, history } = await setup({ steering: false, passiveGroups: { telegram: [group] } });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    try {
      fixture.claudeUsed = 4;
      await getOwnerSubscriptionMonitor()!.refresh();
      mockSdk.responseFn = async (text) => {
        if (text.includes("Opening private turn")) await gate;
        return "Claude handled the turn";
      };
      await channel.simulateMessage(makeMsg({ chatId: owner, senderId: owner, text: "Opening private turn" }));
      await waitFor(() => expect(mockSdk.promptsBySession.at(-1)?.text).toContain("Opening private turn"));
      fixture.claudeUsed = 100;
      await getOwnerSubscriptionMonitor()!.refresh();
      await channel.simulateCommand("summon", group, "Test 01", undefined, owner);
      await channel.simulateMessage(makeMsg({ chatId: owner, senderId: owner, text: "Private part of mixed batch" }));
      await channel.simulateMessage(makeMsg({ chatId: group, isGroup: true, senderId: "98765", text: "Group part of mixed batch" }));
      release();
      await drainQueue(agent);
      expect(mockSdk.promptsBySession.filter((p) => p.sessionKey === key
        && p.text.includes("Private part of mixed batch") && p.text.includes("Group part of mixed batch"))).toHaveLength(1);
      expect(fixture.codex).not.toHaveBeenCalled();
      expect(JSON.stringify(history.read(key))).not.toContain("mixed batch");
    } finally {
      release();
      await agent.stop();
    }
  });

  it("excludes an answer rejected by the channel from the next provider's handoff", async () => {
    const { agent, channel, send, history } = await setup();
    const rejectDelivery = vi.spyOn(channel, "send").mockRejectedValue(new Error("Channel unavailable"));
    try {
      await send("Private question without a delivered answer");
      expect(rejectDelivery).toHaveBeenCalled();
      expect(fixture.codex).toHaveBeenCalledTimes(1);
      expect(history.read(key)).toEqual([]);
    } finally {
      rejectDelivery.mockRestore();
      await agent.stop();
    }
  });
});
