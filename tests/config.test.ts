import { describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DEFAULT_MODEL } from "../src/models.js";
import { DEFAULT_SUBSESSIONS } from "../src/config/subsessions.js";
import { DEFAULT_TODOS } from "../src/todos/limits.js";
import { voiceReplyAllowed, voiceReplyAlone } from "../src/voice/reply.js";
import { configLoader, type ConfigModule } from "./helpers/config-loader.js";

// Every load gets a scratch HOME and a cleared ambient env (see the helper),
// so these tests never read the developer's real ~/.tomo/config.json.
const { load, home: currentHome } = configLoader("tomo-config-");

async function loadWorkspacePaths(workspaceDir: string): Promise<{
  workspaceDir: string;
  sdkSessionsDir: string;
}> {
  const { config } = await load(undefined, { TOMO_WORKSPACE: workspaceDir });
  return {
    workspaceDir: config.workspaceDir,
    sdkSessionsDir: config.sdkSessionsDir,
  };
}

describe("config", () => {
  it("falls back to defaults on non-numeric numeric env vars and reports them", async () => {
    const { config, configIssues, assertConfigValid } = await load(undefined, {
      HISTORY_LIMIT: "abc",
      IMESSAGE_INBOUND_SETTLE_MS: "",
    });
    expect(config.historyLimit).toBe(20);
    expect(config.imessageInboundSettleMs).toBe(1500);

    // No silent fallback: each bad value is reported and the daemon refuses to
    // start. An empty env var counts as unset, not invalid.
    expect(configIssues.join("\n")).toContain("HISTORY_LIMIT");
    expect(configIssues.join("\n")).not.toContain("IMESSAGE_INBOUND_SETTLE_MS");
    expect(() => assertConfigValid()).toThrow(/HISTORY_LIMIT/);
  });

  it.each<[title: string, name: string, value: string, read: (c: ConfigModule["config"]) => number, expected: number]>([
    ["parses a valid numeric env var", "HISTORY_LIMIT", "5", (c) => c.historyLimit, 5],
    ["clamps continuity intervals to at least one minute", "TOMO_CONTINUITY_INTERVAL_MINUTES", "0.001", (c) => c.continuityIntervalMs, 60_000],
    ["parses fractional continuity intervals above the minimum", "TOMO_CONTINUITY_INTERVAL_MINUTES", "2.5", (c) => c.continuityIntervalMs, 150_000],
    ["parses live session timeout from the environment", "TOMO_LIVE_SESSION_TIMEOUT_MS", "2500", (c) => c.liveSessionTimeoutMs, 2500],
    ["falls back to the default live session timeout for invalid values", "TOMO_LIVE_SESSION_TIMEOUT_MS", "0", (c) => c.liveSessionTimeoutMs, 10 * 60 * 1000],
  ])("%s", async (_title, name, value, read, expected) => {
    expect(read((await load(undefined, { [name]: value })).config)).toBe(expected);
  });

  it("derives SDK session storage from TOMO_WORKSPACE", async () => {
    await expect(loadWorkspacePaths("/srv/custom-tomo.workspace")).resolves.toEqual({
      workspaceDir: "/srv/custom-tomo.workspace",
      sdkSessionsDir: expect.stringMatching(/\/\.claude\/projects\/-srv-custom-tomo-workspace$/),
    });
  });

  it("normalizes a relative TOMO_WORKSPACE once for every consumer", async () => {
    await expect(loadWorkspacePaths("relative-workspace/")).resolves.toEqual({
      workspaceDir: expect.stringMatching(/\/relative-workspace$/),
      sdkSessionsDir: expect.stringMatching(/\/\.claude\/projects\/.*-relative-workspace$/),
    });
  });

  // The inbound file notice is a single `[…]` line by construction. Sender
  // input earns that by sanitisation; the saved path earns it here, because
  // the path is built from workspaceDir and TOMO_WORKSPACE is a free-form
  // string. Rejecting at load beats neutralising in the notice: neutralising
  // would print a full-width bracket in a path the agent is being invited to
  // open, which is a worse failure than refusing to start.
  async function loadWorkspaceIssues(workspaceDir: string): Promise<string[]> {
    return [...(await load(undefined, { TOMO_WORKSPACE: workspaceDir })).configIssues];
  }

  it("rejects a TOMO_WORKSPACE containing a newline or other control character", async () => {
    const issues = await loadWorkspaceIssues("/tmp/work\nspace");
    expect(issues.join("\n")).toContain("workspaceDir (TOMO_WORKSPACE)");
    expect(issues.join("\n")).toContain("control characters");

    const { assertConfigValid } = await load(undefined, { TOMO_WORKSPACE: "/tmp/work\nspace" });
    expect(() => assertConfigValid()).toThrow(/TOMO_WORKSPACE/);
  });

  it("rejects a TOMO_WORKSPACE containing a marker bracket", async () => {
    const issues = await loadWorkspaceIssues("/tmp/my [work]/tomo");
    expect(issues.join("\n")).toContain("workspaceDir (TOMO_WORKSPACE)");
    expect(issues.join("\n")).toContain("'[' or ']'");
  });

  it("accepts an ordinary TOMO_WORKSPACE with spaces and unicode", async () => {
    await expect(loadWorkspaceIssues("/tmp/my workspace/tomo–ws")).resolves.toEqual([]);
  });
});

describe("config file validation", () => {
  it("parses a valid config file with no issues", async () => {
    const { config, configIssues, assertConfigValid } = await load({
      model: "claude-sonnet-5",
      steering: "false",
      channels: {
        telegram: { token: "tg-token", allowlist: [12345, "-100999"] },
      },
      identities: [{ name: "Alice", channels: { telegram: "12345" } }],
      lcm: { nudgeAtPct: 85 },
      groupSecret: "open-sesame",
    });

    expect(configIssues).toEqual([]);
    expect(() => assertConfigValid()).not.toThrow();
    expect(config.model).toBe("claude-sonnet-5");
    expect(config.steering).toBe(false);
    expect(config.telegramToken).toBe("tg-token");
    // Chat ids written as JSON numbers are normalized to strings.
    expect(config.channelAllowlists).toEqual({ telegram: ["12345", "-100999"] });
    // A single legacy identity is read as the owner.
    expect(config.owner).toEqual({ name: "Alice", telegram: ["12345"], imessage: [] });
    expect(config.ownerSource).toBe("identity");
    expect(config.ownerNotices).toEqual([]);
    expect(config.lcm).toMatchObject({ nudgeAtPct: 85, nudgeResetPct: 60 });
    expect(config.groupSecret).toBe("open-sesame");
  });

  // saveInboundFiles gates the path-only any-MIME store. Older configs lack the
  // key, so it must not quietly re-enable storage for an install that already
  // said no.
  it.each([
    ["defaults saveInboundFiles to saveInboundImages (on) when unspecified", {}, [true, true]],
    ["defaults saveInboundFiles to saveInboundImages (off) when unspecified", { saveInboundImages: false }, [false, false]],
    ["lets saveInboundFiles be set independently of saveInboundImages", { saveInboundImages: false, saveInboundFiles: true }, [false, true]],
  ])("%s", async (_title, file, expected) => {
    const { config } = await load(file);
    expect([config.saveInboundImages, config.saveInboundFiles]).toEqual(expected);
  });

  it("notifies the owner of suppressed errors by default, and can be turned off", async () => {
    const on = await load({});
    expect(on.config.notifyOwnerOnSuppressedErrors).toBe(true);
    expect(on.configIssues).toEqual([]);

    const off = await load({ notifyOwnerOnSuppressedErrors: false });
    expect(off.config.notifyOwnerOnSuppressedErrors).toBe(false);
    expect(off.configIssues).toEqual([]);
  });

  // maxTurns / subsessions.maxTurns / TOMO_MAX_TURNS cap nothing.
  // An old config that sets them must still start (no configIssues, whatever
  // the value), and the daemon warns once that they are ignored.
  it.each([
    ["the old defaults", { maxTurns: 50, subsessions: { maxTurns: 200 } }, {}, ["maxTurns", "subsessions.maxTurns"]],
    ["maxTurns 0 (the old 'no limit')", { maxTurns: 0 }, {}, ["maxTurns"]],
    ["values the old schema refused", { maxTurns: "plenty", subsessions: { maxTurns: -5 } }, {}, ["maxTurns", "subsessions.maxTurns"]],
    ["the env override", undefined, { TOMO_MAX_TURNS: "75" }, ["TOMO_MAX_TURNS"]],
  ] as const)("accepts and ignores %s, with one warning", async (_label, file, env, keys) => {
    const loaded = await load(file as never, env as never);
    expect(loaded.configIssues).toEqual([]);
    expect(() => loaded.assertConfigValid()).not.toThrow();
    expect(loaded.config).not.toHaveProperty("maxTurns");
    expect(loaded.config.subsessions).not.toHaveProperty("maxTurns");
    expect(loaded.retiredConfigKeys).toEqual(keys);
    expect(loaded.retiredConfigNotice()).toMatch(/^maxTurns is no longer used; turns are not capped/);
  });

  // There is no LiteLLM gateway. A config or environment that still sets
  // it must start, whatever the block holds, with one warning; nothing of it
  // reaches the loaded config.
  const GATEWAY_NOTICE = "LiteLLM gateway support was removed; these settings are ignored and model calls go directly to Anthropic";
  it.each([
    ["a full litellm block", { litellm: { mode: "chatgpt-subscription", baseUrl: "http://127.0.0.1:4000", apiKey: "sk-gw" } }, {}, ["litellm"]],
    ["a litellm block the old schema refused", { litellm: { baseUrl: 42, apiKey: { oops: true } } }, {}, ["litellm"]],
    ["a litellm value that is not an object", { litellm: "http://127.0.0.1:4000" }, {}, ["litellm"]],
    ["the env overrides", undefined, { TOMO_LITELLM_BASE_URL: "http://127.0.0.1:4000", TOMO_LITELLM_API_KEY: "sk-gw", TOMO_LITELLM_MODE: "chatgpt" },
      ["TOMO_LITELLM_BASE_URL", "TOMO_LITELLM_API_KEY", "TOMO_LITELLM_MODE"]],
    ["both", { litellm: { baseUrl: "http://127.0.0.1:4000" } }, { TOMO_LITELLM_BASE_URL: "http://127.0.0.1:4001" }, ["litellm", "TOMO_LITELLM_BASE_URL"]],
  ] as const)("accepts and ignores the removed LiteLLM gateway (%s), with one warning", async (_label, file, env, keys) => {
    const loaded = await load(file as never, env as never);
    expect(loaded.configIssues).toEqual([]);
    expect(() => loaded.assertConfigValid()).not.toThrow();
    expect(loaded.config).not.toHaveProperty("litellm");
    expect(JSON.stringify(loaded.config)).not.toContain("127.0.0.1:400");
    expect(loaded.config.model).toBe(DEFAULT_MODEL);
    expect(loaded.retiredConfigKeys).toEqual(keys);
    // One line, said once.
    expect(loaded.retiredConfigNotice()).toBe(`${GATEWAY_NOTICE} (ignoring ${keys.join(", ")})`);
  });

  it("points no session at the old gateway: buildSdkEnv sets no ANTHROPIC_BASE_URL from it", async () => {
    // Whatever the runner's shell has, so only the retired gateway settings could set them.
    vi.stubEnv("ANTHROPIC_BASE_URL", undefined);
    vi.stubEnv("ANTHROPIC_API_KEY", undefined);
    await load(
      { litellm: { mode: "anthropic-compatible", baseUrl: "http://127.0.0.1:4000", apiKey: "sk-gw" } },
      { TOMO_LITELLM_BASE_URL: "http://127.0.0.1:4001", TOMO_LITELLM_API_KEY: "sk-gw-env" },
    );
    // The real sdk-options, reading the config just loaded.
    const { buildSdkEnv } = await import("../src/agent/sdk-options.js");
    for (const args of [
      { disableAutoCompact: false, model: DEFAULT_MODEL },
      { disableAutoCompact: true, model: DEFAULT_MODEL, sessionKey: "dm:alex" },
      { disableAutoCompact: false, model: "chatgpt/gpt-5.5", sessionKey: "dm:alex" },
    ]) {
      const env = buildSdkEnv(args);
      expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    }
  });

  it("says nothing about a null litellm key or blank TOMO_LITELLM_* variables", async () => {
    const loaded = await load({ litellm: null }, { TOMO_LITELLM_BASE_URL: "", TOMO_LITELLM_MODE: "  " });
    expect(loaded.retiredConfigKeys).toEqual([]);
    expect(loaded.retiredConfigNotice()).toBeUndefined();
  });

  // A `provider/model` id only the gateway could serve would fail every turn
  // if it were sent to Anthropic: the default model falls back to
  // DEFAULT_MODEL and a session's override is dropped, in the same warning.
  it("replaces a LiteLLM-only default model and drops such session overrides", async () => {
    const loaded = await load({
      model: "chatgpt/gpt-5.5",
      litellm: { mode: "chatgpt-subscription", baseUrl: "http://127.0.0.1:4000" },
      sessionModelOverrides: { "dm:alex": "openrouter/openai/gpt-4o-mini", "telegram:-1001": "claude-sonnet-5" },
    });
    expect(loaded.configIssues).toEqual([]);
    expect(() => loaded.assertConfigValid()).not.toThrow();
    expect(loaded.config.model).toBe(DEFAULT_MODEL);
    expect(loaded.config.sessionModelOverrides).toEqual({ "telegram:-1001": "claude-sonnet-5" });
    expect(loaded.retiredConfigNotice()).toBe(
      `${GATEWAY_NOTICE} (ignoring litellm, model "chatgpt/gpt-5.5" (using ${DEFAULT_MODEL}), sessionModelOverrides.dm:alex "openrouter/openai/gpt-4o-mini")`,
    );
  });

  it("drops a LiteLLM-only subsessions.defaultModel, so tasks follow the default model", async () => {
    const loaded = await load({ subsessions: { defaultModel: "chatgpt/gpt-5.5" } });
    expect(loaded.configIssues).toEqual([]);
    expect(loaded.config.subsessions.defaultModel).toBeNull();
    expect(loaded.retiredConfigNotice()).toBe(`${GATEWAY_NOTICE} (ignoring subsessions.defaultModel "chatgpt/gpt-5.5")`);
    const kept = await load({ subsessions: { defaultModel: "claude-sonnet-5" } });
    expect(kept.config.subsessions.defaultModel).toBe("claude-sonnet-5");
    expect(kept.retiredConfigNotice()).toBeUndefined();
  });

  it("replaces a LiteLLM-only lcm.forceCompactModel with its default", async () => {
    const loaded = await load({ lcm: { forceCompactModel: "chatgpt/gpt-5.5", nudgeAtPct: 60 } });
    expect(loaded.configIssues).toEqual([]);
    expect(loaded.config.lcm.forceCompactModel).toBe("sonnet");
    expect(loaded.config.lcm.nudgeAtPct).toBe(60);
    expect(loaded.retiredConfigNotice()).toBe(`${GATEWAY_NOTICE} (ignoring lcm.forceCompactModel "chatgpt/gpt-5.5" (using sonnet))`);
    const kept = await load({ lcm: { forceCompactModel: "haiku" } });
    expect(kept.config.lcm.forceCompactModel).toBe("haiku");
    expect(kept.retiredConfigNotice()).toBeUndefined();
  });

  it("replaces a LiteLLM-only CLAUDE_MODEL too, and joins the notice with other retired keys", async () => {
    const loaded = await load({ maxTurns: 50, model: "claude-sonnet-5" }, { CLAUDE_MODEL: "chatgpt/gpt-5.5" });
    expect(loaded.configIssues).toEqual([]);
    expect(loaded.config.model).toBe(DEFAULT_MODEL);
    expect(loaded.retiredConfigNotice()).toBe(
      `${GATEWAY_NOTICE} (ignoring model "chatgpt/gpt-5.5" (using ${DEFAULT_MODEL})); maxTurns is no longer used; turns are not capped (ignoring maxTurns)`,
    );
  });

  it("names a top-level key nothing reads, as a warning that does not refuse startup", async () => {
    const loaded = await load({ model: "claude-sonnet-5", streaming: true, groupSecrett: "typo", lcm: { nudgeAtPct: 85 } });
    expect(loaded.configIssues).toEqual([]);
    expect(() => loaded.assertConfigValid()).not.toThrow();
    expect(loaded.unknownConfigKeys()).toEqual(["streaming", "groupSecrett"]);
    expect(loaded.unknownConfigNotice()).toMatch(/^Not a Tomo setting, ignored: streaming, groupSecrett \(check the spelling in /);
  });

  // Each setting an environment variable can override, with a valid value for both.
  const ENV_OVERRIDDEN: Array<[env: string, key: string, envValue: string, fileValue: unknown]> = [
    ["TOMO_CONTINUITY_INTERVAL_MINUTES", "continuityIntervalMinutes", "30", 45],
    ["TOMO_CONTINUITY", "continuity", "true", false],
    ["TOMO_CITY", "city", "Tokyo", "Paris"],
    ["TOMO_LOCALE", "locale", "en", "zh-Hans"],
    ["TOMO_SUMMON_EXPIRY_MINUTES", "summonExpiryMinutes", "30", 60],
    ["TOMO_SAVE_INBOUND_FILES", "saveInboundFiles", "false", true],
    ["CLAUDE_MODEL", "model", "claude-sonnet-5", "claude-opus-5"],
    ["TOMO_STEERING", "steering", "false", true],
    ["TOMO_PROACTIVE_DELIVERY", "proactiveDelivery", "chat", "chat"],
    ["TOMO_INBOX", "inbox", "false", true],
    ["TOMO_INBOX_REPLAY_MAX_AGE_MINUTES", "inboxReplayMaxAgeMinutes", "60", 360],
    ["TOMO_SHOW_THINKING", "showThinking", "true", false],
    ["TOMO_NOTIFY_OWNER_ON_SUPPRESSED_ERRORS", "notifyOwnerOnSuppressedErrors", "false", true],
    ["TOMO_LIVE_SESSION_TIMEOUT_MS", "liveSessionTimeoutMs", "60000", 120000],
    ["TOMO_LIVE_SESSION_IDLE_TIMEOUT_MS", "liveSessionIdleTimeoutMs", "60000", 120000],
  ];

  it("counts a key as known while an environment variable overrides it; an unknown key still warns", async () => {
    const file = Object.fromEntries([...ENV_OVERRIDDEN.map(([, key, , value]) => [key, value]), ["bogusKey", 1]]);
    const env = Object.fromEntries(ENV_OVERRIDDEN.map(([name, , value]) => [name, value]));
    const loaded = await load(file as never, env);
    expect(loaded.configIssues).toEqual([]);
    expect(loaded.unknownConfigKeys()).toEqual(["bogusKey"]);
    expect(loaded.config.city).toBe("Tokyo");
  });

  it("reads a top-level setting an environment variable overrides through envOr, so the file's key is read either way", () => {
    const dir = join(import.meta.dirname, "..", "src");
    const sources = ["config.ts", ...readdirSync(join(dir, "config")).filter((f) => f.endsWith(".ts")).map((f) => join("config", f))];
    const offending = sources.filter((f) => /envVar\("[A-Z0-9_]+"\)\s*\?\?\s*file\./.test(readFileSync(join(dir, f), "utf-8")));
    expect(offending).toEqual([]);
  });

  it("counts every key of the documented example config as known", async () => {
    const doc = readFileSync(join(import.meta.dirname, "..", "docs", "configuration.md"), "utf-8");
    const example = /## Example `config\.json`\n\n```json\n([\s\S]*?)\n```/.exec(doc)?.[1];
    expect(example).toBeDefined();
    const loaded = await load(JSON.parse(example ?? "{}") as never);
    expect(loaded.unknownConfigKeys()).toEqual([]);
    expect(loaded.unknownConfigNotice()).toBeUndefined();
  });

  it("warns about nothing when no retired key is set", async () => {
    const loaded = await load({ model: "claude-sonnet-5", subsessions: { maxRunning: 3 } });
    expect(loaded.retiredConfigNotice()).toBeUndefined();
  });

  it("reports invalid values, falls back to defaults, and refuses startup", async () => {
    const { config, configIssues, assertConfigValid } = await load({
      inboxReplayMaxAgeMinutes: "plenty",
      groupSecret: 42,
      saveInboundImages: "sometimes",
      lcm: { nudgeAtPct: 500 },
      sessionModelOverrides: { "dm:alice": 7 },
    });

    expect(config.inboxReplayMaxAgeMinutes).toBe(360);
    expect(config.groupSecret).toBeNull();
    expect(config.saveInboundImages).toBe(true);
    expect(config.lcm).toMatchObject({ nudgeAtPct: 70, nudgeResetPct: 60 });
    expect(config.sessionModelOverrides).toEqual({});

    const report = configIssues.join("\n");
    expect(report).toContain("inboxReplayMaxAgeMinutes");
    expect(report).toContain("groupSecret");
    expect(report).toContain("saveInboundImages");
    expect(report).toContain("lcm");
    expect(report).toContain("sessionModelOverrides");
    expect(() => assertConfigValid()).toThrow(/Invalid Tomo configuration/);
  });

  // iMessage has a single provider. Live configs on disk carry
  // `"provider": "imsg"`, so it must keep loading verbatim; an install that never set the key must end up
  // with iMessage OFF rather than silently spawning an imsg child.
  it("keeps loading an existing imsg provider and its allowlist", async () => {
    const { config, configIssues, assertConfigValid, imessageConfigured } = await load({
      channels: {
        imessage: { provider: "imsg", cliPath: "/opt/homebrew/bin/imsg", allowlist: ["+15551234567"] },
      },
    });

    expect(configIssues).toEqual([]);
    expect(() => assertConfigValid()).not.toThrow();
    expect(config.imessageProvider).toBe("imsg");
    expect(config.imsgCliPath).toBe("/opt/homebrew/bin/imsg");
    expect(config.channelAllowlists).toEqual({ imessage: ["+15551234567"] });
    expect(imessageConfigured(config)).toBe(true);
  });

  // A fresh install that skipped `tomo init` must not start an owner-less
  // daemon whose web page could only say "Choose an owner in web.ownerIdentity".
  it("refuses to start before `tomo init` has written a config", async () => {
    const { assertSetUp } = await load(undefined);
    expect(() => assertSetUp()).toThrow("Run `tomo init` first.");
  });

  it("starts a config without an owner, but says Tomo won't answer the owner's chats", async () => {
    const { assertSetUp, ownerMissingWarning } = await load({});
    expect(() => assertSetUp()).not.toThrow();
    expect(ownerMissingWarning()).toContain("`tomo config` → Owner");
  });

  it("has nothing to say about a config with an owner", async () => {
    const { assertSetUp, ownerMissingWarning } = await load({ owner: { name: "sam", telegram: ["12345"] } });
    expect(() => assertSetUp()).not.toThrow();
    expect(ownerMissingWarning()).toBeNull();
  });

  it("treats an absent provider as iMessage off, with no issue raised", async () => {
    const { config, configIssues, imessageConfigured } = await load({
      channels: { imessage: { allowlist: ["+15551234567"] } },
    });

    expect(configIssues).toEqual([]);
    expect(config.imessageProvider).toBeNull();
    expect(imessageConfigured(config)).toBe(false);
  });

  it("reports a config still pinned to the removed bluebubbles provider", async () => {
    const { config, configIssues, assertConfigValid } = await load({
      channels: {
        imessage: { provider: "bluebubbles", url: "http://localhost:1234", allowlist: ["+15551234567"] },
      },
    });

    expect(config.imessageProvider).toBeNull();
    // One targeted issue — the rest of the iMessage entry must survive, or the
    // upgrade would silently drop the allowlist too.
    expect(config.channelAllowlists).toEqual({ imessage: ["+15551234567"] });
    const report = configIssues.join("\n");
    expect(report).toContain("channels.imessage.provider");
    expect(report).toContain("BlueBubbles backend has been removed");
    expect(() => assertConfigValid()).toThrow(/Invalid Tomo configuration/);
  });

  // [title, lcm block, expected subset of config.lcm, expected issue (null: none at all)]
  it.each<[title: string, lcm: Record<string, unknown> | undefined, expected: Record<string, unknown>, issue: string | null]>([
    // groupCompactStyle is read by sdk-options' usesLcmCompact; this is the
    // one check of the schema's default (sdk-options.test.ts mocks config).
    ["stock thresholds: spawn gate 80, forced compaction 95 with sonnet, groups compacted by LCM", undefined,
      { nudgeAtPct: 70, nudgeResetPct: 60, blockSpawnAtPct: 80, forceCompactAtPct: 95, forceCompactModel: "sonnet", groupCompactStyle: "lcm", archiveImageStripDays: 14 }, null],
    ["archiveImageStripDays 0 turns the archive image strip off", { archiveImageStripDays: 0 }, { archiveImageStripDays: 0 }, null],
    ["rejects a negative archiveImageStripDays", { archiveImageStripDays: -1 }, {}, "archiveImageStripDays"],
    // nudgeAtPct below the stock reset (60): reset derives to nudgeAtPct - 10.
    ["derives the reset threshold below the stock one", { nudgeAtPct: 50 }, { nudgeAtPct: 50, nudgeResetPct: 40 }, null],
    // nudgeAtPct above the stock reset: the stock reset still applies.
    ["keeps the stock reset above it; the spawn gate follows a higher nudgeAtPct", { nudgeAtPct: 85 },
      { nudgeAtPct: 85, nudgeResetPct: 60, blockSpawnAtPct: 85 }, null],
    ["blockSpawnAtPct 0 turns the spawn gate off", { nudgeAtPct: 70, blockSpawnAtPct: 0 }, { blockSpawnAtPct: 0 }, null],
    ["blockSpawnAtPct 100 turns the spawn gate off", { nudgeAtPct: 70, blockSpawnAtPct: 100 }, { blockSpawnAtPct: 100 }, null],
    ["blockSpawnAtPct may equal nudgeAtPct", { nudgeAtPct: 70, blockSpawnAtPct: 70 }, { blockSpawnAtPct: 70 }, null],
    ["rejects blockSpawnAtPct below nudgeAtPct", { nudgeAtPct: 70, blockSpawnAtPct: 60 }, { blockSpawnAtPct: 80 },
      "blockSpawnAtPct must be at least nudgeAtPct"],
    ["rejects blockSpawnAtPct out of range", { blockSpawnAtPct: 120 }, {}, "blockSpawnAtPct"],
    ["forceCompactAtPct is never below the spawn gate", { nudgeAtPct: 96 }, { forceCompactAtPct: 96 }, null],
    ["forceCompactAtPct 0 turns forced compaction off", { forceCompactAtPct: 0 }, { forceCompactAtPct: 0 }, null],
    ["forceCompactAtPct 100 turns forced compaction off", { forceCompactAtPct: 100 }, { forceCompactAtPct: 100 }, null],
    ["rejects forceCompactAtPct below blockSpawnAtPct", { blockSpawnAtPct: 85, forceCompactAtPct: 80 }, {},
      "forceCompactAtPct must be at least blockSpawnAtPct"],
    ["takes another forced-compaction model", { forceCompactModel: "haiku", forceCompactAtPct: 90 },
      { forceCompactAtPct: 90, forceCompactModel: "haiku" }, null],
    ["rejects an explicitly conflicting reset threshold", { nudgeAtPct: 50, nudgeResetPct: 60 },
      { nudgeAtPct: 70, nudgeResetPct: 60 }, "nudgeResetPct must be below nudgeAtPct"],
  ])("lcm: %s", async (_title, lcm, expected, issue) => {
    const { config, configIssues } = await load(lcm === undefined ? {} : { lcm });
    expect(config.lcm).toMatchObject(expected);
    if (issue === null) expect(configIssues).toEqual([]);
    else expect(configIssues.join("\n")).toContain(issue);
  });

  it("drops only the invalid identity entries and reports each one", async () => {
    const { config, configIssues } = await load({
      identities: [
        { name: "Alice", channels: { telegram: 12345 } },
        { channels: { telegram: "222" } },
        { name: "", channels: { telegram: "333" } },
      ],
    });

    expect(config.owner).toEqual({ name: "Alice", telegram: ["12345"], imessage: [] });
    expect(configIssues.join("\n")).toContain("identities[1]");
    expect(configIssues.join("\n")).toContain("identities[2]");
  });

  // The legacy shape through the REAL parse: owner.test.ts calls resolveOwner
  // directly and owner-migration-golden mocks config.js, so this is the one
  // place a file with a replyPolicy, an iMessage group GUID in the allowlist
  // and a valid model override for the owner's key goes through config.ts.
  it("reads the legacy single-identity shape as the owner with no issues (same dm: key)", async () => {
    const { config, configIssues } = await load({
      channels: {
        telegram: { token: "t", allowlist: ["123456789"] },
        imessage: { provider: "imsg", allowlist: ["+15555550123", "any;+;chat0000000001"] },
      },
      identities: [{ name: "Alex", channels: { telegram: "123456789", imessage: "+15555550123" }, replyPolicy: "last-active" }],
      sessionModelOverrides: { "dm:alex": "claude-opus-5[1m]" },
    });
    expect(configIssues).toEqual([]);
    // replyPolicy is accepted and ignored: it is not carried onto the owner.
    expect(config.owner).toEqual({ name: "Alex", telegram: ["123456789"], imessage: ["+15555550123"] });
    expect(config.ownerSource).toBe("identity");
    expect(config.ownerNotices).toEqual([]);
    // The group GUID is kept: allowlists govern groups.
    expect(config.channelAllowlists?.imessage).toContain("any;+;chat0000000001");
    expect(config.sessionModelOverrides).toEqual({ "dm:alex": "claude-opus-5[1m]" });
  });

  it("parses an `owner` block, normalizing handles; `identities` alongside it is ignored", async () => {
    const { config, configIssues } = await load({
      owner: { name: "alex", displayName: "Alex", telegram: [123456789], imessage: ["+1 (555) 555-0123"] },
      identities: [{ name: "Sam", channels: { telegram: "222" } }],
    });
    expect(configIssues).toEqual([]);
    expect(config.owner).toEqual({ name: "alex", displayName: "Alex", telegram: ["123456789"], imessage: ["+15555550123"] });
    expect(config.ownerSource).toBe("owner");
    expect(config.ownerNotices.map((n) => n.level)).toEqual(["info"]);
  });

  it("an invalid `owner` block blocks startup instead of silently falling back", async () => {
    const { configIssues, assertConfigValid } = await load({
      owner: { name: "   " },
      identities: [{ name: "Sam", channels: { telegram: "222" } }],
    });
    expect(configIssues.join("\n")).toContain("owner");
    expect(() => assertConfigValid()).toThrow();
  });

  it("reports malformed JSON instead of silently ignoring the file", async () => {
    const { config, configIssues, assertConfigValid } = await load("{ this is not json");

    expect(config.historyLimit).toBe(20);
    expect(configIssues.join("\n")).toContain("not valid JSON");
    expect(() => assertConfigValid()).toThrow(/not valid JSON/);
  });

  it("rejects a config file whose root is not an object", async () => {
    const { configIssues } = await load(["not", "an", "object"]);

    expect(configIssues.join("\n")).toContain("must contain a JSON object");
  });
});

describe("agentProfiles", () => {
  it("defaults to an empty map when the key is absent", async () => {
    const { config, configIssues } = await load({ model: "claude-sonnet-5" });
    expect(config.agentProfiles).toEqual({});
    expect(configIssues).toEqual([]);
  });

  it("expands ~ and $VAR at load and strips $TMPDIR's trailing slash", async () => {
    const { config, configIssues } = await load({
      agentProfiles: {
        "ios-reviewer": {
          writeRoots: ["~/Library/Caches", "$TOMO_TEST_DD", "/tmp"],
          denyPaths: ["/Applications"],
          denyReadPaths: ["~/.ssh"],
          bash: "readonly",
        },
      },
    }, { TOMO_TEST_DD: "/var/tmp/dd/" });
    expect(configIssues).toEqual([]);
    expect(config.agentProfiles["ios-reviewer"]).toEqual({
      writeRoots: [join(currentHome(), "Library", "Caches"), "/var/tmp/dd", "/tmp"],
      denyPaths: ["/Applications"],
      denyReadPaths: [join(currentHome(), ".ssh")],
      bash: "readonly",
    });
  });

  it("defaults bash to the NARROW mode when the field is omitted", async () => {
    // Registering a profile is an act of narrowing; the omitted field must not
    // hand back the shell the entry exists to take away.
    const { config } = await load({
      agentProfiles: { scribe: { writeRoots: ["/tmp"] } },
    });
    expect(config.agentProfiles.scribe)
      .toEqual({ writeRoots: ["/tmp"], denyPaths: [], denyReadPaths: [], bash: "none" });
  });

  it("an unset $TMPDIR does not brick startup — a bad writeRoot only NARROWS", async () => {
    // $TMPDIR is absent under a bare `launchctl load`. The right answer to
    // "this machine has no TMPDIR" is a slightly narrower agent, not a daemon
    // that refuses to start.
    const { config, configIssues, assertConfigValid } = await load({
      agentProfiles: { "ios-reviewer": { writeRoots: ["$TMPDIR_NOT_SET", "relative/path", "/tmp"], bash: "readonly" } },
    });
    expect(config.agentProfiles["ios-reviewer"].writeRoots).toEqual(["/tmp"]);
    expect(configIssues).toEqual([]);
    expect(() => assertConfigValid()).not.toThrow();
  });

  it("a bad denyPath or denyReadPath is FATAL — it would widen the profile", async () => {
    const { config, configIssues, assertConfigValid } = await load({
      agentProfiles: {
        "ios-reviewer": {
          writeRoots: ["/tmp"],
          denyPaths: ["relative/path"],
          denyReadPaths: ["$NOT_SET_ANYWHERE"],
          bash: "full",
        },
      },
    });
    expect(config.agentProfiles["ios-reviewer"].denyPaths).toEqual([]);
    expect(config.agentProfiles["ios-reviewer"].denyReadPaths).toEqual([]);
    expect(configIssues.join("\n")).toContain("agentProfiles.ios-reviewer.denyPaths[0]");
    expect(configIssues.join("\n")).toContain("agentProfiles.ios-reviewer.denyReadPaths[0]");
    expect(() => assertConfigValid()).toThrow(/agentProfiles/);
  });

  it("drops only the bad agent type, not the whole map", async () => {
    // Falling the map back to {} would silently unscope every correctly
    // configured agent beside the broken one.
    const { config, configIssues } = await load({
      agentProfiles: {
        "ios-reviewer": { writeRoots: ["/tmp"], bash: "readonly" },
        "ios-implementer": { writeRoots: ["/tmp"], bash: "sudo-everything" },
      },
    });
    expect(Object.keys(config.agentProfiles)).toEqual(["ios-reviewer"]);
    expect(configIssues.join("\n")).toContain("agentProfiles.ios-implementer");
  });

  it("reports an EMPTY profile, whose meaning is the opposite of a missing one", async () => {
    const { configIssues } = await load({ agentProfiles: { scribe: {} } });
    expect(configIssues.join("\n")).toContain("agentProfiles.scribe");
    expect(configIssues.join("\n")).toContain("neither write nor run commands");
  });

  it("rejects a profile under the reserved untyped-subagent key", async () => {
    // The guard substitutes "(unknown)" for a subagent that reports no
    // agent_type, so a profile under that key would quietly govern all of them.
    const { config, configIssues } = await load({
      agentProfiles: { "(unknown)": { writeRoots: ["/tmp"], bash: "full" } },
    });
    expect(config.agentProfiles).toEqual({});
    expect(configIssues.join("\n")).toContain("reserved");
  });
});

describe("groupPolicies", () => {
  const G = "telegram:-100271";

  it("is empty by default, and is read as written", async () => {
    expect((await load({})).config.groupPolicies).toEqual({});
    const { config, configIssues } = await load({ groupPolicies: { [G]: { preset: "work", files: { write: ["/data/garden"] } } } });
    expect(configIssues).toEqual([]);
    expect(config.groupPolicies).toEqual({ [G]: { preset: "work", files: { write: ["/data/garden"] } } });
    expect(config.groupFullAccess).toEqual([]);
  });

  it("preset owner joins groupFullAccess at the start", async () => {
    const { config } = await load({ groupFullAccess: ["telegram:-1"], groupPolicies: { [G]: { preset: "owner" } } });
    expect(config.groupFullAccess).toEqual(["telegram:-1", G]);
  });

  describe("a disk that changed since the setting was written", () => {
    const dirs = () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "tomo-start-")));
      for (const dir of ["a/keys", "b", "agents/Library/LaunchAgents"]) mkdirSync(join(root, dir), { recursive: true });
      return root;
    };

    it("starts: a directory to read or write is left out and named, the rest of the setting holds", async () => {
      const root = dirs();
      try {
        symlinkSync("/usr/bin", join(root, "now-a-link"));
        symlinkSync(join(root, "gone"), join(root, "broken"));
        const value = { groupPolicies: { [G]: { outside: "refuse", files: { write: [join(root, "a"), join(root, "now-a-link")], read: [join(root, "b"), join(root, "broken")], deny: [join(root, "a", "keys")] } }, "telegram:-2": { shell: "off" } } };
        const { config, configIssues } = await load(value);
        expect(configIssues).toEqual([]);
        expect(config.groupPolicies).toEqual({ [G]: { outside: "refuse", files: { write: [join(root, "a")], read: [join(root, "b")], deny: [join(root, "a", "keys")] } }, "telegram:-2": { shell: "off" } });
        expect(config.groupPolicyStart.withheld).toEqual([
          { groupKey: G, closed: false, message: expect.stringContaining(join(root, "broken")) },
          { groupKey: G, closed: false, message: expect.stringMatching(/now-a-link covers \/usr/) },
        ]);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it("a deny that cannot be held closes the group, and is never dropped", async () => {
      const root = dirs();
      try {
        symlinkSync(join(root, "gone"), join(root, "a", "broken"));
        symlinkSync(join(root, "b"), join(root, "a", "link"));
        for (const deny of [join(root, "a", "broken"), join(root, "a", "link")]) {
          const { config, configIssues } = await load({ groupPolicies: { [G]: { files: { write: [join(root, "a")], deny: [deny] } } } });
          expect(configIssues, deny).toEqual([]);
          expect(config.groupPolicies[G], deny).toEqual({ files: { write: [join(root, "a")], deny: [deny] }, closed: true });
          expect(config.groupPolicyStart.withheld).toEqual([{ groupKey: G, closed: true, message: expect.stringContaining(deny) }]);
        }
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it("does not start on what is wrong as written, also beside a changed disk; nor can the file say `closed` itself", async () => {
      const root = dirs();
      try {
        symlinkSync(join(root, "gone"), join(root, "broken"));
        const files = { read: [join(root, "broken")] };
        for (const value of [
          { groupPolicies: { [G]: { files, apps: true } } },
          { groupPolicies: { [G]: { files }, "telegram:-2": { files: { read: ["~/.ssh"] } } } },
          { groupPolicies: { [G]: { files } }, groupFullAccess: [G] },
          { groupPolicies: { [G]: { files: { write: [join(root, "a")], deny: [root] } } } },
          { groupPolicies: { [G]: { closed: false } } },
        ]) {
          const { config, configIssues } = await load(value);
          expect(configIssues, JSON.stringify(value)).not.toEqual([]);
          expect(config.groupPolicies).toEqual({});
        }
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
  });

  it("knows what the same file has Tomo run", async () => {
    const { config, configIssues } = await load({ groupPolicies: { [G]: { files: { write: ["/data/garden"] } } }, mcpServers: { x: { command: "node", args: ["/data/garden/server.js"] } } });
    expect(configIssues.join("\n")).toMatch(/files\.write: \/data\/garden covers/);
    expect(config.programPaths).toEqual(["/data/garden"]);
  });

  it("refuses to start on settings that contradict each other, a forbidden directory, a misspelling, or a group set in two places", async () => {
    for (const [value, says] of [
      [{ groupPolicies: { [G]: { apps: true } } }, /groupPolicies\["telegram:-100271"\]: privateMemory "blocked".*apps true/],
      [{ groupPolicies: { [G]: { files: { write: ["~/.zshrc"] } } } }, /files\.write: ~\/\.zshrc/],
      [{ groupPolicies: { [G]: { files: { read: ["~"] } } } }, /whole home directory/],
      [{ groupPolicies: { [G]: { files: { denny: [] } } } }, /denny/],
      [{ groupPolicies: { [G]: {} }, groupFullAccess: [G] }, /also named in groupFullAccess/],
      [{ groupPolicies: null }, /groupPolicies/],
    ] as const) {
      const { config, configIssues } = await load(value);
      expect(configIssues.join("\n"), JSON.stringify(value)).toMatch(says);
      expect(config.groupPolicies).toEqual({});
    }
  });
});

describe("groupSandbox", () => {
  it("defaults to no groups", async () => {
    const { config, configIssues } = await load({ model: "claude-sonnet-5" });
    expect(config.groupSandbox).toEqual({ groups: {} });
    expect(configIssues).toEqual([]);
  });

  it("parses per-group extras with defaults filled in", async () => {
    const { config, configIssues } = await load({
      groupSandbox: { groups: { "group:test-1": { extraRead: ["/path/to/project"] } } },
    });
    expect(configIssues).toEqual([]);
    expect(config.groupSandbox.groups["group:test-1"]).toEqual({ extraRead: ["/path/to/project"], extraWrite: [], unsandboxed: false });
  });

  it("rejects a relative, traversing or whole-home extra and falls back to no groups", async () => {
    for (const bad of ["relative/dir", "/a/../b", "~", "/"]) {
      const { config, configIssues } = await load({ groupSandbox: { groups: { "group:test-1": { extraWrite: [bad] } } } });
      expect(config.groupSandbox, bad).toEqual({ groups: {} });
      expect(configIssues.join("\n"), bad).toContain("groupSandbox");
    }
  });

  it("leaves a legacy groupShellAllowlist in place, read as unsandboxed by the guard", async () => {
    const { config } = await load({ groupShellAllowlist: ["group:test-1"] });
    expect(config.groupShellAllowlist).toEqual(["group:test-1"]);
    const { resolveGroupPolicy } = await import("../src/permissions/group-policy.js");
    expect(resolveGroupPolicy("group:test-1", config).barred)
      .toMatchObject({ files: { everywhere: true, read: [], write: [] }, shell: "unsandboxed" });
  });

  it("reads groupFullAccess as a list of group keys, empty by default, never widened from groupShellAllowlist", async () => {
    expect((await load({ groupShellAllowlist: ["group:test-1"] })).config.groupFullAccess).toEqual([]);
    const { config } = await load({ groupFullAccess: ["telegram:-100222", "imessage:any;+;chat1"] });
    expect(config.groupFullAccess).toEqual(["telegram:-100222", "imessage:any;+;chat1"]);
    for (const raw of ["telegram:-100222", ["dm:owner"], ["telegram:-100222", "telegram:12345"]]) {
      const bad = await load({ groupFullAccess: raw });
      expect(bad.config.groupFullAccess, JSON.stringify(raw)).toEqual([]);
      expect(bad.configIssues.join("\n"), JSON.stringify(raw)).toContain("groupFullAccess");
    }
  });

  it("a group taken off groupFullAccess is no longer the owner's equal in the config the next start loads", async () => {
    const [kept, dropped] = ["telegram:-100222", "telegram:-100333"];
    const { resolveGroupPolicy } = await import("../src/permissions/group-policy.js");
    const equals = async (groupFullAccess: string[]) => {
      const { config } = await load({ groupFullAccess });
      return [kept, dropped].map((key) => resolveGroupPolicy(key, config).own.ownerEquivalent);
    };
    expect(await equals([kept, dropped])).toEqual([true, true]);
    expect(await equals([kept])).toEqual([true, false]);
  });
});

// One `describe` per config section that has its own parser and defaults.

describe("effort", () => {
  it("is unset by default, leaving the level to the SDK", async () => {
    const { config, configIssues } = await load({});
    expect(config.effort).toBeNull();
    expect(config.sessionEffortOverrides).toEqual({});
    expect(configIssues.join("\n")).not.toContain("effort");
  });

  it.each(["low", "medium", "high", "xhigh", "max"])("accepts the SDK level %s", async (level) => {
    const { config, configIssues } = await load({ effort: level });
    expect(config.effort).toBe(level);
    expect(configIssues.join("\n")).not.toContain("effort");
  });

  it("reports an invalid level instead of dropping it silently", async () => {
    const { config, configIssues } = await load({ effort: "ultra" });
    expect(config.effort).toBeNull();
    expect(configIssues.join("\n")).toMatch(/^effort: /m);
  });

  it("reads per-session overrides and rejects a bad level in them", async () => {
    const ok = await load({ sessionEffortOverrides: { "dm:owner": "low" } });
    expect(ok.config.sessionEffortOverrides).toEqual({ "dm:owner": "low" });

    const bad = await load({ sessionEffortOverrides: { "dm:owner": "turbo" } });
    expect(bad.config.sessionEffortOverrides).toEqual({});
    expect(bad.configIssues.join("\n")).toContain("sessionEffortOverrides");
  });
});

describe("interruptedAgents", () => {
  it("defaults to on, with auto-resume on", async () => {
    const { config } = await load({});
    expect([config.interruptedAgents, config.interruptedAgentsAutoResume]).toEqual([true, true]);
  });

  it("keeps the plain boolean form", async () => {
    const { config, configIssues } = await load({ interruptedAgents: false });
    expect([config.interruptedAgents, config.interruptedAgentsAutoResume]).toEqual([false, true]);
    expect(configIssues).toEqual([]);
  });

  it("reads the object form", async () => {
    const { config, configIssues } = await load({ interruptedAgents: { autoResume: false } });
    expect([config.interruptedAgents, config.interruptedAgentsAutoResume]).toEqual([true, false]);
    expect(configIssues).toEqual([]);
    const off = await load({ interruptedAgents: { enabled: false } });
    expect(off.config.interruptedAgents).toBe(false);
  });

  it("an env var overrides the file", async () => {
    const { config } = await load({ interruptedAgents: { autoResume: true } }, { TOMO_INTERRUPTED_AGENTS_AUTO_RESUME: "false" });
    expect(config.interruptedAgentsAutoResume).toBe(false);
  });
});

/**
 * The metrics block carries two privacy-relevant switches whose defaults are
 * `true`. A whole-object fallback on one bad field silently re-enables them,
 * so each field has to stand or fall on its own.
 */
describe("metrics", () => {
  it("keeps the other metrics fields when one field is invalid", async () => {
    const { config, configIssues } = await load({
      metrics: { enabled: true, port: "not-a-port", activityLog: true, includeMessageText: false },
    });

    // A whole-object fallback would reset these to DEFAULT_METRICS, which has
    // includeMessageText: true: transcript text into activity.ndjson for a
    // user who explicitly opted out.
    expect(config.metrics.includeMessageText).toBe(false);
    expect(config.metrics.enabled).toBe(true);
    expect(config.metrics.activityLog).toBe(true);
    // Only the bad field falls back, and it is still reported.
    expect(config.metrics.port).toBe(9464);
    expect(configIssues.join("\n")).toContain("metrics.port");
  });

  it("still reports a metrics block that is not an object and uses defaults", async () => {
    const { config, configIssues } = await load({ metrics: "yes" });
    expect(configIssues.join("\n")).toContain("metrics:");
    expect(config.metrics).toEqual({
      enabled: false, port: 9464, activityLog: true, includeMessageText: true,
    });
  });

  it("parses a fully valid metrics block with no issues", async () => {
    const { config, configIssues } = await load({
      metrics: { enabled: true, port: 9999, activityLog: false, includeMessageText: false },
    });
    expect(configIssues).toEqual([]);
    expect(config.metrics).toEqual({
      enabled: true, port: 9999, activityLog: false, includeMessageText: false,
    });
  });
});

describe("subsessions", () => {
  it("is on by default, with the design's defaults", async () => {
    const { config } = await load({});
    expect(config.subsessions).toEqual(DEFAULT_SUBSESSIONS);
    expect(config.subsessions.enabled).toBe(true);
    expect(DEFAULT_SUBSESSIONS).toEqual({ enabled: true, maxRunning: 2, maxRunningPerProject: 2, maxOpen: 5, maxOpenPerProject: 5, maxContextTokens: null, defaultModel: null, mirror: "turn", maxActiveHours: 24, quotaPauseAtPct: 85,
      idleCompact: { enabled: true, idleMinutes: 55, minTokens: 150_000 } });
  });

  it("takes the idle reminder's settings field by field, idleMinutes under the cache's hour", async () => {
    const { config, configIssues } = await load({ subsessions: { idleCompact: { enabled: false, idleMinutes: 50, minTokens: 200000 } } });
    expect(config.subsessions.idleCompact).toEqual({ enabled: false, idleMinutes: 50, minTokens: 200_000 });
    expect(configIssues.join("\n")).not.toContain("subsessions.idleCompact");
    for (const bad of [0, 60, 90, "soon"]) {
      const out = await load({ subsessions: { idleCompact: { idleMinutes: bad, minTokens: 100000 } } });
      // Only the bad field falls back.
      expect(out.config.subsessions.idleCompact).toEqual({ enabled: true, idleMinutes: 55, minTokens: 100_000 });
      expect(out.configIssues.join("\n")).toContain("subsessions.idleCompact.idleMinutes");
    }
    const tokens = await load({ subsessions: { idleCompact: { minTokens: -5 } } });
    expect(tokens.config.subsessions.idleCompact.minTokens).toBe(150_000);
    expect(tokens.configIssues.join("\n")).toContain("subsessions.idleCompact.minTokens");
    const notObject = await load({ subsessions: { idleCompact: "yes" } });
    expect(notObject.config.subsessions.idleCompact).toEqual({ enabled: true, idleMinutes: 55, minTokens: 150_000 });
    expect(notObject.configIssues.join("\n")).toContain("subsessions.idleCompact");
  });

  it("takes maxContextTokens as an auto-compact window of at least 100000, unset by default", async () => {
    expect((await load({ subsessions: { maxContextTokens: 300000 } })).config.subsessions.maxContextTokens).toBe(300_000);
    expect((await load({ subsessions: { maxContextTokens: null } })).config.subsessions.maxContextTokens).toBeNull();
    for (const bad of [99_999, 0, -1, "big"]) {
      const out = await load({ subsessions: { maxContextTokens: bad } });
      expect(out.config.subsessions.maxContextTokens).toBeNull();
      expect(out.configIssues.join("\n")).toContain("subsessions.maxContextTokens");
    }
  });

  it("takes a quota pause threshold, 0 < pct <= 100, a bad one falling back to 85", async () => {
    expect((await load({ subsessions: { quotaPauseAtPct: 70 } })).config.subsessions.quotaPauseAtPct).toBe(70);
    for (const bad of [0, 101, "high"]) {
      const out = await load({ subsessions: { quotaPauseAtPct: bad } });
      expect(out.config.subsessions.quotaPauseAtPct).toBe(85);
      expect(out.configIssues.join("\n")).toContain("subsessions.quotaPauseAtPct");
    }
  });

  it("still accepts ownerMessages: \"via-main\" silently, and \"direct\" with one warning, running as via-main", async () => {
    const viaMain = await load({ subsessions: { ownerMessages: "via-main" } });
    expect(viaMain.configIssues).toEqual([]);
    expect(viaMain.config.subsessions).not.toHaveProperty("ownerMessages");
    expect(viaMain.retiredConfigNotice()).toBeUndefined();
    const direct = await load({ subsessions: { ownerMessages: "direct" } });
    expect(direct.configIssues).toEqual([]);
    expect(() => direct.assertConfigValid()).not.toThrow();
    expect(direct.config.subsessions).not.toHaveProperty("ownerMessages");
    expect(direct.retiredConfigKeys).toEqual(["subsessions.ownerMessages"]);
    expect(direct.retiredConfigNotice()).toBe('subsessions.ownerMessages "direct" is no longer supported; sub-session messages go through the main conversation ("via-main")');
    const both = await load({ maxTurns: 5, subsessions: { ownerMessages: "direct" } });
    expect(both.retiredConfigNotice()).toMatch(/^maxTurns is no longer used; turns are not capped \(ignoring maxTurns\); subsessions\.ownerMessages "direct"/);
    const bad = await load({ subsessions: { ownerMessages: "phone" } });
    expect(bad.configIssues.join("\n")).toContain("subsessions.ownerMessages");
    expect(bad.retiredConfigNotice()).toBeUndefined();
  });

  it("can be turned off, and takes a wall-clock cap (0 = none)", async () => {
    const { config, configIssues } = await load({ subsessions: { enabled: false, maxActiveHours: 0 } });
    expect(config.subsessions).toMatchObject({ enabled: false, maxActiveHours: 0 });
    expect(configIssues.join("\n")).not.toContain("subsessions");
    const bad = await load({ subsessions: { maxActiveHours: -1 } });
    expect(bad.config.subsessions.maxActiveHours).toBe(24);
    expect(bad.configIssues.join("\n")).toContain("subsessions.maxActiveHours");
  });

  it("takes overrides and drops only a bad field", async () => {
    const { config, configIssues } = await load({ subsessions: { enabled: true, maxRunning: 0, defaultModel: "sonnet" } });
    expect(config.subsessions).toMatchObject({ enabled: true, maxRunning: 2, defaultModel: "sonnet" });
    expect(configIssues.join("\n")).toContain("subsessions.maxRunning");
  });

  it("takes a project's own share of the slots, and falls back to 2 on a bad one", async () => {
    expect((await load({ subsessions: { maxRunningPerProject: 1 } })).config.subsessions.maxRunningPerProject).toBe(1);
    const bad = await load({ subsessions: { maxRunningPerProject: 0 } });
    expect(bad.config.subsessions.maxRunningPerProject).toBe(2);
    expect(bad.configIssues.join("\n")).toContain("subsessions.maxRunningPerProject");
    expect((await load({ subsessions: { maxOpenPerProject: 7 } })).config.subsessions.maxOpenPerProject).toBe(7);
    const none = await load({ subsessions: { maxOpenPerProject: -1 } });
    expect(none.config.subsessions.maxOpenPerProject).toBe(5);
    expect(none.configIssues.join("\n")).toContain("subsessions.maxOpenPerProject");
  });

  it("takes the Phase 2 keys and refuses a bad mirror mode", async () => {
    // `todos` is not a key Tomo reads: an old file that still has it loads without an issue.
    const { config, configIssues } = await load({ subsessions: { mirror: "lots", maxActiveHours: 0, todos: false } });
    expect(config.subsessions).toMatchObject({ mirror: "turn", maxActiveHours: 0 });
    expect(config.subsessions).not.toHaveProperty("todos");
    expect(configIssues.join("\n")).not.toContain("subsessions.todos");
    expect(configIssues.join("\n")).toContain("subsessions.mirror");
  });
});

describe("todos", () => {
  it("defaults every limit", async () => {
    const { config } = await load({});
    expect(config.todos).toEqual(DEFAULT_TODOS);
    expect(DEFAULT_TODOS).toEqual({
      maxOpen: 30, maxSnoozes: 3, titleMaxChars: 120, nextMaxChars: 200,
      reviewDaysSelf: 3, reviewDaysWaiting: 7, maxReviewDays: 90, dueMax: 3,
    });
  });

  it("takes overrides and drops only a bad field", async () => {
    const { config, configIssues } = await load({ todos: { maxOpen: 50, maxSnoozes: "lots", dueMax: 5 } });
    expect(config.todos.maxOpen).toBe(50);
    expect(config.todos.dueMax).toBe(5);
    expect(config.todos.maxSnoozes).toBe(3);
    expect(configIssues.join("\n")).toContain("todos.maxSnoozes");
  });
});

describe("voice", () => {
  it("transcribes in en-US by default", async () => {
    const { config, configIssues } = await load({});
    expect(config.voice).toEqual({ language: "en-US", reply: true, replyInGroups: false, replyTextToo: false });
    expect(configIssues.join("\n")).not.toContain("voice");
  });

  it("takes a BCP-47 locale, and an underscore form as its dash form", async () => {
    expect((await load({ voice: { language: "zh-CN" } })).config.voice.language).toBe("zh-CN");
    expect((await load({ voice: { language: "yue_CN" } })).config.voice.language).toBe("yue-CN");
  });

  it("reports a value that is no locale and keeps en-US", async () => {
    const { config, configIssues } = await load({ voice: { language: "Chinese please" } });
    expect(config.voice.language).toBe("en-US");
    expect(configIssues.join("\n")).toContain("voice.language");
  });

  it("turns spoken replies off with voice.reply false, and reports a non-boolean", async () => {
    expect((await load({ voice: { reply: false } })).config.voice.reply).toBe(false);
    const { config, configIssues } = await load({ voice: { reply: "maybe" } });
    expect(config.voice.reply).toBe(true);
    expect(configIssues.join("\n")).toContain("voice.reply");
  });

  it("speaks in groups only with voice.replyInGroups on; an old voice.reply-only config keeps DMs as they were", async () => {
    const old = (await load({ voice: { reply: true } })).config.voice;
    expect(voiceReplyAllowed(old, false)).toBe(true);
    expect(voiceReplyAllowed(old, true)).toBe(false);
    const off = (await load({ voice: { reply: false } })).config.voice;
    expect(voiceReplyAllowed(off, false)).toBe(false);
    expect(voiceReplyAllowed(off, true)).toBe(false);
    const groups = await load({ voice: { replyInGroups: true } });
    expect(voiceReplyAllowed(groups.config.voice, true)).toBe(true);
    expect(voiceReplyAllowed(groups.config.voice, false)).toBe(true);
    const bad = await load({ voice: { replyInGroups: "maybe" } });
    expect(bad.config.voice.replyInGroups).toBe(false);
    expect(bad.configIssues.join("\n")).toContain("voice.replyInGroups");
  });

  it("sends the voice alone in a private chat by default, an old config included; voice.replyTextToo brings the text back", async () => {
    const dm = { channel: { name: "imessage", sendVoice: async () => {} }, chatId: "c", isGroup: false };
    expect(voiceReplyAlone((await load({ voice: { reply: true, replyInGroups: false } })).config.voice, dm)).toBe(true);
    expect(voiceReplyAlone((await load({ voice: { replyTextToo: true } })).config.voice, dm)).toBe(false);
    expect(voiceReplyAlone((await load({ voice: { reply: false } })).config.voice, dm)).toBe(false);
    const bad = await load({ voice: { replyTextToo: "maybe" } });
    expect(bad.config.voice.replyTextToo).toBe(false);
    expect(bad.configIssues.join("\n")).toContain("voice.replyTextToo");
  });

  // Like every other toggle: a boolean-like string is not a startup blocker.
  it.each(["false", "off", "no", "0"])("takes voice.reply %j as false, with no config issue", async (value) => {
    const { config, configIssues } = await load({ voice: { reply: value } });
    expect(config.voice.reply).toBe(false);
    expect(configIssues.join("\n")).not.toContain("voice.reply");
  });
});

describe("memory", () => {
  it("enforces the store guard by default", async () => {
    const { config, configIssues } = await load({});
    expect(config.memory).toEqual({ storeGuard: "enforce", contentFileRoots: [], verify: { enabled: true, model: "sonnet", act: false } });
    expect(configIssues.join("\n")).not.toContain("memory");
  });

  it("takes warn and off", async () => {
    expect((await load({ memory: { storeGuard: "warn" } })).config.memory.storeGuard).toBe("warn");
    expect((await load({ memory: { storeGuard: "off" } })).config.memory.storeGuard).toBe("off");
  });

  it("reports a bad value and keeps enforcing", async () => {
    const { config, configIssues } = await load({ memory: { storeGuard: "loose" } });
    expect(config.memory.storeGuard).toBe("enforce");
    expect(configIssues.join("\n")).toContain("memory.storeGuard");
  });

  it("the nightly check: on with sonnet by default; takes enabled and model; a bad value is reported and the default kept", async () => {
    expect((await load({ memory: { verify: { enabled: false, model: "opus" } } })).config.memory.verify).toEqual({ enabled: false, model: "opus", act: false });
    expect((await load({ memory: { verify: { act: true } } })).config.memory.verify).toEqual({ enabled: true, model: "sonnet", act: true });
    const bad = await load({ memory: { verify: { enabled: "maybe", model: "", act: "sometimes" } } });
    expect(bad.config.memory.verify).toEqual({ enabled: true, model: "sonnet", act: false });
    expect(bad.configIssues.join("\n")).toContain("memory.verify.enabled");
    expect(bad.configIssues.join("\n")).toContain("memory.verify.model");
    expect(bad.configIssues.join("\n")).toContain("memory.verify.act");
    const notObject = await load({ memory: { verify: "on" } });
    expect(notObject.config.memory.verify).toEqual({ enabled: true, model: "sonnet", act: false });
    expect(notObject.configIssues.join("\n")).toContain("memory.verify");
    // A retired gateway id is not used: the default takes its place.
    expect((await load({ memory: { verify: { model: "chatgpt/gpt-5.5" } } })).config.memory.verify.model).toBe("sonnet");
    // The check runs on the Claude SDK only: any provider/model id (an OpenCode one too) gives way to the default.
    expect((await load({ memory: { verify: { model: "openai/gpt-5.5" } } })).config.memory.verify.model).toBe("sonnet");
  });

  it("takes content file roots, absolute or under ~, and drops a bad list whole", async () => {
    const { config, configIssues } = await load({ memory: { contentFileRoots: ["/Volumes/W/worktrees", "~/drafts"] } });
    expect(config.memory.contentFileRoots).toEqual(["/Volumes/W/worktrees", join(homedir(), "drafts")]);
    expect(configIssues.join("\n")).not.toContain("memory");
    for (const bad of [["relative/dir"], ["/"], ["~"], ["/a/../b"], "/not/a/list"]) {
      const r = await load({ memory: { contentFileRoots: bad } });
      expect(r.config.memory.contentFileRoots, JSON.stringify(bad)).toEqual([]);
      expect(r.configIssues.join("\n")).toContain("memory.contentFileRoots");
    }
  });
});

/**
 * The credential broker asks for secrets over chat, so it is opt-in: a missing
 * block, and a block the loader cannot read, must both leave it OFF.
 */
describe("credentialBroker", () => {
  it("is off when the block is absent", async () => {
    const { config, configIssues } = await load({});
    expect(config.credentialBroker).toEqual({ enabled: false });
    expect(configIssues.join("\n")).not.toContain("credentialBroker");
  });

  it("stays off, and says so, when the block is malformed", async () => {
    const { config, configIssues } = await load({ credentialBroker: { enabled: "yes" } });
    expect(config.credentialBroker).toEqual({ enabled: false });
    expect(configIssues.join("\n")).toContain("credentialBroker");
  });

  it("turns on only for an explicit true", async () => {
    const { config, configIssues } = await load({ credentialBroker: { enabled: true } });
    expect(config.credentialBroker).toEqual({ enabled: true });
    expect(configIssues).toEqual([]);
  });
});

describe("experimental subscription profiles", () => {
  const profiles = [1, 2, 3].map((n) => ({ name: `acct${n}`, configDir: `/profiles/${n}` }));

  it("are off by default, and configured profiles are ignored until the flag is on", async () => {
    const { config } = await load({ auth: { method: "subscription", profiles } });
    expect(config.experimental).toEqual({ subscriptionProfiles: false, subscriptionFailover: false });
    expect(config.auth.profiles).toBeUndefined();
    expect(config.auth.error).toBeNull();
  });

  it("route over any number of profiles once enabled; failover stays a separate switch", async () => {
    const { config } = await load({ auth: { method: "subscription", profiles }, experimental: { subscriptionProfiles: true } });
    expect(config.experimental).toEqual({ subscriptionProfiles: true, subscriptionFailover: false });
    expect(config.auth.profiles?.map((p) => p.name)).toEqual(["acct1", "acct2", "acct3"]);
  });
});

/**
 * `FOO=` is how a shell, a launchd plist or a `.env` file blanks a variable
 * out. It must not beat the config file: `process.env.FOO ?? file.foo` only
 * falls through on undefined, so an empty string would win and silently
 * disable a configured setting.
 *
 * Every module under test derives its paths from $HOME, so each load gets a
 * scratch HOME with the ambient env cleared (TOMO_WORKSPACE/SESSIONS_DIR and
 * any blank variable included: these tests assert the ~/.tomo defaults and the
 * exact ignored-override registry) — nothing here reads or writes the
 * developer's real ~/.tomo.
 *
 * Rows: [title, config file, env, what to read, expected]; `read` gets the
 * loaded module and its home.
 */
type EnvRow = [title: string, file: unknown, env: Record<string, string>, read: (m: ConfigModule, home: string) => unknown, expected: unknown];

describe("empty-string env overrides", () => {
  it.each<EnvRow>([
    ["keeps the configured Telegram token when TELEGRAM_BOT_TOKEN is empty",
      { channels: { telegram: { token: "file-token", allowlist: ["1"] } } }, { TELEGRAM_BOT_TOKEN: "" },
      (m) => m.config.telegramToken, "file-token"],
    ["still lets a non-empty TELEGRAM_BOT_TOKEN override the file",
      { channels: { telegram: { token: "file-token", allowlist: ["1"] } } }, { TELEGRAM_BOT_TOKEN: "env-token" },
      (m) => m.config.telegramToken, "env-token"],
    ["keeps the configured model when CLAUDE_MODEL is empty, with no config issue",
      { model: "claude-sonnet-5" }, { CLAUDE_MODEL: "" },
      (m) => [m.config.model, m.configIssues.join("\n").includes("model")], ["claude-sonnet-5", false]],
    ["still lets a non-empty CLAUDE_MODEL override the file",
      { model: "claude-sonnet-5" }, { CLAUDE_MODEL: "claude-opus-5" },
      (m) => m.config.model, "claude-opus-5"],
    ["keeps the configured city when TOMO_CITY is empty",
      { city: "Brooklyn" }, { TOMO_CITY: "" }, (m) => m.config.city, "Brooklyn"],
    ["keeps the configured locale when TOMO_LOCALE is empty",
      { locale: "zh-Hans" }, { TOMO_LOCALE: "" }, (m) => m.config.locale, "zh-Hans"],
    ["keeps the configured continuity script when TOMO_CONTINUITY_SCRIPT is empty",
      { continuityScript: { path: "/tmp/continuity.sh" } }, { TOMO_CONTINUITY_SCRIPT: "" },
      (m) => m.config.continuityScript?.path, "/tmp/continuity.sh"],
    // `FOO=" "` reaches the process as a non-empty string, but there is no
    // path in it: trimmed to "", it must not disable a configured script.
    ["treats a whitespace-only TOMO_CONTINUITY_SCRIPT as unset too",
      { continuityScript: { path: "/tmp/continuity.sh" } }, { TOMO_CONTINUITY_SCRIPT: "   " },
      (m) => m.config.continuityScript?.path, "/tmp/continuity.sh"],
    // resolve("") is the CURRENT WORKING DIRECTORY: a blank TOMO_WORKSPACE
    // taken as given would make whatever directory the daemon was launched
    // from the workspace, and sdkSessionsDir is derived from that path.
    ["keeps the default workspace when TOMO_WORKSPACE is empty",
      {}, { TOMO_WORKSPACE: "" }, (m, home) => relative(home, m.config.workspaceDir), ".tomo/workspace"],
    ["keeps the default sessions dir when SESSIONS_DIR is empty",
      {}, { SESSIONS_DIR: "" }, (m, home) => relative(home, m.config.sessionsDir), ".tomo/data/sessions"],
  ])("%s", async (_title, file, env, read, expected) => {
    const loaded = await load(file, env);
    expect(read(loaded, currentHome())).toEqual(expected);
  });

  it.each<[title: string, file: unknown, env: Record<string, string>, ignored: string[]]>([
    // The fallback is right, but it is invisible: no surface prints the
    // effective model, so the daemon logs these once at startup.
    ["records every blank override it ignored, for the startup log line",
      { model: "claude-sonnet-5", city: "Brooklyn" }, { CLAUDE_MODEL: "", TOMO_CITY: "   " }, ["CLAUDE_MODEL", "TOMO_CITY"]],
    ["records nothing when the overrides are absent or genuinely set",
      { model: "claude-sonnet-5" }, { CLAUDE_MODEL: "claude-opus-5" }, []],
    // runtime-paths.ts cannot import config.ts; it reports what it ignored on
    // its result and config.ts folds that into the same registry.
    ["records the blank path overrides too, so the startup notice names them",
      {}, { TOMO_WORKSPACE: "", SESSIONS_DIR: "  " }, ["SESSIONS_DIR", "TOMO_WORKSPACE"]],
  ])("%s", async (_title, file, env, ignored) => {
    const { ignoredEnvOverrideNames } = await load(file, env);
    expect([...ignoredEnvOverrideNames].sort()).toEqual(ignored);
  });

  it("leaves locale unset by default, so chat stays English", async () => {
    const { config, configIssues } = await load({}, {});
    expect(config.locale).toBeNull();
    expect(configIssues.join("\n")).not.toContain("locale");
  });

  it("sends proactive messages to the chat by default, takes app / app-only, and reports anything else", async () => {
    const { config: defaults, configIssues } = await load({}, {});
    expect(defaults.proactiveDelivery).toBe("chat");
    expect(configIssues.join("\n")).not.toContain("proactiveDelivery");
    expect((await load({ proactiveDelivery: "app" }, {})).config.proactiveDelivery).toBe("app");
    expect((await load({ proactiveDelivery: "app" }, { TOMO_PROACTIVE_DELIVERY: "app-only" })).config.proactiveDelivery).toBe("app-only");
    const bad = await load({ proactiveDelivery: "push" }, {});
    expect(bad.config.proactiveDelivery).toBe("chat");
    expect(bad.configIssues.join("\n")).toContain("proactiveDelivery");
  });

  it("lets TOMO_LOCALE override the file, and reports a locale Tomo does not ship", async () => {
    expect((await load({ locale: "en" }, { TOMO_LOCALE: "zh-Hans" })).config.locale).toBe("zh-Hans");
    const bad = await load({ locale: "zh-CN" }, {});
    expect(bad.config.locale).toBeNull();
    expect(bad.configIssues.join("\n")).toContain("locale");
  });

  it("renders the startup notice naming every ignored variable, and nothing when there are none", async () => {
    // `tomo start` prints this on BOTH paths — as a log line on a good boot,
    // and after the error when a config assertion fails — so the wording is
    // pinned here, where the notice is built (src/config/validate.ts).
    const withBlanks = await load({ model: "claude-sonnet-5" }, { CLAUDE_MODEL: "", TOMO_CITY: "" });
    const notice = withBlanks.ignoredEnvOverridesNotice();
    expect(notice).toMatch(/^Ignoring blank environment overrides/);
    expect(notice).toContain("CLAUDE_MODEL");
    expect(notice).toContain("TOMO_CITY");

    const clean = await load({ model: "claude-sonnet-5" }, { CLAUDE_MODEL: "claude-opus-5" });
    expect(clean.ignoredEnvOverridesNotice()).toBeUndefined();
  });
});

/**
 * `backup.dir` moves `tomo backup` off the default `~/Backups/tomo`. An
 * invalid value must not quietly become the default: that would write the
 * archive onto the very disk the setting was meant to spare. It is carried
 * as `backup.error` for `tomo backup` to refuse on.
 */
describe("backup", () => {
  it("defaults to no directory and no error", async () => {
    const { config, configIssues } = await load({});
    expect(config.backup).toEqual({ dir: null, error: null, retentionDays: 7 });
    expect(configIssues).toEqual([]);
  });

  it("expands ~ in backup.dir", async () => {
    const { config, configIssues } = await load({ backup: { dir: "~/elsewhere/backups" } });
    expect(config.backup).toEqual({ dir: join(currentHome(), "elsewhere", "backups"), error: null, retentionDays: 7 });
    expect(configIssues).toEqual([]);
  });

  it("keeps an absolute backup.dir as is", async () => {
    const { config } = await load({ backup: { dir: "/mnt/disk/backups" } });
    expect(config.backup).toEqual({ dir: "/mnt/disk/backups", error: null, retentionDays: 7 });
  });

  it("does not let a config.json that cannot be read stand for an unset backup.dir", async () => {
    const { config } = await load('{"backup": {"dir": "/mnt/disk/backups"}');
    expect(config.backup.dir).toBeNull();
    expect(config.backup.error).toContain("not valid JSON");
  });

  it("does not let a dangling config.json symlink stand for an unset backup.dir", async () => {
    // A config kept on a disk that is not mounted: existsSync says "no file".
    const { mkdtempSync, mkdirSync, rmSync, symlinkSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const home = mkdtempSync(join(tmpdir(), "tomo-config-dangling-"));
    try {
      mkdirSync(join(home, ".tomo"));
      symlinkSync(join(home, "unmounted", "config.json"), join(home, ".tomo", "config.json"));
      vi.resetModules();
      vi.stubEnv("HOME", home);
      vi.stubEnv("TOMO_HOME", undefined);
      const { config, configIssues, configFileUnreadable } = await import("../src/config.js");
      expect(config.backup.dir).toBeNull();
      expect(config.backup.error).toContain("dangling symlink");
      // Nor the daemon start on defaults: it is an issue, and a retryable one.
      expect(configIssues.join("\n")).toContain("dangling symlink");
      expect(configFileUnreadable()).toBe(true);

      // And when the dangling link is a directory on the way, not the file.
      rmSync(join(home, ".tomo"), { recursive: true });
      symlinkSync(join(home, "unmounted", ".tomo"), join(home, ".tomo"));
      vi.resetModules();
      const again = await import("../src/config.js");
      expect(again.config.backup.dir).toBeNull();
      expect(again.config.backup.error).toContain(`${join(home, ".tomo")} is a dangling symlink`);
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.skipIf(process.getuid?.() === 0)("does not read a config.json behind a folder it may not enter as no file", async () => {
    const { chmodSync } = await import("node:fs");
    await load({ model: "claude-sonnet-5" });
    const tomoDir = join(currentHome(), ".tomo");
    // A fresh load against the same home, with ~/.tomo untraversable.
    chmodSync(tomoDir, 0o000);
    try {
      vi.resetModules();
      const { config, configIssues } = await import("../src/config.js");
      expect(configIssues.join("\n")).toMatch(/config\.json could not be read: .*EACCES/);
      expect(config.backup.error).toContain("EACCES");
    } finally {
      chmodSync(tomoDir, 0o700);
    }
  });

  it("does not expand $VARIABLES in backup.dir (an unset one would quietly become \"\")", async () => {
    const { config } = await load({ backup: { dir: "~/$TOMO_TEST_UNSET_DISK/backups" } });
    expect(config.backup.dir).toBeNull();
    expect(config.backup.error).toContain("$VARIABLES");
  });

  it.each<[string, unknown]>([
    ["a relative path", { dir: "backups" }],
    ["an empty path", { dir: "  " }],
    ["a non-string", { dir: 42 }],
    ["a non-object block", "/mnt/disk"],
  ])("reports %s as an issue and as backup.error, with no directory", async (_title, raw) => {
    const { config, configIssues } = await load({ backup: raw });
    expect(config.backup.dir).toBeNull();
    expect(config.backup.error).toMatch(/^backup/);
    expect(configIssues.join("\n")).toContain("backup");
  });

  it.each<[string, Record<string, unknown> | undefined, Record<string, string>, number]>([
    ["from TOMO_BACKUP_RETENTION_DAYS", undefined, { TOMO_BACKUP_RETENTION_DAYS: "14" }, 14],
    ["from backup.retentionDays", { backup: { retentionDays: 30 } }, {}, 30],
    ["with the variable over the file", { backup: { retentionDays: 30 } }, { TOMO_BACKUP_RETENTION_DAYS: "3" }, 3],
    ["at either bound", undefined, { TOMO_BACKUP_RETENTION_DAYS: "3650" }, 3650],
    // `export TOMO_BACKUP_RETENTION_DAYS=` is how a shell profile most often unsets it.
    ["unset by a blank variable", undefined, { TOMO_BACKUP_RETENTION_DAYS: "" }, 7],
  ])("takes the retention window %s", async (_title, file, env, days) => {
    const { config, configIssues } = await load(file, env);
    expect(config.backup.retentionDays).toBe(days);
    expect(configIssues).toEqual([]);
  });

  it.each([
    // Number("7d") is NaN: every `date < NaN` is false, so nothing would ever be pruned.
    ["a typo with a unit", "7d"],
    ["words", "a week"],
    // 0 puts the cutoff at now; the backup just made is minute-granular and so older.
    ["zero, which would delete the backup it just made", "0"],
    ["negative", "-1"],
    // A units mix-up or a stray zero stops pruning as silently as NaN.
    ["past any plausible policy", "3651"],
    ["a week in milliseconds", "604800000"],
  ])("refuses %s (%j) as a config issue and keeps the default", async (_title, raw) => {
    const { config, configIssues } = await load(undefined, { TOMO_BACKUP_RETENTION_DAYS: raw });
    expect(config.backup).toEqual({ dir: null, error: null, retentionDays: 7 });
    expect(configIssues).toHaveLength(1);
    expect(configIssues[0]).toContain("TOMO_BACKUP_RETENTION_DAYS");
  });
});

describe("logs and diskGuard", () => {
  it("defaults to 50 MB × 5 log files and an 8 GB / 3 GB disk guard", async () => {
    const { config, configIssues } = await load({});
    expect(config.logs).toEqual({ maxSizeMB: 50, keep: 5 });
    expect(config.diskGuard).toEqual({ enabled: true, lowFreeGB: 8, criticalFreeGB: 3, checkMinutes: 5, path: null });
    expect(configIssues.join("\n")).not.toMatch(/logs|diskGuard/);
  });

  it("takes overrides and drops only a bad field", async () => {
    const { config, configIssues } = await load({ logs: { maxSizeMB: 20, keep: 0 }, diskGuard: { lowFreeGB: 12, checkMinutes: 0, path: "~/x" } });
    expect(config.logs).toEqual({ maxSizeMB: 20, keep: 5 });
    expect(config.diskGuard).toMatchObject({ lowFreeGB: 12, criticalFreeGB: 3, checkMinutes: 5 });
    expect(config.diskGuard.path).toMatch(/\/x$/);
    expect(config.diskGuard.path).not.toContain("~");
    expect(configIssues.join("\n")).toContain("logs.keep");
    expect(configIssues.join("\n")).toContain("diskGuard.checkMinutes");
  });

  it("refuses a critical level above the low one", async () => {
    const { config, configIssues } = await load({ diskGuard: { lowFreeGB: 2, criticalFreeGB: 5 } });
    expect(config.diskGuard).toMatchObject({ lowFreeGB: 8, criticalFreeGB: 3 });
    expect(configIssues.join("\n")).toContain("criticalFreeGB");
  });
});

describe("mcpServers validation", () => {
  it("turns a malformed mcpServers entry into a config issue, and an unset variable into a warning only", async () => {
    const { config, configIssues, mcpMissingEnvVars, mcpMissingEnvNotice } = await load({
      mcpServers: {
        typo: { cmd: "npx" },
        remote: { url: "https://example.com/mcp", headers: { Authorization: "Bearer ${TOMO_TEST_UNSET_TOKEN}" } },
      },
    });

    expect(configIssues).toEqual([
      'mcpServers["typo"]: needs a "command" (a program to run) or a "url" (a remote server) (dropping the entry)',
    ]);
    expect(Object.keys(config.mcpServers)).toEqual(["remote"]);
    expect(config.mcpAllowedTools).toEqual(["mcp__remote__*"]);
    expect(mcpMissingEnvVars).toEqual({ remote: ["TOMO_TEST_UNSET_TOKEN"] });
    expect(mcpMissingEnvNotice()).toContain("remote (TOMO_TEST_UNSET_TOKEN)");
  });
});
