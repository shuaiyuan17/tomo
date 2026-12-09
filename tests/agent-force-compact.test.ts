import { expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("../src/lcm/force-compact.js", async (original) => ({
  ...await original<typeof import("../src/lcm/force-compact.js")>(),
  forceCompactSession: vi.fn(async () => { throw new Error("stubbed compaction"); }),
}));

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
    expect(forceCompactSession).toHaveBeenCalledWith(expect.objectContaining({ sdkSessionId: "mock-sdk-session-123", contextMax: 200_000 }));
    // The mock SDK gives every session one id, so the session is checked by its key.
    expect(hold.mock.calls).toEqual([["telegram:full"]]);
  } finally {
    await agent.stop();
    hold.mockRestore();
  }
});
