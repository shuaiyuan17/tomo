import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { StartupReporter, readStartupReport, startupReportPath } from "../src/startup-report.js";
import { awaitStartupSettled, renderStartOutcome } from "../src/cli/startup-view.js";

const dirs: string[] = [];
function home(): string {
  const dir = mkdtempSync(join(tmpdir(), "tomo-startup-view-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe("awaitStartupSettled", () => {
  it("waits past the pid claim until the channels have settled", async () => {
    const path = startupReportPath(home());
    const reporter = new StartupReporter(path, 4242);
    reporter.write();
    setTimeout(() => {
      reporter.channel("telegram", { state: "up", since: Date.now() });
      reporter.channel("imessage", { state: "down", since: Date.now(), problem: { reason: "no FDA", fix: "grant it" }, retryAt: null });
      reporter.running();
    }, 60);
    const outcome = await awaitStartupSettled({ reportPath: path, pid: 4242, isAlive: () => true, pollMs: 10, timeoutMs: 2_000 });
    expect(outcome.kind).toBe("settled");
    const view = renderStartOutcome(outcome, 4242);
    expect(view.ok).toBe(true);
    expect(view.lines.join("\n")).toMatch(/could not start/);
    expect(view.lines.join("\n")).toMatch(/✗ imessage — no FDA/);
    expect(view.lines.join("\n")).toMatch(/Fix: grant it/);
    expect(view.lines.join("\n")).toMatch(/✓ telegram/);
  });

  it("reports a process that died during startup, with its reason", async () => {
    const path = startupReportPath(home());
    const reporter = new StartupReporter(path, 7);
    reporter.channel("telegram", { state: "down", since: 1, problem: { reason: "bad token" }, retryAt: null });
    reporter.ended("failed", { reason: "None of the channels could start (see each channel below)." });
    const outcome = await awaitStartupSettled({ reportPath: path, pid: 7, isAlive: () => false, pollMs: 10 });
    expect(outcome.kind).toBe("exited");
    const view = renderStartOutcome(outcome, 7);
    expect(view.ok).toBe(false);
    expect(view.lines.join("\n")).toMatch(/could not start: None of the channels/);
    expect(view.lines.join("\n")).toMatch(/bad token/);
  });

  it("ignores another process's report", async () => {
    const path = startupReportPath(home());
    new StartupReporter(path, 1).running();
    const outcome = await awaitStartupSettled({ reportPath: path, pid: 2, isAlive: () => true, pollMs: 5, timeoutMs: 50 });
    expect(outcome).toEqual({ kind: "timeout", report: null });
  });
});

describe("StartupReporter", () => {
  it("does not overwrite a clean stop with a crash", () => {
    const path = startupReportPath(home());
    const reporter = new StartupReporter(path, 3);
    reporter.stopped();
    reporter.ended("crashed", { reason: "late" });
    expect(readStartupReport(path)?.state).toBe("stopped");
  });
});

describe("StartupReporter: first cause wins", () => {
  it("keeps a failed start as failed when the exit then goes through the crash path", () => {
    const path = startupReportPath(home());
    const reporter = new StartupReporter(path, 3);
    reporter.ended("failed", { reason: "first" });
    reporter.ended("crashed", { reason: "second" });
    expect(readStartupReport(path)).toMatchObject({ state: "failed", problem: { reason: "first" } });
  });
});
