import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, drainQueue, installAgentTestHooks, makeMsg, mockConfig, mockSdk, ownerIdentity, resetConfig, useRealAdmission } from "./helpers/agent-harness.js";
import { agentEnv } from "./helpers/agent-mocks.js";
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
  const tools = (sessionKey: string) => (createTomoInternalMcpServer(agent, sessionKey) as unknown as { tools: ToolHandle[] }).tools;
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
      recentMessages: () => [{ fromMe: true, text: im.sent[0].text, id: "sent-1", timestamp: Date.now() }],
      editMessage, unsendMessage,
    });
    await call(GROUP_KEY, { path: EXTERNAL, access: "read", reason: "review" });
    expect(await agent.editSentMessage(GROUP_KEY, "corrected text", "review")).toMatchObject({ ok: false, error: expect.stringContaining("Permission prompts") });
    expect(await agent.unsendMessage(GROUP_KEY)).toMatchObject({ ok: false, error: expect.stringContaining("Permission prompts") });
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
    // A long call is still asked in the group, cut and marked as cut; the offline card gets nothing.
    expect(result).toMatchObject({ status: "pending" });
    expect(im.sent).toHaveLength(1);
    expect(im.sent[0].text).toContain("(truncated, full text on the web)");
    expect(web.publishPermissionRequests).not.toHaveBeenCalled();
  });

  it.each([true, undefined])("an iMessage approval requires a positively unedited quoted row (%s)", async (replyToEdited) => {
    const { agent, im, call } = setup();
    await call(GROUP_KEY, { path: EXTERNAL, access: "read", reason: "review" });
    await im.simulateMessage({ ...ownerReply(im, "ok", "sent-1"), replyToEdited });
    await drainQueue(agent);
    expect(agent.permissionBroker.views()).toHaveLength(0);
    expect(permissionPrompts()[0].text).toContain("denied");
    expect(im.sent[1]).toMatchObject({ plainText: true });
  });

  it("asks in the group; the owner's real reply there is taken, and the group's session is told", async () => {
    const { agent, im, call } = setup();
    const opened = await call(GROUP_KEY, { path: EXTERNAL, access: "write", reason: "run the build" });
    const pending = JSON.parse(opened.content[0].text) as { status: string; code: string };
    expect(pending.status).toBe("pending");
    expect(im.sent).toHaveLength(1);
    expect(im.sent[0].chatId).toBe(GROUP_CHAT); // the group, never the owner's DM
    expect(im.sent[0].text).toContain(EXTERNAL);

    await im.simulateMessage(ownerReply(im, "永久", "sent-1"));
    await drainQueue(agent);
    // The reply never reached a prompt as text of its own …
    expect(mockSdk.promptsBySession.some((p) => p.text.includes("永久") && !p.text.includes('type="permission"'))).toBe(false);
    // … the group's session got the outcome …
    expect(permissionPrompts().map((p) => p.sessionKey)).toEqual([GROUP_KEY]);
    expect(permissionPrompts()[0].text).toContain("allowed_always");
    // … and the grant is in the config file (with a backup of the old one) and in force.
    const written = JSON.parse(readFileSync(agentEnv.configFilePath, "utf8"));
    expect(written.groupSandbox.groups[GROUP_KEY].extraWrite).toEqual([EXTERNAL]);
    expect(agent.groupSandboxFor(GROUP_KEY).groups[GROUP_KEY].extraWrite).toEqual([EXTERNAL]);
    expect(existsSync(join(mockConfig.tomoHome, "data", "permissions", "group-requests.jsonl"))).toBe(true);
    expect(im.sent.some((m) => m.chatId === GROUP_CHAT && m.text.startsWith(`Always allowed (${pending.code})`))).toBe(true);
  });

  it("Allow once holds in the turn that carries the answer, and is gone after it", async () => {
    const { agent, im, call } = setup();
    await call(GROUP_KEY, { path: EXTERNAL, access: "read", reason: "x" });
    const seen: boolean[] = [];
    mockSdk.responseFn = () => {
      seen.push((agent.groupSandboxFor(GROUP_KEY).groups[GROUP_KEY]?.extraRead ?? []).includes(EXTERNAL));
      return "ok";
    };
    await im.simulateMessage(ownerReply(im, "可", "sent-1"));
    await drainQueue(agent);
    expect(permissionPrompts().map((p) => p.sessionKey)).toEqual([GROUP_KEY]);
    expect(seen).toEqual([true]);
    expect(agent.groupSandboxFor(GROUP_KEY).groups[GROUP_KEY]).toBeUndefined();
    // The next group turn does not inherit it.
    await im.simulateMessage(makeMsg({ chatId: GROUP_CHAT, isGroup: true, senderId: MEMBER, text: "and now?" }));
    await drainQueue(agent);
    expect(seen).toEqual([true, false]);
  });

  it("a group member replying \"可\" to the request approves nothing; the message reaches the group's session as an ordinary one", async () => {
    const { agent, im, call } = setup();
    await call(GROUP_KEY, { path: EXTERNAL, access: "read", reason: "x" });
    await im.simulateMessage({ ...ownerReply(im, "可", "sent-1"), senderId: MEMBER });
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
    (agent as unknown as { router: { summonGroup(channel: string, chatId: string): void } }).router.summonGroup("imessage", GROUP_CHAT);
    // A summoned group's turn runs on the owner's dm: session, steered by the group.
    mockSdk.responseFn = () => "ok";
    await im.simulateMessage(makeMsg({ chatId: GROUP_CHAT, isGroup: true, senderId: MEMBER, text: "need that folder" }));
    await drainQueue(agent);
    const result = await agent.permissionBroker.request({ sessionKey: OWNER_KEY, groupKey: GROUP_KEY, path: EXTERNAL, access: "read", reason: "x" });
    expect(result.status).toBe("pending");
    const posted = im.sent.findIndex((m) => m.chatId === GROUP_CHAT && m.text.startsWith("🔐"));
    expect(posted).toBeGreaterThanOrEqual(0);
    await im.simulateMessage(ownerReply(im, "ok", `sent-${posted + 1}`));
    await drainQueue(agent);
    expect(permissionPrompts().map((p) => p.sessionKey)).toEqual([OWNER_KEY]);
  });
});

describe("a group's call it may not make by itself, through the Agent", () => {
  beforeEach(() => { vi.clearAllMocks(); mockSdk.responseFn = () => "ok"; });

  const memoryCall = (tools: (key: string) => ToolHandle[], args: Record<string, unknown>) =>
    tools(GROUP_KEY).find((t) => t.name === "memory_write")!.handler(args);
  const target = () => join(mockConfig.workspaceDir, "memory", "projects", "from-group.md");
  const content = "---\ndescription: saved from the group\n---\n- a fact\n";

  it("a memory write outside the group's folder is asked in the group; a member's reply does nothing, the owner's makes it", async () => {
    const { agent, im, tools } = setup();
    const r = await memoryCall(tools, { path: "projects/from-group.md", content, if_version: "new" });
    expect(JSON.parse(r.content[0].text).status).toBe("pending_owner");
    expect(im.sent.map((m) => m.chatId)).toEqual([GROUP_CHAT]);
    expect(existsSync(target())).toBe(false);

    await im.simulateMessage({ ...ownerReply(im, "可", "sent-1"), senderId: MEMBER });
    await drainQueue(agent);
    expect(existsSync(target())).toBe(false);
    expect(permissionPrompts()).toEqual([]);

    await im.simulateMessage(makeMsg({ chatId: GROUP_CHAT, isGroup: true, senderId: OWNER, text: "可", rawText: "可" }));
    await drainQueue(agent);
    expect(existsSync(target())).toBe(false);

    await im.simulateMessage(ownerReply(im, "可", "sent-1"));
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
