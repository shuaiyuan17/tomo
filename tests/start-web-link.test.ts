import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// What `tomo start` prints about the web UI once the daemon is up: its link
// when it came up, nothing when the start's own lines already said it is down.
// Driven through the autostart path (the LaunchAgent starts the daemon), with
// the LaunchAgent and the pid file stood in for; the report and the web
// status are real files in this test's Tomo home.

const fixture = vi.hoisted(() => ({ pids: [] as Array<number | null> }));
vi.mock("../src/cli/service.js", async (original) => ({ ...await original<typeof import("../src/cli/service.js")>(), isMacOS: () => true, isAutostartEnabled: () => true }));
vi.mock("../src/cli/daemon.js", async (original) => ({ ...await original<typeof import("../src/cli/daemon.js")>(), startThroughLaunchAgent: async () => true }));
// The first read is the "already running?" check, the second the started daemon's pid.
vi.mock("../src/cli/status-info.js", async (original) => ({ ...await original<typeof import("../src/cli/status-info.js")>(), getRunningPid: () => fixture.pids.shift() ?? null }));
vi.mock("../src/config.js", async (original) => ({ ...await original<typeof import("../src/config.js")>(), ownerMissingWarning: () => null }));
vi.mock("../src/process-handlers.js", async (original) => ({ ...await original<typeof import("../src/process-handlers.js")>(), raiseFatal: (err: unknown) => { throw err; } }));

const { startCommand } = await import("../src/cli/start.js");
const { config } = await import("../src/config.js");
const { defaultRuntimePaths } = await import("../src/runtime-paths.js");
const { startupReportPath } = await import("../src/startup-report.js");
const { writeWebStatus } = await import("../src/web/status-file.js");

const DAEMON = 4242;
const LINK = "http://127.0.0.1:9465/?t=tomo_web_test";
const home = defaultRuntimePaths.tomoHome;

class Exit extends Error { constructor(readonly code: number | undefined) { super(`exit ${code}`); } }

/** `tomo start`: what it printed, and the code it exited with. */
async function start(): Promise<{ lines: string[]; code: number | undefined }> {
  const lines: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { lines.push(args.join(" ")); });
  const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Exit(code); }) as () => never);
  try {
    const err = await startCommand.parseAsync([], { from: "user" }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(Exit);
    return { lines, code: (err as Exit).code };
  } finally {
    log.mockRestore();
    exit.mockRestore();
  }
}

function report(pid: number, web: "up" | "down") {
  const health = web === "up" ? { state: "up", since: 1 } : { state: "down", since: 1, problem: { reason: "Another program is using the web UI's port (9465), so the web UI is not reachable." } };
  writeFileSync(startupReportPath(home), JSON.stringify({ pid, startedAt: 1, updatedAt: 2, state: "running", channels: { web: health } }));
}

function webStatus(state: "running" | "backoff") {
  writeWebStatus(home, { state, port: state === "running" ? 9465 : null, targetPort: 9465, pid: 99, restarts: state === "running" ? 0 : 1,
    nextRetryAt: null, lastError: state === "running" ? null : "port in use", daemonPid: DAEMON, updatedAt: Date.now() });
  writeFileSync(join(home, "web-access.log"), `${LINK}\n`);
}

const LINK_LINES = [`Open Tomo in your browser: ${LINK}`, "  This link is your private key to Tomo; don't share it. `tomo web` prints it again."];

let webEnabled: boolean;
beforeEach(() => {
  mkdirSync(dirname(startupReportPath(home)), { recursive: true });
  webEnabled = config.web.enabled;
  config.web.enabled = true;
});
afterEach(() => {
  config.web.enabled = webEnabled;
  fixture.pids = [];
  rmSync(home, { recursive: true, force: true });
});

describe("tomo start, the web UI's lines", () => {
  it("the link, when the started daemon's report has the web UI up", async () => {
    fixture.pids = [null, DAEMON];
    report(DAEMON, "up");
    webStatus("running");
    expect(await start()).toEqual({ lines: LINK_LINES, code: 0 });
  });

  it("none, when the started daemon's report has the web UI down: the start's lines said why", async () => {
    fixture.pids = [null, DAEMON];
    report(DAEMON, "down");
    webStatus("backoff");
    expect(await start()).toEqual({ lines: [], code: 0 });
  });

  it("the link, when the report that has the web UI down is another run's", async () => {
    fixture.pids = [null, DAEMON];
    report(7, "down");
    webStatus("running");
    expect(await start()).toEqual({ lines: LINK_LINES, code: 0 });
  });

  it("none, when the web UI is off", async () => {
    config.web.enabled = false;
    fixture.pids = [null, DAEMON];
    report(DAEMON, "up");
    webStatus("running");
    expect(await start()).toEqual({ lines: [], code: 0 });
  });

  it("none, when no running daemon is found to ask", async () => {
    fixture.pids = [null, null];
    report(DAEMON, "up");
    webStatus("running");
    expect(await start()).toEqual({ lines: [], code: 0 });
  });
});
