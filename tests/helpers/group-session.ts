import { expect } from "vitest";
import { Agent, MockChannel, drainQueue, makeMsg, mockConfig, mockSdk, ownerIdentity, resetConfig } from "./agent-harness.js";
import { createTomoInternalMcpServer } from "../../src/mcp/internal-server.js";
import type { TurnAudienceRegistry } from "../../src/agent/audience.js";
import type { GroupPolicyEntry } from "../../src/permissions/policy-config.js";

// ---------------------------------------------------------------------------
// A group's session as the SDK is handed it: its tools, its tool hooks and its
// options, for the tests of what a group's policy turns on or off. Import it
// after the module mocks (agent-mocks.ts), as agent-harness.ts is.
// ---------------------------------------------------------------------------

export const DM = "dm:alex";
export const GROUP = "telegram:-100271";
export const OTHER = "telegram:-100272";
/** The workspace of the running test's config (a temp directory of its own). */
export const workspace = (): string => mockConfig.workspaceDir;

export type AgentInstance = InstanceType<typeof Agent>;
export type ToolResult = { content: Array<{ text: string }>; isError?: boolean };
type SdkTool = { name: string; handler: (args: Record<string, unknown>, extra: unknown) => Promise<ToolResult> };
type HookOutput = { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; updatedInput?: { command?: string } } };
type Hook = (input: unknown, id: string | undefined, ctx: { signal: AbortSignal }) => Promise<HookOutput | undefined>;

const started = new Set<AgentInstance>();

/** Stop every agent `boot` started (call from afterEach). */
export async function stopAll(): Promise<void> {
  for (const agent of started) await agent.stop();
  started.clear();
}

/** A started agent with the owner `alex` and these policies; `extra` is merged into the config. */
export async function boot(policies: Record<string, GroupPolicyEntry>, extra: Record<string, unknown> = {}): Promise<AgentInstance> {
  resetConfig({ identities: [ownerIdentity("alex", { telegram: "12345" })], groupPolicies: structuredClone(policies), groupFullAccess: Object.keys(policies).filter((k) => policies[k]!.preset === "owner"), ...extra });
  const agent = new Agent();
  started.add(agent);
  mockSdk.responseFn = () => new Promise(() => {});
  await agent.start();
  return agent;
}

export const registry = (agent: AgentInstance) => (agent as unknown as { turnAudiences: TurnAudienceRegistry }).turnAudiences;
export const toolsOf = (agent: AgentInstance, key: string) => (createTomoInternalMcpServer(agent, key) as unknown as { tools: SdkTool[] }).tools;
export const toolNames = (agent: AgentInstance, key: string) => toolsOf(agent, key).map((t) => t.name);
export const text = (r: ToolResult) => r.content.map((c) => c.text).join("\n");

/** One tool call on `key`, on a turn of these audiences. */
export async function call(agent: AgentInstance, key: string, audiences: string[][], name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const tool = toolsOf(agent, key).find((t) => t.name === name);
  if (!tool) return { content: [{ text: "(no such tool)" }], isError: true };
  const ids = audiences.map((a) => registry(agent).begin(key, a));
  try {
    return await tool.handler(args, {});
  } finally {
    for (const id of ids) registry(agent).end(key, id);
  }
}

/** The options the last session of `key` was built with. */
export function optionsOf(key: string): Record<string, unknown> {
  const built = mockSdk.optionsBySession.filter((o) => o.sessionKey === key).at(-1);
  expect(built, `no session was built for ${key}`).toBeDefined();
  return built!.options as Record<string, unknown>;
}

/** The session's own PreToolUse hooks on one call, as the CLI merges them: "deny" with its reason, or the rewritten command. */
export async function judge(key: string, tool_name: string, tool_input: Record<string, unknown>, audiences?: { agent: AgentInstance; of: string[][] }): Promise<{ deny: string } | { command?: string }> {
  const options = optionsOf(key) as unknown as { hooks: { PreToolUse: Array<{ hooks: Hook[] }> } };
  const ids = audiences ? audiences.of.map((a) => registry(audiences.agent).begin(key, a)) : [];
  try {
    let command: string | undefined;
    for (const entry of options.hooks.PreToolUse) {
      for (const hook of entry.hooks) {
        const out = (await hook({ hook_event_name: "PreToolUse", tool_name, tool_input }, "t1", { signal: new AbortController().signal }))?.hookSpecificOutput;
        if (out?.permissionDecision === "deny") return { deny: out.permissionDecisionReason ?? "" };
        command = out?.updatedInput?.command ?? command;
      }
    }
    return { command };
  } finally {
    for (const id of ids) registry(audiences!.agent).end(key, id);
  }
}

export const denied = (r: { deny: string } | { command?: string }): r is { deny: string } => "deny" in r;
/** The reason of a refusal, "" when the call went through. */
export const reasonOf = (r: { deny: string } | { command?: string }): string => ("deny" in r ? r.deny : "");

/** Replace the live policies, as a reload of config.json leaves them. */
export function setPolicies(policies: Record<string, GroupPolicyEntry>): void {
  mockConfig.groupPolicies = structuredClone(policies);
}

/** A Telegram channel on `agent` and a way to post into a group there (a member's message, mentioning Tomo), the queue drained after it. */
export function telegramGroup(agent: AgentInstance, chatId = GROUP.slice("telegram:".length)) {
  const tg = new MockChannel("telegram");
  agent.addChannel(tg);
  mockSdk.responseFn = () => "ok";
  return {
    tg,
    say: async (text = "hello", senderId = "777", senderName = "Member") => {
      await tg.simulateMessage(makeMsg({ chatId, isGroup: true, isMentioned: true, senderId, senderName, text }));
      await drainQueue(agent);
    },
  };
}
