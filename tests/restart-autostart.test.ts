import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// `tomo restart` under the LaunchAgent: launchctl, the pid file, the clock and
// the startup report are stand-ins, so each way a restart ends can be seen.
// The plist path is under this test file's own temp HOME (tests/setup).

const h = vi.hoisted(() => ({
  launchctl: [] as string[][],
  failKickstart: false,
  /** The pid file's record as read at each call, the last one repeated. */
  records: [] as Array<{ pid: number } | null>,
  /** Whether a pid is alive, by pid. */
  alive: new Map<number, boolean>(),
  /** Whether the recorded process is still ours, answered in turn, the last one repeated. */
  ours: [] as boolean[],
  report: undefined as { startedAt: number; state: string } | undefined,
  sleeps: 0,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    execFile: (file: string, args: string[], cb: (err: Error | null, out?: { stdout: string; stderr: string }) => void) => {
      h.launchctl.push([file, ...args]);
      if (h.failKickstart && args[0] === "kickstart") cb(Object.assign(new Error("kickstart failed"), { stderr: "not loaded" }));
      else cb(null, { stdout: "", stderr: "" });
    },
  };
});
const next = <T>(list: T[]): T => (list.length > 1 ? list.shift()! : list[0]!);
vi.mock("../src/cli/pidfile.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/cli/pidfile.js")>();
  return {
    ...real,
    readPidFileRecord: () => next(h.records),
    isRecordedProcessLive: () => next(h.ours),
    isPidAlive: (pid: number) => h.alive.get(pid) ?? false,
  };
});
vi.mock("../src/sleep.js", () => ({ sleep: async (ms: number) => { h.sleeps++; vi.setSystemTime(Date.now() + ms); } }));
vi.mock("../src/startup-report.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/startup-report.js")>();
  return { ...real, readStartupReport: () => h.report };
});

const { restartAutostart, LAUNCH_AGENT_PLIST_PATH } = await import("../src/cli/service.js");
const T0 = Date.UTC(2026, 11, 1, 12);
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
let killed: Array<[number, string]> = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  Object.defineProperty(process, "platform", { value: "darwin" });
  Object.assign(h, { launchctl: [], failKickstart: false, records: [], alive: new Map(), ours: [true], report: undefined, sleeps: 0 });
  mkdirSync(dirname(LAUNCH_AGENT_PLIST_PATH), { recursive: true });
  writeFileSync(LAUNCH_AGENT_PLIST_PATH, "<plist/>");
  killed = [];
  vi.spyOn(process, "kill").mockImplementation((pid: number, signal?: string | number) => { killed.push([pid, String(signal)]); return true; });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  Object.defineProperty(process, "platform", platform);
  rmSync(LAUNCH_AGENT_PLIST_PATH, { force: true });
});

const domain = `gui/${process.getuid?.() ?? 501}`;

describe("restartAutostart", () => {
  it("refuses off macOS, and without the plist", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    await expect(restartAutostart()).rejects.toThrow("Autostart is only supported on macOS.");
    Object.defineProperty(process, "platform", { value: "darwin" });
    rmSync(LAUNCH_AGENT_PLIST_PATH);
    await expect(restartAutostart()).rejects.toThrow("Autostart is not enabled. Run `tomo config` → Autostart to enable it, or `tomo start` to run manually.");
    expect(h.launchctl).toEqual([]);
  });

  it("kickstarts the job, stops a hand-started daemon still ours, and returns once a new pid is written", async () => {
    h.records = [{ pid: 100 }, { pid: 100 }, { pid: 200 }];
    h.alive.set(100, false);
    await restartAutostart();
    expect(h.launchctl).toEqual([["launchctl", "kickstart", "-k", `${domain}/ai.tomo`]]);
    expect(killed).toEqual([[100, "SIGTERM"]]);
    expect(h.sleeps).toBe(2);
  });

  it("bootstraps the job from the plist when kickstart fails, and leaves alone a pid no longer ours", async () => {
    h.failKickstart = true;
    h.records = [{ pid: 100 }, { pid: 300 }];
    h.ours = [true, false];
    await restartAutostart();
    expect(h.launchctl).toEqual([["launchctl", "kickstart", "-k", `${domain}/ai.tomo`], ["launchctl", "bootstrap", domain, LAUNCH_AGENT_PLIST_PATH]]);
    expect(killed).toEqual([]);
  });

  it("waits on the old daemon while it lives, checking every tenth tick that it is still ours", async () => {
    h.records = [{ pid: 100 }, { pid: 400 }];
    h.alive.set(100, true);
    // Ours at the start, after launchctl, and at tick 10; a stranger at tick 20.
    h.ours = [true, true, true, false];
    await restartAutostart();
    expect(h.sleeps).toBe(20);
  });

  it("gives up early when the new daemon failed after the request, not for an older failure", async () => {
    h.records = [null];
    h.report = { startedAt: T0 - 1, state: "failed" };
    const slow = restartAutostart();
    await expect(slow).rejects.toThrow("Restart didn't complete within ");
    h.report = { startedAt: Date.now(), state: "crashed" };
    h.sleeps = 0;
    await expect(restartAutostart()).rejects.toThrow("Tomo started but did not come up.");
    expect(h.sleeps).toBe(1);
  });

  it("says which old pid was still there when time ran out", async () => {
    h.records = [{ pid: 100 }];
    h.alive.set(100, true);
    h.report = { startedAt: T0 + 1, state: "failed" };
    const error = await restartAutostart().catch((e: unknown) => e);
    expect(String(error)).toMatch(/^Error: Restart didn't complete within \d+s \(old PID 100 still alive or no new PID file yet\)\. Check `tomo status` and logs\.$/);
    h.records = [null];
    h.report = undefined;
    expect(String(await restartAutostart().catch((e: unknown) => e))).toContain("(old PID ? still alive");
  });
});
