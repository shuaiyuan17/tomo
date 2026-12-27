import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());

const { withHarness, INGRESS_FAKE_TIMERS } = await import("./helpers/ingress-runner.js");
const H = await import("./helpers/ingress-harness.js");
const { scriptedSdk } = await import("./helpers/scripted-sdk.js");
const { heldTurn } = await import("./helpers/ingress-scenarios.js");
const { openTomoDb } = await import("../src/db/index.js");
const { rmSync, writeFileSync } = await import("node:fs");
const { join } = await import("node:path");

beforeEach(() => { vi.useFakeTimers(INGRESS_FAKE_TIMERS); });
afterEach(() => { vi.useRealTimers(); });

type Harness = InstanceType<typeof H.IngressHarness>;
const turnsIn = (h: Harness, world: number) => h.turns().filter((t) => t.world === world);
const GROUP_CHAT = H.GROUP_KEY.slice("telegram:".length);
const deliveredIn = (h: Harness, world: number) => h.trace.filter((e) => e.type === "deliver" && e.world === world && e.chatId === GROUP_CHAT).length;
const toldOwnerIn = (h: Harness, world: number) => h.trace.filter((e) => e.type === "deliver" && e.world === world && e.chatId !== GROUP_CHAT).map((e) => (e as { text: string }).text);
const pausesFile = (h: Harness) => join(h.home, "data", "pauses.json");
/** The interrupted-wake marks on disk, read with a connection of its own. */
const wakes = (h: Harness): string[] => {
  const db = openTomoDb(join(h.home, "data", "tomo.db"), { readOnly: true });
  try {
    return db.all<{ key: string }>("SELECT key FROM meta WHERE key LIKE 'inbox_wake:%'").map((r) => r.key);
  } finally { db.close(); }
};

/**
 * P1 (docs/store-invariants.md): a start that cannot read pauses.json does not
 * know which groups are paused. A group's work accepted before that start is
 * neither run nor dropped: its inbox rows and wake marks wait for a start that
 * can read the file.
 */
describe("P1: a group's accepted work survives a start that cannot read pauses.json", () => {
  it("a parked message and a cut-short one: held through the unreadable start, answered after a readable one", async () => {
    await withHarness({}, async (h) => {
      scriptedSdk.script(heldTurn("g1"));
      await h.boot();
      // The first message's turn holds mid-tool; the second waits behind it on the same session.
      await h.send(H.groupMsg("g1", "golf cut short"));
      await h.send(H.groupMsg("g2", "golf parked"));
      expect(h.disk().rows.map((r) => [r.msgId, r.status])).toEqual([["g1", "started"], ["g2", "received"]]);
      h.kill("mid turn");

      writeFileSync(pausesFile(h), "");
      await h.boot();
      await h.settle();
      expect(turnsIn(h, 2)).toEqual([]);
      expect(deliveredIn(h, 2)).toBe(0);
      expect(toldOwnerIn(h, 2)).toEqual([expect.stringMatching(/could not read[\s\S]*kept, unanswered/)]);
      // The parked row is still pending; the cut-short one is in the interrupted note its turn will read.
      expect(h.disk().rows.filter((r) => r.status !== "done").map((r) => r.msgId)).toEqual(["g2"]);
      await h.stop();

      rmSync(pausesFile(h));
      await h.boot();
      await h.settle();
      const turns = turnsIn(h, 3);
      expect(turns.map((t) => t.key)).toEqual([H.GROUP_KEY]);
      expect(turns[0]!.prompts.join("\n")).toMatch(/golf parked/);
      expect(turns[0]!.prompts.join("\n")).toMatch(/golf cut short/);
      expect(deliveredIn(h, 3)).toBe(1);
      expect(h.disk().rows.filter((r) => r.status !== "done")).toEqual([]);
      expect(wakes(h)).toEqual([]);
      await h.stop();
    });
  });

  it("a cut-short message's wake: held through the unreadable start, run after a readable one", async () => {
    await withHarness({}, async (h) => {
      scriptedSdk.script(heldTurn("g1"));
      await h.boot();
      await h.send(H.groupMsg("g1", "golf cut short"));
      h.kill("mid turn");

      writeFileSync(pausesFile(h), "");
      await h.boot();
      await h.settle();
      expect(turnsIn(h, 2)).toEqual([]);
      expect(wakes(h)).toEqual([`inbox_wake:${H.GROUP_KEY}`]);
      await h.stop();

      rmSync(pausesFile(h));
      await h.boot();
      await h.settle();
      const turns = turnsIn(h, 3);
      expect(turns.map((t) => t.key)).toEqual([H.GROUP_KEY]);
      expect(turns[0]!.prompts.join("\n")).toMatch(/name="wake"[\s\S]*golf cut short|golf cut short[\s\S]*name="wake"/);
      expect(deliveredIn(h, 3)).toBe(1);
      expect(wakes(h)).toEqual([]);
      await h.stop();
    });
  });

  it("a group paused in the file still has its accepted work dropped", async () => {
    await withHarness({}, async (h) => {
      scriptedSdk.script(heldTurn("g1"));
      await h.boot();
      await h.send(H.groupMsg("g1", "golf cut short"));
      await h.send(H.groupMsg("g2", "golf parked"));
      h.current!.parts.pauses.pause(H.GROUP_KEY);
      h.kill("mid turn");

      await h.boot();
      await h.settle();
      expect(turnsIn(h, 2)).toEqual([]);
      expect(h.disk().rows.filter((r) => r.status !== "done")).toEqual([]);
      expect(wakes(h)).toEqual([]);
      await h.stop();
    });
  });
});
