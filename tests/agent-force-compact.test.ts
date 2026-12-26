import { expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("../src/lcm/force-compact.js", async (original) => ({
  ...await original<typeof import("../src/lcm/force-compact.js")>(),
  forceCompactSession: vi.fn(async () => { throw new Error("stubbed compaction"); }),
}));

import { mkdirSync } from "node:fs";
import { ForceCompactor } from "../src/agent/force-compactor.js";
import { appendCompactTrigger } from "../src/lcm/compact.js";
import { LiveSessionManager } from "../src/agent/live-session-manager.js";
import { forceCompactSession } from "../src/lcm/force-compact.js";
import { Agent, MockChannel, drainQueue, installAgentTestHooks, makeMsg, mockConfig, mockSdk, resetConfig, waitFor } from "./helpers/agent-harness.js";

installAgentTestHooks();

// force-compactor.test.ts covers the compactor; this is the wire from a real
// turn's context reading to it.
it("a turn that ends past lcm.forceCompactAtPct starts the forced compaction of its session", async () => {
  resetConfig({ lcm: { ...mockConfig.lcm, forceCompactAtPct: 90 } as typeof mockConfig.lcm });
  const hold = vi.spyOn(LiveSessionManager.prototype, "holdForForceCompact");
  const agent = new Agent();
  const channel = new MockChannel("telegram");
  agent.addChannel(channel);
  await agent.start();
  try {
    await channel.simulateMessage(makeMsg({ chatId: "other" }));
    await channel.simulateMessage(makeMsg({ chatId: "full" }));
    await drainQueue(agent);
    expect(forceCompactSession).not.toHaveBeenCalled();

    mockSdk.contextUsage = { totalTokens: 190_000, maxTokens: 200_000 };
    await channel.simulateMessage(makeMsg({ chatId: "full" }));
    await waitFor(() => expect(forceCompactSession).toHaveBeenCalledOnce());
    expect(forceCompactSession).toHaveBeenCalledWith(expect.objectContaining({ sdkSessionId: "mock-sdk-session-123", contextMax: 200_000, provenOver: false, archiveUnclear: false }));
    // The mock SDK gives every session one id, so the session is checked by its key.
    expect(hold.mock.calls).toEqual([["telegram:full"]]);
  } finally {
    await agent.stop();
    hold.mockRestore();
  }
});

it("a compact from elsewhere (`tomo lcm`) is told to the forced compactor", async () => {
  const noted = vi.spyOn(ForceCompactor.prototype, "noteCompacted");
  const agent = new Agent();
  const channel = new MockChannel("telegram");
  agent.addChannel(channel);
  await agent.start();
  try {
    await channel.simulateMessage(makeMsg({ chatId: "full" }));
    await drainQueue(agent);
    expect(noted).not.toHaveBeenCalled();
    mkdirSync(mockConfig.sdkSessionsDir, { recursive: true });
    appendCompactTrigger("mock-sdk-session-123", mockConfig.sdkSessionsDir, "compact");
    await channel.simulateMessage(makeMsg({ chatId: "full" }));
    await waitFor(() => expect(noted).toHaveBeenCalledWith("telegram:full"));
  } finally {
    await agent.stop();
    noted.mockRestore();
  }
});

it("a session left refused shows as blocked until its time, and the turn that comes then starts a compaction", async () => {
  const maybeStart = vi.spyOn(ForceCompactor.prototype, "maybeStart");
  // Before the agent is built: the compactor takes its clock then.
  const now = vi.spyOn(Date, "now");
  const report = {
    beforeTokens: 190_000, afterTokens: 180_000, contextMax: 200_000, pruned: null, summarized: [], archived: [], usageCapped: 0, usageCurrent: false,
    reachedSafe: false, ok: false, errors: ["no summary"], summaryUnavailable: { reason: "limit", unclear: false },
  };
  vi.mocked(forceCompactSession).mockReset().mockResolvedValue(report);
  resetConfig({ lcm: { ...mockConfig.lcm, forceCompactAtPct: 95 } as typeof mockConfig.lcm });
  const agent = new Agent();
  const channel = new MockChannel("telegram");
  agent.addChannel(channel);
  await agent.start();
  try {
    mockSdk.contextUsage = { totalTokens: 100_000, maxTokens: 200_000 };
    await channel.simulateMessage(makeMsg({ chatId: "full" }));
    await drainQueue(agent);
    const compactor = maybeStart.mock.contexts[0] as ForceCompactor;
    const refused = async () => {
      mockSdk.nextResult = { subtype: "success", is_error: true, result: "Prompt is too long" };
      await channel.simulateMessage(makeMsg({ chatId: "full" }));
      await drainQueue(agent);
      await compactor.running("telegram:full");
    };
    await refused();
    expect(forceCompactSession).toHaveBeenCalledTimes(1);
    const block = compactor.blocked("telegram:full");
    expect(block).toMatchObject({ reason: "waiting-for-summary" });
    await refused();
    expect(forceCompactSession).toHaveBeenCalledTimes(1);

    now.mockReturnValue(block!.until!);
    expect(compactor.blocked("telegram:full")).toBeUndefined();
    await refused();
    expect(forceCompactSession).toHaveBeenCalledTimes(2);
  } finally {
    now.mockRestore();
    await agent.stop();
    maybeStart.mockRestore();
  }
});
