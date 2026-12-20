import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, drainQueue, installAgentTestHooks, makeMsg, mockConfig, mockSdk, ownerIdentity, resetConfig, useRealAdmission } from "./helpers/agent-harness.js";
import { agentEnv, GROUP_PROMPT_MARK } from "./helpers/agent-mocks.js";
import { createTomoInternalMcpServer } from "../src/mcp/internal-server.js";
import { PERMISSION_NOT_SANDBOXED } from "../src/mcp/permission-tools.js";

installAgentTestHooks();

const OWNER = "+15555550123";
const OWNER_KEY = "dm:alex";
const GROUP_CHAT = "any;+;group1";
const GROUP_KEY = `imessage:${GROUP_CHAT}`;
const MEMBER = "+15555550999";

// Outside the workspace and the temp dirs (both are granted to every group turn).
const cacheDir = join(process.cwd(), "node_modules", ".cache");
mkdirSync(cacheDir, { recursive: true });
const EXTERNAL = realpathSync.native(mkdtempSync(join(cacheDir, "tomo-agent-perm-")));
afterAll(() => rmSync(EXTERNAL, { recursive: true, force: true }));

type ToolResult = { content: Array<{ text: string }>; isError?: boolean };
type ToolHandle = { name: string; handler: (args: Record<string, unknown>) => Promise<ToolResult> };

// Every Agent a test builds is stopped after it, like the rest of the area.
const started: Array<InstanceType<typeof Agent>> = [];
afterEach(async () => {
  for (const agent of started.splice(0)) await agent.stop();
});

function setup() {
  useRealAdmission();
  resetConfig({
    channelAllowlists: { imessage: [GROUP_CHAT] },
    identities: [ownerIdentity("alex", { imessage: OWNER })],
  });
  const agent = new Agent();
  started.push(agent);
  const im = new MockChannel("imessage");
  im.sendIds = true;
  agent.addChannel(im);
  const tools = (sessionKey: string) => (createTomoInternalMcpServer(agent.toolPorts, sessionKey) as unknown as { tools: ToolHandle[] }).tools;
  const call = (sessionKey: string, args: Record<string, unknown>) => tools(sessionKey).find((t) => t.name === "request_permission")!.handler(args);
  return { agent, im, tools, call };
}

const permissionPrompts = () => mockSdk.promptsBySession.filter((p) => p.text.includes('type="permission"'));

describe("request_permission through the Agent", () => {
  beforeEach(() => { vi.clearAllMocks(); mockSdk.responseFn = () => "ok"; });

  it("is offered on group and owner sessions, and refuses on the owner's own turn", async () => {
    const { tools, call } = setup();
    expect(tools(GROUP_KEY).map((t) => t.name)).toContain("request_permission");
    expect(tools(OWNER_KEY).map((t) => t.name)).toContain("request_permission");
    const own = await call(OWNER_KEY, { path: EXTERNAL, access: "read", reason: "x" });
    expect(own).toMatchObject({ isError: true });
    expect(own.content[0].text).toBe(PERMISSION_NOT_SANDBOXED);
  });

  it("blocks edit and unsend on the actual permission message, by match and by default", async () => {
    const { agent, im, call } = setup();
    const editMessage = vi.fn(async () => {});
    const unsendMessage = vi.fn(async () => {});
    Object.assign(im, {
      recentMessages: () => [{ fromMe: true, text: im.sent[1].text, id: "sent-2", timestamp: Date.now() }],
      editMessage, unsendMessage,
    });
    await call(GROUP_KEY, { path: EXTERNAL, access: "read", reason: "review" });
    expect(await agent.toolPorts.send.editSentMessage(GROUP_KEY, "corrected text", "needs the owner")).toMatchObject({ ok: false, error: expect.stringContaining("Permission prompts") });
    expect(await agent.toolPorts.send.unsendMessage(GROUP_KEY)).toMatchObject({ ok: false, error: expect.stringContaining("Permission prompts") });
    expect(editMessage).not.toHaveBeenCalled();
    expect(unsendMessage).not.toHaveBeenCalled();
  });

  it("the Agent will not advertise a configured but offline web card", async () => {
    const { agent, im } = setup();
    const web = Object.assign(new MockChannel("web"), {
      permissionSurfaceReady: () => false,
      publishPermissionRequests: vi.fn(),
    });
    agent.addChannel(web);
    const result = await agent.permissionBroker.requestAction({
      sessionKey: OWNER_KEY, groupKey: GROUP_KEY, tool: "task_spawn",
      summary: "review", detail: "x".repeat(601), run: async () => "done",
    });
    // Asked all the same, through the owner's private chat; the offline card gets nothing.
    expect(result).toMatchObject({ status: "pending" });
    expect(im.sent.map((m) => m.chatId)).toEqual([OWNER, GROUP_CHAT]);
    expect(web.publishPermissionRequests).not.toHaveBeenCalled();
  });

  it.each([true, undefined])("an iMessage approval requires a positively unedited quoted row (%s)", async (replyToEdited) => {
    const { agent, im, call } = setup();
    await call(GROUP_KEY, { path: EXTERNAL, access: "read", reason: "review" });
    await im.simulateMessage({ ...ownerReply(im, "ok", "sent-2"), replyToEdited });
    await drainQueue(agent);
    expect(agent.permissionBroker.views()).toHaveLength(0);
    expect(permissionPrompts()[0].text).toContain("denied");
    expect(im.sent[2]).toMatchObject({ plainText: true });
  });

  it("asks the owner; the owner's real reply there is taken, and the group's session is told", async () => {
    const { agent, im, call } = setup();
    const opened = await call(GROUP_KEY, { path: EXTERNAL, access: "write", reason: "run the build" });
    const pending = JSON.parse(opened.content[0].text) as { status: string; code: string };
    expect(pending.status).toBe("pending");
    // In full to the owner's own handle only; the group gets a line without the path.
    expect(im.sent.map((m) => m.chatId)).toEqual([OWNER, GROUP_CHAT]);
    expect(im.sent[0].text).toContain(EXTERNAL);
    expect(im.sent[1].text).not.toMatch(/tomo-agent-perm|run the build/);

    await im.simulateMessage(ownerReply(im, "永久", "sent-2"));
    await drainQueue(agent);
    // The reply never reached a prompt as text of its own …
    expect(mockSdk.promptsBySession.some((p) => p.text.includes("永久") && !p.text.includes('type="permission"'))).toBe(false);
    // … the group's session got the outcome …
    expect(permissionPrompts().map((p) => p.sessionKey)).toEqual([GROUP_KEY]);
    expect(permissionPrompts()[0].text).toContain("allowed_always");
    // … and the grant is in the config file (with a backup of the old one) and in force.
    const written = JSON.parse(readFileSync(agentEnv.configFilePath, "utf8"));
    expect(written.groupSandbox.groups[GROUP_KEY].extraWrite).toEqual([EXTERNAL]);
    expect(agent.toolPorts.access.barredGroupAccess(GROUP_KEY, GROUP_KEY).files.write).toEqual([EXTERNAL]);
    expect(existsSync(join(mockConfig.tomoHome, "data", "permissions", "group-requests.jsonl"))).toBe(true);
    expect(im.sent.some((m) => m.chatId === GROUP_CHAT && m.text.startsWith(`Always allowed (${pending.code})`))).toBe(true);
    expect(im.sent.filter((m) => m.chatId === GROUP_CHAT).some((m) => m.text.includes(EXTERNAL))).toBe(false);
  });

  it("the owner's reply in their private chat (its GUID, not the handle it was sent to) is taken, and never becomes a message", async () => {
    const { agent, im, call } = setup();
    await call(GROUP_KEY, { path: EXTERNAL, access: "read", reason: "x" });
    await im.simulateMessage(makeMsg({ chatId: `any;-;${OWNER}`, senderId: OWNER, text: "ok", rawText: "ok", replyToId: "sent-1", replyToText: im.sent[0].text, replyToEdited: false }));
    await drainQueue(agent);
    expect(permissionPrompts().map((p) => p.sessionKey)).toEqual([GROUP_KEY]);
    expect(permissionPrompts()[0].text).toContain("allowed_once");
    expect(mockSdk.promptsBySession.filter((p) => p.sessionKey === OWNER_KEY)).toEqual([]);
  });

  it("Allow once holds in the turn that carries the answer, and is gone after it", async () => {
    const { agent, im, call } = setup();
    await call(GROUP_KEY, { path: EXTERNAL, access: "read", reason: "x" });
    const seen: boolean[] = [];
    mockSdk.responseFn = () => {
      seen.push(agent.toolPorts.access.barredGroupAccess(GROUP_KEY, GROUP_KEY).files.read.includes(EXTERNAL));
      return "ok";
    };
    await im.simulateMessage(ownerReply(im, "可", "sent-2"));
    await drainQueue(agent);
    expect(permissionPrompts().map((p) => p.sessionKey)).toEqual([GROUP_KEY]);
    expect(seen).toEqual([true]);
    expect(agent.toolPorts.access.barredGroupAccess(GROUP_KEY, GROUP_KEY).files.read).toEqual([]);
    // The next group turn does not inherit it.
    await im.simulateMessage(makeMsg({ chatId: GROUP_CHAT, isGroup: true, senderId: MEMBER, text: "and now?" }));
    await drainQueue(agent);
    expect(seen).toEqual([true, false]);
  });

  it("a group member replying \"可\" to the request approves nothing; the message reaches the group's session as an ordinary one", async () => {
    const { agent, im, call } = setup();
    await call(GROUP_KEY, { path: EXTERNAL, access: "read", reason: "x" });
    await im.simulateMessage({ ...ownerReply(im, "可", "sent-2"), senderId: MEMBER });
    await drainQueue(agent);
    expect(agent.permissionBroker.views()).toHaveLength(1);
    expect(permissionPrompts()).toEqual([]);
    // The harness said nothing to them (what went out is the request and the model's own answer).
    expect(im.sent.filter((m) => /Allowed|Denied|no longer open/.test(m.text ?? ""))).toEqual([]);
    expect(mockSdk.promptsBySession.some((p) => p.sessionKey === GROUP_KEY && p.text.includes("可"))).toBe(true);
  });

  it("the owner's \"可\" in the group not sent as a reply to the request approves nothing", async () => {
    const { agent, im, call } = setup();
    await call(GROUP_KEY, { path: EXTERNAL, access: "read", reason: "x" });
    await im.simulateMessage(makeMsg({ chatId: GROUP_CHAT, isGroup: true, senderId: OWNER, text: "可", rawText: "可" }));
    await drainQueue(agent);
    expect(agent.permissionBroker.views()).toHaveLength(1);
    expect(permissionPrompts()).toEqual([]);
  });

  it("a summoned group's request is posted in that group and answered there", async () => {
    const { agent, im } = setup();
    agent["router"].summonGroup("imessage", GROUP_CHAT);
    // A summoned group's turn runs on the owner's dm: session, steered by the group.
    mockSdk.responseFn = () => "ok";
    await im.simulateMessage(makeMsg({ chatId: GROUP_CHAT, isGroup: true, senderId: MEMBER, text: "need that folder" }));
    await drainQueue(agent);
    const result = await agent.permissionBroker.request({ sessionKey: OWNER_KEY, groupKey: GROUP_KEY, path: EXTERNAL, access: "read", reason: "x" });
    expect(result.status).toBe("pending");
    const posted = im.sent.findIndex((m) => m.chatId === GROUP_CHAT && m.text.startsWith("🔐"));
    expect(posted).toBeGreaterThanOrEqual(0);
    // The answer's turn runs on the owner's session for the group: no private memory, and not the owner's own turn.
    const seen: Array<{ barred: boolean; own: boolean }> = [];
    mockSdk.responseFn = () => {
      seen.push({ barred: agent.toolPorts.access.isPrivateMemoryBarred(OWNER_KEY), own: agent.toolPorts.turns.isOwnAudienceTurn(OWNER_KEY) });
      return "ok";
    };
    await im.simulateMessage(ownerReply(im, "ok", `sent-${posted + 1}`));
    await drainQueue(agent);
    expect(permissionPrompts().map((p) => p.sessionKey)).toEqual([OWNER_KEY]);
    expect(seen).toEqual([{ barred: true, own: false }]);
  });
});

describe("groupSandbox edited in config.json while Tomo runs", () => {
  const write = (value: unknown) => writeFileSync(agentEnv.configFilePath, typeof value === "string" ? value : JSON.stringify(value));
  const access = (agent: InstanceType<typeof Agent>, key = GROUP_KEY) => agent.toolPorts.access.barredGroupAccess(key, key);
  const nothing = { files: { everywhere: false, read: [], write: [] }, shell: "sandboxed" };
  const full = { groupSandbox: { groups: { [GROUP_KEY]: { unsandboxed: true } } } };

  it("applies to a running group from its next tool call, both ways, the older list too", () => {
    write({});
    const { agent } = setup();
    expect(access(agent)).toMatchObject(nothing);
    write(full);
    expect(access(agent)).toMatchObject({ shell: "unsandboxed" });
    write({ groupSandbox: { groups: { [GROUP_KEY]: { extraRead: ["/srv/a"] } } } });
    expect(access(agent)).toMatchObject({ shell: "sandboxed", files: { read: ["/srv/a"] } });
    write({ groupShellAllowlist: [GROUP_KEY] });
    expect(access(agent)).toMatchObject({ shell: "unsandboxed" });
    write({ model: "x" });
    expect(access(agent)).toMatchObject(nothing);
  });

  it("an edit made while Tomo was starting, or one that could not be read at first, is not lost", () => {
    write(full);
    const { agent } = setup(); // the config in memory is older: read before this edit
    expect(access(agent)).toMatchObject({ shell: "unsandboxed" });
    write({});
    chmodSync(agentEnv.configFilePath, 0o000);
    expect(access(agent)).toMatchObject({ shell: "unsandboxed" });
    chmodSync(agentEnv.configFilePath, 0o600);
    expect(access(agent)).toMatchObject(nothing);
  });

  it("a file that is missing, half written or invalid changes nothing, and opens nothing", () => {
    write(full);
    const { agent } = setup();
    write({ ...full, model: "x" });
    expect(access(agent)).toMatchObject({ shell: "unsandboxed" });
    for (const bad of ["", '{"groupSandbox": {"gro', "[]", { groupSandbox: null }, { ...full, groupShellAllowlist: null }, { groupSandbox: { groups: { [GROUP_KEY]: { unsandboxed: "no" } } } },
      { groupSandbox: { groups: { "imessage:any;+;group2": { extraRead: ["/"] } } } }, { groupShellAllowlist: "imessage:any;+;group2" }]) {
      write(bad);
      expect(access(agent), JSON.stringify(bad)).toMatchObject({ shell: "unsandboxed" });
      expect(access(agent, "imessage:any;+;group2"), JSON.stringify(bad)).toMatchObject(nothing);
    }
    rmSync(agentEnv.configFilePath);
    expect(access(agent)).toMatchObject({ shell: "unsandboxed" });
    write({});
    expect(access(agent)).toMatchObject(nothing);
  });

  it("nothing else in the file is picked up: groupFullAccess still needs a restart", () => {
    write({});
    const { agent } = setup();
    write({ ...full, groupFullAccess: [GROUP_KEY] });
    expect(access(agent)).toMatchObject({ shell: "unsandboxed" });
    expect(agent.toolPorts.access.fullAccessGroup(GROUP_KEY)).toBeUndefined();
    expect(agent.toolPorts.access.isPrivateMemoryBarred(GROUP_KEY)).toBe(true);
  });
});

describe("a group's call it may not make by itself, through the Agent", () => {
  beforeEach(() => { vi.clearAllMocks(); mockSdk.responseFn = () => "ok"; });

  const memoryCall = (tools: (key: string) => ToolHandle[], args: Record<string, unknown>) =>
    tools(GROUP_KEY).find((t) => t.name === "memory_write")!.handler(args);
  const target = () => join(mockConfig.workspaceDir, "memory", "projects", "from-group.md");
  const content = "---\ndescription: saved from the group\n---\n- a fact\n";

  it("a memory write outside the group's folder is asked; a member's reply does nothing, the owner's makes it", async () => {
    const { agent, im, tools } = setup();
    const r = await memoryCall(tools, { path: "projects/from-group.md", content, if_version: "new" });
    expect(JSON.parse(r.content[0].text).status).toBe("pending_owner");
    expect(im.sent.map((m) => m.chatId)).toEqual([OWNER, GROUP_CHAT]);
    expect(im.sent[1].text).not.toContain("from-group");
    expect(existsSync(target())).toBe(false);

    await im.simulateMessage({ ...ownerReply(im, "可", "sent-2"), senderId: MEMBER });
    await drainQueue(agent);
    expect(existsSync(target())).toBe(false);
    expect(permissionPrompts()).toEqual([]);

    await im.simulateMessage(makeMsg({ chatId: GROUP_CHAT, isGroup: true, senderId: OWNER, text: "可", rawText: "可" }));
    await drainQueue(agent);
    expect(existsSync(target())).toBe(false);

    await im.simulateMessage(ownerReply(im, "可", "sent-2"));
    await vi.waitFor(() => expect(existsSync(target())).toBe(true));
    await drainQueue(agent);
    expect(readFileSync(target(), "utf8")).toBe(content);
    await vi.waitFor(() => expect(permissionPrompts().map((p) => p.sessionKey)).toEqual([GROUP_KEY]));
    expect(permissionPrompts()[0].text).toContain("ran it for you");
  });
});

function ownerReply(im: MockChannel, text: string, replyToId: string) {
  const replyToText = im.sent[Number(replyToId.slice(5)) - 1].text;
  return makeMsg({ chatId: GROUP_CHAT, isGroup: true, senderId: OWNER, text: `[replying to: "…"] ${text}`, rawText: text, replyToId, replyToText, replyToEdited: false });
}

// groupFullAccess: a listed group's turn is the owner's own (no bar, the
// owner's tools and prompt); every other group is unchanged.
describe("groupFullAccess through the Agent", () => {
  beforeEach(() => { vi.clearAllMocks(); mockSdk.responseFn = () => "ok"; });
  const OTHER_GROUP_KEY = "imessage:any;+;group2";
  const registry = (agent: InstanceType<typeof Agent>) => agent["turnScope"].turnAudiences;
  const topic = "---\ndescription: x\n---\n- a fact\n";
  const tool = (tools: ToolHandle[], name: string) => tools.find((t) => t.name === name);
  const mem = (...p: string[]) => join(mockConfig.workspaceDir, "memory", ...p);

  function listed() {
    const env = setup();
    mockConfig.groupFullAccess = [GROUP_KEY];
    return env;
  }

  it("a listed group's own turn has the owner's reach: no bar, private memory, the owner's tools, nothing asked", async () => {
    const { agent, im, tools, call } = listed();
    registry(agent).begin(GROUP_KEY, [GROUP_KEY]);
    expect(agent.toolPorts.access.fullAccessGroup(GROUP_KEY)).toBe(GROUP_KEY);
    expect(agent.toolPorts.access.isPrivateMemoryBarred(GROUP_KEY)).toBe(false);
    expect(agent["sessionAccess"].isAttachmentBarred(GROUP_KEY, join(mockConfig.workspaceDir, "memory", "private", "x.md"))).toBe(false);
    // Nothing to ask for: the turn is not sandboxed.
    expect((await call(GROUP_KEY, { path: EXTERNAL, access: "write", reason: "x" })).content[0].text).toBe(PERMISSION_NOT_SANDBOXED);
    const own = tools(GROUP_KEY);
    for (const name of ["task_spawn", "task_status", "task_cancel", "task_message"]) expect(tool(own, name), name).toBeDefined();
    const w = await tool(own, "memory_write")!.handler({ path: "private/full.md", content: topic, if_version: "new" });
    expect(w.isError).toBeUndefined();
    expect(existsSync(mem("private", "full.md"))).toBe(true);
    expect((await tool(own, "memory_write")!.handler({ path: "projects/shared.md", content: topic, if_version: "new" })).isError).toBeUndefined();
    expect(im.sent).toEqual([]);
  });

  it("an unlisted group is unchanged: barred, no task tools, a shared write asked, private refused", async () => {
    const { agent, im, tools } = setup();
    mockConfig.groupFullAccess = [OTHER_GROUP_KEY];
    expect(agent.toolPorts.access.fullAccessGroup(GROUP_KEY)).toBeUndefined();
    expect(agent.toolPorts.access.isPrivateMemoryBarred(GROUP_KEY)).toBe(true);
    const own = tools(GROUP_KEY);
    expect(tool(own, "task_spawn")).toBeUndefined();
    expect((await tool(own, "memory_write")!.handler({ path: "private/x.md", content: topic, if_version: "new" })).isError).toBe(true);
    const w = await tool(own, "memory_write")!.handler({ path: "projects/unlisted.md", content: topic, if_version: "new" });
    expect(JSON.parse(w.content[0].text).status).toBe("pending_owner");
    expect(existsSync(mem("projects", "unlisted.md"))).toBe(false);
    expect(im.sent.map((m) => m.chatId)).toEqual([OWNER, GROUP_CHAT]);
  });

  it("a turn another group is steering on the listed group's session gets nothing from the list", async () => {
    const { agent, tools } = listed();
    const own = registry(agent).begin(GROUP_KEY, [GROUP_KEY]);
    const stranger = registry(agent).begin(GROUP_KEY, [OTHER_GROUP_KEY]);
    expect(agent.toolPorts.access.fullAccessGroup(GROUP_KEY)).toBeUndefined();
    expect(agent.toolPorts.access.isPrivateMemoryBarred(GROUP_KEY)).toBe(true);
    expect((await tool(tools(GROUP_KEY), "memory_write")!.handler({ path: "private/y.md", content: topic, if_version: "new" })).isError).toBe(true);
    expect(existsSync(mem("private", "y.md"))).toBe(false);
    registry(agent).end(GROUP_KEY, stranger);
    // The owner's delegate beside the group's own turn, and no live turn at all (a scheduled job, a task's report), keep it.
    const owners = registry(agent).begin(GROUP_KEY, ["dm"]);
    expect(agent.toolPorts.access.fullAccessGroup(GROUP_KEY)).toBe(GROUP_KEY);
    registry(agent).end(GROUP_KEY, owners);
    registry(agent).end(GROUP_KEY, own);
    expect(agent.toolPorts.access.fullAccessGroup(GROUP_KEY)).toBe(GROUP_KEY);
  });

  it("summoned into the owner's DM it has the owner's reach; a mixed batch and an unlisted group do not", async () => {
    const { agent, tools } = listed();
    const summoned = registry(agent).begin(OWNER_KEY, [GROUP_KEY]);
    expect(agent.toolPorts.access.fullAccessGroup(OWNER_KEY)).toBe(GROUP_KEY);
    expect(agent.toolPorts.access.isPrivateMemoryBarred(OWNER_KEY)).toBe(false);
    // Its tools see the owner's reach: the owner's tasks, private memory.
    const dmTools = tools(OWNER_KEY);
    expect((await tool(dmTools, "memory_write")!.handler({ path: "private/summoned.md", content: topic, if_version: "new" })).isError).toBeUndefined();
    // The owner's own schedules and todos too.
    expect((await tool(dmTools, "todo_add")!.handler({ title: "owner's item", next: "do it", waiting_on: "me" })).isError).toBeFalsy();
    registry(agent).end(OWNER_KEY, summoned);
    expect((await tool(dmTools, "todo_list")!.handler({})).content[0].text).toContain("owner's item");
    const again = registry(agent).begin(OWNER_KEY, [GROUP_KEY]);
    expect((await tool(dmTools, "todo_list")!.handler({})).content[0].text).toContain("owner's item");
    registry(agent).end(OWNER_KEY, again);
    const back = registry(agent).begin(OWNER_KEY, [GROUP_KEY]);
    // The turn is still not the owner's for what is about the owner's own chat (their notes, the shared prompt).
    expect(agent.toolPorts.turns.isOwnAudienceTurn(OWNER_KEY)).toBe(false);
    const mixed = registry(agent).begin(OWNER_KEY, ["dm"]);
    expect(agent.toolPorts.access.fullAccessGroup(OWNER_KEY)).toBeUndefined();
    expect(agent.toolPorts.access.isPrivateMemoryBarred(OWNER_KEY)).toBe(true);
    registry(agent).end(OWNER_KEY, mixed);
    registry(agent).end(OWNER_KEY, back);
    const other = registry(agent).begin(OWNER_KEY, [OTHER_GROUP_KEY]);
    expect(agent.toolPorts.turns.isOwnAudienceTurn(OWNER_KEY)).toBe(false);
    expect(agent.toolPorts.access.isPrivateMemoryBarred(OWNER_KEY)).toBe(true);
    registry(agent).end(OWNER_KEY, other);
  });

  it("a listed group's session is built with the owner's prompt, an unlisted one with the group prompt", async () => {
    const { agent, im } = listed();
    await im.simulateMessage(makeMsg({ chatId: GROUP_CHAT, isGroup: true, senderId: MEMBER, text: "hello" }));
    await drainQueue(agent);
    const listedPrompt = mockSdk.promptsBySession.find((p) => p.sessionKey === GROUP_KEY)!.systemPrompt;
    expect(listedPrompt).not.toContain(GROUP_PROMPT_MARK);
  });

  it("the session's own tool guard (built by the Claude runtime) lets a listed group read private memory, and still stops an unlisted one", async () => {
    type Hook = (input: unknown, id: string | undefined, ctx: { signal: AbortSignal }) => Promise<{ hookSpecificOutput?: { permissionDecision?: string } }>;
    const decisionFor = async (sessionKey: string) => {
      const options = mockSdk.optionsBySession.find((o) => o.sessionKey === sessionKey)!.options as { hooks: { PreToolUse: Array<{ hooks: Hook[] }> } };
      // The guard's private dir as the workspace mock names it.
      const input = { hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: "/tmp/tomo-mock/workspace/memory/private/x.md" } };
      const out: Array<string | undefined> = [];
      for (const m of options.hooks.PreToolUse) for (const h of m.hooks) out.push((await h(input, "t1", { signal: new AbortController().signal }))?.hookSpecificOutput?.permissionDecision);
      return out.includes("deny") ? "deny" : "allow";
    };
    const { agent, im } = listed();
    await im.simulateMessage(makeMsg({ chatId: GROUP_CHAT, isGroup: true, senderId: MEMBER, text: "hello" }));
    await drainQueue(agent);
    expect(await decisionFor(GROUP_KEY)).toBe("allow");
    mockConfig.groupFullAccess = [OTHER_GROUP_KEY];
    expect(await decisionFor(GROUP_KEY)).toBe("deny");
  });

  it("in a listed group, the owner's own messages count as their words for task_message; a member's do not", async () => {
    const { agent, im } = listed();
    const seen: Array<Array<{ text: string }>> = [];
    mockSdk.responseFn = () => { seen.push(agent.toolPorts.turns.turnOwnerMessages(GROUP_KEY)); return "ok"; };
    await im.simulateMessage(makeMsg({ chatId: GROUP_CHAT, isGroup: true, senderId: OWNER, text: "yes, go on" }));
    await drainQueue(agent);
    await im.simulateMessage(makeMsg({ chatId: GROUP_CHAT, isGroup: true, senderId: MEMBER, text: "yes, go on (member)" }));
    await drainQueue(agent);
    expect(seen.map((m) => m.map((x) => x.text))).toEqual([["yes, go on"], []]);
  });

  it("an unlisted group's session keeps the group prompt", async () => {
    const { agent, im } = setup();
    await im.simulateMessage(makeMsg({ chatId: GROUP_CHAT, isGroup: true, senderId: MEMBER, text: "hello" }));
    await drainQueue(agent);
    expect(mockSdk.promptsBySession.find((p) => p.sessionKey === GROUP_KEY)!.systemPrompt).toContain(GROUP_PROMPT_MARK);
  });
});
