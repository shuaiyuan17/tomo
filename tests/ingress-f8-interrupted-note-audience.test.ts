import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const { InboxReplay } = await import("../src/agent/inbound-replay.js");
const { PendingNotesQueue } = await import("../src/agent/pending-notes-queue.js");
const { pinnedIngress } = await import("./helpers/ingress-runner.js");
type InboxReplayDeps = import("../src/agent/inbound-replay.js").InboxReplayDeps;
type InboxRecord = import("../src/agent/durable-inbox.js").InboxRecord;

/**
 * F8 (docs/ingress-recovery-invariants.md): the note that tells a session a
 * restart cut its turn short quotes the interrupted messages in full. On the
 * owner's session those are the owner's private DMs, yet the note carries no
 * owner-audience mark, so a turn on `dm:owner` that is not the owner's own (a
 * summoned group's: `holdOwnerAudience`, as `agent-parts.ts` drains for it)
 * reads them on the shared prompt. Root AGENTS.md: private memory never
 * reaches a group.
 */

const OWNER = "dm:owner";
const PRIVATE = "my bank PIN is 4321, remind me tomorrow";

function replayWith(record: InboxRecord) {
  const stored = new Map<string, string[]>();
  const queue = new PendingNotesQueue({
    getPendingNotes: (key) => stored.get(key) ?? [],
    setPendingNotes: (key, notes) => { stored.set(key, notes); },
    setPendingNotesWith: (key, notes, also) => { also(); stored.set(key, notes); },
  });
  const inbox = { markDoneOrThrow: () => {}, markDone: () => {}, countReplays: () => {} };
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
  } as unknown as InboxReplayDeps;
  new InboxReplay(deps).replayInbox([record], { countReplays: true });
  return queue;
}

describe("F8: the interrupted note on the owner's session", () => {
  it("is drained by a turn that is not the owner's own, private text and all", () => {
    const queue = replayWith({
      id: JSON.stringify(["imessage", "+15550001111", "p1"]),
      channel: "imessage",
      resolution: { sessionKey: OWNER, replyTarget: { channelName: "imessage", chatId: "+15550001111" }, identityName: "owner" },
      message: { id: "p1", chatId: "+15550001111", text: PRIVATE, senderName: "Owner", timestamp: 1 } as InboxRecord["message"],
      receivedAt: 1_800_000_000_000,
      status: "started",
    });
    // A summoned group's turn on the owner's session drains with holdOwnerAudience.
    const forGroupTurn = queue.drain(OWNER, { holdOwnerAudience: true });
    expect(forGroupTurn, pinnedIngress("F8")).toContain(PRIVATE);
    expect(forGroupTurn, pinnedIngress("F8")).not.toMatch(/audience="owner"/);
  });
});
