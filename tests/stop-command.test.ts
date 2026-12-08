import { describe, it, expect, vi } from "vitest";
import { performStopWith, type StopDeps } from "../src/cli/daemon.js";
import { DAEMON_STOP_TIMEOUT_MS } from "../src/cli/status-info.js";
import type { PidFileRecord } from "../src/cli/pidfile.js";

const RECORD: PidFileRecord = { pid: 4242, identity: "Sat Aug 30 09:00:00 2026 node tomo" };

// The process semantics (a SIGTERM is asynchronous; a real child that exits
// slowly is waited for, one that ignores it is reported with a kill -9 hint)
// run against real children in tests/pidfile.test.ts ("stopRecordedDaemon"),
// with the same real SIGTERM and waitForExit. Here the decisions around them.

/**
 * A COMPLETE world for performStopWith, describing a plain manual daemon that
 * dies on SIGTERM. `StopDeps` has no optional members on purpose: an earlier
 * draft took a Partial and spread it over real defaults, so one forgotten key
 * in a future test would have booted out the developer's real LaunchAgent.
 */
function deps(over: Partial<StopDeps> = {}): StopDeps {
  return {
    autostartEnabled: () => false,
    stopLaunchd: async () => {},
    runningRecord: () => RECORD,
    alive: () => true,
    recordLive: () => true,
    kill: () => {},
    wait: async () => true,
    timeoutMs: 200,
    ...over,
  };
}

describe("performStop", () => {
  it("reports not running when there is no pid", async () => {
    const kill = vi.fn();
    const out = await performStopWith(deps({ runningRecord: () => null, kill }));
    expect(out.code).toBe(0);
    expect(out.message).toMatch(/not running/);
    expect(kill).not.toHaveBeenCalled();
  });

  it("SIGTERMs the pid and reports success once it is gone", async () => {
    const kill = vi.fn();
    const out = await performStopWith(deps({ kill }));
    expect(kill).toHaveBeenCalledWith(4242, "SIGTERM");
    expect(out).toEqual({ code: 0, message: "Stopped Tomo (PID 4242)." });
  });

  it("fails non-zero with a kill -9 hint when the daemon outlives the timeout", async () => {
    // This is the regression: main sent SIGTERM and printed "Stopped Tomo"
    // unconditionally, so a wedged daemon was reported as stopped.
    const out = await performStopWith(deps({ wait: async () => false }));
    expect(out.code).toBe(1);
    expect(out.message).toMatch(/still running/);
    expect(out.message).toContain("kill -9 4242");
  });

  it("does not report failure when the pid was recycled by another process", async () => {
    // The poll is cheap (`kill(pid, 0)`), so a daemon that exited and had its
    // pid inherited looks identical to one that is wedged. The identity check
    // runs once, at the end, and distinguishes them.
    const out = await performStopWith(deps({ wait: async () => false, recordLive: () => false }));
    expect(out.code).toBe(0);
    expect(out.message).toBe("Stopped Tomo (PID 4242).");
  });

  it("quotes the real 60s budget in the failure message", async () => {
    const out = await performStopWith(deps({
      wait: async () => false,
      timeoutMs: DAEMON_STOP_TIMEOUT_MS,
    }));
    // The hint must not arrive early: a graceful stop legitimately takes tens
    // of seconds, and `kill -9` at 10s destroys the in-flight turn's record.
    expect(out.message).toContain("60s after SIGTERM");
    expect(out.message).toContain("kill -9 4242");
  });

  it("still checks the pid file when autostart is enabled", async () => {
    // The plist exists but the running daemon was started by hand, so the
    // launchd bootout reaches nothing. main returned right after the bootout
    // and printed success, leaving the manual daemon polling Telegram.
    const kill = vi.fn();
    const stopLaunchd = vi.fn(async () => {});
    const out = await performStopWith(deps({ autostartEnabled: () => true, stopLaunchd, kill }));
    expect(stopLaunchd).toHaveBeenCalled();
    expect(kill).toHaveBeenCalledWith(4242, "SIGTERM");
    expect(out.code).toBe(0);
    expect(out.message).toMatch(/restart at next login/);
  });

  it("reports failure when a wedged daemon survives an autostart stop", async () => {
    const out = await performStopWith(deps({ autostartEnabled: () => true, wait: async () => false }));
    expect(out.code).toBe(1);
    expect(out.message).toContain("kill -9 4242");
  });

  it("propagates a launchd bootout failure as a non-zero exit", async () => {
    const out = await performStopWith(deps({
      autostartEnabled: () => true,
      stopLaunchd: async () => { throw new Error("boom"); },
    }));
    expect(out).toEqual({ code: 1, message: "Failed to stop LaunchAgent: boom" });
  });

  it("does not signal a pid whose identity changed during the launchd bootout", async () => {
    // `recordLive` is consulted immediately before the kill, after the await:
    // the bootout may have reaped the daemon and the pid been recycled.
    const kill = vi.fn();
    const wait = vi.fn(async () => false);
    const out = await performStopWith(deps({ autostartEnabled: () => true, recordLive: () => false, kill, wait }));
    expect(kill).not.toHaveBeenCalled();
    // And it does not sit out the 60s budget polling a stranger's pid.
    expect(wait).not.toHaveBeenCalled();
    expect(out.code).toBe(0);
  });

  it("does not signal a pid that already exited, but still confirms the exit", async () => {
    const kill = vi.fn();
    const out = await performStopWith(deps({ alive: () => false, kill }));
    expect(kill).not.toHaveBeenCalled();
    expect(out.code).toBe(0);
  });
});
