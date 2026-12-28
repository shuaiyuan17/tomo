import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, agentInternals, drainQueue, installAgentTestHooks, makeMsg, mockConfig, mockSdk, resetConfig, waitFor } from "./helpers/agent-harness.js";
import { WebChannel } from "../src/channels/web.js";
import { rawSessionKey } from "../src/sessions/keys.js";
import { webSessionId } from "../src/web/owner.js";

// The browser's Stop, end to end: the web channel names the session, the
// agent stops the turn running on it. Stop is the owner's control: a group's
// members have none.

installAgentTestHooks();

const OWNER_CHAT = "12345";
const GROUP_CHAT = "-100777";
const GROUP = rawSessionKey("telegram", GROUP_CHAT);
const OWNER = "dm:alex";

let agent: Agent | undefined;
afterEach(async () => { await agent?.stop(); agent = undefined; });

function boot(): { agent: Agent; tg: MockChannel; web: WebChannel } {
  resetConfig({ identities: [{ name: "alex", channels: { telegram: OWNER_CHAT }, replyPolicy: "last-active" }], tomoHome: mockConfig.tomoHome });
  agent = new Agent();
  const made = agent;
  const tg = new MockChannel("telegram");
  const web = new WebChannel(mockConfig.owner, undefined, { ownerKey: () => OWNER, sessionKeys: () => [OWNER, GROUP], stop: (key) => made.stopTurn(key) });
  agent.addChannel(tg); agent.addChannel(web);
  return { agent, tg, web };
}

const groupMsg = (text: string) => makeMsg({ chatId: GROUP_CHAT, text, isGroup: true, isMentioned: true, senderId: "555", senderName: "Robin", chatTitle: "Book Club" });
/** Every model turn waits until released. */
function holdTurns(): () => void {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  mockSdk.responseFn = async () => { await held; return "too late"; };
  return release;
}

describe("Stop from the web", () => {
  it("stops a summoned group's turn on the owner's conversation, and the group hears nothing", async () => {
    const { agent, tg, web } = boot();
    await tg.simulateMessage(makeMsg({ chatId: OWNER_CHAT, senderId: OWNER_CHAT, text: "seed" }));
    await drainQueue(agent);
    agentInternals(agent).router.summonGroup("telegram", GROUP_CHAT);
    tg.delivered = [];
    const release = holdTurns();
    await tg.simulateMessage(groupMsg("@tomo what is it?"));
    await waitFor(() => expect(mockSdk.promptsBySession.filter((p) => p.sessionKey === OWNER)).toHaveLength(2));

    await expect(web.stopOwnerTurn()).resolves.toEqual({ stopped: true, outcome: "stopped" });
    expect(mockSdk.interrupts).toBe(1);
    release();
    await drainQueue(agent);
    expect(tg.delivered).toEqual([]);
    expect(mockSdk.promptsBySession.every((p) => p.sessionKey === OWNER)).toBe(true);
  });

  it("stops a group's own turn by the group's conversation id, and nothing reaches the group", async () => {
    const { agent, tg, web } = boot();
    const release = holdTurns();
    await tg.simulateMessage(groupMsg("@tomo what is it?"));
    await waitFor(() => expect(mockSdk.promptsBySession.filter((p) => p.sessionKey === GROUP)).toHaveLength(1));

    await expect(web.stopOwnerTurn(webSessionId(GROUP))).resolves.toEqual({ stopped: true, outcome: "stopped" });
    expect(mockSdk.interrupts).toBe(1);
    release();
    await drainQueue(agent);
    expect(tg.delivered).toEqual([]);
    // The owner's conversation was not touched.
    await expect(web.stopOwnerTurn()).resolves.toEqual({ stopped: false, outcome: "nothing-running" });
  });
});
