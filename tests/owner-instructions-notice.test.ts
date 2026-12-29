import { describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, installAgentTestHooks, mockConfig, resetConfig, waitFor, expectNoChangeFor } from "./helpers/agent-harness.js";
import { OwnerNotices } from "../src/agent/owner-notices.js";
import { forgetOwnerInstructions, MAX_NAMES, ownerInstructionsNow, MEMO_MS } from "../src/agent/owner-instructions.js";

installAgentTestHooks();

// When what the owner's CLAUDE.md files import cannot be told, groups lose their
// shell and file tools (group-fs-policy.ts); the owner hears why, once, in their own chat.

describe("groups without tools because the owner's instruction files cannot be told", () => {
  it("the owner is told once, by the owner-only outlet, with the limit and the way back", async () => {
    forgetOwnerInstructions();
    const notifyOwner = vi.spyOn(OwnerNotices.prototype, "notifyOwner").mockResolvedValue(true);
    const sendNotification = vi.spyOn(OwnerNotices.prototype, "sendNotification").mockResolvedValue();
    resetConfig({ tomoHome: mockConfig.tomoHome, identities: [{ name: "alex", channels: { telegram: "12345" }, replyPolicy: "last-active" }] });
    const agent = new Agent();
    agent.addChannel(new MockChannel("telegram"));
    await agent.start();
    const ws = mockConfig.workspaceDir;
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, "CLAUDE.md"), Array.from({ length: MAX_NAMES + 1 }, (_, i) => `@m/${i}.md`).join("\n"));
    for (let i = 0; i < 3; i++) ownerInstructionsNow(ws, homedir(), Date.now() + i * MEMO_MS);
    await waitFor(() => expect(notifyOwner).toHaveBeenCalledTimes(1));
    const text = String(notifyOwner.mock.calls[0]![0]);
    expect(text).toContain("no shell and no file tools");
    expect(text).toContain("20,000");
    await expectNoChangeFor(() => expect(notifyOwner).toHaveBeenCalledTimes(1), 50);
    expect(sendNotification).not.toHaveBeenCalled();
    await agent.stop();
  });

  it("the daemon looks at start, before any group turn: a cause there already is told without one", async () => {
    forgetOwnerInstructions();
    const notifyOwner = vi.spyOn(OwnerNotices.prototype, "notifyOwner").mockResolvedValue(true);
    resetConfig({ tomoHome: mockConfig.tomoHome, identities: [{ name: "alex", channels: { telegram: "12345" }, replyPolicy: "last-active" }] });
    mkdirSync(mockConfig.workspaceDir, { recursive: true });
    writeFileSync(join(mockConfig.workspaceDir, "CLAUDE.md"), Array.from({ length: MAX_NAMES + 1 }, (_, i) => `@m/${i}.md`).join("\n"));
    const agent = new Agent();
    agent.addChannel(new MockChannel("telegram"));
    await agent.start();
    await waitFor(() => expect(notifyOwner).toHaveBeenCalledTimes(1));
    expect(String(notifyOwner.mock.calls[0]![0])).toContain("20,000");
    await agent.stop();
  });
});
