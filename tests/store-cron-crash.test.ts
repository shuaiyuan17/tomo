import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamFs(await importOriginal()));
vi.mock("../src/sleep.js", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamSleep(await importOriginal()));
vi.mock("../src/db/sqlite.js", async (importOriginal) => (await import("./helpers/store-db-seam.js")).seamSqlite(await importOriginal()));

import {
  type Allowed, beginPoints, EACCES, EIO, ENOSPC, ENOSPC_TORN, enumerate, expectStoreCodes, fsReadPoints, KILL_AFTER, KILL_BEFORE,
  SQLITE_BUSY, SQLITE_FULL, SQLITE_IOERR, sqlReadPoints, type Injection, type PointFilter, type Scenario,
} from "./helpers/store-harness.js";
import { LEGACY_IMPORT, SCHEDULER, SCHEDULER_AFTER_CRASH, SCHEDULER_DOWNTIME, TABLE_SCENARIOS } from "./helpers/store-cron.js";

/**
 * Cron, every point of every operation: each store mutation (one
 * transaction), the scheduler's first tick after a start (recovery, the
 * staleness pass, the owner report, the due-scan, two dispatches and their
 * outcomes, the agent's turn start and end), and the import of the old jobs
 * file. Killed before and after each write point and each turn boundary;
 * each statement that writes failed with SQLITE_FULL and SQLITE_IOERR, each
 * read with SQLITE_IOERR, each BEGIN with SQLITE_BUSY, each file read with
 * EIO. After a kill: a restart (two minutes, or three hours, later), ten
 * minutes of ticks, another restart. No code may show
 * (docs/store-invariants.md): no run lost or run twice, nothing reported
 * as done that was not, nothing the owner is not told.
 */

vi.setConfig({ testTimeout: 60_000 });
beforeAll(() => { vi.useFakeTimers({ toFake: ["Date"] }); });

const INJECTIONS: Array<[string, Injection, PointFilter | undefined]> = [
  ["killed before each write point", KILL_BEFORE, undefined],
  ["killed after each write point", KILL_AFTER, undefined],
  ["SQLITE_FULL at each statement that writes", SQLITE_FULL, undefined],
  ["SQLITE_IOERR at each statement that writes", SQLITE_IOERR, undefined],
  ["SQLITE_IOERR at each read", SQLITE_IOERR, sqlReadPoints],
  ["SQLITE_BUSY at each BEGIN", SQLITE_BUSY, beginPoints],
  ["EIO at each file read", EIO, fsReadPoints],
];

async function expectClean(s: Scenario<never>, inj: Injection, filter: PointFilter | undefined, minRuns: number): Promise<void> {
  const { tally, runs } = await enumerate(s, inj, filter);
  expectStoreCodes(tally, {});
  expect(runs).toBeGreaterThanOrEqual(minRuns);
}

describe.each(Object.entries(TABLE_SCENARIOS))("store: %s", (_name, s) => {
  // A notes write reads nothing inside its transaction.
  it.each(INJECTIONS)("%s", (_label, inj, filter) => expectClean(s as Scenario<never>, inj, filter, filter === sqlReadPoints ? 0 : 1));
});

describe.each([["scheduler, restarted two minutes on", SCHEDULER], ["scheduler, restarted three hours on", SCHEDULER_DOWNTIME]])("%s", (_name, s) => {
  it.each(INJECTIONS)("%s", (_label, inj, filter) => expectClean(s as Scenario<never>, inj, filter, 2));
});

/**
 * N3: the owner report about the two interrupted runs is delivered, then its
 * acknowledgement (one transaction per kind of notice) is killed or fails at
 * any of its statements: the report goes again later. At least once, by
 * design; the labels are the acknowledgement's statements.
 */
const told = (at: string[]): Record<string, Allowed> => ({
  "told-twice:hourly": { id: "N3", at },
  "told-twice:reminder": { id: "N3", at },
});
const AFTER_CRASH: Record<string, Record<string, Allowed>> = {
  "killed before each write point": told(["sql.commit:db", "sql.update:cron_jobs"]),
  "killed after each write point": { "told-twice:hourly": { id: "N3", at: ["sql.commit:db", "sql.update:cron_jobs"] }, "told-twice:reminder": { id: "N3", at: ["sql.update:cron_jobs"] } },
  "SQLITE_FULL at each statement that writes": told(["sql.commit:db", "sql.update:cron_jobs"]),
  "SQLITE_IOERR at each statement that writes": told(["sql.commit:db", "sql.update:cron_jobs"]),
  "SQLITE_IOERR at each read": told(["sql.select:cron_jobs", "sql.select:meta"]),
  "SQLITE_BUSY at each BEGIN": told(["sql.begin:db"]),
  "EIO at each file read": told(["readFile:cron.legacy", "stat:db"]),
};

describe("scheduler, the first tick after a crash mid-run (recovery settles two open run tokens)", () => {
  it.each(INJECTIONS)("%s", async (label, inj, filter) => {
    const { tally, runs } = await enumerate(SCHEDULER_AFTER_CRASH as Scenario<never>, inj, filter);
    expectStoreCodes(tally, AFTER_CRASH[label]);
    expect(runs).toBeGreaterThanOrEqual(2);
  });
});

describe("legacy jobs file import at start", () => {
  it.each([
    ...INJECTIONS,
    ["ENOSPC at each file write", ENOSPC, undefined],
    ["ENOSPC, torn, at each file write", ENOSPC_TORN, undefined],
    ["EACCES at each file write", EACCES, undefined],
  ] as Array<[string, Injection, PointFilter | undefined]>)("%s", (_label, inj, filter) => expectClean(LEGACY_IMPORT as Scenario<never>, inj, filter, 1));
});
