import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());

const { withHarness, INGRESS_FAKE_TIMERS } = await import("./helpers/ingress-runner.js");
const H = await import("./helpers/ingress-harness.js");
type Harness = InstanceType<typeof H.IngressHarness>;
const { checkIngress, factsOf } = await import("./helpers/ingress-checker.js");
const { INBOX_STALE_NOT_PROCESSED } = await import("../src/agent/durable-inbox.js");
const { InboxReplay } = await import("../src/agent/inbound-replay.js");
type InboxReplayDeps = import("../src/agent/inbound-replay.js").InboxReplayDeps;
type InboxRecord = import("../src/agent/durable-inbox.js").InboxRecord;

beforeEach(() => { vi.useFakeTimers(INGRESS_FAKE_TIMERS); });
afterEach(() => { vi.useRealTimers(); });

/**
 * Q6 (docs/ingress-recovery-invariants.md, decided): the owner's own messages
 * on their session that a start finds older than `inboxReplayMaxAgeMinutes`
 * are recorded as not processed and counted in one owner notice per start. A
 * group's are not in it: on its own session nobody is told, and a summoned
 * group's on the owner's session keeps its own notice (`tellDeferredGivenUp`).
 */

const ONE = "⚠️ A message you sent before Tomo restarted was too old to answer by the time it was back, so it was not processed.";
const many = (n: number) => `⚠️ ${n} messages you sent before Tomo restarted were too old to answer by the time it was back, so they were not processed.`;
const isTooOldNotice = (text: string) => text.includes("before Tomo restarted") && text.includes("too old to answer");

/** Past the 6 h replay window. */
const pastTheWindow = () => vi.setSystemTime(Date.now() + 7 * 60 * 60_000);
const deliveredIn = (h: Harness, world: number) => h.trace.flatMap((e) => (e.type === "deliver" && e.world === world ? [{ chatId: e.chatId, text: e.text }] : []));

/** iMessage parks messages in its settle window: accepted, durable, no turn yet. */
const PARKED = { config: { imessageInboundSettleMs: 60_000 } };

describe("Q6: the owner's messages too old to answer at start", () => {
  it("one: recorded as not processed, and the owner told once, in their own chat", async () => {
    await withHarness(PARKED, async (h) => {
      await h.boot();
      await h.send(H.ownerMsg("q1", "quebec old"));
      h.kill("parked");
      pastTheWindow();
      await h.boot();
      await h.quiesce();
      expect(h.turns().filter((t) => t.world === 2)).toEqual([]);
      expect(deliveredIn(h, 2)).toEqual([{ chatId: H.OWNER_IMSG, text: expect.stringContaining(ONE) }]);
      expect(h.disk().transcripts.get("dm_owner")).toEqual([{ role: "user", content: "quebec old" }, { role: "assistant", content: INBOX_STALE_NOT_PROCESSED }]);
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });

  it("several: one notice that counts them", async () => {
    await withHarness(PARKED, async (h) => {
      await h.boot();
      for (const id of ["q2", "q3", "q4"]) await h.send(H.ownerMsg(id, `quebec ${id}`));
      h.kill("parked");
      pastTheWindow();
      await h.boot();
      await h.quiesce();
      expect(deliveredIn(h, 2).map((d) => d.text)).toEqual([expect.stringContaining(many(3))]);
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });

  it("none: a message still inside the window is answered late, and no notice", async () => {
    await withHarness(PARKED, async (h) => {
      await h.boot();
      await h.send(H.ownerMsg("q5", "quebec recent"));
      h.kill("parked");
      await h.boot();
      await h.advance(60_000);
      await h.quiesce();
      expect(h.turns().filter((t) => t.world === 2).flatMap((t) => t.prompts).join("\n")).toContain("quebec recent");
      expect(deliveredIn(h, 2).filter((d) => isTooOldNotice(d.text))).toEqual([]);
      await h.stop();
    });
  });

  it("a group's message only, on its own session: recorded there, and no notice to the owner", async () => {
    await withHarness({ crash: [{ world: 1, kind: "inbox.start" }] }, async (h) => {
      await h.boot();
      await h.send(H.groupMsg("q6", "quebec group old"));
      pastTheWindow();
      await h.boot();
      await h.quiesce();
      expect(deliveredIn(h, 2)).toEqual([]);
      expect(h.disk().transcripts.get("telegram_-1001")?.at(-1)).toEqual({ role: "assistant", content: INBOX_STALE_NOT_PROCESSED });
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });

  it("mixed: only the owner's own are counted, the group's recorded on its session", async () => {
    await withHarness({ ...PARKED, crash: [{ world: 1, kind: "inbox.start" }] }, async (h) => {
      await h.boot();
      await h.send(H.ownerMsg("q7", "quebec mine"));
      await h.send(H.groupMsg("q8", "quebec theirs"));
      expect(h.dead).toBe(true);
      pastTheWindow();
      await h.boot();
      await h.quiesce();
      expect(deliveredIn(h, 2)).toEqual([{ chatId: H.OWNER_IMSG, text: expect.stringContaining(ONE) }]);
      expect(h.disk().transcripts.get("telegram_-1001")?.at(-1)).toEqual({ role: "assistant", content: INBOX_STALE_NOT_PROCESSED });
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });
});

/** The rows on the owner's session that have a notice of their own, at unit level: neither is counted again. */
describe("Q6: rows another notice covers", () => {
  const OWNER = "dm:owner";
  const RECEIVED_AT = new Date("2026-12-25T08:00:00Z").getTime();
  const row = (over: Partial<InboxRecord> & Pick<InboxRecord, "id" | "message">): InboxRecord => ({
    channel: "imessage",
    resolution: { sessionKey: OWNER, replyTarget: { channelName: "imessage", chatId: "+15550001111" }, identityName: "owner" },
    receivedAt: RECEIVED_AT,
    status: "received",
    ...over,
  });
  const own = row({ id: "own", message: { id: "own", chatId: "+15550001111", text: "mine", senderName: "Owner", timestamp: 1 } as InboxRecord["message"] });
  const summoned = row({
    id: "summoned",
    channel: "telegram",
    message: { id: "summoned", chatId: "-1001", text: "a group's", senderName: "Pat", isGroup: true, timestamp: 1 } as InboxRecord["message"],
  });
  // Its channel gone: a sub-session's message with its channel up waits in the task's queue instead.
  const toTask = row({
    id: "to-task",
    channel: "gone",
    resolution: { sessionKey: "task:t1", replyTarget: { channelName: "imessage", chatId: "+15550001111" }, identityName: "owner" },
    message: { id: "to-task", chatId: "+15550001111", text: "for the task", senderName: "Owner", timestamp: 1 } as InboxRecord["message"],
  });

  function replay(records: InboxRecord[], at = RECEIVED_AT + 7 * 60 * 60_000) {
    const order: string[] = [];
    const notifyOwner = vi.fn(async () => { order.push("notify"); return true; });
    const tellDeferredGivenUp = vi.fn(async () => true);
    const channel = { name: "imessage" };
    const deps = {
      inbox: () => ({ markDoneOrThrow: () => {}, markDone: () => {}, countReplays: () => {}, markWakeDueOrThrow: () => {} }),
      router: { ownerSessionKey: () => OWNER },
      taskRouting: { taskHasOwnerMessage: () => false },
      pendingNotesQueue: { queueNotesWith: () => true, queueNote: () => true, peekNotes: () => [] },
      getChannel: (name: string) => (name === "imessage" || name === "telegram" ? { ...channel, name } : undefined),
      queue: { dispatchInbound: () => true, keepWaiting: () => {} },
      transcript: { recordInboundItems: () => { order.push("record"); } },
      waitNotices: { tellDeferredGivenUp },
      notifyOwner,
      sessions: { get: () => ({ messages: [] }) },
    } as unknown as InboxReplayDeps;
    vi.setSystemTime(at);
    new InboxReplay(deps).replayInbox(records, { countReplays: true });
    return { notifyOwner, tellDeferredGivenUp, order };
  }

  it("a summoned group's message keeps its own notice and is not counted", () => {
    const { notifyOwner, tellDeferredGivenUp } = replay([summoned]);
    expect(tellDeferredGivenUp).toHaveBeenCalledTimes(1);
    expect(notifyOwner).not.toHaveBeenCalled();
  });

  it("a message sent to a sub-session is told by its own note and is not counted", () => {
    const { notifyOwner } = replay([toTask]);
    expect(notifyOwner).not.toHaveBeenCalled();
  });

  it("the notice goes out after the records are written", () => {
    expect(replay([own]).order).toEqual(["record", "notify"]);
  });

  it("an own message inside the window whose channel is gone is recorded, and not counted: it is not too old", () => {
    const { notifyOwner, order } = replay([{ ...own, channel: "gone" }], RECEIVED_AT + 60_000);
    expect(order).toEqual(["record"]);
    expect(notifyOwner).not.toHaveBeenCalled();
  });

  it("beside them, the owner's own message is counted alone", () => {
    const { notifyOwner, tellDeferredGivenUp } = replay([summoned, toTask, own]);
    expect(tellDeferredGivenUp).toHaveBeenCalledTimes(1);
    expect(notifyOwner).toHaveBeenCalledTimes(1);
    expect(String((notifyOwner.mock.calls[0] as unknown[])[0])).toContain(ONE);
  });
});
