import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import {
  Agent,
  MockChannel,
  agentInternals,
  drainQueue,
  installAgentTestHooks,
  makeMsg,
  mockConfig,
  mockSdk,
  resetConfig,
  waitFor,
} from "./helpers/agent-harness.js";

import { UsageLimitWakeStore } from "../src/agent/usage-limit-wakes.js";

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
async function setup(config: Parameters<typeof resetConfig>[0] = {}): Promise<{ agent: Agent; tg: MockChannel; im: MockChannel }> {
  resetConfig({
    identities: [{ name: "owner", channels: { telegram: OWNER_CHAT }, replyPolicy: "last-active" }],
    ...config,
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

/** The messages steered into the group's running turn, not yet read by the model. */
function pendingSteers(agent: Agent): unknown[] {
  const { liveSessions } = agentInternals(agent).liveSessionManager as unknown as { liveSessions: Map<string, { pendingSteers: unknown[] }> };
  return liveSessions.get(GROUP_KEY)!.pendingSteers;
}

const groupPrompts = () => mockSdk.promptsBySession.filter((p) => p.sessionKey === GROUP_KEY).map((p) => p.text);
const wakePrompts = () => groupPrompts().filter((p) => p.includes('name="limit-wake"'));

const groupMessage = (text: string, isMentioned = false) => makeMsg({ chatId: GROUP_CHAT, text, isGroup: true, isMentioned, chatTitle: "Book Club" });

/** Tomo started again on the same home, as after a restart. */
async function startAgain(): Promise<{ agent: Agent; im: MockChannel }> {
  const agent = new Agent();
  const im = new MockChannel("imessage");
  agent.addChannel(new MockChannel("telegram"));
  agent.addChannel(im);
  await agent.start();
  return { agent, im };
}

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

  it("after transient API trouble (a 529) it is woken once, about ten minutes later, and the owner is told so; a wake that meets it again is the last", async () => {
    const { agent, tg, im } = await setup();
    const busy = "API Error: 529 Overloaded. This is a server-side issue, usually temporary — try again in a moment.";
    await groupMessageThatHitsTheLimit(agent, im, "is the steak a filet?", busy);
    expect(im.delivered).toEqual([]);
    await waitFor(() => expect(tg.delivered.map((d) => d.text).join("\n")).toContain("Tomo tries once more in about 10 minutes"));

    failNextTurnWith(busy);
    await advanceTo(T0 + 11 * MINUTE, agent);
    await waitFor(() => expect(wakePrompts()).toHaveLength(1));
    expect(wakePrompts()[0]).toContain("busy or limiting requests");
    expect(wakePrompts()[0]).not.toContain("usage limit");
    await drainQueue(agent);

    mockSdk.responseFn = () => "late answer";
    await advanceTo(T0 + 26 * 60 * MINUTE, agent);
    expect(wakePrompts()).toHaveLength(1);
    expect(im.delivered).toEqual([]);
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

  it("a group whose daily budget is used up by the reset is not woken", async () => {
    const { agent, im } = await setup();
    await groupMessageThatHitsTheLimit(agent, im, "is the steak a filet?");
    mockConfig.groupPolicies = { [GROUP_KEY]: { budget: { dailyUsd: 0 } } } as never;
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

  it("a wake a stop cuts short halfway is run again after the restart, and answers", async () => {
    const { agent, im } = await setup();
    await groupMessageThatHitsTheLimit(agent, im, "is the steak a filet?");
    let release!: () => void;
    const answering = new Promise<void>((r) => { release = r; });
    mockSdk.responseFn = async () => { await answering; return "never sent"; };
    await vi.advanceTimersByTimeAsync(RESET_1 + 2 * MINUTE - Date.now());
    await waitFor(() => expect(wakePrompts()).toHaveLength(1));
    // The model has the prompt and is at work on it.
    await agent.stop();
    release();

    mockSdk.responseFn = () => "Sorry for the late answer: yes, a filet.";
    const next = await startAgain();
    await advanceTo(Date.now() + 2 * MINUTE, next.agent);
    await waitFor(() => expect(wakePrompts()).toHaveLength(2));
    await waitFor(() => expect(next.im.delivered.map((d) => d.text)).toEqual(["Sorry for the late answer: yes, a filet."]));
    // It ran: a further start owes nothing.
    await next.agent.stop();
    const last = await startAgain();
    await advanceTo(Date.now() + 60 * MINUTE, last.agent);
    expect(wakePrompts()).toHaveLength(2);
    await last.agent.stop();
  });

  it("a message's turn that a stop cuts short does not count as the answer: the wake is still owed", async () => {
    const { agent, im } = await setup();
    await groupMessageThatHitsTheLimit(agent, im, "is the steak a filet?");
    const owed = () => new UsageLimitWakeStore(mockConfig.dbPath).load().get(GROUP_KEY);
    const before = owed();
    expect(before?.dueAt).toBeDefined();
    let release!: () => void;
    const answering = new Promise<void>((r) => { release = r; });
    mockSdk.responseFn = async () => { await answering; return "never sent"; };
    await im.simulateMessage(groupMessage("hello??", true));
    await waitFor(() => expect(groupPrompts().some((p) => p.includes("hello??"))).toBe(true));
    await agent.stop();
    release();
    expect(owed()).toEqual(before);
  });

  it("a message that addressed Tomo and went into a chatter turn that then hit the limit is owed a wake", async () => {
    const { agent, im } = await setup({ steering: true });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    mockSdk.steerEcho = true;
    mockSdk.responseFn = async (text) => { if (text.includes("nice steak")) await gate; return []; };
    mockSdk.nextResult = { subtype: "success", is_error: true, result: LIMIT_1 };
    await im.simulateMessage(groupMessage("nice steak"));
    await waitFor(() => expect(groupPrompts().some((p) => p.includes("nice steak"))).toBe(true));
    await im.simulateMessage(groupMessage("is it a filet?", true));
    await waitFor(() => expect(pendingSteers(agent)).toHaveLength(1));
    release();
    await drainQueue(agent);
    mockSdk.steerEcho = false;
    mockSdk.responseFn = () => "Sorry for the late answer: yes, a filet.";
    await advanceTo(RESET_1 + 2 * MINUTE, agent);
    await waitFor(() => expect(wakePrompts()).toHaveLength(1));
    await waitFor(() => expect(im.delivered.map((d) => d.text)).toEqual(["Sorry for the late answer: yes, a filet."]));
    await agent.stop();
  });

  it("a scheduled task that ran in the group since does not stand in for the answer", async () => {
    const { agent, im } = await setup();
    await groupMessageThatHitsTheLimit(agent, im, "is the steak a filet?");
    mockSdk.responseFn = () => "Good evening! Tonight's chapter: 7.";
    await vi.advanceTimersByTimeAsync(MINUTE);
    await expect(agent.handleCronMessage("Post tonight's chapter", GROUP_KEY)).resolves.toBe(true);
    await drainQueue(agent);
    im.clearDelivered();
    mockSdk.responseFn = () => "Sorry for the late answer: yes, a filet.";
    await advanceTo(RESET_1 + 2 * MINUTE, agent);
    await waitFor(() => expect(wakePrompts()).toHaveLength(1));
    await waitFor(() => expect(im.delivered.map((d) => d.text)).toEqual(["Sorry for the late answer: yes, a filet."]));
    await agent.stop();
  });

  it("a group already answered by a message's own turn is not woken after a restart", async () => {
    const { agent, im } = await setup();
    await groupMessageThatHitsTheLimit(agent, im, "is the steak a filet?");
    await advanceTo(RESET_1 + 10_000, agent);
    mockSdk.responseFn = () => "Yes, and sorry I missed the earlier ones.";
    await im.simulateMessage(groupMessage("back now?", true));
    await drainQueue(agent);
    expect(im.delivered).toHaveLength(1);
    await agent.stop();

    const next = await startAgain();
    await advanceTo(RESET_1 + 60 * MINUTE, next.agent);
    expect(wakePrompts()).toEqual([]);
    expect(next.im.delivered).toEqual([]);
    await next.agent.stop();
  });

  it("/new drops the wake: the missed messages are not in the new conversation", async () => {
    const { agent, im } = await setup({ identities: [{ name: "owner", channels: { telegram: OWNER_CHAT, imessage: "owner@example.com" }, replyPolicy: "last-active" }] });
    await groupMessageThatHitsTheLimit(agent, im, "is the steak a filet?");
    await im.simulateCommand("new", GROUP_CHAT, "Owner", undefined, "owner@example.com");
    await drainQueue(agent);
    expect(im.delivered).toHaveLength(1);
    im.clearDelivered();
    mockSdk.responseFn = () => "late";
    await advanceTo(RESET_1 + 60 * MINUTE, agent);
    expect(wakePrompts()).toEqual([]);
    expect(im.delivered).toEqual([]);
    await agent.stop();
  });
  it("a wake due while the group's context is full for a turn waits, unspent, and runs once the session takes turns again", async () => {
    const { agent, im } = await setup();
    await groupMessageThatHitsTheLimit(agent, im, "is the steak a filet?");
    // Forced compaction could not shrink the group's session: its automated turns are held.
    const gate = agentInternals(agent).contextBlock;
    expect(gate.block(GROUP_KEY, "gave-up", RESET_1 + 24 * 60 * MINUTE)).toBe(true);
    mockSdk.responseFn = () => "Late, but yes: a filet.";
    await advanceTo(RESET_1 + 2 * MINUTE, agent);
    await advanceTo(RESET_1 + 6 * 60 * MINUTE, agent);
    expect(wakePrompts()).toEqual([]);
    expect(new UsageLimitWakeStore(mockConfig.dbPath).load().get(GROUP_KEY)).toMatchObject({ resetsAt: RESET_1 });

    // A turn there reached the model (the block's own probe, say): the wake still owed runs.
    gate.open(GROUP_KEY, "a turn reached the model");
    await waitFor(() => expect(wakePrompts()).toHaveLength(1));
    await waitFor(() => expect(im.delivered.map((d) => d.text)).toEqual(["Late, but yes: a filet."]));
    expect(new UsageLimitWakeStore(mockConfig.dbPath).load().size).toBe(0);
    await agent.stop();
  });
  it("a wake due when the compactor has given up on the group but no automated turn has asked yet: the block begins and the wake stays owed", async () => {
    const { agent, im } = await setup();
    await groupMessageThatHitsTheLimit(agent, im, "is the steak a filet?");
    // The compactor's own state: refused for size, and its hourly runs spent. The gate has not heard yet.
    const fc = agentInternals(agent).forceCompactor as unknown as { refusedForSize: Set<string>; runs: Map<string, number[]> };
    fc.refusedForSize.add(GROUP_KEY);
    fc.runs.set(GROUP_KEY, [RESET_1, RESET_1, RESET_1]);
    const gate = agentInternals(agent).contextBlock;
    expect(gate.isBlocked(GROUP_KEY)).toBe(false);
    mockSdk.responseFn = () => "Late, but yes: a filet.";
    await advanceTo(RESET_1 + 2 * MINUTE, agent);
    expect(wakePrompts()).toEqual([]);
    expect(gate.isBlocked(GROUP_KEY)).toBe(true);
    expect(new UsageLimitWakeStore(mockConfig.dbPath).load().get(GROUP_KEY)).toMatchObject({ resetsAt: RESET_1 });

    // A compact the session loaded: the wake owed is the turn that tries it.
    agentInternals(agent).forceCompactor.fileChanged(GROUP_KEY);
    await vi.advanceTimersByTimeAsync(0);
    await waitFor(() => expect(wakePrompts()).toHaveLength(1));
    await waitFor(() => expect(im.delivered.map((d) => d.text)).toEqual(["Late, but yes: a filet."]));
    await agent.stop();
  });

  it("a group whose context is full, with nothing held: after a compaction the wake owed there is the turn that tries the session", async () => {
    const { agent, im } = await setup();
    await groupMessageThatHitsTheLimit(agent, im, "is the steak a filet?");
    const gate = agentInternals(agent).contextBlock;
    gate.block(GROUP_KEY, "gave-up", RESET_1 + 24 * 60 * MINUTE);
    mockSdk.responseFn = () => "Late, but yes: a filet.";
    await advanceTo(RESET_1 + 2 * MINUTE, agent);
    expect(wakePrompts()).toEqual([]);

    // A compact the group's session loaded: nothing is held to try it, so the wake is told it may.
    agentInternals(agent).forceCompactor.fileChanged(GROUP_KEY);
    await vi.advanceTimersByTimeAsync(0);
    await waitFor(() => expect(wakePrompts()).toHaveLength(1));
    await waitFor(() => expect(gate.isBlocked(GROUP_KEY)).toBe(false));
    await waitFor(() => expect(im.delivered.map((d) => d.text)).toEqual(["Late, but yes: a filet."]));
    await agent.stop();
  });
});
