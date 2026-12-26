import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamFs(await importOriginal()));
vi.mock("../src/sleep.js", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamSleep(await importOriginal()));
vi.mock("../src/db/sqlite.js", async (importOriginal) => (await import("./helpers/store-db-seam.js")).seamSqlite(await importOriginal()));

import { expectStoreCodes, interleave } from "./helpers/store-harness.js";
import { CLI_DISABLE_HOURLY, CLI_EDIT_HOURLY, CLI_REMOVE_REMINDER, SCHEDULER } from "./helpers/store-cron.js";

/**
 * `tomo cron` (or the web Study, or a `schedule_*` tool in another session)
 * changing a job just before each point of the daemon's tick, outside its
 * transactions (BEGIN IMMEDIATE would make it wait). Then ten minutes of
 * ticks and a restart, and `checkCron` (docs/store-invariants.md).
 */

vi.setConfig({ testTimeout: 60_000 });
beforeAll(() => { vi.useFakeTimers({ toFake: ["Date"] }); });

describe("the scheduler's tick, against another process", () => {
  it("a removed one-shot never comes back, and runs only if its run was claimed before the removal (Q2)", async () => {
    const { tally, runs } = await interleave(SCHEDULER, CLI_REMOVE_REMINDER, () => []);
    expectStoreCodes(tally, { "ran-after-remove:reminder": { id: "Q2", at: ["turn:agent"] } });
    expect(runs).toBeGreaterThanOrEqual(60);
  });

  it("a recurring job disabled while it runs keeps a next run it will never fire (C1)", async () => {
    const { tally } = await interleave(SCHEDULER, CLI_DISABLE_HOURLY, () => []);
    expectStoreCodes(tally, {
      "ran-disabled:hourly": { id: "Q2", at: ["turn:agent"] },
      // From its claim (markStarted) to its outcome (markRun): the outcome advances nextRunAt without looking at `enabled`.
      "ghost-next:hourly": { id: "C1", at: ["readFile:cron.legacy", "sql.begin:db", "sql.select:cron_jobs", "sql.select:meta", "stat:db", "turn:agent", "turn:agent-done"] },
    });
  });

  it("a reschedule while the run is in flight is refused, and one before it replaces the due run", async () => {
    const { tally } = await interleave(SCHEDULER, CLI_EDIT_HOURLY, () => []);
    expectStoreCodes(tally, {});
  });
});
