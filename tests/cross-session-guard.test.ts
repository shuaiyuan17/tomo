import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { installAgentTestHooks, mockConfig, resetConfig } from "./helpers/agent-harness.js";
import { sdkOptions, type SessionContext } from "../src/agent/sdk-options.js";
import { NOT_OWN_SUBAGENT, subagentTranscriptExists } from "../src/agent/cross-session-guard.js";

// Claude Code's cross-session messaging (other local Claude sessions listed
// with ListAgents, messaged with SendMessage, and a message received starting
// a turn) is off on every Tomo session: src/agent/cross-session-guard.ts.

installAgentTestHooks();

const internalServer = { type: "sdk", name: "tomo-internal", instance: {} } as unknown as McpSdkServerConfigWithInstance;

type Hook = (input: Record<string, unknown>) => Promise<Record<string, unknown>>;
type Entry = { matcher?: string; hooks: Hook[] };

const SESSIONS: Array<[label: string, ctx: SessionContext | undefined]> = [
  ["no session context", undefined],
  ["the owner's DM", { sessionKey: "dm:shuai" }],
  ["a group", { sessionKey: "telegram:-100123" }],
  ["a group's shared turn on the DM", { sessionKey: "dm:shuai", sharedPrompt: true }],
  ["a sub-session", { sessionKey: "task:s1", subsession: { staticPrompt: "task prompt", groupScope: false } } as SessionContext],
  ["a group's sub-session", { sessionKey: "task:s2", subsession: { staticPrompt: "task prompt", groupScope: true, groupKey: "telegram:-100123" } } as SessionContext],
  ["a session on a subscription profile", { sessionKey: "dm:shuai", subscriptionProfile: { name: "work", configDir: "/tmp/claude-work" } as never }],
];

function hooksOf(opts: ReturnType<typeof sdkOptions>): Record<string, Entry[]> {
  return ((opts as { hooks?: Record<string, Entry[]> }).hooks) ?? {};
}

/** The session's hooks, run as the CLI would: every entry whose matcher takes the tool. */
function session(ctx: SessionContext | undefined) {
  const hooks = hooksOf(sdkOptions(internalServer, undefined, undefined, ctx));
  const matches = (entry: Entry, tool: string) => entry.matcher === undefined || new RegExp(`^(?:${entry.matcher})$`).test(tool);
  const run = async (event: string, tool: string | undefined, input: Record<string, unknown>) => {
    const out: Record<string, unknown>[] = [];
    for (const entry of hooks[event] ?? []) {
      if (tool !== undefined && !matches(entry, tool)) continue;
      for (const hook of entry.hooks) out.push(await hook({ hook_event_name: event, ...input }));
    }
    return out;
  };
  return {
    /** The reason any PreToolUse hook refused the SendMessage, or null. */
    async send(to: unknown, agentId?: string): Promise<string | null> {
      const outs = await run("PreToolUse", "SendMessage", { tool_name: "SendMessage", tool_input: { to, message: "hi" }, tool_use_id: "toolu_1", ...(agentId ? { agent_id: agentId, agent_type: "general-purpose" } : {}) });
      const denied = outs.map((o) => (o.hookSpecificOutput as { permissionDecision?: string; permissionDecisionReason?: string } | undefined)).find((o) => o?.permissionDecision === "deny");
      return denied?.permissionDecisionReason ?? null;
    },
    subagentStarted: (agentId: string) => run("SubagentStart", undefined, { agent_id: agentId, agent_type: "general-purpose" }),
    agentReturned: (input: Record<string, unknown>, response: unknown) => run("PostToolUse", "Agent", { tool_name: "Agent", tool_input: input, tool_response: response }),
  };
}

describe("cross-session messaging is off on every session", () => {
  it.each(SESSIONS)("%s: refuses inbound messages and is not offered ListAgents", (_label, ctx) => {
    resetConfig();
    const opts = sdkOptions(internalServer, undefined, undefined, ctx);
    expect(opts.settings).toMatchObject({ crossSessionInbound: "refuse" });
    expect(opts.disallowedTools).toContain("ListAgents");
    // SendMessage stays: it is how an interrupted subagent is resumed.
    expect(opts.disallowedTools).not.toContain("SendMessage");
    expect(hooksOf(opts).PreToolUse?.some((e) => e.matcher === "SendMessage")).toBe(true);
  });

  it.each(SESSIONS)("%s: SendMessage to anything but its own subagent is refused", async (_label, ctx) => {
    resetConfig();
    const s = session(ctx);
    for (const to of ["worker", "worker [3fa9c1]", "a1b2c3d4e5f6a7b8c", "0b4c7f2e-1d2a-4f3b-9c1e-5a6b7c8d9e0f", "https://claude.ai/code/session_abc", "uds:/tmp/cc-socks/1.sock", "", 42, undefined]) {
      expect(await s.send(to), String(to)).toBe(NOT_OWN_SUBAGENT);
    }
    // `main` is a subagent's parent: never a target of the session's own thread.
    expect(await s.send("main")).toBe(NOT_OWN_SUBAGENT);
  });
});

describe("SendMessage to the session's own subagents", () => {
  it("lets through an agent the SubagentStart hook reported, by id", async () => {
    resetConfig();
    const s = session({ sessionKey: "telegram:-100123" });
    expect(await s.send("a0f3c9e1d2b4a5c6")).toBe(NOT_OWN_SUBAGENT);
    await s.subagentStarted("a0f3c9e1d2b4a5c6");
    expect(await s.send("a0f3c9e1d2b4a5c6")).toBeNull();
    expect(await s.send("a0f3c9e1d2b4a5c7")).toBe(NOT_OWN_SUBAGENT);
  });

  it("lets through the id and the name of an Agent call that returned", async () => {
    resetConfig();
    const s = session({ sessionKey: "task:s1", subsession: { staticPrompt: "task prompt", groupScope: false } } as SessionContext);
    await s.agentReturned({ prompt: "look", name: "researcher", run_in_background: true }, { status: "async_launched", agentId: "a77e1", description: "look" });
    expect(await s.send("researcher")).toBeNull();
    expect(await s.send("a77e1")).toBeNull();
    expect(await s.send("researcher [3fa9c1]")).toBe(NOT_OWN_SUBAGENT);
  });

  it("lets a subagent reach `main`, its parent", async () => {
    resetConfig();
    (mockConfig as { agentProfiles?: unknown }).agentProfiles = {};
    const s = session({ sessionKey: "dm:shuai" });
    expect(await s.send("main", "a5")).toBeNull();
  });

  it("keeps each session's subagents its own", async () => {
    resetConfig();
    const owner = session({ sessionKey: "dm:shuai" });
    const group = session({ sessionKey: "telegram:-100123" });
    await owner.subagentStarted("aowner1");
    expect(await owner.send("aowner1")).toBeNull();
    expect(await group.send("aowner1")).toBe(NOT_OWN_SUBAGENT);
  });

  it("asks knownSubagent for an agent of an earlier process, and refuses when it throws", async () => {
    resetConfig();
    const known = vi.fn((to: string) => {
      if (to === "boom") throw new Error("unreadable");
      return to === "abefore";
    });
    const s = session({ sessionKey: "dm:shuai", knownSubagent: known });
    expect(await s.send("abefore")).toBeNull();
    expect(await s.send("other-session")).toBe(NOT_OWN_SUBAGENT);
    expect(await s.send("boom")).toBe(NOT_OWN_SUBAGENT);
    expect(known).toHaveBeenCalledWith("abefore");
  });
});

describe("subagentTranscriptExists", () => {
  it("finds an id's transcript in the session's own folder, and never reads outside it", () => {
    const dir = mkdtempSync(join(tmpdir(), "tomo-xsess-"));
    try {
      mkdirSync(join(dir, "sid-1", "subagents"), { recursive: true });
      writeFileSync(join(dir, "sid-1", "subagents", "agent-a12.jsonl"), "");
      // A file a crafted `to` would point at, if it were joined as is.
      mkdirSync(join(dir, "other", "subagents"), { recursive: true });
      writeFileSync(join(dir, "other", "subagents", "agent-x.jsonl"), "");
      expect(subagentTranscriptExists(dir, "sid-1", "a12")).toBe(true);
      expect(subagentTranscriptExists(dir, "sid-1", "a13")).toBe(false);
      expect(subagentTranscriptExists(dir, "sid-2", "a12")).toBe(false);
      expect(subagentTranscriptExists(dir, undefined, "a12")).toBe(false);
      expect(subagentTranscriptExists(dir, "sid-1", "../../other/subagents/agent-x")).toBe(false);
      expect(subagentTranscriptExists(dir, "sid-1", "a12 [3fa9c1]")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
