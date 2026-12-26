import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());

const { withHarness, INGRESS_FAKE_TIMERS } = await import("./helpers/ingress-runner.js");
const H = await import("./helpers/ingress-harness.js");
const { checkIngress, factsOf, interruptedNotesOf, takesOf } = await import("./helpers/ingress-checker.js");
const { scriptedSdk } = await import("./helpers/scripted-sdk.js");
const { heldTurn } = await import("./helpers/ingress-scenarios.js");

beforeEach(() => { vi.useFakeTimers(INGRESS_FAKE_TIMERS); });
afterEach(() => { vi.useRealTimers(); });

/**
 * IR7, folded messages: a message steered into a running turn, or batched
 * with others into one, ends with that turn: its row is done when the turn
 * is, started when it is, and a crash in between tells the session about
 * every message the turn had taken, running none again.
 */
describe("IR7: a folded message's row ends with its turn", () => {
  it("a steer is started when the CLI takes it and done with the turn", async () => {
    await withHarness({}, async (h) => {
      scriptedSdk.script(heldTurn("g1"));
      await h.boot();
      await h.send(H.ownerMsg("s1", "sierra first"));
      await h.send(H.ownerMsg("s2", "sierra second"));
      expect(h.disk().rows.map((r) => r.status)).toEqual(["started", "started"]);
      scriptedSdk.gates.release("g1");
      await h.quiesce();
      const kinds = h.points.map((p) => `${p.kind}(${p.detail})`);
      expect(kinds.slice(-2)).toEqual(["inbox.done(s1)", "inbox.done(s2)"]);
      expect(h.turns()).toHaveLength(1);
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });

  it("a crash after the steer was taken: one note names both messages, neither runs again", async () => {
    await withHarness({}, async (h) => {
      scriptedSdk.script(heldTurn("g1"));
      await h.boot();
      const s1 = H.ownerMsg("s1", "sierra first");
      const s2 = H.ownerMsg("s2", "sierra second");
      await h.send(s1);
      await h.send(s2);
      h.kill("both taken");
      await h.boot();
      // On disk, or read by a turn: one note either way.
      const notes = interruptedNotesOf(factsOf(h), s1);
      expect(notes).toHaveLength(1);
      expect(notes[0]!.note).toMatch(/2 messages[\s\S]*sierra first[\s\S]*sierra second/);
      expect(interruptedNotesOf(factsOf(h), s2)).toEqual(notes);
      expect(h.turns().filter((t) => t.world === 2 && (takesOf([t], s1).length > 0 || takesOf([t], s2).length > 0))).toEqual([]);
      await h.stop();
    });
  });

  it("a batch is started and done as one", async () => {
    await withHarness({ config: { steering: false } }, async (h) => {
      scriptedSdk.script((prompt) => [{ gate: "cron" }, { text: `re:${prompt}` }, { result: "success" }]);
      await h.boot();
      h.cron(H.OWNER_KEY, "CRON weather");
      await h.quiesce();
      await h.send(H.ownerMsg("b1", "bravo first"));
      await h.send(H.ownerMsg("b2", "bravo second"));
      scriptedSdk.gates.release("cron");
      await h.quiesce();
      const inbox = h.points.filter((p) => p.kind === "inbox.start" || p.kind === "inbox.done").map((p) => `${p.kind}(${p.detail})`);
      expect(inbox).toEqual(["inbox.start(b1,b2)", "inbox.done(b1,b2)"]);
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });
});
