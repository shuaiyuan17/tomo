/**
 * Who may write the files the CLI loads into a later session of the owner's
 * on its own (`.claude/` settings, skills, agents, commands, `.mcp.json`,
 * `CLAUDE.md`), through the hooks `sdkOptions` installs for each kind of
 * session. Every session runs under bypassPermissions, where the CLI asks
 * nobody about a write into `.claude/` (tests/cli-probe-paths.test.ts): these
 * hooks are all that keeps a group out (docs/permissions-and-privacy.md,
 * "Private memory and group turns").
 *
 * Full trust writes them: the owner, the owner's tasks, a `groupFullAccess`
 * group, an `unsandboxed` group (whose shell writes any file anyway). Every
 * other group turn is refused: its own session, summoned into the owner's,
 * and its task.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { installAgentTestHooks, mockConfig, resetConfig } from "./helpers/agent-harness.js";
import { sdkOptions, type SessionContext } from "../src/agent/sdk-options.js";
import { resolveGroupPolicy, taskAccess } from "../src/permissions/group-policy.js";
import type { GroupPolicyEntry } from "../src/permissions/policy-config.js";
import { isTaskSessionKey } from "../src/sessions/keys.js";

installAgentTestHooks();

const internalServer = { type: "sdk", name: "tomo-internal", instance: {} } as McpSdkServerConfigWithInstance;
const DM = "dm:alex";
const GROUP = "telegram:-100555";

type Answer = { hookSpecificOutput?: { permissionDecision?: string } };
type Hook = (input: Record<string, unknown>) => Promise<Answer>;

/** Refused or let through by the session's PreToolUse hooks, as the CLI merges them. */
async function verdict(context: Partial<SessionContext> & { sessionKey: string }, tool_name: string, tool_input: Record<string, unknown>): Promise<"deny" | "allow"> {
  const options = sdkOptions(internalServer, undefined, undefined, context as SessionContext) as { hooks?: { PreToolUse?: Array<{ matcher?: string; hooks: Hook[] }> } };
  for (const entry of options.hooks?.PreToolUse ?? []) {
    if (entry.matcher !== undefined && !new RegExp(`^(?:${entry.matcher})$`).test(tool_name)) continue;
    for (const hook of entry.hooks) {
      if ((await hook({ hook_event_name: "PreToolUse", tool_name, tool_input, tool_use_id: "t1" })).hookSpecificOutput?.permissionDecision === "deny") return "deny";
    }
  }
  return "allow";
}

/** What the daemon hands a session as `groupAccess` (SessionAccess.barredGroupAccess): a task's is its group's task access. */
const groupAccess: NonNullable<SessionContext["groupAccess"]> = (key) =>
  isTaskSessionKey(key) ? taskAccess(GROUP, mockConfig) : resolveGroupPolicy(key, mockConfig).barred;

const ownGroup = { sessionKey: GROUP, groupAccess };
const summoned = { sessionKey: DM, groupAccess, isOwnAudienceTurn: () => false, scopedCallerKey: () => GROUP };
const groupTask = { sessionKey: "task:s2", groupAccess, subsession: { staticPrompt: "task", groupScope: true, groupKey: GROUP } as SessionContext["subsession"] };

const cases: Array<[string, GroupPolicyEntry | "full-access" | undefined, Partial<SessionContext> & { sessionKey: string }, "deny" | "allow"]> = [
  ["the owner's own turn", undefined, { sessionKey: DM }, "allow"],
  ["the owner's task", undefined, { sessionKey: "task:s1", subsession: { staticPrompt: "task", groupScope: false } as SessionContext["subsession"] }, "allow"],
  ["a sandboxed group's own session", {}, ownGroup, "deny"],
  ["a sandboxed group summoned into the owner's session", {}, summoned, "deny"],
  ["a sandboxed group's task", { subsessions: true }, groupTask, "deny"],
  ["a work group's own session", { preset: "work", files: { write: ["~/projects"] } }, ownGroup, "deny"],
  ["an unsandboxed group's own session", { preset: "unsandboxed" }, ownGroup, "allow"],
  ["an unsandboxed group summoned", { preset: "unsandboxed" }, summoned, "allow"],
  ["an unsandboxed group's task", { preset: "unsandboxed", subsessions: true }, groupTask, "allow"],
  ["a groupFullAccess group", "full-access", { ...ownGroup, fullAccess: () => true }, "allow"],
];

const LOADED = [
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".claude/skills/x/SKILL.md",
  ".claude/agents/a.md",
  ".claude/commands/c.md",
  ".mcp.json",
  "CLAUDE.md",
  "notes/.claude/skills/x/SKILL.md",
];

describe("writes into what the CLI loads on its own", () => {
  beforeEach(() => {
    resetConfig({ agentProfiles: {} } as Partial<typeof mockConfig>);
    mkdirSync(join(mockConfig.workspaceDir, "notes"), { recursive: true });
  });

  it.each(cases)("%s", async (_name, policy, context, expected) => {
    if (policy === "full-access") mockConfig.groupFullAccess = [GROUP];
    else if (policy) mockConfig.groupPolicies = { [GROUP]: policy };
    const ws = mockConfig.workspaceDir;
    for (const file of LOADED) {
      for (const tool of ["Write", "Edit"]) {
        const input = tool === "Write" ? { file_path: join(ws, file), content: "{}" } : { file_path: join(ws, file), old_string: "a", new_string: "b" };
        expect(await verdict(context, tool, input), `${tool} ${file}`).toBe(expected);
      }
    }
    // Control: the same session writes an ordinary file, so a refusal above is about the place.
    expect(await verdict(context, "Write", { file_path: join(ws, "notes", "plain.md"), content: "x" })).toBe("allow");
  });
});
