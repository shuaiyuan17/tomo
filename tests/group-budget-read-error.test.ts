import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A read that fails part-way through a ledger file the reader has already
// cached: the cap must not count the day from the rows read before the failure.
const failRead = { on: false };
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    readSync: (...args: Parameters<typeof real.readSync>) => {
      if (failRead.on) throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
      return real.readSync(...args);
    },
  };
});
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const { GroupBudget } = await import("../src/agent/group-budget.js");
const { readCostEntries } = await import("../src/costs.js");
const { ledgerFileName } = await import("../src/usage/ledger.js");

const GROUP = "telegram:-100";
const NOW = Date.UTC(2026, 2, 10, 12);
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tomo-budget-read-error-")); });
afterEach(() => { failRead.on = false; rmSync(dir, { recursive: true, force: true }); });

const spend = (costUsd: number) => appendFileSync(join(dir, ledgerFileName(NOW)),
  `${JSON.stringify({ v: 1, ts: NOW - 1000, sessionKey: GROUP, source: "group", costUsd })}\n`);

describe("a ledger read that fails after an earlier one succeeded", () => {
  it("counts the group's day as spent, not as what was cached before", () => {
    const budget = new GroupBudget({ usageDir: () => dir, timeZone: () => "UTC", now: () => NOW, groupOfTask: () => undefined });
    spend(1);
    expect(budget.spentToday(GROUP)).toBe(1);
    spend(10);
    failRead.on = true;
    expect(budget.spentToday(GROUP)).toBeNull();
    expect(budget.check(GROUP, 5)).toMatchObject({ over: true, spentUsd: null });
  });

  it("the Cost page still shows what it has", () => {
    spend(1);
    expect(readCostEntries({ usageDir: dir })).toHaveLength(1);
    spend(10);
    failRead.on = true;
    expect(readCostEntries({ usageDir: dir })).toHaveLength(1);
  });
});
