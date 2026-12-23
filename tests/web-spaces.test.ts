import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, SessionStore, drainQueue, installAgentTestHooks, mockConfig, mockSdk, mockWorkspace, useRealAdmission, waitFor, agentInternals } from "./helpers/agent-harness.js";
import { ContinuityRunner } from "../src/continuity.js";
import { formatTomoEvent } from "../src/tomo-event.js";
import { isStorableSessionKey } from "../src/cron/scope.js";
import { storeRecallSource } from "../src/mcp/recall-tools.js";
import { WebChannel } from "../src/channels/web.js";
import { watchBus } from "../src/watch/bus.js";
import { WebData } from "../src/web/data.js";
import { webSessionId } from "../src/web/owner.js";
import { WebError, type WebEvent } from "../src/web/protocol.js";
import { instructionsRevision, SpaceStore, spacesDir } from "../src/spaces/store.js";
import { buildOpencodeRequest } from "../src/agent/opencode-wiring.js";
import { SPACE_MEMORY_TOOL_NAMES } from "../src/mcp/memory-tools.js";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// A space end to end: made from the web, written to as the owner, run on the
// normal session path with only its instructions, answered in its own browser session.

installAgentTestHooks();
let agent: Agent;
let web: WebChannel;
let events: WebEvent[];
const SPACE = "space:c1";
const spaceId = webSessionId(SPACE);
beforeEach(() => {
  watchBus.reset();
  rmSync(spacesDir(mockConfig.tomoHome), { recursive: true, force: true });
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
  agent = new Agent();
  web = new WebChannel(mockConfig.owner, undefined, { spaces: agent.webSpaces() });
  agent.addChannel(new MockChannel("telegram")); agent.addChannel(web);
  events = []; web.events.subscribe(({ event }) => events.push(event));
});
afterEach(async () => { await agent.stop(); });
const store = () => new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
const refusal = async (work: Promise<unknown>) => work.then(() => "ok", (err: unknown) => err instanceof WebError ? `${err.status} ${err.code}` : String(err));

describe("a space", () => {
  it("is made from the web, listed as a writable space, and answers in its own session with only its instructions and its memory tools", async () => {
    expect(web.createSpace("Rewrite")).toEqual({ id: spaceId });
    web.saveSpaceInstructions(spaceId, "Rewrite drafts in my voice.", instructionsRevision(""));
    mockSdk.responseFn = () => ["Rewritten."];
    const requestId = randomUUID();
    await web.receive({ requestId, text: "make this nicer", targetId: spaceId }); await drainQueue(agent);

    expect(mockSdk.promptsBySession.map((p) => p.sessionKey)).toEqual([SPACE]);
    const prompt = mockSdk.promptsBySession[0]!.systemPrompt;
    expect(prompt).toContain("Rewrite drafts in my voice.");
    expect(prompt).not.toContain(mockWorkspace.systemPrompt);
    const options = mockSdk.optionsBySession.find((o) => o.sessionKey === SPACE)!.options;
    expect(options).toMatchObject({ tools: [], strictMcpConfig: true, settingSources: [], skills: [], plugins: [], permissionMode: "dontAsk" });
    expect(options.allowedTools).toEqual(SPACE_MEMORY_TOOL_NAMES.map((name) => `mcp__tomo-internal__${name}`));
    expect(Object.keys(options.mcpServers as Record<string, unknown>)).toEqual(["tomo-internal"]);
    // A tool that arrived anyway (a server mounted later) is refused, not run.
    expect(options.allowDangerouslySkipPermissions).toBeUndefined();
    expect(options.canUseTool).toBeUndefined();
    expect((options.settings as Record<string, unknown>).disableClaudeAiConnectors).toBe(true);

    const blocks = events.flatMap((e) => e.type === "block" ? [e] : []);
    expect(blocks.map((b) => [b.sessionId, b.text])).toEqual([[spaceId, "Rewritten."]]);
    expect(web.request(requestId)).toMatchObject({ state: "completed", sessionId: spaceId });
    expect(store().get(SPACE).messages.map((m) => m.content)).toEqual(["make this nicer", "Rewritten."]);
    expect(store().get("dm:owner").messages).toEqual([]);

    const catalog = new WebData({ ...mockConfig, owner: mockConfig.owner }).catalog();
    expect(catalog.sessions.find((s) => s.id === spaceId)).toEqual(expect.objectContaining({ title: "Rewrite", kind: "space", writable: true }));
    expect(catalog.sessions.find((s) => s.id === spaceId)).not.toHaveProperty("icon");
    expect(catalog.sessions.find((s) => s.id === spaceId)).not.toHaveProperty("pinned");
    expect(catalog.keys.get(spaceId)).toBe(SPACE);
  });

  it.each([["a space", SPACE, spaceId], ["the owner's DM", "dm:owner", undefined]])("a message written there counts as the owner's: %s", async (_name, key, targetId) => {
    web.createSpace("Rewrite");
    const seen: boolean[] = [];
    mockSdk.responseFn = () => { seen.push(agentInternals(agent).turnScope.turnAudiences.hasOwnerMessage(key)); return ["ok"]; };
    await web.receive({ requestId: randomUUID(), text: "hi", ...(targetId ? { targetId } : {}) }); await drainQueue(agent);
    expect(seen).toEqual([true]);
  });

  it("keeps its conversation when its instructions change: the next turn's prompt has the new ones, after a restart too", async () => {
    web.createSpace("Rewrite");
    const first = web.saveSpaceInstructions(spaceId, "Version one.", instructionsRevision(""));
    mockSdk.responseFn = () => ["ok"];
    mockSdk.nextResult = { session_id: "sdk-space" } as never;
    await web.receive({ requestId: randomUUID(), text: "one", targetId: spaceId }); await drainQueue(agent);
    expect(store().getSdkSessionId(SPACE)).toBe("sdk-space");
    expect(web.spaceInstructions(spaceId)).toEqual(first);
    web.saveSpaceInstructions(spaceId, "Version two.", first.rev);
    expect(store().getSdkSessionId(SPACE)).toBe("sdk-space");
    await web.receive({ requestId: randomUUID(), text: "two", targetId: spaceId }); await drainQueue(agent);
    const turns = () => mockSdk.promptsBySession.filter((p) => p.sessionKey === SPACE);
    const sessions = () => mockSdk.optionsBySession.filter((o) => o.sessionKey === SPACE).map((o) => o.options as { resume?: string; systemPrompt?: unknown });
    expect(turns()[0]!.systemPrompt).toContain("Version one.");
    expect(turns()[1]!.systemPrompt).toContain("Version two.");
    expect(turns()[1]!.systemPrompt).not.toContain("Version one.");
    // The same conversation: resumed, not started over, and its prompt sent afresh rather than the SDK's record of the first.
    expect(sessions().map((o) => o.resume)).toEqual([undefined, "sdk-space"]);
    expect(sessions().every((o) => (o.systemPrompt as { snapshot?: boolean }).snapshot === false)).toBe(true);
    expect(store().getSdkSessionId(SPACE)).toBe("sdk-space");
    expect(store().get(SPACE).messages.map((m) => m.content)).toEqual(["one", "ok", "two", "ok"]);
    expect(turns().some((p) => p.text.includes("<tomo-event"))).toBe(false);

    // After a restart, the same: resumed on the instructions as they now are.
    await agent.stop();
    agent = new Agent();
    web = new WebChannel(mockConfig.owner, undefined, { spaces: agent.webSpaces() });
    agent.addChannel(new MockChannel("telegram")); agent.addChannel(web);
    await web.receive({ requestId: randomUUID(), text: "three", targetId: spaceId }); await drainQueue(agent);
    expect(sessions().at(-1)!.resume).toBe("sdk-space");
    expect(turns().at(-1)!.systemPrompt).toContain("Version two.");
    expect(turns().at(-1)!.systemPrompt).not.toContain("Version one.");
    expect(await refusal(Promise.resolve().then(() => web.saveSpaceInstructions(spaceId, "Stale.", first.rev)))).toBe("409 space_changed");
  });

  it("does not cut a turn short when its instructions change: the running turn ends, the next one has them", async () => {
    web.createSpace("Rewrite");
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    mockSdk.responseFn = async (text) => { if (text.includes("slow")) await held; return ["done"]; };
    const running = web.receive({ requestId: randomUUID(), text: "slow", targetId: spaceId }).then(() => drainQueue(agent));
    await waitFor(() => expect(mockSdk.promptsBySession.some((p) => p.sessionKey === SPACE)).toBe(true));
    web.saveSpaceInstructions(spaceId, "Changed mid-turn.", instructionsRevision(""));
    // Not closed under the running turn: it would be run again.
    const live = () => agentInternals(agent).liveSessionManager.hasLiveSession(SPACE);
    expect(live()).toBe(true);
    release();
    await running;
    expect(store().get(SPACE).messages.map((m) => m.content)).toEqual(["slow", "done"]);
    expect(mockSdk.promptsBySession.filter((p) => p.sessionKey === SPACE && p.text.includes("slow"))).toHaveLength(1);
    await waitFor(() => expect(live()).toBe(false));
    await web.receive({ requestId: randomUUID(), text: "next", targetId: spaceId }); await drainQueue(agent);
    expect(mockSdk.promptsBySession.filter((p) => p.sessionKey === SPACE).at(-1)!.systemPrompt).toContain("Changed mid-turn.");
  });

  it("is renamed and given an icon, which the catalog shows; a conversation that is not one of the owner's spaces cannot be written to", async () => {
    web.createSpace("Rewrite", "✍️");
    expect(new WebData({ ...mockConfig, owner: mockConfig.owner }).catalog().sessions.find((s) => s.id === spaceId)).toMatchObject({ icon: "✍️" });
    web.updateSpace(spaceId, { title: "Drafts", icon: "🚀" });
    expect(new SpaceStore(mockConfig.tomoHome).get("c1")).toMatchObject({ title: "Drafts", icon: "🚀" });
    expect(new WebData({ ...mockConfig, owner: mockConfig.owner }).catalog().sessions.find((s) => s.id === spaceId)).toMatchObject({ title: "Drafts", icon: "🚀" });
    web.updateSpace(spaceId, { icon: "flask" });
    const shown = () => new WebData({ ...mockConfig, owner: mockConfig.owner }).catalog().sessions.find((s) => s.id === spaceId);
    expect(shown()).toMatchObject({ icon: "flask" });
    // One it does not know (a later version's) is no error: the page gets none, and shows the default.
    const file = join(spacesDir(mockConfig.tomoHome), "spaces.json");
    writeFileSync(file, readFileSync(file, "utf8").replace('"flask"', '"from-a-later-version"'));
    expect(shown()).toMatchObject({ title: "Drafts" });
    expect(shown()).not.toHaveProperty("icon");
    web.updateSpace(spaceId, { icon: null });
    expect(new SpaceStore(mockConfig.tomoHome).get("c1")).not.toHaveProperty("icon");
    expect(await refusal(Promise.resolve().then(() => web.updateSpace(spaceId, { icon: "ab" })))).toBe("400 space_icon_invalid");
    expect(events.some((e) => e.type === "invalidate")).toBe(true);
    expect(await refusal(web.receive({ requestId: randomUUID(), text: "hi", targetId: webSessionId("space:c2") }))).toBe("403 owner_dm_only");
    expect(await refusal(web.receive({ requestId: randomUUID(), text: "hi", targetId: webSessionId("telegram:-100") }))).toBe("403 owner_dm_only");
    expect(await refusal(Promise.resolve().then(() => web.updateSpace(webSessionId("space:c2"), { title: "x" })))).toBe("404 session_not_found");
    expect(mockSdk.promptsBySession).toEqual([]);
  });

  it("is deleted by a mark: gone from the catalog, closed to writes, every file where it was, its link kept, its id never reused", async () => {
    web.createSpace("Rewrite");
    web.saveSpaceInstructions(spaceId, "INSTRUCTIONS-MARK", instructionsRevision(""));
    mockSdk.responseFn = () => ["ok"];
    mockSdk.nextResult = { session_id: "sdk-space" } as never;
    const spaceRequest = randomUUID();
    const dmRequest = randomUUID();
    await web.receive({ requestId: spaceRequest, text: "TRANSCRIPT-MARK", targetId: spaceId }); await drainQueue(agent);
    await web.receive({ requestId: dmRequest, text: "in the DM" }); await drainQueue(agent);
    const listed = () => web.snapshot().requests.map((r) => r.requestId);
    expect(listed()).toEqual([spaceRequest, dmRequest]);
    const memory = join(mockConfig.workspaceDir, "memory", "private", "spaces", "c1");
    mkdirSync(memory, { recursive: true });
    writeFileSync(join(memory, "MEMORY.md"), "- MEMORY-MARK\n");
    events.length = 0;

    expect(web.deleteSpace(spaceId)).toEqual({ ok: true });
    expect(events.some((e) => e.type === "invalidate")).toBe(true);
    expect(new SpaceStore(mockConfig.tomoHome).list()).toEqual([]);
    expect(new WebData({ ...mockConfig, owner: mockConfig.owner }).catalog().sessions.some((s) => s.id === spaceId)).toBe(false);
    expect(await refusal(web.receive({ requestId: randomUUID(), text: "hi", targetId: spaceId }))).toBe("403 owner_dm_only");
    expect(await refusal(Promise.resolve().then(() => web.spaceInstructions(spaceId)))).toBe("404 session_not_found");
    expect(await refusal(Promise.resolve().then(() => web.updateSpace(spaceId, { title: "x" })))).toBe("404 session_not_found");
    expect(await refusal(Promise.resolve().then(() => web.deleteSpace(spaceId)))).toBe("404 session_not_found");
    // Its requests leave the list a page loads; asked for by id, one is still there.
    expect(listed()).toEqual([dmRequest]);
    expect(web.request(spaceRequest)).toMatchObject({ requestId: spaceRequest, sessionId: spaceId });

    // Nothing moved: the instructions, the transcript, the memory, and the SDK link, which stays active (no expiry).
    expect(readFileSync(join(spacesDir(mockConfig.tomoHome), "c1", "INSTRUCTIONS.md"), "utf8")).toBe("INSTRUCTIONS-MARK");
    expect(store().get(SPACE).messages.map((m) => m.content)).toContain("TRANSCRIPT-MARK");
    expect(readFileSync(join(memory, "MEMORY.md"), "utf8")).toBe("- MEMORY-MARK\n");
    expect(store().getSdkSessionId(SPACE)).toBe("sdk-space");
    expect(store().getEntry(SPACE)).toMatchObject({ unlinkedAt: null, expiresAt: null });
    expect(JSON.parse(readFileSync(join(spacesDir(mockConfig.tomoHome), "spaces.json"), "utf8")).spaces[0]).toMatchObject({ id: "c1", archivedAt: expect.any(Number) });
    web.createSpace("Next");
    expect(new SpaceStore(mockConfig.tomoHome).list().map((s) => s.id)).toEqual(["c2"]);
  });

  it("lets a turn running when its space is deleted finish, its reply where the space's are", async () => {
    web.createSpace("Rewrite");
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    mockSdk.responseFn = async () => { await held; return ["LATE-REPLY"]; };
    const requestId = randomUUID();
    const running = web.receive({ requestId, text: "slow", targetId: spaceId }).then(() => drainQueue(agent));
    await waitFor(() => expect(mockSdk.promptsBySession.some((p) => p.sessionKey === SPACE)).toBe(true));
    web.deleteSpace(spaceId);
    const live = () => agentInternals(agent).liveSessionManager.hasLiveSession(SPACE);
    expect(live()).toBe(true);
    release();
    await running;
    expect(store().get(SPACE).messages.map((m) => m.content)).toEqual(["slow", "LATE-REPLY"]);
    expect(mockSdk.promptsBySession.filter((p) => p.sessionKey === SPACE)).toHaveLength(1);
    // Closed once the turn ended: nothing of a deleted space keeps running.
    await waitFor(() => expect(live()).toBe(false));
    expect(store().get("dm:owner").messages).toEqual([]);
    expect(events.flatMap((e) => e.type === "block" ? [[e.sessionId, e.text]] : [])).toContainEqual([spaceId, "LATE-REPLY"]);
  });

  it("takes no attachment", async () => {
    web.createSpace("Rewrite");
    expect(await refusal(web.receive({ requestId: randomUUID(), text: "", targetId: spaceId, refiled: ["/tmp/x.pdf"] }))).toBe("400 space_attachments");
    // Nor a Shelf file to ask about: it has no tool to open it with, and the path names the owner's files.
    expect(await refusal(web.receive({ requestId: randomUUID(), text: "", targetId: spaceId, shelf: { path: "notes.md" } }))).toBe("400 space_attachments");
  });

  it("is not admitted by the router while the space does not exist", async () => {
    useRealAdmission();
    const router = agentInternals(agent).router;
    expect(router.isAllowed("web", SPACE)).toBe(false);
    web.createSpace("Rewrite");
    expect(router.isAllowed("web", SPACE)).toBe(true);
    expect(router.isAllowed("web", "space:../c1")).toBe(false);
    expect(router.isAllowed("telegram", SPACE)).toBe(false);
  });

  it("hears of its own interrupted messages; the owner's DM does not", async () => {
    web.createSpace("Rewrite");
    expect(agent.noteInterruptedWebRequests([{ timestamp: 1, text: "a private draft" }], SPACE)).toBe(true);
    // A space that is not there is told nothing now, and the note is kept for the next start.
    expect(agent.noteInterruptedWebRequests([{ timestamp: 1, text: "x" }], "space:c9")).toBe(false);
    // Nor a chat a damaged journal line names: kept, never thrown at startup or sent to the DM.
    expect(agent.noteInterruptedWebRequests([{ timestamp: 1, text: "x" }], "invalid")).toBe(false);
    mockSdk.responseFn = () => ["ok"];
    await web.receive({ requestId: randomUUID(), text: "in the DM" }); await drainQueue(agent);
    await web.receive({ requestId: randomUUID(), text: "in the space", targetId: spaceId }); await drainQueue(agent);
    const textOf = (key: string) => mockSdk.promptsBySession.filter((p) => p.sessionKey === key).map((p) => p.text).join("\n");
    expect(textOf(SPACE)).toContain("a private draft");
    expect(textOf("dm:owner")).not.toContain("a private draft");
  });

  it("stops its own turn from the web, not the owner's", async () => {
    web.createSpace("Rewrite");
    const stopped: string[] = [];
    const withStop = new WebChannel(mockConfig.owner, undefined, { spaces: agent.webSpaces(), stop: async (key) => { stopped.push(key); return true; } });
    expect(await withStop.stopOwnerTurn(spaceId)).toEqual({ stopped: true });
    expect(stopped).toEqual([SPACE]);
    expect(await refusal(withStop.stopOwnerTurn(webSessionId("telegram:-100")))).toBe("404 session_not_found");
  });

  it("gets only its memory tools and no instruction file on OpenCode either, whatever tools it is handed", () => {
    const { prepare } = buildOpencodeRequest(SPACE, { providerID: "openai", modelID: "gpt-test" }, {
      onPromptContext: () => {}, isOwnAudienceTurn: () => true, scopedCallerKey: () => SPACE, backgroundLaunchDenial: () => null, spawnDenial: () => null,
    }, { tools: [{ name: "memory_read" } as never, { name: "send_message" } as never, { name: "memory_delete" } as never], barred: () => false, space: { staticPrompt: "SPACE PROMPT" } });
    expect(prepare.builtinTools).toEqual([]);
    expect(prepare.tools.map((tool) => tool.name)).toEqual(["memory_read"]);
    expect(prepare.stripInstructions?.()).toBe(true);
    expect(prepare.outsideWorkspace).toBe(false);
    expect(prepare.systemPrompt().join("\n")).toContain("SPACE PROMPT");
    expect(prepare.systemPrompt().join("\n")).not.toContain(mockWorkspace.systemPrompt);
  });

  it("conflicts when a request id is reused for another conversation, rather than answering for the first", async () => {
    web.createSpace("Rewrite");
    mockSdk.responseFn = () => ["ok"];
    const requestId = randomUUID();
    await web.receive({ requestId, text: "same text", targetId: spaceId }); await drainQueue(agent);
    expect(await refusal(web.receive({ requestId, text: "same text" }))).toBe("409 request_id_conflict");
    expect(await refusal(web.receive({ requestId, text: "same text", targetId: spaceId }))).toBe("ok");
  });

  it("shows its model on the Study's Model page, read-only", () => {
    web.createSpace("Rewrite");
    const withModels = new WebChannel(mockConfig.owner, undefined, { spaces: agent.webSpaces(), models: { view: () => ({ current: "opus" }) as never, switch: () => ({ ok: true, changed: false }) as never } });
    expect(withModels.model(spaceId)).toMatchObject({ sessionId: spaceId, writable: false });
    expect(() => withModels.switchModel(spaceId, "sonnet", "opus")).toThrow("owner_dm_only");
  });
});

// Once a space has a conversation, what the owner's DM is told or does afterwards stays the DM's.
describe("a space that already has a conversation", () => {
  const OWNER = "dm:owner";
  const prompts = (key: string) => mockSdk.promptsBySession.filter((p) => p.sessionKey === key);
  const seen = (key: string) => prompts(key).map((p) => `${p.systemPrompt}\n${p.text}`).join("\n");
  async function inSpace(text: string): Promise<void> {
    await web.receive({ requestId: randomUUID(), text, targetId: spaceId }); await drainQueue(agent);
  }
  async function inDm(text: string): Promise<void> {
    await web.receive({ requestId: randomUUID(), text }); await drainQueue(agent);
  }
  beforeEach(async () => {
    web.createSpace("Rewrite");
    mockSdk.responseFn = () => ["ok"];
    mockSdk.nextResult = { session_id: "sdk-dm" } as never;
    await inDm("hello dm");
    mockSdk.nextResult = { session_id: "sdk-space" } as never;
    await inSpace("hello space");
  });

  it("is not told what is queued for the owner's DM: notes, a heartbeat, a housekeeping nudge, a sub-session's report", async () => {
    mockSdk.responseFn = (text) => (text.includes('type="subsession-start"') ? "NO_REPLY" : ["ok"]);
    await agent.start();
    agentInternals(agent).pendingNotesQueue
      .queueNote(OWNER, formatTomoEvent("errors", "DM-NOTE-MARK", { name: "delivery" }));
    await (new ContinuityRunner(agent, null) as unknown as { fire(): Promise<void> }).fire();
    await agent.handleCronMessage(formatTomoEvent("context-nudge", "NUDGE-MARK: run lcm_prune"), OWNER, { showTyping: false, suppressDelivery: true });
    const spawned = agent.subsessions!.spawn(OWNER, { title: "Fix it", brief: "BRIEF-MARK" });
    if (!spawned.ok) throw new Error(spawned.error);
    const task = `task:${spawned.record.id}`;
    await waitFor(() => expect(seen(task)).toContain("BRIEF-MARK"));
    agent.subsessions!.finish(task, "REPORT-MARK");
    await inSpace("after");
    await inDm("after");
    await waitFor(() => expect(seen(OWNER)).toContain("REPORT-MARK"));
    // Each reached the DM, so their absence from the space is not for want of being sent.
    for (const mark of ["DM-NOTE-MARK", 'type="heartbeat"', "NUDGE-MARK", "REPORT-MARK"]) {
      expect(seen(OWNER), mark).toContain(mark);
      expect(seen(SPACE), mark).not.toContain(mark);
    }
    expect(seen(SPACE)).not.toContain("BRIEF-MARK");
  });

  it("is not told the owner's memory or roster changed", async () => {
    const before = mockWorkspace.promptContext;
    mockWorkspace.promptContext = { memory: [...before.memory, "- MEMORY-CHANGE-MARK"], people: [...before.people, "- PEOPLE-CHANGE-MARK"] };
    await inSpace("after");
    await inDm("after");
    expect(seen(OWNER)).toContain("MEMORY-CHANGE-MARK");
    expect(seen(SPACE)).not.toContain("MEMORY-CHANGE-MARK");
    expect(seen(SPACE)).not.toContain("PEOPLE-CHANGE-MARK");
  });

  it("is reached by no cron job, send_message or recall_conversation from another conversation", async () => {
    expect(isStorableSessionKey(SPACE)).toBe(false);
    for (const send of [
      () => agent.toolPorts.send.sendToSession(SPACE, "SEND-MARK", OWNER),
      () => agent.toolPorts.send.delegateToSession(SPACE, "DELEGATE-MARK", OWNER),
      () => agent.toolPorts.send.sendToSession(SPACE, "SEND-MARK", "telegram:-100"),
    ]) expect(await send()).toMatchObject({ ok: false });
    await drainQueue(agent);
    expect(seen(SPACE)).not.toContain("DELEGATE-MARK");
    expect(store().get(SPACE).messages.map((m) => m.content)).toEqual(["hello space", "ok"]);
    // A group's (or the owner's) scope "all" reads groups only: never the space, whose words it would find.
    const recall = storeRecallSource(store(), "telegram:-100");
    expect(recall.groups().map((g) => g.key)).not.toContain(SPACE);
    expect(recall.recallGroup(SPACE, { query: "hello space" } as never).hits).toEqual([]);
  });

  it("never resumes the owner's conversation, before or after a restart", async () => {
    const own = store().getSdkSessionId(SPACE);
    const dm = store().getSdkSessionId(OWNER);
    expect(own).toBeDefined();
    expect(dm).toBeDefined();
    expect(own).not.toBe(dm);
    const resumed = () => mockSdk.optionsBySession.filter((o) => o.sessionKey === SPACE).map((o) => (o.options as { resume?: string }).resume);
    expect(resumed()).not.toContain(dm);
    await agent.stop();
    agent = new Agent();
    web = new WebChannel(mockConfig.owner, undefined, { spaces: agent.webSpaces() });
    agent.addChannel(new MockChannel("telegram")); agent.addChannel(web);
    mockSdk.optionsBySession.length = 0;
    await inSpace("after the restart");
    expect(resumed()).toEqual([own]);
    expect(store().getSdkSessionId(OWNER)).toBe(dm);
  });
});
