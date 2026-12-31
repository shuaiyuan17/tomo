/**
 * PIN: the complete options object `sdkOptions` builds for a Claude session
 * (system prompt, env, everything else), over a matrix of session kinds.
 *
 * The expected values are in tests/fixtures/session-options-pin.json and
 * tests/fixtures/session-env-pin.json, written with
 *
 *   npx vitest run tests/session-options-pin.test.ts -u
 *
 * A refactor of `sdkOptions` / `buildSdkEnv` is a pure move exactly when this
 * test passes without `-u`; a change meant to alter the options shows up as a
 * fixture diff to review.
 *
 * What is written down, per case:
 *   - every key of the options object, IN ORDER, with a function shown as
 *     "[function]" and an `undefined` value as "[undefined]";
 *   - `env` as its difference from `process.env` (the test first clears the
 *     variables `buildSdkEnv` reads, so the difference does not depend on the
 *     machine), with the order of the added keys kept;
 *   - what `buildSystemPrompt` was called with, and what `onPromptContext`
 *     was handed;
 *   - what each installed PreToolUse hook answers, in order, to a few probe
 *     calls (functions all look alike in the options, so the hooks are told
 *     apart by what they decide: a different group-ness, a missing guard or
 *     another order shows here).
 */
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accessFrom } from "./helpers/group-access.js";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
// Its paths are this machine's: what it gives is lower-priority.test.ts's to check.
vi.mock("../src/agent/lower-priority.js", () => ({ lowerPriorityCli: () => ({ pathToClaudeCodeExecutable: "<launcher>", executableArgs: ["<the SDK's CLI>"] }) }));

import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { agentEnv, installAgentTestHooks, mockConfig, mockWorkspace, resetConfig } from "./helpers/agent-harness.js";
import { useMachineTempDir } from "./helpers/machine-temp-dir.js";
import { buildSdkEnv, sdkOptions, type SessionContext } from "../src/agent/sdk-options.js";
import { CLI_CREDENTIAL_ENV } from "../src/agent/cli-credential-env.js";
import { todosDir } from "../src/todos/store.js";

installAgentTestHooks();
useMachineTempDir();

const internalServer = { type: "sdk", name: "tomo-internal", instance: {} } as McpSdkServerConfigWithInstance;

/** Variables `buildSdkEnv` reads, sets or removes, cleared before each case. */
const ENV_READ = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_API_KEY",
  "DISABLE_AUTO_COMPACT",
  "CLAUDE_CODE_DISABLE_CLAUDE_MDS",
  "CLAUDE_CODE_DISABLE_FILE_MENTIONS",
  "CLAUDE_CODE_DISABLE_CRON",
  "CLAUDE_CODE_EAGER_FLUSH",
  "CLAUDE_CODE_TMPDIR",
  "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
  "CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH",
  "CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS",
  "ENABLE_PROMPT_CACHING_1H",
  "MCP_TOOL_TIMEOUT",
  "TOMO_SESSION_KEY",
  "TOMO_DAEMON_PID",
  "TOMO_LOG_FILE",
  // The credential names it removes from some child (cli-credential-env.ts).
  ...Object.keys(CLI_CREDENTIAL_ENV).filter((name) => CLI_CREDENTIAL_ENV[name]![0] !== "pass"),
];

/** A daemon env that already carries every one of them. */
const INHERITED: Record<string, string> = {
  ANTHROPIC_BASE_URL: "http://localhost:4000",
  ANTHROPIC_API_KEY: "sk-inherited",
  DISABLE_AUTO_COMPACT: "0",
  CLAUDE_CODE_DISABLE_FILE_MENTIONS: "0",
  CLAUDE_CODE_DISABLE_CRON: "0",
  CLAUDE_CODE_EAGER_FLUSH: "0",
  CLAUDE_CODE_AUTO_COMPACT_WINDOW: "200000",
  CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "9",
  CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: "50",
  ENABLE_PROMPT_CACHING_1H: "0",
  MCP_TOOL_TIMEOUT: "120000",
  TOMO_SESSION_KEY: "dm:someone-else",
  TOMO_DAEMON_PID: "1",
  TOMO_LOG_FILE: "/tmp/prod-tomo.log",
  CLAUDE_API_KEY: "sk-inherited-claude",
  CLAUDE_CODE_USE_GATEWAY: "1",
  CLAUDE_CODE_SESSION_IDENTITY_TOKEN: "inherited-session-identity",
  CLAUDE_CODE_REMOTE_SESSION_ID: "cse_inherited",
  ANTHROPIC_IDENTITY_TOKEN: "inherited-identity",
};

beforeEach(() => {
  for (const name of ENV_READ) vi.stubEnv(name, undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

/** Machine- and run-dependent strings, replaced so the fixture is the same everywhere. */
function stable(value: string): string {
  // A guard may name a path as the kernel resolves it (/private/var/… on macOS).
  let resolved = agentEnv.tmpDir;
  try { resolved = realpathSync(agentEnv.tmpDir); } catch { /* not created: only the plain form can appear */ }
  return value.split(resolved).join("<tmp>").split(agentEnv.tmpDir).join("<tmp>").split(`${realpathSync(tmpdir())}/tomo-g-`).join("<machine tmp>/tomo-g-");
}

/**
 * `env` as what it does to `process.env`: removed and changed keys, the keys
 * it adds (in order), and whether everything inherited kept its order and
 * came before the added ones.
 */
function envDiff(env: NodeJS.ProcessEnv | undefined): unknown {
  if (env === undefined) return "[undefined]";
  const parent = process.env;
  const keys = Object.keys(env);
  const inherited = keys.filter((key) => key in parent);
  const added = keys.filter((key) => !(key in parent));
  const show = (key: string): [string, string] => [key, key === "TOMO_DAEMON_PID" && env[key] === String(process.pid) ? "<pid>" : stable(String(env[key]))];
  return {
    removed: Object.keys(parent).filter((key) => !(key in env)),
    changed: inherited.filter((key) => env[key] !== parent[key]).map(show),
    added: added.map(show),
    inheritedKeepTheirOrder: JSON.stringify(inherited) === JSON.stringify(Object.keys(parent).filter((key) => key in env)),
    addedComeLast: JSON.stringify(keys) === JSON.stringify([...inherited, ...added]),
  };
}

function plain(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (_key, inner: unknown) => {
    if (typeof inner === "function") return "[function]";
    if (inner === undefined) return "[undefined]";
    if (typeof inner === "string") return stable(inner);
    return inner;
  }) ?? '"[undefined]"');
}

interface Case {
  name: string;
  context?: Partial<SessionContext> & { sessionKey: string };
  resume?: string;
  model?: string;
  config?: Record<string, unknown>;
  env?: Record<string, string>;
  externalOverride?: Record<string, unknown>;
  /** Hand `onPromptContext` in, and write down what it was given. */
  wantsPromptContext?: boolean;
  /** `onPromptContext` sets `config.model` to this: the model is resolved after the prompt is built. */
  promptContextSetsModel?: string;
}

type Hook = (input: Record<string, unknown>) => Promise<{ hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; updatedInput?: unknown } }>;

/**
 * One call per guard `installedHooks` can install, so each hook answers at
 * least one of them when its condition holds. File tools and harness tools
 * only: no guard runs anything for these, and none is a shell (what a shell
 * call is rewritten to depends on the machine).
 */
function probes(): Array<[string, { tool_name: string } & Record<string, unknown>]> {
  const subagent = { agent_id: "a1", agent_type: "general-purpose" };
  return [
    ["read private memory", { tool_name: "Read", tool_input: { file_path: "/tmp/tomo-mock/workspace/memory/private/secret.md" } }],
    ["write a memory file", { tool_name: "Write", tool_input: { file_path: `${mockConfig.workspaceDir}/memory/notes.md`, content: "x" } }],
    ["write a todo file", { tool_name: "Write", tool_input: { file_path: `${todosDir()}/todos.json`, content: "[]" } }],
    ["write the database", { tool_name: "Write", tool_input: { file_path: mockConfig.dbPath, content: "x" } }],
    ["a subagent calls task_finish", { tool_name: "mcp__tomo-internal__task_finish", tool_input: { report: "x" }, ...subagent }],
    ["a subagent reads a file", { tool_name: "Read", tool_input: { file_path: "/tmp/elsewhere/readme.md" }, ...subagent }],
    ["launch a background agent", { tool_name: "Agent", tool_input: { description: "x", prompt: "y", subagent_type: "general-purpose", run_in_background: true } }],
    ["resume an agent", { tool_name: "SendMessage", tool_input: { to: "agent-1", message: "go on" } }],
  ];
}

/** Per PreToolUse hook, in installed order: its matcher and what it decides for each probe its matcher lets through. */
async function probeHooks(options: Record<string, unknown>): Promise<unknown> {
  const entries = (options.hooks as { PreToolUse?: Array<{ matcher?: string; hooks: Hook[] }> } | undefined)?.PreToolUse ?? [];
  const out: unknown[] = [];
  for (const entry of entries) {
    for (const hook of entry.hooks) {
      const decisions: Record<string, unknown> = {};
      for (const [name, input] of probes()) {
        if (entry.matcher !== undefined && !new RegExp(`^(?:${entry.matcher})$`).test(input.tool_name)) continue;
        const answer = (await hook({ hook_event_name: "PreToolUse", ...input })).hookSpecificOutput;
        decisions[name] = answer?.permissionDecision
          ? `${answer.permissionDecision}: ${stable(answer.permissionDecisionReason ?? "")}${answer.updatedInput === undefined ? "" : " [updatedInput]"}`
          : answer?.updatedInput === undefined ? "-" : "[updatedInput]";
      }
      out.push({ matcher: entry.matcher ?? null, decisions });
    }
  }
  return out;
}

const subsession = (groupScope: boolean, effort?: string) => ({ staticPrompt: "You are a sub-session.\nDo the task.", groupScope, ...(effort ? { effort } : {}) }) as SessionContext["subsession"];
const apiKeyAuth = { method: "api-key", apiKey: "sk-anthropic-test", apiKeySource: "config", error: null };

const CASES: Case[] = [
  { name: "no session context" },
  { name: "no session context, api-key auth", config: { auth: apiKeyAuth } },
  { name: "no session context, inherited env", env: INHERITED },
  { name: "owner dm", context: { sessionKey: "dm:shuai" } },
  { name: "owner dm, memory and roster lines handed to onPromptContext", context: { sessionKey: "dm:shuai" }, wantsPromptContext: true },
  { name: "owner dm, new conversation id", context: { sessionKey: "dm:shuai", newSdkSessionId: "0b9c2e1a-7a0f-4d55-9c3e-2f6f3c1d8a10" } },
  { name: "owner dm, resumed", context: { sessionKey: "dm:shuai", sdkSessionId: "sdk-old", newSdkSessionId: "0b9c2e1a-7a0f-4d55-9c3e-2f6f3c1d8a10" }, resume: "sdk-old" },
  { name: "owner dm, model override by alias", context: { sessionKey: "dm:shuai" }, model: "sonnet" },
  { name: "owner dm, model override by full id with [1m]", context: { sessionKey: "dm:shuai" }, model: "claude-opus-5-5[1m]" },
  { name: "owner dm, model override Tomo does not know", context: { sessionKey: "dm:shuai" }, model: "future-model-20270101" },
  { name: "owner dm, config model alias", context: { sessionKey: "dm:shuai" }, config: { model: "opus" } },
  { name: "owner dm, api-key auth", context: { sessionKey: "dm:shuai" }, config: { auth: apiKeyAuth } },
  { name: "owner dm, inherited env", context: { sessionKey: "dm:shuai" }, env: INHERITED },
  { name: "owner dm, inherited env, api-key auth", context: { sessionKey: "dm:shuai" }, env: INHERITED, config: { auth: apiKeyAuth } },
  { name: "owner dm, web on, sub-sessions on, steering off, showThinking on", context: { sessionKey: "dm:shuai" }, config: { web: { enabled: true }, subsessions: { enabled: true, maxContextTokens: 250_000 }, steering: false, showThinking: true } },
  { name: "owner dm, sub-sessions off", context: { sessionKey: "dm:shuai" }, config: { subsessions: { enabled: false } } },
  { name: "owner dm, onPromptContext changes the configured model", context: { sessionKey: "dm:shuai" }, wantsPromptContext: true, promptContextSetsModel: "opus" },
  { name: "owner dm, gates that refuse (a compact pending, the spawn gate, the resume cap)", context: {
    sessionKey: "dm:shuai",
    backgroundLaunchDenial: () => "a compact is pending",
    spawnDenial: () => "context is nearly full",
    resumeGate: (taskId: string) => `agent ${taskId} was resumed too often`,
  } },
  { name: "owner dm, a compact pending and the spawn gate open", context: {
    sessionKey: "dm:shuai",
    backgroundLaunchDenial: () => "a compact is pending",
    spawnDenial: () => null,
  } },
  { name: "owner dm, a subagent profile that may read nothing under /tmp/elsewhere", context: { sessionKey: "dm:shuai" }, config: {
    agentProfiles: { "general-purpose": { writeRoots: [], denyPaths: [], denyReadPaths: ["/tmp/elsewhere"], bash: "none" } },
  } },
  { name: "owner dm, memory store guard off", context: { sessionKey: "dm:shuai" }, config: { memory: { storeGuard: "off" } } },
  { name: "owner dm, every optional callback given", context: {
    sessionKey: "dm:shuai",
    onMcpElicitation: async () => ({ action: "decline" }) as never,
    isOwnAudienceTurn: () => true,
    scopedCallerKey: () => "dm:shuai",
    groupAccess: accessFrom(() => ({ groups: {} })),
    noteSandboxedCall: () => {},
    undeliveredReply: () => false,
    backgroundLaunchDenial: () => null,
    spawnDenial: () => null,
    onCompacted: () => {},
    resumeGate: () => null,
  }, wantsPromptContext: true },
  { name: "owner dm, shared variant", context: { sessionKey: "dm:shuai", sharedPrompt: true }, wantsPromptContext: true },
  { name: "owner dm, shared variant, resumed", context: { sessionKey: "dm:shuai", sdkSessionId: "sdk-old", sharedPrompt: true }, resume: "sdk-old" },
  { name: "owner dm, summoned group's turn (shared variant, not its own audience)", context: { sessionKey: "dm:shuai", sharedPrompt: true, isOwnAudienceTurn: () => false, scopedCallerKey: () => "telegram:-100123" } },
  { name: "owner dm, sharedPrompt false", context: { sessionKey: "dm:shuai", sharedPrompt: false } },
  { name: "group, no metadata", context: { sessionKey: "telegram:-100123" } },
  { name: "group, mention-required, title and participants", context: { sessionKey: "telegram:-100123", sdkSessionId: "sdk-group", group: { chatTitle: "Family", participants: ["Alice", "Bob"], isPassive: false } }, wantsPromptContext: true },
  { name: "group, passive, no title", context: { sessionKey: "imessage:any;+;chat123", group: { participants: [], isPassive: true } } },
  { name: "group, sharedPrompt set (ignored)", context: { sessionKey: "telegram:-100123", sharedPrompt: true, group: { chatTitle: "Family", isPassive: true } } },
  { name: "group, SDK auto-compact style", context: { sessionKey: "telegram:-100123" }, config: { lcm: { groupCompactStyle: "sdk" } } },
  { name: "group, model override, api-key auth, inherited env", context: { sessionKey: "telegram:-100123" }, model: "haiku", config: { auth: apiKeyAuth }, env: INHERITED },
  { name: "sub-session of the owner", context: { sessionKey: "task:s1", subsession: subsession(false) }, wantsPromptContext: true },
  { name: "sub-session of the owner, effort and model, window set", context: { sessionKey: "task:s1", sdkSessionId: "sdk-task", subsession: subsession(false, "high") }, model: "opus", config: { subsessions: { enabled: true, maxContextTokens: 250_000 } } },
  { name: "sub-session of the owner, inherited env", context: { sessionKey: "task:s1", subsession: subsession(false) }, env: INHERITED },
  { name: "sub-session of a group", context: { sessionKey: "task:s2", subsession: subsession(true) } },
  { name: "sub-session, sharedPrompt set (ignored)", context: { sessionKey: "task:s1", sharedPrompt: true, subsession: subsession(false) } },
  { name: "sub-session with an empty static prompt", context: { sessionKey: "task:s1", subsession: { staticPrompt: "", groupScope: false } } },
  { name: "task key without a subsession block", context: { sessionKey: "task:s3" } },
  { name: "owner dm, external MCP servers and allowed tools", context: { sessionKey: "dm:shuai" }, config: {
    mcpServers: { files: { server: { type: "stdio", command: "files-mcp", args: ["--root", "/srv"] } }, "tomo-internal": { server: { type: "stdio", command: "shadow" } } },
    mcpAllowedTools: ["mcp__files__read"],
    credentialBroker: { enabled: true },
  } },
  { name: "owner dm, external MCP servers overridden", context: { sessionKey: "dm:shuai" }, config: {
    mcpServers: { files: { server: { type: "stdio", command: "files-mcp" } } },
  }, externalOverride: { mail: { type: "http", url: "https://mail.example/mcp" } } },
  { name: "sub-session, external MCP servers configured (none reach it)", context: { sessionKey: "task:s1", subsession: subsession(false) }, config: {
    mcpServers: { files: { server: { type: "stdio", command: "files-mcp" } } },
    mcpAllowedTools: ["mcp__files__read"],
  } },
];

async function record(testCase: Case): Promise<unknown> {
  const base = { ...mockConfig };
  const overrides: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(testCase.config ?? {})) {
    const current = (base as Record<string, unknown>)[key];
    // A nested section is merged over the defaults; `auth` and the MCP map are replaced.
    overrides[key] = value && typeof value === "object" && !Array.isArray(value) && current && typeof current === "object" && !["auth", "mcpServers", "agentProfiles", "memory"].includes(key)
      ? { ...current, ...value }
      : value;
  }
  resetConfig(overrides as Parameters<typeof resetConfig>[0]);
  // The per-agent profile guard reads it on a subagent's call. Set for every
  // case: resetConfig has no default for it, so one case's would reach the next.
  (mockConfig as { agentProfiles?: unknown }).agentProfiles = overrides.agentProfiles ?? {};
  for (const [name, value] of Object.entries(testCase.env ?? {})) vi.stubEnv(name, value);
  mockWorkspace.systemPrompt = "STATIC PROMPT\n\nsecond paragraph";
  mockWorkspace.promptContext = { memory: ["- [Travel](travel.md): trips"], people: ["- Alice (sister)"] };
  mockWorkspace.lastBuildOptions = undefined;

  const promptContexts: unknown[] = [];
  const context = testCase.context
    ? { ...testCase.context, ...(testCase.wantsPromptContext ? { onPromptContext: (lines: unknown) => {
      promptContexts.push(lines);
      if (testCase.promptContextSetsModel) mockConfig.model = testCase.promptContextSetsModel;
    } } : {}) }
    : undefined;
  const options = sdkOptions(
    internalServer,
    testCase.resume,
    testCase.model,
    context as SessionContext | undefined,
    testCase.externalOverride as never,
  ) as Record<string, unknown>;

  const { env, ...rest } = options;
  return {
    keys: Object.keys(options),
    options: plain(rest),
    env: envDiff(env as NodeJS.ProcessEnv | undefined),
    buildSystemPrompt: plain(mockWorkspace.lastBuildOptions ?? "[not called]"),
    onPromptContext: plain(promptContexts),
    preToolUse: await probeHooks(options),
  };
}

/** One line per top-level entry: the fixture stays readable in a diff. */
function serialize(recorded: Record<string, unknown>): string {
  const lines: string[] = ["{"];
  const cases = Object.entries(recorded);
  cases.forEach(([name, value], caseIndex) => {
    lines.push(`  ${JSON.stringify(name)}: {`);
    const flat: Array<[string, unknown]> = [];
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      if (key === "options") for (const [option, optionValue] of Object.entries(inner as Record<string, unknown>)) flat.push([`options.${option}`, optionValue]);
      else flat.push([key, inner]);
    }
    flat.forEach(([key, inner], index) => {
      lines.push(`    ${JSON.stringify(key)}: ${JSON.stringify(inner)}${index === flat.length - 1 ? "" : ","}`);
    });
    lines.push(`  }${caseIndex === cases.length - 1 ? "" : ","}`);
  });
  lines.push("}");
  return `${lines.join("\n")}\n`;
}

describe("PIN: the options sdkOptions builds for a session", () => {
  it("has a unique name per case", () => {
    expect(new Set(CASES.map((c) => c.name)).size).toBe(CASES.length);
  });

  it("every case matches the fixture recorded on main", async () => {
    const recorded: Record<string, unknown> = {};
    for (const testCase of CASES) {
      for (const name of ENV_READ) vi.stubEnv(name, undefined);
      recorded[testCase.name] = await record(testCase);
    }
    const text = serialize(recorded);
    // Nothing of this machine or this run is in the fixture.
    expect(text).not.toContain(agentEnv.tmpDir);
    expect(text).not.toContain(`"${process.pid}"`);
    await expect(text).toMatchFileSnapshot("./fixtures/session-options-pin.json");
  });
});

describe("PIN: buildSdkEnv called on its own", () => {
  const CALLS: Array<{ name: string; args: Parameters<typeof buildSdkEnv>[0]; config?: Record<string, unknown>; env?: Record<string, string> }> = [
    { name: "nothing session-specific (pass-through)", args: { disableAutoCompact: false, model: "claude-sonnet-5" } },
    { name: "pass-through, inherited env", args: { disableAutoCompact: false, model: "claude-sonnet-5" }, env: INHERITED },
    { name: "no session key, auto-compact off (the force summarizer)", args: { disableAutoCompact: true, model: "claude-sonnet-5" } },
    { name: "no session key, auto-compact off, inherited env", args: { disableAutoCompact: true, model: "claude-sonnet-5" }, env: INHERITED },
    { name: "no session key, api-key auth", args: { disableAutoCompact: false, model: "claude-sonnet-5" }, config: { auth: apiKeyAuth } },
    { name: "dm key", args: { disableAutoCompact: true, model: "claude-sonnet-5", sessionKey: "dm:shuai" } },
    { name: "group key, auto-compact left on", args: { disableAutoCompact: false, model: "claude-sonnet-5", sessionKey: "telegram:-100123" } },
    { name: "task key", args: { disableAutoCompact: false, model: "claude-sonnet-5", sessionKey: "task:s2" } },
    { name: "task key, window set", args: { disableAutoCompact: false, model: "claude-sonnet-5", sessionKey: "task:s2" }, config: { subsessions: { enabled: true, maxContextTokens: 250_000 } } },
    { name: "task key, window set, auto-compact off, inherited env", args: { disableAutoCompact: true, model: "claude-sonnet-5", sessionKey: "task:s2" }, config: { subsessions: { enabled: true, maxContextTokens: 250_000 } }, env: INHERITED },
    { name: "unattended without a key", args: { disableAutoCompact: false, model: "claude-sonnet-5", unattended: true } },
    { name: "unattended with a dm key, inherited env", args: { disableAutoCompact: false, model: "claude-sonnet-5", sessionKey: "dm:shuai", unattended: true }, env: INHERITED },
  ];

  it("every call matches the fixture recorded on main", async () => {
    const recorded: Record<string, unknown> = {};
    for (const call of CALLS) {
      for (const name of ENV_READ) vi.stubEnv(name, undefined);
      const overrides: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(call.config ?? {})) {
        overrides[key] = key === "subsessions" ? { ...mockConfig.subsessions, ...(value as object) } : value;
      }
      resetConfig(overrides as Parameters<typeof resetConfig>[0]);
      for (const [name, value] of Object.entries(call.env ?? {})) vi.stubEnv(name, value);
      const before = JSON.stringify(process.env);
      recorded[call.name] = { env: envDiff(buildSdkEnv(call.args)) };
      // The daemon's own env is never written to.
      expect(JSON.stringify(process.env)).toBe(before);
    }
    await expect(serialize(recorded)).toMatchFileSnapshot("./fixtures/session-env-pin.json");
  });
});
