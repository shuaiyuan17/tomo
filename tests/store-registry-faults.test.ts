import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamFs(await importOriginal()));
vi.mock("../src/sleep.js", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamSleep(await importOriginal()));
vi.mock("../src/db/sqlite.js", async (importOriginal) => (await import("./helpers/store-db-seam.js")).seamSqlite(await importOriginal()));

import { beginPoints, EACCES, EIO, ENOSPC, ENOSPC_TORN, enumerate, expectStoreCodes, SQLITE_BUSY, SQLITE_FULL, SQLITE_IOERR, sqlReadPoints, type Allowed, type Injection, type Scenario } from "./helpers/store-harness.js";
import { REGISTRY_SCENARIOS, X1, type RegCtx } from "./helpers/store-registry.js";

/**
 * The session registry's write points failed with ENOSPC (also torn: half
 * the bytes written), EIO and EACCES; the re-key's SQLite statements with
 * SQLITE_FULL, SQLITE_IOERR and SQLITE_BUSY. Then the next start and the
 * checker (docs/store-invariants.md).
 */

vi.setConfig({ testTimeout: 60_000 });
beforeAll(() => { vi.useFakeTimers({ toFake: ["Date"] }); });

async function expectRun(s: Scenario<RegCtx>, inj: Injection, allowed: Record<string, Allowed>, minRuns: number, filter?: Parameters<typeof enumerate>[2]): Promise<void> {
  const { tally, runs } = await enumerate(s, inj, filter);
  expectStoreCodes(tally, allowed);
  expect(runs).toBeGreaterThanOrEqual(minRuns);
}

const WRITE_FAULTS: Array<[string, Injection]> = [["ENOSPC", ENOSPC], ["ENOSPC, torn", ENOSPC_TORN], ["EIO", EIO], ["EACCES", EACCES]];

/** R1: the second save failed after the first published the old link's retirement (a temp write never renames, so `fsync:dir` is not among them). */
const R1_FAULT: Record<string, Allowed> = {
  mixed: { id: "R1", at: ["chmod:registry.tmp", "fsync:registry.tmp", "open-w:registry.tmp", "rename:registry", "write:registry.tmp"] },
};
/** N2: the ledger could not record the stub's stem, so the stub stays (by design) and the clear returns as if done. */
const N2: Record<string, Allowed> = {
  "false-ok": { id: "N2", at: ["mkdir:dir", "mkdir:ledger.lock", "rename:ledger", "rename:ledger.lock", "writeFile:ledger.lock", "writeFile:ledger.tmp"] },
};
/** R2: the expired file's delete failed; the entry is forgotten anyway and the file stays. */
const R2: Record<string, Allowed> = {
  [`forgot:${X1}`]: { id: "R2", at: ["unlink:session"] },
  [`expired-kept:${X1}`]: { id: "R2", at: ["unlink:session"] },
};

const S = REGISTRY_SCENARIOS;

describe.each(WRITE_FAULTS)("%s at each write point", (_name, inj) => {
  it("link over a linked session", () => expectRun(S.LINK_NEW, inj, R1_FAULT, 20));
  it("clear a stub", () => expectRun(S.CLEAR_STUB, inj, N2, 20));
  it("expiry cleanup at start", () => expectRun(S.CLEANUP, inj, R2, 30));
  it.each([
    ["link a stub", S.LINK_STUB], ["retire", S.RETIRE], ["rewind", S.REWIND], ["switch runtime", S.SWITCH],
    ["bookkeeping", S.BOOKKEEPING], ["re-key", S.REKEY], ["recovery from .bak", S.RECOVER_BAK], ["seed .bak", S.SEED_BAK], ["expiry cleanup of a shared id", S.CLEANUP_SHARED], ["expiry cleanup of a parked id", S.CLEANUP_PARKED], ["retire with a parked link", S.RETIRE_PARKED],
  ])("%s", (_n, s) => expectRun(s, inj, {}, 15));
});

describe("re-key: the notes database", () => {
  it("SQLITE_FULL at each statement that writes", () => expectRun(S.REKEY, SQLITE_FULL, {}, 4));
  it("SQLITE_IOERR at each statement that writes", () => expectRun(S.REKEY, SQLITE_IOERR, {}, 4));
  it("SQLITE_IOERR at each read", () => expectRun(S.REKEY, SQLITE_IOERR, {}, 2, sqlReadPoints));
  it("SQLITE_BUSY at each BEGIN", () => expectRun(S.REKEY, SQLITE_BUSY, {}, 2, beginPoints));
});
