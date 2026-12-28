import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());

const { withHarness, INGRESS_FAKE_TIMERS } = await import("./helpers/ingress-runner.js");
const H = await import("./helpers/ingress-harness.js");
const { checkIngress, factsOf } = await import("./helpers/ingress-checker.js");
const { scriptedSdk } = await import("./helpers/scripted-sdk.js");
type ScriptStep = import("./helpers/scripted-sdk.js").ScriptStep;
const { openTomoDb } = await import("../src/db/index.js");
const { join } = await import("node:path");

beforeEach(() => { vi.useFakeTimers(INGRESS_FAKE_TIMERS); });
afterEach(() => { vi.useRealTimers(); });

type Harness = InstanceType<typeof H.IngressHarness>;

/** Each row's going-out mark on disk, read with a connection of its own (null once the row is done: its record is gone). */
const marks = (h: Harness): Array<[string, string, unknown]> => {
  const db = openTomoDb(join(h.home, "data", "tomo.db"), { readOnly: true });
  try {
    return db.all<{ id: string; status: string; mark: unknown }>("SELECT id, status, json_extract(record, '$.replyGoingOut') AS mark FROM inbox ORDER BY seq")
      .map((r) => [r.id.split(":").at(-1)!, r.status, r.mark]);
  } finally { db.close(); }
};

/** The interrupted note the second world's wake read. */
const wakeNote = (h: Harness): string => h.turns().find((t) => t.world === 2)?.prompts[0] ?? "";

const GOING_OUT = /a reply to it had been going out, before its record was written/;
const NOTHING_SENT = /its record showed nothing sent after it/;

/** World 1 runs `m`'s turn on `script` (holding at a gate), then dies there; world 2 starts and wakes. */
async function killAt(h: Harness, m: ReturnType<typeof H.ownerMsg>, script: ScriptStep[]): Promise<void> {
  scriptedSdk.script(script);
  await h.boot();
  await h.send(m);
  h.kill("held at a gate");
  await h.boot();
}

/**
 * F10 and CJ1 (fixed as far as the wake goes): a turn's reply is recorded when
 * the turn ends, so before each send the inbox marks the session's started rows
 * as having a reply going out (DurableInbox.markReplyGoingOut). A restart in
 * between tells the wake the owner may already hold part or all of the reply.
 */
describe("a restart after a reply began to go out", () => {
  it("before the first send: no mark, and the wake is the plain one", async () => {
    await withHarness({}, async (h) => {
      const m = H.ownerMsg("g1", "golf before any send");
      scriptedSdk.script([{ gate: "never" }]);
      await h.boot();
      await h.send(m);
      expect(marks(h).map(([, status, mark]) => [status, mark])).toEqual([["started", null]]);
      h.kill("before the first send");
      await h.boot();
      expect(wakeNote(h)).toMatch(NOTHING_SENT);
      expect(wakeNote(h)).not.toMatch(GOING_OUT);
      expect(checkIngress(factsOf(h))).toEqual([]);
      await h.stop();
    });
  });

  it("after the first block's send and before the next: marked, and the wake is warned", async () => {
    await withHarness({}, async (h) => {
      const m = H.ownerMsg("g2", "golf between blocks");
      scriptedSdk.script([{ text: "first part" }, { gate: "never" }]);
      await h.boot();
      await h.send(m);
      expect(h.trace.filter((e) => e.type === "deliver").map((e) => (e as { text: string }).text)).toEqual(["first part"]);
      expect(marks(h).map(([, status, mark]) => [status, mark])).toEqual([["started", 1]]);
      h.kill("between blocks");
      await h.boot();
      expect(wakeNote(h)).toMatch(GOING_OUT);
      expect(wakeNote(h)).not.toMatch(NOTHING_SENT);
      expect(checkIngress(factsOf(h))).toEqual([]);
      await h.stop();
    });
  });

  it("after the last block's send and before the turn's record: the wake is warned", async () => {
    await withHarness({}, async (h) => {
      await killAt(h, H.ownerMsg("g3", "golf after the last block"), [{ text: "first part" }, { text: "last part" }, { gate: "never" }]);
      expect(wakeNote(h)).toMatch(GOING_OUT);
      expect(checkIngress(factsOf(h))).toEqual([]);
      await h.stop();
    });
  });

  it("a kill at the turn's transcript append, after every send: the wake is warned", async () => {
    // The dry run says where world 1 writes the reply's entry; the second run dies just before it.
    const where = await withHarness({}, async (h) => {
      scriptedSdk.script([{ text: "only part" }, { result: "success" }]);
      await h.boot();
      await h.send(H.ownerMsg("g4", "golf at the append"));
      return h.points.find((p) => p.world === 1 && p.kind === "transcript" && p.detail.includes(":assistant:"))!.index;
    });
    await withHarness({ crash: [{ world: 1, at: where }] }, async (h) => {
      scriptedSdk.script([{ text: "only part" }, { result: "success" }]);
      await h.boot();
      await h.send(H.ownerMsg("g4", "golf at the append"));
      expect(h.current?.alive).toBe(false);
      await h.boot();
      expect(wakeNote(h)).toMatch(GOING_OUT);
      expect(checkIngress(factsOf(h))).toEqual([]);
      await h.stop();
    });
  });

  it("a turn that ends: its row is done and the mark goes with its record", async () => {
    await withHarness({}, async (h) => {
      scriptedSdk.script([{ text: "all of it" }, { result: "success" }]);
      await h.boot();
      await h.send(H.ownerMsg("g5", "golf whole turn"));
      expect(marks(h).map(([, status, mark]) => [status, mark])).toEqual([["done", null]]);
      await h.stop();
    });
  });

  it("a clean stop before any send: the cut-short turn's recorded silence is not read as something sent", async () => {
    await withHarness({}, async (h) => {
      const m = H.ownerMsg("g6", "golf cut short by a stop");
      scriptedSdk.script([{ gate: "never" }]);
      await h.boot();
      await h.send(m);
      await h.stop();
      // The manager ends a turn shutdown cut short with NO_REPLY, and the turn records it.
      expect(h.disk().transcripts.get("dm_owner")?.map((l) => l.content)).toEqual(["golf cut short by a stop", "NO_REPLY"]);
      await h.boot();
      expect(wakeNote(h)).toMatch(NOTHING_SENT);
      expect(wakeNote(h)).not.toMatch(/showed something sent|a reply to it that was not delivered/);
      expect(checkIngress(factsOf(h))).toEqual([]);
      await h.stop();
    });
  });
});
