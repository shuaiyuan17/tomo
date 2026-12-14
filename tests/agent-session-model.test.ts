import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, drainQueue, installAgentTestHooks, makeMsg, mockConfig, mockSdk, resetConfig } from "./helpers/agent-harness.js";

installAgentTestHooks();

// The model a Claude session is opened with, through the agent's own wiring
// (Agent.modelForSession, the manager's getModelOverride): what the SDK's
// query() is handed for the owner's turn.

const OWNER = { identities: [{ name: "owner", channels: { telegram: "12345" }, replyPolicy: "last-active" as const }] };
const GPT = "openai/gpt-6.1-sol";

async function modelOfOwnerTurn(config: Record<string, unknown>): Promise<unknown> {
  resetConfig({ ...OWNER, ...config });
  const before = mockSdk.optionsBySession.length;
  const agent = new Agent();
  const tg = new MockChannel("telegram");
  agent.addChannel(tg);
  await tg.simulateMessage(makeMsg({ chatId: "12345", text: "Hi" }));
  await drainQueue(agent);
  const opened = mockSdk.optionsBySession.slice(before).filter((o) => o.sessionKey === "dm:owner");
  await agent.stop();
  expect(opened).toHaveLength(1);
  return opened[0].options.model;
}

describe("the model the owner's Claude session is opened with", () => {
  it("is the session's override exactly, with the OpenCode switch off", async () => {
    expect(await modelOfOwnerTurn({ sessionModelOverrides: { "dm:owner": "claude-sonnet-5-5" } })).toBe("claude-sonnet-5-5");
    // Whatever the override holds: nothing is judged here with the switch off,
    // also when the models are listed.
    expect(await modelOfOwnerTurn({ sessionModelOverrides: { "dm:owner": GPT } })).toBe(GPT);
    expect(await modelOfOwnerTurn({ sessionModelOverrides: { "dm:owner": GPT }, runtimes: { opencode: { enabled: false, models: [GPT] } } })).toBe(GPT);
    expect(await modelOfOwnerTurn({})).toBe(mockConfig.model);
  });

  it("is never a provider/model id with the switch on: the default model instead", async () => {
    const on = { opencode: { enabled: true, models: [GPT] } };
    // Listed, on the owner's key: OpenCode's to run, and this build has no OpenCode session.
    expect(await modelOfOwnerTurn({ sessionModelOverrides: { "dm:owner": GPT }, runtimes: on })).toBe(mockConfig.model);
    // Not listed.
    expect(await modelOfOwnerTurn({ sessionModelOverrides: { "dm:owner": "openai/other" }, runtimes: on })).toBe(mockConfig.model);
    // A Claude override is still the override.
    expect(await modelOfOwnerTurn({ sessionModelOverrides: { "dm:owner": "claude-sonnet-5-5" }, runtimes: on })).toBe("claude-sonnet-5-5");
  });
});
