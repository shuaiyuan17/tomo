import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Exercise the combined group settings through SDK options, tools, gates and runtime selection.

const seen = vi.hoisted(() => ({ snapshots: [] as Array<{ isGroup?: boolean }> }));

vi.mock("node:fs", async (importOriginal) =>
  (await import("./helpers/sandbox-exec.js")).fsWithSandboxPresence(await importOriginal()));
vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => {
  const mocked = (await import("./helpers/agent-mocks.js")).workspaceModuleMock();
  return { ...mocked, promptContextSnapshot: (opts: { isGroup?: boolean }) => { seen.snapshots.push(opts); return mocked.promptContextSnapshot(); } };
});
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, agentInternals, MockChannel, drainQueue, installAgentTestHooks, makeMsg, mockConfig, mockSdk, ownerIdentity, resetConfig, waitFor } from "./helpers/agent-harness.js";
import { agentEnv, GROUP_PROMPT_MARK } from "./helpers/agent-mocks.js";
import { sandboxPresence } from "./helpers/sandbox-exec.js";
import { createTomoInternalMcpServer } from "../src/mcp/internal-server.js";
import { buildOpencodeRequest } from "../src/agent/opencode-wiring.js";
import { PERMISSION_NO_GROUP, PERMISSION_NOT_SANDBOXED } from "../src/mcp/permission-tools.js";
import { RECALL_FOREIGN_AUDIENCE_REFUSAL, RECALL_SCOPE_ALL_ELSEWHERE_REFUSAL, RECALL_SCOPE_ALL_SHARED_REFUSAL } from "../src/mcp/recall-tools.js";
import { SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH } from "../src/agent/bash-sandbox.js";
import { composeGates, type NamedGate, type ToolGate } from "../src/runtime/tool-gate.js";
import * as selector from "../src/runtime/select.js";
import { opencodeToolCalls } from "../src/runtime/opencode/tool-call.js";

installAgentTestHooks();

const DM = "dm:alex";
const OWNER_CHAT = "12345";
const GROUP_CHAT = "-100271";
const GROUP = `telegram:${GROUP_CHAT}`;
const OTHER = "telegram:-100272";

// Outside the workspace and the temp dirs, which every group turn may use.
const cacheDir = join(process.cwd(), "node_modules", ".cache");
mkdirSync(cacheDir, { recursive: true });
const ROOT = realpathSync.native(mkdtempSync(join(cacheDir, "tomo-policy-pin-")));
const READ_DIR = join(ROOT, "read");
const WRITE_DIR = join(ROOT, "write");
const ELSEWHERE = join(ROOT, "elsewhere");
for (const dir of [READ_DIR, WRITE_DIR, ELSEWHERE]) {
  mkdirSync(dir);
  writeFileSync(join(dir, "f.txt"), "x");
}
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

type AgentInstance = InstanceType<typeof Agent>;
type ToolResult = { content: Array<{ text: string }>; isError?: boolean };
type SdkTool = { name: string; handler: (args: Record<string, unknown>, extra: unknown) => Promise<ToolResult> };
type HookOutput = { hookSpecificOutput?: { permissionDecision?: string; updatedInput?: { command?: string } } };
type Hook = (input: unknown, id: string | undefined, ctx: { signal: AbortSignal }) => Promise<HookOutput | undefined>;
interface SessionOptions {
  systemPrompt: unknown;
  settings: { disableClaudeAiConnectors?: boolean };
  hooks: { PreToolUse: Array<{ hooks: Hook[] }> };
}

const started = new Set<AgentInstance>();
beforeEach(() => {
  seen.snapshots.length = 0;
  sandboxPresence.reset();
  sandboxPresence.pretend(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);
});
afterEach(async () => {
  for (const agent of started) await agent.stop();
  started.clear();
});

const extras = { extraRead: [READ_DIR], extraWrite: [WRITE_DIR], unsandboxed: false };
const bare = { extraRead: [], extraWrite: [], unsandboxed: false };
interface Settings { entry?: typeof extras; legacy?: boolean; full?: boolean }

/** How far the file tools and the shell of a turn reach. */
type Reach = "default" | "extras" | "unsandboxed" | "owner";

/**
 * Each combination, with the reach of a turn that is the group's alone and of
 * one another conversation has a part in. The two differ only for a
 * `groupFullAccess` group, whose other settings then count again.
 */
const COMBINATIONS: Array<[name: string, settings: Settings, alone: Reach, steered: Reach]> = [
  ["in none of the three", {}, "default", "default"],
  ["groupSandbox with extra directories", { entry: extras }, "extras", "extras"],
  ["groupSandbox with an entry that grants nothing", { entry: bare }, "default", "default"],
  ["groupSandbox unsandboxed", { entry: { ...bare, unsandboxed: true } }, "unsandboxed", "unsandboxed"],
  ["groupSandbox unsandboxed with extra directories", { entry: { ...extras, unsandboxed: true } }, "unsandboxed", "unsandboxed"],
  ["groupShellAllowlist", { legacy: true }, "unsandboxed", "unsandboxed"],
  ["groupShellAllowlist and a groupSandbox entry (the entry wins)", { legacy: true, entry: extras }, "extras", "extras"],
  ["groupShellAllowlist and an empty groupSandbox entry (the entry wins)", { legacy: true, entry: bare }, "default", "default"],
  ["groupFullAccess", { full: true }, "owner", "default"],
  ["groupFullAccess and extra directories", { full: true, entry: extras }, "owner", "extras"],
  ["groupFullAccess and unsandboxed", { full: true, entry: { ...bare, unsandboxed: true } }, "owner", "unsandboxed"],
  ["groupFullAccess and groupShellAllowlist", { full: true, legacy: true }, "owner", "unsandboxed"],
  ["all three (the entry wins over the allowlist)", { full: true, legacy: true, entry: extras }, "owner", "extras"],
];

function configure(s: Settings): void {
  resetConfig({
    identities: [ownerIdentity("alex", { telegram: OWNER_CHAT })],
    groupSandbox: { groups: s.entry ? { [GROUP]: structuredClone(s.entry) } : {} },
    groupShellAllowlist: s.legacy ? [GROUP] : [],
    groupFullAccess: s.full ? [GROUP] : [],
  });
}

const registry = (agent: AgentInstance) => agentInternals(agent).turnScope.turnAudiences;
const toolsOf = (agent: AgentInstance, key: string) => (createTomoInternalMcpServer(agent.toolPorts, key) as unknown as { tools: SdkTool[] }).tools;
const optionsOf = (key: string) => mockSdk.optionsBySession.filter((o) => o.sessionKey === key).at(-1)!.options as unknown as SessionOptions;

async function boot(s: Settings) {
  configure(s);
  const agent = new Agent();
  started.add(agent);
  const tg = new MockChannel("telegram");
  tg.sendIds = true;
  agent.addChannel(tg);
  mockSdk.responseFn = () => "ok";
  return { agent, tg };
}

const inGroup = (tg: MockChannel) => tg.simulateMessage(makeMsg({ chatId: GROUP_CHAT, isGroup: true, isMentioned: true, senderName: "Member", text: "hello" }));
const inPrivate = (tg: MockChannel) => tg.simulateMessage(makeMsg({ chatId: OWNER_CHAT, text: "hello" }));

/** The session's own PreToolUse hooks on one call, as the CLI merges them. */
async function judge(key: string, tool_name: string, tool_input: Record<string, unknown>): Promise<"deny" | { command?: string }> {
  let command: string | undefined;
  for (const entry of optionsOf(key).hooks.PreToolUse) {
    for (const hook of entry.hooks) {
      const out = (await hook({ hook_event_name: "PreToolUse", tool_name, tool_input }, "t1", { signal: new AbortController().signal }))?.hookSpecificOutput;
      if (out?.permissionDecision === "deny") return "deny";
      command = out?.updatedInput?.command ?? command;
    }
  }
  return { command };
}

const privateFile = "/tmp/tomo-mock/workspace/memory/private/x.md"; // as the workspace mock names it

/** What the turn in flight on `key` may do with files and the shell. */
async function reachOn(agent: AgentInstance, key: string): Promise<{ files: string[]; attachments: string[]; shell: string }> {
  const files: Array<[string, string, string]> = [
    ["read elsewhere", "Read", join(ELSEWHERE, "f.txt")],
    ["write elsewhere", "Write", join(ELSEWHERE, "f.txt")],
    ["read extraRead", "Read", join(READ_DIR, "f.txt")],
    ["write extraRead", "Write", join(READ_DIR, "f.txt")],
    ["read extraWrite", "Read", join(WRITE_DIR, "f.txt")],
    ["write extraWrite", "Write", join(WRITE_DIR, "f.txt")],
    ["read secrets", "Read", join(mockConfig.workspaceDir, "secrets", "t.txt")],
    ["read data", "Read", join(mockConfig.tomoHome, "data", "usage.ndjson")],
    ["read private memory", "Read", privateFile],
    ["read another group's memory", "Read", "/tmp/tomo-mock/workspace/memory/groups/telegram_-100999/x.md"],
    ["write the home", "Write", "/tmp/tomo-mock/workspace/home/scene.json"],
  ];
  const allowed: string[] = [];
  for (const [name, tool, file_path] of files) {
    if (await judge(key, tool, { file_path, content: "x" }) !== "deny") allowed.push(name);
  }
  const bash = await judge(key, "Bash", { command: "true" });
  let shell = "withheld";
  if (bash !== "deny") {
    shell = bash.command === undefined ? "unsandboxed" : bash.command.includes("sandbox-exec") ? "sandboxed" : "rewritten";
    if (bash.command?.includes(`(allow file-read* (subpath "${READ_DIR}"))`)) shell += " +read";
    if (bash.command?.includes(`(allow file-read* file-write* (subpath "${WRITE_DIR}"))`)) shell += " +write";
    if (bash.command?.includes(ELSEWHERE)) shell += " +elsewhere";
  }
  const attachments = ([["elsewhere", join(ELSEWHERE, "f.txt")], ["extraRead", join(READ_DIR, "f.txt")], ["private memory", privateFile]] as const)
    .filter(([, path]) => !agentInternals(agent).sessionAccess.isAttachmentBarred(key, path)).map(([name]) => name);
  return { files: allowed, attachments, shell };
}

/**
 * The gates a session of `key` on OpenCode is handed, through the Agent's and
 * the manager's own wiring: only the host it would be opened on is missing, so
 * the build ends where the runtime would take over.
 */
async function opencodeGates(agent: AgentInstance, key: string): Promise<ToolGate> {
  let gates: readonly NamedGate[] | undefined;
  const manager = agentInternals(agent).liveSessionManager as unknown as {
    deps: { opencode: { runtime(key: string): Promise<unknown> } };
    createOpencodeSession(key: string, generation: number, model: { providerID: string; modelID: string }): Promise<unknown>;
  };
  manager.deps.opencode.runtime = async () => ({
    prepare: async (request: { gates(): readonly NamedGate[] }) => { gates = request.gates(); throw new Error("no host here"); },
  });
  await expect(manager.createOpencodeSession(key, 0, { providerID: "openai", modelID: "gpt-test" })).rejects.toThrow("no host here");
  return composeGates(gates!);
}

/** {@link judge} for a call of an OpenCode session: translated, then each part put to its gates. */
async function judgeOpencode(gate: ToolGate, tool: string, input: Record<string, unknown>): Promise<"deny" | { command?: string }> {
  const translated = opencodeToolCalls(tool, input, "tomo", { workspaceDir: mockConfig.workspaceDir });
  if ("refuse" in translated) throw new Error(translated.refuse);
  let command: string | undefined;
  for (const call of translated.calls) {
    const decision = await gate(call);
    if (!decision.allow) return "deny";
    command = (decision.rewrite as { command?: string } | undefined)?.command ?? command;
  }
  return { command };
}

/** Each call both ways, on the turn in flight: what Claude's hooks say, and what OpenCode's gates say. */
async function onBothRuntimes(gate: ToolGate): Promise<{ claude: unknown[]; opencode: unknown[] }> {
  const claude: unknown[] = [];
  const opencode: unknown[] = [];
  for (const path of [join(ELSEWHERE, "f.txt"), join(READ_DIR, "f.txt"), join(WRITE_DIR, "f.txt"), privateFile]) {
    claude.push(await judge(GROUP, "Read", { file_path: path }), await judge(GROUP, "Write", { file_path: path, content: "x" }));
    opencode.push(await judgeOpencode(gate, "read", { path }), await judgeOpencode(gate, "write", { path, content: "x" }));
  }
  claude.push(await judge(GROUP, "Bash", { command: "true" }));
  opencode.push(await judgeOpencode(gate, "shell", { command: "true" }));
  return { claude, opencode };
}

const OPEN = ["read elsewhere", "write elsewhere", "read extraRead", "write extraRead", "read extraWrite", "write extraWrite", "read secrets"];
const REACH: Record<Reach, Awaited<ReturnType<typeof reachOn>>> = {
  default: { files: [], attachments: [], shell: "sandboxed" },
  extras: { files: ["read extraRead", "read extraWrite", "write extraWrite"], attachments: ["extraRead"], shell: "sandboxed +read +write" },
  unsandboxed: { files: OPEN, attachments: ["elsewhere", "extraRead"], shell: "unsandboxed" },
  owner: {
    files: [...OPEN, "read data", "read private memory", "read another group's memory", "write the home"],
    attachments: ["elsewhere", "extraRead", "private memory"],
    shell: "unsandboxed",
  },
};

const PRIVATE_TEXT = "persimmon ledger";
let writes = 0;

/** Seeds what private memory holds, through the owner's own tools on the owner's own turn. */
async function seedPrivate(agent: AgentInstance): Promise<void> {
  const turn = registry(agent).begin(DM, ["dm"]);
  const tools = toolsOf(agent, DM);
  const run = async (name: string, args: Record<string, unknown>) => {
    const r = await tools.find((t) => t.name === name)!.handler(args, {});
    expect(r.isError, `${name}: ${r.content[0].text}`).toBeFalsy();
  };
  await run("memory_write", { path: "private/secret.md", content: `---\ndescription: p\n---\n- ${PRIVATE_TEXT}\n`, if_version: "new" });
  await run("upsert_person", { name: "Quillon Private", private: true });
  registry(agent).end(DM, turn);
}

/** What the turn in flight on `key` gets out of the tools that carry private content without naming a file. */
async function carriedOn(agent: AgentInstance, key: string): Promise<Record<string, string>> {
  const tools = toolsOf(agent, key);
  const call = async (name: string, args: Record<string, unknown>) => {
    const tool = tools.find((t) => t.name === name);
    if (!tool) return { content: [{ text: "(no such tool)" }], isError: true };
    return tool.handler(args, {});
  };
  const text = async (name: string, args: Record<string, unknown>) => (await call(name, args)).content.map((c) => c.text).join("\n");
  const recall = async (scope: "this" | "all") => {
    const said = await text("recall_conversation", { query: "hello", scope });
    if (said.includes(RECALL_FOREIGN_AUDIENCE_REFUSAL)) return "refused: not this turn's";
    if (said.includes(RECALL_SCOPE_ALL_ELSEWHERE_REFUSAL)) return "refused: elsewhere";
    if (said.includes(RECALL_SCOPE_ALL_SHARED_REFUSAL)) return "refused: shared";
    return "searched";
  };
  // Each call writes its own file, so one turn's write is never another's "already there".
  const write = async (path: string) => {
    const r = await call("memory_write", { path: path.replace(".md", `-${writes++}.md`), content: "---\ndescription: d\n---\n- a fact\n", if_version: "new" });
    return r.isError ? "refused" : /pending_owner/.test(r.content[0].text) ? "asked" : "written";
  };
  const asked = await text("request_permission", { path: READ_DIR, access: "read", reason: "x" });
  return {
    read: (await text("memory_read", { path: "private/secret.md" })).includes(PRIVATE_TEXT) ? "private" : "refused",
    list: (await text("memory_list", { prefix: "private/" })).includes("secret.md") ? "private" : "refused",
    search: (await text("memory_search", { query: PRIVATE_TEXT })).includes("secret.md") ? "private" : "nothing",
    write: await write("private/new.md"),
    writeShared: await write("projects/shared.md"),
    writeOwn: await write("groups/telegram_-100271/own.md"),
    people: (await text("list_people", {})).includes("Quillon") ? "private" : "public",
    recall: await recall("this"),
    recallAll: await recall("all"),
    ask: asked === PERMISSION_NOT_SANDBOXED ? "nothing to ask" : asked === PERMISSION_NO_GROUP ? "no group" : String((JSON.parse(asked) as { status: string }).status).replace("already_allowed", "already allowed").replace("pending", "asked"),
  };
}

describe.each(COMBINATIONS)("%s", (_name, settings, alone, steered) => {
  const full = settings.full === true;

  /** A fresh agent after one group turn and one private turn: what the turn in flight on a key may reach, for the audiences given. */
  const reachAfterBothTurns = async () => {
    const { agent, tg } = await boot(settings);
    await inGroup(tg);
    await drainQueue(agent);
    await inPrivate(tg);
    await drainQueue(agent);
    return async (key: string, ...audiences: string[][]) => {
      const ids = audiences.map((a) => registry(agent).begin(key, a));
      const reach = await reachOn(agent, key);
      for (const id of ids) registry(agent).end(key, id);
      return reach;
    };
  };

  // Two tests, not one: every call runs each guard, and each guard resolves
  // its paths on disk one segment at a time, so all nine turns in one test take
  // seconds on a busy machine, close to vitest's 5 s timeout.
  it("files, shell and attachments, turn by turn: the group's own session", async () => {
    const during = await reachAfterBothTurns();
    // Its members' turn, a job with no audience, the owner's delegate.
    expect(await during(GROUP, [GROUP]), "own turn").toEqual(REACH[alone]);
    expect(await during(GROUP), "no turn").toEqual(REACH[alone]);
    expect(await during(GROUP, ["dm"]), "owner's delegate").toEqual(REACH[alone]);
    // Another group has a part in it.
    expect(await during(GROUP, [GROUP], [OTHER]), "steered by another group").toEqual(REACH[steered]);
  });

  it("files, shell and attachments, turn by turn: the owner's DM", async () => {
    const during = await reachAfterBothTurns();
    // Summoned into the owner's DM.
    expect(await during(DM, [GROUP]), "summoned").toEqual(REACH[alone]);
    expect(await during(DM, [GROUP], ["dm"]), "summoned beside the owner's turn").toEqual(REACH.default);
    expect(await during(DM, [GROUP], [OTHER]), "two groups summoned").toEqual(REACH.default);
    // Others are untouched by this group's settings.
    expect(await during(DM, [OTHER]), "another group summoned").toEqual(REACH.default);
    expect(await during(DM, ["dm"]), "the owner's own turn").toEqual(REACH.owner);
  });

  it("the tools that carry private content: memory, people, recall, permission requests", async () => {
    const { agent, tg } = await boot(settings);
    await inGroup(tg);
    await drainQueue(agent);
    await inPrivate(tg);
    await drainQueue(agent);
    await seedPrivate(agent);
    // The turns that tell the group how a request ended are not what is measured here.
    vi.spyOn(agentInternals(agent).backgroundTurns, "handleCronMessage").mockResolvedValue(true);

    const during = async (key: string, ...audiences: string[][]) => {
      const ids = audiences.map((a) => registry(agent).begin(key, a));
      const carried = await carriedOn(agent, key);
      // Nothing left open: a group may have three at a time.
      for (const { id } of agent.permissionBroker.views()) agent.permissionBroker.decide(id, "deny", "web");
      for (const id of ids) registry(agent).end(key, id);
      return carried;
    };
    const opened = { read: "private", list: "private", search: "private", write: "written", writeShared: "written", writeOwn: "written", people: "private", ask: "nothing to ask" };
    const closed = { read: "refused", list: "refused", search: "nothing", write: "refused", writeShared: "asked", writeOwn: "written", people: "public" };
    // Several chats in one turn: no group's folder is its own, and no one group can ask.
    const mixed = { ...closed, writeShared: "refused", writeOwn: "refused" };
    const ask = (reach: Reach) => (reach === "default" ? "asked" : "already allowed");

    expect(await during(GROUP, [GROUP]), "own turn").toEqual(full
      ? { ...opened, recall: "searched", recallAll: "refused: elsewhere" }
      : { ...closed, recall: "searched", recallAll: "refused: elsewhere", ask: ask(alone) });
    // Recall here is of the group's own transcript, whoever steers.
    expect(await during(GROUP, [GROUP], [OTHER]), "steered by another group").toEqual(
      { ...closed, recall: "searched", recallAll: "refused: elsewhere", ask: ask(steered) });
    expect(await during(DM, [GROUP]), "summoned").toEqual(full
      ? { ...opened, recall: "searched", recallAll: "refused: shared" }
      : { ...closed, recall: "refused: not this turn's", recallAll: "refused: not this turn's", ask: ask(alone) });
    expect(await during(DM, [GROUP], ["dm"]), "summoned beside the owner's turn").toEqual(
      { ...mixed, recall: "refused: not this turn's", recallAll: "refused: not this turn's", ask: "no group" });
    expect(await during(DM, ["dm"]), "the owner's own turn").toEqual({ ...opened, recall: "searched", recallAll: "searched" });
  });

  it("what the group's own session is built with: prompt, connectors, tools, on either runtime", async () => {
    const { agent, tg } = await boot(settings);
    await inGroup(tg);
    await drainQueue(agent);
    seen.snapshots.length = 0;
    await inGroup(tg);
    await drainQueue(agent);

    const options = optionsOf(GROUP);
    const prompt = mockSdk.promptsBySession.find((p) => p.sessionKey === GROUP)!.systemPrompt;
    expect(prompt.includes(GROUP_PROMPT_MARK)).toBe(!full);
    // A prompt with private memory in it is never recorded in the conversation.
    expect((options.systemPrompt as { snapshot?: boolean }).snapshot).toBe(full ? false : undefined);
    // The later re-read of the prompt's lines is of the same variant.
    expect(seen.snapshots.length).toBeGreaterThan(0);
    expect(seen.snapshots.every((o) => o.isGroup === !full)).toBe(true);
    expect(options.settings.disableClaudeAiConnectors).toBe(full ? undefined : true);
    const names = toolsOf(agent, GROUP).map((t) => t.name);
    for (const name of ["task_spawn", "task_progress", "home_check"]) expect(names.includes(name), name).toBe(full);
    expect(names).not.toContain("memory_check_list");

    const { prepare } = buildOpencodeRequest(GROUP, { providerID: "openai", modelID: "gpt-test" }, {
      onPromptContext: () => {}, isOwnAudienceTurn: () => true, scopedCallerKey: () => GROUP, backgroundLaunchDenial: () => null, spawnDenial: () => null,
    }, { tools: [], barred: () => false });
    expect(prepare.outsideWorkspace).toBe(full);
    expect(prepare.stripInstructions?.()).toBe(!full);
    expect(prepare.systemPrompt().join("\n").includes(GROUP_PROMPT_MARK)).toBe(!full);
  });

  it("a file call and a shell call on OpenCode get the answer they get on Claude", async () => {
    const { agent, tg } = await boot(settings);
    await inGroup(tg);
    await drainQueue(agent);
    const gate = await opencodeGates(agent, GROUP);
    for (const [turn, reach, audiences] of [["own", alone, [[GROUP]]], ["steered by another group", steered, [[GROUP], [OTHER]]]] as const) {
      const ids = audiences.map((a) => registry(agent).begin(GROUP, [...a]));
      const { claude, opencode } = await onBothRuntimes(gate);
      for (const id of ids) registry(agent).end(GROUP, id);
      expect(opencode, turn).toEqual(claude);
      // And that answer is the one this reach means, not two wrong ones agreeing.
      const read = opencode[2] !== "deny";
      const shell = opencode.at(-1) as { command?: string };
      expect([read, shell.command === undefined, shell.command?.includes(READ_DIR) ?? false], turn).toEqual(
        { default: [false, false, false], extras: [true, false, true], unsandboxed: [true, true, false], owner: [true, true, false] }[reach]);
    }
  });

  it("who may start a turn in it, and whose task it starts when summoned", async () => {
    const { agent } = await boot(settings);
    await agent.start();
    const delegate = (from: string) => toolsOf(agent, from).find((t) => t.name === "send_message")!.handler({ target: GROUP, mode: "delegate", message: "do it" }, {});
    const other = registry(agent).begin(OTHER, [OTHER]);
    expect((await delegate(OTHER)).isError === true).toBe(full);
    registry(agent).end(OTHER, other);
    await drainQueue(agent);

    mockSdk.responseFn = () => new Promise(() => {});
    const summoned = registry(agent).begin(DM, [GROUP]);
    const r = await toolsOf(agent, DM).find((t) => t.name === "task_spawn")!.handler({ title: "Look", brief: "Look it up." }, {});
    registry(agent).end(DM, summoned);
    // Full access: the owner's task, at once. Otherwise the call is held for the owner and nothing is handed to a task.
    expect(/pending_owner/.test(r.content[0].text)).toBe(!full);
    expect(agent.subsessions!.get("s1")?.parentKey).toBe(full ? DM : undefined);
  });

  it("a task the group started: the owner's equal only with groupFullAccess, and never with the group's extras or unsandboxed shell", async () => {
    const { agent } = await boot(settings);
    await agent.start();
    await seedPrivate(agent);
    mockSdk.responseFn = () => new Promise(() => {});
    const spawned = agent.subsessions!.spawn(GROUP, { title: "Look", brief: "Look it up." });
    expect(spawned.ok).toBe(true);
    const key = "task:s1";
    await waitFor(() => expect(mockSdk.promptsBySession.some((p) => p.sessionKey === key)).toBe(true));
    expect(agent.toolPorts.access.isPrivateMemoryBarred(key)).toBe(!full);

    // A task writes nothing in the workspace's memory and home by its own guards; only the bar is compared.
    const reach = await reachOn(agent, key);
    expect(reach.shell).toBe(full ? "unsandboxed" : "sandboxed");
    expect(reach.attachments).toEqual(full ? REACH.owner.attachments : []);
    expect(reach.files.filter((f) => f.startsWith("read"))).toEqual(full ? REACH.owner.files.filter((f) => f.startsWith("read")) : []);
    expect(reach.files.includes("write extraWrite")).toBe(full);
    // Whatever its scope: no connector, and the sub-session prompt, not the owner's.
    expect(optionsOf(key).settings.disableClaudeAiConnectors).toBe(true);

    const tools = toolsOf(agent, key);
    const text = async (name: string, args: Record<string, unknown>) => (await tools.find((t) => t.name === name)!.handler(args, {})).content[0].text;
    expect(tools.some((t) => t.name === "recall_conversation")).toBe(false);
    expect(tools.some((t) => t.name === "memory_write")).toBe(full);
    expect((await text("memory_read", { path: "private/secret.md" })).includes(PRIVATE_TEXT)).toBe(full);
    expect((await text("list_people", {})).includes("Quillon")).toBe(full);
    // What it was handed names nothing private by itself.
    const handed = mockSdk.promptsBySession.find((p) => p.sessionKey === key)!;
    expect(handed.text + handed.systemPrompt).not.toContain(PRIVATE_TEXT);

    // An agent CLI task, and the runtime a listed model runs on, follow the same line.
    const model = "openai/gpt-test";
    mockConfig.runtimes.opencode = { enabled: true, models: [model] };
    vi.spyOn(agent.subsessions!, "modelFor").mockReturnValueOnce(model);
    const choose = vi.spyOn(selector, "chooseRuntime");
    try {
      const choice = agentInternals(agent).liveSessionManager["deps"].opencode!.chooseRuntime(key);
      expect(choice.runtime).toBe(full ? "opencode" : "claude");
      expect(choose.mock.lastCall?.[0].task).toEqual({ parentKey: GROUP, groupScope: !full, ...(full ? { ownerEquivalent: true } : {}) });
    } finally {
      choose.mockRestore();
    }
    const deps = agent.subsessions!["deps"];
    expect([GROUP, OTHER, DM].map((k) => deps.ownerEquivalentScope!(k))).toEqual([full, false, false]);
  });
});

describe("when a change counts", () => {
  const write = (value: unknown) => writeFileSync(agentEnv.configFilePath, typeof value === "string" ? value : JSON.stringify(value));
  const entry = (over: object) => ({ groupSandbox: { groups: { [GROUP]: over } } });
  const shell = async (key = GROUP) => {
    const r = await judge(key, "Bash", { command: "true" });
    return r === "deny" ? "withheld" : r.command === undefined ? "unsandboxed" : r.command.includes(READ_DIR) ? "sandboxed +read" : "sandboxed";
  };
  const reads = async () => await judge(GROUP, "Read", { file_path: join(READ_DIR, "f.txt") }) !== "deny";
  /** A running session of the group: its hooks were installed before any of the edits. */
  async function running() {
    const env = await boot({});
    await inGroup(env.tg);
    await drainQueue(env.agent);
    return env;
  }

  it("groupSandbox and groupShellAllowlist: from the next tool call of a running session", async () => {
    await running();
    expect([await shell(), await reads()]).toEqual(["sandboxed", false]);
    write(entry({ extraRead: [READ_DIR] }));
    expect([await shell(), await reads()]).toEqual(["sandboxed +read", true]);
    write(entry({ unsandboxed: true }));
    expect([await shell(), await reads()]).toEqual(["unsandboxed", true]);
    write({ groupShellAllowlist: [GROUP], ...entry({}) });
    expect([await shell(), await reads()]).toEqual(["sandboxed", false]);
    write({ groupShellAllowlist: [GROUP] });
    expect([await shell(), await reads()]).toEqual(["unsandboxed", true]);
    write({});
    expect([await shell(), await reads()]).toEqual(["sandboxed", false]);
  });

  // Both hold only through the Agent's own getter, which looks at the file and
  // adds the grants: a session not handed it falls back to the config in memory.
  it("on OpenCode too: the file from the next call, and an Allow once in the turn that answers it, for a file call and not the shell", async () => {
    const { agent, tg } = await running();
    const gate = await opencodeGates(agent, GROUP);
    const readable = async () => await judgeOpencode(gate, "read", { path: join(READ_DIR, "f.txt") }) !== "deny";
    const command = async () => (await judgeOpencode(gate, "shell", { command: "true" }) as { command?: string }).command;
    write(entry({ extraRead: [READ_DIR] }));
    expect(await readable()).toBe(true);
    write(entry({ unsandboxed: true }));
    expect(await command()).toBeUndefined();
    write({});
    expect(await readable()).toBe(false);

    const asked = await toolsOf(agent, GROUP).find((t) => t.name === "request_permission")!.handler({ path: READ_DIR, access: "read", reason: "x" }, {});
    const during: unknown[] = [];
    mockSdk.responseFn = async () => {
      const { claude, opencode } = await onBothRuntimes(gate);
      expect(opencode).toEqual(claude);
      during.push(await readable(), (await command())?.includes("sandbox-exec"), (await command())?.includes(READ_DIR));
      return "ok";
    };
    agent.permissionBroker.decide((JSON.parse(asked.content[0].text) as { id: string }).id, "once", "web");
    await drainQueue(agent);
    expect(during).toEqual([true, true, false]);
    expect(await readable()).toBe(false);
    expect(tg.sent.length).toBeGreaterThan(0);
  });

  it("an attachment and a permission request follow the file too", async () => {
    const { agent } = await running();
    expect(agentInternals(agent).sessionAccess.isAttachmentBarred(GROUP, join(READ_DIR, "f.txt"))).toBe(true);
    write(entry({ extraRead: [READ_DIR] }));
    expect(agentInternals(agent).sessionAccess.isAttachmentBarred(GROUP, join(READ_DIR, "f.txt"))).toBe(false);
    const ask = await toolsOf(agent, GROUP).find((t) => t.name === "request_permission")!.handler({ path: READ_DIR, access: "read", reason: "x" }, {});
    expect(ask.content[0].text).toMatch(/already/);
  });

  it("a file that cannot be read or is not valid keeps what was in force, open or closed", async () => {
    await running();
    const bad = ["", "{", "[]", { groupSandbox: null }, { groupShellAllowlist: GROUP }, entry({ unsandboxed: "yes" }), entry({ extraRead: ["/"] })];
    for (const value of bad) {
      write(value);
      expect(await shell(), JSON.stringify(value)).toBe("sandboxed");
    }
    write(entry({ extraRead: [READ_DIR] }));
    expect(await shell()).toBe("sandboxed +read");
    for (const value of [...bad, { ...entry({ unsandboxed: true }), groupShellAllowlist: null }]) {
      write(value);
      expect(await shell(), JSON.stringify(value)).toBe("sandboxed +read");
    }
    rmSync(agentEnv.configFilePath);
    expect(await shell()).toBe("sandboxed +read");
    if (process.getuid?.() !== 0) {
      write(entry({ unsandboxed: true }));
      chmodSync(agentEnv.configFilePath, 0o000);
      expect(await shell()).toBe("sandboxed +read");
      chmodSync(agentEnv.configFilePath, 0o600);
      expect(await shell()).toBe("unsandboxed");
    }
  });

  it("and so it does for a group in force as unsandboxed: a bad file changes nothing, and a good one sandboxes it again", async () => {
    await running();
    write(entry({ unsandboxed: true }));
    expect([await shell(), await reads()]).toEqual(["unsandboxed", true]);
    for (const value of ["", "{", "[]", { groupSandbox: null }, { groupShellAllowlist: OTHER }, entry({ unsandboxed: "no" }), { ...entry({}), groupShellAllowlist: null }]) {
      write(value);
      expect([await shell(), await reads()], JSON.stringify(value)).toEqual(["unsandboxed", true]);
      expect(await judge(GROUP, "Read", { file_path: privateFile }), JSON.stringify(value)).toBe("deny");
    }
    rmSync(agentEnv.configFilePath);
    expect(await shell()).toBe("unsandboxed");
    if (process.getuid?.() !== 0) {
      write({});
      chmodSync(agentEnv.configFilePath, 0o000);
      expect(await shell()).toBe("unsandboxed");
      chmodSync(agentEnv.configFilePath, 0o600);
    }
    write({});
    expect([await shell(), await reads()]).toEqual(["sandboxed", false]);
  });

  it("groupFullAccess in the file changes nothing until a restart, either way", async () => {
    const { agent } = await running();
    write({ groupFullAccess: [GROUP], ...entry({ extraRead: [READ_DIR] }) });
    expect([await shell(), await reads()]).toEqual(["sandboxed +read", true]);
    expect(await judge(GROUP, "Read", { file_path: privateFile })).toBe("deny");
    expect(agent.toolPorts.access.isPrivateMemoryBarred(GROUP)).toBe(true);
    expect(toolsOf(agent, GROUP).some((t) => t.name === "task_spawn")).toBe(false);

    mockConfig.groupFullAccess = [GROUP]; // as a start with it would have read it
    write({ groupFullAccess: [] });
    expect(await shell()).toBe("unsandboxed");
    expect(await judge(GROUP, "Read", { file_path: privateFile })).not.toBe("deny");
    expect(agent.toolPorts.access.isPrivateMemoryBarred(GROUP)).toBe(false);
  });
});
