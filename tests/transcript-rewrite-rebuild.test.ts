import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamFs(await importOriginal()));
vi.mock("../src/sleep.js", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamSleep(await importOriginal()));

import { REBUILD, enumerate, expectCodes, interleave, sdk, syncRollup, type Allowed, type Injection, type Placement } from "./helpers/rewrite-harness.js";

/**
 * A rollup over a day that already has its block (the rebuild path): the old
 * block leaves with the range and is archived as `_superseded`
 * (`supersededRecords`, src/lcm/compact.ts); the checker names a replaced
 * block not archived so (`no-superseded`). The same kills, faults and
 * placements as the first rollup, with the same findings at the same points.
 */

// Hundreds of runs a test, each a few milliseconds: on a loaded machine the default 5 s is too tight.
vi.setConfig({ testTimeout: 60_000 });
beforeAll(() => { vi.useFakeTimers({ toFake: ["Date"] }); });

const r = sdk(REBUILD);

async function expectRun(inj: Injection, allowed: Record<string, Allowed>): Promise<void> {
  const { tally, runs } = await enumerate(r, inj);
  expectCodes(tally, allowed);
  expect(runs).toBeGreaterThanOrEqual(20);
}

async function expectPlaced(place: Placement, allowed: Record<string, Allowed>, minRuns: number): Promise<void> {
  const { tally, runs } = await interleave(r, place);
  expectCodes(tally, allowed);
  expect(runs).toBeGreaterThanOrEqual(minRuns);
}

/** A failure after the rename throws (chmod) and skips the drain and the trigger: F3. A lost trigger alone: F2. */
const WRITE_FAULTS: Record<string, Allowed> = {
  "false-fail": { id: "F3", at: ["chmod:session"] },
  "no-trigger": { id: "F2", at: ["appendFile:trigger", "chmod:session"] },
};

describe("rebuild of a day's block", () => {
  it("killed before or after each write point", async () => {
    await expectRun({ kind: "kill", when: "before" }, {
      "orphan-verify": { id: "F6", at: ["writeFile:verify"] },
      "no-trigger": { id: "F2", at: ["appendFile:trigger", "chmod:session", "fsync:dir"] },
    });
    await expectRun({ kind: "kill", when: "after" }, {
      "orphan-verify": { id: "F6", at: ["mkdir:verify"] },
      "no-trigger": { id: "F2", at: ["chmod:session", "fsync:dir", "rename:session"] },
    });
  });
  it("a write or read fault", async () => {
    for (const code of ["ENOSPC", "EIO", "EACCES"] as const) await expectRun({ kind: "fault", code }, WRITE_FAULTS);
    await expectRun({ kind: "fault", code: "ENOSPC", torn: true }, {
      "false-fail": { id: "F3", at: ["chmod:session"] },
      "no-trigger": { id: "F3", at: ["chmod:session"] },
    });
    await expectRun({ kind: "fault", code: "EIO", reads: true }, {
      "false-fail": { id: "F3", at: ["fstat:session"] },
      "no-trigger": { id: "F3", at: ["fstat:session"] },
    });
  });
  it("against another writer", async () => {
    await expectPlaced("append", {}, 40);
    await expectPlaced("held", { "lost:ap*": { id: "Q1", at: ["held to appendFile:trigger", "held to end"] } }, 6);
    await expectPlaced("partial", {
      "lost:ap*": { id: "Q1", at: ["fstat:session to end", "rename:session to end", "stat:session to end"] },
      "lost-partial": { id: "Q1", at: ["fstat:session to never", "rename:session to never", "stat:session to never"] },
    }, 100);
  });
  it("a second rebuild between the archive's dedupe read and its locked append archives the old block twice", () =>
    expectPlaced({ rewriter: "compact", run: syncRollup }, {
      "archived-twice:block*": { id: "F4", at: ["mkdir:archive.lock", "mkdir:dir", "read:archive", "rename:archive.lock", "writeFile:archive.lock"] },
    }, 40));
});
