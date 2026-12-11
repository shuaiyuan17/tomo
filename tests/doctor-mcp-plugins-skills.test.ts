import { describe, expect, it } from "vitest";
import { renderDoctor, runDoctorChecks, type CheckResult, type DoctorEnv } from "../src/cli/doctor.js";
import type { PluginResolution } from "../src/agent/plugins.js";

const NOW = 10 * 3_600_000;

function env(o: Partial<DoctorEnv> = {}): DoctorEnv {
  return {
    nodeVersion: "v24.1.0", platform: "darwin", darwinMajor: 24, configIssues: [], authMethod: "subscription", authError: null, liteLlmConfigured: false,
    owner: { name: "sam", telegram: [], imessage: [] },
    telegramToken: undefined, imessageEnabled: false, imsgCliPath: "imsg", webEnabled: true,
    claudeAuth: async () => ({ kind: "logged-in", method: "Claude account" }),
    telegramGetMe: async () => ({ kind: "ok", username: "tomo_bot", id: 1 }),
    imsgVersion: async () => "0.21.2",
    chatDbReadError: () => null,
    terminalApp: "Terminal",
    daemonPid: 42,
    startupReport: { pid: 42, startedAt: 1, updatedAt: 2, state: "running", channels: {} },
    imessageChecks: null, ignoredDms: { telegram: [] },
    webState: null,
    now: NOW,
    autostart: { supported: true, enabled: true, drift: null, reinstallCommand: "tomo autostart reinstall" },
    ...o,
  };
}

async function check(name: string, o: Partial<DoctorEnv>): Promise<CheckResult | undefined> {
  return (await runDoctorChecks(env(o))).find((r) => r.name === name);
}

describe("tomo doctor: MCP servers", () => {
  it("adds no line when no server is configured", async () => {
    expect(await check("MCP servers", {})).toBeUndefined();
    expect(await check("MCP servers", { mcpServers: {} })).toBeUndefined();
  });

  it("shows the running Tomo's last connection state per server, and warns on a failing one", async () => {
    const found = await check("MCP servers", {
      mcpServers: { docs: {}, files: {}, later: {} },
      mcpStatus: { pid: 42, updatedAt: NOW, servers: { docs: { state: "connected", since: NOW - 3 * 3_600_000 }, files: { state: "failed", since: NOW - 12 * 60_000 } } },
    });
    expect(found).toMatchObject({ status: "warn", detail: "3 configured; 1 needs attention", fix: expect.stringContaining("/mcp reconnect files") });
    expect(found?.items).toEqual([
      { status: "ok", text: "docs: connected for 3 h" },
      { status: "warn", text: "files: failing to connect for 12 min" },
      { status: "ok", text: "later: not reported by a live session yet" },
    ]);
  });

  it("ignores a status record written by another daemon, and says nothing of connections when Tomo is not running", async () => {
    const mcpStatus = { pid: 7, updatedAt: NOW, servers: { docs: { state: "failed" as const, since: 1 } } };
    const stale = await check("MCP servers", { mcpServers: { docs: {} }, mcpStatus });
    expect(stale).toMatchObject({ status: "ok", items: [{ status: "ok", text: "docs: connection not known (this Tomo has not recorded one yet)" }] });
    const stopped = await check("MCP servers", { mcpServers: { docs: {} }, mcpStatus: { ...mcpStatus, pid: 42 }, daemonPid: null, startupReport: null });
    expect(stopped).toMatchObject({ status: "ok", detail: "1 configured (Tomo is not running: connections not known)", items: [{ status: "ok", text: "docs: configured" }] });
  });

  it("names the variables the running Tomo did not have, only from its own startup report", async () => {
    const report = { pid: 42, startedAt: 1, updatedAt: 2, state: "running" as const, channels: {}, mcpMissingEnv: { docs: ["DOCS_TOKEN"] } };
    const found = await check("MCP servers", { mcpServers: { docs: {} }, startupReport: report });
    expect(found).toMatchObject({ status: "warn", fix: expect.stringContaining("autostart does not see your shell's variables") });
    expect(found?.items?.[0]).toEqual({ status: "warn", text: "docs: connection not known (this Tomo has not recorded one yet); unset variables: DOCS_TOKEN" });
    // The report of a Tomo that is not the one running says nothing about it.
    expect((await check("MCP servers", { mcpServers: { docs: {} }, startupReport: { ...report, pid: 7 } }))?.status).toBe("ok");
  });

  it("refers to entries config dropped instead of repeating why", async () => {
    const found = await check("MCP servers", {
      configIssues: ['mcpServers["bad name"]: a server name may use only letters, digits, ".", "_" and "-" (dropping the entry)', "plugins[0]: something else"],
      mcpServers: { docs: {} },
    });
    expect(found?.detail).toBe("1 configured, 1 not loaded");
    expect(found?.items).toContainEqual({ status: "info", text: "bad name: not loaded, the entry is invalid (see Config)" });
    expect(found?.items?.some((i) => i.text.includes("letters, digits"))).toBe(false);
    // A key that is not a name (a pasted URL with a token) is not echoed.
    const pasted = await check("MCP servers", { configIssues: ['mcpServers["https://x.example/?token=sk-secret"]: a server name may use only letters (dropping the entry)'] });
    expect(pasted?.items).toEqual([{ status: "info", text: "(an entry whose name is not shown): not loaded, the entry is invalid (see Config)" }]);
    // Only a dropped entry: still a line, pointing at Config.
    expect((await check("MCP servers", { configIssues: ['mcpServers["x"]: expected an object (got a string; dropping the entry)'] }))?.items)
      .toEqual([{ status: "info", text: "x: not loaded, the entry is invalid (see Config)" }]);
  });

  it("reads the OAuth sign-in from the token summary, without any token in sight", async () => {
    const tokens = {
      kind: "ok" as const,
      tokens: {
        good: { hasRefreshToken: true, clientRejected: false, expiresAt: NOW + 3_600_000 },
        stale: { hasRefreshToken: false, clientRejected: false, expiresAt: NOW - 1 },
        stuck: { hasRefreshToken: true, clientRejected: false, expiresAt: NOW - 3_600_000 },
        fresh: { hasRefreshToken: true, clientRejected: false, expiresAt: NOW - 60_000 },
        rejected: { hasRefreshToken: true, clientRejected: true },
      },
    };
    const servers = { a: { oauthKey: "good" }, b: { oauthKey: "stale" }, c: { oauthKey: "stuck" }, d: { oauthKey: "fresh" }, e: { oauthKey: "rejected" }, f: { oauthKey: "none" }, g: { oauthKey: "toString" } };
    const found = await check("MCP servers", { mcpServers: servers, oauthTokens: () => tokens, mcpStatus: { pid: 42, updatedAt: NOW, servers: {} } });
    const text = (found?.items ?? []).map((i) => `${i.status} ${i.text.replace("not reported by a live session yet; ", "")}`);
    expect(text).toEqual([
      "ok a: signed in (OAuth)",
      "warn b: OAuth sign-in expired, and there is no refresh token",
      "warn c: OAuth token expired and the running Tomo has not renewed it",
      "ok d: OAuth token expired; Tomo renews it with the refresh token when it next uses it",
      "warn e: the issuer rejected the stored OAuth client; sign in again",
      "warn f: not signed in (no stored OAuth token)",
      "warn g: not signed in (no stored OAuth token)",
    ]);
    expect(found?.fix).toContain("/mcp login <server>");
    // Only one server to sign in: named in the fix.
    expect((await check("MCP servers", { mcpServers: { f: { oauthKey: "none" } }, oauthTokens: () => tokens }))?.fix).toContain("/mcp login f");
    // An unreadable store is a warning, and doctor does not touch it.
    const unreadable = await check("MCP servers", { mcpServers: { a: { oauthKey: "good" } }, oauthTokens: () => ({ kind: "unreadable", detail: "EACCES" }) });
    expect(unreadable).toMatchObject({ status: "warn", fix: expect.stringContaining("doctor does not repair it") });
    expect(unreadable?.items?.[0].text).toContain("could not be read (EACCES)");
  });

  it("looks servers up as own keys only: a server named like an Object property is not confused with it", async () => {
    const report = { pid: 42, startedAt: 1, updatedAt: 2, state: "running" as const, channels: {}, mcpMissingEnv: { other: ["X"] } };
    const found = await check("MCP servers", {
      mcpServers: { constructor: {}, toString: {}, other: {} }, startupReport: report,
      mcpStatus: { pid: 42, updatedAt: NOW, servers: { other: { state: "connected", since: NOW } } },
    });
    expect(found?.items?.slice(0, 2)).toEqual([
      { status: "ok", text: "constructor: not reported by a live session yet" },
      { status: "ok", text: "toString: not reported by a live session yet" },
    ]);
  });

  it("does not read the token store when no server signs in with OAuth", async () => {
    let reads = 0;
    await check("MCP servers", { mcpServers: { docs: {} }, oauthTokens: () => { reads++; return { kind: "ok", tokens: {} }; } });
    expect(reads).toBe(0);
  });
});

describe("tomo doctor: plugins", () => {
  const resolved = (ref: string, path: string, noComponents = false): PluginResolution => ({ ref, status: "resolved", plugin: { type: "local", path }, noComponents });

  it("adds no line when no plugin is configured", async () => {
    expect(await check("Plugins", {})).toBeUndefined();
    expect(await check("Plugins", { plugins: () => [] })).toBeUndefined();
  });

  it("says where each plugin resolves to", async () => {
    expect(await check("Plugins", { plugins: () => [resolved("lsp@mkt", "/p/lsp/1.0.0"), resolved("./mine", "/h/.tomo/mine")] })).toEqual({
      name: "Plugins", status: "ok", detail: "2 of 2 found",
      items: [{ status: "ok", text: "lsp@mkt → /p/lsp/1.0.0" }, { status: "ok", text: "./mine → /h/.tomo/mine" }],
    });
  });

  it("says why a plugin is skipped, as a warning", async () => {
    const found = await check("Plugins", { plugins: () => [
      resolved("ok", "/p/ok"),
      { ref: "./gone", status: "not-a-directory", path: "/h/.tomo/gone" },
      { ref: "nope", status: "not-installed" },
      { ref: "twice", status: "ambiguous", matches: ["twice@a", "twice@b"] },
      { ref: "moved", status: "install-missing", key: "moved@m", path: "/p/moved/2" },
      resolved("empty", "/p/empty", true),
    ] });
    expect(found).toMatchObject({ status: "warn", detail: "2 of 6 found; 4 skipped when a session starts", fix: expect.stringContaining("claude plugin install") });
    expect(found?.items?.map((i) => `${i.status} ${i.text}`)).toEqual([
      "ok ok → /p/ok",
      "warn ./gone: /h/.tomo/gone is not a directory",
      "warn nope: not installed with `claude plugin install`",
      "warn twice: more than one marketplace has it (twice@a, twice@b); write it as name@marketplace",
      "warn moved: installed as moved@m, but its folder is missing (/p/moved/2)",
      "warn empty → /p/empty, but nothing there Claude Code can load (no skills, commands, agents, hooks or plugin.json)",
    ]);
    // A warning, never a failure: a bad plugin ref does not stop Tomo.
    expect((await runDoctorChecks(env({ plugins: () => [{ ref: "nope", status: "not-installed" }] }))).some((r) => r.status === "fail")).toBe(false);
  });
});

describe("tomo doctor: skills", () => {
  it("counts the owner's own skills", async () => {
    expect(await check("Skills", { customSkills: () => ({ kind: "ok", count: 0, problems: [], truncated: false }) })).toEqual({ name: "Skills", status: "ok", detail: "none of your own" });
    expect(await check("Skills", { customSkills: () => ({ kind: "ok", count: 3, problems: [], truncated: false }) })).toEqual({ name: "Skills", status: "ok", detail: "3 of your own" });
  });

  it("lists the skills Claude Code will not read as written, as warnings", async () => {
    const found = await check("Skills", { customSkills: () => ({ kind: "ok", count: 3, truncated: true, problems: [{ name: "notes", problem: "no SKILL.md, so it is not loaded" }] }) });
    expect(found).toMatchObject({ status: "warn", detail: "3 of your own; 1 not read as written (only the first entries were checked)", items: [{ status: "warn", text: "notes: no SKILL.md, so it is not loaded" }] });
    expect((await check("Skills", { customSkills: () => ({ kind: "unreadable", detail: "EACCES" }) }))).toMatchObject({ status: "warn", detail: "the skills folder could not be read (EACCES)" });
  });
});

describe("renderDoctor items", () => {
  it("prints each item under its check, with its own mark, before the fix", () => {
    const lines = renderDoctor([
      { name: "Node.js", status: "ok", detail: "v24" },
      { name: "MCP servers", status: "warn", detail: "2 configured; 1 needs attention", fix: "Do the thing",
        items: [{ status: "ok", text: "docs: connected for 3 h" }, { status: "warn", text: "files: failing to connect for 12 min" }, { status: "info", text: "x: not loaded" }] },
    ]);
    expect(lines.slice(0, 6)).toEqual([
      "✓ Node.js      v24",
      "! MCP servers  2 configured; 1 needs attention",
      "               ✓ docs: connected for 3 h",
      "               ! files: failing to connect for 12 min",
      "               · x: not loaded",
      "               Fix: Do the thing",
    ]);
  });
});
