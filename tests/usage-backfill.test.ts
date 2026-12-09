import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKFILL_FILE, LEDGER_STARTED_FILE, ledgerFileName, writeLedgerStarted } from "../src/usage/ledger.js";
import { LedgerReader } from "../src/usage/ledger-reader.js";
import { buildCostReport } from "../src/usage/cost-report.js";

const LA = "America/Los_Angeles";
const at = (iso: string) => Date.parse(iso);

// The command that wrote backfill.ndjson is gone; installs that ran it keep the history.
describe("backfilled history", () => {
  let usage: string;
  beforeEach(() => { usage = mkdtempSync(join(tmpdir(), "tomo-backfill-")); });
  afterEach(() => { rmSync(usage, { recursive: true, force: true }); });

  it("the report reads both files and never a backfilled row from after the marker", () => {
    writeLedgerStarted(usage, at("2026-09-23T00:00:00-07:00"));
    writeFileSync(join(usage, BACKFILL_FILE), [
      { v: 1, ts: at("2026-09-22T10:00:00-07:00"), sessionKey: "dm:owner", source: "owner", costUsd: 3, tokens: { input: 0, output: 0, cacheRead: 0, cacheCreated: 0 }, backfilled: true },
      // Hand-made or stale: after the start, so the live ledger's to tell.
      { v: 1, ts: at("2026-09-23T10:00:00-07:00"), sessionKey: "dm:owner", source: "owner", costUsd: 100, tokens: { input: 0, output: 0, cacheRead: 0, cacheCreated: 0 }, backfilled: true },
    ].map((r) => JSON.stringify(r) + "\n").join(""));
    const ts = at("2026-09-23T10:00:00-07:00");
    writeFileSync(join(usage, ledgerFileName(ts)), JSON.stringify({ v: 1, ts, sessionKey: "dm:owner", source: "owner", costUsd: 4, tokens: { input: 0, output: 0, cacheRead: 0, cacheCreated: 0 } }) + "\n");
    const reader = new LedgerReader(usage);
    const cost = () => buildCostReport(reader, { from: "2026-09-22", to: "2026-09-23", timeZone: LA, now: at("2026-09-30T12:00:00-07:00"),
      describeSession: (k) => ({ label: k, kind: "dm" }) });
    expect(cost().days.map((d) => d.costUsd)).toEqual([3, 4]);
    expect(cost().recordedSince).toBe(at("2026-09-22T10:00:00-07:00"));
    // No marker: no history is added.
    rmSync(join(usage, LEDGER_STARTED_FILE));
    expect(cost().days.map((d) => d.costUsd)).toEqual([0, 4]);
  });
});
