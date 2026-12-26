import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());

const { enumerateFaults, describeTally, pinnedIngress, INGRESS_FAKE_TIMERS } = await import("./helpers/ingress-runner.js");
const { IngressHarness, ownerMsg } = await import("./helpers/ingress-harness.js");
const { checkIngress, factsOf } = await import("./helpers/ingress-checker.js");
const S = await import("./helpers/ingress-scenarios.js");

/**
 * Storage and channel faults at every point of every scenario: each inbox
 * write fails as SQLite would (I/O error, SQLITE_BUSY past the busy
 * timeout, disk full), each transcript or notes write with ENOSPC, each
 * acknowledgement is lost, each delivery throws, each CLI dies as it takes
 * a prompt. One fault per run; the process goes on, then the same recovery
 * as a crash run, and the checks.
 */

afterEach(() => { vi.useRealTimers(); });

const cases: Array<{ scenario: typeof S.ONE_IMESSAGE; codes: Record<string, string> }> = [
  { scenario: S.ONE_IMESSAGE, codes: {} },
  { scenario: S.ONE_TELEGRAM, codes: {} },
  { scenario: S.STEER, codes: { "order:s1:s2": "F2" } },
  { scenario: S.STEER_INTO_CRON, codes: {} },
  { scenario: S.BATCH_BEHIND_CRON, codes: {} },
  { scenario: S.TWO_KEYS, codes: {} },
  { scenario: S.ACROSS_RESTART, codes: { "order:r1:r3": "F2", "waiting:r1": "F3", "waiting:r2": "F3" } },
];

describe("faults at every point of every scenario", () => {
  for (const { scenario, codes } of cases) {
    it(scenario.name, async () => {
      vi.useFakeTimers(INGRESS_FAKE_TIMERS);
      const { tally } = await enumerateFaults(scenario, ["ioerr", "busy", "full"]);
      const findings = [...new Set(Object.values(codes))].join(", ") || "none";
      expect([...tally.keys()].sort(), `${pinnedIngress(findings)}\n${describeTally(tally)}`).toEqual(Object.keys(codes).sort());
    }, 60_000);
  }
});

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
