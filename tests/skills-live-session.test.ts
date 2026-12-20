import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Agent, MockChannel, drainQueue, installAgentTestHooks, makeMsg, mockSdk, resetConfig } from "./helpers/agent-harness.js";
import { config } from "../src/config.js";

installAgentTestHooks();

/** Skills through the real Agent and LiveSession, against the mock SDK: reloaded between turns, listed for the Study. */
const owner = () => resetConfig({ identities: [{ name: "shuai", channels: { telegram: "12345" }, replyPolicy: "last-active" }] });
const addSkill = (name: string) => {
  const dir = join(config.workspaceDir, ".claude", "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: test\n---\n`);
};
async function ownerChat() {
  owner();
  const agent = new Agent();
  const tg = new MockChannel("telegram");
  agent.addChannel(tg);
  const say = async (text: string) => { await tg.simulateMessage(makeMsg({ chatId: "12345", senderId: "12345", text })); await drainQueue(agent); };
  return { agent, say };
}

describe("skills in a live session", () => {
  it("a skill added between messages is reloaded before the next one reaches the model, once", async () => {
    const { agent, say } = await ownerChat();
    await say("hello");
    await say("nothing new");
    expect(mockSdk.skillReloads).toEqual([]);
    addSkill("weekly-review");
    const before = mockSdk.promptsBySession.length;
    await say("use the new skill");
    expect(mockSdk.skillReloads).toEqual([{ promptsBefore: before }]);
    expect(mockSdk.promptsBySession.at(-1)!.text).toContain("use the new skill");
    await say("again");
    expect(mockSdk.skillReloads).toHaveLength(1);
    expect(mockSdk.queryControllers).toHaveLength(1); // the same session: no restart, no new session
    await agent.stop();
  });

  it("an SDK without reloadSkills changes nothing: the turn runs", async () => {
    mockSdk.reloadSkillsSupported = false;
    const { agent, say } = await ownerChat();
    await say("hello");
    addSkill("weekly-review");
    await say("next");
    expect(mockSdk.promptsBySession.at(-1)!.text).toContain("next");
    await agent.stop();
  });

  it("lists the owner's live session's skills, without Claude Code's own commands; nothing without a live session", async () => {
    const { agent, say } = await ownerChat();
    expect(await agent.mcpWeb.readOwnerSkills()).toBeUndefined();
    await say("hello");
    expect(await agent.mcpWeb.readOwnerSkills()).toBeNull(); // this SDK cannot say
    mockSdk.commands = [
      { name: "compact", description: "Claude Code's own", argumentHint: "", builtin: true },
      { name: "weekly-review", description: "Review the week", argumentHint: "" },
      { name: "demo-plugin:plug-skill", description: "From a plugin", argumentHint: "" },
    ];
    expect(await agent.mcpWeb.readOwnerSkills()).toEqual({ truncated: false, skills: [
      { name: "weekly-review", description: "Review the week", plugin: null },
      { name: "demo-plugin:plug-skill", description: "From a plugin", plugin: "demo-plugin" },
    ] });
    await agent.stop();
  });
});
