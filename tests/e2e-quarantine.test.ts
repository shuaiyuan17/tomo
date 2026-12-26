import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The browser tests' quarantine (tests/e2e/quarantine.json, docs/flaky-tests.md): a test known to
 * flake that could not be fixed yet runs in a CI job that does not block a merge. The list stays
 * short and young, so a flaky test is fixed or deleted, never parked.
 */
const MAX_ENTRIES = 3;
const MAX_AGE_DAYS = 14;

interface Entry { file: string; test: string; since: string; failure: string }
const root = join(import.meta.dirname, "..");
const entries = JSON.parse(readFileSync(join(root, "tests/e2e/quarantine.json"), "utf8")) as Entry[];

describe("the browser tests' quarantine", () => {
  it(`holds at most ${MAX_ENTRIES} tests`, () => {
    expect(entries.length, "Fix one before you quarantine another (docs/flaky-tests.md).").toBeLessThanOrEqual(MAX_ENTRIES);
  });

  it(`holds none for more than ${MAX_AGE_DAYS} days`, () => {
    const day = 24 * 60 * 60 * 1000;
    const old = entries.filter((entry) => {
      const since = Date.parse(`${entry.since}T00:00:00Z`);
      return !/^\d{4}-\d{2}-\d{2}$/.test(entry.since) || Number.isNaN(since) || since > Date.now() + day || Date.now() - since > MAX_AGE_DAYS * day;
    });
    expect(old.map((entry) => `${entry.test} (since ${entry.since})`), "Fix it, or delete the test; a later date is not a fix.").toEqual([]);
  });

  it("says, for each, how it failed, and names a test that is there", () => {
    for (const entry of entries) {
      expect(entry.failure.trim().length, entry.test).toBeGreaterThan(20);
      expect(entry.file).toMatch(/^tests\/e2e\/[\w-]+\.e2e\.ts$/);
      expect(existsSync(join(root, entry.file)), entry.file).toBe(true);
      expect(readFileSync(join(root, entry.file), "utf8").includes(entry.test), `${entry.file}: ${entry.test}`).toBe(true);
    }
    expect(new Set(entries.map((entry) => `${entry.file}\n${entry.test}`)).size).toBe(entries.length);
  });
});
