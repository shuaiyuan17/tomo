import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamFs(await importOriginal()));
vi.mock("../src/sleep.js", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamSleep(await importOriginal()));

import { CAP, COMPACT, PRUNE, PRUNE_OVER_ARCHIVE, RELINK, REPAIR, enumerate, expectCodes, sdk, type Allowed, type Injection, type Runnable } from "./helpers/rewrite-harness.js";
import { ROTATION } from "./helpers/rewrite-rotation.js";

/**
 * Every durable write point of each rewriter, killed just before, killed just
 * after, and failed with ENOSPC (also torn: half the bytes written), EIO and
 * EACCES; every read point failed with EIO. After each run: the resume's
 * relink and repair, the sweeps, the operation again, then the checker
 * (tests/helpers/rewrite-checker.ts). The codes a run may show are the pinned
 * findings and nothing else (docs/transcript-rewrite-invariants.md).
 */

// Hundreds of runs a test, each a few milliseconds: on a loaded machine the default 5 s is too tight.
vi.setConfig({ testTimeout: 60_000 });
beforeAll(() => { vi.useFakeTimers({ toFake: ["Date"] }); });

const KILL_BEFORE: Injection = { kind: "kill", when: "before" };
const KILL_AFTER: Injection = { kind: "kill", when: "after" };
const ENOSPC: Injection = { kind: "fault", code: "ENOSPC" };
const ENOSPC_TORN: Injection = { kind: "fault", code: "ENOSPC", torn: true };
const EIO: Injection = { kind: "fault", code: "EIO" };
const EACCES: Injection = { kind: "fault", code: "EACCES" };
const EIO_READS: Injection = { kind: "fault", code: "EIO", reads: true };

async function expectRun(r: Runnable, inj: Injection, allowed: Record<string, Allowed>, minRuns: number): Promise<void> {
  const { tally, runs } = await enumerate(r, inj);
  expectCodes(tally, allowed);
  expect(runs).toBeGreaterThanOrEqual(minRuns);
}

/** Nothing after the rename throws (the mode is set on the temp, the drain reports): a failed trigger append is all that remains, F2. */
const writeFaults = (trigger: boolean): Record<string, Allowed> => (trigger ? { "no-trigger": { id: "F2", at: ["appendFile:trigger"] } } : {});

describe("compact (the chain-checked rollup)", () => {
  const r = sdk(COMPACT);
  it("killed before each write point", () => expectRun(r, KILL_BEFORE, {
    "no-trigger": { id: "F2", at: ["appendFile:trigger", "fsync:dir"] },
  }, 20));
  it("killed after each write point", () => expectRun(r, KILL_AFTER, {
    "no-trigger": { id: "F2", at: ["fsync:dir", "rename:session"] },
  }, 20));
  it("ENOSPC at each write point", () => expectRun(r, ENOSPC, writeFaults(true), 20));
  // A torn trigger append still leaves the file, and the file is the signal.
  it("ENOSPC with half the bytes written", () => expectRun(r, ENOSPC_TORN, {}, 20));
  it("EIO at each write point", () => expectRun(r, EIO, writeFaults(true), 20));
  it("EACCES at each write point", () => expectRun(r, EACCES, writeFaults(true), 20));
  // A failed read in the drain after the publish ends the drain and is reported, not thrown.
  it("EIO at each read point", () => expectRun(r, EIO_READS, {}, 15));
});

describe("prune", () => {
  const r = sdk(PRUNE);
  it("killed before each write point", () => expectRun(r, KILL_BEFORE, { "no-trigger": { id: "F2", at: ["appendFile:trigger", "fsync:dir"] } }, 15));
  it("killed after each write point", () => expectRun(r, KILL_AFTER, { "no-trigger": { id: "F2", at: ["fsync:dir", "rename:session"] } }, 15));
  it("ENOSPC at each write point", () => expectRun(r, ENOSPC, writeFaults(true), 15));
  it("ENOSPC with half the bytes written", () => expectRun(r, ENOSPC_TORN, {}, 15));
  it("EIO at each write point", () => expectRun(r, EIO, writeFaults(true), 15));
  it("EACCES at each write point", () => expectRun(r, EACCES, writeFaults(true), 15));
  it("EIO at each read point", () => expectRun(r, EIO_READS, {}, 10));
});

describe("prune over an archive that already holds one of its originals", () => {
  // The dedupe read under the archive lock is in every run: its read points fail too.
  const r = sdk(PRUNE_OVER_ARCHIVE);
  it("killed before each write point", () => expectRun(r, KILL_BEFORE, { "no-trigger": { id: "F2", at: ["appendFile:trigger", "fsync:dir"] } }, 15));
  it("killed after each write point", () => expectRun(r, KILL_AFTER, { "no-trigger": { id: "F2", at: ["fsync:dir", "rename:session"] } }, 15));
  it("ENOSPC at each write point", () => expectRun(r, ENOSPC, writeFaults(true), 15));
  it("ENOSPC with half the bytes written", () => expectRun(r, ENOSPC_TORN, {}, 15));
  it("EIO at each write point", () => expectRun(r, EIO, writeFaults(true), 15));
  it("EACCES at each write point", () => expectRun(r, EACCES, writeFaults(true), 15));
  // N3: the dedupe read is best effort; failed, it skips nothing, and the original already there is archived again.
  it("EIO at each read point", () => expectRun(r, EIO_READS, {
    "archived-twice:d1*": { id: "N3", at: ["exists:archive", "fstat:archive", "open-r:archive", "read:archive"] },
  }, 14));
});

describe("relink (re-pointing records written after a compact)", () => {
  const r = sdk(RELINK);
  for (const inj of [KILL_BEFORE, KILL_AFTER, ENOSPC, ENOSPC_TORN, EIO, EACCES, EIO_READS]) {
    it(`breaks nothing: ${JSON.stringify(inj)}`, () => expectRun(r, inj, {}, 5));
  }
});

describe("usage cap", () => {
  const r = sdk(CAP);
  it("killed before or after each write point: nothing", async () => {
    await expectRun(r, KILL_BEFORE, {}, 5);
    await expectRun(r, KILL_AFTER, {}, 5);
  });
  for (const inj of [ENOSPC, ENOSPC_TORN, EIO, EACCES]) {
    it(`a write fault: ${JSON.stringify(inj)}`, () => expectRun(r, inj, writeFaults(false), 5));
  }
  it("EIO at each read point", () => expectRun(r, EIO_READS, {}, 10));
});

describe("repair before resume", () => {
  const r = sdk(REPAIR);
  it("killed before or after each write point: nothing", async () => {
    await expectRun(r, KILL_BEFORE, {}, 5);
    await expectRun(r, KILL_AFTER, {}, 5);
  });
  // A failed read or backup copy is a refusal: the file untouched, never a throw out of prepareResume.
  it("EIO at each read point", () => expectRun(r, EIO_READS, {}, 5));
  for (const inj of [ENOSPC, ENOSPC_TORN, EIO, EACCES]) {
    it(`a write fault: ${JSON.stringify(inj)}`, () => expectRun(r, inj, writeFaults(false), 5));
  }
});

describe("transcript rotation", () => {
  for (const inj of [KILL_BEFORE, KILL_AFTER, ENOSPC, ENOSPC_TORN, EIO, EACCES, EIO_READS]) {
    it(`breaks nothing: ${JSON.stringify(inj)}`, () => expectRun(ROTATION, inj, {}, 12));
  }

  // The recovery runs two hours after the crash: started in a month's last hours, it is in the next month.
  it("breaks nothing when the month ends before the recovery", async () => {
    const now = new Date(vi.getRealSystemTime());
    const lastHour = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) - 30 * 60_000;
    const clock = vi.spyOn(vi, "getRealSystemTime").mockReturnValue(lastHour);
    try {
      await expectRun(ROTATION, KILL_AFTER, {}, 12);
    } finally {
      clock.mockRestore();
    }
  });
});
