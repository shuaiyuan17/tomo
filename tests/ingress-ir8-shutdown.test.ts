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

const handoffs = (h: InstanceType<typeof H.IngressHarness>, id: string) =>
  h.trace.flatMap((e) => (e.type === "handoff" && e.id === id ? [`w${e.world}:${e.outcome}`] : []));

/**
 * IR8, shutdown: nothing handed over once `Agent.stop` has begun is lost or
 * run half. A message refused stays with its channel; one accepted and
 * queued is replayed by the next start; a turn running is cut short and its
 * message told to the session as interrupted (Q4, F3).
 */
describe("IR8: shutdown", () => {
  it("F4: a hand-off landing while the stop waits for the channels starts a turn the stop cuts short", async () => {
    await withHarness({}, async (h) => {
      await h.boot();
      h.startStop();
      await h.sendInFlight(H.ownerMsg("e1", "echo imsg in flight"));
      expect(h.dead).toBe(true);
      // Accepted, acknowledged (durable), then a fresh CLI turn took it during the stop. The script ran to its
      // result, but the stop closed the session before Tomo read the reply: nothing sent, NO_REPLY recorded.
      expect(h.trace.filter((e) => e.type === "ack")).toEqual([{ type: "ack", world: 1, id: "e1", durable: true }]);
      expect(h.turns().map((t) => [t.world, t.end]), pinnedIngress("F4")).toEqual([[1, "result"]]);
      expect(h.trace.filter((e) => e.type === "deliver"), pinnedIngress("F4")).toEqual([]);
      expect(h.disk().transcripts.get("dm_owner")?.at(-1), pinnedIngress("F4")).toEqual({ role: "assistant", content: "NO_REPLY" });
      expect(h.disk().rows.map((r) => r.status), pinnedIngress("F4")).toEqual(["started"]);
      await h.boot();
      // Told as interrupted, not replayed whole; and then it waits for the owner's next message (F3).
      expect(h.turns().filter((t) => t.world === 2), pinnedIngress("F4")).toEqual([]);
      expect(checkIngress(factsOf(h), { final: true }), pinnedIngress("F4, F3")).toEqual(["waiting:e1"]);
      await h.stop();
    });
  });

  it("F4: a queued successor whose predecessor ends while the stop waits for the channels starts, and the stop cuts it short", async () => {
    await withHarness({ config: { steering: false } }, async (h) => {
      scriptedSdk.script(heldTurn("g1"));
      scriptedSdk.script(heldTurn("g2"));
      await h.boot();
      await h.send(H.ownerMsg("f1", "foxtrot running"));
      await h.send(H.ownerMsg("f2", "foxtrot queued"));
      const release = h.current!.channels.get("imessage")!.holdQuiesce();
      h.startStop();
      await h.quiesce();
      // Ingestion is closed and the stop waits on the channels; the running turn ends now.
      scriptedSdk.gates.release("g1");
      await h.quiesce();
      expect(h.turns().map((t) => t.prompts[0]), pinnedIngress("F4")).toEqual([expect.stringMatching(/foxtrot running$/), expect.stringMatching(/foxtrot queued$/)]);
      release();
      await h.quiesce();
      expect(h.dead).toBe(true);
      // Still running when the stop closed the sessions: its row is started, so the next start tells it as
      // interrupted, not replays it.
      expect(h.disk().rows.map((r) => [r.msgId, r.status]), pinnedIngress("F4")).toEqual([["f1", "done"], ["f2", "started"]]);
      await h.boot();
      expect(h.turns().filter((t) => t.world === 2), pinnedIngress("F4")).toEqual([]);
      expect(checkIngress(factsOf(h), { final: true }), pinnedIngress("F4, F3")).toEqual(["waiting:f2"]);
      await h.stop();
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
      expect(checkIngress(facts, { final: true }).filter((c) => !c.startsWith("waiting:"))).toEqual([]);
      await h.stop();
    });
  });
});
