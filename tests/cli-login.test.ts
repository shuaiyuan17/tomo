import { describe, expect, it, vi } from "vitest";
import { runLogin, type LoginDeps } from "../src/cli/login.js";
import { formatVisibleError } from "../src/agent/api-errors.js";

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
