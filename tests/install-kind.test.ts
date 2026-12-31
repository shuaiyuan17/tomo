// How this Tomo was installed, and everything that is said or written
// differently for it. An npm install and a source checkout must read, byte for
// byte, what they read before the app existed; the app must never be told to
// use npm, or to give a permission to node.
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectInstall } from "../src/install-kind.js";
import { scriptedPrompts } from "./helpers/scripted-prompts.js";

const REPO = join(import.meta.dirname, "..");
const NPM_ROOT = "/no-such/prefix/lib/node_modules/tomo-ai";
const SOURCE_ROOT = "/no-such/tomo";
const APP_ROOT = "/no-such/Tomo Dev.app/Contents/Resources/app";
const APP_NODE = "/no-such/Tomo Dev.app/Contents/Helpers/node";
const LAUNCHER = "/no-such/Tomo Dev.app/Contents/MacOS/Tomo";
const BREW_NODE = "/opt/homebrew/opt/node@24/bin/node";

const live = vi.hoisted(() => ({
  root: "",
  config: { locale: undefined as "zh-Hans" | undefined, ownerNotices: [], channelAllowlists: {} },
  said: [] as string[],
}));
vi.mock("../src/package-files.js", async (original) => ({ ...await original<object>(), get PACKAGE_ROOT() { return live.root; } }));
vi.mock("../src/config.js", () => ({ config: live.config }));
vi.mock("@clack/prompts", () => ({
  intro: () => {}, outro: () => {}, cancel: () => {}, isCancel: () => false, confirm: async () => true,
  note: (text: string) => { live.said.push(text); },
  spinner: () => ({ start: () => {}, stop: () => {} }), log: { warn: () => {} },
}));
vi.mock("../src/cli/banner.js", () => ({ printBanner: () => {} }));

/** A module as it loads in a Tomo whose code is at `root`. */
async function installedAt<T>(root: string, load: () => Promise<T>): Promise<T> {
  live.root = root;
  vi.resetModules();
  return load();
}

const execPath = process.execPath;
beforeEach(() => { live.said = []; live.config.locale = undefined; });
afterEach(() => { process.execPath = execPath; vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const NOT_APP = [["npm", NPM_ROOT], ["source", SOURCE_ROOT]] as const;

describe("detectInstall", () => {
  it.each([
    ["npm -g under Homebrew", `${NPM_ROOT}/`, "npm"],
    ["npm -g under nvm", "/no-such/me/.nvm/versions/node/v24.1.0/lib/node_modules/tomo-ai", "npm"],
    ["a checkout", SOURCE_ROOT, "source"],
    ["a checkout named like the app's folder", "/no-such/me/Contents/Resources/app", "source"],
    ["a checkout kept inside some app, elsewhere", "/no-such/Other.app/Contents/Resources/tomo", "source"],
    ["an npm install inside some app", "/no-such/Other.app/Contents/Resources/app/node_modules/tomo-ai", "npm"],
  ])("%s", (_label, root, kind) => {
    expect(detectInstall(root)).toEqual({ kind });
  });

  it.each(["Tomo.app", "Tomo Dev.app"])("%s: its name, and the launcher launchd is to run", (name) => {
    expect(detectInstall(`/no-such/${name}/Contents/Resources/app/`)).toEqual({
      kind: "app", name, bundlePath: `/no-such/${name}`, launcherPath: `/no-such/${name}/Contents/MacOS/Tomo`,
    });
  });

  // Real processes on real folders: how a link to the code is followed is Node's doing as much as ours.
  it("is the same through a link and from another folder, for each layout", () => {
    const box = realpathSync(mkdtempSync(join(tmpdir(), "tomo-install-kind-")));
    try {
      const put = (root: string) => {
        for (const file of ["package.json", "src/install-kind.ts", "src/package-files.ts"]) {
          mkdirSync(dirname(join(box, root, file)), { recursive: true });
          cpSync(join(REPO, file), join(box, root, file));
        }
      };
      const link = (target: string, path: string) => {
        mkdirSync(dirname(join(box, path)), { recursive: true });
        symlinkSync(join(box, target), join(box, path));
      };
      const kindAt = (path: string): unknown => JSON.parse(execFileSync(process.execPath, [
        "--import", import.meta.resolve("tsx"), "--input-type=module", "-e",
        `const m = await import(${JSON.stringify(join(box, path, "src/install-kind.ts"))}); console.log(JSON.stringify(m.INSTALL));`,
      ], { cwd: box, encoding: "utf8" }));
      put("Tomo Dev.app/Contents/Resources/app");
      link("Tomo Dev.app/Contents/Resources/app", "bin/app");
      put("nvm/lib/node_modules/tomo-ai");
      link("nvm/lib/node_modules/tomo-ai", "bin/npm");
      put("worktrees/tomo");
      link("worktrees/tomo", "prefix/lib/node_modules/tomo-ai"); // npm link
      const app = { kind: "app", name: "Tomo Dev.app", bundlePath: join(box, "Tomo Dev.app"), launcherPath: join(box, "Tomo Dev.app/Contents/MacOS/Tomo") };
      expect(kindAt("Tomo Dev.app/Contents/Resources/app")).toEqual(app);
      expect(kindAt("bin/app")).toEqual(app);
      expect(kindAt("bin/npm")).toEqual({ kind: "npm" });
      expect(kindAt("worktrees/tomo")).toEqual({ kind: "source" });
      expect(kindAt("prefix/lib/node_modules/tomo-ai")).toEqual({ kind: "source" });
    } finally {
      rmSync(box, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("the LaunchAgent", () => {
  const load = () => import("../src/cli/service.js");
  const paths = { nodePath: BREW_NODE, cliPath: "/opt/homebrew/lib/node_modules/tomo-ai/dist/cli.js", home: "/Users/a&b" };

  it.each(NOT_APP)("%s: byte for byte the plist written before the app existed", async (_kind, root) => {
    const { buildPlist } = await installedAt(root, load);
    expect(buildPlist(paths)).toBe(readFileSync(join(REPO, "tests/fixtures/launch-agent.plist"), "utf8"));
  });

  it.each(NOT_APP)("%s: runs this node on this CLI by default", async (_kind, root) => {
    const { buildPlist, parsePlist, stableNodePath } = await installedAt(root, load);
    expect(parsePlist(buildPlist()).ProgramArguments).toEqual([stableNodePath(process.execPath), realpathSync(process.argv[1]!), "start", "--foreground"]);
  });

  it.each([["the command line, on Homebrew's node", BREW_NODE], ["the daemon, on the bundle's node", APP_NODE]])("app: only the launcher, without arguments, from %s", async (_label, node) => {
    process.execPath = node;
    const { buildPlist, parsePlist } = await installedAt(APP_ROOT, load);
    const plist = parsePlist(buildPlist({ home: "/Users/a&b" }));
    expect(plist.ProgramArguments).toEqual([LAUNCHER]);
    // Nothing else moves.
    const before = parsePlist(readFileSync(join(REPO, "tests/fixtures/launch-agent.plist"), "utf8"));
    expect({ ...plist, ProgramArguments: before.ProgramArguments }).toEqual(before);
  });

  it("app: its own plist is up to date, one that runs node is not", async () => {
    const { buildPlist, checkAutostartDrift } = await installedAt(APP_ROOT, load);
    const check = (installed: string) => checkAutostartDrift({ plistPath: "/p.plist", readInstalled: () => installed });
    expect(check(buildPlist())).toBeNull();
    const old = readFileSync(join(REPO, "tests/fixtures/launch-agent.plist"), "utf8");
    expect(check(old)?.differences).toContainEqual(
      `ProgramArguments: ${JSON.stringify([BREW_NODE, paths.cliPath, "start", "--foreground"])}, expected ${JSON.stringify([LAUNCHER])}`);
  });
});

describe("who needs Full Disk Access", () => {
  const load = () => import("../src/startup-errors.js");
  const underLaunchd = { XPC_SERVICE_NAME: "ai.tomo" };

  it.each(NOT_APP)("%s: node when it starts at login, else the terminal", async (_kind, root) => {
    const { fullDiskAccessHolder } = await installedAt(root, load);
    expect(fullDiskAccessHolder(underLaunchd, BREW_NODE)).toBe(`the node program at ${BREW_NODE} (in the file picker, press ⌘⇧G and paste that path)`);
    expect(fullDiskAccessHolder({ TERM_PROGRAM: "iTerm.app" }, BREW_NODE)).toBe("iTerm (the app you started Tomo from)");
  });

  it("app: the app when its own node runs Tomo, the terminal when Homebrew's does", async () => {
    const { explainChannelStartError, fullDiskAccessHolder } = await installedAt(APP_ROOT, load);
    expect(fullDiskAccessHolder(underLaunchd, APP_NODE)).toBe("Tomo Dev.app");
    expect(fullDiskAccessHolder({}, APP_NODE)).toBe("Tomo Dev.app");
    expect(fullDiskAccessHolder({ TERM_PROGRAM: "iTerm.app" }, BREW_NODE)).toBe("iTerm (the app you started Tomo from)");
    expect(explainChannelStartError("imessage", new Error("authorization denied"), underLaunchd, APP_NODE).fix)
      .toBe("In System Settings → Privacy & Security → Full Disk Access, turn it on for Tomo Dev.app. Then run `tomo restart`.");
  });
});

describe("the owner's notices", () => {
  const load = () => import("../src/agent/startup-notices.js");

  it.each(NOT_APP)("%s: chat.db unreadable names no particular app", async (_kind, root) => {
    const { channelFaultText } = await installedAt(root, load);
    expect(channelFaultText({ kind: "imsgChatDbUnreadable" })).toContain("Full Disk Access being off for the app Tomo runs in (");
    live.config.locale = "zh-Hans";
    expect(channelFaultText({ kind: "imsgChatDbUnreadable" })).toContain("通常是运行 Tomo 的那个 App 没有“完全磁盘访问权限”");
  });

  it("app: chat.db unreadable names the app, in both languages", async () => {
    process.execPath = APP_NODE;
    const { channelFaultText } = await installedAt(APP_ROOT, load);
    expect(channelFaultText({ kind: "imsgChatDbUnreadable" })).toContain("Full Disk Access being off for Tomo Dev.app (");
    live.config.locale = "zh-Hans";
    expect(channelFaultText({ kind: "imsgChatDbUnreadable" })).toContain("通常是 Tomo Dev.app 没有“完全磁盘访问权限”");
  });
});

describe("how to reinstall", () => {
  const texts = async () => {
    const { reinstallTarget } = await import("../src/install-kind.js");
    const { nodeVersionProblem } = await import("../src/node-version.js");
    const { webStartProblem, WEB_ASSETS_MISSING } = await import("../src/startup-errors.js");
    return {
      node: nodeVersionProblem("22.1.0", reinstallTarget("plain"))!.split("\n")[1],
      web: webStartProblem(WEB_ASSETS_MISSING, null).fix,
      claude: `Reinstall ${reinstallTarget("with")}, or`,
      newer: `Install the newer ${reinstallTarget("again")}, then`,
    };
  };

  it.each(NOT_APP)("%s: with npm, in the words used before the app existed", async (_kind, root) => {
    expect(await installedAt(root, texts)).toEqual({
      node: "Install Node 24 (with Homebrew: brew install node@24, or from https://nodejs.org), then reinstall Tomo: npm install -g tomo-ai",
      web: "Reinstall Tomo (`npm install -g tomo-ai`), or run `npm run build` in a source checkout, then `tomo restart`.",
      claude: "Reinstall with `npm install -g tomo-ai`, or",
      newer: "Install the newer Tomo again (`npm install -g tomo-ai`), then",
    });
  });

  it("app: the app by its name", async () => {
    expect(await installedAt(APP_ROOT, texts)).toEqual({
      node: "Install Node 24 (with Homebrew: brew install node@24, or from https://nodejs.org), then reinstall Tomo Dev.app",
      web: "Reinstall Tomo Dev.app, then `tomo restart`.",
      claude: "Reinstall Tomo Dev.app, or",
      newer: "Install the newer Tomo Dev.app again, then",
    });
  });
});

describe("the entry point on an old Node", () => {
  const start = (version: string) => spawnSync(process.execPath, [
    "--import", import.meta.resolve("tsx"),
    "--import", `data:text/javascript,Object.defineProperty(process,"versions",{value:{...process.versions,node:"${version}"}})`,
    join(REPO, "src/cli.ts"), "--version",
  ], { encoding: "utf8" });

  it("says what to install and stops", () => {
    expect(start("22.1.0")).toMatchObject({ status: 1, stdout: "", stderr:
      "Tomo needs Node.js 24 or newer; this is Node 22.1.0.\nInstall Node 24 (with Homebrew: brew install node@24, or from https://nodejs.org), then reinstall Tomo: npm install -g tomo-ai\n" });
  }, 30_000);
});

describe("tomo doctor", () => {
  const lines = async (claudeDownload?: "missing" | "in-place") => {
    const { runDoctorChecks } = await import("../src/cli/doctor.js");
    const results = await runDoctorChecks({
      nodeVersion: "v22.1.0", platform: "darwin", darwinMajor: 25, configIssues: [], authMethod: "subscription", authError: null,
      owner: { name: "sam", telegram: [], imessage: ["sam@example.com"] }, telegramToken: undefined, imessageEnabled: true, imsgCliPath: "imsg", webEnabled: true,
      claudeDownload, claudeAuth: async () => ({ kind: "missing", detail: "ENOENT" }), telegramGetMe: async () => ({ kind: "rejected" }), imsgVersion: async () => "1",
      chatDbReadError: () => "no-access", terminalApp: "Terminal", daemonPid: 1, startupReport: null, imessageChecks: null, ignoredDms: { telegram: [] }, webState: null, now: 1,
      autostart: { supported: true, enabled: true, drift: null, reinstallCommand: "x" },
      packageFileProblems: () => [{ path: "dist/web-assets/index.html", problem: "missing" }],
    });
    return Object.fromEntries(results.filter((r) => r.fix).map((r) => [r.name, r.fix]));
  };

  it.each(NOT_APP)("%s: the fixes given before the app existed", async (_kind, root) => {
    expect(await installedAt(root, lines)).toEqual({
      "Node.js": "Install Node 24 (brew install node@24), then reinstall Tomo: npm install -g tomo-ai",
      Claude: "Reinstall Tomo: npm install -g tomo-ai",
      "Messages database": "Give Terminal Full Disk Access: System Settings → Privacy & Security → Full Disk Access",
      Automation: "System Settings → Privacy & Security → Automation → your terminal app (or node, if Tomo starts at login) → Messages on. Not listed yet: macOS asks the first time Tomo sends.",
      Install: "Reinstall Tomo: `npm install -g tomo-ai` (from a source checkout: `npm run build`), then `tomo restart`",
    });
  });

  it("app: the app is what to reinstall and what needs the permissions", async () => {
    expect(await installedAt(APP_ROOT, lines)).toEqual({
      "Node.js": "Install Node 24 (brew install node@24), then reinstall Tomo Dev.app",
      Claude: "Reinstall Tomo Dev.app",
      "Messages database": "Give Terminal Full Disk Access: System Settings → Privacy & Security → Full Disk Access. If Tomo starts at login, Tomo Dev.app needs it too",
      Automation: "System Settings → Privacy & Security → Automation → your terminal app (or Tomo Dev.app, if Tomo starts at login) → Messages on. Not listed yet: macOS asks the first time Tomo sends.",
      Install: "Reinstall Tomo Dev.app, then `tomo restart`",
    });
  });

  it("app: reinstalling it is no fix for a Claude Code kept outside it", async () => {
    for (const state of ["missing", "in-place"] as const) {
      const fixes = await installedAt(APP_ROOT, () => lines(state));
      expect(fixes.Claude).toMatch(/Tomo downloads it/);
      expect(fixes.Claude).not.toMatch(/reinstall/i);
    }
  });
});

describe("tomo init, iMessage step", () => {
  const said = async () => {
    const { runChannelSetup } = await import("../src/cli/init-setup.js");
    const { port, logs } = scriptedPrompts({ multiselect: [["imessage"]], text: ["+1 (555) 555-0123"] });
    await runChannelSetup(port, { isMac: true, probeImsg: async () => true, chatDbReadError: () => "no-access", terminalApp: "Terminal" });
    return logs.join("\n");
  };

  it.each(NOT_APP)("%s: node needs the permission when Tomo starts at login", async (_kind, root) => {
    const text = await installedAt(root, said);
    expect(text).toContain("     or node when Tomo starts at login), then allow it to control\n");
    expect(text).toContain("If Tomo starts at login, the node program needs it too: the guide above shows how.");
  });

  it("app: the app does", async () => {
    const text = await installedAt(APP_ROOT, said);
    expect(text).toContain("     or Tomo Dev.app when Tomo starts at login), then allow it to control\n");
    expect(text).toContain("If Tomo starts at login, Tomo Dev.app needs it too: the guide above shows how.");
    expect(text).not.toMatch(/\bnode\b/);
  });
});

describe("tomo uninstall", () => {
  const run = async () => {
    vi.doMock("../src/cli/service.js", () => ({ isMacOS: () => false, isAutostartEnabled: () => false, disableAutostart: async () => {} }));
    vi.doMock("../src/cli/pidfile.js", () => ({ readLivePidFileRecord: () => null, stopRecordedDaemon: async () => null }));
    try {
      const { uninstallCommand } = await import("../src/cli/uninstall.js");
      await uninstallCommand.parseAsync([], { from: "user" });
    } finally {
      vi.doUnmock("../src/cli/service.js");
      vi.doUnmock("../src/cli/pidfile.js");
    }
    return live.said.at(-1);
  };

  it.each(NOT_APP)("%s: npm removes the program", async (_kind, root) => {
    expect(await installedAt(root, run)).toBe("Your data is preserved at ~/.tomo/\n\nTo also remove the Tomo binary:\n  npm uninstall -g tomo-ai");
  });

  it("app: npm does not", async () => {
    const text = await installedAt(APP_ROOT, run);
    expect(text).toContain("To also remove Tomo Dev.app");
    expect(text).not.toContain("npm");
  });
});

describe("a newer release", () => {
  const checker = async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 7, 30, 12, 0, 0));
    const fetched = vi.fn(async () => ({ ok: false }));
    vi.stubGlobal("fetch", fetched);
    const { VersionChecker } = await import("../src/version.js");
    const running = new VersionChecker({ sendNotification: vi.fn() } as never);
    running.start();
    await vi.advanceTimersByTimeAsync(61_000);
    running.stop();
    return fetched.mock.calls;
  };

  it.each(NOT_APP)("%s: looked up on npm", async (_kind, root) => {
    expect(await installedAt(root, checker)).toEqual([["https://registry.npmjs.org/tomo-ai/latest", expect.anything()]]);
  });

  it("app: npm is not asked, so nothing it cannot install is announced", async () => {
    expect(await installedAt(APP_ROOT, checker)).toEqual([]);
  });

  it("app: `tomo update` stops before it looks or installs", async () => {
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation((text: string) => { errors.push(text); });
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as typeof process.exit);
    const { updateCommand } = await installedAt(APP_ROOT, () => import("../src/cli/update.js"));
    await expect(updateCommand.parseAsync([], { from: "user" })).rejects.toThrow("exit 1");
    expect(errors).toEqual(["`tomo update` can't update Tomo Dev.app. Nothing was changed."]);
    expect(fetched).not.toHaveBeenCalled();
  });
});
