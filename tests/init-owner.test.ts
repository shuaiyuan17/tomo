import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  buildInitConfig,
  askClaudeAuth,
  findOnPath,
  imsgPathForLaunchd,
  checkClaudeRuntime,
  classifyVerifyFailure,
  decideOwnerName,
  requireUserName,
  envApiKeyNeedingSave,
  mergeInitConfig,
  precreateOwnerSessionUnlessAdoptable,
  runChannelSetup,
  type InitChannel,
} from "../src/cli/init-setup.js";
import { SessionStore } from "../src/sessions/store.js";
import { resolveOwner, type OwnerConfig } from "../src/owner.js";
import { CANCEL, scriptedPrompts as scripted } from "./helpers/scripted-prompts.js";

const TOKEN = "123456:ABC-test-token";

describe("requireUserName: the name question can't be left empty", () => {
  it("asks again for an empty or blank answer, takes any name", () => {
    expect(requireUserName("")).toMatch(/name/);
    expect(requireUserName("   ")).toMatch(/name/);
    expect(requireUserName(undefined)).toMatch(/name/);
    expect(requireUserName("小明")).toBeUndefined();
  });
});

describe("buildInitConfig: tomo init writes `owner`, never `identities`", () => {
  it.each<[InitChannel[], OwnerConfig]>([
    [["telegram"], { name: "alex", displayName: "Alex Example", telegram: ["123456789"], imessage: [] }],
    [["imessage"], { name: "alex", displayName: "Alex Example", telegram: [], imessage: ["+15555550123"] }],
    [["telegram", "imessage"], { name: "alex", displayName: "Alex Example", telegram: ["123456789"], imessage: ["+15555550123"] }],
  ])("channels %j", (channels, owner) => {
    const { config } = buildInitConfig({
      userName: "Alex Example",
      channels: [...channels],
      telegramToken: TOKEN,
      telegramUserId: "123456789",
      imessageHandles: ["+15555550123"],
      model: "claude-sonnet-5-5",
    });
    expect(config.owner).toEqual(owner);
    expect(config).not.toHaveProperty("identities");
    // Allowlists only list groups; init writes none.
    const ch = config.channels as Record<string, Record<string, unknown>>;
    for (const entry of Object.values(ch)) expect(entry).not.toHaveProperty("allowlist");
    expect(Boolean(ch.telegram)).toBe(channels.includes("telegram"));
    expect(ch.imessage ? ch.imessage : undefined).toEqual(channels.includes("imessage") ? { provider: "imsg" } : undefined);
    // The daemon reads it back as the same owner and session.
    const resolved = resolveOwner({ owner: config.owner, identities: [] });
    expect(resolved.owner?.name).toBe("alex");
    expect(resolved.issues).toEqual([]);
  });

  it("falls back to name \"owner\" with no user name, and keeps optional settings", () => {
    const { config, owner } = buildInitConfig({ userName: "", channels: ["telegram"], telegramToken: TOKEN, telegramUserId: "1", model: "m", city: " Tokyo ", groupSecret: "tomo-abc" });
    expect(owner).toEqual({ name: "owner", telegram: ["1"], imessage: [] });
    expect(config).toMatchObject({ city: "Tokyo", groupSecret: "tomo-abc", model: "m" });
  });
});

describe("runChannelSetup (init channel step)", () => {
  it("Telegram + iMessage: asks token, user id and handles; re-asks a bad token", async () => {
    const { port, logs } = scripted({
      multiselect: [["telegram", "imessage"]],
      password: ["not-a-token", TOKEN],
      text: ["abc", "123456789", "+1 (555) 555-0123"],
    });
    const result = await runChannelSetup(port, { isMac: true, probeImsg: async () => true });
    expect(result).toEqual({
      channels: ["telegram", "imessage"],
      telegramToken: TOKEN,
      telegramUserId: "123456789",
      imessageHandles: ["+15555550123"],
    });
    expect(logs.filter((l) => l.startsWith("warn:"))).toHaveLength(2);
  });

  it("iMessage only: warns when imsg is missing; skipping the handle needs an explicit confirm", async () => {
    const { port, logs } = scripted({ multiselect: [["imessage"]], text: ["", ""], confirm: [false, true] });
    const result = await runChannelSetup(port, { isMac: true, probeImsg: async () => false });
    expect(result).toEqual({ channels: ["imessage"], imessageHandles: [] });
    expect(logs.some((l) => l.includes("imsg was not found"))).toBe(true);
    expect(logs.some((l) => l.includes("iMessage DMs are ignored"))).toBe(true);
  });

  it("iMessage: says Tomo needs its own address and points to the setup guide, which exists", async () => {
    const { existsSync, readFileSync } = await import("node:fs");
    const { port, logs } = scripted({ multiselect: [["imessage"]], text: ["+1 (555) 555-0123"] });
    await runChannelSetup(port, { isMac: true, probeImsg: async () => true });
    const note = logs.find((l) => l.startsWith("note:")) ?? "";
    expect(note).toMatch(/own iMessage address/);
    expect(note).toMatch(/separate Apple ID/);
    expect(note).toContain("brew install steipete/tap/imsg");
    const link = /https:\/\/github\.com\/shuaiyuan17\/tomo\/blob\/main\/(docs\/imessage-setup\.md)/.exec(note);
    expect(link).not.toBeNull();
    const guide = join(import.meta.dirname, "..", link![1]);
    expect(existsSync(guide)).toBe(true);
    // The guide covers what the wizard leaves to it.
    const text = readFileSync(guide, "utf8");
    for (const topic of ["own Apple ID", "Start new conversations from", "You can be reached", "Group chats mostly don't work", "Full Disk Access", "Automation", "macOS 14"]) {
      expect(text).toContain(topic);
    }
  });

  it("drops iMessage off macOS and requires at least one channel", async () => {
    const { port, logs } = scripted({ multiselect: [["imessage"], ["telegram"]], password: [TOKEN], text: ["42"] });
    const result = await runChannelSetup(port, { isMac: false, probeImsg: async () => true });
    expect(result?.channels).toEqual(["telegram"]);
    expect(logs.some((l) => l.includes("needs macOS"))).toBe(true);
  });

  it("after Telegram rejects the token: paste another, or skip Telegram for now", async () => {
    const rejectFirst = async (t: string) => (t === "1:bad" ? { kind: "rejected" as const } : { kind: "unreachable" as const, detail: "offline" });
    // Retry: the next token is kept.
    const retry = scripted({ multiselect: [["telegram"]], password: ["1:bad", TOKEN], select: ["retry"], text: ["42"] });
    expect(await runChannelSetup(retry.port, { isMac: true, probeImsg: async () => true, checkTelegramToken: rejectFirst }))
      .toEqual({ channels: ["telegram"], telegramToken: TOKEN, telegramUserId: "42" });
    // Skip with iMessage also picked: iMessage goes on, no Telegram questions.
    const withImsg = scripted({ multiselect: [["telegram", "imessage"]], password: ["1:bad"], select: ["skip"], text: ["+1 (555) 555-0123"] });
    expect(await runChannelSetup(withImsg.port, { isMac: true, probeImsg: async () => true, checkTelegramToken: rejectFirst }))
      .toEqual({ channels: ["imessage"], imessageHandles: ["+15555550123"] });
    // Skip with only Telegram: web only, and it says what that can't do.
    const only = scripted({ multiselect: [["telegram"]], password: ["1:bad"], select: ["skip"] });
    expect(await runChannelSetup(only.port, { isMac: true, probeImsg: async () => true, checkTelegramToken: rejectFirst }))
      .toEqual({ channels: [] });
    expect(only.logs.some((l) => l.includes("Reminders, scheduled tasks and notices need Telegram or iMessage"))).toBe(true);
    // Cancelling the choice cancels setup.
    const cancel = scripted({ multiselect: [["telegram"]], password: ["1:bad"], select: [CANCEL] });
    expect(await runChannelSetup(cancel.port, { isMac: true, probeImsg: async () => true, checkTelegramToken: rejectFirst })).toBeNull();
  });

  it("can start with just the web UI: no chat channel, nothing more asked", async () => {
    const { port, logs } = scripted({ multiselect: [["web"]] });
    expect(await runChannelSetup(port, { isMac: true, probeImsg: async () => true })).toEqual({ channels: [] });
    // What web only cannot do is said up front.
    expect(logs.some((l) => l.includes("Reminders, scheduled tasks and notices need Telegram or iMessage"))).toBe(true);
    // Web picked next to a chat channel changes nothing.
    const both = scripted({ multiselect: [["web", "telegram"]], password: [TOKEN], text: ["42"] });
    expect((await runChannelSetup(both.port, { isMac: true, probeImsg: async () => true }))?.channels).toEqual(["telegram"]);
  });

  it("web only turns a disabled web UI back on, and keeps the rest", () => {
    const { config: fresh } = buildInitConfig({ userName: "Alex", channels: [], model: "m" });
    expect(fresh.channels).toEqual({});
    const { config, replaced } = mergeInitConfig({ web: { enabled: false, port: 9999 }, channels: { telegram: { token: TOKEN } } }, fresh, []);
    expect(config.web).toEqual({ enabled: true, port: 9999 });
    expect(config.channels).toEqual({ telegram: { token: TOKEN } });
    expect(replaced).toContain("web");
    expect(mergeInitConfig({ web: { enabled: false } }, fresh, ["telegram"]).config.web).toEqual({ enabled: false });
  });

  describe("checks on the spot", () => {
    const okToken = async () => ({ kind: "ok" as const, username: "tomo_bot", id: 9 });

    it("re-asks a token Telegram rejects, and names the bot it accepts", async () => {
      const check = vi.fn(async (t: string) => (t === TOKEN ? okToken() : { kind: "rejected" as const }));
      const { port, logs } = scripted({ multiselect: [["telegram"]], password: ["999:revoked", TOKEN], select: ["retry"], confirm: [false], text: ["42"] });
      const result = await runChannelSetup(port, { isMac: true, probeImsg: async () => true, checkTelegramToken: check, telegramSenders: async () => ({ kind: "ok", senders: [] }) });
      expect(result).toMatchObject({ telegramToken: TOKEN, telegramUserId: "42" });
      expect(check).toHaveBeenCalledTimes(2);
      expect(logs.some((l) => l.startsWith("warn:") && l.includes("Telegram doesn't accept this token"))).toBe(true);
      expect(logs).toContain("success: Connected to your bot @tomo_bot");
    });

    it("keeps the token when Telegram can't be reached, and asks for the ID by hand", async () => {
      const { port, logs } = scripted({ multiselect: [["telegram"]], password: [TOKEN], text: ["42"] });
      const result = await runChannelSetup(port, { isMac: true, probeImsg: async () => true,
        checkTelegramToken: async () => ({ kind: "unreachable", detail: "network error" }), telegramSenders: async () => { throw new Error("not called"); } });
      expect(result).toMatchObject({ telegramToken: TOKEN, telegramUserId: "42" });
      expect(logs.some((l) => l.includes("Couldn't reach Telegram"))).toBe(true);
    });

    it("fills in the owner's ID from the message they send the bot", async () => {
      const senders = vi.fn()
        .mockResolvedValueOnce({ kind: "ok", senders: [] })
        .mockResolvedValueOnce({ kind: "ok", senders: [{ id: "123456789", name: "Sam (@sam)" }] });
      // Yes, find it; not there yet: try again; yes, that's me.
      const { port, asked } = scripted({ multiselect: [["telegram"]], password: [TOKEN], confirm: [true, true, true] });
      const result = await runChannelSetup(port, { isMac: true, probeImsg: async () => true, checkTelegramToken: okToken, telegramSenders: senders, makeCode: () => "482913" });
      expect(result).toMatchObject({ telegramUserId: "123456789" });
      // The owner proves it is them with a one-time code.
      expect(senders).toHaveBeenCalledWith(TOKEN, "482913");
      expect(asked.some((q) => q.includes("Send @tomo_bot this code: 482913"))).toBe(true);
      expect(asked.some((q) => q.includes("Is this you: Sam (@sam), user ID 123456789?"))).toBe(true);
      expect(asked.some((q) => q.startsWith("text:"))).toBe(false);
    });

    it("falls back to typing the ID when another program reads the bot", async () => {
      const { port, logs } = scripted({ multiselect: [["telegram"]], password: [TOKEN], confirm: [true], text: ["42"] });
      const result = await runChannelSetup(port, { isMac: true, probeImsg: async () => true, checkTelegramToken: okToken, telegramSenders: async () => ({ kind: "busy" }) });
      expect(result?.telegramUserId).toBe("42");
      expect(logs.some((l) => l.includes("Another program is reading this bot's messages"))).toBe(true);
    });

    it("tries reading the Messages database once and says who needs Full Disk Access", async () => {
      const denied = scripted({ multiselect: [["imessage"]], text: ["me@example.com"] });
      await runChannelSetup(denied.port, { isMac: true, probeImsg: async () => true, chatDbReadError: () => "no-access", terminalApp: "iTerm" });
      expect(denied.logs.some((l) => l.startsWith("warn:") && l.includes("Give iTerm Full Disk Access"))).toBe(true);
      const fine = scripted({ multiselect: [["imessage"]], text: ["me@example.com"] });
      await runChannelSetup(fine.port, { isMac: true, probeImsg: async () => true, chatDbReadError: () => null });
      expect(fine.logs).toContain("success: This terminal can read the Messages database.");
    });
  });

  it("returns null when cancelled", async () => {
    expect(await runChannelSetup(scripted({ multiselect: [CANCEL] }).port, { isMac: true, probeImsg: async () => true })).toBeNull();
    expect(await runChannelSetup(scripted({ multiselect: [["imessage"]], text: [CANCEL] }).port, { isMac: true, probeImsg: async () => true })).toBeNull();
    // At the token, finding the owner's ID, and typing it.
    expect(await runChannelSetup(scripted({ multiselect: [["telegram"]], password: [CANCEL] }).port, { isMac: true, probeImsg: async () => true })).toBeNull();
    const okToken = async () => ({ kind: "ok" as const, username: "tomo_bot", id: 9 });
    expect(await runChannelSetup(scripted({ multiselect: [["telegram"]], password: [TOKEN], confirm: [CANCEL] }).port,
      { isMac: true, probeImsg: async () => true, checkTelegramToken: okToken, telegramSenders: async () => ({ kind: "ok", senders: [] }) })).toBeNull();
    expect(await runChannelSetup(scripted({ multiselect: [["telegram"]], password: [TOKEN], text: [CANCEL] }).port, { isMac: true, probeImsg: async () => true })).toBeNull();
  });

  it("says when this Mac has no Messages history yet", async () => {
    const { port, logs } = scripted({ multiselect: [["imessage"]], text: ["me@example.com"] });
    await runChannelSetup(port, { isMac: true, probeImsg: async () => true, chatDbReadError: () => "missing" });
    expect(logs).toContain("warn: There is no Messages history on this Mac yet. Open Messages, sign in to iMessage, and send or receive one message.");
  });
});

describe("checkClaudeRuntime (no separately installed `claude` needed)", () => {
  const exe = () => "/bundled/claude";
  it("uses the bundled binary and reports a login", async () => {
    await expect(checkClaudeRuntime({ resolveExecutable: exe, version: async (p) => `2.1.299 (${p})`, verifyLogin: async () => {}, env: {} }))
      .resolves.toEqual({ kind: "ok", version: "2.1.299 (/bundled/claude)", auth: "logged-in" });
  });
  it("skips the login check when an API key will be used", async () => {
    await expect(checkClaudeRuntime({ resolveExecutable: exe, version: async () => "v", verifyLogin: async () => { throw new Error("Not logged in"); }, env: { ANTHROPIC_API_KEY: "sk-test" } }))
      .resolves.toEqual({ kind: "ok", version: "v", auth: "api-key", keySource: "environment" });
  });
  it("counts an API key saved in config.json (`tomo init --force` must not call that not logged in)", async () => {
    const noLogin = { resolveExecutable: exe, version: async () => "v", verifyLogin: async () => { throw new Error("Not logged in"); }, env: {} };
    await expect(checkClaudeRuntime({ ...noLogin, savedAuth: { method: "api-key", apiKey: "sk-ant-saved" } }))
      .resolves.toEqual({ kind: "ok", version: "v", auth: "api-key", keySource: "config" });
    // A key alone means api-key too (as the daemon reads it).
    await expect(checkClaudeRuntime({ ...noLogin, savedAuth: { apiKey: "sk-ant-saved" } }))
      .resolves.toMatchObject({ auth: "api-key", keySource: "config" });
    // Subscription chosen: the login is what counts, the stored key is not used.
    await expect(checkClaudeRuntime({ ...noLogin, savedAuth: { method: "subscription", apiKey: "sk-ant-saved" } }))
      .resolves.toEqual({ kind: "not-logged-in", version: "v" });
    // The shell's key wins, as for the daemon.
    await expect(checkClaudeRuntime({ ...noLogin, env: { ANTHROPIC_API_KEY: "sk-env" }, savedAuth: { apiKey: "sk-ant-saved" } }))
      .resolves.toMatchObject({ keySource: "environment" });
  });
  it("reports not-logged-in (not fatal) and missing (fatal)", async () => {
    await expect(checkClaudeRuntime({ resolveExecutable: exe, version: async () => "v", verifyLogin: async () => { throw new Error("Not logged in"); }, env: {} }))
      .resolves.toEqual({ kind: "not-logged-in", version: "v" });
    await expect(checkClaudeRuntime({ resolveExecutable: exe, version: async () => { throw new Error("ENOENT"); }, env: {} }))
      .resolves.toMatchObject({ kind: "missing" });
  });
  it("does not take a failure it cannot read for a missing login", async () => {
    await expect(checkClaudeRuntime({ resolveExecutable: exe, version: async () => "v", verifyLogin: async () => { throw new Error("Failed to authenticate. API Error: 401"); }, env: {} }))
      .resolves.toEqual({ kind: "refused", version: "v", detail: "Failed to authenticate. API Error: 401" });
  });

  describe("with subscription profiles", () => {
    const savedAuth = { method: "subscription", profiles: [{ name: "one", configDir: "/profiles/one" }, { name: "two", configDir: "/profiles/two" }] };
    /** Each account's login check: undefined passes. */
    const check = (one: string | undefined, two: string | undefined, checked: string[] = []) => checkClaudeRuntime({
      resolveExecutable: exe, version: async () => "v", env: {}, savedAuth,
      verifyLogin: async (env) => {
        const dir = env?.CLAUDE_CONFIG_DIR ?? "the default login";
        checked.push(dir);
        const failure = dir === "/profiles/one" ? one : dir === "/profiles/two" ? two : "Not logged in";
        if (failure) throw new Error(failure);
      },
    });

    it("checks each account's own login, and one that works is enough", async () => {
      const checked: string[] = [];
      await expect(check("Not logged in", undefined, checked)).resolves.toMatchObject({ kind: "ok" });
      expect(checked).toEqual(["/profiles/one", "/profiles/two"]);
    });
    it("is not logged in only when none of them is", async () => {
      await expect(check("Not logged in", "Not logged in")).resolves.toMatchObject({ kind: "not-logged-in" });
      await expect(check("Not logged in", "You've hit your weekly limit")).resolves.toMatchObject({ kind: "unverified", reason: "rate-limited" });
      await expect(check("You've hit your weekly limit", "Not logged in")).resolves.toMatchObject({ kind: "unverified", reason: "rate-limited" });
      await expect(check("401 expired", "Not logged in")).resolves.toMatchObject({ kind: "refused" });
    });
    it("asks no further account when the service cannot be reached", async () => {
      const checked: string[] = [];
      await expect(check("fetch failed", undefined, checked)).resolves.toMatchObject({ kind: "unverified", reason: "network" });
      expect(checked).toEqual(["/profiles/one"]);
    });
    it("a profile list it cannot read is not a missing login", async () => {
      await expect(checkClaudeRuntime({
        resolveExecutable: exe, version: async () => "v", env: {}, savedAuth: { method: "subscription", profiles: "broken" },
        verifyLogin: async () => { throw new Error("Not logged in"); },
      })).resolves.toMatchObject({ kind: "refused", detail: expect.stringContaining("auth.profiles") });
    });
  });
});

describe("imsg outside the LaunchAgent's PATH", () => {
  const files = (...paths: string[]) => (p: string) => paths.includes(p);
  it("gives the shell's imsg when the LaunchAgent would find none, or another one", () => {
    expect(imsgPathForLaunchd("/Users/alex/.local/bin:/usr/bin", files("/Users/alex/.local/bin/imsg"))).toBe("/Users/alex/.local/bin/imsg");
    expect(imsgPathForLaunchd("/Users/alex/.local/bin:/opt/homebrew/bin", files("/Users/alex/.local/bin/imsg", "/opt/homebrew/bin/imsg"))).toBe("/Users/alex/.local/bin/imsg");
  });
  it("nothing to save when both find the same file, or the shell finds none; relative PATH entries are skipped", () => {
    expect(imsgPathForLaunchd("/opt/homebrew/bin:/usr/bin", files("/opt/homebrew/bin/imsg"))).toBeUndefined();
    expect(imsgPathForLaunchd("/usr/bin", files())).toBeUndefined();
    expect(findOnPath("imsg", "bin:/x", files("bin/imsg", "/x/imsg"))).toBe("/x/imsg");
    // The shell runs ./bin/imsg (relative to where init runs): that one is saved.
    expect(imsgPathForLaunchd("./bin:/opt/homebrew/bin", files("/Users/alex/proj/bin/imsg", "/opt/homebrew/bin/imsg"), "/Users/alex/proj")).toBe("/Users/alex/proj/bin/imsg");
    expect(imsgPathForLaunchd(":/opt/homebrew/bin", files("/Users/alex/proj/imsg"), "/Users/alex/proj")).toBe("/Users/alex/proj/imsg");
  });
  it("init writes it as channels.imessage.cliPath, and says so", async () => {
    const { port, logs } = scripted({ multiselect: [["imessage"]], text: ["+1 (555) 555-0123"] });
    const result = await runChannelSetup(port, { isMac: true, probeImsg: async () => true, locateImsg: () => "/Users/alex/.local/bin/imsg" });
    expect(result?.imsgCliPath).toBe("/Users/alex/.local/bin/imsg");
    expect(logs.some((l) => l.includes("/Users/alex/.local/bin/imsg"))).toBe(true);
    const { config } = buildInitConfig({ userName: "Alex", channels: ["imessage"], imessageHandles: [], imsgCliPath: result?.imsgCliPath, model: "m" });
    expect((config.channels as Record<string, unknown>).imessage).toEqual({ provider: "imsg", cliPath: "/Users/alex/.local/bin/imsg" });
    // imsg not running: nothing located, nothing written.
    const missing = scripted({ multiselect: [["imessage"]], text: ["+1 (555) 555-0123"] });
    const none = await runChannelSetup(missing.port, { isMac: true, probeImsg: async () => false, locateImsg: () => "/x/imsg" });
    expect(none?.imsgCliPath).toBeUndefined();
  });
});

describe("askClaudeAuth: not logged in to Claude", () => {
  it("can take a pasted API key; a blank one goes back to the choice", async () => {
    const { port, logs, asked } = scripted({ select: ["api-key", "api-key"], password: ["", "  sk-ant-pasted  "] });
    expect(await askClaudeAuth(port)).toEqual({ kind: "api-key", apiKey: "sk-ant-pasted" });
    expect(asked.filter((a) => a.startsWith("password:"))).toHaveLength(2);
    // The key is never echoed.
    expect(logs.join("\n")).not.toContain("sk-ant-pasted");
  });
  it("browser login, skip, and Ctrl-C (cancel, not a choice)", async () => {
    expect(await askClaudeAuth(scripted({ select: ["browser"] }).port)).toEqual({ kind: "browser" });
    expect(await askClaudeAuth(scripted({ select: ["skip"] }).port)).toEqual({ kind: "skip" });
    expect(await askClaudeAuth(scripted({ select: [CANCEL] }).port)).toBeNull();
    expect(await askClaudeAuth(scripted({ select: ["api-key"], password: [CANCEL] }).port)).toBeNull();
  });
});

describe("tomo init: Ctrl-C at a yes/no question cancels setup", () => {
  it("no prompt in the CLI reads a cancel as No", async () => {
    const { readdirSync, readFileSync } = await import("node:fs");
    const dir = join(import.meta.dirname, "..", "src", "cli");
    const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
    const offenders = files.filter((f) => /!\s*(p|prompts)\.isCancel\(/.test(readFileSync(join(dir, f), "utf8")));
    expect(offenders).toEqual([]);
  });
});

describe("precreateOwnerSessionUnlessAdoptable", () => {
  let d: { dir: string; sessions: string; sdk: string };
  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), "tomo-init-owner-"));
    d = { dir, sessions: join(dir, "sessions"), sdk: join(dir, "sdk") };
  });
  afterEach(() => rmSync(d.dir, { recursive: true, force: true }));
  const owner = { name: "alex", telegram: ["123456789"], imessage: [] as string[] };

  it("creates the owner's dm: entry once, with no SDK session yet", () => {
    expect(precreateOwnerSessionUnlessAdoptable(owner, d.sessions, d.sdk)).toBe("created");
    expect(precreateOwnerSessionUnlessAdoptable(owner, d.sessions, d.sdk)).toBe("exists");
    const store = new SessionStore(d.sessions, 20, d.sdk);
    expect(store.listAllSessions().map((e) => [e.channelKey, e.sdkSessionId])).toEqual([["dm:alex", ""]]);
  });

  it("does NOT pre-create when the owner has a legacy per-channel session with history (it would block the adoption)", () => {
    const store = new SessionStore(d.sessions, 20, d.sdk);
    store.setSdkSessionId("telegram:123456789", "sdk-legacy");
    expect(precreateOwnerSessionUnlessAdoptable(owner, d.sessions, d.sdk)).toBe("deferred-to-adoption");
    expect(new SessionStore(d.sessions, 20, d.sdk).getEntry("dm:alex")).toBeUndefined();
  });
});

describe("tomo init --force merges onto the existing config", () => {
  const EXISTING = {
    auth: { method: "api-key", apiKey: "sk-test-existing" },
    sessionModelOverrides: { "dm:alex": "claude-opus-5-5[1m]" },
    // A key Tomo does not read (a retired LiteLLM gateway's) is carried over like any other.
    litellm: { baseUrl: "http://localhost:4000" },
    web: { port: 9999 },
    groupSecret: "tomo-existing",
    plugins: ["./p"],
    owner: { name: "alex", displayName: "Alex", telegram: ["111"], imessage: ["+15555550123"] },
    channels: {
      telegram: { token: "old-token", allowlist: ["-100555"], passiveGroups: ["-100555"] },
      imessage: { provider: "imsg", cliPath: "/opt/homebrew/bin/imsg", allowlist: ["any;+;chat1"] },
    },
    model: "claude-sonnet-5[1m]",
  };

  it("replaces only what init re-asked; keeps every other field, and the unpicked channel's owner handles", () => {
    const { config: fresh } = buildInitConfig({
      ownerName: "alex", userName: "Alex", channels: ["telegram"], telegramToken: TOKEN, telegramUserId: "222", model: "claude-opus-5-5[1m]",
    });
    const { config, kept, replaced } = mergeInitConfig(structuredClone(EXISTING), fresh, ["telegram"]);
    expect(config).toEqual({
      ...EXISTING,
      owner: { name: "alex", displayName: "Alex", telegram: ["222"], imessage: ["+15555550123"] },
      channels: { ...EXISTING.channels, telegram: { ...EXISTING.channels.telegram, token: TOKEN } },
      model: "claude-opus-5-5[1m]",
    });
    expect(replaced.sort()).toEqual(["channels", "model", "owner"]);
    expect(kept.sort()).toEqual(["auth", "groupSecret", "litellm", "plugins", "sessionModelOverrides", "web"]);
  });

  it("a legacy owner (from identities) keeps its Telegram id when --force picks iMessage only", () => {
    const existing = {
      channels: { telegram: { token: "old-token" } },
      identities: [{ name: "alex", channels: { telegram: "123456789" }, replyPolicy: "last-active" }],
    };
    const { config: fresh } = buildInitConfig({
      ownerName: "alex", userName: "Alex", channels: ["imessage"], imessageHandles: ["+15555550123"], model: "m",
    });
    const { config } = mergeInitConfig(structuredClone(existing), fresh, ["imessage"]);
    expect(config.owner).toEqual({ name: "alex", displayName: "Alex", telegram: ["123456789"], imessage: ["+15555550123"] });
    expect(config.identities).toEqual(existing.identities);
    expect(resolveOwner({ owner: config.owner, identities: [] }).owner?.telegram).toEqual(["123456789"]);
  });

  it("an owner adopted from the allowlist (pre-identity install) keeps its Telegram id too", () => {
    const existing = { channels: { telegram: { token: "t", allowlist: ["123456789"] } } };
    const { config: fresh } = buildInitConfig({
      ownerName: "owner", userName: "", channels: ["imessage"], imessageHandles: ["+15555550123"], model: "m",
    });
    expect(mergeInitConfig(structuredClone(existing), fresh, ["imessage"]).config.owner)
      .toEqual({ name: "owner", telegram: ["123456789"], imessage: ["+15555550123"] });
  });

  it("writes the merged keys in the order a save keeps them, and channels over something that is not an object", () => {
    const existing = { model: "old", channels: "odd", owner: { name: "alex", note: 1, imessage: ["+15555550123"], displayName: "A" }, web: { enabled: false } };
    const fresh = { owner: { name: "alex", telegram: ["9"], imessage: [] }, channels: { telegram: { token: TOKEN } }, city: "Oslo", auth: { method: "oauth" } };
    const merged = mergeInitConfig(structuredClone(existing), fresh, ["telegram"]);
    expect(JSON.stringify(merged)).toBe(JSON.stringify({
      config: { model: "old", channels: { telegram: { token: TOKEN } }, owner: { name: "alex", note: 1, imessage: ["+15555550123"], displayName: "A", telegram: ["9"] }, web: { enabled: false }, city: "Oslo", auth: { method: "oauth" } },
      kept: ["model", "web"], replaced: ["owner", "channels", "city", "auth"],
    }));
  });

  it("leaves channels alone when the fresh config names none", () => {
    const existing = { channels: { telegram: { token: "t" } }, owner: { name: "alex" } };
    const merged = mergeInitConfig(structuredClone(existing), { owner: { name: "alex", telegram: [], imessage: [] }, model: "m" }, []);
    expect(JSON.stringify(merged)).toBe(JSON.stringify({
      config: { channels: { telegram: { token: "t" } }, owner: { name: "alex", telegram: [], imessage: [] }, model: "m" },
      kept: ["channels"], replaced: ["owner", "model"],
    }));
  });

  it("a fresh install is written as built", () => {
    const { config: fresh } = buildInitConfig({ userName: "Alex", channels: ["telegram"], telegramToken: TOKEN, telegramUserId: "1", model: "m" });
    expect(mergeInitConfig(undefined, fresh, ["telegram"]).config).toEqual(fresh);
  });
});

describe("decideOwnerName", () => {
  it("keeps the existing owner name unless the user explicitly picks the new one", async () => {
    const pick = (answer: string | symbol) => ({
      ...scripted({}).port,
      select: async () => answer,
    });
    expect(await decideOwnerName(pick("keep"), "alex", "sam")).toBe("alex");
    expect(await decideOwnerName(pick("new"), "alex", "sam")).toBe("sam");
    expect(await decideOwnerName(pick(CANCEL), "alex", "sam")).toBeNull();
    // Same name (any case), or no previous owner: no question.
    expect(await decideOwnerName(scripted({}).port, "Alex", "alex")).toBe("Alex");
    expect(await decideOwnerName(scripted({}).port, undefined, "sam")).toBe("sam");
  });
});

describe("API key from the environment", () => {
  it("offers to save an API key that is only in the environment (launchd won't see it)", () => {
    const apiKeyRuntime = { kind: "ok", version: "v", auth: "api-key", keySource: "environment" } as const;
    expect(envApiKeyNeedingSave(apiKeyRuntime, { ANTHROPIC_API_KEY: " sk-env " }, undefined)).toBe("sk-env");
    expect(envApiKeyNeedingSave(apiKeyRuntime, { ANTHROPIC_API_KEY: "sk-env" }, { auth: { method: "subscription" } })).toBe("sk-env");
    // Already saved, or not using a key: nothing to offer.
    expect(envApiKeyNeedingSave(apiKeyRuntime, { ANTHROPIC_API_KEY: "sk-env" }, { auth: { method: "api-key", apiKey: "sk-saved" } })).toBeUndefined();
    expect(envApiKeyNeedingSave({ kind: "ok", version: "v", auth: "logged-in" }, {}, undefined)).toBeUndefined();
  });

  it("writes an environment API key to auth only when asked to", () => {
    const withKey = buildInitConfig({ userName: "a", channels: ["telegram"], telegramToken: TOKEN, telegramUserId: "1", model: "m", auth: { method: "api-key", apiKey: "sk-test" } });
    expect(withKey.config.auth).toEqual({ method: "api-key", apiKey: "sk-test" });
    expect(buildInitConfig({ userName: "a", channels: ["telegram"], telegramToken: TOKEN, telegramUserId: "1", model: "m" }).config).not.toHaveProperty("auth");
  });
});

describe("login check failures that are not about the login", () => {
  it.each([
    [Object.assign(new Error("Claude login verification failed"), { timedOut: true }), "timeout"],
    [new Error("Claude login verification failed: API Error: 429 rate_limit_error"), "rate-limited"],
    [new Error("Claude login verification failed: 529 Overloaded"), "rate-limited"],
    [new Error("Claude login verification failed: getaddrinfo ENOTFOUND api.anthropic.com"), "network"],
    [new Error("Claude login verification failed: Invalid API key · Please run /login"), undefined],
  ])("%s → %s", (err, expected) => {
    expect(classifyVerifyFailure(err)).toBe(expected);
  });

  it("reports unverified (retry), not not-logged-in, for a rate limit", async () => {
    await expect(checkClaudeRuntime({
      resolveExecutable: () => "/bundled/claude", version: async () => "v", env: {},
      verifyLogin: async () => { throw new Error("Claude login verification failed: rate limit exceeded"); },
    })).resolves.toMatchObject({ kind: "unverified", reason: "rate-limited" });
  });
});
