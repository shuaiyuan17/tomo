import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const { InboxReplay } = await import("../src/agent/inbound-replay.js");
const { PendingNotesQueue } = await import("../src/agent/pending-notes-queue.js");
type InboxReplayDeps = import("../src/agent/inbound-replay.js").InboxReplayDeps;
type InboxRecord = import("../src/agent/durable-inbox.js").InboxRecord;

/**
 * F8 (docs/ingress-recovery-invariants.md, fixed): the note that tells a
 * session a restart cut its turn short quotes the interrupted messages in
 * full. On the owner's session those are the owner's private DMs, so the note
 * is owner-audience: a turn on `dm:owner` that is not the owner's own (a
 * summoned group's: `holdOwnerAudience`, as `agent-parts.ts` drains for it)
 * does not get it, and the owner's own next turn does. Root AGENTS.md:
 * private memory never reaches a group. A group's own session keeps its note
 * for its own turn.
 */

const OWNER = "dm:owner";
const GROUP = "telegram:-1001";
const PRIVATE = "my bank PIN is 4321, remind me tomorrow";

function replayWith(record: InboxRecord) {
  const stored = new Map<string, string[]>();
  const queue = new PendingNotesQueue({
    getPendingNotes: (key) => stored.get(key) ?? [],
    setPendingNotes: (key, notes) => { stored.set(key, notes); },
    setPendingNotesWith: (key, notes, also) => { also(); stored.set(key, notes); },
  });
  const inbox = { markDoneOrThrow: () => {}, markDone: () => {}, countReplays: () => {}, markWakeDueOrThrow: () => {} };
  const deps = {
    inbox: () => inbox,
    router: { ownerSessionKey: () => OWNER },
    taskRouting: { taskHasOwnerMessage: () => false },
    pendingNotesQueue: queue,
    getChannel: () => undefined,
    queue: { dispatchInbound: () => true, keepWaiting: () => {} },
    transcript: { recordInboundItems: () => {} },
    waitNotices: { tellDeferredGivenUp: async () => true },
    notifyOwner: async () => true,
    sessions: { get: () => ({ messages: [] }) },
  } as unknown as InboxReplayDeps;
  new InboxReplay(deps).replayInbox([record], { countReplays: true });
  return queue;
}

const ownerRow: InboxRecord = {
  id: JSON.stringify(["imessage", "+15550001111", "p1"]),
  channel: "imessage",
  resolution: { sessionKey: OWNER, replyTarget: { channelName: "imessage", chatId: "+15550001111" }, identityName: "owner" },
  message: { id: "p1", chatId: "+15550001111", text: PRIVATE, senderName: "Owner", timestamp: 1 } as InboxRecord["message"],
  receivedAt: 1_800_000_000_000,
  status: "started",
};

describe("F8: the interrupted note on the owner's session", () => {
  it("is held back from a turn that is not the owner's own", () => {
    const queue = replayWith(ownerRow);
    // A summoned group's turn on the owner's session drains with holdOwnerAudience.
    expect(queue.drain(OWNER, { holdOwnerAudience: true })).not.toContain(PRIVATE);
    expect(queue.peekNotes(OWNER).join("\n")).toMatch(/name="interrupted"[^>]*audience="owner"/);
  });

  it("reaches the owner's own next turn, after a group's turn left it", () => {
    const queue = replayWith(ownerRow);
    queue.drain(OWNER, { holdOwnerAudience: true });
    const forOwner = queue.drain(OWNER, { holdOwnerAudience: false });
    expect(forOwner).toContain(PRIVATE);
    expect(forOwner).toContain('name="interrupted"');
  });

  it("on a group's own session is not owner-audience: the group's own turn reads it", () => {
    const queue = replayWith({
      ...ownerRow,
      id: JSON.stringify(["telegram", "-1001", "g1"]),
      channel: "telegram",
      resolution: { sessionKey: GROUP, replyTarget: { channelName: "telegram", chatId: "-1001" } },
      message: { id: "g1", chatId: "-1001", text: "group words", senderName: "Pat", isGroup: true, timestamp: 1 } as InboxRecord["message"],
    });
    expect(queue.peekNotes(GROUP).join("\n")).not.toMatch(/audience="owner"/);
    expect(queue.drain(GROUP, { holdOwnerAudience: false })).toContain("group words");
  });
});

const { InterruptedAgentNotices } = await import("../src/agent/interrupted-agent-notices.js");
type RunningTaskRecord = import("../src/agent/running-agents-ledger.js").RunningTaskRecord;

/**
 * The same rule for the note listing cut-off subagents and commands: it quotes
 * their descriptions (the owner's private work), so on the owner's session it
 * is held from a summoned group's turn, whether a restart or a forced
 * compaction cut them off.
 */
describe("F8: the interrupted-agents note on the owner's session", () => {
  const SECRET = "draft the reply to my lawyer about the custody hearing";
  const record = (sessionKey: string): RunningTaskRecord => ({
    sessionKey, taskId: "a1", kind: "agent", taskType: "local_agent", subagentType: "general-purpose",
    description: SECRET, startedAt: 1_800_000_000_000, lastActivityAt: 1_800_000_060_000,
  });

  function noticesFor(sessionKey: string) {
    const stored = new Map<string, string[]>();
    const queue = new PendingNotesQueue({
      getPendingNotes: (key) => stored.get(key) ?? [],
      setPendingNotes: (key, notes) => { stored.set(key, notes); },
      setPendingNotesWith: (key, notes, also) => { also(); stored.set(key, notes); },
    });
    const pending = new Map([[sessionKey, [record(sessionKey)]]]);
    const ledger = { pendingBySession: () => pending, acknowledge: (key: string) => { pending.delete(key); }, resumeCount: () => 0, owedFailureNotices: () => [] };
    const notices = new InterruptedAgentNotices({
      runningAgents: () => ledger as never,
      sessions: () => ({ listActiveEntries: () => [{ channelKey: sessionKey }] as never }),
      pendingNotesQueue: () => queue,
      queuePendingNote: (key, note) => queue.queueNote(key, note),
      enqueueForSession: async () => {},
      processContinuity: async () => {},
      notifyOwner: async () => true,
    });
    return { notices, queue };
  }

  for (const cause of ["restart", "force-compact"] as const) {
    it(`after a ${cause}: held from a group's turn on the owner's session, read by the owner's own`, () => {
      const { notices, queue } = noticesFor(OWNER);
      if (cause === "restart") notices.notifyInterruptedAgents();
      else notices.reportForceInterrupted(OWNER, [record(OWNER)]);
      expect(queue.drain(OWNER, { holdOwnerAudience: true })).not.toContain(SECRET);
      const forOwner = queue.drain(OWNER, { holdOwnerAudience: false });
      expect(forOwner).toContain(SECRET);
      expect(forOwner).toMatch(/type="interrupted-agents"[^>]*audience="owner"/);
    });
  }

  it("on a group's own session is not owner-audience: the group's own turn reads it", () => {
    const { notices, queue } = noticesFor(GROUP);
    notices.notifyInterruptedAgents();
    expect(queue.peekNotes(GROUP).join("\n")).not.toMatch(/audience="owner"/);
    expect(queue.drain(GROUP, { holdOwnerAudience: false })).toContain(SECRET);
  });
});
