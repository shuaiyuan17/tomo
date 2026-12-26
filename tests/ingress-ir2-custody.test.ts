import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());

const { withHarness, pinnedIngress, INGRESS_FAKE_TIMERS } = await import("./helpers/ingress-runner.js");
const H = await import("./helpers/ingress-harness.js");
const { checkIngress, factsOf, takesOf } = await import("./helpers/ingress-checker.js");
const { scriptedSdk } = await import("./helpers/scripted-sdk.js");
const { heldTurn } = await import("./helpers/ingress-scenarios.js");

beforeEach(() => { vi.useFakeTimers(INGRESS_FAKE_TIMERS); });
afterEach(() => { vi.useRealTimers(); });

const acks = (h: InstanceType<typeof H.IngressHarness>) => h.trace.filter((e) => e.type === "ack");

/**
 * IR2, custody: the provider is told a message was taken only once its
 * inbox row is durable, or (Telegram, which confirms every update) the
 * owner is told it is not; a message the provider sends again is not run
 * again while its dedup id lives.
 */
describe("IR2: custody", () => {
  it("imsg: an acceptance that cannot be written is not acknowledged, and the next start answers it", async () => {
    await withHarness({ fault: { world: 1, at: 1, kind: "busy", times: 3 } }, async (h) => {
      await h.boot();
      await h.send(H.ownerMsg("u1", "uniform busy"));
      expect(h.trace.filter((e) => e.type === "handoff").map((e) => e.type === "handoff" && e.outcome)).toEqual(["threw", "threw", "threw"]);
      expect(h.sources.get("imessage")!.acked.size).toBe(0);
      await h.stop();
      await h.boot();
      expect(acks(h)).toEqual([{ type: "ack", world: 2, id: "u1", durable: true }]);
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });

  it("Telegram: an acceptance that cannot be written is confirmed anyway, and the owner is told, and it is answered from memory", async () => {
    await withHarness({ fault: { world: 1, at: 1, kind: "full" } }, async (h) => {
      await h.boot();
      await h.send(H.ownerMsg("t1", "tango full", "telegram"));
      expect(acks(h)).toEqual([{ type: "ack", world: 1, id: "t1", durable: false }]);
      const sent = h.trace.flatMap((e) => (e.type === "deliver" ? [e.text] : []));
      expect(sent.some((t) => /could not save/i.test(t))).toBe(true);
      expect(sent, JSON.stringify(sent)).toContainEqual(expect.stringMatching(/^re:.*tango full$/));
      expect(checkIngress(factsOf(h))).toEqual([]);
      await h.stop();
    });
  });

  it("a message sent again after it was answered is not run again", async () => {
    await withHarness({}, async (h) => {
      await h.boot();
      const m = H.ownerMsg("d1", "delta once");
      await h.send(m);
      await h.duplicate(m);
      await h.stop();
      await h.boot();
      await h.duplicate(m);
      expect(takesOf(h.turns(), m)).toHaveLength(1);
      expect(checkIngress(factsOf(h), { final: true }), JSON.stringify(h.trace)).toEqual([]);
      await h.stop();
    });
  });

  it("a message sent again while its first copy waits in the queue is not queued twice", async () => {
    await withHarness({ config: { steering: false } }, async (h) => {
      scriptedSdk.script(heldTurn("g1"));
      await h.boot();
      await h.send(H.ownerMsg("w1", "whiskey running"));
      const queued = H.ownerMsg("w2", "whiskey queued");
      await h.send(queued);
      await h.duplicate(queued);
      scriptedSdk.gates.release("g1");
      await h.quiesce();
      expect(takesOf(h.turns(), queued)).toHaveLength(1);
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });

  it("Q2: past the dedup window (7 days) the inbox runs a message sent again", async () => {
    await withHarness({}, async (h) => {
      await h.boot();
      const m = H.ownerMsg("d1", "delta first");
      await h.send(m);
      await h.advance(8 * 24 * 60 * 60_000);
      await h.stop();
      await h.boot();
      // The window is enforced when a later message is done.
      await h.send(H.ownerMsg("d2", "delta later"));
      await h.duplicate(m);
      expect(takesOf(h.turns(), m), pinnedIngress("Q2")).toHaveLength(2);
      expect(checkIngress(factsOf(h), { final: true }), pinnedIngress("Q2")).toEqual(["rerun:d1", "transcript-twice:d1"]);
      await h.stop();
    });
  });
});
