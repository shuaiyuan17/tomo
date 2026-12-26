import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import {
  Agent,
  MockChannel,
  drainQueue,
  installAgentTestHooks,
  makeMsg,
  mockSdk,
  resetConfig,
  waitFor,
} from "./helpers/agent-harness.js";

installAgentTestHooks();

const OWNER_CHAT = "12345";
const GROUP_CHAT = "iMessage;+;group123";
const GROUP_KEY = `imessage:${GROUP_CHAT}`;
/**
 * 19:02 PST: the limit below resets at 10:30pm, and the one after it at 3:30am.
 * A day well after the one the suite runs on: the setup turns run on the real clock, and must be in the past.
 */
const T0 = Date.parse("2040-01-16T03:02:00Z");
const RESET_1 = Date.parse("2040-01-16T06:30:00Z");
const RESET_2 = Date.parse("2040-01-16T11:30:00Z");
const LIMIT_1 = "You've hit your 5-hour limit · resets 10:30pm (America/Los_Angeles)";
const LIMIT_2 = "You've hit your 5-hour limit · resets 3:30am (America/Los_Angeles)";
const MINUTE = 60_000;

/** Owner DM on telegram, a passive iMessage group with one quiet turn behind it. The clock is faked from here on. */
async function setup(): Promise<{ agent: Agent; tg: MockChannel; im: MockChannel }> {
  resetConfig({
    identities: [{ name: "owner", channels: { telegram: OWNER_CHAT }, replyPolicy: "last-active" }],
  });
  const agent = new Agent();
  const tg = new MockChannel("telegram");
  const im = new MockChannel("imessage");
  agent.addChannel(tg);
  agent.addChannel(im);
  mockSdk.responseFn = () => "hi";
  await tg.simulateMessage(makeMsg({ chatId: OWNER_CHAT, text: "hello" }));
  mockSdk.responseFn = () => "NO_REPLY";
  await im.simulateMessage(makeMsg({ chatId: GROUP_CHAT, text: "chatter", isGroup: true, chatTitle: "Book Club" }));
  await drainQueue(agent);
  tg.clearDelivered();
  im.clearDelivered();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  vi.setSystemTime(T0);
  return { agent, tg, im };
}

function failNextTurnWith(text: string): void {
  mockSdk.responseFn = () => [];
  mockSdk.nextResult = { subtype: "success", is_error: true, result: text };
}

async function groupMessageThatHitsTheLimit(agent: Agent, im: MockChannel, text: string, limit = LIMIT_1): Promise<void> {
  failNextTurnWith(limit);
  await im.simulateMessage(makeMsg({ chatId: GROUP_CHAT, text, isGroup: true, isMentioned: true, chatTitle: "Book Club" }));
  await drainQueue(agent);
}

const groupPrompts = () => mockSdk.promptsBySession.filter((p) => p.sessionKey === GROUP_KEY).map((p) => p.text);
const wakePrompts = () => groupPrompts().filter((p) => p.includes('name="limit-wake"'));

async function advanceTo(ts: number, agent: Agent): Promise<void> {
  await vi.advanceTimersByTimeAsync(ts - Date.now());
  await drainQueue(agent);
}

describe("a group whose turns failed on a usage limit", () => {
  it("is woken once after the reset: one turn, the reply in the group, the missed messages not repeated", async () => {
    const { agent, im } = await setup();

    await groupMessageThatHitsTheLimit(agent, im, "is the steak a filet?");
    await vi.advanceTimersByTimeAsync(MINUTE);
    await groupMessageThatHitsTheLimit(agent, im, "anyone there?");
    await vi.advanceTimersByTimeAsync(MINUTE);
    await groupMessageThatHitsTheLimit(agent, im, "hello??");
    expect(im.delivered).toEqual([]);
    expect(wakePrompts()).toEqual([]);

    // Until the reset: nothing.
    mockSdk.responseFn = () => "Sorry for the late answer: yes, a filet.";
    await advanceTo(RESET_1 - 1000, agent);
    expect(wakePrompts()).toEqual([]);

    await advanceTo(RESET_1 + 2 * MINUTE, agent);
    await waitFor(() => expect(wakePrompts()).toHaveLength(1));
    await waitFor(() => expect(im.delivered.map((d) => d.text)).toEqual(["Sorry for the late answer: yes, a filet."]));
    expect(im.delivered[0]!.chatId).toBe(GROUP_CHAT);
    const wake = wakePrompts()[0]!;
    expect(wake).toContain("usage limit");
    expect(wake).toContain("has reset");
    expect(wake).toContain("about 3 hours ago");
    expect(wake).toContain("NO_REPLY");
    // The messages reached the model with their own turns; the wake does not carry them again.
    for (const text of ["is the steak a filet?", "anyone there?", "hello??"]) {
      expect(groupPrompts().filter((p) => p.includes(text))).toHaveLength(1);
      expect(wake).not.toContain(text);
    }

    // One wake, not one per message, and no more later.
    await advanceTo(RESET_1 + 26 * 60 * MINUTE, agent);
    expect(wakePrompts()).toHaveLength(1);
    expect(im.delivered).toHaveLength(1);

    await agent.stop();
  });

  it("a wake that answers NO_REPLY sends nothing", async () => {
    const { agent, im } = await setup();
    await groupMessageThatHitsTheLimit(agent, im, "nice photo");
    mockSdk.responseFn = () => "NO_REPLY";
    await advanceTo(RESET_1 + 2 * MINUTE, agent);
    await waitFor(() => expect(wakePrompts()).toHaveLength(1));
    await drainQueue(agent);
    expect(im.delivered).toEqual([]);
    await agent.stop();
  });

  it("a wake that hits the limit again waits for the new reset, runs once more, and never twice for one reset", async () => {
    const { agent, im } = await setup();
    await groupMessageThatHitsTheLimit(agent, im, "is the steak a filet?");

    // The wake after the 10:30pm reset is told the limit is hit again, until 3:30am.
    failNextTurnWith(LIMIT_2);
    await advanceTo(RESET_1 + 2 * MINUTE, agent);
    await waitFor(() => expect(wakePrompts()).toHaveLength(1));
    await drainQueue(agent);
    expect(im.delivered).toEqual([]);

    // Not before 3:30am, however long that is.
    await advanceTo(RESET_2 - MINUTE, agent);
    expect(wakePrompts()).toHaveLength(1);

    // At 3:30am it is tried once more; the limit is still on, with the same reset named.
    failNextTurnWith(LIMIT_2);
    await advanceTo(RESET_2 + 2 * MINUTE, agent);
    await waitFor(() => expect(wakePrompts()).toHaveLength(2));
    await drainQueue(agent);
    await advanceTo(RESET_2 + 12 * 60 * MINUTE, agent);
    expect(wakePrompts()).toHaveLength(2);
    expect(im.delivered).toEqual([]);

    await agent.stop();
  });

  it("someone writing after the reset is answered by their own turn, and no wake follows", async () => {
    const { agent, im } = await setup();
    await groupMessageThatHitsTheLimit(agent, im, "is the steak a filet?");
    await advanceTo(RESET_1 + 10_000, agent);
    mockSdk.responseFn = () => "Yes, and sorry I missed the earlier ones.";
    await im.simulateMessage(makeMsg({ chatId: GROUP_CHAT, text: "back now?", isGroup: true, isMentioned: true, chatTitle: "Book Club" }));
    await drainQueue(agent);
    expect(im.delivered).toHaveLength(1);

    await advanceTo(RESET_1 + 60 * MINUTE, agent);
    expect(wakePrompts()).toEqual([]);
    expect(im.delivered).toHaveLength(1);
    await agent.stop();
  });

  it("a group nobody addressed Tomo in is not woken", async () => {
    const { agent, im } = await setup();
    failNextTurnWith(LIMIT_1);
    await im.simulateMessage(makeMsg({ chatId: GROUP_CHAT, text: "nice steak", isGroup: true, chatTitle: "Book Club" }));
    await drainQueue(agent);
    // The chatter did start a turn, and that turn failed on the limit.
    expect(groupPrompts().filter((p) => p.includes("nice steak"))).toHaveLength(1);
    mockSdk.responseFn = () => "late";
    await advanceTo(RESET_1 + 60 * MINUTE, agent);
    expect(wakePrompts()).toEqual([]);
    expect(im.delivered).toEqual([]);
    await agent.stop();
  });

  it("the owner's own session is not woken: only a group's", async () => {
    const { agent, tg } = await setup();
    failNextTurnWith(LIMIT_1);
    await tg.simulateMessage(makeMsg({ chatId: OWNER_CHAT, text: "are you there?" }));
    await drainQueue(agent);
    const before = mockSdk.promptsBySession.length;
    await advanceTo(RESET_1 + 60 * MINUTE, agent);
    expect(mockSdk.promptsBySession.slice(before).filter((p) => p.text.includes('name="limit-wake"'))).toEqual([]);
    await agent.stop();
  });
});
