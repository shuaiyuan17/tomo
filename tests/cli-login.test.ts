import { describe, expect, it, vi } from "vitest";

const claudeLogin = vi.hoisted(() => ({ calls: 0, envs: [] as (NodeJS.ProcessEnv | undefined)[] }));
vi.mock("../src/config.js", () => ({ config: { auth: { method: "oauth" } } }));
vi.mock("../src/cli/init-setup.js", () => ({ runInteractiveClaudeLogin: (env?: NodeJS.ProcessEnv) => { claudeLogin.calls++; claudeLogin.envs.push(env); return true; } }));
vi.mock("../src/cli/status-info.js", () => ({ getRunningPid: () => null }));
import { loginCommand, runLogin, type LoginDeps } from "../src/cli/login.js";
import { formatVisibleError } from "../src/agent/api-errors.js";
import { config } from "../src/config.js";
import { held, PASSED_PROBE, stubCredentialEnv } from "./helpers/credential-env.js";

function deps(o: Partial<LoginDeps> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, deps: { authMethod: () => "oauth", login: () => true, runningPid: () => null, out: (l: string) => out.push(l), err: (l: string) => err.push(l), ...o } };
}

describe("tomo login", () => {
  it("runs the Claude login and says how to put it to use", () => {
    const login = vi.fn(() => true);
    const stopped = deps({ login });
    expect(runLogin(stopped.deps)).toBe(0);
    expect(login).toHaveBeenCalledTimes(1);
    expect(stopped.out).toEqual(["Logged in to Claude. Start Tomo with `tomo start`."]);
    const running = deps({ runningPid: () => 42 });
    runLogin(running.deps);
    expect(running.out[0]).toContain("tomo restart");
  });

  it("requires an explicit configured name and signs in only that profile", () => {
    const login = vi.fn(() => true);
    const profiles: NonNullable<LoginDeps["profiles"]> = [
      { name: "one", configDir: "/profiles/one" }, { name: "two", configDir: "/profiles/two" },
    ];
    const d = deps({ login, profiles });
    expect(runLogin(d.deps)).toBe(1);
    expect(runLogin(d.deps, "absent")).toBe(1);
    expect(login).not.toHaveBeenCalled();
    expect(runLogin(d.deps, "two")).toBe(0);
    expect(login).toHaveBeenCalledExactlyOnceWith(profiles[1]);
  });

  it("fails when the login does not finish", () => {
    const d = deps({ login: () => false });
    expect(runLogin(d.deps)).toBe(1);
    expect(d.err[0]).toContain("did not finish");
  });

  it("does not log in when Tomo uses an API key", () => {
    const login = vi.fn(() => true);
    const d = deps({ authMethod: () => "api-key", login });
    expect(runLogin(d.deps)).toBe(0);
    expect(login).not.toHaveBeenCalled();
  });
});

describe("tomo login, as the command line reaches it", () => {
  // `tomo login openai` is a subcommand of it; `tomo login` alone must still be the Claude login.
  it("with nothing after it runs the Claude login, and only `openai` reaches the other one", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
    try {
      await expect(loginCommand.parseAsync([], { from: "user" })).rejects.toThrow("exit 0");
      expect(claudeLogin.calls).toBe(1);
      // The default login runs in this terminal's own environment.
      expect(claudeLogin.envs).toEqual([undefined]);
      expect(log.mock.calls).toEqual([["Logged in to Claude. Start Tomo with `tomo start`."]]);
    } finally {
      log.mockRestore();
      exit.mockRestore();
    }
    expect(loginCommand.commands.map((c) => c.name())).toEqual(["openai"]);
    expect(loginCommand.description()).toBe("Sign Tomo in to Claude (opens a browser)");
  });
});

describe("tomo login --profile, as the command line reaches it", () => {
  it("hands the CLI the profile's folder, and none of the inherited names that choose another account or no CLI gets", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
    const auth = config.auth as { profiles?: unknown };
    auth.profiles = [{ name: "work", configDir: "/profiles/work" }];
    try {
      const { every, profile } = stubCredentialEnv();
      await expect(loginCommand.parseAsync(["--profile", "work"], { from: "user" })).rejects.toThrow("exit 0");
      const env = claudeLogin.envs.at(-1)!;
      expect(env.CLAUDE_CONFIG_DIR).toBe("/profiles/work");
      expect(held(env, [...every, ...profile])).toEqual([]);
      expect(env[PASSED_PROBE]).toBe(`probe-fake-${PASSED_PROBE}`);
    } finally {
      delete auth.profiles;
      vi.unstubAllEnvs();
      log.mockRestore();
      exit.mockRestore();
    }
  });
});

describe("a turn that failed for want of a login", () => {
  it("says how to sign in from any channel, the web chat included", () => {
    const text = String(formatVisibleError("reply", "Not logged in · Please run /login", "en"));
    expect(text).toContain("tomo login");
    expect(text).toContain("tomo restart");
    // The CLI's own "Please run /login" is replaced, not repeated: /login is
    // just a message in the web chat.
    expect(text).not.toContain("Please run /login");
    // A rejected key that also says "Please run /login" keeps its own words.
    const key = String(formatVisibleError("reply", "Invalid API key · Please run /login", "en"));
    expect(key).toContain("Invalid API key");
    expect(key).not.toContain("Please run /login");
    expect(key).toContain("tomo login");
    expect(String(formatVisibleError("reply", "API Error: 529 overloaded", "en"))).not.toContain("tomo login");
    // A rejected API key is not fixed by signing in to Claude.
    expect(String(formatVisibleError("reply", "Invalid API key · Fix external API key", "en"))).not.toContain("tomo login");
  });
});
