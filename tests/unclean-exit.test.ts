import { describe, expect, it } from "vitest";
import { StartupReporter, stoppedCleanly, uncleanExit, uncleanExitToTell, type StartupReport } from "../src/startup-report.js";

function report(state: StartupReport["state"], extra: Partial<StartupReport> = {}): StartupReport {
  return { pid: 7, startedAt: 1, updatedAt: 2, state, channels: {}, ...extra };
}

describe("stoppedCleanly", () => {
  it("is true only for a report that says the run stopped", () => {
    expect(stoppedCleanly(report("stopped"))).toBe(true);
    expect(stoppedCleanly(null)).toBe(false);
    for (const state of ["starting", "running", "failed", "crashed"] as const) expect(stoppedCleanly(report(state))).toBe(false);
  });
});

describe("uncleanExit", () => {
  it("is nothing for a clean stop or no report", () => {
    expect(uncleanExit(null)).toBeNull();
    expect(uncleanExit(report("stopped"))).toBeNull();
  });

  it("names a report left as running or starting a run that vanished", () => {
    expect(uncleanExit(report("running"))).toEqual({ state: "vanished", pid: 7, at: 2 });
    expect(uncleanExit(report("starting"))?.state).toBe("vanished");
  });

  it("keeps why a run crashed or failed", () => {
    expect(uncleanExit(report("crashed", { problem: { reason: "boom" } }))).toEqual({ state: "crashed", pid: 7, at: 2, problem: { reason: "boom" } });
    expect(uncleanExit(report("failed"))?.state).toBe("failed");
  });

  it("is carried into the next run's report", () => {
    const reporter = new StartupReporter("/nonexistent/startup.json", 8, () => 5, uncleanExit(report("crashed")));
    expect(reporter.current().previousExit).toEqual({ state: "crashed", pid: 7, at: 2 });
    expect(new StartupReporter("/nonexistent/startup.json", 8, () => 5, null).current()).not.toHaveProperty("previousExit");
  });
});

describe("uncleanExitToTell", () => {
  it("tells the owner of a crash or a kill, not of a failed start", () => {
    expect(uncleanExitToTell(report("crashed"))?.state).toBe("crashed");
    expect(uncleanExitToTell(report("running"))?.state).toBe("vanished");
    expect(uncleanExitToTell(report("failed"))).toBeNull();
    expect(uncleanExitToTell(report("stopped"))).toBeNull();
  });

  it("tells once per streak: a run that itself followed a crash already told", () => {
    expect(uncleanExitToTell(report("crashed", { previousExit: { state: "crashed", pid: 6, at: 1 } }))).toBeNull();
    expect(uncleanExitToTell(report("running", { previousExit: { state: "vanished", pid: 6, at: 1 } }))).toBeNull();
    // After a failed start, the owner has heard nothing yet.
    expect(uncleanExitToTell(report("crashed", { previousExit: { state: "failed", pid: 6, at: 1 } }))?.state).toBe("crashed");
  });
});
