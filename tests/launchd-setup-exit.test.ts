import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { explainStartupFailure, SETUP_FAILURES_BEFORE_GIVING_UP, startupFailureExit } from "../src/startup-errors.js";
import { buildPlist, installedPlistRestartsOnlyFailures } from "../src/cli/service.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// Under the LaunchAgent, a start that fails on something only the person can
// fix would exit 1 and be relaunched every 30 seconds, forever. The same setup
// failure a few starts in a row exits 0 instead, which a plist with
// `KeepAlive: { SuccessfulExit: false }` does not restart, and the report says so.
describe("how a failed start ends", () => {
  const launchd = { XPC_SERVICE_NAME: "ai.tomo" };
  const setup = { setup: true, reason: "x" };
  const N = SETUP_FAILURES_BEFORE_GIVING_UP;

  it("gives up only on a repeated setup problem, under a LaunchAgent that restarts only failures", () => {
    expect(startupFailureExit(setup, { env: launchd, plistRestartsOnlyFailures: true, streak: N })).toEqual({ code: 0, waitingForFix: true });
    expect(startupFailureExit(setup, { env: launchd, plistRestartsOnlyFailures: true, streak: N - 1 })).toEqual({ code: 1, waitingForFix: false });
    expect(startupFailureExit({ reason: "network" }, { env: launchd, plistRestartsOnlyFailures: true, streak: N })).toEqual({ code: 1, waitingForFix: false });
    // An old plist restarts on any exit: exit 0 would only make status lie.
    expect(startupFailureExit(setup, { env: launchd, plistRestartsOnlyFailures: false, streak: N })).toEqual({ code: 1, waitingForFix: false });
    expect(startupFailureExit(setup, { env: {}, plistRestartsOnlyFailures: true, streak: N })).toEqual({ code: 1, waitingForFix: false });
  });

  it("reads which kind of plist is installed", () => {
    expect(installedPlistRestartsOnlyFailures(() => buildPlist({ nodePath: "/n", cliPath: "/c", home: "/h" }))).toBe(true);
    expect(installedPlistRestartsOnlyFailures(() => buildPlist({ nodePath: "/n", cliPath: "/c", home: "/h" })
      .replace(/<key>KeepAlive<\/key>\s*<dict>[\s\S]*?<\/dict>/, "<key>KeepAlive</key><true/>"))).toBe(false);
    // Another KeepAlive condition is ORed in by launchd: a clean exit may be relaunched.
    expect(installedPlistRestartsOnlyFailures(() => buildPlist({ nodePath: "/n", cliPath: "/c", home: "/h" })
      .replace("<key>SuccessfulExit</key>", "<key>Crashed</key><true/><key>SuccessfulExit</key>"))).toBe(false);
    expect(installedPlistRestartsOnlyFailures(() => { throw new Error("ENOENT"); })).toBe(false);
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
  const report = () => JSON.parse(readFileSync(join(home!, ".tomo", "data", "startup.json"), "utf8")) as { state: string; waitingForFix?: boolean; setupStreak?: { count: number } };
  function setUp(config: object, plist: boolean): void {
    home = mkdtempSync(join(tmpdir(), "tomo-launchd-exit-"));
    mkdirSync(join(home, ".tomo"), { recursive: true });
    writeFileSync(join(home, ".tomo", "config.json"), JSON.stringify(config));
    if (plist) {
      mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
      writeFileSync(join(home, "Library", "LaunchAgents", "ai.tomo.plist"), buildPlist({ nodePath: process.execPath, cliPath: "/x/cli.js", home }));
    }
  }
  const launchd = { XPC_SERVICE_NAME: "ai.tomo" };
  const N = SETUP_FAILURES_BEFORE_GIVING_UP;

  it("every channel failing on setup (imsg missing, web off): retried, then given up under the LaunchAgent", async () => {
    setUp({
      owner: { name: "sam", imessage: ["sam@example.com"] },
      channels: { imessage: { provider: "imsg", cliPath: "/nonexistent/imsg", dbPath: "/nonexistent/chat.db" } },
      web: { enabled: false, port: 19498 },
      metrics: { enabled: false },
    }, true);
    for (let i = 1; i < N; i++) {
      expect((await start(launchd)).code).toBe(1);
      expect(report()).toMatchObject({ state: "failed", setupStreak: { count: i } });
      expect(report().waitingForFix).toBeUndefined();
    }
    const last = await start(launchd);
    expect(last.output).toContain("It will not retry on its own");
    expect(last.code).toBe(0);
    expect(report()).toMatchObject({ state: "failed", waitingForFix: true, setupStreak: { count: N } });
  }, 240_000);

  it("a config that fails validation: given up under a new plist; always retried under an old one or from a terminal", async () => {
    setUp({ owner: { name: "sam" }, web: { port: "not a port" } }, true);
    // Failures from a terminal don't count toward launchd's streak.
    for (let i = 1; i < N; i++) expect((await start({})).code).toBe(1);
    expect(report().setupStreak).toBeUndefined();
    for (let i = 1; i < N; i++) expect((await start(launchd)).code).toBe(1);
    expect((await start(launchd)).code).toBe(0);
    expect(report().waitingForFix).toBe(true);
    // From a terminal it is an ordinary failure.
    expect((await start({})).code).toBe(1);
    expect(report().waitingForFix).toBeUndefined();
  }, 240_000);

  it("no config at all under the LaunchAgent: keeps retrying (init installs the plist, so a missing file may be a disk not mounted yet)", async () => {
    home = mkdtempSync(join(tmpdir(), "tomo-launchd-exit-"));
    for (let i = 0; i < N; i++) expect((await start(launchd)).code).toBe(1);
    expect(report().waitingForFix).toBeUndefined();
  }, 240_000);
});
