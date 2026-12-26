import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());

const { withHarness, INGRESS_FAKE_TIMERS } = await import("./helpers/ingress-runner.js");
const H = await import("./helpers/ingress-harness.js");
const { checkIngress, factsOf, interruptedNotesOf } = await import("./helpers/ingress-checker.js");
const { scriptedSdk } = await import("./helpers/scripted-sdk.js");
const { heldTurn } = await import("./helpers/ingress-scenarios.js");
const { GROUP_PROMPT_MARK } = await import("./helpers/agent-mocks.js");

beforeEach(() => { vi.useFakeTimers(INGRESS_FAKE_TIMERS); });
afterEach(() => { vi.useRealTimers(); });

/**
 * IR6, audience on replay: a group's message replayed after a crash runs on
 * the group's session with the group's prompt, and the note about a group's
 * interrupted turn is queued on the group's session, never the owner's.
 */
describe("IR6: a replayed group message keeps its audience", () => {
  it("received at the crash: replayed on the group's session and prompt", async () => {
    await withHarness({ crash: [{ world: 1, kind: "inbox.start" }] }, async (h) => {
      await h.boot();
      await h.send(H.groupMsg("k2", "kilo group"));
      await h.boot();
      const turns = h.turns();
      expect(turns.map((t) => t.key)).toEqual([H.GROUP_KEY]);
      expect(turns[0]!.systemPrompt).toContain(GROUP_PROMPT_MARK);
      // The "answered late" note rides the group's turn, not the owner's session.
      expect(turns[0]!.prompts[0]).toContain("being answered late");
      expect(h.disk().notes).toEqual([]);
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });

  it("started at the crash: the interrupted note is for the group's session", async () => {
    await withHarness({}, async (h) => {
      scriptedSdk.script(heldTurn("g1"));
      await h.boot();
      const cut = H.groupMsg("k3", "kilo group mid turn");
      await h.send(cut);
      h.kill("mid turn");
      await h.boot();
      // On disk, or read by a turn: on the group's session either way.
      expect(interruptedNotesOf(factsOf(h), cut).map((n) => n.key)).toEqual([H.GROUP_KEY]);
      await h.send(H.ownerMsg("k4", "kilo owner after"));
      // The owner's turn does not carry the group's note.
      const owner = h.turns().filter((t) => t.key === H.OWNER_KEY);
      expect(owner.map((t) => t.prompts.join("\n").includes("kilo group mid turn"))).toEqual([false]);
      await h.stop();
    });
  });

  it("the checker names a message run on another session, or a group's message on the owner's prompt", () => {
    const m = H.groupMsg("z1", "zulu");
    const facts = {
      sent: [m],
      turns: [{ n: 1, world: 1, key: H.OWNER_KEY, query: 0, prompts: ["zulu"], end: "result", systemPrompt: "" },
        { n: 2, world: 1, key: H.GROUP_KEY, query: 1, prompts: ["zulu"], end: "result", systemPrompt: "full" }],
      trace: [], disk: { rows: [], notes: [], transcripts: new Map() }, divergence: [], rejections: [],
    };
    expect(checkIngress(facts)).toEqual(expect.arrayContaining(["audience:z1", "audience-prompt:z1"]));
  });
});
