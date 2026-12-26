import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamFs(await importOriginal()));
vi.mock("../src/sleep.js", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamSleep(await importOriginal()));

import { CAP, RELINK, REPAIR, cap, expectCodes, interleave, prune, relink, sdk, syncRollup, type Allowed, type Placement, type Runnable, type Tally } from "./helpers/rewrite-harness.js";
import { ROTATION, rotate } from "./helpers/rewrite-rotation.js";

/**
 * Relink, usage cap, repair and transcript rotation against another writer
 * at every point, as in transcript-rewrite-interleave.test.ts.
 */

// Hundreds of runs a test, each a few milliseconds: on a loaded machine the default 5 s is too tight.
vi.setConfig({ testTimeout: 60_000 });
beforeAll(() => { vi.useFakeTimers({ toFake: ["Date"] }); });

async function expectPlaced(r: Runnable, place: Placement, allowed: Record<string, Allowed>, minRuns: number): Promise<void> {
  const { tally, runs } = await interleave(r, place);
  expectCodes(tally, allowed);
  expect(runs).toBeGreaterThanOrEqual(minRuns);
}

const SECOND_REWRITERS: Placement[] = [
  { rewriter: "prune", run: prune }, { rewriter: "relink", run: relink }, { rewriter: "cap", run: cap }, { rewriter: "compact", run: syncRollup },
];

describe("relink", () => {
  const r = sdk(RELINK);
  it("keeps a line appended before any point, and a second rewriter's work", async () => {
    await expectPlaced(r, "append", {}, 15);
    for (const p of SECOND_REWRITERS) await expectPlaced(r, p, {}, 15);
  });
  it("loses only what lands after its drain", async () => {
    await expectPlaced(r, "held", { "lost:ap*": { id: "Q1", at: ["held to end"] } }, 5);
    await expectPlaced(r, "partial", {
      "lost:ap*": { id: "Q1", at: ["fstat:session to end", "read:session to end", "rename:session to end", "stat:session to end"] },
      "lost-partial": { id: "Q1", at: ["fstat:session to never", "read:session to never", "rename:session to never", "stat:session to never"] },
    }, 80);
  });
});

describe("usage cap", () => {
  const r = sdk(CAP);
  it("keeps a line appended before any point, and a second rewriter's work", async () => {
    await expectPlaced(r, "append", {}, 15);
    for (const p of SECOND_REWRITERS) await expectPlaced(r, p, {}, 15);
  });
  it("loses only what lands after its drain", async () => {
    await expectPlaced(r, "held", { "lost:ap*": { id: "Q1", at: ["held to end"] } }, 5);
    await expectPlaced(r, "partial", {
      "lost:ap*": { id: "Q1", at: ["fstat:session to end", "rename:session to end", "stat:session to end"] },
      "lost-partial": { id: "Q1", at: ["fstat:session to never", "rename:session to never", "stat:session to never"] },
    }, 80);
  });
});

describe("repair before resume", () => {
  const r = sdk(REPAIR);
  it("keeps a second rewriter's work (it refuses a replaced file)", async () => {
    for (const p of SECOND_REWRITERS) await expectPlaced(r, p, {}, 10);
  });
  it("loses a line appended between its read and its rename: it has no late splice", () =>
    expectPlaced(r, "append", {
      "lost:ap*": { id: "F1", at: ["copyFile:session.bak", "fstat:session", "fsync:session.tmp", "open-w:session.tmp", "rename:session", "stat:session", "write:session.tmp"] },
    }, 10));
  it("loses a write through an fd opened before its rename: it has no drain", () =>
    expectPlaced(r, "held", { "lost:ap*": { id: "F1", at: ["held to chmod:session", "held to end", "held to fsync:dir", "held to open-r:dir"] } }, 4));
  it("loses a line finished after its read", () =>
    expectPlaced(r, "partial", {
      "lost:ap*": {
        id: "F1",
        at: [
          "fstat:session to chmod:session", "fstat:session to end", "fstat:session to rename:session", "fstat:session to stat:session",
          "rename:session to chmod:session", "rename:session to end",
          "stat:session to chmod:session", "stat:session to end", "stat:session to fstat:session", "stat:session to rename:session", "stat:session to stat:session",
        ],
      },
      "lost-partial": { id: "Q1", at: ["fstat:session to never", "rename:session to never", "stat:session to never"] },
    }, 30));
});

describe("transcript rotation", () => {
  it("keeps a line appended before any point, and runs one at a time against a second rotation", async () => {
    await expectPlaced(ROTATION, "append", {}, 30);
    await expectPlaced(ROTATION, { rewriter: "rotation", run: rotate }, {}, 30);
  });
  it("loses a write through an fd opened before the rename that lands after the drain", () =>
    expectPlaced(ROTATION, "held", { "lost:10": { id: "Q1", at: ["held to end", "held to readFile:rotation.lock", "held to unlink:rotation.lock"] } }, 5));
  it("drops an unfinished last line it read (F5), and loses one begun after its last read and finished after the drain (Q1)", async () => {
    const dry = await ROTATION.run();
    const rename = dry.points.find((p) => p.label === "rename:transcript")!.index;
    // The last read of the transcript before the rename: a half written before it is a fragment the rotation saw.
    const lastRead = Math.max(...dry.points.filter((p) => p.index < rename && /^(read|fstat):transcript$/.test(p.label)).map((p) => p.index));
    const { tally, runs } = await interleave(ROTATION, "partial");
    const seen: Tally = new Map();
    const after: Tally = new Map();
    for (const [code, wheres] of tally) {
      for (const where of wheres) {
        const into = Number(where.split(" ")[0]) <= lastRead ? seen : after;
        into.set(code, [...(into.get(code) ?? []), where]);
      }
    }
    expectCodes(seen, {
      "lost:10": { id: "F5", at: ["fstat:transcript to end", "open-r:transcript to end", "read:transcript to end", "stat:transcript to end"] },
      "lost-partial": { id: "F5", at: ["fstat:transcript to never", "open-r:transcript to never", "read:transcript to never", "stat:transcript to never"] },
    });
    // As for the compact, the cap and the relink (transcript-rewrite-interleave.test.ts).
    expectCodes(after, {
      "lost:10": { id: "Q1", at: ["rename:transcript to end", "stat:transcript to end"] },
      "lost-partial": { id: "Q1", at: ["rename:transcript to never", "stat:transcript to never"] },
    });
    expect(runs).toBeGreaterThanOrEqual(50);
  });
});
