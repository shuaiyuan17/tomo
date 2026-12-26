import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());

const { withHarness, pinnedIngress, INGRESS_FAKE_TIMERS } = await import("./helpers/ingress-runner.js");
const H = await import("./helpers/ingress-harness.js");
const { checkIngress, factsOf } = await import("./helpers/ingress-checker.js");
const { scriptedSdk } = await import("./helpers/scripted-sdk.js");
const { heldTurn } = await import("./helpers/ingress-scenarios.js");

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
  it("a message's writes come in order: accepted, recorded, started, done", async () => {
    await withHarness({}, async (h) => {
      await h.boot();
      await h.send(H.ownerMsg("a1", "alpha"));
      expect(h.points.filter((p) => p.kind.startsWith("inbox.") && p.detail === "a1").map((p) => p.kind))
        .toEqual(["inbox.accept", "inbox.recorded", "inbox.start", "inbox.done"]);
      const kinds = h.points.map((p) => p.kind);
      // Acknowledged after acceptance, started before the CLI takes the prompt, done after the reply.
      expect(kinds.indexOf("ack")).toBeGreaterThan(kinds.indexOf("inbox.accept"));
      expect(kinds.indexOf("pull")).toBeGreaterThan(kinds.indexOf("inbox.start"));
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

  it("F3: started at the crash: not run again, and the session is told only when the owner next writes", async () => {
    await withHarness({}, async (h) => {
      scriptedSdk.script(heldTurn("g1"));
      await h.boot();
      await h.send(H.ownerMsg("j1", "juliet mid turn"));
      expect(h.disk().rows.map((r) => r.status)).toEqual(["started"]);
      h.kill("mid turn");
      await h.boot();
      // Closed in the same transaction that wrote the note: done, with the note on disk.
      expect(h.disk().rows.map((r) => r.status)).toEqual(["done"]);
      expect(h.disk().notes.map((n) => n.key)).toEqual([H.OWNER_KEY]);
      // Nothing ran, nothing reached the owner.
      expect(h.turns().filter((t) => t.world === 2), pinnedIngress("F3")).toEqual([]);
      expect(delivered(h, 2), pinnedIngress("F3")).toEqual([]);
      expect(checkIngress(factsOf(h), { final: true }), pinnedIngress("F3")).toEqual(["waiting:j1"]);
      // The owner's next message carries the note.
      await h.send(H.ownerMsg("j2", "juliet next"));
      const [next] = h.turns().filter((t) => t.world === 2);
      expect(next!.prompts[0]).toMatch(/name="interrupted"[\s\S]*juliet mid turn[\s\S]*juliet next$/);
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });

  it("received across three crashes: given up at the third start, recorded as not processed, the owner told (F7)", async () => {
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
      // F7: the "answered late" notes the replays queued were never read; they wait for the owner's next message.
      expect(checkIngress(factsOf(h), { final: true }), pinnedIngress("F7")).toEqual(["late-note-left:dm:owner"]);
      await h.send(H.ownerMsg("g2", "golf new"));
      const [next] = h.turns().filter((t) => t.world === 4);
      expect(next!.prompts[0], pinnedIngress("F7")).toMatch(/being answered late[\s\S]*golf new$/);
      expect(checkIngress(factsOf(h), { final: true }), pinnedIngress("F7")).toEqual(["late-note-misplaced:g2"]);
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
