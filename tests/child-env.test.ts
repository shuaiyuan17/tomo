/**
 * No child of the daemon inherits `OPENCODE_TEST_HOME`, which stays in the
 * daemon's own environment once the OpenCode runtime is loaded
 * (src/child-env.ts). And while it is not loaded (every install with
 * `runtimes.opencode` off), nothing changes for any child.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { childEnv, inheritedEnv, opencodeLoadStarts, OPENCODE_HOME_ENV_NAME, OPENCODE_LOAD_ENV_NAMES, resetChildEnvForTests } from "../src/child-env.js";
import { OPENCODE_HOME_ENV, opencodeGlobalDirs } from "../src/runtime/opencode/load.js";
import { buildSdkEnv } from "../src/agent/sdk-options.js";
import { sessionShellEnv, withoutDaemonOnlyEnv } from "../src/agent/session-env.js";
import { claudeLoginEnv } from "../src/agent/claude-login.js";
import { restartWorkerInvocation } from "../src/restart-request.js";

afterEach(() => { vi.unstubAllEnvs(); resetChildEnvForTests(); });

const TOMO_HOME = "/tomo/data/opencode/home";
/** What loading OpenCode does to the daemon's environment, as the wiring orders it. */
function loadOpencodeHere(): void {
  const ended = opencodeLoadStarts();
  vi.stubEnv(OPENCODE_HOME_ENV, TOMO_HOME);
  ended();
}

describe("childEnv", () => {
  it("names the variables the loader sets: the one it leaves, and the ones it moves for the import", () => {
    expect(OPENCODE_HOME_ENV_NAME).toBe(OPENCODE_HOME_ENV);
    expect([...OPENCODE_LOAD_ENV_NAMES]).toEqual([...Object.keys(opencodeGlobalDirs("/d").xdg), "TMPDIR"]);
  });

  it("gives a child that had no environment of its own none, while OpenCode was never loaded: it inherits as before", () => {
    vi.stubEnv(OPENCODE_HOME_ENV, "/the/owner/set/this");
    expect(inheritedEnv()).toBeUndefined();
    loadOpencodeHere();
    expect(inheritedEnv()).toEqual(childEnv());
    expect(inheritedEnv()![OPENCODE_HOME_ENV]).toBe("/the/owner/set/this");
  });

  it("while the import runs, gives a child the folders the daemon was started with, not the ones the loader points at", () => {
    vi.stubEnv(OPENCODE_HOME_ENV, undefined);
    vi.stubEnv("XDG_CONFIG_HOME", "/the/owner/config");
    vi.stubEnv("XDG_DATA_HOME", undefined);
    vi.stubEnv("TMPDIR", "/the/daemon/tmp");
    const before = Object.entries(childEnv()).sort();
    const sessionBefore = Object.entries(withoutDaemonOnlyEnv({ ...process.env })).sort();
    const ended = opencodeLoadStarts();
    // What the loader does for the length of the import.
    for (const name of OPENCODE_LOAD_ENV_NAMES) vi.stubEnv(name, `/tomo/data/opencode/${name}`);
    vi.stubEnv(OPENCODE_HOME_ENV, TOMO_HOME);
    for (const env of [childEnv(), inheritedEnv()!]) expect(Object.entries(env).sort()).toEqual(before);
    expect(Object.entries(withoutDaemonOnlyEnv({ ...process.env })).sort()).toEqual(sessionBefore);
    // Once it has ended (the loader has put its variables back), they are passed on as they are.
    ended();
    vi.stubEnv("XDG_CONFIG_HOME", "/changed/later");
    expect(childEnv().XDG_CONFIG_HOME).toBe("/changed/later");
    expect(OPENCODE_HOME_ENV in childEnv()).toBe(false);
  });

  it("is the daemon's environment as it is, key for key and in order, while OpenCode was never loaded: a value the owner set is passed on", () => {
    for (const value of [undefined, "/the/owner/set/this"]) {
      vi.stubEnv(OPENCODE_HOME_ENV, value);
      const env = childEnv();
      expect(Object.entries(env)).toEqual(Object.entries(process.env));
      expect(env).not.toBe(process.env);
    }
  });

  it("drops the loader's value, and nothing else, once OpenCode is loaded", () => {
    vi.stubEnv(OPENCODE_HOME_ENV, undefined);
    const before = Object.entries(process.env);
    loadOpencodeHere();
    expect(Object.entries(childEnv())).toEqual(before);
    expect(process.env[OPENCODE_HOME_ENV]).toBe(TOMO_HOME);
    expect(childEnv({ A: "1", [OPENCODE_HOME_ENV]: TOMO_HOME })).toEqual({ A: "1" });
  });

  it("gives a child the value the daemon was started with, not the loader's", () => {
    vi.stubEnv(OPENCODE_HOME_ENV, "/the/owner/set/this");
    loadOpencodeHere();
    // A second load (another service, a retry) does not take the loader's value for the owner's.
    opencodeLoadStarts()();
    expect(childEnv()[OPENCODE_HOME_ENV]).toBe("/the/owner/set/this");
  });
});

describe("the environments the daemon builds for a child", () => {
  it.each<[string, () => NodeJS.ProcessEnv]>([
    ["a Claude session (no session key)", () => buildSdkEnv({ disableAutoCompact: false, model: "claude-sonnet-5" })],
    ["a Claude session (the owner's)", () => buildSdkEnv({ disableAutoCompact: true, model: "claude-sonnet-5", sessionKey: "dm:owner" })],
    ["a session's shell", () => sessionShellEnv("dm:owner")],
    ["withoutDaemonOnlyEnv", () => withoutDaemonOnlyEnv({ ...process.env })],
    ["claude auth login", () => claudeLoginEnv()],
    ["the restart worker", () => restartWorkerInvocation({ id: "r1" } as never, "/cli.js").env],
  ])("%s: never holds it, and is unchanged by it otherwise", (_name, build) => {
    vi.stubEnv(OPENCODE_HOME_ENV, undefined);
    const without = build();
    loadOpencodeHere();
    const withIt = build();
    expect(OPENCODE_HOME_ENV in withIt).toBe(false);
    expect(Object.entries(withIt)).toEqual(Object.entries(without));
    // Never loaded, and set by the owner: passed on unchanged.
    resetChildEnvForTests();
    vi.stubEnv(OPENCODE_HOME_ENV, "/the/owner/set/this");
    expect(build()[OPENCODE_HOME_ENV]).toBe("/the/owner/set/this");
  });
});

describe("every place the daemon starts a process", () => {
  const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
  const starters = (readdirSync(SRC, { recursive: true }) as string[])
    .filter((file) => file.endsWith(".ts"))
    // The CLI's commands are their own processes, which never load OpenCode; the runtime's own folder starts none.
    .filter((file) => !file.startsWith("cli/") && !file.startsWith(join("runtime", "opencode")))
    .filter((file) => /^import (?!type\b)[^;]*from "node:child_process";/m.test(readFileSync(join(SRC, file), "utf-8")));

  /** Starters that take the environment from elsewhere, and from where. */
  const ELSEWHERE: Record<string, RegExp> = {
    // An explicit allowlist of five variables: the web process inherits nothing else.
    "web/supervisor.ts": /env: \{ PATH: process\.env\.PATH, HOME: process\.env\.HOME, USERPROFILE: process\.env\.USERPROFILE, LANG: process\.env\.LANG, TZ: process\.env\.TZ, TOMO_LOG_INLINE: "1", TOMO_LOG_FILE: "" \}/,
    // restartWorkerInvocation's, checked above.
    "agent/restart-coordinator.ts": /env: worker\.env,/,
    // The session's own (buildSdkEnv's, checked above), and the launcher's trial run.
    "agent/lower-priority.ts": /env: (?:options\.env|inheritedEnv\(\)),/,
  };

  it("finds them", () => {
    expect(starters.length).toBeGreaterThan(10);
    expect(starters).toEqual(expect.arrayContaining(["agent/acp/client.ts", "continuity-script.ts", "channels/imsg-rpc.ts", ...Object.keys(ELSEWHERE)]));
  });

  it("gives each call that starts a process its environment from child-env.ts, unless listed", () => {
    const calls = /(?<![.\w])(?:spawn|spawnSync|execFile|execFileSync|execFileP|exec|execSync|fork|nodeSpawn|this\.spawnFn|\(opts\.spawnImpl \?\? spawn\))\((?!\))/g;
    const report = starters.map((file) => {
      const text = readFileSync(join(SRC, file), "utf-8").replace(/^\s*(?:\/\/|\*|\/\*).*$/gm, "");
      const started = (text.match(calls) ?? []).length;
      // One childEnv() per start: at the call, or in the builder its `env` comes from (same file).
      const given = (text.match(file in ELSEWHERE ? new RegExp(ELSEWHERE[file]!.source, "g") : /\b(?:childEnv|inheritedEnv)\(\)/g) ?? []).length
        + (file === "agent/claude-login.ts" ? (text.match(/childEnv\(env\)/g) ?? []).length : 0);
      return { file, started, given };
    });
    // A start that would otherwise pass no `env` gets `inheritedEnv()`, which is undefined (the child inherits) until OpenCode is loaded; never `childEnv()`, a copy.
    expect(starters.filter((file) => /\benv: childEnv\(\)/.test(readFileSync(join(SRC, file), "utf-8")))).toEqual([]);
    expect(report.filter((entry) => entry.started === 0)).toEqual([]);
    expect(report.filter((entry) => entry.given < entry.started)).toEqual([]);
  });
});
