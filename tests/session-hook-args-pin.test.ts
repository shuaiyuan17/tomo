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
 *     turn when one of them ships hooks. A session a group steers mounts no
 *     such plugin, so the argument shows on a barred turn of a session no
 *     group steers: a summoned group's turn on the owner's full prompt.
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
import { SANDBOX_EXEC_PATH } from "../src/agent/bash-sandbox.js";

installAgentTestHooks();

const internalServer = { type: "sdk", name: "tomo-internal", instance: {} } as McpSdkServerConfigWithInstance;

type Answer = { hookSpecificOutput?: { permissionDecision?: string; updatedInput?: unknown } };
type Hook = (input: Record<string, unknown>) => Promise<Answer>;

type Options = { plugins?: Array<{ path: string }>; hooks?: { PreToolUse?: Array<{ matcher?: string; hooks: Hook[] }> } };

function optionsFor(context: Partial<SessionContext> & { sessionKey: string }): Options {
  // The per-agent profile guard reads it on a subagent's call; resetConfig has no default for it.
  (mockConfig as { agentProfiles?: unknown }).agentProfiles = {};
  return sdkOptions(internalServer, undefined, undefined, context as SessionContext) as Options;
}

/** What the session's PreToolUse hooks make of one call: refused, rewritten (the last input it was rewritten to), or left alone. */
async function decide(options: Options, call: Record<string, unknown> & { tool_name: string }): Promise<{ verdict: "deny" | "rewritten" | "untouched"; input?: unknown }> {
  let input: unknown;
  for (const entry of options.hooks?.PreToolUse ?? []) {
    if (entry.matcher !== undefined && !new RegExp(`^(?:${entry.matcher})$`).test(call.tool_name)) continue;
    for (const hook of entry.hooks) {
      const answer = (await hook({ hook_event_name: "PreToolUse", ...call })).hookSpecificOutput;
      if (answer?.permissionDecision === "deny") return { verdict: "deny" };
      if (answer?.updatedInput !== undefined) input = answer.updatedInput;
    }
  }
  return input === undefined ? { verdict: "untouched" } : { verdict: "rewritten", input };
}

async function verdict(context: Partial<SessionContext> & { sessionKey: string }, call: Record<string, unknown> & { tool_name: string }): Promise<"deny" | "rewritten" | "untouched"> {
  return (await decide(optionsFor(context), call)).verdict;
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
  const sandboxed = existsSync(SANDBOX_EXEC_PATH);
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

  it("a group's session mounts no plugin that ships hooks, and its shell call is never run as it came: withheld, or wrapped in the sandbox", async () => {
    resetConfig();
    const hooked = plugin("hooked-plugin", true);
    mockConfig.plugins = [hooked];
    const options = optionsFor({ sessionKey: "telegram:-100123" });
    expect((options.plugins ?? []).map((p) => p.path)).not.toContain(hooked.ref);
    const { verdict: v, input } = await decide(options, shellCall);
    if (sandboxed) {
      expect(v).toBe("rewritten");
      expect((input as { command: string }).command).toContain(SANDBOX_EXEC_PATH);
    } else {
      expect(v).toBe("deny");
    }
  });

  const summonedTurn = { sessionKey: "dm:shuai", isOwnAudienceTurn: () => false };

  it.runIf(sandboxed)("a summoned turn on the owner's full prompt sandboxes its shell call when no mounted plugin ships hooks", async () => {
    resetConfig();
    mockConfig.plugins = [plugin("plain-plugin", false)];
    expect(await verdict(summonedTurn, shellCall)).toBe("rewritten");
  });

  it("a summoned turn on the owner's full prompt withholds its shell call when a mounted plugin ships hooks", async () => {
    resetConfig();
    const hooked = plugin("hooked-plugin", true);
    mockConfig.plugins = [hooked];
    const options = optionsFor(summonedTurn);
    expect((options.plugins ?? []).map((p) => p.path)).toContain(hooked.ref);
    expect((await decide(options, shellCall)).verdict).toBe("deny");
  });
});
