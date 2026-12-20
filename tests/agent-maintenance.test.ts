import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const archiveStops: Array<ReturnType<typeof vi.fn>> = [];
vi.mock("../src/sessions/archive-image-strip-sweep.js", () => ({
  startArchiveImageStripSweep: () => {
    const stop = vi.fn();
    archiveStops.push(stop);
    return { stop };
  },
}));
vi.mock("../src/memory/history.js", () => ({ memoryHistoryDir: () => "/nonexistent", sweepMemoryHistory: () => 0 }));
vi.mock("../src/db/index.js", () => ({ sharedTomoDb: () => ({}) }));
vi.mock("../src/memory/ledger.js", () => ({ pruneMemoryLedgerText: () => 0 }));
vi.mock("../src/memory/checks.js", () => ({ pruneMemoryCheckText: () => 0 }));

const { AgentMaintenance } = await import("../src/agent/maintenance.js");
const { config } = await import("../src/config.js");

const sessions = { pruneLegacyStemLedger: () => {}, migrationStatus: () => ({ ambiguous: 0, sidecars: 0, orphans: 0 }) };
const oauth = { refreshExpiringTokens: async () => [] };
type StartArgs = Parameters<InstanceType<typeof AgentMaintenance>["start"]>;
const start = (m: InstanceType<typeof AgentMaintenance>) =>
  m.start(sessions as unknown as StartArgs[0], oauth as unknown as StartArgs[1], () => false);

describe("AgentMaintenance", () => {
  afterEach(() => {
    vi.useRealTimers();
    archiveStops.length = 0;
  });

  it("a second start before stop starts nothing, and stop leaves no timer behind", () => {
    vi.useFakeTimers();
    const m = new AgentMaintenance();
    start(m);
    const running = vi.getTimerCount();
    start(m);
    expect(vi.getTimerCount()).toBe(running);
    expect(archiveStops).toHaveLength(1);
    void m.stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(archiveStops[0]).toHaveBeenCalledTimes(1);
  });

  it("removes the temp files of rewrites a killed process left in Tomo's home and data folders, once they are old", () => {
    const usage = join(config.tomoHome, "data", "usage");
    mkdirSync(usage, { recursive: true });
    const hoursAgo = (Date.now() - 2 * 60 * 60 * 1000) / 1000;
    const stale = [
      join(config.tomoHome, "config.json.123.00000000-1111-4222-8333-444444444444.tmp"),
      join(config.tomoHome, "web-access.log.d8519919-7c28-4fe2-bfc3-498b0f87d40c.tmp"),
      join(usage, "limits.ndjson.9.00000000-1111-4222-8333-555555555555.tmp"),
    ];
    for (const path of stale) { writeFileSync(path, "x"); utimesSync(path, hoursAgo, hoursAgo); }
    const recent = join(usage, "limits.ndjson.9.00000000-1111-4222-8333-666666666666.tmp");
    writeFileSync(recent, "x");
    writeFileSync(join(config.tomoHome, "config.json"), "{}");
    const m = new AgentMaintenance();
    start(m);
    void m.stop();
    expect(readdirSync(config.tomoHome).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    expect(readdirSync(usage)).toEqual(["limits.ndjson.9.00000000-1111-4222-8333-666666666666.tmp"]);
    expect(readdirSync(config.tomoHome)).toContain("config.json");
  });

  it("can start again after stop", () => {
    vi.useFakeTimers();
    const m = new AgentMaintenance();
    start(m);
    const running = vi.getTimerCount();
    void m.stop();
    start(m);
    expect(vi.getTimerCount()).toBe(running);
    expect(archiveStops).toHaveLength(2);
    void m.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});
