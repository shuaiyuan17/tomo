import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());

const { pinnedIngress, INGRESS_FAKE_TIMERS } = await import("./helpers/ingress-runner.js");
const { IngressHarness, ownerMsg } = await import("./helpers/ingress-harness.js");
const { checkIngress, factsOf } = await import("./helpers/ingress-checker.js");

/** F2 in detail (the enumeration is in ingress-faults-*.test.ts). */

afterEach(() => { vi.useRealTimers(); });

describe("F2: a message whose transcript entry cannot be written", () => {
  it("is left unanswered, and untold, until the next start, while later messages are answered", async () => {
    vi.useFakeTimers(INGRESS_FAKE_TIMERS);
    const h = new IngressHarness({ fault: { world: 1, at: 2, kind: "ioerr" } });
    try {
      await h.boot();
      expect(h.points.map((p) => p.kind)).toEqual(["inbox.cleanStop"]);
      await h.send(ownerMsg("v1", "victor first"));
      await h.send(ownerMsg("v2", "victor second"));
      await h.advance(60 * 60_000);
      const facts = factsOf(h);
      expect(facts.trace.find((e) => e.type === "fault")).toMatchObject({ point: expect.stringContaining("transcript(dm:owner:user:victor first)") });
      // Nothing reached the owner about v1: only v2's reply.
      expect(facts.trace.filter((e) => e.type === "deliver").map((e) => e.type === "deliver" && e.text), pinnedIngress("F2")).toEqual([expect.stringMatching(/victor second$/)]);
      expect(facts.disk.rows.find((r) => r.msgId === "v1")?.status, pinnedIngress("F2")).toBe("received");
      expect(checkIngress(facts), pinnedIngress("F2")).toEqual(["lost:v1"]);
      // The next start answers it, late and after v2.
      await h.stop();
      await h.boot();
      const after = checkIngress(factsOf(h), { final: true });
      expect(after, pinnedIngress("F2")).toEqual(["order:v1:v2"]);
      await h.stop();
    } finally {
      h.dispose();
    }
  });
});
