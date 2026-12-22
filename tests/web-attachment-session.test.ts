import { describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, drainQueue, installAgentTestHooks, makeMsg, mockConfig, mockSdk, resetConfig, agentInternals } from "./helpers/agent-harness.js";
import { webOutgoingMedia } from "../src/cli/start.js";
import { log } from "../src/logger.js";

installAgentTestHooks();

const GROUP_CHAT_ID = "-100270";
const OWNER_KEY = "dm:shuai";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

// The store the daemon gives the web channel, asked while a turn is in flight
// on the owner's session: what it may file depends on who that turn is for.
describe("the daemon's web store judges by the turn in flight", () => {
  it("files a Shelf picture on the owner's own turn and refuses it on a summoned group's", async () => {
    resetConfig({ identities: [{ name: "shuai", channels: { telegram: "12345" }, replyPolicy: "last-active" }], passiveGroups: { telegram: [GROUP_CHAT_ID] } });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    const store = await webOutgoingMedia(agent, mockConfig.workspaceDir, log);
    expect(store).toBeDefined();
    const shelf = join(mockConfig.workspaceDir, "shelf", "look.png");
    mkdirSync(join(shelf, ".."), { recursive: true });
    writeFileSync(shelf, PNG);

    const outcomes: string[] = [];
    mockSdk.responseFn = () => {
      try { store!.file(OWNER_KEY, ["r"], shelf); outcomes.push("filed"); } catch (err) { outcomes.push((err as { code?: string }).code ?? String(err)); }
      return "ok";
    };

    await tg.simulateMessage(makeMsg({ chatId: "12345", text: "send the look" }));
    await drainQueue(agent);
    expect(outcomes).toEqual(["filed"]);

    agentInternals(agent).router.summonGroup("telegram", GROUP_CHAT_ID);
    await tg.simulateMessage(makeMsg({ chatId: GROUP_CHAT_ID, text: "@tomo send the look", isGroup: true, isMentioned: true, senderName: "Alice" }));
    await drainQueue(agent);
    expect(outcomes).toEqual(["filed", "private"]);

    await agent.stop();
  });
});
