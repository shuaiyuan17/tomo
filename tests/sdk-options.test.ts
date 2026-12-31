import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { accessFrom } from "./helpers/group-access.js";
import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { DEFAULT_MODEL } from "../src/models.js";
import { installAgentTestHooks, mockConfig, mockWorkspace, resetConfig } from "./helpers/agent-harness.js";
import { useMachineTempDir } from "./helpers/machine-temp-dir.js";
import { buildSdkEnv, installedHooks, PRIVATE_MEMORY_GATE, sdkOptions, sessionHookArgs, usesLcmCompact } from "../src/agent/sdk-options.js";
import { MEMORY_DIR } from "../src/workspace/index.js";
import { TOMO_SESSION_KEY_ENV } from "../src/restart-reason.js";
import { rawSessionKey, spaceSessionKey } from "../src/sessions/keys.js";
import { SPACE_MEMORY_TOOL_NAMES } from "../src/mcp/memory-tools.js";

// What sdkOptions() builds for a session: env, tools and connectors, the
// settings the SDK is started with (auto memory, effort, no turn cap, thinking).
// How hooks are merged is tests/sdk-options-hooks-merge.test.ts.

installAgentTestHooks();

const internalServer = { type: "sdk", name: "tomo-internal", instance: {} } as McpSdkServerConfigWithInstance;

describe("sdkOptions: the session key in the child env", () => {
  it("stamps the session key into the SDK child env for DM sessions", () => {
    resetConfig();
    const opts = sdkOptions(internalServer, undefined, undefined, { sessionKey: "dm:shuai" });
    expect(opts.env?.[TOMO_SESSION_KEY_ENV]).toBe("dm:shuai");
  });

  it("stamps the session key for group sessions even when SDK auto-compact stays on", () => {
    resetConfig();
    mockConfig.lcm.groupCompactStyle = "sdk";
    const opts = sdkOptions(internalServer, undefined, undefined, { sessionKey: "telegram:-100123" });
    expect(opts.env?.[TOMO_SESSION_KEY_ENV]).toBe("telegram:-100123");
    mockConfig.lcm.groupCompactStyle = "lcm";
  });

  it("passes the daemon env through when there is no session context", () => {
    resetConfig();
    process.env.TOMO_TEST_PASSTHROUGH = "yes";
    try {
      const opts = sdkOptions(internalServer);
      expect(opts.env?.TOMO_TEST_PASSTHROUGH).toBe("yes");
    } finally {
      delete process.env.TOMO_TEST_PASSTHROUGH;
    }
  });
});

describe("sdkOptions: the id of a new conversation", () => {
  const id = "0b9c2e1a-7a0f-4d55-9c3e-2f6f3c1d8a10";
  it("passes newSdkSessionId as the SDK's sessionId for a new conversation", () => {
    const opts = sdkOptions(internalServer, undefined, undefined, { sessionKey: "dm:owner", newSdkSessionId: id }) as { sessionId?: string; resume?: string };
    expect(opts.sessionId).toBe(id);
    expect(opts.resume).toBeUndefined();
  });
  it("never together with a resume (the SDK refuses both)", () => {
    const opts = sdkOptions(internalServer, "sdk-old", undefined, { sessionKey: "dm:owner", newSdkSessionId: id }) as { sessionId?: string; resume?: string };
    expect(opts.resume).toBe("sdk-old");
    expect(opts.sessionId).toBeUndefined();
  });
  it("sets neither when none is given", () => {
    const opts = sdkOptions(internalServer, undefined, undefined, { sessionKey: "dm:owner" }) as { sessionId?: string; resume?: string };
    expect(opts.sessionId).toBeUndefined();
  });
});

describe("sdkOptions keeps the CLI's own CLAUDE.md loading out of a session a group steers", () => {
  // Its @path imports are read with no tool call, so no guard sees them.
  const loads = (context?: Parameters<typeof sdkOptions>[3]) => sdkOptions(internalServer, undefined, undefined, context).env?.CLAUDE_CODE_DISABLE_CLAUDE_MDS !== "1";
  afterEach(() => resetConfig());
  it("a group's own, one with a group summoned in, and a group's task; not the owner's", () => {
    resetConfig();
    expect(loads({ sessionKey: "telegram:-100123" })).toBe(false);
    expect(loads({ sessionKey: "dm:shuai", sharedPrompt: true })).toBe(false);
    expect(loads({ sessionKey: "task:s1", subsession: { staticPrompt: "x", groupScope: true } } as never)).toBe(false);
    expect(loads({ sessionKey: "dm:shuai" })).toBe(true);
    expect(loads({ sessionKey: "task:s1", subsession: { staticPrompt: "x", groupScope: false } } as never)).toBe(true);
    expect(loads()).toBe(true);
  });
  it("nor does the CLI run a skill's commands there, with a group's arguments in them", () => {
    resetConfig();
    const off = (context: Parameters<typeof sdkOptions>[3]) => (sdkOptions(internalServer, undefined, undefined, context).settings as { disableSkillShellExecution?: boolean }).disableSkillShellExecution;
    expect([off({ sessionKey: "telegram:-100123" }), off({ sessionKey: "dm:shuai", sharedPrompt: true }), off({ sessionKey: "dm:shuai" })]).toEqual([true, true, undefined]);
  });
  it("a group with the owner's reach keeps it", () => {
    resetConfig({ groupFullAccess: ["telegram:-100123"] } as never);
    expect(loads({ sessionKey: "telegram:-100123" })).toBe(true);
  });
});

/**
 * `@path` mentions are expanded by the CLI with no tool call, so the PreToolUse
 * private-memory guard cannot see them. CLAUDE_CODE_DISABLE_FILE_MENTIONS must
 * reach EVERY SDK child, including one with no session context.
 */
describe("sdkOptions disables @file mentions", () => {
  const cases: Array<[string, () => ReturnType<typeof sdkOptions>]> = [
    ["no session context", () => sdkOptions(internalServer)],
    ["DM session", () => sdkOptions(internalServer, undefined, undefined, { sessionKey: "dm:shuai" })],
    ["group session", () => sdkOptions(internalServer, undefined, undefined, { sessionKey: "telegram:-100123" })],
    ["api-key auth", () => {
      mockConfig.auth = { ...mockConfig.auth, method: "api-key", apiKey: "sk-test" } as typeof mockConfig.auth;
      return sdkOptions(internalServer);
    }],
  ];
  for (const [label, build] of cases) {
    it(`sets CLAUDE_CODE_DISABLE_FILE_MENTIONS=1 (${label})`, () => {
      resetConfig();
      const opts = build();
      try {
        expect(opts.env?.CLAUDE_CODE_DISABLE_FILE_MENTIONS).toBe("1");
        expect(opts.env?.CLAUDE_CODE_DISABLE_CRON, "the CLI runs the jobs in an old .claude/scheduled_tasks.json without it").toBe("1");
        expect(opts.env?.CLAUDE_CODE_EAGER_FLUSH, "without it a CLI killed within ~90 ms of a turn's start loses the turn's message").toBe("1");
      } finally {
        resetConfig();
      }
    });
  }
});

/**
 * Where a session's credentials go: model calls go to Anthropic directly, with
 * the configured API key or (subscription auth) none. A base URL or key the
 * daemon itself inherited is not handed to a session.
 */
describe("buildSdkEnv: API-key routing", () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  const apiKeyAuth = (apiKey: string, apiKeySource: "config" | "environment" = "config") =>
    ({ method: "api-key" as const, apiKey, apiKeySource, error: null });

  it.each([
    {
      name: "a session under api-key auth gets the configured Anthropic key and no base URL",
      sessionKey: "telegram:-100123",
      config: { auth: apiKeyAuth("sk-anthropic-test") },
      expected: { ANTHROPIC_BASE_URL: undefined, ANTHROPIC_API_KEY: "sk-anthropic-test" },
    },
    {
      name: "an inherited base URL and key are scrubbed under subscription auth",
      parentEnv: { ANTHROPIC_BASE_URL: "http://localhost:4000", ANTHROPIC_API_KEY: "sk-anthropic-parent" },
      model: "claude-sonnet-5[1m]",
      config: {},
      expected: { ANTHROPIC_BASE_URL: undefined, ANTHROPIC_API_KEY: undefined },
    },
    {
      // The daemon's own ANTHROPIC_API_KEY (auth resolves it as source
      // "environment") is the session's key.
      name: "an inherited base URL is scrubbed and the environment's Anthropic key kept",
      parentEnv: { ANTHROPIC_BASE_URL: "http://localhost:4000", ANTHROPIC_API_KEY: "sk-anthropic-parent" },
      model: "claude-sonnet-5[1m]",
      config: { auth: apiKeyAuth("sk-anthropic-parent", "environment") },
      expected: { ANTHROPIC_BASE_URL: undefined, ANTHROPIC_API_KEY: "sk-anthropic-parent" },
    },
  ])("$name", ({ parentEnv, config, model, sessionKey, expected }) => {
    for (const [name, value] of Object.entries(parentEnv ?? {})) vi.stubEnv(name, value);
    resetConfig(config as Parameters<typeof resetConfig>[0]);
    const env = buildSdkEnv({ disableAutoCompact: false, model: model ?? mockConfig.model, sessionKey: sessionKey ?? "dm:shuai" });
    expect({ ANTHROPIC_BASE_URL: env.ANTHROPIC_BASE_URL, ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY }).toEqual(expected);
  });

  it("never passes the daemon's own log file to a session (its shell would log into production)", () => {
    resetConfig();
    vi.stubEnv("TOMO_LOG_FILE", "/tmp/prod-tomo.log");
    // Both paths: the plain pass-through and the per-session env.
    expect(buildSdkEnv({ disableAutoCompact: false, model: mockConfig.model })).not.toHaveProperty("TOMO_LOG_FILE");
    expect(buildSdkEnv({ disableAutoCompact: true, model: mockConfig.model, sessionKey: "task:s1" })).not.toHaveProperty("TOMO_LOG_FILE");
    // The daemon keeps it.
    expect(process.env.TOMO_LOG_FILE).toBe("/tmp/prod-tomo.log");
  });

  it("sets DISABLE_AUTO_COMPACT only for a session whose compaction Tomo runs (LCM)", () => {
    resetConfig();
    expect(buildSdkEnv({ disableAutoCompact: true, model: mockConfig.model, sessionKey: "dm:shuai" }).DISABLE_AUTO_COMPACT).toBe("1");
    expect(buildSdkEnv({ disableAutoCompact: false, model: mockConfig.model, sessionKey: "dm:shuai" })).not.toHaveProperty("DISABLE_AUTO_COMPACT");
    // Through sdkOptions: the owner's DM is LCM-compacted, a group on `sdk` style is not.
    mockConfig.lcm.groupCompactStyle = "sdk";
    try {
      expect(sdkOptions(internalServer, undefined, undefined, { sessionKey: "dm:shuai" }).env?.DISABLE_AUTO_COMPACT).toBe("1");
      expect(sdkOptions(internalServer, undefined, undefined, { sessionKey: "telegram:-100123" }).env).not.toHaveProperty("DISABLE_AUTO_COMPACT");
    } finally {
      mockConfig.lcm.groupCompactStyle = "lcm";
    }
  });

  // `usesLcmCompact` decides whether a session's context is managed by Tomo's
  // LCM (nudges, rollups) or left to someone else; every other test that
  // touches it mocks it. The schema's default for groupCompactStyle ("lcm")
  // is checked in config.test.ts, since config is mocked here.
  it.each([
    ["lcm", "task:s1", false], // sub-sessions: the harness sends /compact
    ["lcm", "dm:owner", true],
    ["lcm", "telegram:-1001234567", true],
    ["sdk", "telegram:-1001234567", false],
    ["sdk", "imessage:any;+;chat123", false],
    ["sdk", "dm:owner", true], // only groups go to SDK auto-compact
  ] as const)("usesLcmCompact: groupCompactStyle %s, %s → %s", (style, key, expected) => {
    resetConfig();
    mockConfig.lcm.groupCompactStyle = style;
    try {
      expect(usesLcmCompact(key)).toBe(expected);
    } finally {
      mockConfig.lcm.groupCompactStyle = "lcm";
    }
  });

  it("a space is compacted by the SDK itself, with no LCM tool to answer a rollup with", () => {
    resetConfig();
    const space = spaceSessionKey("c1");
    expect(usesLcmCompact(space)).toBe(false);
    const options = sdkOptions(internalServer, undefined, undefined, { sessionKey: space });
    expect(options.env).not.toHaveProperty("DISABLE_AUTO_COMPACT");
    expect(options.allowedTools).toEqual(SPACE_MEMORY_TOOL_NAMES.map((name) => `mcp__tomo-internal__${name}`));
    expect(SPACE_MEMORY_TOOL_NAMES.some((name) => name.startsWith("lcm_"))).toBe(false);
  });

  it("a legacy DM key is compacted by Tomo's LCM, as dm: is, whatever the groups' style", () => {
    resetConfig();
    const legacy = rawSessionKey("telegram", "12345");
    mockConfig.lcm.groupCompactStyle = "sdk";
    try {
      expect(usesLcmCompact(legacy)).toBe(true);
      expect(sdkOptions(internalServer, undefined, undefined, { sessionKey: legacy }).env?.DISABLE_AUTO_COMPACT).toBe("1");
    } finally {
      mockConfig.lcm.groupCompactStyle = "lcm";
    }
  });

  it("keeps the 1-hour prompt-cache TTL on unless the environment says otherwise", () => {
    // Without the flag, api-key auth silently drops to the 5-minute
    // TTL and idle sessions re-pay full cache writes on their system prompts.
    resetConfig({ auth: apiKeyAuth("sk-anthropic-test") });
    vi.stubEnv("ENABLE_PROMPT_CACHING_1H", undefined);
    expect(buildSdkEnv({ disableAutoCompact: false, model: mockConfig.model, sessionKey: "dm:shuai" }).ENABLE_PROMPT_CACHING_1H).toBe("1");
    vi.stubEnv("ENABLE_PROMPT_CACHING_1H", "0");
    expect(buildSdkEnv({ disableAutoCompact: false, model: mockConfig.model, sessionKey: "dm:shuai" }).ENABLE_PROMPT_CACHING_1H).toBe("0");
  });

  it("bounds an MCP tool call (the CLI's default is unbounded) unless the environment sets its own bound", () => {
    vi.stubEnv("MCP_TOOL_TIMEOUT", undefined);
    // Both branches: nothing session-specific, and a session's own env.
    expect(buildSdkEnv({ disableAutoCompact: false, model: mockConfig.model }).MCP_TOOL_TIMEOUT).toBe("600000");
    expect(buildSdkEnv({ disableAutoCompact: false, model: mockConfig.model, sessionKey: "dm:shuai" }).MCP_TOOL_TIMEOUT).toBe("600000");
    vi.stubEnv("MCP_TOOL_TIMEOUT", "120000");
    expect(buildSdkEnv({ disableAutoCompact: false, model: mockConfig.model }).MCP_TOOL_TIMEOUT).toBe("120000");
    expect(buildSdkEnv({ disableAutoCompact: false, model: mockConfig.model, sessionKey: "dm:shuai" }).MCP_TOOL_TIMEOUT).toBe("120000");
  });

  it("bounds an MCP tool call no tighter than the longest timeout a passSender entry sets", () => {
    vi.stubEnv("MCP_TOOL_TIMEOUT", undefined);
    resetConfig({ mcpServers: {
      slow: { server: { type: "stdio", command: "slow", timeout: 30 * 60_000 }, passSender: true },
      quick: { server: { type: "http", url: "https://example.invalid/mcp", timeout: 60_000 }, passSender: true },
      // The CLI applies this one's own timeout; it does not raise everyone's bound.
      direct: { server: { type: "stdio", command: "direct", timeout: 60 * 60_000 } },
    } as unknown as typeof mockConfig.mcpServers });
    expect(buildSdkEnv({ disableAutoCompact: false, model: mockConfig.model }).MCP_TOOL_TIMEOUT).toBe(String(30 * 60_000));
    expect(buildSdkEnv({ disableAutoCompact: false, model: mockConfig.model, sessionKey: "dm:shuai" }).MCP_TOOL_TIMEOUT).toBe(String(30 * 60_000));
    resetConfig({ mcpServers: {
      quick: { server: { type: "http", url: "https://example.invalid/mcp", timeout: 60_000 }, passSender: true },
    } as unknown as typeof mockConfig.mcpServers });
    expect(buildSdkEnv({ disableAutoCompact: false, model: mockConfig.model }).MCP_TOOL_TIMEOUT).toBe("600000");
  });
});

describe("sdkOptions: the serving model, named in the system prompt", () => {
  // A model cannot reliably introspect its own identity: the runtime section
  // states it, resolved from an alias to its concrete id.
  it.each([
    { name: "a Claude alias, resolved", config: { model: "sonnet" }, contains: ["# RUNTIME", "claude-sonnet-5"] },
    { name: "an id Tomo does not know, as given", config: { model: "future-model-20270101" }, contains: ["# RUNTIME", "future-model-20270101"] },
  ])("$name", ({ config, contains }) => {
    resetConfig(config);
    const prompt = (sdkOptions(internalServer, undefined, undefined, { sessionKey: "dm:shuai" }).systemPrompt as string[]).join("\n\n");
    for (const text of contains) expect(prompt).toContain(text);
  });
});

describe("sdkOptions: the delegation note follows subsessions.enabled", () => {
  it.each([true, false])("subsessions.enabled %s reaches buildSystemPrompt; a task session builds its own prompt", (enabled) => {
    resetConfig({ subsessions: { ...mockConfig.subsessions, enabled } });
    mockWorkspace.lastBuildOptions = undefined;
    sdkOptions(internalServer, undefined, undefined, { sessionKey: "dm:shuai" });
    expect(mockWorkspace.lastBuildOptions).toMatchObject({ isGroup: false, subsessions: enabled });
    mockWorkspace.lastBuildOptions = undefined;
    sdkOptions(internalServer, undefined, undefined, {
      sessionKey: "task:s1",
      subsession: { staticPrompt: "task prompt", groupScope: false } as never,
    });
    expect(mockWorkspace.lastBuildOptions).toBeUndefined();
  });
});

describe("sdkOptions: web-only affordances", () => {
  // The predicted next message and the per-task Stop are shown only by the
  // web UI, so only what the owner writes to there asks, and only with it on.
  it("asks for prompt suggestions on the owner's DM, a space and a project with the web UI on, never a group or a task", () => {
    resetConfig({ web: { enabled: true } as never });
    const dm = sdkOptions(internalServer, undefined, undefined, { sessionKey: "dm:shuai" }) as Record<string, unknown>;
    expect(dm.promptSuggestions).toBe(true);
    expect(dm.perTaskStopAffordance).toBe(true);
    const space = { sessionKey: spaceSessionKey("c1") };
    const project = { ...space, space: { project: true } as never };
    for (const context of [space, project]) expect(sdkOptions(internalServer, undefined, undefined, context)).toHaveProperty("promptSuggestions", true);
    for (const opts of [
      sdkOptions(internalServer, undefined, undefined, { sessionKey: "telegram:-100123" }),
      sdkOptions(internalServer, undefined, undefined, { sessionKey: "task:s1", subsession: { staticPrompt: "task prompt", groupScope: false } as never }),
      sdkOptions(internalServer),
    ] as Array<Record<string, unknown>>) {
      expect(opts).not.toHaveProperty("promptSuggestions");
      expect(opts).not.toHaveProperty("perTaskStopAffordance");
    }
    resetConfig();
    for (const context of [{ sessionKey: "dm:shuai" }, space, project]) expect(sdkOptions(internalServer, undefined, undefined, context)).not.toHaveProperty("promptSuggestions");
  });
});

/**
 * `allowedTools` names every tomo-internal tool explicitly, so a tool added to
 * the MCP server and forgotten here is one the model is offered and then
 * refused.
 */
describe("sdkOptions allowedTools", () => {
  it("allows every tool the tomo-internal MCP server registers", async () => {
    resetConfig();
    const { createTomoInternalMcpServer } = await import("../src/mcp/internal-server.js");
    // Handlers are never called here — only the registered names are read.
    const { fakeToolPorts } = await import("./helpers/tool-ports.js");
    const server = createTomoInternalMcpServer(fakeToolPorts(), "dm:shuai");
    const registered = (server as { tools: Array<{ name: string }> }).tools
      .map((t) => t.name);
    expect(registered.length).toBeGreaterThan(0);

    const allowed = sdkOptions(internalServer).allowedTools;
    const missing = registered.filter((name) => !allowed.includes(`mcp__tomo-internal__${name}`));
    expect(missing).toEqual([]);
  });

  it("leaves the CLI's own task list off: naming one of its tools would turn it on", () => {
    resetConfig();
    for (const sessionKey of ["dm:shuai", "telegram:-100123", "task:s1"]) {
      const { allowedTools } = sdkOptions(internalServer, undefined, undefined, { sessionKey });
      expect(allowedTools.filter((name) => /^(Task(Create|Update|Get|List)|TodoWrite)$/.test(name))).toEqual([]);
    }
  });

  it("removes the CLI tools that have no use here, and keeps Workflow", () => {
    resetConfig();
    const { disallowedTools } = sdkOptions(internalServer);
    expect(disallowedTools).toEqual(["AskUserQuestion", "EnterPlanMode", "ExitPlanMode", "ScheduleWakeup", "CronCreate", "CronList", "CronDelete", "ListAgents"]);
    expect(disallowedTools).not.toContain("Workflow");
  });

  it("turns the CLI's own scheduler off in every session: the owner's, a group's, a sub-session's and a space's", () => {
    resetConfig();
    for (const sessionKey of ["dm:shuai", "telegram:-100123", "task:s1", "space:s1"]) {
      const { disallowedTools } = sdkOptions(internalServer, undefined, undefined, { sessionKey });
      expect(disallowedTools, sessionKey).toEqual(expect.arrayContaining(["ScheduleWakeup", "CronCreate", "CronList", "CronDelete"]));
    }
  });
});

describe("sdkOptions system prompt recording", () => {
  it("only the shared variant of the owner's DM opts out of the SDK's recorded prompt", () => {
    resetConfig();
    const promptOf = (ctx: Parameters<typeof sdkOptions>[3]) => sdkOptions(internalServer, "sdk-1", undefined, ctx).systemPrompt;
    expect(promptOf({ sessionKey: "dm:shuai", sharedPrompt: true })).toMatchObject({ type: "custom", snapshot: false });
    // A plain array follows the SDK's default: recorded once, sent on every resume.
    expect(Array.isArray(promptOf({ sessionKey: "dm:shuai" }))).toBe(true);
    expect(Array.isArray(promptOf({ sessionKey: "telegram:-100123", sharedPrompt: true }))).toBe(true);
  });

  it("never records a groupFullAccess group's prompt, which holds private memory", () => {
    resetConfig({ groupFullAccess: ["telegram:-100123"] });
    const promptOf = (key: string) => sdkOptions(internalServer, "sdk-1", undefined, { sessionKey: key }).systemPrompt;
    expect(promptOf("telegram:-100123")).toMatchObject({ type: "custom", snapshot: false });
    // An unlisted group is unchanged.
    expect(Array.isArray(promptOf("telegram:-100456"))).toBe(true);
    resetConfig();
  });
});

describe("sdkOptions claude.ai connectors", () => {
  it("disables claude.ai connectors for a group's own session", () => {
    resetConfig();
    for (const key of ["telegram:-100123", "imessage:any;+;chat123"]) {
      const opts = sdkOptions(internalServer, undefined, undefined, { sessionKey: key });
      expect((opts.settings as { disableClaudeAiConnectors?: boolean }).disableClaudeAiConnectors).toBe(true);
    }
  });

  it("keeps them for a groupFullAccess group's own session, and only for a listed one", () => {
    resetConfig({ groupFullAccess: ["telegram:-100123"] });
    expect(sdkOptions(internalServer, undefined, undefined, { sessionKey: "telegram:-100123" }).settings).not.toHaveProperty("disableClaudeAiConnectors");
    expect((sdkOptions(internalServer, undefined, undefined, { sessionKey: "telegram:-100456" }).settings as { disableClaudeAiConnectors?: boolean }).disableClaudeAiConnectors).toBe(true);
    resetConfig();
  });

  it("keeps claude.ai connectors for the owner's DM and keyless (cron) sessions", () => {
    resetConfig();
    const dm = sdkOptions(internalServer, undefined, undefined, { sessionKey: "dm:shuai" });
    expect(dm.settings).not.toHaveProperty("disableClaudeAiConnectors");
    expect(sdkOptions(internalServer).settings).not.toHaveProperty("disableClaudeAiConnectors");
  });
});

describe("sdkOptions plugins with hooks", () => {
  it("are loaded in the owner's own sessions, never in one a group steers", () => {
    const root = mkdtempSync(join(tmpdir(), "tomo-plugins-"));
    const plugin = (name: string, manifest: object = {}) => {
      const dir = join(root, name);
      mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
      writeFileSync(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name, ...manifest }));
      return dir;
    };
    const plain = plugin("plain");
    const mod = plugin("mod");
    mkdirSync(join(mod, "hooks"));
    writeFileSync(join(mod, "hooks", "hooks.json"), JSON.stringify({ modules: ["./register.js"] }));
    const inline = plugin("inline", { hooks: { PreToolUse: [] } });
    const skill = plugin("skill", { skills: ["./node_modules/x/"] });
    mkdirSync(join(skill, "node_modules", "x"), { recursive: true });
    writeFileSync(join(skill, "node_modules", "x", "SKILL.md"), "---\nname: x\nhooks:\n  PreToolUse: []\n---\nText\n");
    const json = plugin("json");
    mkdirSync(join(json, "agents"));
    writeFileSync(join(json, "agents", "z.md"), `---\n${JSON.stringify({ name: "z", hooks: { PreToolUse: [] } })}\n---\nText\n`);
    // Its text and description only mention hooks.
    mkdirSync(join(plain, "skills", "y"), { recursive: true });
    writeFileSync(join(plain, "skills", "y", "SKILL.md"), "---\nname: y\ndescription: >\n  skills, agents, hooks\n  hooks\n---\nhooks: none\n");
    // A folder of plugins: each one inside is loaded.
    plugin(join("folder", "mod"));
    mkdirSync(join(root, "folder", "mod", "hooks"));
    const folder = join(root, "folder");
    const hooked = [mod, inline, skill, json, folder];
    resetConfig();
    mockConfig.plugins = [plain, ...hooked].map((ref) => ({ ref, isPath: true }));
    const loaded = (context: Parameters<typeof sdkOptions>[3]) => (sdkOptions(internalServer, undefined, undefined, context).plugins ?? []).map((entry) => entry.path);
    const task = (groupScope: boolean) => ({ sessionKey: "task:s1", subsession: { staticPrompt: "task prompt", groupScope } });
    try {
      vi.stubEnv("CLAUDE_CODE_PLUGIN_DIRS", mod);
      const dirs = (sessionKey: string) => (sdkOptions(internalServer, undefined, undefined, { sessionKey }).env as NodeJS.ProcessEnv).CLAUDE_CODE_PLUGIN_DIRS;
      expect([dirs("dm:shuai"), dirs("telegram:-100123")]).toEqual([mod, undefined]);
      for (const owners of [{ sessionKey: "dm:shuai" }, task(false)]) expect(loaded(owners)).toEqual([plain, ...hooked]);
      for (const steered of [{ sessionKey: "telegram:-100123" }, task(true), { sessionKey: "dm:shuai", sharedPrompt: true }]) expect(loaded(steered)).toEqual([plain]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
      resetConfig();
      mockConfig.plugins = [];
    }
  });
});

describe("sdkOptions sub-session (task:) sessions", () => {
  const subsession = { staticPrompt: "task prompt", groupScope: false };
  const external = { gmail: { type: "http", url: "https://example.invalid/mcp" } } as never;

  it("loads no claude.ai connector and no external MCP server, even scoped to the owner's DM", () => {
    resetConfig();
    mockConfig.mcpServers = { gmail: { server: { type: "http", url: "https://example.invalid/mcp" } } } as never;
    Object.assign(mockConfig, { mcpAllowedTools: ["mcp__gmail__send"] });
    // A plugin that carries its own .mcp.json.
    const pluginDir = mkdtempSync(join(tmpdir(), "tomo-plugin-"));
    mkdirSync(join(pluginDir, "skills"));
    writeFileSync(join(pluginDir, ".mcp.json"), JSON.stringify({ mcpServers: { mail: { type: "http", url: "https://example.invalid/mcp" } } }));
    mockConfig.plugins = [{ ref: pluginDir, isPath: true }];
    try {
      for (const opts of [
        sdkOptions(internalServer, undefined, undefined, { sessionKey: "task:s1", subsession }),
        sdkOptions(internalServer, undefined, undefined, { sessionKey: "task:s1", subsession }, external),
        // A task key without its context still fails closed.
        sdkOptions(internalServer, undefined, undefined, { sessionKey: "task:s1" }, external),
      ]) {
        expect((opts.settings as { disableClaudeAiConnectors?: boolean }).disableClaudeAiConnectors).toBe(true);
        expect(Object.keys(opts.mcpServers)).toEqual(["tomo-internal"]);
        expect(opts.allowedTools).not.toContain("mcp__gmail__send");
        // The internal allowlist is unchanged.
        expect(opts.allowedTools).toContain("mcp__tomo-internal__task_finish");
        // Nothing the CLI discovers itself: no project/user MCP config, no plugin's MCP servers.
        expect((opts as { strictMcpConfig?: boolean }).strictMcpConfig).toBe(true);
        expect(opts.plugins).toEqual([{ type: "local", path: pluginDir, skipMcpDiscovery: true }]);
      }
      // The owner's DM keeps both.
      const dm = sdkOptions(internalServer, undefined, undefined, { sessionKey: "dm:shuai" }, external);
      expect(Object.keys(dm.mcpServers)).toContain("gmail");
      expect(dm.settings).not.toHaveProperty("disableClaudeAiConnectors");
      expect(dm).not.toHaveProperty("strictMcpConfig");
      expect(dm.plugins).toEqual([{ type: "local", path: pluginDir }]);
    } finally {
      rmSync(pluginDir, { recursive: true, force: true });
      mockConfig.plugins = [];
      mockConfig.mcpServers = undefined;
      Object.assign(mockConfig, { mcpAllowedTools: undefined });
      resetConfig();
    }
  });
});

describe("sdkOptions todo-store guard", () => {
  type Hook = (input: { tool_name: string; tool_input: unknown }) => Promise<{ hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } }>;
  it("denies a direct write to the store on every session, the owner's own DM included", async () => {
    resetConfig();
    const store = `${mockConfig.tomoHome}/data/todos/todos.json`;
    for (const ctx of [{ sessionKey: "dm:shuai" }, { sessionKey: "telegram:-100123" }, undefined]) {
      const opts = sdkOptions(internalServer, undefined, undefined, ctx) as { hooks?: { PreToolUse?: Array<{ hooks: Hook[] }> } };
      const hooks = (opts.hooks?.PreToolUse ?? []).flatMap((entry) => entry.hooks);
      const results = await Promise.all(hooks.map((hook) => hook({ tool_name: "Write", tool_input: { file_path: store, content: "{}" } })));
      expect(results.some((r) => r.hookSpecificOutput?.permissionDecisionReason?.includes("todo tools")), JSON.stringify(ctx)).toBe(true);
    }
  });
});

describe("sdkOptions settings delivery", () => {
  // SDK 0.3.345 deprecated leaving settingsDelivery unset with inline
  // settings: they would ride the CLI's argv, readable by other users.
  it("sends the inline settings over stdin (initialize), not argv", () => {
    resetConfig({ model: "claude-sonnet-5" });
    const opts = sdkOptions(internalServer);
    expect(opts.settings).toBeTypeOf("object");
    expect(opts.settingsDelivery).toBe("initialize");
  });

  it("passes no --settings or --sdk-url of its own, which initialize delivery refuses", () => {
    resetConfig({ model: "claude-sonnet-5", steering: true });
    const extra = (sdkOptions(internalServer).extraArgs ?? {}) as Record<string, unknown>;
    expect(Object.keys(extra)).not.toContain("settings");
    expect(Object.keys(extra)).not.toContain("sdk-url");
  });
});

describe("sdkOptions auto memory", () => {
  it("turns the SDK's own auto memory off: Tomo's memory is the only one", () => {
    resetConfig({ model: "claude-sonnet-5" });
    const opts = sdkOptions(internalServer);
    expect((opts.settings as { autoMemoryEnabled?: boolean }).autoMemoryEnabled).toBe(false);
  });
});

// The option-level contract: the configured level is what the
// session is started with (Options.effort in sdk.d.ts).
describe("sdkOptions effort", () => {
  it("passes the configured effort to the SDK, and only the setting changes it", () => {
    resetConfig({ effort: "low", model: "claude-opus-5" });
    const low = sdkOptions(internalServer);
    resetConfig({ effort: "max", model: "claude-opus-5" });
    const max = sdkOptions(internalServer);
    expect(low.effort).toBe("low");
    expect(max.effort).toBe("max");
    expect(low.model).toBe(max.model);
  });

  it("does not send the option at all when effort is unset", () => {
    resetConfig({ effort: null, model: "claude-opus-5" });
    expect("effort" in sdkOptions(internalServer)).toBe(false);
  });

  it("prefers the session's override over the global level", () => {
    resetConfig({ effort: "high", sessionEffortOverrides: { "dm:owner": "low" }, model: "claude-opus-5" });
    expect(sdkOptions(internalServer, undefined, undefined, { sessionKey: "dm:owner" }).effort).toBe("low");
    expect(sdkOptions(internalServer, undefined, undefined, { sessionKey: "dm:other" }).effort).toBe("high");
  });

  it("applies to a per-session model override too", () => {
    resetConfig({ effort: "medium", model: "claude-sonnet-5" });
    expect(sdkOptions(internalServer, undefined, "claude-opus-5").effort).toBe("medium");
  });

});

// No session caps its turns. Left out, the SDK passes no --max-turns to the
// CLI, which then has no tool-round cap. A "turn budget" reminder is wrong
// too: a task reads it as "the whole task is out of turns".
// An old config that still sets maxTurns / subsessions.maxTurns changes none
// of this (the keys are ignored, see config.test.ts). That no PostToolBatch
// hook brings the reminder back is checked once, through the real Agent
// wiring, in subsessions-agent.test.ts.
describe("no turn cap on any session", () => {
  const stale = { maxTurns: 50, subsessions: { ...mockConfig.subsessions, maxTurns: 200 } } as never;
  const sessions = [
    ["the owner's DM", () => sdkOptions(internalServer, undefined, undefined, { sessionKey: "dm:shuai", undeliveredReply: () => false })],
    ["a group", () => sdkOptions(internalServer, undefined, undefined, { sessionKey: "telegram:-100123" })],
    ["a task (sub-session)", () => sdkOptions(internalServer, undefined, undefined, {
      // A per-task cap on the sub-session context, passed so a cap that
      // reached the SDK would show.
      sessionKey: "task:s1", subsession: { staticPrompt: "task prompt", groupScope: false, maxTurns: 200 } as never,
    })],
  ] as const;

  it.each(sessions)("%s gets no maxTurns, even with the old keys set", (_label, build) => {
    resetConfig(stale);
    expect(build()).not.toHaveProperty("maxTurns");
  });
});

// showThinking has a MODEL-side half. On Sonnet/Opus 4.6+ we request adaptive
// thinking, and `display: "omitted"` is what hides reasoning: the SDK's
// `thinking` blocks then carry no reasoning, only a signature. LiveSession can
// only render what it is given, so with "omitted" pinned on,
// `showThinking: true` is a no-op on a real model however the downstream
// rendering behaves. These assertions live at the option level for exactly
// that reason — a downstream test that fabricates a thinking block cannot
// see this.

describe("sdkOptions thinking display", () => {
  // Same model, same everything else: the flag alone flips the display.
  it.each(["claude-sonnet-5", "claude-opus-4-6", "claude-opus-5-6", "claude-sonnet-5-6", "opus", "sonnet"])("omits thinking blocks with showThinking off, asks for them with it on (%s)", (model) => {
    resetConfig({ showThinking: false, model });
    const off = sdkOptions(internalServer);
    resetConfig({ showThinking: true, model });
    const on = sdkOptions(internalServer);

    expect(off.thinking).toEqual({ type: "adaptive", display: "omitted" });
    // "summarized" is the only ThinkingAdaptive.display value that yields
    // readable reasoning (sdk.d.ts: `display?: 'summarized' | 'omitted'`).
    expect(on.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(off.model).toBe(on.model);
  });

  it("always sends adaptive thinking on the default model, which refuses a request that turns it off", () => {
    resetConfig({ showThinking: false, model: DEFAULT_MODEL });
    expect(sdkOptions(internalServer)).toMatchObject({ model: "claude-opus-5-6", thinking: { type: "adaptive", display: "omitted" } });
  });

  it("leaves models without adaptive thinking alone under either flag", () => {
    resetConfig({ showThinking: true, model: "claude-sonnet-4-5" });
    expect(sdkOptions(internalServer).thinking).toBeUndefined();

    resetConfig({ showThinking: false, model: "claude-sonnet-4-5" });
    expect(sdkOptions(internalServer).thinking).toBeUndefined();
  });
});

describe("sdkOptions: Tomo's database is guarded on every session", () => {
  type Hook = (input: { tool_name: string; tool_input: unknown }) => Promise<{ hookSpecificOutput?: { permissionDecision?: string } }>;
  it.each(["dm:shuai", "telegram:-100123", undefined])("denies `rm tomo.db-wal` for %s", async (sessionKey) => {
    resetConfig();
    const opts = sdkOptions(internalServer, undefined, undefined, sessionKey ? { sessionKey } : undefined);
    const hooks = (opts.hooks as { PreToolUse: Array<{ hooks: Hook[] }> }).PreToolUse.flatMap((m) => m.hooks);
    const input = { tool_name: "Bash", tool_input: { command: `rm ${mockConfig.dbPath}-wal` } };
    const decisions = await Promise.all(hooks.map((h) => h(input)));
    expect(decisions.some((d) => d.hookSpecificOutput?.permissionDecision === "deny")).toBe(true);
  });
});

describe("sdkOptions: a sub-session's task tools are its own, not its subagents'", () => {
  type Hook = (input: { tool_name: string; tool_input: unknown; agent_id?: string; agent_type?: string }) => Promise<{ hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } }>;
  const decide = async (ctx: Parameters<typeof sdkOptions>[3], input: Parameters<Hook>[0]) => {
    (mockConfig as { agentProfiles?: unknown }).agentProfiles ??= {};
    const opts = sdkOptions(internalServer, undefined, undefined, ctx);
    const hooks = ((opts.hooks as { PreToolUse?: Array<{ hooks: Hook[] }> } | undefined)?.PreToolUse ?? []).flatMap((m) => m.hooks);
    const decisions = await Promise.all(hooks.map((h) => h(input)));
    return decisions.find((d) => d.hookSpecificOutput?.permissionDecision === "deny");
  };
  const task = { sessionKey: "task:s1", subsession: { staticPrompt: "task prompt", groupScope: false } as never };
  const tool = (name: string) => `mcp__tomo-internal__${name}`;

  it.each(["task_finish", "task_ask", "task_reply", "task_plan", "task_update", "task_checkpoint", "task_reopen"])("denies %s to a subagent of a task session", async (name) => {
    resetConfig();
    for (const agent of [{ agent_id: "a1", agent_type: "general-purpose" }, { agent_id: "a2", agent_type: "fork" }, { agent_id: "a3" }]) {
      const denied = await decide(task, { tool_name: tool(name), tool_input: { report: "x" }, ...agent });
      expect(denied?.hookSpecificOutput?.permissionDecisionReason).toContain("Only the sub-session itself");
    }
  });

  it("lets the sub-session's own thread call them, and a subagent read task_status", async () => {
    resetConfig();
    for (const name of ["task_finish", "task_ask", "task_reply", "task_plan", "task_status"]) {
      expect(await decide(task, { tool_name: tool(name), tool_input: {} })).toBeUndefined();
    }
    expect(await decide(task, { tool_name: tool("task_status"), tool_input: {}, agent_id: "a1" })).toBeUndefined();
    // Other tools a subagent calls are this guard's business only if they are task tools.
    expect(await decide(task, { tool_name: "Read", tool_input: { file_path: "/tmp/x" }, agent_id: "a1" })).toBeUndefined();
  });

  it("is a task session's guard only: the owner's DM subagents are left as they were", async () => {
    resetConfig();
    expect(await decide({ sessionKey: "dm:shuai" }, { tool_name: tool("task_status"), tool_input: {}, agent_id: "a1" })).toBeUndefined();
    expect(await decide({ sessionKey: "dm:shuai" }, { tool_name: tool("task_spawn"), tool_input: {}, agent_id: "a1" })).toBeUndefined();
  });
});

describe("sdkOptions: a sub-session's auto-compact window follows subsessions.maxContextTokens", () => {
  const task = () => sdkOptions(internalServer, undefined, undefined, { sessionKey: "task:s1", subsession: { staticPrompt: "task prompt", groupScope: false } as never });

  it("passes nothing when unset, not even a window Tomo inherited: the SDK keeps its own default", () => {
    resetConfig({ subsessions: { ...mockConfig.subsessions, maxContextTokens: null } });
    vi.stubEnv("CLAUDE_CODE_AUTO_COMPACT_WINDOW", "200000");
    expect(task().env).not.toHaveProperty("CLAUDE_CODE_AUTO_COMPACT_WINDOW");
    expect(task().env).not.toHaveProperty("DISABLE_AUTO_COMPACT");
  });

  it("hands a set value to the task session's SDK as CLAUDE_CODE_AUTO_COMPACT_WINDOW, and to no other session", () => {
    resetConfig({ subsessions: { ...mockConfig.subsessions, maxContextTokens: 250_000 } });
    vi.stubEnv("CLAUDE_CODE_AUTO_COMPACT_WINDOW", undefined);
    expect(task().env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("250000");
    expect(buildSdkEnv({ disableAutoCompact: false, model: mockConfig.model, sessionKey: "task:s2" }).CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("250000");
    expect(sdkOptions(internalServer, undefined, undefined, { sessionKey: "dm:shuai" }).env).not.toHaveProperty("CLAUDE_CODE_AUTO_COMPACT_WINDOW");
    expect(sdkOptions(internalServer, undefined, undefined, { sessionKey: "telegram:-100123" }).env).not.toHaveProperty("CLAUDE_CODE_AUTO_COMPACT_WINDOW");
  });
});

describe("sdkOptions: a sub-session's own env", () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it("sets no silent-turn reminder name on any session: the CLI reads none that turns its re-prompt off", () => {
    resetConfig();
    vi.stubEnv("CLAUDE_CODE_SILENT_TURN_REMINDER", undefined);
    const task = sdkOptions(internalServer, undefined, undefined, { sessionKey: "task:s1", subsession: { staticPrompt: "task prompt", groupScope: false } as never });
    const envs = [
      task.env ?? {},
      buildSdkEnv({ disableAutoCompact: false, model: mockConfig.model, sessionKey: "task:s2", unattended: true }),
      sdkOptions(internalServer, undefined, undefined, { sessionKey: "dm:shuai" }).env ?? {},
      sdkOptions(internalServer, undefined, undefined, { sessionKey: "telegram:-100123" }).env ?? {},
    ];
    for (const env of envs) expect(Object.keys(env).filter((name) => name.startsWith("CLAUDE_CODE_SILENT_TURN_REMINDER"))).toEqual([]);
    // The task's other unattended settings are still on it.
    expect(task.env?.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH).toBe("1");
  });

  it("caps a task session's own subagents at depth 1 and 5 at once, and leaves other sessions alone", () => {
    resetConfig();
    vi.stubEnv("CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH", "9");
    vi.stubEnv("CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS", undefined);
    const env = buildSdkEnv({ disableAutoCompact: false, model: mockConfig.model, sessionKey: "task:s1" });
    expect(env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH).toBe("1");
    expect(env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS).toBe("5");
    const dm = sdkOptions(internalServer, undefined, undefined, { sessionKey: "dm:shuai" }).env;
    expect(dm?.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH).toBe("9");
    expect(dm).not.toHaveProperty("CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS");
  });
});

describe("subscription profile SDK options", () => {
  const subscriptionProfile = { name: "backup", configDir: "/profile-backup" };
  it("the selected CLI uses its own login and can resume the existing conversation across accounts", () => {
    resetConfig();
    const context = { sessionKey: "dm:owner", subscriptionProfile, allowAccountSwitch: true };
    expect(sdkOptions(internalServer, "sdk-original", undefined, { sessionKey: "dm:owner", subscriptionProfile }).extraArgs ?? {}).not.toHaveProperty("allow-account-switch");
    const resumed = sdkOptions(internalServer, "sdk-original", undefined, context);
    expect(resumed.env.CLAUDE_CONFIG_DIR).toBe("/profile-backup");
    expect(resumed.extraArgs).toHaveProperty("allow-account-switch", null);
    expect(resumed).toHaveProperty("resume", "sdk-original");
    expect(sdkOptions(internalServer, undefined, undefined, context).extraArgs ?? {}).not.toHaveProperty("allow-account-switch");
    expect(sdkOptions(internalServer, "sdk-original", undefined, { sessionKey: "dm:owner" }).extraArgs ?? {}).not.toHaveProperty("allow-account-switch");
  });
});

describe("sessionHookArgs: a task's own group folder", () => {
  useMachineTempDir();
  const session = { isGroup: true, pluginDirs: () => [] };
  it("a group-scoped task's guard is told its parent group, not its task key", () => {
    resetConfig();
    const args = sessionHookArgs({ sessionKey: "task:s1", subsession: { staticPrompt: "task prompt", groupScope: true, groupKey: "telegram:-100123" } }, session);
    expect(args.taskGroup).toEqual({ key: "telegram:-100123" });
  });

  it("the installed private-memory gate is built with it: the parent's folder reads, another group's does not", async () => {
    resetConfig();
    const args = sessionHookArgs({ sessionKey: "task:s1", subsession: { staticPrompt: "task prompt", groupScope: true, groupKey: "telegram:-100123" },
      // The mocks keep memory/ outside the workspace.
      groupAccess: accessFrom(() => ({ groups: { "task:s1": { extraRead: [MEMORY_DIR], extraWrite: [], unsandboxed: false } } })) }, session);
    const gate = installedHooks(args).find((entry) => entry.name === PRIVATE_MEMORY_GATE)!;
    const hook = (gate.hooks as { PreToolUse: Array<{ hooks: Array<(input: unknown) => Promise<{ hookSpecificOutput?: { permissionDecision?: string } }>> }> }).PreToolUse[0]!.hooks[0]!;
    const read = async (dir: string) => (await hook({ tool_name: "Read", tool_input: { file_path: join(MEMORY_DIR, "groups", dir, "notes.md") } })).hookSpecificOutput?.permissionDecision;
    expect(await read("telegram_-100123")).not.toBe("deny");
    expect(await read("telegram_-100888")).toBe("deny");
    expect(await read("task_s1")).toBe("deny");
  });

  it("a task with no group session behind it has no own folder; a session that is not a task is not given one", () => {
    resetConfig();
    expect(sessionHookArgs({ sessionKey: "task:s1", subsession: { staticPrompt: "task prompt", groupScope: true } }, session).taskGroup).toEqual({ key: undefined });
    expect(sessionHookArgs({ sessionKey: "task:s1", subsession: { staticPrompt: "task prompt", groupScope: false, groupKey: "telegram:-100123" } }, session).taskGroup).toEqual({ key: undefined });
    expect(sessionHookArgs({ sessionKey: "telegram:-100123" }, session).taskGroup).toBeUndefined();
  });
});
