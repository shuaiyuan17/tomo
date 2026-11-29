import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { configLoader } from "./helpers/config-loader.js";

// Every load gets a scratch HOME and a cleared ambient env (see the helper),
// so these tests never read the developer's real ~/.tomo/config.json.
const { load, home: currentHome } = configLoader("tomo-config-");

async function loadContinuityIntervalMs(value: string): Promise<number> {
  return (await load(undefined, { TOMO_CONTINUITY_INTERVAL_MINUTES: value })).config.continuityIntervalMs;
}

async function loadLiveSessionTimeoutMs(value: string): Promise<number> {
  return (await load(undefined, { TOMO_LIVE_SESSION_TIMEOUT_MS: value })).config.liveSessionTimeoutMs;
}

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

    // The fallbacks are no longer silent: each bad value is reported and the
    // daemon refuses to start. An empty env var counts as unset, not invalid.
    expect(configIssues.join("\n")).toContain("HISTORY_LIMIT");
    expect(configIssues.join("\n")).not.toContain("IMESSAGE_INBOUND_SETTLE_MS");
    expect(() => assertConfigValid()).toThrow(/HISTORY_LIMIT/);
  });

  it("parses valid numeric env vars", async () => {
    const { config } = await load(undefined, { HISTORY_LIMIT: "5" });
    expect(config.historyLimit).toBe(5);
  });

  it("clamps continuity intervals to at least one minute", async () => {
    await expect(loadContinuityIntervalMs("0.001")).resolves.toBe(60_000);
  });

  it("parses fractional continuity intervals above the minimum", async () => {
    await expect(loadContinuityIntervalMs("2.5")).resolves.toBe(150_000);
  });

  it("parses live session timeout from the environment", async () => {
    await expect(loadLiveSessionTimeoutMs("2500")).resolves.toBe(2500);
  });

  it("falls back to the default live session timeout for invalid values", async () => {
    await expect(loadLiveSessionTimeoutMs("0")).resolves.toBe(10 * 60 * 1000);
  });

  it("derives SDK session storage from TOMO_WORKSPACE", async () => {
    await expect(loadWorkspacePaths("/tmp/custom-tomo.workspace")).resolves.toEqual({
      workspaceDir: "/tmp/custom-tomo.workspace",
      sdkSessionsDir: expect.stringMatching(/\/\.claude\/projects\/-tmp-custom-tomo-workspace$/),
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

  // saveInboundFiles gates the path-only any-MIME store. It is a NEW key, so
  // it must not quietly re-enable storage for an install that already said no.
  it("defaults saveInboundFiles to saveInboundImages when unspecified", async () => {
    const on = await load({});
    expect(on.config.saveInboundImages).toBe(true);
    expect(on.config.saveInboundFiles).toBe(true);

    const off = await load({ saveInboundImages: false });
    expect(off.config.saveInboundImages).toBe(false);
    expect(off.config.saveInboundFiles).toBe(false);
  });

  it("notifies the owner of suppressed errors by default, and can be turned off", async () => {
    const on = await load({});
    expect(on.config.notifyOwnerOnSuppressedErrors).toBe(true);
    expect(on.configIssues).toEqual([]);

    const off = await load({ notifyOwnerOnSuppressedErrors: false });
    expect(off.config.notifyOwnerOnSuppressedErrors).toBe(false);
    expect(off.configIssues).toEqual([]);
  });

  it("lets saveInboundFiles be set independently of saveInboundImages", async () => {
    const { config } = await load({
      saveInboundImages: false,
      saveInboundFiles: true,
    });
    expect(config.saveInboundImages).toBe(false);
    expect(config.saveInboundFiles).toBe(true);
  });

  // maxTurns / subsessions.maxTurns / TOMO_MAX_TURNS no longer cap anything.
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

  // The BlueBubbles backend was removed on 2026-08-27, collapsing the provider
  // to a single value. Live configs on disk carry `"provider": "imsg"`, so it
  // must keep loading verbatim; an install that never set the key must end up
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

  it("derives the lcm reset threshold when only nudgeAtPct is customized", async () => {
    // nudgeAtPct below the stock reset (60): reset derives to nudgeAtPct - 10.
    const low = await load({ lcm: { nudgeAtPct: 50 } });
    expect(low.configIssues).toEqual([]);
    expect(low.config.lcm).toMatchObject({ nudgeAtPct: 50, nudgeResetPct: 40 });

    // nudgeAtPct above the stock reset: the stock reset still applies.
    const high = await load({ lcm: { nudgeAtPct: 85 } });
    expect(high.configIssues).toEqual([]);
    expect(high.config.lcm).toMatchObject({ nudgeAtPct: 85, nudgeResetPct: 60 });
  });

  it("lcm.blockSpawnAtPct: defaults to 80, follows a higher nudgeAtPct, 0/100 turn it off", async () => {
    const stock = await load({});
    expect(stock.configIssues).toEqual([]);
    expect(stock.config.lcm.blockSpawnAtPct).toBe(80);

    const high = await load({ lcm: { nudgeAtPct: 85 } });
    expect(high.configIssues).toEqual([]);
    expect(high.config.lcm.blockSpawnAtPct).toBe(85);

    for (const off of [0, 100]) {
      const r = await load({ lcm: { nudgeAtPct: 70, blockSpawnAtPct: off } });
      expect(r.configIssues).toEqual([]);
      expect(r.config.lcm.blockSpawnAtPct).toBe(off);
    }

    const ok = await load({ lcm: { nudgeAtPct: 70, blockSpawnAtPct: 70 } });
    expect(ok.configIssues).toEqual([]);
    expect(ok.config.lcm.blockSpawnAtPct).toBe(70);
  });

  it("rejects lcm.blockSpawnAtPct below nudgeAtPct, or out of range", async () => {
    const below = await load({ lcm: { nudgeAtPct: 70, blockSpawnAtPct: 60 } });
    expect(below.configIssues.join("\n")).toContain("blockSpawnAtPct must be at least nudgeAtPct");
    expect(below.config.lcm.blockSpawnAtPct).toBe(80);

    const over = await load({ lcm: { blockSpawnAtPct: 120 } });
    expect(over.configIssues.join("\n")).toContain("blockSpawnAtPct");
  });

  it("lcm.forceCompactAtPct: defaults to 95 (model sonnet), never below the spawn gate, 0/100 turn it off", async () => {
    const stock = await load({});
    expect(stock.configIssues).toEqual([]);
    expect(stock.config.lcm).toMatchObject({ forceCompactAtPct: 95, forceCompactModel: "sonnet" });

    const high = await load({ lcm: { nudgeAtPct: 96 } });
    expect(high.configIssues).toEqual([]);
    expect(high.config.lcm.forceCompactAtPct).toBe(96);

    for (const off of [0, 100]) {
      const r = await load({ lcm: { forceCompactAtPct: off } });
      expect(r.configIssues).toEqual([]);
      expect(r.config.lcm.forceCompactAtPct).toBe(off);
    }

    const below = await load({ lcm: { blockSpawnAtPct: 85, forceCompactAtPct: 80 } });
    expect(below.configIssues.join("\n")).toContain("forceCompactAtPct must be at least blockSpawnAtPct");

    const model = await load({ lcm: { forceCompactModel: "haiku", forceCompactAtPct: 90 } });
    expect(model.configIssues).toEqual([]);
    expect(model.config.lcm).toMatchObject({ forceCompactAtPct: 90, forceCompactModel: "haiku" });
  });

  it("rejects an explicitly conflicting lcm reset threshold", async () => {
    const { config, configIssues } = await load({
      lcm: { nudgeAtPct: 50, nudgeResetPct: 60 },
    });

    expect(config.lcm).toMatchObject({ nudgeAtPct: 70, nudgeResetPct: 60 });
    expect(configIssues.join("\n")).toContain("nudgeResetPct must be below nudgeAtPct");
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
    const { effectiveGroupSandbox } = await import("../src/agent/group-fs-policy.js");
    expect(effectiveGroupSandbox(config.groupSandbox, config.groupShellAllowlist).groups["group:test-1"])
      .toEqual({ extraRead: [], extraWrite: [], unsandboxed: true });
  });
});
