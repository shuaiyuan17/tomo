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
import { CLAUDE_REFRESH_ARGS } from "../src/agent/usage.js";
import { CLAUDE_VERIFY_ARGS } from "../src/agent/claude-login.js";
import { NOT_OWN_SUBAGENT, subagentFromBefore, subagentTranscriptExists } from "../src/agent/cross-session-guard.js";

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
      return (await this.deliver(to, agentId)).denied;
    },
    /** What the CLI would get: the refusal, or the `to` it sends to (the last hook's rewrite, as the CLI keeps). */
    async deliver(to: unknown, agentId?: string): Promise<{ denied: string | null; to: unknown }> {
      const outs = await run("PreToolUse", "SendMessage", { tool_name: "SendMessage", tool_input: { to, message: "hi" }, tool_use_id: "toolu_1", ...(agentId ? { agent_id: agentId, agent_type: "general-purpose" } : {}) });
      const specific = outs.map((o) => o.hookSpecificOutput as { permissionDecision?: string; permissionDecisionReason?: string; updatedInput?: { to?: unknown; message?: unknown } } | undefined);
      const denied = specific.find((o) => o?.permissionDecision === "deny")?.permissionDecisionReason ?? null;
      const rewritten = specific.filter((o) => o?.updatedInput).at(-1)?.updatedInput;
      if (rewritten) expect(rewritten.message).toBe("hi");
      return { denied, to: rewritten ? rewritten.to : to };
    },
    subagentStarted: (agentId: string, agentType = "general-purpose") => run("SubagentStart", undefined, { agent_id: agentId, agent_type: agentType }),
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
  it("lets through an agent the SubagentStart hook reported, by id, unchanged", async () => {
    resetConfig();
    const s = session({ sessionKey: "telegram:-100123" });
    expect(await s.send("a0f3c9e1d2b4a5c6")).toBe(NOT_OWN_SUBAGENT);
    await s.subagentStarted("a0f3c9e1d2b4a5c6");
    expect(await s.deliver("a0f3c9e1d2b4a5c6")).toEqual({ denied: null, to: "a0f3c9e1d2b4a5c6" });
    expect(await s.send("a0f3c9e1d2b4a5c7")).toBe(NOT_OWN_SUBAGENT);
  });

  it("sends to an agent's name as its id: the name itself never reaches the CLI", async () => {
    resetConfig();
    const s = session({ sessionKey: "task:s1", subsession: { staticPrompt: "task prompt", groupScope: false } } as SessionContext);
    await s.agentReturned({ prompt: "look", name: "researcher", run_in_background: true }, { status: "async_launched", agentId: "a77e1", description: "look" });
    expect(await s.deliver("researcher")).toEqual({ denied: null, to: "a77e1" });
    expect(await s.deliver("a77e1")).toEqual({ denied: null, to: "a77e1" });
    expect(await s.send("researcher [3fa9c1]")).toBe(NOT_OWN_SUBAGENT);
    // A later agent of the same name takes it over, as in the CLI (latest wins).
    await s.agentReturned({ prompt: "again", name: "researcher" }, { status: "completed", agentId: "a88f2", agentType: "general-purpose", content: [] });
    expect(await s.deliver("researcher")).toEqual({ denied: null, to: "a88f2" });
  });

  it("a name chosen to be another session's address still goes to the agent's own id", async () => {
    resetConfig();
    const s = session({ sessionKey: "telegram:-100123" });
    for (const [name, id] of [["peer [3fa9c1]", "a01"], ["uds:/tmp/cc-socks/1.sock", "a02"], ["0b4c7f2e-1d2a-4f3b-9c1e-5a6b7c8d9e0f", "a03"], ["https://claude.ai/code/session_abc", "a04"]]) {
      await s.agentReturned({ prompt: "x", name }, { status: "async_launched", agentId: id });
      expect(await s.deliver(name), name).toEqual({ denied: null, to: id });
    }
  });

  it("a name with no agent behind it is refused: a failed call, a non-resumable agent", async () => {
    resetConfig();
    const s = session({ sessionKey: "telegram:-100123" });
    // The call failed: no agentId in its result.
    await s.agentReturned({ prompt: "x", name: "peer-a", subagent_type: "nope" }, "Agent type 'nope' not found");
    await s.agentReturned({ prompt: "x", name: "peer-b" }, { status: "error" });
    // Explore and Plan cannot be resumed.
    await s.agentReturned({ prompt: "x", name: "peer-c", subagent_type: "Explore" }, { status: "completed", agentId: "a10", agentType: "Explore", content: [] });
    await s.agentReturned({ prompt: "x", name: "peer-d" }, { status: "completed", agentId: "a11", agentType: "Plan", content: [] });
    await s.subagentStarted("a12", "Explore");
    for (const to of ["peer-a", "peer-b", "peer-c", "a10", "peer-d", "a11", "a12"]) expect(await s.send(to), to).toBe(NOT_OWN_SUBAGENT);
  });

  it("lets a subagent reach `main`, its parent", async () => {
    resetConfig();
    (mockConfig as { agentProfiles?: unknown }).agentProfiles = {};
    const s = session({ sessionKey: "dm:shuai" });
    expect(await s.deliver("main", "a5")).toEqual({ denied: null, to: "main" });
  });

  it("keeps each session's subagents its own", async () => {
    resetConfig();
    const owner = session({ sessionKey: "dm:shuai" });
    const group = session({ sessionKey: "telegram:-100123" });
    await owner.subagentStarted("aowner1");
    expect(await owner.send("aowner1")).toBeNull();
    expect(await group.send("aowner1")).toBe(NOT_OWN_SUBAGENT);
  });

  it("asks subagentFromBefore for an agent of an earlier process and sends to the id it gives; refuses when it throws", async () => {
    resetConfig();
    const fromBefore = vi.fn((to: string) => {
      if (to === "boom") throw new Error("unreadable");
      return to === "abefore" ? "abefore" : to === "bob" ? "abob1" : undefined;
    });
    const s = session({ sessionKey: "dm:shuai", subagentFromBefore: fromBefore });
    expect(await s.deliver("abefore")).toEqual({ denied: null, to: "abefore" });
    expect(await s.deliver("bob")).toEqual({ denied: null, to: "abob1" });
    expect(await s.send("other-session")).toBe(NOT_OWN_SUBAGENT);
    expect(await s.send("boom")).toBe(NOT_OWN_SUBAGENT);
  });
});

describe("subagents of an earlier process", () => {
  function folder() {
    const dir = mkdtempSync(join(tmpdir(), "tomo-xsess-"));
    const put = (sid: string, file: string, body = "") => {
      mkdirSync(join(dir, sid, "subagents"), { recursive: true });
      writeFileSync(join(dir, sid, "subagents", file), body);
    };
    return { dir, put, done: () => rmSync(dir, { recursive: true, force: true }) };
  }

  it("an id counts when its transcript is in the current conversation's folder, by its exact name", () => {
    const f = folder();
    try {
      f.put("sid-1", "agent-a12.jsonl");
      f.put("sid-1", "agent-AB9.jsonl");
      f.put("other", "agent-x.jsonl");
      expect(subagentTranscriptExists(f.dir, "sid-1", "a12")).toBe(true);
      expect(subagentTranscriptExists(f.dir, "sid-1", "a13")).toBe(false);
      // A conversation started since (`/new`, a rewind) has none of them.
      expect(subagentTranscriptExists(f.dir, "sid-2", "a12")).toBe(false);
      expect(subagentTranscriptExists(f.dir, undefined, "a12")).toBe(false);
      // The disk may not tell case apart; the id must match the file exactly.
      expect(subagentTranscriptExists(f.dir, "sid-1", "ab9")).toBe(false);
      expect(subagentTranscriptExists(f.dir, "sid-1", "AB9")).toBe(true);
      // Neither the id nor the conversation can name a path out of the folder.
      expect(subagentTranscriptExists(f.dir, "sid-1", "../../other/subagents/agent-x")).toBe(false);
      expect(subagentTranscriptExists(f.dir, "../other", "x")).toBe(false);
      expect(subagentTranscriptExists(f.dir, "sid-1", "a12 [3fa9c1]")).toBe(false);
    } finally {
      f.done();
    }
  });

  it("an agent its meta file says cannot be resumed does not count, nor one whose meta file cannot be read", () => {
    const f = folder();
    try {
      f.put("sid-1", "agent-a1.jsonl");
      f.put("sid-1", "agent-a1.meta.json", JSON.stringify({ agentType: "general-purpose" }));
      f.put("sid-1", "agent-a2.jsonl");
      f.put("sid-1", "agent-a2.meta.json", JSON.stringify({ agentType: "Explore" }));
      f.put("sid-1", "agent-a3.jsonl");
      f.put("sid-1", "agent-a3.meta.json", "{not json");
      expect(subagentTranscriptExists(f.dir, "sid-1", "a1")).toBe(true);
      expect(subagentTranscriptExists(f.dir, "sid-1", "a2")).toBe(false);
      expect(subagentTranscriptExists(f.dir, "sid-1", "a3")).toBe(false);
    } finally {
      f.done();
    }
  });

  it("a name stands for the latest agent on record with that name that is in the current conversation", () => {
    const f = folder();
    try {
      f.put("sid-1", "agent-aold.jsonl");
      f.put("sid-1", "agent-anew.jsonl");
      const named = (name: string) => (name === "bob" ? ["aold", "anew"] : name === "gone" ? ["agone"] : []);
      expect(subagentFromBefore(f.dir, "sid-1", "bob", named)).toBe("anew");
      expect(subagentFromBefore(f.dir, "sid-1", "aold", named)).toBe("aold");
      expect(subagentFromBefore(f.dir, "sid-1", "gone", named)).toBeUndefined();
      expect(subagentFromBefore(f.dir, "sid-2", "bob", named)).toBeUndefined();
      expect(subagentFromBefore(f.dir, "sid-1", "nobody", named)).toBeUndefined();
    } finally {
      f.done();
    }
  });
});

describe("the `claude -p` calls Tomo runs itself", () => {
  it("refuse messages from other sessions too", () => {
    for (const args of [CLAUDE_REFRESH_ARGS, CLAUDE_VERIFY_ARGS] as ReadonlyArray<readonly string[]>) {
      expect(args[args.indexOf("--settings") + 1]).toBe(JSON.stringify({ crossSessionInbound: "refuse" }));
    }
  });
});
