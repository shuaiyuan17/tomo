import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamFs(await importOriginal()));
vi.mock("../src/sleep.js", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamSleep(await importOriginal()));
vi.mock("../src/db/sqlite.js", async (importOriginal) => (await import("./helpers/store-db-seam.js")).seamSqlite(await importOriginal()));

import { EIO, enumerate, expectStoreCodes, fsReadPoints, KILL_AFTER, KILL_BEFORE, type Allowed, type Injection, type Scenario } from "./helpers/store-harness.js";
import { REGISTRY_SCENARIOS, X1, type RegCtx } from "./helpers/store-registry.js";

/**
 * The session registry and what a start does to it, killed just before and
 * just after each of its write points, and each read point failed with EIO.
 * After each run, the next start (two hours on) and, for a re-key, the
 * owner adoption's retry; then `checkRegistry`. The codes a run may show are
 * the pinned findings and nothing else (docs/store-invariants.md).
 */

vi.setConfig({ testTimeout: 60_000 });
beforeAll(() => { vi.useFakeTimers({ toFake: ["Date"] }); });

async function expectRun(s: Scenario<RegCtx>, inj: Injection, allowed: Record<string, Allowed>, minRuns: number, filter?: Parameters<typeof enumerate>[2]): Promise<void> {
  const { tally, runs } = await enumerate(s, inj, filter);
  expectStoreCodes(tally, allowed);
  expect(runs).toBeGreaterThanOrEqual(minRuns);
}

/** R1: the old link retired by the first save, the new one never linked: every point from the first rename to the second. */
const R1_KILL: Record<string, Allowed> = {
  mixed: { id: "R1", at: ["chmod:registry.tmp", "fsync:dir", "fsync:registry.tmp", "open-w:registry.tmp", "rename:registry", "write:registry.tmp"] },
};
/** N1: each start killed inside a recovery from `.bak` leaves one more hard link to the bad file. */
const N1_BEFORE: Record<string, Allowed> = {
  "corrupt-pileup": { id: "N1", at: ["chmod:registry.tmp", "fsync:registry.tmp", "open-w:registry.tmp", "rename:registry", "write:registry.tmp"] },
};
const N1_AFTER: Record<string, Allowed> = {
  "corrupt-pileup": { id: "N1", at: ["chmod:registry.tmp", "fsync:registry.tmp", "link:registry.corrupt", "open-w:registry.tmp", "write:registry.tmp"] },
};
/** R2: an expired file the cleanup could not see or delete is forgotten with its entry, and stays on disk. */
const R2_READ: Record<string, Allowed> = {
  [`forgot:${X1}`]: { id: "R2", at: ["exists:session"] },
  [`expired-kept:${X1}`]: { id: "R2", at: ["exists:session"] },
};
/** R3: an `existsSync` that fails reads as "no transcript": the re-key moves nothing and the history stays under the old name. */
const R3: Record<string, Allowed> = { "unreadable-transcript": { id: "R3", at: ["exists:transcript"] } };

const S = REGISTRY_SCENARIOS;

describe("link over a linked session (two saves)", () => {
  it("killed before each write point", () => expectRun(S.LINK_NEW, KILL_BEFORE, R1_KILL, 20));
  it("killed after each write point", () => expectRun(S.LINK_NEW, KILL_AFTER, R1_KILL, 20));
  it("EIO at each read point", () => expectRun(S.LINK_NEW, EIO, {}, 8, fsReadPoints));
});

describe.each([
  ["link a stub", S.LINK_STUB],
  ["retire", S.RETIRE],
  ["clear a stub", S.CLEAR_STUB],
  ["rewind", S.REWIND],
  ["switch runtime", S.SWITCH],
  ["bookkeeping", S.BOOKKEEPING],
  ["seed .bak at start", S.SEED_BAK],
  ["expiry cleanup of an id a live entry holds", S.CLEANUP_SHARED],
  ["expiry cleanup of an id another key holds parked", S.CLEANUP_PARKED],
  ["retire with a parked link", S.RETIRE_PARKED],
])("%s", (_name, s) => {
  it("killed before each write point", () => expectRun(s, KILL_BEFORE, {}, 15));
  it("killed after each write point", () => expectRun(s, KILL_AFTER, {}, 15));
  it("EIO at each read point", () => expectRun(s, EIO, {}, 5, fsReadPoints));
});

describe("re-key (transcripts, ledger, notes database, registry), then the retry", () => {
  it("killed before each write point", () => expectRun(S.REKEY, KILL_BEFORE, {}, 30));
  it("killed after each write point", () => expectRun(S.REKEY, KILL_AFTER, {}, 30));
  it("EIO at each read point", () => expectRun(S.REKEY, EIO, R3, 20, fsReadPoints));
});

describe("expiry cleanup at start", () => {
  it("killed before each write point", () => expectRun(S.CLEANUP, KILL_BEFORE, {}, 30));
  it("killed after each write point", () => expectRun(S.CLEANUP, KILL_AFTER, {}, 30));
  // A failed read of the registry deletes nothing (`cleaned-unreadable` never shows); a failed `existsSync` of the expired file is R2.
  it("EIO at each read point", () => expectRun(S.CLEANUP, EIO, R2_READ, 12, fsReadPoints));
});

describe("recovery from .bak at start", () => {
  it("killed before each write point", () => expectRun(S.RECOVER_BAK, KILL_BEFORE, N1_BEFORE, 15));
  it("killed after each write point", () => expectRun(S.RECOVER_BAK, KILL_AFTER, N1_AFTER, 15));
  it("EIO at each read point", () => expectRun(S.RECOVER_BAK, EIO, {}, 8, fsReadPoints));
});
