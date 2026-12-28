import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());

const { withHarness, pinnedIngress, INGRESS_FAKE_TIMERS } = await import("./helpers/ingress-runner.js");
const H = await import("./helpers/ingress-harness.js");
const { checkIngress, factsOf, interruptedNotesOf } = await import("./helpers/ingress-checker.js");
const { scriptedSdk } = await import("./helpers/scripted-sdk.js");
const { heldTurn } = await import("./helpers/ingress-scenarios.js");
const { SHARED_PROMPT_MARK } = await import("./helpers/agent-mocks.js");

beforeEach(() => { vi.useFakeTimers(INGRESS_FAKE_TIMERS); });
afterEach(() => { vi.useRealTimers(); });
const { INBOX_GIVEN_UP_NOT_PROCESSED } = await import("../src/agent/inbound-replay.js");
const { sharedTomoDb } = await import("../src/db/index.js");

const delivered = (h: InstanceType<typeof H.IngressHarness>, world?: number) =>
  h.trace.flatMap((e) => (e.type === "deliver" && (world === undefined || e.world === world) ? [e.text] : []));

/**
 * IR4, the row's states: received → started → done, each made by one
 * write, and none left open once recovery has run. What each state means
 * after a crash: `received` is replayed whole (told as late), `started` is
 * not run again (its tools may have run), the session is told instead.
 */
describe("IR4: the inbox row's states", () => {
  it("a message's writes come in order: accepted, recorded, started, reply going out, done", async () => {
    await withHarness({}, async (h) => {
      await h.boot();
      await h.send(H.ownerMsg("a1", "alpha"));
      expect(h.points.filter((p) => p.kind.startsWith("inbox.") && p.detail === "a1").map((p) => p.kind))
        .toEqual(["inbox.accept", "inbox.recorded", "inbox.start", "inbox.replyGoingOut", "inbox.done"]);
      const kinds = h.points.map((p) => p.kind);
      // Acknowledged after acceptance, started before the CLI takes the prompt, marked going out before the reply's send, done after it.
      expect(kinds.indexOf("ack")).toBeGreaterThan(kinds.indexOf("inbox.accept"));
      expect(kinds.indexOf("pull")).toBeGreaterThan(kinds.indexOf("inbox.start"));
      expect(kinds.indexOf("send")).toBeGreaterThan(kinds.indexOf("inbox.replyGoingOut"));
      expect(kinds.indexOf("inbox.done")).toBeGreaterThan(kinds.indexOf("send"));
      expect(h.disk().rows.map((r) => r.status)).toEqual(["done"]);
      await h.stop();
    });
  });

  it("received at the crash: replayed whole, told as late, then done", async () => {
    await withHarness({ crash: [{ world: 1, kind: "inbox.start" }] }, async (h) => {
      await h.boot();
      await h.send(H.ownerMsg("r1", "romeo"));
      expect(h.disk().rows.map((r) => [r.msgId, r.status])).toEqual([["r1", "received"]]);
      await h.boot();
      const [turn] = h.turns().filter((t) => t.world === 2);
      expect(turn!.prompts[0]).toContain("being answered late");
      expect(h.disk().rows.map((r) => r.status)).toEqual(["done"]);
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });

  it("Q1 (fixed): a crash between the user entry and its mark: the replay finds the entry and does not write it again", async () => {
    await withHarness({ crash: [{ world: 1, kind: "inbox.recorded" }] }, async (h) => {
      await h.boot();
      await h.send(H.ownerMsg("u1", "uniform once"));
      const before = h.disk().transcripts.get("dm_owner") ?? [];
      expect(before).toEqual([{ role: "user", content: "uniform once" }]);
      expect(h.disk().rows.map((r) => r.record?.includes("userRecorded") ?? false)).toEqual([false]);
      await h.boot();
      const lines = h.disk().transcripts.get("dm_owner") ?? [];
      expect(lines.filter((l) => l.role === "user")).toEqual([{ role: "user", content: "uniform once" }]);
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });

  it("F3 (fixed): started at the crash: not run again; a wake turn on its own session reads the note and answers in its chat", async () => {
    await withHarness({}, async (h) => {
      scriptedSdk.script(heldTurn("g1"));
      await h.boot();
      await h.send(H.ownerMsg("j1", "juliet mid turn"));
      expect(h.disk().rows.map((r) => r.status)).toEqual(["started"]);
      h.kill("mid turn");
      await h.boot();
      // Closed in the same transaction that wrote the note: done, and a turn read the note (settled: off disk).
      expect(h.disk().rows.map((r) => r.status)).toEqual(["done"]);
      expect(h.disk().notes).toEqual([]);
      // One turn on the owner's session, on the note alone (the message is not run again), on the full prompt.
      const woken = h.turns().filter((t) => t.world === 2);
      expect(woken.map((t) => [t.key, t.end])).toEqual([[H.OWNER_KEY, "result"]]);
      expect(woken[0]!.prompts[0]).toMatch(/name="interrupted"[\s\S]*juliet mid turn[\s\S]*nothing sent after it[\s\S]*name="wake"/);
      expect(woken[0]!.systemPrompt).not.toContain(SHARED_PROMPT_MARK);
      // Its reply reached the chat the message came from.
      expect(h.trace.filter((e) => e.type === "deliver" && e.world === 2).map((e) => e.type === "deliver" && e.chatId)).toEqual([H.OWNER_IMSG]);
      // The wake mark is gone once the wake ended.
      expect(h.worlds[1]!.parts.inboxCustody.inbox!.wakes().size).toBe(0);
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      // The owner's next message starts a plain turn: nothing left to read.
      await h.send(H.ownerMsg("j2", "juliet next"));
      expect(h.turns().filter((t) => t.world === 2).at(-1)!.prompts[0]).not.toContain('name="interrupted"');
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });

  it("F9 (fixed): a done mark that cannot be written is held, and written with the next inbox write", async () => {
    await withHarness({ fault: { world: 1, on: "inbox.done", kind: "ioerr" } }, async (h) => {
      await h.boot();
      const m = H.ownerMsg("n1", "november answered");
      await h.send(m);
      expect(delivered(h, 1)).toEqual([expect.stringMatching(/^re:.*november answered$/)]);
      // Held in memory: started on disk until the next write.
      expect(h.disk().rows.map((r) => r.status)).toEqual(["started"]);
      await h.send(H.ownerMsg("n2", "november next"));
      // The next message's acceptance wrote it first.
      const n2Accept = h.points.findIndex((p) => p.kind === "inbox.accept" && p.detail === "n2");
      expect(h.points.slice(n2Accept + 1).find((p) => p.kind === "inbox.done")?.detail).toBe("n1");
      expect(h.disk().rows.map((r) => [r.msgId, r.status])).toEqual([["n1", "done"], ["n2", "done"]]);
      await h.stop();
      await h.boot();
      expect(interruptedNotesOf(factsOf(h), m)).toEqual([]);
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });

  it("F9 (fixed): a held done mark with no later message is written at the clean stop", async () => {
    await withHarness({ fault: { world: 1, on: "inbox.done", kind: "ioerr" } }, async (h) => {
      await h.boot();
      const m = H.ownerMsg("n3", "november alone");
      await h.send(m);
      expect(h.disk().rows.map((r) => r.status)).toEqual(["started"]);
      await h.stop();
      expect(h.disk().rows.map((r) => r.status)).toEqual(["done"]);
      await h.boot();
      expect(interruptedNotesOf(factsOf(h), m)).toEqual([]);
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });

  it("Q9: a note whose turn read it, when the write that settles it fails, is read again after the next start", async () => {
    await withHarness({ crash: [{ world: 1, kind: "pull" }], fault: { world: 2, at: 9, kind: "ioerr" } }, async (h) => {
      await h.boot();
      const cut = H.ownerMsg("q1", "quebec cut short");
      await h.send(cut);
      await h.boot();
      // World 2's ninth point: the notes write after the wake turn, that settles the note it read.
      expect(h.trace.filter((e) => e.type === "fault")).toEqual([{ type: "fault", world: 2, point: "w2#9:notes(dm:owner:0)" }]);
      await h.stop();
      await h.boot();
      await h.send(H.ownerMsg("q3", "quebec after"));
      const reads = interruptedNotesOf(factsOf(h), cut).filter((n) => n.turn);
      expect(reads.map((n) => n.turn!.world), pinnedIngress("Q9")).toEqual([2, 3]);
      // Read again with the mark a note gets when its turn did not finish (INTERRUPTED_NOTE_MARKER).
      expect(reads[1]!.turn!.prompts[0], pinnedIngress("Q9")).toContain("you may already have partly answered it");
      expect(checkIngress(factsOf(h), { final: true }), pinnedIngress("Q9")).toEqual(["told-twice:q1"]);
      await h.stop();
    });
  });

  it("received across three crashes: given up at the third start, recorded as not processed, the owner told, and no late framing left behind (F7, fixed)", async () => {
    const crash = [1, 2, 3].map((world) => ({ world, kind: "inbox.start" as const }));
    await withHarness({ crash }, async (h) => {
      await h.boot();
      await h.send(H.ownerMsg("g1", "golf again"));
      await h.boot();
      await h.boot();
      expect(h.dead).toBe(true);
      await h.boot();
      expect(h.turns().filter((t) => t.world === 4)).toEqual([]);
      expect(delivered(h, 4)).toHaveLength(1);
      const lines = h.disk().transcripts.get("dm_owner") ?? [];
      expect(lines.at(-1)).toEqual({ role: "assistant", content: INBOX_GIVEN_UP_NOT_PROCESSED });
      expect(h.disk().rows.map((r) => r.status)).toEqual(["done"]);
      // The replays' late framing rode only their own prompts, which never ran: nothing waits for the owner's next message.
      expect(h.disk().notes).toEqual([]);
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.send(H.ownerMsg("g2", "golf new"));
      const [next] = h.turns().filter((t) => t.world === 4);
      expect(next!.prompts[0]).not.toContain("being answered late");
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });

  it("Q3: a start mark that cannot be written twice is held in memory; a crash then runs the message again (the owner was warned)", async () => {
    await withHarness({ fault: { world: 1, at: 5, kind: "ioerr", times: 2 } }, async (h) => {
      scriptedSdk.script(heldTurn("g1"));
      await h.boot();
      await h.send(H.ownerMsg("c1", "charlie tool"));
      expect(h.points.filter((p) => p.kind === "inbox.start")).toHaveLength(2);
      expect(delivered(h, 1)).toEqual([expect.stringMatching(/could not record on disk that it started/)]);
      h.kill("mid turn");
      await h.boot();
      expect(checkIngress(factsOf(h), { final: true }), pinnedIngress("Q3")).toEqual(["rerun:c1"]);
      await h.stop();
    });
  });

  it("an inbox the start cannot read replays nothing and keeps every row for a start that can", async () => {
    let failing = true;
    const onBoot = (w: InstanceType<typeof H.IngressHarness>["worlds"][number]) => {
      if (w.n !== 2) return;
      const db = sharedTomoDb(w.dbPath);
      const all = db.all.bind(db);
      db.all = ((sql: string, ...params: unknown[]) => {
        if (failing && /FROM inbox WHERE status != 'done'/.test(sql)) throw Object.assign(new Error("disk I/O error (injected)"), { errcode: 10 });
        return all(sql, ...(params as []));
      }) as typeof db.all;
    };
    await withHarness({ crash: [{ world: 1, kind: "inbox.start" }], onBoot }, async (h) => {
      await h.boot();
      await h.send(H.ownerMsg("i1", "india"));
      await h.boot();
      expect(h.turns()).toEqual([]);
      expect(h.disk().rows.map((r) => [r.msgId, r.status])).toEqual([["i1", "received"]]);
      failing = false;
      h.kill("again");
      await h.boot();
      expect(h.disk().rows.map((r) => r.status)).toEqual(["done"]);
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });
});
