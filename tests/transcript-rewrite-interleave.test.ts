import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamFs(await importOriginal()));
vi.mock("../src/sleep.js", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamSleep(await importOriginal()));

import { COMPACT, PRUNE, PRUNE_OVER_ARCHIVE, cap, expectCodes, interleave, prune, relink, sdk, syncRollup, type Allowed, type Placement, type Runnable } from "./helpers/rewrite-harness.js";

/**
 * The compact and the prune against another writer, at every point of their
 * run: the SDK appending a whole line, a write through an fd opened before
 * the rename, a line written in two halves (or never finished), and a second
 * rewriter run whole in between (deferred while the first holds the archive
 * lock, as it would block there). The second rewriter is what an ungated run
 * meets: no daemon, or `--no-daemon-check`; the daemon's reservations keep
 * two of its own apart (docs/transcript-rewrite-invariants.md).
 */

// Hundreds of runs a test, each a few milliseconds: on a loaded machine the default 5 s is too tight.
vi.setConfig({ testTimeout: 60_000 });
beforeAll(() => { vi.useFakeTimers({ toFake: ["Date"] }); });

async function expectPlaced(r: Runnable, place: Placement, allowed: Record<string, Allowed>, minRuns: number): Promise<void> {
  const { tally, runs } = await interleave(r, place);
  expectCodes(tally, allowed);
  expect(runs).toBeGreaterThanOrEqual(minRuns);
}

/** The write that lands on the old inode after the drain read it (the drain stops after two quiet passes). */
const HELD_AFTER_DRAIN: Allowed = { id: "Q1", at: ["held to appendFile:trigger", "held to end"] };

for (const [s, n] of [[COMPACT, 40], [PRUNE, 30]] as const) {
  describe(`${s.name} against another writer`, () => {
    const r = sdk(s);
    it("a whole line appended before any point is kept, once, in order", () => expectPlaced(r, "append", {}, n));
    it("a write through an fd opened before the rename is drained, unless it lands after the drain", () =>
      expectPlaced(r, "held", { "lost:ap*": HELD_AFTER_DRAIN }, 6));
    // `lost-raw:2`: the third unparseable line, after the fixture's two.
    it("an unparseable line written through such an fd is drained as it is", () =>
      expectPlaced(r, "held-raw", { "lost-raw:2": HELD_AFTER_DRAIN }, 6));
    it("a line written in two halves is waited for, or refused, unless it starts after the last read and ends after the drain", () =>
      expectPlaced(r, "partial", {
        // Started after the splice's last read, finished after the drain: renamed over, then written to the old inode.
        "lost:ap*": { id: "Q1", at: ["fstat:session to end", "rename:session to end", "stat:session to end"] },
        // The same half from a writer that died: a fragment the rewrite never read.
        "lost-partial": { id: "Q1", at: ["fstat:session to never", "rename:session to never", "stat:session to never"] },
      }, 85));
  });
}

describe("compact against a second rewriter", () => {
  const r = sdk(COMPACT);
  it("a prune, relink or usage cap in between: the compact refuses or keeps their work", async () => {
    await expectPlaced(r, { rewriter: "prune", run: prune }, {}, 40);
    await expectPlaced(r, { rewriter: "relink", run: relink }, {}, 40);
    await expectPlaced(r, { rewriter: "cap", run: cap }, {}, 40);
  });
  // The archive's dedupe read is under the archive lock with its append: the range is archived once.
  it("a second compact of the range in between: the compact refuses or finds the range done, and nothing is archived twice", () =>
    expectPlaced(r, { rewriter: "compact", run: syncRollup }, {}, 40));
});

describe("prune against a second rewriter", () => {
  const r = sdk(PRUNE);
  it("a prune, relink, usage cap or compact in between breaks nothing", async () => {
    await expectPlaced(r, { rewriter: "prune", run: prune }, {}, 30);
    await expectPlaced(r, { rewriter: "relink", run: relink }, {}, 30);
    await expectPlaced(r, { rewriter: "cap", run: cap }, {}, 30);
    await expectPlaced(r, { rewriter: "compact", run: syncRollup }, {}, 30);
  });
  // Both archive what they stub, under the archive lock with the dedupe read: each original is kept once, as it was.
  it("two prunes over an archive that already holds one of the originals: each original kept once", () =>
    expectPlaced(sdk(PRUNE_OVER_ARCHIVE), { rewriter: "prune", run: prune }, {}, 30));
});
