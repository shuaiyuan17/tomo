import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { flush, spawnTask, subsessionHarness, type SubsessionHarness, type TurnHandler } from "./helpers/subsession-harness.js";
import { SubsessionStore } from "../src/agent/subsessions/store.js";
import { COMPACTIONS_KEEP } from "../src/agent/subsessions/types.js";
import { buildTaskOwnerTools } from "../src/mcp/subsession-tools.js";
import { subsessionDetail, subsessionView } from "../src/web/subsessions-view.js";

/**
 * What a task's record keeps for "how full is its context": the last turn's
 * reading with the model's window, and the SDK's own compactions next to the
 * `/compact` runs; and what of it the web protocol carries.
 */
const T0 = Date.parse("2026-12-05T10:00:00Z");
let dir = "";
let path = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tomo-subctx-"));
  path = join(dir, "subsessions.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const harness = (onTurn: TurnHandler): SubsessionHarness => subsessionHarness({ path, clock: T0, onTurn });
const call = (tools: ReturnType<typeof buildTaskOwnerTools>, name: string, args: Record<string, unknown>) =>
  tools.find((t) => t.name === name)!.handler(args as never, undefined as never) as Promise<{ content: Array<{ text: string }> }>;

/** A turn that reads `used` of a `max` window and finishes. */
function turnReading(used: number, max?: number, estimated = false): TurnHandler {
  return (turn, h) => {
    h.service.noteToolUse(turn.key);
    h.context.set(turn.key, { used, estimated, ...(max !== undefined ? { max } : {}) });
    h.service.finish(turn.key, "done");
    return { ok: true };
  };
}

async function finished(h: SubsessionHarness) {
  h.service.start();
  const t = spawnTask(h, { parentKey: "dm:owner", title: "Ship it" });
  await flush();
  expect(h.store.get(t.id)?.status).toBe("finished");
  return t;
}

describe("a task's context reading", () => {
  it("keeps the last turn's reading with the model's window, and the web view carries both", async () => {
    const h = harness(turnReading(222_000, 1_000_000));
    const t = await finished(h);
    expect(h.store.get(t.id)).toMatchObject({ lastContextTokens: 222_000, lastContextMax: 1_000_000 });
    // Both survive a reload of the table.
    const reread = new SubsessionStore(path).get(t.id)!;
    expect(reread).toMatchObject({ lastContextTokens: 222_000, lastContextMax: 1_000_000 });
    expect(subsessionView(reread, "dm:owner", T0, false)!.context).toEqual({ used: 222_000, max: 1_000_000 });
    expect(subsessionDetail(reread, "dm:owner", T0, false)!.context).toEqual({ used: 222_000, max: 1_000_000 });
    expect(subsessionDetail(reread, "dm:owner", T0, false)).not.toHaveProperty("compactions");
  });

  it("sends the reading alone when the window is not known, and nothing for an estimate", async () => {
    const h = harness(turnReading(222_000));
    const t = await finished(h);
    expect(subsessionView(h.store.get(t.id)!, "dm:owner", T0, false)!.context).toEqual({ used: 222_000 });
    rmSync(path, { force: true });
    const guessed = harness(turnReading(9_000, 1_000_000, true));
    const g = await finished(guessed);
    expect(guessed.store.get(g.id)!.lastContextTokens).toBeUndefined();
    expect(subsessionView(guessed.store.get(g.id)!, "dm:owner", T0, false)).not.toHaveProperty("context");
  });

  it("sends none for a task that will not run again, or a record without a reading", async () => {
    const h = harness(turnReading(222_000, 1_000_000));
    const t = await finished(h);
    const record = h.store.get(t.id)!;
    expect(subsessionView({ ...record, status: "cancelled" }, "dm:owner", T0, false)).not.toHaveProperty("context");
    expect(subsessionView({ ...record, status: "failed" }, "dm:owner", T0, false)).not.toHaveProperty("context");
    expect(subsessionView({ ...record, lastContextTokens: undefined }, "dm:owner", T0, false)).not.toHaveProperty("context");
    expect(subsessionView({ ...record, lastContextMax: 0 }, "dm:owner", T0, false)!.context).toEqual({ used: 222_000 });
  });
});

describe("the SDK's own compactions of a task", () => {
  it("are kept on its record with the sizes the SDK gave, and reach task_progress and the web detail", async () => {
    const h = harness(turnReading(120_000, 1_000_000));
    const t = await finished(h);
    h.clock = T0 + 60_000;
    h.service.noteAutoCompaction(`task:${t.id}`, { before: 368_000, after: 42_000 });
    const record = new SubsessionStore(path).get(t.id)!;
    expect(record.compactions).toEqual([{ at: T0 + 60_000, by: "auto", ok: true, before: 368_000, after: 42_000 }]);
    // The turn's own reading is not touched: it follows when the turn ends.
    expect(record.lastContextTokens).toBe(120_000);
    expect(subsessionDetail(record, "dm:owner", T0, false)!.compactions).toEqual([{ at: T0 + 60_000, by: "auto", before: 368_000, after: 42_000 }]);
    const status = await call(buildTaskOwnerTools({ service: () => h.service, scope: () => "dm:owner" }), "task_progress", { id: t.id });
    expect(status.content[0].text).toContain("by the SDK on its own, in the middle of a turn (context near the model's window); context 368k → 42k tokens");
  });

  it("keeps one whose sizes the SDK did not give, ignores a key that is no task's, and keeps only the newest few", async () => {
    const h = harness(turnReading(120_000, 1_000_000));
    const t = await finished(h);
    h.service.noteAutoCompaction("dm:owner", { before: 1, after: 1 });
    h.service.noteAutoCompaction("task:s999", { before: 1, after: 1 });
    expect(h.store.get(t.id)!.compactions).toBeUndefined();
    h.service.noteAutoCompaction(`task:${t.id}`, { before: Number.NaN });
    expect(h.store.get(t.id)!.compactions).toEqual([{ at: T0, by: "auto", ok: true }]);
    for (let i = 0; i < COMPACTIONS_KEEP + 3; i++) h.service.noteAutoCompaction(`task:${t.id}`, { before: 300_000 + i, after: 40_000 });
    const kept = h.store.get(t.id)!.compactions!;
    expect(kept).toHaveLength(COMPACTIONS_KEEP);
    expect(kept.at(-1)!.before).toBe(300_000 + COMPACTIONS_KEEP + 2);
  });

  it("the web detail leaves out a compact that failed", async () => {
    const h = harness(turnReading(120_000, 1_000_000));
    const t = await finished(h);
    const record = { ...h.store.get(t.id)!, compactions: [
      { at: T0, by: "main" as const, ok: false, before: 300_000 },
      { at: T0 + 1, by: "limit" as const, ok: true, before: 510_000 },
    ] };
    expect(subsessionDetail(record, "dm:owner", T0, false)!.compactions).toEqual([{ at: T0 + 1, by: "limit", before: 510_000 }]);
  });
});
