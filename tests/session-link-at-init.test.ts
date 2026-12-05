import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, drainQueue, installAgentTestHooks, makeMsg, mockSdk, resetConfig } from "./helpers/agent-harness.js";

installAgentTestHooks();

// Issue #627: a new conversation's SDK session link was stored only at its
// first turn's result, so a daemon that died in that turn lost it.
describe("a new conversation's SDK session link", () => {
  it("is in the registry once the first turn's init arrives, while that turn is still running", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tomo-link-at-init-"));
    resetConfig({ identities: [{ name: "shuai", channels: { telegram: "12345" }, replyPolicy: "last-active" }], sdkSessionsDir: dir });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    mockSdk.responseFn = async () => { await gate; return "done"; };
    try {
      await tg.simulateMessage(makeMsg({ chatId: "12345", senderId: "12345", text: "hello" }));
      await vi.waitFor(() => expect(mockSdk.promptsBySession).toHaveLength(1));
      // The id is chosen by the harness and given to the SDK.
      const id = mockSdk.optionsBySession[0].options.sessionId as string;
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
      expect(mockSdk.optionsBySession[0].options.resume).toBeUndefined();
      expect(agent.sdkSessionIdFor("dm:shuai")).toBeUndefined();
      // The CLI writes the transcript, then says init.
      writeFileSync(join(dir, `${id}.jsonl`), "{}\n");
      mockSdk.queryControllers[0].pushEvent({ type: "system", subtype: "init", mcp_servers: [] });
      await vi.waitFor(() => expect(agent.sdkSessionIdFor("dm:shuai")).toBe(id));
    } finally {
      release();
      await drainQueue(agent);
      await agent.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
