import { describe, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import {
  Agent,
  MockChannel,
  agentEnv,
  drainQueue,
  installAgentTestHooks,
  makeMsg,
  mockSdk,
  ownerIdentity,
  resetConfig,
  seedSession,
} from "./helpers/agent-harness.js";

installAgentTestHooks();

/**
 * Continuity turns are silent. A heartbeat is free time the harness hands the
 * agent; nobody asked it a question, so nothing it writes as the turn's own
 * output reaches a chat. To message the owner it calls `send_message`.
 *
 * Silence is enforced in code (`processContinuity` sets `suppressDelivery`),
 * not asked of the model: per-block delivery ships each block as it
 * completes, so a heartbeat that narrates, calls a tool and only then answers
 * `NO_REPLY` would already have put the narration on the owner's phone, and a
 * sent message cannot be recalled.
 *
 * These tests assert which session the heartbeat ran on (what the routing
 * rules are about) plus silence, rather than reading routing off a delivered
 * message.
 */
describe("continuity delivery", () => {
  /** Session keys the mock SDK saw the continuity prompt on. */
  const continuitySessions = () => mockSdk.promptsBySession
    .filter((p) => p.text.includes("Free time."))
    .map((p) => p.sessionKey);

  // "Good morning!" is an unbidden greeting, the shape silence exists to
  // stop. Formatting and attachments are not a loophole: suppression is
  // decided by the turn's delivery policy, before anything inspects the
  // content. A NO_REPLY heartbeat stays silent too.
  it.each([
    ["plain text", () => "Good morning!"],
    ["multi-line text with a MEDIA attachment", (imagePath: string) => `first thought\nsecond detail MEDIA:"${imagePath}"`],
    ["a NO_REPLY answer", () => "NO_REPLY"],
  ])("runs on the first DM session and delivers none of the turn's own text: %s", async (_label, response) => {
    resetConfig({ identities: [ownerIdentity("shuai", { telegram: "12345" })] });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    const imagePath = join(agentEnv.tmpDir, "continuity-captioned-photo.png");
    writeFileSync(imagePath, "fake image");

    await seedSession(agent, tg);
    mockSdk.promptsBySession = [];
    mockSdk.responseFn = () => response(imagePath);

    await agent.handleContinuity("System: Free time.");

    // Routed to the owner's DM session, and nothing left the machine.
    expect(continuitySessions()).toEqual(["dm:shuai"]);
    expect(tg.sent).toHaveLength(0);

    await agent.stop();
  });

  it("falls back to the channel: session when no identity is configured", async () => {
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    mockSdk.responseFn = () => "Continuity thought";

    await tg.simulateMessage(makeMsg({ chatId: "12345", text: "Hi" }));
    await drainQueue(agent);
    tg.clearDelivered();
    mockSdk.promptsBySession = [];

    await agent.handleContinuity("System: Free time.");

    expect(continuitySessions()).toEqual(["telegram:12345"]);
    expect(tg.sent).toHaveLength(0);

    await agent.stop();
  });

  it("skips group-only sessions", async () => {
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    mockSdk.responseFn = () => "Should not arrive";

    // Only a group session exists (negative chatId)
    await tg.simulateMessage(makeMsg({
      chatId: "-100group",
      text: "@tomo hi",
      isGroup: true,
      isMentioned: true,
      senderName: "Alice",
    }));
    await drainQueue(agent);
    tg.clearDelivered();

    // No private session exists — the heartbeat must skip entirely, not run
    // the turn on the group session (that would leak the continuity prompt
    // into the group's context).
    const continuityTurn = vi.fn(() => "Should not arrive");
    mockSdk.responseFn = continuityTurn;

    await agent.handleContinuity("System: Free time.");

    expect(continuityTurn).not.toHaveBeenCalled();
    expect(tg.sent).toHaveLength(0);

    await agent.stop();
  });

  /**
   * Every delivered message must reach the transcript, or it is invisible
   * to recall_conversation. A heartbeat's own text is never delivered, so
   * what a heartbeat sends through `send_message` is what must be recorded.
   */
  it("records what a heartbeat sends via send_message, and nothing it merely wrote", async () => {
    resetConfig({
      identities: [ownerIdentity("shuai", { telegram: "12345" })],
    });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    mockSdk.responseFn = () => "seeded";
    await tg.simulateMessage(makeMsg({ chatId: "12345", text: "Hi" }));
    await drainQueue(agent);
    tg.clearDelivered();

    // The turn writes this as its own output. It goes nowhere.
    mockSdk.responseFn = () => "Heads up: your flight check-in opens in an hour.";
    await agent.handleContinuity("System: Free time.");

    expect(tg.sent).toHaveLength(0);
    expect(agent.recallSource("dm:shuai").search({ query: "flight check-in" })).toHaveLength(0);

    // The same thought, sent the way a heartbeat is supposed to send it.
    const result = await agent.toolPorts.send.sendToSession("shuai", "Your flight check-in opens in an hour.");
    expect(result.ok).toBe(true);
    expect(tg.sent.map((m) => m.text)).toEqual(["Your flight check-in opens in an hour."]);

    const recorded = agent.recallSource("dm:shuai").search({ query: "flight check-in" });
    expect(recorded).toHaveLength(1);
    expect(recorded[0].role).toBe("assistant");
    expect(recorded[0].channel).toBe("telegram");

    await agent.stop();
  });

});
