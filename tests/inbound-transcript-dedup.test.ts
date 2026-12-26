import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const { InboundTranscript } = await import("../src/agent/inbound-transcript.js");
type SessionMessage = import("../src/sessions/types.js").SessionMessage;
type InboundTranscriptDeps = import("../src/agent/inbound-transcript.js").InboundTranscriptDeps;

/**
 * Q1 (docs/ingress-recovery-invariants.md, fixed): a user entry carries its
 * inbox row's id, and a replayed row's append finds one already in the
 * transcript's tail (a crash landed between the append and the row's mark)
 * instead of writing it again. Only a replay looks: a message the provider
 * sends again past the dedup window (Q2) runs again with a line of its own.
 * A tail that cannot be read is not taken as holding the entry: the append is
 * tried (in the store, it reads the session the same way and fails with it).
 */

const ROW = JSON.stringify(["imessage", "+15550001111", "m1"]);
const message = { id: "m1", chatId: "+15550001111", text: "hello", senderName: "Owner", timestamp: 5 };
const channel = { name: "imessage" };

function transcriptWith(tail: () => SessionMessage[]) {
  const appended: SessionMessage[] = [];
  const marks: Array<[string, number | undefined]> = [];
  const deps = {
    sessions: {
      append: (_key: string, rec: SessionMessage) => { rec.seq = 100 + appended.length; appended.push(rec); },
      getEntry: () => undefined,
      get: () => ({ key: "dm:owner", messages: tail(), createdAt: 0, updatedAt: 0 }),
    },
    router: { isOwnerSender: () => true },
    inbox: () => ({ markRecorded: (id: string, seq: number | undefined) => { marks.push([id, seq]); }, isPending: () => false, markDone: () => {} }),
  } as unknown as InboundTranscriptDeps;
  return { t: new InboundTranscript(deps), appended, marks };
}

describe("Q1: the user entry is written once per inbox row", () => {
  it("writes the row's id on the entry, and marks the row", () => {
    const { t, appended, marks } = transcriptWith(() => []);
    expect(t.appendInboundUser("dm:owner", channel, message, "hello", { webRequestId: true, inboxId: ROW })).toBe(100);
    expect(appended).toEqual([expect.objectContaining({ role: "user", content: "hello", inboxId: ROW })]);
    expect(marks).toEqual([[ROW, 100]]);
  });

  const earlier = (): SessionMessage[] => [
    { role: "user", content: "hello", channel: "imessage", timestamp: 5, seq: 7, inboxId: ROW },
    { role: "user", content: "later", channel: "imessage", timestamp: 6, seq: 8 },
  ];

  it("a replayed row finds its entry already in the tail: no second line, and the row is marked with its seq", () => {
    const { t, appended, marks } = transcriptWith(earlier);
    expect(t.appendInboundUser("dm:owner", channel, message, "hello", { webRequestId: true, inboxId: ROW, replayed: true })).toBe(7);
    expect(appended).toEqual([]);
    expect(marks).toEqual([[ROW, 7]]);
  });

  it("a row that is not a replay (the provider sent it again past the dedup window) writes its own line", () => {
    const { t, appended, marks } = transcriptWith(earlier);
    expect(t.appendInboundUser("dm:owner", channel, message, "hello", { webRequestId: true, inboxId: ROW })).toBe(100);
    expect(appended).toEqual([expect.objectContaining({ role: "user", inboxId: ROW })]);
    expect(marks).toEqual([[ROW, 100]]);
  });

  it("a tail that cannot be read is not taken as holding the entry: the append is tried", () => {
    const { t, appended } = transcriptWith(() => { throw Object.assign(new Error("EIO"), { code: "EIO" }); });
    t.appendInboundUser("dm:owner", channel, message, "hello", { webRequestId: true, inboxId: ROW, replayed: true });
    expect(appended).toHaveLength(1);
  });

  it("a message recorded as not processed carries its row's id and is not written twice either", () => {
    const tail: SessionMessage[] = [{ role: "user", content: "hello", channel: "imessage", timestamp: 5, seq: 7, inboxId: ROW }];
    const { t, appended, marks } = transcriptWith(() => tail);
    t.recordInboundItems(new Map([["dm:owner", [{ channel, message, inboxId: ROW, replayed: true }]]]), "[not processed — test]");
    expect(appended).toEqual([expect.objectContaining({ role: "assistant", content: "[not processed — test]" })]);
    expect(marks).toEqual([]);
  });
});
