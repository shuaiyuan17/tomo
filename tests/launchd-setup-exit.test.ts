import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { explainStartupFailure, startupFailureExit } from "../src/startup-errors.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// Under the LaunchAgent (KeepAlive restarts only a failed exit), a start that
// fails on something only the person can fix used to exit 1 and be relaunched
// every 30 seconds, forever. It now exits 0 and says so in the report.
describe("how a failed start ends", () => {
  it("exits 0 under the LaunchAgent only for a setup problem", () => {
    const launchd = { XPC_SERVICE_NAME: "ai.tomo" };
    expect(startupFailureExit({ setup: true, reason: "x" }, launchd)).toEqual({ code: 0, waitingForFix: true });
    expect(startupFailureExit({ reason: "network" }, launchd)).toEqual({ code: 1, waitingForFix: false });
    expect(startupFailureExit({ setup: true, reason: "x" }, {})).toEqual({ code: 1, waitingForFix: false });
    expect(startupFailureExit({ setup: true, reason: "x" }, { XPC_SERVICE_NAME: "com.apple.Terminal" })).toEqual({ code: 1, waitingForFix: false });
  });

  it("treats 'no channel could start' as a setup problem (only setup failures get that far)", () => {
    const err = Object.assign(new Error("No channel could start."), { name: "NoChannelStartedError" });
    expect(explainStartupFailure(err).setup).toBe(true);
    expect(explainStartupFailure(new Error("boom")).setup).toBeUndefined();
  });
});

describe("tomo start --foreground in a real process", () => {
  let home: string | undefined;
  afterEach(() => { if (home) rmSync(home, { recursive: true, force: true }); home = undefined; });

  function start(env: Record<string, string>): Promise<{ code: number | null; output: string }> {
    return new Promise((resolve) => {
      execFile(process.execPath, ["--import", "tsx", join(REPO_ROOT, "src", "cli.ts"), "start", "--foreground"], {
        cwd: REPO_ROOT,
        env: { HOME: home!, PATH: "/usr/bin:/bin", TOMO_WORKSPACE: join(home!, "workspace"), SESSIONS_DIR: join(home!, "sessions"), ...env },
        timeout: 60_000,
      }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, output: stdout + stderr }));
    });
  }
  const report = () => JSON.parse(readFileSync(join(home!, ".tomo", "data", "startup.json"), "utf8")) as { state: string; waitingForFix?: boolean };

  it("before tomo init: exit 0 under the LaunchAgent, waiting for a fix; exit 1 from a terminal", async () => {
    home = mkdtempSync(join(tmpdir(), "tomo-launchd-exit-"));
    const underLaunchd = await start({ XPC_SERVICE_NAME: "ai.tomo" });
    expect(underLaunchd.output).toContain("Run `tomo init` first.");
    expect(underLaunchd.code).toBe(0);
    expect(report()).toMatchObject({ state: "failed", waitingForFix: true });

    const fromTerminal = await start({});
    expect(fromTerminal.code).toBe(1);
    expect(report().waitingForFix).toBeUndefined();
  }, 120_000);

  it("every channel failing on setup (imsg missing, web off): exit 0 under the LaunchAgent", async () => {
    home = mkdtempSync(join(tmpdir(), "tomo-launchd-exit-"));
    mkdirSync(join(home, ".tomo"), { recursive: true });
    writeFileSync(join(home, ".tomo", "config.json"), JSON.stringify({
      owner: { name: "sam", imessage: ["sam@example.com"] },
      channels: { imessage: { provider: "imsg", cliPath: join(home, "no-imsg"), dbPath: join(home, "chat.db") } },
      web: { enabled: false, port: 19498 },
      metrics: { enabled: false },
    }));
    const { code, output } = await start({ XPC_SERVICE_NAME: "ai.tomo" });
    expect(output).toContain("It will not retry on its own");
    expect(code).toBe(0);
    expect(report()).toMatchObject({ state: "failed", waitingForFix: true });
  }, 120_000);
});
