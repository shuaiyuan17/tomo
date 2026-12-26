import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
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
  mockConfig,
  mockSdk,
  peekPendingNotes,
  resetConfig,
  waitFor,
  agentInternals,
} from "./helpers/agent-harness.js";
import { SHARED_PROMPT_MARK } from "./helpers/agent-mocks.js";
import { GroupWaitNotices, WAITING_NOTICE_MS, type DeferredTurn } from "../src/agent/deferred-group-turns.js";
import { SharedPromptUnavailableError } from "../src/agent/sdk-result.js";
import { sharedTomoDb } from "../src/db/index.js";
import { transcriptFileStem } from "../src/sessions/transcript-names.js";

installAgentTestHooks();

// A group's turn while the owner's session is busy.
//
// It may only run on the session once that was reloaded without the owner's
// private context. Until then it waits: nothing is posted in the group, it
// runs by itself in order, once, and a restart does not lose it.

const OWNER = "dm:shuai";
const OWNER_CHAT = "12345";
const GROUP_CHAT = "-100270";
const GROUP = `telegram:${GROUP_CHAT}`;
type AgentInstance = InstanceType<typeof Agent>;

interface Internals {
  router: { summonGroup(channel: string, chatId: string): void };
  liveSessionManager: { variantSwitchBlocker(...args: unknown[]): string | undefined; runWithRetry(req: { key: string; prompt: string }): Promise<string> };
  promptVariantFor(key: string): { required: boolean };
  deferredTurns: { poll(): void; has(key: string): boolean; now: () => number; keys: Map<string, { turns: DeferredTurn[] }> };
  pendingNotesQueue: { queueNote(key: string, note: string): boolean };
}
const internals = (agent: AgentInstance) => agentInternals(agent) as unknown as Internals;

const ownerMsg = (text: string) => makeMsg({ chatId: OWNER_CHAT, text });
let nextId = 0;
const groupMsg = (text: string) => makeMsg({
  id: `g${++nextId}`, chatId: GROUP_CHAT, isGroup: true, isMentioned: true, senderName: "Alice", chatTitle: "Book club", text,
});

/** Model turns whose prompt holds `match`, with whether each ran on the shared prompt. */
const ran = (match: string) => mockSdk.promptsBySession.filter((p) => p.text.includes(match))
  .map((p) => ({ session: p.sessionKey, shared: p.systemPrompt.includes(SHARED_PROMPT_MARK) }));
const order = (...marks: string[]) => mockSdk.promptsBySession.flatMap((p) => marks.filter((m) => p.text.includes(m)));
const inGroup = (tg: MockChannel) => tg.delivered.filter((d) => d.chatId === GROUP_CHAT).map((d) => d.text);
const toOwner = (tg: MockChannel) => tg.delivered.filter((d) => d.chatId === OWNER_CHAT).map((d) => d.text);
const rows = () => sharedTomoDb(mockConfig.dbPath).all<{ turn: string }>("SELECT turn FROM deferred_turns ORDER BY id");
const inboxStatus = (text: string) => sharedTomoDb(mockConfig.dbPath)
  .all<{ status: string; record: string | null }>("SELECT status, record FROM inbox").find((r) => r.record?.includes(text))?.status;
const transcript = () => {
  const file = join(mockConfig.sessionsDir, `${transcriptFileStem(OWNER)}.jsonl`);
  return existsSync(file) ? readFileSync(file, "utf8") : "";
};
const count = (text: string, part: string) => text.split(part).length - 1;

/** Background work keeps the session from being reloaded while `state.busy`: a turn that needs the shared prompt is refused, as the manager does after its wait. */
function busy(agent: AgentInstance): { busy: boolean } {
  const state = { busy: true };
  const it = internals(agent);
  const real = it.liveSessionManager.runWithRetry.bind(it.liveSessionManager);
  it.liveSessionManager.runWithRetry = (req) => (state.busy && it.promptVariantFor(req.key).required
    ? Promise.reject(new SharedPromptUnavailableError("background tasks are running"))
    : real(req));
  const blocker = it.liveSessionManager.variantSwitchBlocker.bind(it.liveSessionManager);
  it.liveSessionManager.variantSwitchBlocker = (...args) => (state.busy ? "background tasks are running" : blocker(...args));
  return state;
}

async function boot(overrides: Parameters<typeof resetConfig>[0] = {}): Promise<{ agent: AgentInstance; tg: MockChannel }> {
  resetConfig({
    identities: [{ name: "shuai", channels: { telegram: OWNER_CHAT }, replyPolicy: "last-active" }],
    inbox: true, tomoHome: mockConfig.tomoHome, ...overrides,
  });
  const agent = new Agent();
  const tg = new MockChannel("telegram");
  agent.addChannel(tg);
  await agent.start();
  return { agent, tg };
}

/** The owner's session is live on the full prompt, then busy, with the group summoned in. */
async function busyWithSummon(overrides: Parameters<typeof resetConfig>[0] = {}) {
  const { agent, tg } = await boot(overrides);
  await tg.simulateMessage(ownerMsg("seed hello"));
  await drainQueue(agent);
  internals(agent).router.summonGroup("telegram", GROUP_CHAT);
  const state = busy(agent);
  tg.clearDelivered();
  return { agent, tg, state, poll: async () => { internals(agent).deferredTurns.poll(); await drainQueue(agent); } };
}

describe("a group's message while the owner's session is busy", () => {
  it("says nothing in the group, waits, then runs by itself: in order, once, on the shared prompt", async () => {
    const { agent, tg, state, poll } = await busyWithSummon();
    for (const text of ["ASK-ONE", "ASK-TWO", "ASK-THREE"]) await tg.simulateMessage(groupMsg(`@tomo ${text}`));
    await drainQueue(agent);
    await poll();
    expect(order("ASK-ONE", "ASK-TWO", "ASK-THREE")).toEqual([]);
    expect(tg.delivered).toEqual([]);
    expect(inboxStatus("ASK-ONE")).toBe("received");

    state.busy = false;
    await poll();
    expect(order("ASK-ONE", "ASK-TWO", "ASK-THREE")).toEqual(["ASK-ONE", "ASK-TWO", "ASK-THREE"]);
    expect(ran("ASK-")).toEqual(Array.from({ length: 3 }, () => ({ session: OWNER, shared: true })));
    expect(inGroup(tg).join()).not.toMatch(/busy|waiting/i);
    // Told of the audience switch when it runs, and recorded once.
    expect(mockSdk.promptsBySession.find((p) => p.text.includes("ASK-ONE"))!.text).toContain("Audience switched");
    expect(count(transcript(), "ASK-ONE")).toBe(1);
    expect(inboxStatus("ASK-")).toBeUndefined();
    await poll();
    expect(ran("ASK-")).toHaveLength(3);
    await agent.stop();
  });

  it("a later message joins the end of the line even when the session is free again", async () => {
    const { agent, tg, state, poll } = await busyWithSummon();
    await tg.simulateMessage(groupMsg("@tomo EARLY"));
    await drainQueue(agent);
    state.busy = false;
    await tg.simulateMessage(groupMsg("@tomo LATER"));
    await drainQueue(agent);
    expect(order("EARLY", "LATER")).toEqual([]);
    await poll();
    expect(order("EARLY", "LATER")).toEqual(["EARLY", "LATER"]);
    await agent.stop();
  });

  it("refused again when it is tried: it keeps its place and nothing runs twice", async () => {
    const { agent, tg, state, poll } = await busyWithSummon();
    for (const text of ["ASK-ONE", "ASK-TWO"]) await tg.simulateMessage(groupMsg(`@tomo ${text}`));
    await drainQueue(agent);
    // Looks free to the check, and is not when the turn is dispatched.
    const manager = internals(agent).liveSessionManager;
    const blocker = manager.variantSwitchBlocker;
    manager.variantSwitchBlocker = () => undefined;
    await poll();
    manager.variantSwitchBlocker = blocker;
    expect(order("ASK-ONE", "ASK-TWO")).toEqual([]);
    expect(internals(agent).deferredTurns.has(OWNER)).toBe(true);
    state.busy = false;
    internals(agent).deferredTurns.now = () => Date.now() + 2 * 60_000;
    await poll();
    expect(order("ASK-ONE", "ASK-TWO")).toEqual(["ASK-ONE", "ASK-TWO"]);
    expect(inGroup(tg)).toEqual([]);
    await agent.stop();
  });

  it("the owner's own messages do not wait with them, also when both arrive in one batch", async () => {
    const { agent, tg, state, poll } = await busyWithSummon({ steering: false, passiveGroups: { telegram: [GROUP_CHAT] } });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    mockSdk.responseFn = async (text) => { if (text.includes("FIRST")) { await gate; } return text.includes("MIXED-OWNER") ? "reply to the owner" : "NO_REPLY"; };
    await tg.simulateMessage(ownerMsg("FIRST"));
    await waitFor(() => expect(ran("FIRST")).toHaveLength(1));
    await tg.simulateMessage(ownerMsg("MIXED-OWNER"));
    await tg.simulateMessage(groupMsg("MIXED-GROUP"));
    release();
    await drainQueue(agent);
    expect(ran("MIXED-GROUP")).toEqual([]);
    expect(ran("MIXED-OWNER")).toHaveLength(1);
    expect(toOwner(tg)).toContain("reply to the owner");
    state.busy = false;
    await poll();
    expect(ran("MIXED-GROUP")).toEqual([{ session: OWNER, shared: true }]);
    expect(count(transcript(), "MIXED-GROUP")).toBe(1);
    expect(count(transcript(), "MIXED-OWNER")).toBe(1);
    expect(inGroup(tg)).toEqual([]);
    await agent.stop();
  });

  it("a passive group's messages that waited together are read together", async () => {
    const { agent, tg, state, poll } = await busyWithSummon({ steering: true, passiveGroups: { telegram: [GROUP_CHAT] } });
    for (const text of ["CHAT-ONE", "CHAT-TWO"]) { await tg.simulateMessage(groupMsg(text)); await drainQueue(agent); }
    expect(internals(agent).deferredTurns.keys.get(OWNER)!.turns).toHaveLength(2);
    state.busy = false;
    await poll();
    expect(ran("CHAT-ONE")).toEqual([{ session: OWNER, shared: true }]);
    expect(mockSdk.promptsBySession.find((p) => p.text.includes("CHAT-ONE"))!.text).toContain("CHAT-TWO");
    await agent.stop();
  });

  it("a new message does not steer past the ones put back on the queue", async () => {
    const { agent, tg, state, poll } = await busyWithSummon({ steering: true, passiveGroups: { telegram: [GROUP_CHAT] } });
    await tg.simulateMessage(groupMsg("CHAT-FIRST"));
    await drainQueue(agent);
    await agent.toolPorts.send.delegateToSession("shuai", "DELEGATED-SECOND", GROUP);
    await drainQueue(agent);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    mockSdk.responseFn = async (text) => { if (text.includes("CHAT-FIRST")) await gate; return "NO_REPLY"; };
    state.busy = false;
    const polled = poll();
    await waitFor(() => expect(ran("CHAT-FIRST")).toHaveLength(1));
    await tg.simulateMessage(groupMsg("CHAT-NEW"));
    await new Promise((r) => setTimeout(r, 50));
    expect(ran("CHAT-NEW")).toEqual([]);
    release();
    await polled;
    await drainQueue(agent);
    expect(order("CHAT-FIRST", "DELEGATED-SECOND", "CHAT-NEW")).toEqual(["CHAT-FIRST", "DELEGATED-SECOND", "CHAT-NEW"]);
    await agent.stop();
  });

  it("a restart while it waits: answered by the next start, recorded once, never run before it", async () => {
    const first = await busyWithSummon();
    await first.tg.simulateMessage(groupMsg("@tomo BEFORE-RESTART"));
    await drainQueue(first.agent);
    await first.agent.stop();
    expect(ran("BEFORE-RESTART")).toEqual([]);
    expect(inboxStatus("BEFORE-RESTART")).toBe("received");
    expect(transcript()).not.toContain("not processed");

    const second = await boot();
    await waitFor(() => expect(ran("BEFORE-RESTART")).toEqual([{ session: OWNER, shared: true }]));
    await drainQueue(second.agent);
    expect(count(transcript(), "BEFORE-RESTART")).toBe(1);
    expect(inGroup(first.tg).concat(inGroup(second.tg)).join()).not.toMatch(/busy/i);
    await second.agent.stop();

    const third = await boot();
    await drainQueue(third.agent);
    expect(ran("BEFORE-RESTART")).toHaveLength(1);
    await third.agent.stop();
  });

  it("a stop while it waits, with no inbox row to keep it: on record as not processed, not run", async () => {
    const { agent, tg } = await busyWithSummon({ inbox: false });
    await tg.simulateMessage(groupMsg("@tomo NO-ROW"));
    await drainQueue(agent);
    expect(count(transcript(), "NO-ROW")).toBe(1);
    expect(transcript()).not.toContain("not processed");
    await agent.stop();
    expect(ran("NO-ROW")).toEqual([]);
    expect(count(transcript(), "NO-ROW")).toBe(1);
    expect(count(transcript(), "[not processed")).toBe(1);
  });

  it("after a restart too long for the replay window, only the owner is told", async () => {
    const first = await busyWithSummon();
    await first.tg.simulateMessage(groupMsg("@tomo TOO-OLD"));
    await drainQueue(first.agent);
    await first.agent.stop();
    sharedTomoDb(mockConfig.dbPath).run("UPDATE inbox SET record = json_set(record, '$.waitingSince', ?) WHERE status = 'received'", Date.now() - 7 * 3600_000);
    const second = await boot();
    await waitFor(() => expect(toOwner(second.tg).join("\n")).toContain("given up"));
    expect(toOwner(second.tg).join("\n")).toContain("Book club");
    expect(inGroup(second.tg)).toEqual([]);
    expect(ran("TOO-OLD")).toEqual([]);
    expect(count(transcript(), "TOO-OLD")).toBe(1);
    await waitFor(() => expect(inboxStatus("TOO-OLD")).toBeUndefined());
    await second.agent.stop();
  });

  it("with replay turned off (0), a message that was waiting still keeps its place and its own limit", async () => {
    const first = await busyWithSummon({ inboxReplayMaxAgeMinutes: 0 });
    await first.tg.simulateMessage(groupMsg("@tomo NO-REPLAY"));
    await drainQueue(first.agent);
    await first.agent.stop();
    const second = await boot({ inboxReplayMaxAgeMinutes: 0 });
    await waitFor(() => expect(ran("NO-REPLAY")).toEqual([{ session: OWNER, shared: true }]));
    await second.agent.stop();
  });

  it("one too old that never got its turn: its record is closed only once the owner was told or it is on record", async () => {
    const first = await busyWithSummon();
    await first.tg.simulateMessage(groupMsg("@tomo NEVER-TRIED"));
    await drainQueue(first.agent);
    await first.agent.stop();
    sharedTomoDb(mockConfig.dbPath).run("UPDATE inbox SET record = json_remove(record, '$.waitingSince'), received_at = received_at - ? WHERE status = 'received'", 7 * 3600_000);
    const giveUp = vi.spyOn(GroupWaitNotices.prototype, "tellDeferredGivenUp").mockResolvedValue(false);
    const second = await boot();
    await drainQueue(second.agent);
    expect(giveUp).toHaveBeenCalled();
    expect(inboxStatus("NEVER-TRIED")).toBe("received");
    await second.agent.stop();
    giveUp.mockRestore();
    const third = await boot();
    await waitFor(() => expect(toOwner(third.tg).join()).toContain("given up"));
    await waitFor(() => expect(inboxStatus("NEVER-TRIED")).toBeUndefined());
    expect(ran("NEVER-TRIED")).toEqual([]);
    await third.agent.stop();
  });

  it("a newer turn already on the queue when the waiting ones go back does not run before them", async () => {
    const { agent, tg, state, poll } = await busyWithSummon({ steering: false });
    await tg.simulateMessage(groupMsg("@tomo EARLY"));
    await drainQueue(agent);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    mockSdk.responseFn = async (text) => { if (text.includes("OWNER-LONG")) await gate; return "NO_REPLY"; };
    await tg.simulateMessage(ownerMsg("OWNER-LONG"));
    await waitFor(() => expect(ran("OWNER-LONG")).toHaveLength(1));
    await tg.simulateMessage(groupMsg("@tomo LATER"));
    state.busy = false;
    // Ready as far as the check knows, with LATER ahead of EARLY on the queue.
    internals(agent).liveSessionManager.variantSwitchBlocker = () => undefined;
    const polled = poll();
    release();
    await polled;
    await drainQueue(agent);
    await poll();
    expect(order("EARLY", "LATER")).toEqual(["EARLY", "LATER"]);
    await agent.stop();
  });

  it("after a restart, messages and delegates come back in the order they waited, with no note on the owner's next message", async () => {
    const first = await busyWithSummon();
    await first.tg.simulateMessage(groupMsg("@tomo MSG-A"));
    await drainQueue(first.agent);
    await first.agent.toolPorts.send.delegateToSession("shuai", "DELEGATE-B", GROUP);
    await drainQueue(first.agent);
    await first.tg.simulateMessage(groupMsg("@tomo MSG-C"));
    await drainQueue(first.agent);
    await first.agent.stop();
    const second = await boot();
    await waitFor(() => expect(order("MSG-A", "DELEGATE-B", "MSG-C")).toEqual(["MSG-A", "DELEGATE-B", "MSG-C"]));
    expect(peekPendingNotes(second.agent, OWNER).join()).not.toContain("answered late");
    await second.agent.stop();
  });
});

describe("waiting too long", () => {
  it("tells the owner once, privately; past the limit gives up and says so, with a note for the session", async () => {
    const { agent, tg, state, poll } = await busyWithSummon();
    await tg.simulateMessage(groupMsg("@tomo SLOW-ASK"));
    await drainQueue(agent);
    const deferred = internals(agent).deferredTurns;
    deferred.now = () => Date.now() + WAITING_NOTICE_MS + 1;
    await poll();
    await waitFor(() => expect(toOwner(tg)).toHaveLength(1));
    expect(toOwner(tg)[0]).toContain("Book club");
    expect(toOwner(tg)[0]).toContain("are waiting");
    expect(toOwner(tg)[0]).not.toContain("SLOW-ASK");
    await poll();
    expect(toOwner(tg)).toHaveLength(1);

    deferred.now = () => Date.now() + 6 * 3600_000 + 1;
    await poll();
    await waitFor(() => expect(toOwner(tg)).toHaveLength(2));
    expect(toOwner(tg)[1]).toContain("given up");
    await waitFor(() => expect(peekPendingNotes(agent, OWNER).join()).toContain("The owner has been sent a notice about it."));
    await waitFor(() => expect(inboxStatus("SLOW-ASK")).toBeUndefined());
    state.busy = false;
    await poll();
    expect(ran("SLOW-ASK")).toEqual([]);
    expect(inGroup(tg)).toEqual([]);
    // The cap never drops the note: the message's inbox record is closed on its strength.
    for (let i = 0; i < 40; i++) internals(agent).pendingNotesQueue.queueNote(OWNER, `<tomo-event type="audience">filler ${i}</tomo-event>`);
    expect(peekPendingNotes(agent, OWNER).filter((n) => n.includes('type="summon-busy"'))).toHaveLength(1);
    await agent.stop();
  });

  it("a notice that failed is not sent again at every look", async () => {
    const { agent, tg, poll } = await busyWithSummon();
    await tg.simulateMessage(groupMsg("@tomo SLOW-ASK"));
    await drainQueue(agent);
    const notify = vi.spyOn(agentInternals(agent).ownerNotices, "notifyOwner").mockResolvedValue(false);
    let at = Date.now() + WAITING_NOTICE_MS + 1;
    internals(agent).deferredTurns.now = () => at;
    for (let i = 0; i < 5; i++) await poll();
    expect(notify).toHaveBeenCalledTimes(1);
    at += WAITING_NOTICE_MS + 1;
    await poll();
    expect(notify).toHaveBeenCalledTimes(2);
    await agent.stop();
  });

  it("neither recorded nor told: the message stays in the inbox for the next start", async () => {
    const { agent, tg, poll } = await busyWithSummon();
    await tg.simulateMessage(groupMsg("@tomo UNTOLD"));
    await drainQueue(agent);
    internals(agent).pendingNotesQueue.queueNote = () => false;
    tg.tornDown = true;
    internals(agent).deferredTurns.now = () => Date.now() + 6 * 3600_000 + 1;
    await poll();
    expect(inboxStatus("UNTOLD")).toBe("received");
    tg.tornDown = false;
    await agent.stop();
  });
});

describe("a group's background turn while the owner's session is busy", () => {
  it("a delegate: nothing in the group, it waits in order with the group's messages, and runs once", async () => {
    const { agent, tg, state, poll } = await busyWithSummon();
    await agent.toolPorts.send.delegateToSession("shuai", "DELEGATED-ASK", GROUP);
    await drainQueue(agent);
    await tg.simulateMessage(groupMsg("@tomo AFTER-IT"));
    await drainQueue(agent);
    expect(rows()).toHaveLength(1);
    state.busy = false;
    await poll();
    expect(order("DELEGATED-ASK", "AFTER-IT")).toEqual(["DELEGATED-ASK", "AFTER-IT"]);
    expect(ran("DELEGATED-ASK")).toEqual([{ session: OWNER, shared: true }]);
    expect(rows()).toEqual([]);
    expect(inGroup(tg).join()).not.toMatch(/busy/i);
    await agent.stop();
  });

  it("a delegate survives a restart, with the group still its audience, and is not run by a second one", async () => {
    const first = await busyWithSummon();
    await first.agent.toolPorts.send.delegateToSession("shuai", "DELEGATED-LATE", GROUP);
    await drainQueue(first.agent);
    await first.agent.stop();
    expect(ran("DELEGATED-LATE")).toEqual([]);

    const second = await boot();
    let scope: string | undefined;
    let rowsDuring: number | undefined;
    mockSdk.responseFn = async (text) => { if (text.includes("DELEGATED-LATE")) { scope = second.agent.toolPorts.turns.scopedCallerKey(OWNER); rowsDuring = rows().length; } return "NO_REPLY"; };
    internals(second.agent).deferredTurns.poll();
    await drainQueue(second.agent);
    expect(ran("DELEGATED-LATE")).toEqual([{ session: OWNER, shared: true }]);
    expect(scope).toBe(GROUP);
    // Gone before the model acts on it: a crash from here on does not run it again.
    expect(rowsDuring).toBe(0);
    expect(rows()).toEqual([]);
    await second.agent.stop();
  });

  it("is on disk from the moment it is queued: a restart during its first attempt does not lose it", async () => {
    const first = await busyWithSummon();
    internals(first.agent).liveSessionManager.runWithRetry = () => new Promise(() => {});
    await first.agent.toolPorts.send.delegateToSession("shuai", "FIRST-ATTEMPT", GROUP);
    await first.agent.toolPorts.send.delegateToSession("shuai", "QUEUED-BEHIND", GROUP);
    await waitFor(() => expect(rows().map((r) => JSON.parse(r.turn).prompt).join()).toMatch(/FIRST-ATTEMPT.*QUEUED-BEHIND/s));
    // The process is gone without a word.
    const second = await boot();
    await waitFor(() => expect(order("FIRST-ATTEMPT", "QUEUED-BEHIND")).toEqual(["FIRST-ATTEMPT", "QUEUED-BEHIND"]));
    await waitFor(() => expect(rows()).toEqual([]));
    await second.agent.stop();
  });

  it("shutdown closing the session before the CLI took its prompt keeps the row: it runs after the restart [X1]", async () => {
    const first = await boot();
    await first.tg.simulateMessage(ownerMsg("seed hello"));
    await drainQueue(first.agent);
    internals(first.agent).router.summonGroup("telegram", GROUP_CHAT);
    // Held in the pre-turn MCP read until shutdown has closed the session:
    // the session is built, the prompt not yet handed to it.
    let reached!: () => void;
    const atRead = new Promise<void>((resolve) => { reached = resolve; });
    agentInternals(first.agent).liveSessionManager.mcp.beforeTurn = async (_key, session) => {
      reached();
      await waitFor(() => expect(session.isAlive()).toBe(false));
    };
    const delegated = first.agent.toolPorts.send.delegateToSession("shuai", "HELD-AT-SHUTDOWN", GROUP);
    await atRead;
    expect(rows()).toHaveLength(1);
    await first.agent.stop();
    await delegated;
    expect(ran("HELD-AT-SHUTDOWN")).toEqual([]);
    expect(rows()).toHaveLength(1);

    const second = await boot();
    internals(second.agent).deferredTurns.poll();
    await drainQueue(second.agent);
    expect(ran("HELD-AT-SHUTDOWN")).toEqual([{ session: OWNER, shared: true }]);
    expect(rows()).toEqual([]);
    await second.agent.stop();
  });

  it("Stop taking the turn back before the SDK pulled its prompt drops the row: it does not run after the restart [P1]", async () => {
    let holding = false;
    let allowPull!: () => void;
    const held = new Promise<void>((resolve) => { allowPull = resolve; });
    mockSdk.beforePull = () => (holding ? held : Promise.resolve());
    const first = await boot();
    await first.tg.simulateMessage(ownerMsg("seed hello"));
    await drainQueue(first.agent);
    internals(first.agent).router.summonGroup("telegram", GROUP_CHAT);
    holding = true;
    const queued = () => (agentInternals(first.agent).liveSessionManager as unknown as { liveSessions: Map<string, { inputQueue: unknown[] }> })
      .liveSessions.get(OWNER)?.inputQueue.length ?? 0;
    const delegated = first.agent.toolPorts.send.delegateToSession("shuai", "TAKEN-BACK", GROUP);
    await waitFor(() => expect(queued()).toBe(1));
    expect(rows()).toHaveLength(1);
    await expect(first.agent.stopTurn(OWNER)).resolves.toBe("stopped");
    await delegated;
    await drainQueue(first.agent);
    expect(rows()).toEqual([]);
    allowPull();
    expect(ran("TAKEN-BACK")).toEqual([]);
    await first.agent.stop();

    mockSdk.beforePull = undefined;
    const second = await boot();
    internals(second.agent).deferredTurns.poll();
    await drainQueue(second.agent);
    expect(ran("TAKEN-BACK")).toEqual([]);
    await second.agent.stop();
  });

  it("a row that could not be deleted when the turn ran is deleted later, not run again", async () => {
    const { agent, state, poll } = await busyWithSummon();
    await agent.toolPorts.send.delegateToSession("shuai", "DELETE-FAILS", GROUP);
    await drainQueue(agent);
    const db = sharedTomoDb(mockConfig.dbPath);
    db.exec("CREATE TRIGGER stuck BEFORE DELETE ON deferred_turns BEGIN SELECT RAISE(ABORT, 'disk'); END");
    state.busy = false;
    await poll();
    expect(ran("DELETE-FAILS")).toHaveLength(1);
    expect(rows()).toHaveLength(1);
    db.exec("DROP TRIGGER stuck");
    await poll();
    expect(rows()).toEqual([]);
    await agent.stop();
  });

  it("a scheduled job is waited for: the scheduler gets the real outcome, and at shutdown hears it never started", async () => {
    const { agent, tg, state, poll } = await busyWithSummon();
    let outcome: boolean | undefined;
    const run = agent.handleCronMessage("GROUP-CRON", GROUP, { waitForHandoff: true, jobId: "j1", jobName: "daily" }).then((ok) => { outcome = ok; });
    await drainQueue(agent);
    expect(outcome).toBeUndefined();
    expect(rows()).toEqual([]);
    state.busy = false;
    await poll();
    await run;
    expect(outcome).toBe(true);
    expect(ran("GROUP-CRON")).toHaveLength(1);

    state.busy = true;
    internals(agent).liveSessionManager.variantSwitchBlocker = () => "background tasks are running";
    const onShutdown = vi.fn();
    // The session is on the shared prompt now; refuse the way a full one would be.
    const whileWaiting = { release: vi.fn(), claim: vi.fn(() => true) };
    const second = agent.handleCronMessage("GROUP-CRON-2", GROUP, { waitForHandoff: true, jobId: "j2", onShutdown, whileWaiting });
    await drainQueue(agent);
    // Given back while it is queued on either session and while it waits, claimed for each attempt.
    expect(whileWaiting.release).toHaveBeenCalledTimes(3);
    expect(whileWaiting.claim).toHaveBeenCalledTimes(2);
    await agent.stop();
    expect(await second).toBe(false);
    expect(onShutdown).toHaveBeenCalledWith("refused");
    expect(ran("GROUP-CRON-2")).toEqual([]);
    expect(inGroup(tg)).toEqual([]);
  });

  it("a restart notice waits too", async () => {
    const { agent, tg } = await boot();
    await tg.simulateMessage(ownerMsg("seed hello"));
    await tg.simulateMessage(groupMsg("@tomo the group's own session"));
    await drainQueue(agent);
    internals(agent).router.summonGroup("telegram", GROUP_CHAT);
    const state = busy(agent);
    tg.clearDelivered();
    await agentInternals(agent).backgroundTurns.handleRestartForSession("RESTART-NOTICE", GROUP);
    await drainQueue(agent);
    expect(ran("RESTART-NOTICE")).toEqual([]);
    expect(rows()).toHaveLength(1);
    state.busy = false;
    internals(agent).deferredTurns.poll();
    await drainQueue(agent);
    expect(ran("RESTART-NOTICE")).toEqual([{ session: OWNER, shared: true }]);
    expect(rows()).toEqual([]);
    expect(inGroup(tg)).toEqual([]);
    await agent.stop();
  });

  it("the owner's own cron job keeps the ordinary error policy", async () => {
    const { agent, tg } = await boot();
    await tg.simulateMessage(ownerMsg("seed hello"));
    await drainQueue(agent);
    tg.clearDelivered();
    internals(agent).liveSessionManager.runWithRetry = () => Promise.reject(new SharedPromptUnavailableError("x"));
    expect(await agent.handleCronMessage("OWNER-CRON", OWNER)).toBe(false);
    expect(tg.delivered.some((d) => d.text.includes("[error]"))).toBe(true);
    await agent.stop();
  });
});
