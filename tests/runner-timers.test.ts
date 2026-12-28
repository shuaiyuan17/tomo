import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../src/config.js", () => ({
  config: {
    workspaceDir: "/tmp/tomo-mock-runner",
    sdkSessionsDir: "/tmp/tomo-mock-runner/sessions",
    lcm: { groupCompactStyle: "lcm" },
  },
}));

const { VersionChecker } = await import("../src/version.js");
const { RollupRunner } = await import("../src/lcm/runner.js");
const { NudgeCooldownStore } = await import("../src/lcm/nudge-cooldown-store.js");

// These cases are about timers, not the cooldown: an in-memory store (null
// path) keeps them off the disk and off the mocked config's missing tomoHome.
const inMemoryCooldowns = () => new NudgeCooldownStore(null);

/**
 * Both background runners arm TWO timers in start(): a one-shot initial-delay
 * check and the recurring interval. stop() must clear both: an initial check
 * that survives teardown fires against a runner the daemon has already
 * stopped, and until it fires it holds the event loop open.
 *
 * Asserted as a DELTA rather than an absolute count: pino lazily arms its own
 * timer on the first log call, which start() makes, so an absolute
 * `getTimerCount() === 0` would be measuring the logger as much as the runner.
 */
describe("background runners release their timers on stop()", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // RollupRunner.checkAll() short-circuits outside 07:00-22:00 local, so pin
    // the clock into the daytime window or the test passes for the wrong reason.
    vi.setSystemTime(new Date(2026, 7, 30, 12, 0, 0));
  });
  afterEach(() => vi.useRealTimers());

  it("VersionChecker.stop() clears the initial-delay check as well as the interval", () => {
    const checker = new VersionChecker({ sendNotification: vi.fn() } as never);
    checker.start();
    const armed = vi.getTimerCount();
    checker.stop();
    expect(vi.getTimerCount()).toBe(armed - 2);
  });

  it("RollupRunner.stop() clears the initial-delay check as well as the interval", () => {
    const runner = new RollupRunner({ listActiveSessions: vi.fn(() => []) } as never, inMemoryCooldowns());
    runner.start();
    const armed = vi.getTimerCount();
    runner.stop();
    expect(vi.getTimerCount()).toBe(armed - 2);
  });

  it("a started RollupRunner offers the agent's context nudge its due daily rollup", async () => {
    let offered: ((key: string) => Promise<string>) | undefined;
    const runner = new RollupRunner({ listActiveSessions: vi.fn(() => []), setDueDailyRollup: (run: typeof offered) => { offered = run; } } as never, inMemoryCooldowns());
    expect(offered).toBeUndefined();
    runner.start();
    await expect(offered!("dm:someone")).resolves.toBe("none");
    runner.stop();
  });

  it("a stopped RollupRunner never runs its initial check", async () => {
    const listActiveSessions = vi.fn(() => []);
    const runner = new RollupRunner({ listActiveSessions } as never, inMemoryCooldowns());
    runner.start();
    runner.stop();
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(listActiveSessions).not.toHaveBeenCalled();
  });

  it("a RollupRunner tick whose session lookup throws is contained", async () => {
    // checkAll()'s per-session body is guarded, but listActiveSessions() (a
    // disk read) is not, and the timer does not await checkAll(). An uncaught
    // rejection there reaches the process as an unhandled rejection, which
    // Node turns into an exit — the daemon dies because the session registry
    // was briefly unreadable. Captured here at the process level because that
    // is exactly the surface that kills the daemon.
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    try {
      const runner = new RollupRunner({
        listActiveSessions: vi.fn(() => { throw new Error("registry unreadable"); }),
      } as never, inMemoryCooldowns());
      runner.start();
      await vi.advanceTimersByTimeAsync(3 * 60 * 1000);
      runner.stop();
      // Let Node's rejection bookkeeping run.
      vi.useRealTimers();
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
