import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claudeLoginState, renderDoctor, runDoctorChecks, type DoctorEnv } from "../src/cli/doctor.js";
import { checkTelegramToken } from "../src/cli/setup-probes.js";

function healthy(o: Partial<DoctorEnv> = {}): DoctorEnv {
  return {
    nodeVersion: "v24.1.0", platform: "darwin", darwinMajor: 24, configIssues: [], authMethod: "subscription", authError: null,
    owner: { name: "sam", telegram: ["111"], imessage: ["sam@example.com"] },
    telegramToken: "123:abc", imessageEnabled: true, imsgCliPath: "imsg", webEnabled: true,
    claudeAuth: async () => ({ kind: "logged-in", method: "Claude account" }),
    telegramGetMe: async () => ({ kind: "ok", username: "tomo_bot", id: 1 }),
    imsgVersion: async () => "0.21.2",
    chatDbReadError: () => null,
    terminalApp: "Terminal",
    daemonPid: 42,
    startupReport: { pid: 42, startedAt: 1, updatedAt: 2, state: "running", channels: { telegram: { state: "up", since: 1 }, imessage: { state: "up", since: 1 } } },
    imessageChecks: null, ignoredDms: { telegram: [] },
    webState: null,
    now: 1_000,
    autostart: { supported: true, enabled: true, drift: null, reinstallCommand: "tomo autostart reinstall" },
    ...o,
  };
}

const failures = async (env: DoctorEnv) => (await runDoctorChecks(env)).filter((r) => r.status === "warn" || r.status === "fail");

describe("tomo doctor", () => {
  it("a private chat on OpenCode does not need a Claude login", async () => {
    const checks = await runDoctorChecks(healthy({ privateOpencode: true, claudeAuth: async () => ({ kind: "logged-out" }) }));
    expect(checks.find((c) => c.name === "Claude")).toMatchObject({ status: "warn", detail: expect.stringContaining("OpenCode") });
  });
  it.each<[string, Partial<DoctorEnv>, unknown]>([
    ["no login", { claudeAuth: async () => ({ kind: "logged-out" }) },
      { name: "Claude", status: "warn", detail: "Your private chat uses OpenCode. Claude is unavailable for other sessions.", fix: "Run `tomo login` to use Claude" }],
    ["Claude Code missing", { claudeAuth: async () => ({ kind: "missing", detail: "ENOENT" }) },
      { name: "Claude", status: "warn", detail: "Your private chat uses OpenCode. Claude is unavailable for other sessions.", fix: "Reinstall Tomo: npm install -g tomo-ai" }],
    ["an API key, with Claude Code missing", { authMethod: "api-key", claudeAuth: async () => ({ kind: "missing", detail: "ENOENT" }) },
      { name: "Claude", status: "warn", detail: "Your private chat uses OpenCode. Claude is unavailable for other sessions.", fix: "Reinstall Tomo: npm install -g tomo-ai" }],
    ["an API key, with no login", { authMethod: "api-key", claudeAuth: async () => ({ kind: "logged-out" }) },
      { name: "Claude", status: "ok", detail: "using an Anthropic API key" }],
    ["a login", {}, { name: "Claude", status: "ok", detail: "a stored login was found (not checked with Anthropic)" }],
  ])("a private chat on OpenCode, %s: the Claude line", async (_label, override, line) => {
    const checks = await runDoctorChecks(healthy({ privateOpencode: true, ...override }));
    expect(checks.find((c) => c.name === "Claude")).toEqual(line);
  });
  it("a Claude Code Tomo downloads needs no reinstall", async () => {
    const claudeAuth = async () => ({ kind: "missing", detail: "ENOENT" }) as const;
    for (const privateOpencode of [false, true]) {
      const fix = async (claudeDownload?: "missing" | "in-place") => (await failures(healthy({ claudeAuth, privateOpencode, claudeDownload }))).find((c) => c.name === "Claude")?.fix;
      expect(await fix("missing")).toBe("Tomo downloads it when it starts, or `tomo login` does");
      expect(await fix("in-place")).toBe("Delete ~/.tomo/data/claude, then `tomo restart`: Tomo downloads it again");
      expect(await fix()).toBe("Reinstall Tomo: npm install -g tomo-ai");
    }
  });
  // Every line, in order, for the setups each check branches on: what the checks say must not move when they are rearranged.
  it.each<[string, Partial<DoctorEnv>]>([
    ["a healthy setup", {}],
    ["an API key, with Claude Code missing", { authMethod: "api-key", claudeAuth: async () => ({ kind: "missing", detail: "ENOENT" }) }],
    ["an API key", { authMethod: "api-key", claudeAuth: async () => ({ kind: "logged-out" }) }],
    ["a login, with Claude Code missing", { claudeAuth: async () => ({ kind: "missing", detail: "ENOENT" }) }],
    ["a login that cannot be told", { claudeAuth: async () => ({ kind: "unknown", detail: "keychain locked" }) }],
    ["Telegram out of reach", { telegramGetMe: async () => ({ kind: "unreachable", detail: "ETIMEDOUT" }) }],
    ["iMessage off this Mac", { platform: "linux", darwinMajor: null }],
    ["no Messages history", { chatDbReadError: () => "missing" }],
    ["no Telegram address for the owner", { owner: { name: "sam", telegram: [], imessage: ["sam@example.com"] } }],
    ["no channel at all", { telegramToken: undefined, imessageEnabled: false, webEnabled: false, owner: { name: "sam", telegram: [], imessage: [] } }],
    ["autostart off", { autostart: { supported: true, enabled: false, drift: null, reinstallCommand: "tomo autostart reinstall" } }],
    ["autostart out of date", { autostart: { supported: true, enabled: true, drift: ["node moved", "path"], reinstallCommand: "tomo autostart reinstall" } }],
    ["no autostart here", { autostart: { supported: false, enabled: false, drift: null, reinstallCommand: "tomo autostart reinstall" } }],
    ["Tailscale Serve to Tomo without the origin", { web: { port: 3005, externalOrigin: null },
      tailscaleServe: async () => ({ kind: "ok", host: "mac.tail.ts.net", route: { proxy: "http://127.0.0.1:3005", foregroundOnly: false, funnel: false } }) }],
    ["Tailscale Serve, web off", { webEnabled: false, web: { port: 3005, externalOrigin: null },
      tailscaleServe: async () => ({ kind: "ok", host: "mac.tail.ts.net", route: { proxy: "http://127.0.0.1:3005", foregroundOnly: false, funnel: false } }) }],
    ["Tailscale unavailable", { web: { port: 3005, externalOrigin: null }, tailscaleServe: async () => ({ kind: "unavailable" }) }],
    ["a running Tomo with channels down and the web UI failed", {
      telegramGetMe: async () => ({ kind: "rejected" }), webState: { state: "failed", lastError: null },
      startupReport: { pid: 42, startedAt: 1, updatedAt: 2, state: "running", previousExit: { state: "vanished", pid: 7, at: 1 }, channels: {
        web: { state: "down", since: 1, problem: { reason: "port in use" } },
        telegram: { state: "down", since: 1, problem: { reason: "Telegram doesn't accept the bot token.", fix: "Copy it again." } },
        imessage: { state: "down", since: 1, problem: { reason: "Full Disk Access is missing." } },
        signal: { state: "starting" } } } }],
    ["a running Tomo whose report is another's", { startupReport: { pid: 41, startedAt: 1, updatedAt: 2, state: "running", channels: { telegram: { state: "down", since: 1, problem: { reason: "x" } } } } }],
    ["a crashed Tomo with a channel down", { daemonPid: null, startupReport: { pid: 7, startedAt: 1, updatedAt: 2, state: "crashed",
      channels: { telegram: { state: "down", since: 1, problem: { reason: "Telegram could not be reached." } }, imessage: { state: "up", since: 1 } } } }],
    ["a Tomo that stopped cleanly", { daemonPid: null, startupReport: { pid: 7, startedAt: 1, updatedAt: 2, state: "stopped", channels: {} } }],
  ])("reports every line for %s", async (_label, override) => {
    expect(await runDoctorChecks(healthy(override))).toMatchSnapshot();
  });

  it("passes a healthy setup", async () => {
    expect(await failures(healthy())).toEqual([]);
    expect(renderDoctor(await runDoctorChecks(healthy())).at(-1)).toBe("Everything looks right.");
  });

  it.each([
    ["no Claude login", { claudeAuth: async () => ({ kind: "logged-out" as const }) }, "Claude", "tomo login"],
    ["a rejected Telegram token", { telegramGetMe: async () => ({ kind: "rejected" as const }) }, "Telegram", "@BotFather"],
    ["imsg missing", { imsgVersion: async () => null }, "imsg", "brew install steipete/tap/imsg"],
    ["no Full Disk Access here", { chatDbReadError: () => "no-access" as const }, "Messages database", "Give Terminal Full Disk Access"],
    ["no owner", { owner: undefined }, "Owner", "tomo config"],
    ["an owner with no iMessage address", { owner: { name: "sam", telegram: ["111"], imessage: [] } }, "Owner", "tomo config"],
    ["a Telegram owner that is not an ID", { owner: { name: "sam", telegram: ["@sam"], imessage: ["sam@example.com"] } }, "Telegram owner", "@userinfobot"],
    ["a Telegram owner that is a group ID", { owner: { name: "sam", telegram: ["-100123"], imessage: ["sam@example.com"] } }, "Telegram owner", "@userinfobot"],
    ["Node 23", { nodeVersion: "v23.4.0" }, "Node.js", "node@24"],
    ["Node 22", { nodeVersion: "v22.22.0" }, "Node.js", "node@24"],
    ["an API key that is not there", { authMethod: "api-key", authError: "auth.method is api-key but no key is set" }, "Claude", "Anthropic authentication"],
    ["macOS 13", { darwinMajor: 22 }, "macOS", "Update macOS"],
    ["the owner's own address on this Mac", { imessageChecks: { ownerAddressOnThisMac: { address: "sam@example.com", lastSeenAt: 1 }, echoesIgnored: null, updatedAt: 1 } }, "iMessage account", "imessage-setup.md"],
  ])("names %s and how to fix it", async (_label, override, name, fix) => {
    const found = (await failures(healthy(override as Partial<DoctorEnv>))).find((r) => r.name === name);
    expect(found?.status).toBe("fail");
    expect(found?.fix).toContain(fix);
  });

  it("ignores a sighting from a Tomo that is not running, or of an address no longer the owner's", async () => {
    const sighting = { ownerAddressOnThisMac: { address: "old@example.com", lastSeenAt: 1 }, echoesIgnored: null, updatedAt: 1 };
    expect(await failures(healthy({ imessageChecks: sighting }))).toEqual([]);
    expect(await failures(healthy({ daemonPid: null, startupReport: null, imessageChecks: { ...sighting, ownerAddressOnThisMac: { address: "sam@example.com", lastSeenAt: 1 } } })))
      .toEqual([expect.objectContaining({ name: "Tomo", status: "warn" })]);
  });

  it("warns, and does not fail, about a setting that no longer does anything", async () => {
    const notice = "LiteLLM gateway support was removed; these settings are ignored and model calls go directly to Anthropic (ignoring litellm)";
    expect(await failures(healthy({ retiredConfigNotice: notice }))).toEqual([expect.objectContaining({ name: "Config", status: "warn", detail: notice })]);
    // A config that is invalid as well is reported as that.
    expect(await failures(healthy({ retiredConfigNotice: notice, configIssues: ["model: bad"] }))).toEqual([expect.objectContaining({ name: "Config", status: "fail", detail: "model: bad" })]);
  });

  it("warns, and does not fail, about a key that is not a setting", async () => {
    const unknown = "Not a Tomo setting, ignored: streaming (check the spelling in ~/.tomo/config.json)";
    expect(await failures(healthy({ unknownConfigNotice: unknown }))).toEqual([expect.objectContaining({ name: "Config", status: "warn", detail: unknown })]);
    const retired = "maxTurns is no longer used; turns are not capped (ignoring maxTurns)";
    expect(await failures(healthy({ retiredConfigNotice: retired, unknownConfigNotice: unknown })))
      .toEqual([expect.objectContaining({ name: "Config", status: "warn", detail: `${retired}; ${unknown}` })]);
  });

  it("says why the last start failed, channel by channel", async () => {
    const env = healthy({ daemonPid: null, startupReport: { pid: 7, startedAt: 1, updatedAt: 2, state: "failed", problem: { reason: "None of the channels could start." },
      channels: { imessage: { state: "down", since: 1, problem: { reason: "Full Disk Access is missing.", fix: "Turn it on for node." } } } } });
    const found = await failures(env);
    expect(found.find((r) => r.name === "Tomo")?.detail).toContain("the last start failed: None of the channels could start.");
    expect(found.find((r) => r.name === "iMessage")).toMatchObject({ status: "fail", fix: "Turn it on for node." });
  });

  it("says who wrote to the bot and was ignored, unless that is now the owner", async () => {
    const now = 10 * 3_600_000;
    const found = await failures(healthy({ now, ignoredDms: { telegram: [{ id: "999", lastSeenAt: now - 60_000 }] } }));
    expect(found).toEqual([expect.objectContaining({ name: "Telegram owner", status: "warn", fix: expect.stringContaining("your Telegram user ID is 999") })]);
    expect(await failures(healthy({ now, ignoredDms: { telegram: [{ id: "111", lastSeenAt: now - 60_000 }] } }))).toEqual([]);
  });

  it("says the last run was killed when its report was left running", async () => {
    const env = healthy({ daemonPid: null, startupReport: { pid: 7, startedAt: 1, updatedAt: 2, state: "running", channels: {} } });
    expect((await failures(env)).find((r) => r.name === "Tomo")).toMatchObject({ status: "fail", detail: "not running; the last run ended without a clean stop (killed, or the Mac lost power)" });
  });

  it("notes, without failing, that the running Tomo was restarted after a crash", async () => {
    const env = healthy({ startupReport: { pid: 42, startedAt: 1, updatedAt: 2, state: "running", channels: {},
      previousExit: { state: "crashed", pid: 7, at: 1, problem: { reason: "out of memory" } } } });
    expect(await failures(env)).toEqual([]);
    expect((await runDoctorChecks(env)).find((r) => r.name === "Last restart")).toMatchObject({ status: "info", detail: "after the last run crashed: out of memory" });
  });

  it("says autostart won't retry a start that failed on setup", async () => {
    const env = healthy({ daemonPid: null, startupReport: { pid: 7, startedAt: 1, updatedAt: 2, state: "failed", waitingForFix: true,
      problem: { setup: true, reason: "Tomo isn't set up yet. Run `tomo init` first." }, channels: {} } });
    expect((await failures(env)).find((r) => r.name === "Tomo")?.fix).toBe("Fix it, then `tomo restart` (autostart won't retry it on its own)");
  });

  it("reports a channel the running Tomo could not start", async () => {
    const env = healthy({ startupReport: { pid: 42, startedAt: 1, updatedAt: 2, state: "running",
      channels: { telegram: { state: "down", since: 1, problem: { reason: "Telegram doesn't accept the bot token.", fix: "Copy it again." } } } } });
    expect((await failures(env)).find((r) => r.name === "Telegram (running Tomo)")?.fix).toBe("Copy it again.");
  });

  it("reports a rejected bot token once, not again as the running Tomo's channel failure", async () => {
    const env = healthy({ telegramGetMe: async () => ({ kind: "rejected" }), startupReport: { pid: 42, startedAt: 1, updatedAt: 2, state: "running",
      channels: { telegram: { state: "down", since: 1, problem: { reason: "Telegram doesn't accept the bot token.", fix: "Copy it again." } } } } });
    const found = await failures(env);
    expect(found.filter((r) => r.name.startsWith("Telegram"))).toEqual([expect.objectContaining({ name: "Telegram", status: "fail", fix: "Copy it again." })]);
    // A different failure of the running Tomo keeps its own line.
    const other = healthy({ telegramGetMe: async () => ({ kind: "rejected" }), startupReport: { pid: 42, startedAt: 1, updatedAt: 2, state: "running",
      channels: { telegram: { state: "down", since: 1, problem: { reason: "Telegram could not be reached.", fix: "Check the network." } } } } });
    expect((await failures(other)).filter((r) => r.name.startsWith("Telegram")).map((r) => r.name)).toEqual(["Telegram", "Telegram (running Tomo)"]);
  });

  it("says where to check Automation by hand, without counting it as a problem", async () => {
    const results = await runDoctorChecks(healthy());
    expect(results.find((r) => r.name === "Automation")).toMatchObject({ status: "info", fix: expect.stringContaining("Privacy & Security → Automation") });
    expect(renderDoctor(results).at(-1)).toBe("Everything looks right.");
    expect((await runDoctorChecks(healthy({ imessageEnabled: false }))).find((r) => r.name === "Automation")).toBeUndefined();
  });

  it("reports a web UI the running Tomo could not serve", async () => {
    expect((await failures(healthy({ webState: { state: "backoff", lastError: "port in use" } })))[0]).toMatchObject({ name: "Web UI", status: "fail" });
  });

  it("words the web UI's failure for the owner, with the fix that fits it", async () => {
    const port = (await failures(healthy({ web: { port: 9465, externalOrigin: null }, webState: { state: "backoff", lastError: "port in use" } })))[0];
    expect(port).toMatchObject({ name: "Web UI", status: "fail", detail: expect.stringContaining("port (9465)") as unknown, fix: expect.stringContaining("web.port") as unknown });
    const files = (await failures(healthy({ webState: { state: "backoff", lastError: "web UI files missing" } })))[0];
    expect(files).toMatchObject({ name: "Web UI", status: "fail", detail: expect.stringContaining("no web UI files") as unknown, fix: expect.stringContaining("npm install -g tomo-ai") as unknown });
    // Between two retries the process is starting again, and still not serving.
    expect((await failures(healthy({ webState: { state: "starting", lastError: "web UI files missing" } })))[0]).toMatchObject({ name: "Web UI", status: "fail" });
    expect((await failures(healthy({ webState: { state: "starting", lastError: null } }))).find((r) => r.name === "Web UI")).toBeUndefined();
  });

  it("says what this install lacks of the package: the web UI's files fail it when the web UI is on, the defaults warn", async () => {
    const missing = (path: string) => ({ path, problem: "missing" as const });
    const both = healthy({ packageFileProblems: () => [missing("defaults/"), missing("dist/web-assets/index.html")] });
    expect((await failures(both)).find((r) => r.name === "Install")).toMatchObject({ status: "fail", detail: "missing from this install: defaults/, dist/web-assets/index.html" });
    const defaultsOnly = healthy({ packageFileProblems: () => [missing("defaults/")] });
    expect((await failures(defaultsOnly)).find((r) => r.name === "Install")).toMatchObject({ status: "warn", fix: expect.stringContaining("npm install -g tomo-ai") as unknown });
    const webOff = healthy({ webEnabled: false, packageFileProblems: () => [missing("dist/web-assets/index.html")] });
    expect((await failures(webOff)).find((r) => r.name === "Install")).toBeUndefined();
    expect((await failures(healthy({ packageFileProblems: () => [] }))).find((r) => r.name === "Install")).toBeUndefined();
  });

  it("does not call a package file it cannot read missing", async () => {
    const unreadable = healthy({ packageFileProblems: () => [{ path: "dist/web-assets/index.html", problem: "unreadable" }] });
    expect((await failures(unreadable)).find((r) => r.name === "Install")).toMatchObject({
      status: "fail", detail: "cannot be read: dist/web-assets/index.html", fix: expect.stringContaining("read access") as unknown,
    });
  });

  it("warns about autostart that is off or out of date", async () => {
    expect((await failures(healthy({ autostart: { supported: true, enabled: false, drift: null, reinstallCommand: "x" } })))[0]).toMatchObject({ name: "Autostart", status: "warn" });
    expect((await failures(healthy({ autostart: { supported: true, enabled: true, drift: ["ProgramArguments"], reinstallCommand: "tomo autostart reinstall" } })))[0]?.fix).toContain("tomo autostart reinstall");
  });

  it("tells a missing login from a locked Keychain", async () => {
    const notFound = Object.assign(new Error("none"), { kind: "keychain_not_found" });
    expect(await claudeLoginState(async () => true, async () => { throw notFound; })).toEqual({ kind: "logged-out" });
    expect((await claudeLoginState(async () => true, async () => { throw Object.assign(new Error("locked"), { kind: "keychain_locked" }); })).kind).toBe("unknown");
    expect(await claudeLoginState(async () => true, async () => ({ claudeAiOauth: { accessToken: "x" } }))).toMatchObject({ kind: "logged-in" });
    expect((await claudeLoginState(async () => false, async () => ({}))).kind).toBe("missing");
  });
});

describe("checkTelegramToken", () => {
  const respond = (status: number, body: unknown): typeof fetch => vi.fn(async () => new Response(JSON.stringify(body), { status }));
  it("reads the bot's name, and tells a bad token from a network problem", async () => {
    expect(await checkTelegramToken("t", respond(200, { ok: true, result: { id: 5, username: "tomo_bot" } }))).toEqual({ kind: "ok", username: "tomo_bot", id: 5 });
    expect(await checkTelegramToken("t", respond(401, { ok: false }))).toEqual({ kind: "rejected" });
    expect(await checkTelegramToken("t", respond(404, { ok: false }))).toEqual({ kind: "rejected" });
    expect((await checkTelegramToken("t", async () => { throw new TypeError("fetch failed"); })).kind).toBe("unreachable");
  });
});

describe("tomo doctor changes nothing", () => {
  const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
  let home = "";
  afterEach(() => { if (home) rmSync(home, { recursive: true, force: true }); });

  function snapshot(dir: string): Record<string, string> {
    const out: Record<string, string> = {};
    const walk = (d: string) => {
      for (const name of readdirSync(d)) {
        const p = join(d, name);
        const st = statSync(p);
        if (st.isDirectory()) walk(p);
        else out[p] = `${st.size}:${st.mtimeMs}:${readFileSync(p, "utf8")}`;
      }
    };
    walk(dir);
    return out;
  }

  it("leaves every file under HOME as it was", async () => {
    home = mkdtempSync(join(tmpdir(), "tomo-doctor-"));
    mkdirSync(join(home, ".tomo", "data"), { recursive: true });
    // No Telegram (no network in tests), no iMessage; a failed last start to report.
    writeFileSync(join(home, ".tomo", "config.json"), JSON.stringify({ owner: { name: "sam", telegram: [], imessage: [] }, channels: {}, web: { port: 19499 } }));
    writeFileSync(join(home, ".tomo", "data", "startup.json"), JSON.stringify({ pid: 999999, startedAt: 1, updatedAt: 2, state: "crashed", channels: {}, problem: { reason: "Out of memory." } }));
    const before = snapshot(home);
    const { output } = await new Promise<{ output: string }>((resolve) => {
      execFile(process.execPath, ["--import", "tsx", join(REPO_ROOT, "src", "cli.ts"), "doctor"], {
        cwd: REPO_ROOT, env: { HOME: home, PATH: "/usr/bin:/bin", TOMO_WORKSPACE: join(home, "workspace"), SESSIONS_DIR: join(home, "sessions") }, timeout: 60_000,
      }, (_err, stdout, stderr) => resolve({ output: stdout + stderr }));
    });
    expect(output).toContain("the last run crashed: Out of memory.");
    expect(snapshot(home)).toEqual(before);
  }, 90_000);

  it("checks MCP servers, plugins and skills from the real files, without printing a token or changing a file", async () => {
    home = mkdtempSync(join(tmpdir(), "tomo-doctor-"));
    const workspace = join(home, "workspace");
    mkdirSync(join(home, ".tomo", "data"), { recursive: true });
    mkdirSync(join(workspace, "secrets"), { recursive: true });
    writeFileSync(join(home, ".tomo", "config.json"), JSON.stringify({
      owner: { name: "sam", telegram: [], imessage: [] }, channels: {}, web: { port: 19499 },
      mcpServers: {
        docs: { command: "docs-mcp" },
        drive: { type: "http", url: "https://drive.example/mcp", oauth: { tokenStoreKey: "drive" } },
        "bad name": { command: "x" },
      },
      plugins: ["./mine", "ghost-plugin"],
    }));
    writeFileSync(join(workspace, "secrets", "mcp-oauth.json"), JSON.stringify({ mcpOAuth: { drive: { accessToken: "ACCESS-SECRET-1", refreshToken: "REFRESH-SECRET-1", tokenType: "Bearer", updatedAt: 1 } } }));
    // A record from a Tomo that is not running: not used.
    writeFileSync(join(home, ".tomo", "data", "mcp-status.json"), JSON.stringify({ pid: 999999, updatedAt: 1, servers: { docs: { state: "failed", since: 1 } } }));
    mkdirSync(join(home, ".tomo", "mine", "skills"), { recursive: true });
    for (const [name, text] of [["tomo-lcm", "x"], ["notes", "---\nname: notes\ndescription: Notes.\n---\n"], ["broken", "---\nname: broken\n"]]) {
      mkdirSync(join(workspace, ".claude", "skills", name), { recursive: true });
      writeFileSync(join(workspace, ".claude", "skills", name, "SKILL.md"), text);
    }
    const before = snapshot(home);
    const { output } = await new Promise<{ output: string }>((resolve) => {
      execFile(process.execPath, ["--import", "tsx", join(REPO_ROOT, "src", "cli.ts"), "doctor"], {
        cwd: REPO_ROOT, env: { HOME: home, PATH: "/usr/bin:/bin", TOMO_WORKSPACE: workspace, SESSIONS_DIR: join(home, "sessions") }, timeout: 60_000,
      }, (_err, stdout, stderr) => resolve({ output: stdout + stderr }));
    });
    expect(output).toContain("MCP servers  2 configured, 1 not loaded (Tomo is not running: connections not known)");
    expect(output).toContain("✓ docs: configured");
    expect(output).toContain("✓ drive: signed in (OAuth)");
    expect(output).toContain("· 1 entry not loaded: invalid as written (see Config, or `tomo status` for all)");
    expect(output).toContain("Plugins      1 of 2 found; 1 skipped when a session starts");
    expect(output).toContain(`✓ ./mine → ${join(home, ".tomo", "mine")}`);
    expect(output).toContain("! ghost-plugin: not installed with `claude plugin install`");
    expect(output).toContain("Skills       2 of your own; 1 may not load as meant");
    expect(output).toContain("! broken: the front matter is never closed with ---");
    expect(output).not.toMatch(/SECRET/);
    expect(snapshot(home)).toEqual(before);
  }, 90_000);
});

describe("chatDbReadError", () => {
  it("reads the file without SQLite, so no -wal or -shm file appears", async () => {
    const { chatDbReadError } = await import("../src/cli/setup-probes.js");
    const dir = mkdtempSync(join(tmpdir(), "tomo-chatdb-"));
    try {
      const db = join(dir, "chat.db");
      writeFileSync(db, "SQLite format 3\u0000rest");
      expect(chatDbReadError(db)).toBeNull();
      expect(readdirSync(dir)).toEqual(["chat.db"]);
      expect(chatDbReadError(join(dir, "none.db"))).toBe("missing");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("telegramPrivateSenders", () => {
  it("lists who wrote to the bot privately, without confirming any update", async () => {
    const { telegramPrivateSenders } = await import("../src/cli/setup-probes.js");
    const urls: string[] = [];
    const fetchFn: typeof fetch = async (url) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ ok: true, result: [
        { message: { text: " 482913 ", chat: { type: "private" }, from: { id: 1, first_name: "Sam", username: "sam" } } },
        { message: { text: "482913", chat: { type: "private" }, from: { id: 1, first_name: "Sam", username: "sam" } } },
        // A stranger who wrote first, even with the owner's name, is never offered.
        { message: { text: "hi", chat: { type: "private" }, from: { id: 4, first_name: "Sam", username: "sam_" } } },
        { message: { text: "482913", chat: { type: "group" }, from: { id: 2, first_name: "Other" } } },
        { message: { text: "482913", chat: { type: "private" }, from: { id: 3, is_bot: true, first_name: "Bot" } } },
      ] }), { status: 200 });
    };
    expect(await telegramPrivateSenders("t", "482913", fetchFn)).toEqual({ kind: "ok", senders: [{ id: "1", name: "Sam (@sam)" }] });
    // No offset: Telegram keeps every update for the running Tomo.
    expect(urls[0]).not.toContain("offset");
    // And the bot's update subscription is left alone.
    expect(urls[0]).not.toContain("allowed_updates");
    const full = { ok: true, result: Array.from({ length: 100 }, () => ({ message: { text: "old", chat: { type: "private" }, from: { id: 9, first_name: "X" } } })) };
    expect(await telegramPrivateSenders("t", "482913", async () => new Response(JSON.stringify(full), { status: 200 }))).toEqual({ kind: "backlog" });
    expect(await telegramPrivateSenders("t", "1", async () => new Response("{}", { status: 409 }))).toEqual({ kind: "busy" });
  });
});
