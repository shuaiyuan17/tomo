import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamFs(await importOriginal()));
vi.mock("../src/sleep.js", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamSleep(await importOriginal()));

import { COMPACT, PRUNE, enumerateDepth2, expectCodes } from "./helpers/rewrite-harness.js";

/**
 * Two crashes in a row: the operation killed just after each of its write
 * points, the next attempt (after the resume's relink and repair and the
 * sweeps) killed just after each of its own, then a clean attempt. Every
 * pair is run.
 */

// Hundreds of runs a test, each a few milliseconds: on a loaded machine the default 5 s is too tight.
vi.setConfig({ testTimeout: 120_000 });
beforeAll(() => { vi.useFakeTimers({ toFake: ["Date"] }); });

/** `<first kill> then <second kill>`. */
const parts = (label: string): [string, string] => label.split(" then ") as [string, string];
/** Between the publish and the trigger: the first kill there leaves no trigger, and no later attempt writes one (the range is done). */
const F2_WINDOW = new Set(["rename:session", "chmod:session", "fsync:dir"]);

describe("crash, then a crash in the retry", () => {
  it("compact: only an empty verify dir and the lost trigger", async () => {
    const { tally, runs } = await enumerateDepth2(COMPACT);
    expect(runs).toBeGreaterThanOrEqual(400);
    expectCodes(tally, {
      "orphan-verify": { id: "F6", at: (l) => parts(l).includes("mkdir:verify") },
      "no-trigger": { id: "F2", at: (l) => F2_WINDOW.has(parts(l)[0]) },
    });
  });

  it("prune: only the retry's own staging file, which waits for the next compact's sweep", async () => {
    const { tally, runs } = await enumerateDepth2(PRUNE);
    expect(runs).toBeGreaterThanOrEqual(200);
    expectCodes(tally, {
      // The sweep in recovery ran before the retry died; a prune never sweeps.
      "orphan-tmp": { id: "N1", at: (l) => /^(open-w|write|fsync):session\.tmp$/.test(parts(l)[1]) },
    });
  });
});
