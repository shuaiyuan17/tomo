import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { StartupReporter, readStartupReport, startupReportPath } from "../src/startup-report.js";
import { awaitLaunchedDaemon, awaitStartupSettled, renderStartOutcome } from "../src/cli/startup-view.js";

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
      reporter.channel("imessage", { state: "down", since: Date.now(), problem: { setup: true, reason: "no FDA", fix: "grant it" } });
      reporter.running();
    }, 60);
    const outcome = await awaitStartupSettled({ reportPath: path, pid: 4242, isAlive: () => true, pollMs: 10, timeoutMs: 2_000 });
    expect(outcome.kind).toBe("settled");
    const view = renderStartOutcome(outcome, 4242);
    expect(view.ok).toBe(true);
    expect(view.lines.join("\n")).toMatch(/one channel is off until you fix it/);
    expect(view.lines.join("\n")).toMatch(/✗ imessage — no FDA/);
    expect(view.lines.join("\n")).toMatch(/Fix: grant it/);
    expect(view.lines.join("\n")).toMatch(/✓ telegram/);
  });

  // Down for a passing reason (Telegram unreachable): there is nothing to fix, it comes up by itself.
  it("does not ask for a fix for a channel that keeps trying by itself", () => {
    const path = startupReportPath(home());
    const reporter = new StartupReporter(path, 9);
    reporter.channel("imessage", { state: "up", since: 1 });
    reporter.channel("telegram", { state: "down", since: 1, problem: { reason: "Tomo couldn't reach Telegram, and keeps trying in the background." } });
    reporter.running();
    const text = renderStartOutcome({ kind: "settled", report: readStartupReport(path)! }, 9).lines.join("\n");
    expect(text).not.toMatch(/until you fix/);
    expect(text).toMatch(/one channel is not connected yet; Tomo keeps trying:/);
  });

  it("shows the web UI when it is down, beside the chats, and not when it is up", () => {
    const portTaken = { reason: "Another program is using the web UI's port (9465), so the web UI is not reachable.", fix: "Set another `web.port`." };
    const path = startupReportPath(home());
    const reporter = new StartupReporter(path, 9);
    reporter.channel("telegram", { state: "up", since: 1 });
    reporter.channel("web", { state: "down", since: 1, problem: portTaken });
    reporter.running();
    const text = renderStartOutcome({ kind: "settled", report: readStartupReport(path)! }, 9).lines.join("\n");
    expect(text).toMatch(/^Tomo is running \(PID 9\), but one channel is not connected yet; Tomo keeps trying:/);
    expect(text).toContain(`✗ web — ${portTaken.reason}`);
    expect(text).toContain("Fix: Set another `web.port`.");

    reporter.channel("web", { state: "up", since: 2 });
    expect(renderStartOutcome({ kind: "settled", report: readStartupReport(path)! }, 9).lines).toEqual(["Tomo is running (PID 9).", "  ✓ telegram"]);
  });

  it("says the web UI, the only channel, is not reachable yet while Tomo keeps trying it", () => {
    const path = startupReportPath(home());
    const reporter = new StartupReporter(path, 9);
    reporter.channel("web", { state: "down", since: 1, problem: { reason: "Another program is using the web UI's port (9465), so the web UI is not reachable." } });
    reporter.running();
    const view = renderStartOutcome({ kind: "settled", report: readStartupReport(path)! }, 9);
    expect(view.lines[0]).toBe("Tomo is running (PID 9), but the web UI is not reachable yet; Tomo keeps trying:");
    expect(view.lines[1]).toContain("✗ web — Another program is using the web UI's port (9465)");
  });

  it("does not call a start whose only channel, the web UI, is down plainly running", () => {
    const path = startupReportPath(home());
    const reporter = new StartupReporter(path, 9);
    reporter.channel("web", { state: "down", since: 1, problem: { setup: true, reason: "This Tomo install has no web UI files (dist/web-assets), so the web UI is not reachable." } });
    reporter.running();
    const view = renderStartOutcome({ kind: "settled", report: readStartupReport(path)! }, 9);
    expect(view.lines[0]).toBe("Tomo is running (PID 9), but no chat channel could start:");
    expect(view.lines[1]).toBe("  ✗ web — This Tomo install has no web UI files (dist/web-assets), so the web UI is not reachable.");
  });

  it("reports a process that died during startup, with its reason", async () => {
    const path = startupReportPath(home());
    const reporter = new StartupReporter(path, 7);
    reporter.channel("telegram", { state: "down", since: 1, problem: { reason: "bad token" } });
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

  it("returns at once on a failure written after the request, not on one from just before it", async () => {
    const path = startupReportPath(home());
    const askedAt = Date.now();
    new StartupReporter(path, 97, () => askedAt - 500).ended("failed", { reason: "the one being fixed" });
    const started = Date.now();
    const before = await awaitLaunchedDaemon({ reportPath: path, readPid: () => null, isAlive: () => false, since: askedAt, appearTimeoutMs: 300, pollMs: 5 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(290); // waited: may be the old failure
    expect(before.outcome.kind).toBe("exited");
    new StartupReporter(path, 96, () => askedAt + 10).ended("failed", { reason: "fresh" });
    // "At once" is before the first poll: with the clock held, any wait would never end.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let fresh: Awaited<ReturnType<typeof awaitLaunchedDaemon>> | undefined;
      const waiting = awaitLaunchedDaemon({ reportPath: path, readPid: () => null, isAlive: () => false, since: askedAt, appearTimeoutMs: 10_000, pollMs: 5 }).then((r) => { fresh = r; });
      await vi.advanceTimersByTimeAsync(0);
      expect(fresh).toBeDefined();
      await waiting;
      expect(fresh!.outcome).toMatchObject({ kind: "exited", report: { problem: { reason: "fresh" } } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("says when the report could not be written", () => {
    const blocker = join(home(), "a-file");
    writeFileSync(blocker, "");
    const reporter = new StartupReporter(join(blocker, "startup.json"));
    expect(reporter.ended("failed", { reason: "x" })).toBe(false);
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

describe("awaitLaunchedDaemon", () => {
  it("explains a launch that died before anyone looked, from the report it left", async () => {
    const path = startupReportPath(home());
    const askedAt = Date.now();
    const reporter = new StartupReporter(path, 99);
    reporter.channel("imessage", { state: "down", since: askedAt, problem: { reason: "no FDA" } });
    reporter.ended("failed", { reason: "None of the channels could start (see each channel below)." });
    await new Promise((r) => setTimeout(r, 30));
    const { pid, outcome } = await awaitLaunchedDaemon({ reportPath: path, readPid: () => null, isAlive: () => false, since: askedAt, appearTimeoutMs: 20, pollMs: 5 });
    expect(pid).toBeNull();
    expect(outcome.kind).toBe("exited");
    expect(renderStartOutcome(outcome, 0).lines.join("\n")).toMatch(/no FDA/);
  });

  it("does not blame this launch on an older run's report", async () => {
    const path = startupReportPath(home());
    const old = new StartupReporter(path, 98, () => 1_000);
    old.ended("failed", { reason: "old" });
    const { outcome } = await awaitLaunchedDaemon({ reportPath: path, readPid: () => null, isAlive: () => false, since: Date.now(), appearTimeoutMs: 20, pollMs: 5 });
    expect(outcome).toEqual({ kind: "timeout", report: null });
  });
});

describe("MCP variables the daemon did not have", () => {
  it("are recorded in the report and shown after a settled start", async () => {
    const path = startupReportPath(home());
    const reporter = new StartupReporter(path, 31);
    reporter.mcpMissingEnv({ github: ["GITHUB_TOKEN"], quiet: [] });
    reporter.channel("telegram", { state: "up", since: 1 });
    reporter.running();
    expect(readStartupReport(path)?.mcpMissingEnv).toEqual({ github: ["GITHUB_TOKEN"] });
    const outcome = await awaitStartupSettled({ reportPath: path, pid: 31, isAlive: () => true, pollMs: 10 });
    const text = renderStartOutcome(outcome, 31).lines.join("\n");
    expect(text).toMatch(/! github: GITHUB_TOKEN/);
    expect(text).not.toMatch(/quiet/);
  });
});
