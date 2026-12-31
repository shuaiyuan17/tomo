import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { bundledPackageNames, claudeLoginEnv, resolveClaudeExecutable, verifyClaudeLogin, ClaudeLoginManager, type ClaudeLoginFailure } from "../src/agent/claude-login.js";
import { held, PASSED_PROBE, stubCredentialEnv } from "./helpers/credential-env.js";

const LOGIN_URL = "https://claude.com/cai/oauth/authorize?code=true&state=test-state";

function fakeLoginProcess(): {
  child: ChildProcessWithoutNullStreams;
  stdin: PassThrough;
  stdout: PassThrough;
  kill: ReturnType<typeof vi.fn>;
} {
  const events = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const kill = vi.fn(() => {
    events.emit("exit", null, "SIGTERM");
    return true;
  });
  const child = Object.assign(events, {
    stdin,
    stdout,
    stderr,
    kill,
  }) as unknown as ChildProcessWithoutNullStreams;
  return { child, stdin, stdout, kill };
}

describe("ClaudeLoginManager", () => {
  it("keeps the PKCE child alive, validates state, submits the code, and verifies", async () => {
    const fake = fakeLoginProcess();
    const verifyLogin = vi.fn(async () => {});
    const manager = new ClaudeLoginManager({
      spawnLogin: () => fake.child,
      verifyLogin,
      timeoutMs: 1_000,
    });
    let submitted = "";
    fake.stdin.on("data", (chunk) => { submitted += chunk.toString(); });
    fake.stdin.on("finish", () => {
      fake.stdout.write("Login successful.\n");
      fake.child.emit("exit", 0, null);
    });

    const startPromise = manager.start("Shuai");
    fake.stdout.write(`If the browser didn't open, visit: ${LOGIN_URL}\nPaste code here > `);
    await expect(startPromise).resolves.toEqual({ url: LOGIN_URL, reused: false });

    await expect(manager.complete("shuai", "one-time-code#wrong-state"))
      .rejects.toThrow("does not match");

    await expect(manager.complete("SHUAI", "one-time-code#test-state"))
      .resolves.toEqual({ verified: true });

    expect(submitted).toBe("one-time-code#test-state\n");
    expect(verifyLogin).toHaveBeenCalledOnce();
  });

  it("reports a probe failure separately after the CLI saves credentials", async () => {
    const fake = fakeLoginProcess();
    const manager = new ClaudeLoginManager({
      spawnLogin: () => fake.child,
      verifyLogin: async () => {
        throw new Error("verification network unavailable");
      },
      timeoutMs: 1_000,
    });
    fake.stdin.on("finish", () => {
      fake.child.emit("exit", 0, null);
    });

    const startPromise = manager.start("shuai");
    fake.stdout.write(`${LOGIN_URL}\n`);
    await startPromise;

    await expect(manager.complete("shuai", "one-time-code#test-state")).resolves.toEqual({
      verified: false,
      verificationError: "verification network unavailable",
      verificationFailure: expect.objectContaining({ message: "verification network unavailable" }),
    });
  });

  it("reuses the active owner's URL and rejects a different owner", async () => {
    const fake = fakeLoginProcess();
    const manager = new ClaudeLoginManager({
      spawnLogin: () => fake.child,
      verifyLogin: async () => {},
      timeoutMs: 1_000,
    });

    const first = manager.start("shuai");
    fake.stdout.write(`${LOGIN_URL}\n`);
    await expect(first).resolves.toEqual({ url: LOGIN_URL, reused: false });
    await expect(manager.start("SHUAI")).resolves.toEqual({ url: LOGIN_URL, reused: true });
    await expect(manager.start("other")).rejects.toThrow("Another owner");

    expect(manager.cancel("shuai")).toBe(true);
    expect(fake.kill).toHaveBeenCalledOnce();
  });

  it("expires an abandoned login flow", async () => {
    const fake = fakeLoginProcess();
    const manager = new ClaudeLoginManager({
      spawnLogin: () => fake.child,
      verifyLogin: async () => {},
      timeoutMs: 5,
    });

    await expect(manager.start("shuai")).rejects.toThrow("expired");
    expect(fake.kill).toHaveBeenCalledOnce();
  });
});

describe("ClaudeLoginManager and the CLI's sign-in link (2026-12-10)", () => {
  // What `claude auth login` prints without the full-link switch (SDK
  // 0.3.337): a shortened link with no `state`. A pattern that knew only
  // claude.com/cai/oauth/authorize would never match, and /login would wait
  // out its whole 10 minutes, holding the iMessage inbound queue behind it.
  const SHORT_LINK_OUTPUT = "Opening browser to sign in…\nIf the browser didn't open, visit:\nhttps://claude.ai/oauth/authorize?z-E5QIXT0TRh-cePY4EfVV13_GYPpcfNgAHV9ZGGICgaw\nPaste code here if prompted > ";

  it("asks the CLI for the full link, keeping the rest of the environment", () => {
    const env = claudeLoginEnv({ PATH: "/usr/bin", HOME: "/h" });
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/h", CLAUDE_CODE_FULL_SIGN_IN_LINK: "1", BROWSER: "true" });
  });

  it("signs in, and checks the login with a real call, on the default login's environment: without what no Claude CLI child gets, with the rest", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tomo-login-env-"));
    const seen = join(dir, "env.json");
    writeFileSync(join(dir, "claude"), `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.env));\n`, { mode: 0o755 });
    try {
      const { every, profile } = stubCredentialEnv();
      vi.stubEnv("TOMO_CLAUDE_PATH", join(dir, "claude"));
      const login = claudeLoginEnv();
      expect(held(login, every)).toEqual([]);
      expect(held(login, [...profile, PASSED_PROBE])).toEqual([...profile, PASSED_PROBE]);
      await verifyClaudeLogin();
      const checked = JSON.parse(readFileSync(seen, "utf8")) as Record<string, string>;
      expect(held(checked, every)).toEqual([]);
      expect(held(checked, [...profile, PASSED_PROBE])).toEqual([...profile, PASSED_PROBE]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the login check gives the CLI no input to wait for, and reports its error over a warning on stderr", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tomo-login-check-"));
    // As the CLI does: the error on stdout, and a warning on stderr when stdin stays open.
    writeFileSync(join(dir, "claude"), `#!${process.execPath}
const fail = (warning) => { console.error(warning); console.log("You've hit your 5-hour limit"); process.exit(1); };
const wait = setTimeout(() => fail("Warning: no stdin data"), 2000);
process.stdin.on("end", () => { clearTimeout(wait); fail("Warning: something else"); }).resume();
`, { mode: 0o755 });
    vi.stubEnv("TOMO_CLAUDE_PATH", join(dir, "claude"));
    try {
      await expect(verifyClaudeLogin()).rejects.toThrow("You've hit your 5-hour limit · Warning: something else");
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("opens no browser on this machine, and still gets the link", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tomo-login-"));
    const opened = join(dir, "opened");
    const script = (name: string, body: string) => { writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 }); return join(dir, name); };
    const opener = script("opener", `echo "$1" >> '${opened}'`);
    // As the CLI does (checked with SDK 0.3.346): BROWSER when set, else the system's own opener; the link is printed after.
    const cli = script("claude", `"\${BROWSER:-${opener}}" '${LOGIN_URL}'\nprintf 'Opening browser to sign in…\\nIf the browser didn'"'"'t open, visit:\\n%s\\nPaste code here if prompted > ' '${LOGIN_URL}'\nread code`);
    vi.stubEnv("TOMO_CLAUDE_PATH", cli);
    const manager = new ClaudeLoginManager({ verifyLogin: async () => {}, timeoutMs: 10_000 });
    try {
      for (const browser of [undefined, opener]) {
        vi.stubEnv("BROWSER", browser);
        await expect(manager.start("shuai")).resolves.toEqual({ url: LOGIN_URL, reused: false });
        expect(existsSync(opened)).toBe(false);
        expect(manager.cancel("shuai")).toBe(true);
      }
    } finally {
      manager.stop();
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("still takes a shortened link, and lets its code through without a state to check", async () => {
    const fake = fakeLoginProcess();
    const manager = new ClaudeLoginManager({ spawnLogin: () => fake.child, verifyLogin: async () => {}, timeoutMs: 1_000, urlWaitMs: 1_000 });
    let submitted = "";
    fake.stdin.on("data", (chunk) => { submitted += chunk.toString(); });
    fake.stdin.on("finish", () => fake.child.emit("exit", 0, null));
    const started = manager.start("shuai");
    fake.stdout.write(SHORT_LINK_OUTPUT);
    await expect(started).resolves.toEqual({
      url: "https://claude.ai/oauth/authorize?z-E5QIXT0TRh-cePY4EfVV13_GYPpcfNgAHV9ZGGICgaw",
      reused: false,
    });
    await expect(manager.complete("shuai", "one-time-code#some-state")).resolves.toEqual({ verified: true });
    expect(submitted).toBe("one-time-code#some-state\n");
  });

  it("waits for the end of a link split across output chunks, so its state is kept", async () => {
    const fake = fakeLoginProcess();
    const manager = new ClaudeLoginManager({ spawnLogin: () => fake.child, verifyLogin: async () => {}, timeoutMs: 1_000, urlWaitMs: 1_000 });
    const started = manager.start("shuai");
    fake.stdout.write("visit: https://claude.com/cai/oauth/authorize?code=true");
    await new Promise((r) => setImmediate(r));
    fake.stdout.write("&state=test-state\nPaste code here > ");
    await expect(started).resolves.toEqual({ url: LOGIN_URL, reused: false });
    expect(await failureOf(manager.complete("shuai", "one-time-code#other-state"))).toEqual({ kind: "state_mismatch" });
    manager.stop();
  });

  it("fails start() soon, with what the CLI said, when no link comes", async () => {
    const fake = fakeLoginProcess();
    const manager = new ClaudeLoginManager({ spawnLogin: () => fake.child, verifyLogin: async () => {}, timeoutMs: 60_000, urlWaitMs: 10 });
    const started = manager.start("shuai");
    fake.stdout.write("Opening browser to sign in…\nVisit: https://example.com/elsewhere\n");
    const failure = await failureOf(started);
    expect(failure.kind).toBe("start_failed");
    expect(failure).toMatchObject({ detail: expect.stringContaining("Visit: https://example.com/elsewhere") });
    expect(fake.kill).toHaveBeenCalledOnce();
    // The flow is gone: /login can be sent again.
    expect(await failureOf(manager.complete("shuai", "code#s"))).toEqual({ kind: "none_waiting" });
  });
});

/** A manager whose child has printed the login URL, and the fake behind it. */
async function startedLogin(owner = "shuai"): Promise<{ manager: ClaudeLoginManager; fake: ReturnType<typeof fakeLoginProcess> }> {
  const fake = fakeLoginProcess();
  const manager = new ClaudeLoginManager({ spawnLogin: () => fake.child, verifyLogin: async () => {}, timeoutMs: 1_000 });
  const started = manager.start(owner);
  fake.stdout.write(`${LOGIN_URL}\n`);
  await started;
  return { manager, fake };
}

/** The failure a rejected login call carries, so a test can pin its kind. */
async function failureOf(promise: Promise<unknown>): Promise<ClaudeLoginFailure> {
  const err = await promise.then(() => undefined, (e: unknown) => e);
  expect(err, "expected the call to reject").toBeDefined();
  return (err as { failure: ClaudeLoginFailure }).failure;
}

describe("ClaudeLoginManager refusals", () => {
  it("refuses a code when no login is waiting", async () => {
    const manager = new ClaudeLoginManager({ spawnLogin: () => fakeLoginProcess().child, verifyLogin: async () => {} });
    expect(await failureOf(manager.complete("shuai", "code#test-state"))).toEqual({ kind: "none_waiting" });
  });

  it("refuses a code from an owner other than the one who started the login", async () => {
    const { manager } = await startedLogin("shuai");
    expect(await failureOf(manager.complete("other", "code#test-state"))).toEqual({ kind: "other_owner" });
    manager.stop();
  });

  it.each([
    ["no #state", "one-time-code"],
    ["an empty code before #", "#test-state"],
    ["an empty state after #", "one-time-code#"],
    ["whitespace inside", "one-time code#test-state"],
  ])("refuses a code with %s as invalid, and submits nothing", async (_label, code) => {
    const { manager, fake } = await startedLogin();
    let submitted = "";
    fake.stdin.on("data", (chunk) => { submitted += chunk.toString(); });
    expect(await failureOf(manager.complete("shuai", code))).toEqual({ kind: "invalid_code" });
    expect(submitted).toBe("");
    manager.stop();
  });

  it("refuses a second code while the first is being verified", async () => {
    const { manager, fake } = await startedLogin();
    // The CLI has the first code and has not exited yet.
    const first = manager.complete("shuai", "one-time-code#test-state");
    expect(await failureOf(manager.complete("shuai", "one-time-code#test-state"))).toEqual({ kind: "verifying" });
    fake.child.emit("exit", 0, null);
    await expect(first).resolves.toEqual({ verified: true });
  });

  it("fails the login with the exit code when the CLI exits non-zero after the code", async () => {
    const { manager, fake } = await startedLogin();
    const completion = manager.complete("shuai", "one-time-code#test-state");
    fake.child.emit("exit", 1, null);
    expect(await failureOf(completion)).toEqual({ kind: "exited", code: 1 });
  });

  it("fails start() with the signal when the CLI dies before printing a URL", async () => {
    const fake = fakeLoginProcess();
    const manager = new ClaudeLoginManager({ spawnLogin: () => fake.child, verifyLogin: async () => {}, timeoutMs: 1_000 });
    const started = manager.start("shuai");
    fake.child.emit("exit", null, "SIGKILL");
    expect(await failureOf(started)).toEqual({ kind: "exited", signal: "SIGKILL" });
    // The flow is gone: a code now finds nothing waiting.
    expect(await failureOf(manager.complete("shuai", "code#test-state"))).toEqual({ kind: "none_waiting" });
  });

  it("treats an exit 0 BEFORE any code as a failed login, not a success", async () => {
    const { manager, fake } = await startedLogin();
    fake.child.emit("exit", 0, null);
    expect(await failureOf(manager.complete("shuai", "one-time-code#test-state"))).toEqual({ kind: "none_waiting" });
  });
});

describe("resolveClaudeExecutable", () => {

  it("prefers TOMO_CLAUDE_PATH", () => {
    expect(resolveClaudeExecutable({ TOMO_CLAUDE_PATH: "/opt/c/claude" }, () => "/x/package.json", () => true))
      .toBe("/opt/c/claude");
  });

  it("uses the SDK's bundled binary, not a bare PATH lookup", () => {
    // Platform, arch and libc are passed explicitly: with the real musl probe
    // a musl Linux runner (Alpine CI) would try the -musl package first.
    const seen: string[] = [];
    const path = resolveClaudeExecutable({}, (id) => { seen.push(id); return "/nm/pkg/package.json"; }, () => true,
      "linux", "x64", () => false);
    expect(seen).toEqual(["@anthropic-ai/claude-agent-sdk-linux-x64/package.json"]);
    expect(path).toBe("/nm/pkg/claude");
  });

  it("defaults to the host's platform and arch, and names the binary claude.exe on Windows", () => {
    // Platform and arch left to their defaults; libc pinned to glibc so a musl
    // runner does not try the -musl package first.
    const seen: string[] = [];
    const path = resolveClaudeExecutable({}, (id) => { seen.push(id); return "/nm/pkg/package.json"; }, () => true,
      undefined, undefined, () => false);
    expect(seen).toEqual([`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`]);
    expect(path).toBe(join("/nm/pkg", process.platform === "win32" ? "claude.exe" : "claude"));

    const winSeen: string[] = [];
    const winPath = resolveClaudeExecutable({}, (id) => { winSeen.push(id); return "/nm/pkg/package.json"; }, () => true,
      "win32", "x64", () => false);
    expect(winSeen).toEqual(["@anthropic-ai/claude-agent-sdk-win32-x64/package.json"]);
    expect(winPath).toBe(join("/nm/pkg", "claude.exe"));
  });

  it("falls back to claude on PATH when the bundled binary is missing", () => {
    for (const [platform, arch] of [["linux", "x64"], ["linux", "arm64"], ["darwin", "x64"], ["win32", "x64"]] as const) {
      expect(resolveClaudeExecutable({}, () => "/nm/pkg/package.json", () => false, platform, arch)).toBe("claude");
      expect(resolveClaudeExecutable({}, () => { throw new Error("MODULE_NOT_FOUND"); }, () => true, platform, arch)).toBe("claude");
    }
  });

  it("on Apple silicon the missing binary is the one Tomo downloads, at the lockfile's version, never one from PATH", () => {
    const lock = JSON.parse(readFileSync(join(process.cwd(), "package-lock.json"), "utf-8")) as { packages: Record<string, { version: string }> };
    const { version } = lock.packages["node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64"]!;
    expect(resolveClaudeExecutable({}, () => "/nm/pkg/package.json", () => false, "darwin", "arm64")).toBe(join(homedir(), ".tomo", "data", "claude", version, "claude"));
  });

  it("finds a real binary in this checkout", () => {
    const path = resolveClaudeExecutable({});
    expect(path).not.toBe("claude");
  });

  it("tries the musl build first on musl Linux, glibc first elsewhere", () => {
    expect(bundledPackageNames("linux", "x64", () => true))
      .toEqual(["claude-agent-sdk-linux-x64-musl", "claude-agent-sdk-linux-x64"]);
    expect(bundledPackageNames("linux", "arm64", () => false))
      .toEqual(["claude-agent-sdk-linux-arm64", "claude-agent-sdk-linux-arm64-musl"]);
    expect(bundledPackageNames("darwin", "arm64", () => true)).toEqual(["claude-agent-sdk-darwin-arm64"]);
    expect(bundledPackageNames("android", "arm64", () => false)).toEqual(["claude-agent-sdk-linux-arm64-android"]);
  });

  it("on musl, skips a missing musl package and uses the next candidate", () => {
    const seen: string[] = [];
    const path = resolveClaudeExecutable({}, (id) => {
      seen.push(id);
      if (id.includes("-musl")) throw new Error("MODULE_NOT_FOUND");
      return "/nm/glibc/package.json";
    }, () => true, "linux", "x64", () => true);
    expect(seen[0]).toContain("linux-x64-musl");
    expect(path).toBe("/nm/glibc/claude");
  });
});
