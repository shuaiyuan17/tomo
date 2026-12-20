import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// Whose a subagent is once the turn that started it is over
// (src/agent/subagent-audiences.ts): the record by itself, then through the
// Agent, every guard at once. The real CLI: tests/e2e/subagent-audience.e2e.ts.
// ---------------------------------------------------------------------------

vi.mock("node:fs", async (importOriginal) =>
  (await import("./helpers/sandbox-exec.js")).fsWithSandboxPresence(await importOriginal()));
vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, drainQueue, installAgentTestHooks, makeMsg, mockConfig, mockSdk, ownerIdentity, resetConfig } from "./helpers/agent-harness.js";
import { agentEnv } from "./helpers/agent-mocks.js";
import { sandboxPresence } from "./helpers/sandbox-exec.js";
import { SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH } from "../src/agent/bash-sandbox.js";
import { MIXED_AUDIENCE_KEY, type TurnAudienceRegistry } from "../src/agent/audience.js";
import { claudeHookCall } from "../src/agent/claude-tool-call.js";
import { SubagentAudiences } from "../src/agent/subagent-audiences.js";
import { createTomoInternalMcpServer, TOMO_INTERNAL_MCP_NAME } from "../src/mcp/internal-server.js";
import type { GroupPolicyEntry } from "../src/permissions/policy-config.js";

installAgentTestHooks();

const DM = "dm:alex";
const OWNER_CHAT = "12345";
const GROUP_CHAT = "-100271";
const GROUP = `telegram:${GROUP_CHAT}`;
const OTHER = "telegram:-100272";
const OWN_TOOL = `mcp__${TOMO_INTERNAL_MCP_NAME}__memory_read`;

describe("the record", () => {
  let dir: string;
  let path: string;
  let live: string[] | undefined;
  let clock: number;
  let calls: number;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tomo-subagents-")); path = join(dir, "data", "a.json"); live = undefined; clock = 1_000; calls = 0; });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const open = (equal: string[] = []) => new SubagentAudiences({ path, liveAudiences: () => live, ownerEquivalent: (g) => equal.includes(g), now: () => clock });
  const ask = (r: SubagentAudiences, tool_name: string, tool_input: unknown, agent_id?: string, key = DM) => {
    const tool_use_id = `c${++calls}`;
    const decision = r.gate(key, (c) => c.kind === "mcp")(claudeHookCall({ tool_name, tool_input, tool_use_id, ...(agent_id ? { agent_id } : {}) }));
    return { tool_use_id, allow: (decision as { allow: boolean }).allow };
  };
  /** A turn of `who` starts `agent`, in the order the CLI has it. */
  const start = (r: SubagentAudiences, who: string[] | undefined, agent: string, opts: { by?: string; name?: string; stream?: "first" | "late" | "never" } = {}) => {
    live = who;
    const { tool_use_id } = ask(r, "Agent", { prompt: "x", ...(opts.name ? { name: opts.name } : {}) }, opts.by);
    if (opts.stream !== "late" && opts.stream !== "never") r.matched(DM, tool_use_id, agent);
    r.started(DM, agent);
    if (opts.stream === "late") r.matched(DM, tool_use_id, agent);
    if (opts.stream !== "never") r.answered(DM, tool_use_id, false);
    live = undefined;
  };

  it.each(["first", "late", "never"] as const)("an agent keeps the turn it was started on, the owner's and a group's side by side (task_started %s)", (stream) => {
    const r = open();
    start(r, [GROUP], "g", { stream });
    start(r, ["dm"], "o", { stream });
    start(r, undefined, "cron", { stream });
    // With nothing from the stream the owner's are held to the group as well: never the other way round.
    const owners = stream === "never" ? [GROUP, "dm"] : ["dm"];
    for (const now of [undefined, ["dm"], [GROUP], [OTHER]]) {
      live = now;
      expect(r.audiencesOf(DM, "g")).toEqual([GROUP]);
    }
    live = [GROUP];
    expect([r.audiencesOf(DM, "o"), r.audiencesOf(DM, "cron")]).toEqual([owners, owners]);
  });

  it("what an agent starts is its root's, whoever has the turn by then", () => {
    const r = open();
    start(r, [GROUP], "g");
    start(r, ["dm"], "kid", { by: "g" });
    start(r, undefined, "grandkid", { by: "kid" });
    start(r, ["dm"], "o");
    start(r, [GROUP], "okid", { by: "o" });
    expect(["kid", "grandkid", "o", "okid"].map((a) => r.audiencesOf(DM, a))).toEqual([[GROUP], [GROUP], ["dm"], ["dm"]]);
  });

  it("two launches at once, the owner's and a group's: both held to both until the stream says which is which", () => {
    const r = open();
    live = [GROUP];
    const a = ask(r, "Agent", {}).tool_use_id;
    live = ["dm"];
    const b = ask(r, "Agent", {}).tool_use_id;
    r.started(DM, "x");
    r.started(DM, "y");
    expect(r.audiencesOf(DM, "x")).toEqual([GROUP, "dm"]);
    expect(r.audiencesOf(DM, "y")).toEqual([GROUP, "dm"]);
    r.matched(DM, b, "x");
    r.matched(DM, a, "y");
    expect([r.audiencesOf(DM, "x"), r.audiencesOf(DM, "y")]).toEqual([["dm"], [GROUP]]);
    // Settled: nothing said later changes it.
    r.matched(DM, a, "x");
    expect(r.audiencesOf(DM, "x")).toEqual(["dm"]);
  });

  it("a launch that came to nothing does not stay on the next agent", () => {
    const r = open();
    live = [GROUP];
    const skill = ask(r, "Skill", { skill: "x" }).tool_use_id; // does not fork
    start(r, ["dm"], "o");
    expect(r.audiencesOf(DM, "o")).toEqual(["dm"]);
    r.started(DM, "w"); // a workflow's
    expect(r.audiencesOf(DM, "w")).toEqual([GROUP]);
    r.answered(DM, skill, false);
    expect(r.audiencesOf(DM, "w")).toEqual(["dm"]);
    live = [GROUP];
    ask(r, "Skill", { skill: "x" });
    clock += 10 * 60_000;
    r.started(DM, "w2");
    expect(r.audiencesOf(DM, "w2")).toEqual([GROUP]); // the group has the turn, and nobody ran a workflow
  });

  it("a launch that succeeded with nothing from the stream keeps whoever may have come of it; one that failed does not", () => {
    const r = open();
    live = ["dm"];
    ask(r, "Workflow", {});
    for (const [agent, failed, expected] of [["a", false, [GROUP]], ["b", true, ["dm"]]] as const) {
      live = [GROUP];
      const { tool_use_id } = ask(r, "Agent", {});
      r.started(DM, agent);
      r.answered(DM, tool_use_id, failed);
      expect(r.audiencesOf(DM, agent), agent).toEqual(expected);
    }
  });

  it("a workflow's agents, which no launch announces, are the owner's, and take nobody else's launch", () => {
    const r = open();
    r.noteGroupTurn(DM, [GROUP]);
    live = ["dm"];
    ask(r, "Workflow", {});
    start(r, [GROUP], "g");
    live = undefined;
    const { tool_use_id } = ask(r, "Agent", {}, "g");
    r.started(DM, "w");
    r.started(DM, "kid");
    r.matched(DM, tool_use_id, "kid");
    live = [GROUP];
    r.started(DM, "w2");
    expect(["w", "kid", "w2"].map((a) => r.audiencesOf(DM, a))).toEqual([["dm"], [GROUP], ["dm"]]);
  });

  it("resumed, in this run or after a restart, it stays what it was, whoever resumes it", () => {
    let r = open();
    r.noteGroupTurn(DM, [GROUP]);
    start(r, [GROUP], "g", { name: "bob" });
    start(r, ["dm"], "o");
    for (let run = 0; run < 2; run++) {
      live = ["dm"];
      for (const to of ["g", "bob", "o"]) {
        const { tool_use_id, allow } = ask(r, "SendMessage", { to, message: "go on" });
        expect(allow).toBe(true);
        r.matched(DM, tool_use_id, to === "o" ? "o" : "g");
        r.started(DM, to === "o" ? "o" : "g");
      }
      live = undefined;
      expect([r.audiencesOf(DM, "g"), r.audiencesOf(DM, "o")]).toEqual([[GROUP], ["dm"]]);
      r = open();
    }
  });

  it("a group may go on with its own agents and nobody else's", () => {
    const r = open();
    start(r, [GROUP], "g", { name: "bob" });
    start(r, [GROUP], "g2", { name: "twin" });
    start(r, ["dm"], "o", { name: "twin" });
    start(r, ["dm"], "o2", { name: "ann" });
    start(r, [OTHER], "h");
    start(r, [GROUP, "dm"], "batch");
    // A group's agent named "main": the name is still the conversation's, never the agent's, on a group's turn.
    start(r, [GROUP], "g3", { name: "main" });
    const sends = (who: string[] | undefined, agent?: string) => { live = who; return ["g", "bob", "twin", "o", "ann", "h", "batch", "someone [1]", "main", ""].filter((to) => ask(r, "SendMessage", { to }, agent).allow); };
    expect(sends([GROUP])).toEqual(["g", "bob"]);
    expect(sends([GROUP, "dm"])).toEqual(["g", "bob", "batch"]);
    expect(sends([GROUP, OTHER])).toEqual([]);
    expect(sends(undefined, "g")).toEqual(["g", "bob"]);
    expect(sends(undefined, "g3")).toEqual(["g", "bob"]);
    expect(sends(["dm"])).toHaveLength(10);
    // The owner's agent, also while the group has the turn.
    expect(sends([GROUP], "o")).toHaveLength(10);
  });

  it("an agent nobody can be named for is nobody's on a session that has had a group's turn, and the owner's on any other", () => {
    let r = open();
    expect(r.audiencesOf(DM, "old")).toBeUndefined();
    r.noteGroupTurn(DM, ["dm"]);
    expect(r.audiencesOf(DM, "old")).toBeUndefined();
    r.noteGroupTurn(DM, [GROUP]);
    r = open();
    expect(r.audiencesOf(DM, "old")).toEqual([MIXED_AUDIENCE_KEY]);
    // Resumed by the owner, whatever else is being started.
    live = ["dm"];
    const { tool_use_id } = ask(r, "SendMessage", { to: "old2" });
    r.matched(DM, tool_use_id, "old2");
    r.started(DM, "old2");
    expect(r.audiencesOf(DM, "old2")).toEqual([MIXED_AUDIENCE_KEY]);
    // One that starts now, of a tool no group's turn has: the owner's.
    ask(r, "SendMessage", { to: "main" }, "workflow");
    r.started(DM, "fresh");
    expect(r.audiencesOf(DM, "fresh")).toEqual(["dm"]);
    // Not seen to start: what is being started meanwhile is no answer.
    ask(r, "Skill", {});
    expect(r.audiencesOf(DM, "old3")).toEqual(["dm", MIXED_AUDIENCE_KEY]);
    // A group's own session has one scope.
    expect(r.audiencesOf(GROUP, "any")).toBeUndefined();
  });

  it("a damaged record, and one that cannot be read, make no agent the owner's", () => {
    let r = open();
    start(r, ["dm"], "o");
    writeFileSync(path, "{");
    r = open();
    expect(r.audiencesOf(DM, "o")).toEqual([MIXED_AUDIENCE_KEY]);
    expect(readdirSync(join(dir, "data")).some((f) => f.includes(".broken-"))).toBe(true);
    // And that is remembered, with nothing else recorded since.
    writeFileSync(path, "{");
    open();
    expect(open().audiencesOf(DM, "o2")).toEqual([MIXED_AUDIENCE_KEY]);
    chmodSync(path, 0);
    expect(open().audiencesOf(DM, "o3")).toEqual([MIXED_AUDIENCE_KEY]);
    // The unreadable file is moved aside as it is, not written over by the next record.
    const aside = readdirSync(join(dir, "data")).filter((f) => f.includes(".broken-")).map((f) => statSync(join(dir, "data", f)).mode & 0o777);
    expect(aside).toContain(0);
  });

  it("a group that is the owner's equal has nothing to keep", () => {
    const r = open([GROUP]);
    start(r, [GROUP], "g");
    expect(r.audiencesOf(DM, "g")).toEqual([GROUP]);
    expect(ask(r, "mcp__x__y", {}, "g").allow).toBe(true);
    start(r, [GROUP, "dm"], "batch");
    expect(r.audiencesOf(DM, "batch")).toEqual(["dm"]);
    // Taken off the list, it is a group like any other again.
    expect(open().audiencesOf(DM, "g")).toEqual([GROUP]);
  });

  it("does not grow without end, and what it lets go of is not the owner's", () => {
    const r = open();
    r.noteGroupTurn(DM, [GROUP]);
    start(r, [GROUP], "first");
    for (let i = 0; i < 1000; i++) start(r, ["dm"], `a${i}`);
    expect((JSON.parse(readFileSync(path, "utf8")) as { agents: unknown[] }).agents).toHaveLength(1000);
    expect(r.audiencesOf(DM, "first")).toEqual([MIXED_AUDIENCE_KEY]);
  }, 30_000);

  it("Tomo's own tools answer a group's agent only while a turn that holds it is live, also between the gate and the call", () => {
    const r = open();
    start(r, [GROUP], "g");
    live = [GROUP];
    const { tool_use_id, allow } = ask(r, "mcp__x__y", {}, "g");
    expect(allow).toBe(true);
    live = ["dm"];
    expect(r.ownToolRefusal(DM, tool_use_id)).toContain("that turn is over");
    expect(ask(r, "mcp__x__y", {}, "g").allow).toBe(false);
    live = [GROUP, "dm"];
    const again = ask(r, "mcp__x__y", {}, "g");
    expect(again.allow).toBe(true);
    expect(r.ownToolRefusal(DM, again.tool_use_id)).toBeNull();
    // A runtime that does not say which call it is: judged by those still out.
    ask(r, "mcp__x__y", {}, "g");
    live = undefined;
    expect(r.ownToolRefusal(DM, undefined)).not.toBeNull();
    // The main thread's calls, and the owner's agents', are never held up.
    expect(r.ownToolRefusal(DM, "c9999")).toBeNull();
    expect(ask(r, "mcp__x__y", {}).allow).toBe(true);
  });
});

type AgentInstance = InstanceType<typeof Agent>;
type Out = { hookSpecificOutput?: { permissionDecision?: string; updatedInput?: { command?: string } } } | undefined;
type Hook = (input: unknown, id: string | undefined, ctx: { signal: AbortSignal }) => Promise<Out>;
interface SessionOptions { hooks: { PreToolUse: Array<{ matcher?: string; hooks: Hook[] }>; SubagentStart: Array<{ hooks: Hook[] }> } }

describe("through the Agent, on every guard", () => {
  let dirs: { root: string; garden: string; elsewhere: string };
  const started = new Set<AgentInstance>();
  beforeEach(() => {
    const cache = join(process.cwd(), "node_modules", ".cache");
    mkdirSync(cache, { recursive: true });
    const root = mkdtempSync(join(cache, "tomo-subagent-"));
    dirs = { root, garden: join(root, "garden"), elsewhere: join(root, "elsewhere") };
    for (const dir of [dirs.garden, dirs.elsewhere]) { mkdirSync(dir); writeFileSync(join(dir, "f.txt"), "x"); }
    sandboxPresence.reset();
    sandboxPresence.pretend(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);
    rmSync(join(mockConfig.tomoHome, "data", "subagent-audiences.json"), { force: true });
  });
  afterEach(async () => {
    for (const agent of started) await agent.stop();
    started.clear();
    rmSync(dirs.root, { recursive: true, force: true });
  });

  let telegram: MockChannel;
  const registry = (agent: AgentInstance) => (agent as unknown as { turnAudiences: TurnAudienceRegistry }).turnAudiences;
  const optionsOf = (key: string) => mockSdk.optionsBySession.filter((o) => o.sessionKey === key).at(-1)!.options as unknown as SessionOptions;
  let calls = 0;

  async function boot(policies: Record<string, GroupPolicyEntry> = {}) {
    resetConfig({
      identities: [ownerIdentity("alex", { telegram: OWNER_CHAT })], groupPolicies: structuredClone(policies),
      groupSandbox: { groups: {} }, groupShellAllowlist: [], groupFullAccess: [], agentProfiles: {},
      mcpServers: { weather: { server: { type: "stdio", command: "w" } }, mail: { server: { type: "stdio", command: "m" } } },
    } as never);
    writeFileSync(agentEnv.configFilePath, JSON.stringify({ groupPolicies: policies }));
    const agent = new Agent();
    started.add(agent);
    const tg = new MockChannel("telegram");
    tg.sendIds = true;
    agent.addChannel(tg);
    telegram = tg;
    mockSdk.responseFn = () => "ok";
    await tg.simulateMessage(makeMsg({ chatId: OWNER_CHAT, text: "hello" }));
    await tg.simulateMessage(makeMsg({ chatId: GROUP_CHAT, isGroup: true, isMentioned: true, senderName: "Member", text: "hello" }));
    await drainQueue(agent);
    return agent;
  }
  async function hook(key: string, tool_name: string, tool_input: unknown, agent_id?: string): Promise<{ id: string; verdict: "deny" | "plain" | string }> {
    const id = `toolu_${++calls}`;
    let verdict = "plain";
    for (const entry of optionsOf(key).hooks.PreToolUse) {
      if (entry.matcher !== undefined && entry.matcher !== tool_name) continue;
      for (const h of entry.hooks) {
        const out = (await h({ hook_event_name: "PreToolUse", tool_name, tool_input, tool_use_id: id, ...(agent_id ? { agent_id, agent_type: "general-purpose" } : {}) }, id, { signal: new AbortController().signal }))?.hookSpecificOutput;
        if (out?.permissionDecision === "deny") return { id, verdict: "deny" };
        if (out?.updatedInput?.command) verdict = out.updatedInput.command;
      }
    }
    return { id, verdict };
  }
  async function start(agent: AgentInstance, key: string, audiences: string[], agentId: string): Promise<void> {
    const turns = audiences.map((a) => registry(agent).begin(key, [a]));
    const { id: callId } = await hook(key, "Agent", { description: "d", prompt: "p" });
    await stream(agent, key, { type: "system", subtype: "task_started", task_type: "local_agent", task_id: agentId, tool_use_id: callId });
    for (const entry of optionsOf(key).hooks.SubagentStart) for (const h of entry.hooks) await h({ hook_event_name: "SubagentStart", agent_id: agentId, agent_type: "general-purpose" }, undefined, { signal: new AbortController().signal });
    await stream(agent, key, { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: callId, content: "started" }] } });
    for (const id of turns) registry(agent).end(key, id);
  }
  /** An event of the CLI's stream, as the key's live session gets it. */
  async function stream(agent: AgentInstance, key: string, event: unknown): Promise<void> {
    const { liveSessions } = (agent as unknown as { liveSessionManager: { liveSessions: Map<string, { handleEvent(event: unknown): Promise<void> }> } }).liveSessionManager;
    await liveSessions.get(key)!.handleEvent(event);
  }
  async function reach(key: string, agentId?: string) {
    const can = async (tool: string, input: Record<string, unknown>) => (await hook(key, tool, input, agentId)).verdict !== "deny";
    const shell = (await hook(key, "Bash", { command: "true" }, agentId)).verdict;
    return {
      private: await can("Read", { file_path: "/tmp/tomo-mock/workspace/memory/private/x.md" }),
      garden: await can("Read", { file_path: join(dirs.garden, "f.txt") }),
      elsewhere: await can("Read", { file_path: join(dirs.elsewhere, "f.txt") }),
      memoryWrite: await can("Write", { file_path: join(mockConfig.workspaceDir, "memory", "x.md"), content: "x" }),
      weather: await can("mcp__weather__now", {}),
      mail: await can("mcp__mail__read", {}),
      own: await can(OWN_TOOL, { path: "private/x.md" }),
      shell: shell === "deny" ? "none" : shell === "plain" ? "open" : shell.includes(dirs.garden) ? "sandboxed +garden" : "sandboxed",
    };
  }

  const OWNER = { private: true, garden: true, elsewhere: true, memoryWrite: false, weather: true, mail: true, own: true, shell: "open" };
  const THE_GROUPS = { private: false, garden: true, elsewhere: false, memoryWrite: false, weather: true, mail: false, own: false, shell: "sandboxed +garden" };

  it("a summoned group's agent has the group's policy after the turn, whoever has the next one; the owner's agent is not touched", async () => {
    const agent = await boot({ [GROUP]: { files: { read: [dirs.garden] }, mcpServers: ["weather"] } });
    await start(agent, DM, [GROUP], "g");
    await start(agent, DM, ["dm"], "o");
    expect(await reach(DM, "g"), "no turn").toEqual(THE_GROUPS);
    expect(await reach(DM, "o"), "the owner's").toEqual(OWNER);
    expect(await reach(DM), "the main thread").toEqual(OWNER);
    for (const next of [["dm"], [OTHER]]) {
      const turn = registry(agent).begin(DM, next);
      expect(await reach(DM, "g"), next[0]).toEqual(THE_GROUPS);
      registry(agent).end(DM, turn);
    }
    const turn = registry(agent).begin(DM, [GROUP]);
    // Tomo's own tools cannot tell who asks, and hold the owner's agent to the group for as long.
    expect(await reach(DM, "o"), "the owner's, on the group's turn").toEqual(OWNER);
    expect(await reach(DM, "g"), "its own turn").toEqual({ ...THE_GROUPS, own: true });
    registry(agent).end(DM, turn);
  });

  it("writes to memory around its tools stay refused for it, whatever the owner's setting says for themselves", async () => {
    const agent = await boot();
    (mockConfig as { memory?: unknown }).memory = { storeGuard: "off" };
    try {
      await start(agent, DM, [GROUP], "g");
      const write = async (id?: string) => (await hook(DM, "Write", { file_path: join(mockConfig.workspaceDir, "memory", "groups", "telegram_-100271", "x.md"), content: "x" }, id)).verdict;
      expect([await write(), await write("g")]).toEqual(["plain", "deny"]);
    } finally { delete (mockConfig as { memory?: unknown }).memory; }
  });

  it("the same after a restart", async () => {
    const policies = { [GROUP]: { mcpServers: ["weather"] } };
    const agent = await boot(policies);
    await start(agent, DM, [GROUP], "g");
    await start(agent, DM, ["dm"], "o");
    await agent.stop();
    started.delete(agent);
    await boot(policies);
    expect(await reach(DM, "g")).toEqual({ ...THE_GROUPS, garden: false, shell: "sandboxed" });
    expect(await reach(DM, "o")).toEqual(OWNER);
  });

  it("another group's delegate on a trusted group's session leaves no agent with that trust", async () => {
    const agent = await boot({ [GROUP]: { preset: "unsandboxed" } });
    await start(agent, GROUP, [OTHER], "theirs");
    await start(agent, GROUP, [GROUP], "ours");
    const nothing = { ...THE_GROUPS, garden: false, weather: false, shell: "sandboxed" };
    expect(await reach(GROUP, "theirs")).toEqual(nothing);
    expect(await reach(GROUP, "ours")).toEqual({ ...OWNER, private: false });
  });

  it("the handler of Tomo's own tool refuses when the turn ended after the gate", async () => {
    const agent = await boot();
    await start(agent, DM, [GROUP], "g");
    const tool = (createTomoInternalMcpServer(agent, DM) as unknown as { tools: Array<{ name: string; handler(a: unknown, extra: unknown): Promise<{ isError?: boolean; content: Array<{ text: string }> }> }> }).tools.find((t) => t.name === "memory_list")!;
    const run = (id: string) => tool.handler({}, { _meta: { "claudecode/toolUseId": id } });
    const turn = registry(agent).begin(DM, [GROUP]);
    const a = await hook(DM, OWN_TOOL, { path: "x.md" }, "g");
    const b = await hook(DM, OWN_TOOL, { path: "x.md" }, "g");
    expect([a.verdict, (await run(a.id)).isError ?? false]).toEqual(["plain", false]);
    registry(agent).end(DM, turn);
    expect(await run(b.id)).toMatchObject({ isError: true });
    expect((await run("toolu_main")).isError ?? false).toBe(false);
  });

  // The outlet (proactive-send.ts) judges an attachment by the turns live on
  // the caller's session, so with none live it would take a group's agent for
  // the owner. It is never asked: the gate, then the handler, refuse the call.
  it("a summoned group's agent cannot send a private attachment into the group once its turn is over", async () => {
    const agent = await boot();
    await start(agent, DM, [GROUP], "g");
    const secret = join(mockConfig.workspaceDir, "memory", "private", "diary.png");
    mkdirSync(join(mockConfig.workspaceDir, "memory", "private"), { recursive: true });
    writeFileSync(secret, "owner-only");
    const SEND = `mcp__${TOMO_INTERNAL_MCP_NAME}__send_message`;
    const input = { target: GROUP, mode: "direct", message: `look MEDIA:"${secret}"` };

    expect((await hook(DM, SEND, input, "g")).verdict, "the gate, no turn live").toBe("deny");

    const send = (createTomoInternalMcpServer(agent, DM) as unknown as { tools: Array<{ name: string; handler(a: unknown, extra: unknown): Promise<{ isError?: boolean }> }> }).tools.find((t) => t.name === "send_message")!;
    const turn = registry(agent).begin(DM, [GROUP]);
    const passed = await hook(DM, SEND, { target: GROUP, mode: "direct", message: "hi" }, "g");
    expect(passed.verdict, "the gate, its turn live").toBe("plain");
    registry(agent).end(DM, turn);
    const before = telegram.sent.length;
    expect(await send.handler(input, { _meta: { "claudecode/toolUseId": passed.id } }), "the handler, after the turn").toMatchObject({ isError: true });
    expect(telegram.sent.slice(before)).toEqual([]);
  });

  it("the live session hands on which call an agent came of, and which calls are answered", async () => {
    const agent = await boot();
    const scope = (agent as unknown as { subagentAudiences: SubagentAudiences }).subagentAudiences;
    const matched = vi.spyOn(scope, "matched");
    const answered = vi.spyOn(scope, "answered");
    await stream(agent, DM, { type: "system", subtype: "task_started", task_type: "local_agent", task_id: "a1", tool_use_id: "toolu_x" });
    await stream(agent, DM, { type: "system", subtype: "task_started", task_type: "local_bash", task_id: "b1", tool_use_id: "toolu_y" });
    await stream(agent, DM, { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_x", content: "ok" }] } });
    expect(matched.mock.calls).toEqual([[DM, "toolu_x", "a1"]]);
    expect(answered.mock.calls).toEqual([[DM, "toolu_x", false]]);
  });

  it("from a group's first turn on, an agent nobody is known for is not the owner's", async () => {
    const agent = await boot();
    expect((await reach(DM, "old")).private).toBe(true);
    registry(agent).end(DM, registry(agent).begin(DM, [GROUP]));
    expect((await reach(DM, "older")).private).toBe(false);
  });

  it("nor after a start with a group still summoned in, which may have started it before this record was kept", async () => {
    const summons = join(mockConfig.tomoHome, "data", "summons.json");
    mkdirSync(join(mockConfig.tomoHome, "data"), { recursive: true });
    writeFileSync(summons, JSON.stringify({ version: 1, summons: { [GROUP]: { identity: "alex", summonedAt: Date.now(), lastActivityAt: Date.now() } } }));
    try {
      await boot();
      rmSync(join(mockConfig.tomoHome, "data", "subagent-audiences.json"), { force: true });
      const fresh = new Agent();
      started.add(fresh);
      expect((fresh as unknown as { subagentAudiences: SubagentAudiences }).subagentAudiences.audiencesOf(DM, "old")).toEqual([MIXED_AUDIENCE_KEY]);
    } finally { rmSync(summons); }
  });

  it("nor after a start whose summons file cannot be read, which may name a group", async () => {
    const summons = join(mockConfig.tomoHome, "data", "summons.json");
    mkdirSync(join(mockConfig.tomoHome, "data"), { recursive: true });
    writeFileSync(summons, "{ not json");
    try {
      await boot();
      rmSync(join(mockConfig.tomoHome, "data", "subagent-audiences.json"), { force: true });
      const fresh = new Agent();
      started.add(fresh);
      expect((fresh as unknown as { subagentAudiences: SubagentAudiences }).subagentAudiences.audiencesOf(DM, "old")).toEqual([MIXED_AUDIENCE_KEY]);
    } finally { rmSync(summons); }
  });

  it("the agent of a group that is the owner's equal is the owner's equal, also on another group's turn", async () => {
    const agent = await boot();
    mockConfig.groupFullAccess = [GROUP];
    await start(agent, DM, [GROUP], "g");
    expect(await reach(DM, "g")).toEqual(OWNER);
    const turn = registry(agent).begin(DM, [OTHER]);
    expect(await reach(DM, "g")).toEqual(OWNER);
    registry(agent).end(DM, turn);
    mockConfig.groupFullAccess = [];
    expect((await reach(DM, "g")).private).toBe(false);
  });
});
