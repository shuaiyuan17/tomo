import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());

const { withHarness, INGRESS_FAKE_TIMERS } = await import("./helpers/ingress-runner.js");
const H = await import("./helpers/ingress-harness.js");
const { checkIngress, factsOf } = await import("./helpers/ingress-checker.js");
const { scriptedSdk } = await import("./helpers/scripted-sdk.js");
const { heldTurn } = await import("./helpers/ingress-scenarios.js");
const { SHUTDOWN_NOT_PROCESSED } = await import("../src/agent/block-transcript.js");

beforeEach(() => { vi.useFakeTimers(INGRESS_FAKE_TIMERS); });
afterEach(() => { vi.useRealTimers(); });

const handoffs = (h: InstanceType<typeof H.IngressHarness>, id: string) =>
  h.trace.flatMap((e) => (e.type === "handoff" && e.id === id ? [`w${e.world}:${e.outcome}`] : []));

/**
 * IR8, shutdown: nothing handed over once `Agent.stop` has begun is lost or
 * run half. A message refused stays with its channel; one accepted and
 * queued, or accepted after the stop began, starts no turn and is replayed by
 * the next start; a turn running is cut short and its message told to the
 * session as interrupted (Q4), which the next start's wake turn reads (IR12).
 */
describe("IR8: shutdown", () => {
  it("F4 (fixed): a hand-off landing while the stop waits for the channels starts no turn; the next start replays it whole", async () => {
    await withHarness({}, async (h) => {
      await h.boot();
      h.startStop();
      await h.sendInFlight(H.ownerMsg("e1", "echo imsg in flight"));
      expect(h.dead).toBe(true);
      // Accepted and acknowledged (durable), then left: no CLI turn took it, nothing was recorded for it.
      expect(h.trace.filter((e) => e.type === "ack")).toEqual([{ type: "ack", world: 1, id: "e1", durable: true }]);
      expect(h.turns()).toEqual([]);
      expect(h.disk().transcripts.get("dm_owner") ?? []).toEqual([]);
      expect(h.disk().rows.map((r) => r.status)).toEqual(["received"]);
      // The stop settled what it held: the clean-stop mark is written.
      expect(h.points.filter((p) => p.world === 1).map((p) => p.kind).at(-1)).toBe("inbox.cleanStop");
      await h.boot();
      // Replayed whole, told as late, answered.
      const [turn] = h.turns().filter((t) => t.world === 2);
      expect(turn!.prompts[0]).toMatch(/being answered late[\s\S]*echo imsg in flight$/);
      expect(h.trace.filter((e) => e.type === "deliver" && e.world === 2).map((e) => e.type === "deliver" && e.text)).toEqual([expect.stringMatching(/re:[\s\S]*echo imsg in flight$/)]);
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });

  it("F4 (fixed): a queued successor whose predecessor ends while the stop waits for the channels does not start; the next start replays it whole", async () => {
    await withHarness({ config: { steering: false } }, async (h) => {
      scriptedSdk.script(heldTurn("g1"));
      await h.boot();
      await h.send(H.ownerMsg("f1", "foxtrot running"));
      await h.send(H.ownerMsg("f2", "foxtrot queued"));
      const release = h.current!.channels.get("imessage")!.holdQuiesce();
      h.startStop();
      await h.quiesce();
      // Ingestion is closed and the stop waits on the channels; the running turn ends now.
      scriptedSdk.gates.release("g1");
      await h.quiesce();
      expect(h.turns().map((t) => t.prompts[0])).toEqual([expect.stringMatching(/foxtrot running$/)]);
      release();
      await h.quiesce();
      expect(h.dead).toBe(true);
      expect(h.disk().rows.map((r) => [r.msgId, r.status])).toEqual([["f1", "done"], ["f2", "received"]]);
      await h.boot();
      const [turn] = h.turns().filter((t) => t.world === 2);
      expect(turn!.prompts[0]).toMatch(/being answered late[\s\S]*foxtrot queued$/);
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });

  it("F4 (fixed), with no inbox (Q5): the hand-off that starts no turn is recorded as not processed, as the shutdown sweep records it", async () => {
    await withHarness({ config: { inbox: false } }, async (h) => {
      await h.boot();
      h.startStop();
      await h.sendInFlight(H.ownerMsg("e5", "echo no inbox"));
      expect(h.dead).toBe(true);
      expect(h.turns()).toEqual([]);
      expect(h.disk().transcripts.get("dm_owner")).toEqual([
        { role: "user", content: "echo no inbox" },
        { role: "assistant", content: SHUTDOWN_NOT_PROCESSED },
      ]);
    });
  });

  it("a stop whose channel cannot settle writes no clean-stop mark, so the next start counts its replays", async () => {
    await withHarness({}, async (h) => {
      await h.boot();
      (h.current!.channels.get("imessage")!).failQuiesce = true;
      await h.stop();
      expect(h.points.filter((p) => p.world === 1).map((p) => p.kind)).toEqual(["inbox.cleanStop"]);
      await h.boot();
      await h.stop();
      // The mark a stop that settled writes, for comparison.
      expect(h.points.filter((p) => p.world === 2).map((p) => p.kind)).toEqual(["inbox.cleanStop", "inbox.cleanStop"]);
    });
  });

  it("a message sent while ingestion is closed stays with its provider and is answered by the next start", async () => {
    await withHarness({}, async (h) => {
      await h.boot();
      h.startStop();
      await h.send(H.ownerMsg("e3", "echo closed"));
      await h.quiesce();
      await h.boot();
      expect(handoffs(h, "e3")).toEqual(["w2:taken"]);
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });

  it("Q4: a stop cuts the running turn short; its message is told as interrupted, its queued successor replayed", async () => {
    await withHarness({ config: { steering: false } }, async (h) => {
      scriptedSdk.script(heldTurn("g1"));
      await h.boot();
      await h.send(H.ownerMsg("o1", "oscar running"));
      await h.send(H.ownerMsg("o2", "oscar queued"));
      await h.stop();
      expect(h.turns().map((t) => t.end)).toEqual(["closed"]);
      expect(h.disk().rows.map((r) => [r.msgId, r.status])).toEqual([["o1", "started"], ["o2", "received"]]);
      await h.boot();
      const [turn] = h.turns().filter((t) => t.world === 2);
      expect(turn!.prompts[0]).toMatch(/name="interrupted"[\s\S]*oscar running[\s\S]*being answered late[\s\S]*oscar queued$/);
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });

  it("a stop racing a turn whose reply is on its way: the reply reaches the owner, and the next start tells the session it may be missing (Q4)", async () => {
    await withHarness({}, async (h) => {
      await h.boot();
      const m = H.ownerMsg("e4", "echo racing");
      h.sources.get("imessage")!.rows.push(m);
      h.sent.push(m);
      const handing = h.current!.channels.get("imessage")!.deliver(m);
      h.startStop();
      await handing;
      await h.quiesce();
      await h.boot();
      const facts = factsOf(h);
      expect(facts.trace.filter((e) => e.type === "deliver" && e.world === 1).length).toBeLessThanOrEqual(1);
      expect(checkIngress(facts, { final: true })).toEqual([]);
      await h.stop();
    });
  });
});
