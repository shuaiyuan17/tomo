import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCostSummary, buildSessionCostReport, readCostEntries } from "../src/costs.js";
import { ledgerFileName, writeLedgerStarted } from "../src/usage/ledger.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date(2026, 11, 15, 12).getTime();

function ledgerDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tomo-test-costs-"));
  mkdirSync(dir, { recursive: true });
  return dir;
}

const row = (ts: number, sessionKey: string, costUsd: number) => `${JSON.stringify({ v: 1, ts, sessionKey, costUsd, source: "owner" })}\n`;

describe("readCostEntries (the /cost and tomo watch source)", () => {
  it("reads per-turn costs from the usage ledger, newest month files only, never the daemon log", () => {
    const dir = ledgerDir();
    const old = NOW - 90 * DAY;
    writeFileSync(join(dir, ledgerFileName(old)), row(old, "dm:a", 5));
    writeFileSync(join(dir, ledgerFileName(NOW - 20 * DAY)), row(NOW - 20 * DAY, "dm:a", 0.5) + "{torn" + "\n");
    writeFileSync(join(dir, ledgerFileName(NOW)), row(NOW - 3_600_000, "dm:a", 0.25) + row(NOW - 60_000, "task:s1", 1));

    const entries = readCostEntries({ usageDir: dir, since: NOW - 30 * DAY });
    expect(entries).toEqual([
      { time: NOW - 20 * DAY, session: "dm:a", cost: 0.5 },
      { time: NOW - 3_600_000, session: "dm:a", cost: 0.25 },
      { time: NOW - 60_000, session: "task:s1", cost: 1 },
    ]);

    // All time includes the old month.
    expect(readCostEntries({ usageDir: dir }).map((e) => e.cost)).toEqual([5, 0.5, 0.25, 1]);
  });

  it("adds the backfilled history only for a range that reaches before the ledger started", () => {
    const dir = ledgerDir();
    const started = NOW - 10 * DAY;
    writeLedgerStarted(dir, started);
    writeFileSync(join(dir, "backfill.ndjson"), row(NOW - 20 * DAY, "dm:a", 2));
    writeFileSync(join(dir, ledgerFileName(NOW)), row(NOW - DAY, "dm:a", 1));
    expect(readCostEntries({ usageDir: dir, since: NOW - 7 * DAY }).map((e) => e.cost)).toEqual([1]);
    expect(readCostEntries({ usageDir: dir, since: NOW - 30 * DAY }).map((e) => e.cost)).toEqual([2, 1]);
  });

  it("builds /cost for a session from the ledger", () => {
    const dir = ledgerDir();
    writeFileSync(join(dir, ledgerFileName(NOW)), row(NOW - 3_600_000, "dm:a", 0.25) + row(NOW - 2 * 3_600_000, "dm:b", 9));
    const text = String(buildSessionCostReport("dm:a", { usageDir: dir, now: NOW, locale: "en" }));
    expect(text).toContain("$0.2500");
    expect(text).not.toContain("$9.0000");
  });

  it("adds the total of all sessions and tasks for the owner only, without cloud spend", () => {
    const dir = ledgerDir();
    const cloud = `${JSON.stringify({ v: 1, ts: NOW - 3_600_000, sessionKey: "task:s2", costUsd: 50, source: "task", cloud: true })}\n`;
    writeFileSync(join(dir, ledgerFileName(NOW)),
      row(NOW - 3_600_000, "dm:a", 0.25) + row(NOW - 3_600_000, "task:s1", 4) + row(NOW - 3 * DAY, "dm:b", 9) + cloud);
    const report = (from: string, wholeInstall: boolean) => String(buildSessionCostReport("dm:a", { usageDir: from, now: NOW, locale: "en", wholeInstall }));
    expect(report(dir, true)).toContain("All sessions and tasks: 1d $4.25 · 7d $13.25 · 1mo $13.25");
    expect(report(dir, false)).not.toContain("All sessions");

    const alone = ledgerDir();
    writeFileSync(join(alone, ledgerFileName(NOW)), row(NOW - 3_600_000, "dm:a", 0.25));
    expect(report(alone, true)).not.toContain("All sessions");
  });

  it("shows cloud tasks' real spend on a line of its own, for the owner only, and out of every estimate", () => {
    const dir = ledgerDir();
    const cloud = (ts: number, costUsd: number) => `${JSON.stringify({ v: 1, ts, sessionKey: "task:s1", costUsd, source: "task", cloud: true })}\n`;
    writeFileSync(join(dir, ledgerFileName(NOW)), row(NOW - 3_600_000, "dm:a", 0.25) + cloud(NOW - 3_600_000, 0.4) + cloud(NOW - 3 * DAY, 2));
    const text = String(buildSessionCostReport("dm:a", { usageDir: dir, now: NOW, locale: "en", wholeInstall: true }));
    expect(text).toContain("billed to the API key (not in the above): 1d $0.40 · 7d $2.40 · 1mo $2.40");
    expect(String(buildSessionCostReport("dm:a", { usageDir: dir, now: NOW, locale: "en" }))).not.toContain("API key");
    const summary = buildCostSummary(readCostEntries({ usageDir: dir }));
    expect(summary).toMatch(/Total cost: +\$0\.2500/);
    expect(summary).toContain("Cloud tasks (billed to the API key): $2.4000");
  });
});
