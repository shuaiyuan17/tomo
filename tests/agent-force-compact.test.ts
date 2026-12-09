import { expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("../src/lcm/force-compact.js", async (original) => ({
  ...await original<typeof import("../src/lcm/force-compact.js")>(),
  forceCompactSession: vi.fn(async () => { throw new Error("stubbed compaction"); }),
}));

import { forceCompactSession } from "../src/lcm/force-compact.js";
import { Agent, MockChannel, drainQueue, installAgentTestHooks, makeMsg, mockConfig, mockSdk, resetConfig, waitFor } from "./helpers/agent-harness.js";

installAgentTestHooks();

// force-compactor.test.ts covers the compactor; this is the wire from a real
// turn's context reading to it.
it("a turn that ends past lcm.forceCompactAtPct starts the forced compaction of its session", async () => {
  resetConfig({ lcm: { ...mockConfig.lcm, forceCompactAtPct: 90 } as typeof mockConfig.lcm });
  const agent = new Agent();
  const channel = new MockChannel("telegram");
  agent.addChannel(channel);
  await agent.start();
  try {
    await channel.simulateMessage(makeMsg());
    await drainQueue(agent);
    expect(forceCompactSession).not.toHaveBeenCalled();

    mockSdk.contextUsage = { totalTokens: 190_000, maxTokens: 200_000 };
    await channel.simulateMessage(makeMsg());
    await waitFor(() => expect(forceCompactSession).toHaveBeenCalledOnce());
    expect(forceCompactSession).toHaveBeenCalledWith(expect.objectContaining({ contextMax: 200_000 }));
  } finally {
    await agent.stop();
  }
});
