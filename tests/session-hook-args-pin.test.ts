/**
 * PIN: two of the arguments `sdkOptions` hands the session's tool guards that
 * tests/session-options-pin.test.ts does not make visible.
 *
 *   - `subagentTaskToolGuard`: a session with a sub-session block whose key is
 *     not a task key still gets the guard that keeps its subagents off the
 *     task tools (a task key gets it from the key alone, so the fixture's
 *     sub-session cases cannot tell the argument from `false`);
 *   - `pluginDirs`: the directories of the plugins mounted on the session
 *     reach the private-memory guard, which withholds the shell on a barred
 *     turn when one of them ships hooks.
 *
 * Both were checked on main before the arguments were lifted into
 * `sessionHookArgs`: this file reads only what main exports and passes there
 * unchanged.
 */
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { agentEnv, installAgentTestHooks, mockConfig, resetConfig } from "./helpers/agent-harness.js";
import { sdkOptions, type SessionContext } from "../src/agent/sdk-options.js";

installAgentTestHooks();

const internalServer = { type: "sdk", name: "tomo-internal", instance: {} } as unknown as McpSdkServerConfigWithInstance;

type Answer = { hookSpecificOutput?: { permissionDecision?: string; updatedInput?: unknown } };
type Hook = (input: Record<string, unknown>) => Promise<Answer>;

/** What the session's PreToolUse hooks make of one call: refused, rewritten, or left alone. */
async function verdict(context: Partial<SessionContext> & { sessionKey: string }, call: Record<string, unknown> & { tool_name: string }): Promise<"deny" | "rewritten" | "untouched"> {
  // The per-agent profile guard reads it on a subagent's call; resetConfig has no default for it.
  (mockConfig as { agentProfiles?: unknown }).agentProfiles = {};
  const options = sdkOptions(internalServer, undefined, undefined, context as SessionContext) as { hooks?: { PreToolUse?: Array<{ matcher?: string; hooks: Hook[] }> } };
  let rewritten = false;
  for (const entry of options.hooks?.PreToolUse ?? []) {
    if (entry.matcher !== undefined && !new RegExp(`^(?:${entry.matcher})$`).test(call.tool_name)) continue;
    for (const hook of entry.hooks) {
      const answer = (await hook({ hook_event_name: "PreToolUse", ...call })).hookSpecificOutput;
      if (answer?.permissionDecision === "deny") return "deny";
      if (answer?.updatedInput !== undefined) rewritten = true;
    }
  }
  return rewritten ? "rewritten" : "untouched";
}

describe("PIN (holds on main): the guard arguments sdkOptions derives from the session", () => {
  const subagentTaskCall = { tool_name: "mcp__tomo-internal__task_finish", tool_input: { report: "x" }, agent_id: "a1", agent_type: "general-purpose" };

  it("a sub-session block on a key that is not a task key still keeps its subagents off the task tools", async () => {
    resetConfig();
    const subsession = { staticPrompt: "You are a sub-session.", groupScope: false } as SessionContext["subsession"];
    expect(await verdict({ sessionKey: "dm:shuai", subsession }, subagentTaskCall)).toBe("deny");
  });

  it("an attended session's subagent is not refused by that guard", async () => {
    resetConfig();
    expect(await verdict({ sessionKey: "dm:shuai" }, subagentTaskCall)).toBe("untouched");
  });

  // The sandbox exists on macOS only: elsewhere the shell is withheld on a
  // barred turn whatever the plugins are, and the argument cannot be seen.
  const sandboxed = existsSync("/usr/bin/sandbox-exec");
  const shellCall = { tool_name: "Bash", tool_input: { command: "echo hi" } };

  function plugin(name: string, withHooks: boolean): { ref: string; isPath: boolean } {
    const dir = join(agentEnv.tmpDir, name);
    mkdirSync(join(dir, withHooks ? "hooks" : "skills"), { recursive: true });
    return { ref: dir, isPath: true };
  }

  it.runIf(sandboxed)("a group's shell call is sandboxed when no mounted plugin ships hooks", async () => {
    resetConfig();
    mockConfig.plugins = [plugin("plain-plugin", false)];
    expect(await verdict({ sessionKey: "telegram:-100123" }, shellCall)).toBe("rewritten");
  });

  it("a group's shell call is withheld when a mounted plugin ships hooks", async () => {
    resetConfig();
    mockConfig.plugins = [plugin("hooked-plugin", true)];
    expect(await verdict({ sessionKey: "telegram:-100123" }, shellCall)).toBe("deny");
  });
});
