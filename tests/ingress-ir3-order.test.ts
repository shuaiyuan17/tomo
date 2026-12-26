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
 * IR3, order: per session key, messages reach the model in the order they
 * arrived, across a restart too. F1: a message that arrives while Tomo is
 * down is handed over live as the channels start, before the replay of the
 * older messages still in the inbox, so it is answered first.
 */
describe("IR3: per-key order across a restart", () => {
  it("F1: after a crash, a message sent while Tomo was down is answered before an older one still received", async () => {
    await withHarness({ crash: [{ world: 1, kind: "inbox.start" }] }, async (h) => {
      await h.boot();
      await h.send(H.ownerMsg("s1", "sierra first"));
      expect(h.dead).toBe(true);
      await h.send(H.ownerMsg("s2", "sierra second"));
      await h.boot();
      const turns = h.turns().filter((t) => t.world === 2);
      expect(turns.map((t) => t.prompts.join("|").includes("sierra second") ? "s2" : "s1"), pinnedIngress("F1")).toEqual(["s2", "s1"]);
      // The late-answer note rides s1's turn, not s2's.
      expect(turns[1]!.prompts[0], pinnedIngress("F1")).toContain("being answered late");
      expect(checkIngress(factsOf(h), { final: true }), pinnedIngress("F1")).toEqual(["order:s1:s2"]);
      await h.stop();
    });
  });

  it("F1: after a clean stop, a message queued behind the running turn is answered after one sent while Tomo was down", async () => {
    await withHarness({ config: { steering: false } }, async (h) => {
      scriptedSdk.script(heldTurn("g1"));
      await h.boot();
      await h.send(H.ownerMsg("o1", "oscar running"));
      await h.send(H.ownerMsg("o2", "oscar queued"));
      await h.stop();
      await h.send(H.ownerMsg("o3", "oscar while down"));
      await h.boot();
      expect(checkIngress(factsOf(h), { final: true }), pinnedIngress("F1")).toEqual(["order:o2:o3"]);
      await h.stop();
    });
  });

  it("messages still in the inbox are replayed in the order they arrived", async () => {
    await withHarness({ config: { steering: false } }, async (h) => {
      scriptedSdk.script(heldTurn("g1"));
      await h.boot();
      await h.send(H.ownerMsg("n1", "november running"));
      for (const i of [2, 3, 4]) await h.send(H.ownerMsg(`n${i}`, `november ${i}`));
      h.kill("while n1 runs");
      await h.boot();
      const prompts = h.turns().filter((t) => t.world === 2).flatMap((t) => t.prompts).join("\n");
      expect(["november 2", "november 3", "november 4"].map((t) => prompts.indexOf(t))).toEqual([...["november 2", "november 3", "november 4"].map((t) => prompts.indexOf(t))].sort((a, b) => a - b));
      expect(checkIngress(factsOf(h), { final: true }).filter((c) => c.startsWith("order:"))).toEqual([]);
      await h.stop();
    });
  });
});
