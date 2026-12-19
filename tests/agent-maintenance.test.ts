import { afterEach, describe, expect, it, vi } from "vitest";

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
