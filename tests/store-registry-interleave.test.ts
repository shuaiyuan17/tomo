import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamFs(await importOriginal()));
vi.mock("../src/sleep.js", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamSleep(await importOriginal()));
vi.mock("../src/db/sqlite.js", async (importOriginal) => (await import("./helpers/store-db-seam.js")).seamSqlite(await importOriginal()));

import { expectStoreCodes, interleave } from "./helpers/store-harness.js";
import { CLI_CLEAR_GROUP, REGISTRY_SCENARIOS, registryLocks } from "./helpers/store-registry.js";

/**
 * `tomo config sessions` (a CLI process: its store starts, sweeps, seeds
 * `.bak`, cleans up, then clears the group's session) run whole just before
 * each point of a daemon operation, deferred while the daemon holds the
 * registry, ledger or transcripts lock. Afterwards both changes are on disk
 * (`lost-update:cli`, `lost-update:daemon`), no key has two active entries,
 * no link is forgotten (docs/store-invariants.md). The link mutators of one
 * save (link a stub, retire, rewind, switch) share their shape with
 * `link a stub`'s single save and are not repeated here.
 */

vi.setConfig({ testTimeout: 60_000 });
beforeAll(() => { vi.useFakeTimers({ toFake: ["Date"] }); });

const S = REGISTRY_SCENARIOS;

describe.each([
  ["link over a linked session", S.LINK_NEW, 30],
  ["link a stub", S.LINK_STUB, 20],
  ["clear a stub", S.CLEAR_STUB, 30],
  ["bookkeeping", S.BOOKKEEPING, 60],
  ["re-key", S.REKEY, 50],
  ["expiry cleanup at start", S.CLEANUP, 40],
  ["recovery from .bak at start", S.RECOVER_BAK, 25],
])("%s, against a CLI clear at every point", (_name, s, minRuns) => {
  it("loses neither process's change", async () => {
    const { tally, runs } = await interleave(s, CLI_CLEAR_GROUP, registryLocks);
    expectStoreCodes(tally, {});
    expect(runs).toBeGreaterThanOrEqual(minRuns);
  });
});
