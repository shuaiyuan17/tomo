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

/**
 * IR5, admission fails closed, before durability: nothing of a sender
 * admission refuses is stored (inbox row, transcript, note) or run, and no
 * fault or crash changes that (the refusal makes no write to fail or die at).
 */
describe("IR5: admission before durability", () => {
  it("a stranger's DM and a message from a group not allowlisted: no point reached but the acknowledgement, nothing stored, nothing run", async () => {
    await withHarness({}, async (h) => {
      await h.boot();
      const before = h.points.length;
      await h.send(H.strangerMsg("x1", "xray stranger"));
      await h.send({ ...H.groupMsg("x2", "xray other group"), chatId: "-2002", key: "telegram:-2002", stranger: true });
      await h.send({ ...H.groupMsg("x3", "xray from the owner's group but not mentioned"), isMentioned: false, stranger: true, chatId: "-3003", key: "telegram:-3003" });
      expect(h.points.slice(before).map((p) => p.kind)).toEqual(["ack", "ack", "ack"]);
      await h.stop();
      await h.boot();
      const facts = factsOf(h);
      expect(facts.disk.rows).toEqual([]);
      expect(facts.turns).toEqual([]);
      expect(checkIngress(facts, { final: true })).toEqual([]);
      await h.stop();
    });
  });

  it("someone else writing from the owner's group is admitted to the group's session, not the owner's", async () => {
    await withHarness({}, async (h) => {
      await h.boot();
      await h.send(H.groupMsg("y1", "yankee from Pat"));
      expect(h.turns().map((t) => t.key)).toEqual([H.GROUP_KEY]);
      expect([...h.disk().transcripts.keys()]).toEqual(["telegram_-1001"]);
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });
});
