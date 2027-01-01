import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
// The disk half of a forced compaction: what it rewrote. Only the last describe turns forced compaction on.
vi.mock("../src/lcm/force-compact.js", async (original) => ({
  ...await original<typeof import("../src/lcm/force-compact.js")>(),
  forceCompactSession: vi.fn(async () => ({
    beforeTokens: 196_000, afterTokens: 80_000, contextMax: 200_000, pruned: { entries: 3, chars: 9000 },
    summarized: [], archived: [], usageCapped: 1, usageCurrent: true, reachedSafe: true, ok: true, errors: [],
  })),
}));

import { Agent, MockChannel, SessionStore, agentEnv, drainQueue, installAgentTestHooks, makeMsg, mockConfig, mockSdk, mockWorkspace, useRealAdmission, waitFor, agentInternals } from "./helpers/agent-harness.js";
import { keepListedOverrides, parseModelSettings } from "../src/config/models.js";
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
import { ownerT } from "../src/i18n/index.js";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// A space end to end: made from the web, written to as the owner, run on the
// normal session path with only its instructions, answered in its own browser session.

installAgentTestHooks();
let agent: Agent;
let web: WebChannel;
let telegram: MockChannel;
let events: WebEvent[];
const SPACE = "space:c1";
const spaceId = webSessionId(SPACE);
beforeEach(() => {
  watchBus.reset();
  rmSync(spacesDir(mockConfig.tomoHome), { recursive: true, force: true });
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
  agent = new Agent();
  web = new WebChannel(mockConfig.owner, undefined, { spaces: agent.webSpaces() });
  telegram = new MockChannel("telegram");
  agent.addChannel(telegram); agent.addChannel(web);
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
    expect(catalog).not.toHaveProperty("spacesUnreadable");
  });

  it("moves its card's lastReplyAt as each block is shown, and only its own; a turn that says nothing and the owner's messages move lastActiveAt alone", async () => {
    web.createSpace("Rewrite");
    const card = (id: string) => new WebData({ ...mockConfig, owner: mockConfig.owner }).catalog().sessions.find((s) => s.id === id)!;
    const ownerId = web.ownerId!;
    // A new conversation's first block comes before the registry holds it: counted once it does.
    mockSdk.responseFn = () => ["Opening."];
    await web.receive({ requestId: randomUUID(), text: "hello", targetId: spaceId }); await drainQueue(agent);
    const opening = events.flatMap((e) => e.type === "block" ? [e] : [])[0]!;
    expect(card(spaceId).lastReplyAt).toBe(opening.at);
    // What the catalog says as each block arrives: the block before it is already counted, mid-turn.
    const atBlock: Array<number | null> = [];
    web.events.subscribe(({ event }) => { if (event.type === "block") atBlock.push(card(spaceId).lastReplyAt); });
    await new Promise((resolve) => setTimeout(resolve, 5));
    mockSdk.responseFn = () => ["First.", "Second."];
    await web.receive({ requestId: randomUUID(), text: "make this nicer", targetId: spaceId }); await drainQueue(agent);
    const blocks = events.flatMap((e) => e.type === "block" ? [e] : []).slice(1);
    expect(blocks.map((b) => b.text)).toEqual(["First.", "Second."]);
    expect(atBlock).toEqual([opening.at, blocks[0]!.at]);
    expect(blocks[0]!.at).toBeGreaterThan(opening.at!);
    // The time of the last block the client saw, not of the turn's end or its record.
    expect(card(spaceId).lastReplyAt).toBe(blocks[1]!.at);
    expect(card(ownerId).lastReplyAt).toBeNull();

    const before = card(spaceId);
    await new Promise((resolve) => setTimeout(resolve, 5));
    mockSdk.responseFn = () => ["NO_REPLY"];
    await web.receive({ requestId: randomUUID(), text: "nothing to say to this", targetId: spaceId }); await drainQueue(agent);
    expect(store().get(SPACE).messages.at(-1)).toMatchObject({ role: "assistant", content: "NO_REPLY" });
    expect(card(spaceId).lastReplyAt).toBe(before.lastReplyAt);
    expect(card(spaceId).lastActiveAt).toBeGreaterThan(before.lastActiveAt!);

    // A reply on another channel lands in the owner's conversation: its card moves, the space's does not.
    mockSdk.responseFn = () => ["From the chat."];
    await telegram.simulateMessage(makeMsg({ chatId: "test-owner", senderName: "Owner", text: "hello from the chat" })); await drainQueue(agent);
    expect(telegram.delivered.map((d) => d.text)).toEqual(["From the chat."]);
    const record = store().get("dm:owner").messages.at(-1)!;
    expect(record).toMatchObject({ role: "assistant", content: "From the chat." });
    expect(card(ownerId).lastReplyAt).toBe(record.said?.at(-1)?.at ?? record.timestamp);
    expect(card(ownerId).lastReplyAt).toBeGreaterThan(blocks[1]!.at!);
    expect(card(spaceId).lastReplyAt).toBe(blocks[1]!.at);
    for (const shown of new WebData({ ...mockConfig, owner: mockConfig.owner }).catalog().sessions) expect(shown).toHaveProperty("lastReplyAt");
  });

  it("says so when the spaces' list cannot be read, instead of listing none as if there were none", () => {
    new SpaceStore(mockConfig.tomoHome).create("Rewrite");
    const data = () => new WebData({ ...mockConfig, owner: mockConfig.owner }).catalog();
    expect(data().sessions.filter((s) => s.kind === "space")).toHaveLength(1);
    writeFileSync(join(spacesDir(mockConfig.tomoHome), "spaces.json"), "{ not json");
    const broken = data();
    expect(broken.sessions.filter((s) => s.kind === "space")).toEqual([]);
    expect(broken.spacesUnreadable).toBe(true);
    expect(broken.sessions.some((s) => s.kind === "dm")).toBe(true);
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

  it("takes a second message written while its turn runs into that turn, as the owner's DM does", async () => {
    web.createSpace("Rewrite");
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    mockSdk.responseFn = async (text) => { if (text.includes("slow")) await held; return ["done"]; };
    const running = web.receive({ requestId: randomUUID(), text: "slow", targetId: spaceId });
    await waitFor(() => expect(mockSdk.promptsBySession.some((p) => p.sessionKey === SPACE)).toBe(true));
    await web.receive({ requestId: randomUUID(), text: "and shorter", targetId: spaceId });
    const pending = () => (agentInternals(agent).liveSessionManager as unknown as { liveSessions: Map<string, { pendingSteers: Array<{ text: string }> }> })
      .liveSessions.get(SPACE)?.pendingSteers.map((steer) => steer.text) ?? [];
    // Handed to the running turn's session, not left in the queue for a turn of its own.
    await waitFor(() => expect(pending().some((text) => text.includes("and shorter"))).toBe(true));
    release();
    await running; await drainQueue(agent);
    expect(mockSdk.promptsBySession.map((p) => [p.sessionKey, p.text.replace(/^\[[^\]]*\] /, "")])).toEqual([[SPACE, "slow"], [SPACE, "and shorter"]]);
    expect(store().get(SPACE).messages.map((m) => m.content).slice(0, 2)).toEqual(["slow", "and shorter"]);
    expect(store().get("dm:owner").messages).toEqual([]);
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

  it("takes no file from an earlier message, and none from the Shelf", async () => {
    web.createSpace("Rewrite");
    expect(await refusal(web.receive({ requestId: randomUUID(), text: "", targetId: spaceId, refiled: ["/tmp/x.pdf"] }))).toBe("400 space_attachments");
    // Nor a Shelf file to ask about: it has no tool to open it with, and the path names the owner's files.
    expect(await refusal(web.receive({ requestId: randomUUID(), text: "", targetId: spaceId, shelf: { path: "notes.md" } }))).toBe("400 space_attachments");
  });

  it("takes a passage quoted from a Shelf file as words, told that it cannot open the file, and gets no tool by it", async () => {
    mkdirSync(join(mockConfig.workspaceDir, "shelf"), { recursive: true });
    writeFileSync(join(mockConfig.workspaceDir, "shelf", "notes.md"), "# Notes\n\nWater at dusk.\n");
    web = new WebChannel(mockConfig.owner, undefined, { spaces: agent.webSpaces(), shelfWorkspace: mockConfig.workspaceDir });
    agent.addChannel(web);
    web.createSpace("Rewrite");
    const shelf = { path: "notes.md", quote: "Water at dusk." };
    await web.receive({ requestId: randomUUID(), text: "why?", targetId: spaceId, shelf }); await drainQueue(agent);
    const said = store().get(SPACE).messages[0]!.content;
    expect(said).toContain("You cannot open the file here.");
    expect(said).toContain('"Water at dusk."');
    expect(said).not.toContain(mockConfig.workspaceDir);
    expect(mockSdk.optionsBySession.filter((o) => o.sessionKey === SPACE).at(-1)!.options).toMatchObject({ tools: [] });
    // The passage opens the door to nothing else.
    for (const more of [{ files: [{ id: "a".repeat(32), name: "a.pdf", type: "application/pdf" }] }, { refiled: ["/tmp/x.pdf"] }, { todo: { id: "t-1" } }]) {
      expect(await refusal(web.receive({ requestId: randomUUID(), text: "", targetId: spaceId, shelf, ...more }))).toBe("400 space_attachments");
    }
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
    const withStop = new WebChannel(mockConfig.owner, undefined, { spaces: agent.webSpaces(), stop: async (key) => { stopped.push(key); return "stopped"; } });
    expect(await withStop.stopOwnerTurn(spaceId)).toEqual({ stopped: true, outcome: "stopped" });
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

});

describe("a space's own model", () => {
  const GROUP = "telegram:-100777";
  const TASK = "task:s1";
  const SONNET = "claude-sonnet-5-6";
  const HAIKU = "claude-haiku-5-5";
  const saved = () => JSON.parse(readFileSync(agentEnv.configFilePath, "utf8")) as Record<string, unknown>;
  /** The model each session the SDK started for a key was given. */
  const ranOn = (key: string) => mockSdk.optionsBySession.filter((o) => o.sessionKey === key).map((o) => (o.options as { model?: string }).model);
  const channelFor = (made: Agent) => new WebChannel(mockConfig.owner, undefined, { spaces: made.webSpaces(), ownerKey: () => "dm:owner", sessionKeys: () => ["dm:owner", GROUP, TASK],
    models: { view: (key) => made.webModelView(key), switch: (key, model, from) => made.switchModelFromWeb(key, model, from) } });
  const say = async (text: string, targetId?: string) => { await web.receive({ requestId: randomUUID(), text, ...(targetId ? { targetId } : {}) }); await drainQueue(agent); };
  /** The daemon stopped and started again, its config read from the file as a start reads it. */
  const restart = async () => {
    await agent.stop();
    const read = parseModelSettings(saved());
    keepListedOverrides(read, "dm:owner");
    mockConfig.sessionModelOverrides = read.sessionModelOverrides;
    agent = new Agent();
    web = channelFor(agent);
    agent.addChannel(new MockChannel("telegram")); agent.addChannel(web);
  };
  const other = webSessionId("space:c2");

  beforeEach(async () => {
    writeFileSync(agentEnv.configFilePath, JSON.stringify({ city: "Lisbon" }) + "\n");
    await agent.stop();
    agent = new Agent();
    web = channelFor(agent);
    agent.addChannel(new MockChannel("telegram")); agent.addChannel(web);
    web.createSpace("Rewrite"); web.createSpace("Notes");
    mockSdk.responseFn = () => ["ok"];
  });

  it("starts on the default, and a switch is that space's alone: its conversation goes on, the owner's and another space's stay", async () => {
    const before = web.model(spaceId);
    expect(before).toMatchObject({ writable: true, overridden: false, model: { id: mockConfig.model }, defaultModel: { id: mockConfig.model } });
    expect(before.options).toEqual(web.model(web.ownerId!).options);
    mockSdk.nextResult = { session_id: "sdk-space" } as never;
    await say("one", spaceId);
    expect(web.switchModel(spaceId, "sonnet", before.model.id)).toMatchObject({ status: "switched", model: { id: SONNET } });
    expect(saved()).toEqual({ city: "Lisbon", sessionModelOverrides: { [SPACE]: SONNET } });
    await say("two", spaceId); await say("hi"); await say("hello", other);
    expect(ranOn(SPACE)).toEqual([mockConfig.model, SONNET]);
    expect((mockSdk.optionsBySession.filter((o) => o.sessionKey === SPACE).at(-1)!.options as { resume?: string }).resume).toBe("sdk-space");
    expect(store().get(SPACE).messages.map((m) => m.content)).toEqual(["one", "ok", "two", "ok"]);
    expect(ranOn("dm:owner")).toEqual([mockConfig.model]);
    expect(ranOn("space:c2")).toEqual([mockConfig.model]);
    for (const id of [web.ownerId!, other]) expect(web.model(id)).toMatchObject({ overridden: false, model: { id: mockConfig.model } });
  });

  it("keeps its model over a restart", async () => {
    web.switchModel(spaceId, HAIKU, mockConfig.model);
    await restart();
    expect(web.model(spaceId)).toMatchObject({ overridden: true, model: { id: HAIKU } });
    await say("one", spaceId);
    expect(ranOn(SPACE)).toEqual([HAIKU]);
  });

  it("goes back to following the default, leaving nothing in the config", async () => {
    web.switchModel(spaceId, HAIKU, mockConfig.model);
    expect(web.switchModel(spaceId, null, HAIKU)).toMatchObject({ status: "switched", model: { id: mockConfig.model }, previous: { id: HAIKU } });
    expect(saved()).toEqual({ city: "Lisbon", sessionModelOverrides: {} });
    expect(web.model(spaceId)).toMatchObject({ overridden: false, model: { id: mockConfig.model } });
    expect(web.switchModel(spaceId, null, mockConfig.model).status).toBe("unchanged");
    await say("one", spaceId);
    expect(ranOn(SPACE)).toEqual([mockConfig.model]);
    await restart();
    expect(web.model(spaceId).overridden).toBe(false);
  });

  it("can hold on to the model that is the default now, without a restart of its session", async () => {
    await say("one", spaceId);
    const live = () => agentInternals(agent).liveSessionManager.hasLiveSession(SPACE);
    expect(web.switchModel(spaceId, mockConfig.model, mockConfig.model).status).toBe("switched");
    expect(web.model(spaceId).overridden).toBe(true);
    expect(saved().sessionModelOverrides).toEqual({ [SPACE]: mockConfig.model });
    expect(live()).toBe(true);
    expect(web.switchModel(spaceId, mockConfig.model, mockConfig.model).status).toBe("unchanged");
    // The owner's conversation, which has no such pair of choices, writes nothing.
    expect(web.switchModel(web.ownerId!, mockConfig.model, mockConfig.model).status).toBe("unchanged");
    expect(web.switchModel(spaceId, null, mockConfig.model).status).toBe("switched");
    expect(saved()).toEqual({ city: "Lisbon", sessionModelOverrides: {} });
    expect(live()).toBe(true);
  });

  it("is refused while the space replies, for a page out of date, and for an unknown name: nothing written", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    mockSdk.responseFn = async () => { await held; return ["done"]; };
    const running = say("slow", spaceId);
    await waitFor(() => expect(web.model(spaceId).busy).toBe(true));
    expect(() => web.switchModel(spaceId, HAIKU, mockConfig.model)).toThrow(expect.objectContaining({ status: 409, code: "turn_in_flight" }));
    expect(() => web.switchModel(spaceId, null, mockConfig.model)).not.toThrow();
    release(); await running;
    expect(() => web.switchModel(spaceId, HAIKU, SONNET)).toThrow(expect.objectContaining({ code: "model_changed" }));
    expect(() => web.switchModel(spaceId, null, SONNET)).toThrow(expect.objectContaining({ code: "model_changed" }));
    expect(() => web.switchModel(spaceId, "not a model", mockConfig.model)).toThrow(expect.objectContaining({ code: "unknown_model" }));
    expect(saved()).toEqual({ city: "Lisbon" });
  });

  it("takes its settings out of the config when the space is deleted, and nobody else's", async () => {
    web.switchModel(spaceId, HAIKU, mockConfig.model);
    web.switchModel(other, SONNET, mockConfig.model);
    writeFileSync(agentEnv.configFilePath, JSON.stringify({ ...saved(), sessionEffortOverrides: { [SPACE]: "low" } }));
    mockConfig.sessionEffortOverrides = { [SPACE]: "low" };
    web.deleteSpace(spaceId);
    expect(saved()).toEqual({ city: "Lisbon", sessionModelOverrides: { "space:c2": SONNET }, sessionEffortOverrides: {} });
    expect(mockConfig.sessionModelOverrides).toEqual({ "space:c2": SONNET });
    expect(mockConfig.sessionEffortOverrides).toEqual({});
    expect(agent.webModelView(SPACE).overridden).toBe(false);
    expect(web.model(other)).toMatchObject({ overridden: true, model: { id: SONNET } });
    // Deleted, it is nothing the browser may switch.
    expect(() => web.switchModel(spaceId, HAIKU, mockConfig.model)).toThrow(expect.objectContaining({ code: "session_not_found" }));
    // One that never chose writes nothing.
    web.createSpace("Plain");
    const untouched = readFileSync(agentEnv.configFilePath, "utf8");
    web.deleteSpace(webSessionId("space:c3"));
    expect(readFileSync(agentEnv.configFilePath, "utf8")).toBe(untouched);
  });

  it("alone can be put back on the default: the owner's conversation is refused, its choice kept", () => {
    web.switchModel(web.ownerId!, HAIKU, mockConfig.model);
    expect(() => web.switchModel(web.ownerId!, null, HAIKU)).toThrow(expect.objectContaining({ status: 400, code: "invalid_model_change" }));
    expect(saved().sessionModelOverrides).toEqual({ "dm:owner": HAIKU });
    expect(web.model(web.ownerId!)).toMatchObject({ overridden: true, model: { id: HAIKU } });
  });

  it("is still deleted when config.json cannot be written", () => {
    web.switchModel(spaceId, HAIKU, mockConfig.model);
    writeFileSync(agentEnv.configFilePath, "{ not json\n");
    expect(web.deleteSpace(spaceId)).toEqual({ ok: true });
    expect(readFileSync(agentEnv.configFilePath, "utf8")).toBe("{ not json\n");
  });

  it("opens the switch to no group and no sub-session", () => {
    expect(web.model(webSessionId(GROUP)).writable).toBe(false);
    expect(() => web.switchModel(webSessionId(GROUP), HAIKU, mockConfig.model)).toThrow(expect.objectContaining({ status: 403, code: "owner_dm_only" }));
    expect(() => web.switchModel(webSessionId(GROUP), null, mockConfig.model)).toThrow(expect.objectContaining({ status: 403, code: "owner_dm_only" }));
    for (const key of [TASK, "space:c9"]) expect(() => web.switchModel(webSessionId(key), HAIKU, mockConfig.model)).toThrow(expect.objectContaining({ status: 404, code: "session_not_found" }));
    expect(saved()).toEqual({ city: "Lisbon" });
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

describe("a notice about a space's own turn", () => {
  const OWNER = "dm:owner";
  const data = () => new WebData({ ...mockConfig, owner: mockConfig.owner });
  /** What the space's page shows after a reload: its history, as the web API reads it. */
  const reloaded = async () => (await data().history(spaceId)).messages.map((m) => m.content);
  const notices = () => agentInternals(agent).ownerNotices;
  async function inSpace(text: string): Promise<void> {
    await web.receive({ requestId: randomUUID(), text, targetId: spaceId }); await drainQueue(agent);
  }
  beforeEach(async () => {
    web.createSpace("Rewrite");
    mockSdk.responseFn = () => ["ok"];
    await inSpace("hello space");
    events.length = 0;
  });

  it("goes to that space's own feed, read back after a reload, and to no chat: a failure kept out of the conversation", async () => {
    const pushes = vi.spyOn(agent.push, "push");
    notices().reportSuppressedError(SPACE, notices().ownerNoticeTarget(SPACE, ownerT("notices")("suppressed.turn.background")), "API Error: 500 the server broke");
    await waitFor(() => expect(store().get(SPACE).messages).toHaveLength(3));
    const notice = store().get(SPACE).messages.at(-1)!;
    expect(notice).toMatchObject({ role: "assistant", channel: "app" });
    expect(notice.content.split("\n")[0]).toBe(`[proactive] ${ownerT("notices")("suppressed.headerFeed", { turn: ownerT("notices")("suppressed.turn.background"), label: ownerT("notices")("suppressed.label.space") })}`);
    expect(notice.content).toContain("the server broke");
    // The page is told to read the space again, and a reload shows the notice where it was recorded.
    expect(events).toContainEqual({ type: "invalidate", sessionId: spaceId });
    expect((await reloaded()).at(-1)).toBe(notice.content);
    // No chat hears of it, the owner's own conversation included, and no phone without one registered.
    expect(telegram.sent).toEqual([]);
    expect(store().get(OWNER).messages).toEqual([]);
    expect(pushes).not.toHaveBeenCalled();
  });

  it("rings a registered phone as a notice routed to the app does, and never falls back to a chat when the phone misses it", async () => {
    vi.spyOn(agent.push, "available").mockReturnValue(true);
    vi.spyOn(agent.push, "ready").mockReturnValue(true);
    const pushed: string[] = [];
    const spaces: (string | undefined)[] = [];
    vi.spyOn(agent.push, "push").mockImplementation(async (note) => { pushed.push(note.body); spaces.push(note.space); return [{ outcome: "failed", device: "phone-1" }] as never; });
    await expect(notices().noticeAbout(SPACE, ownerT("notices")("forceCompact.gaveUp", { session: ownerT("notices")("forceCompact.sessionSpace"), count: 3 }))).resolves.toBe(true);
    await waitFor(() => expect(pushed).toHaveLength(1));
    expect(pushed[0]).toContain("this space");
    // The app opens the space the notice is in.
    expect(spaces).toEqual([webSessionId(SPACE)]);
    await agentInternals(agent).doorbell.flush();
    expect(telegram.sent).toEqual([]);
    expect(store().get(OWNER).messages).toEqual([]);
  });

  it("that cannot be recorded in its conversation goes once to the owner's private chat instead, naming the space, and never offers /rewind", async () => {
    const t = ownerT("notices");
    const append = vi.spyOn(agentInternals(agent).sessions, "append");
    const failSpaceOnce = () => append.mockImplementationOnce(() => { throw new Error("disk full"); });
    const spaceAppends = () => append.mock.calls.filter(([key]) => key === SPACE).length;
    const named = t("spaceName.titled", { title: "Rewrite" });

    // A notice composed for both places (as a forced compaction's is).
    failSpaceOnce();
    await expect(notices().noticeAbout(SPACE,
      t("forceCompact.gaveUp", { session: t("forceCompact.sessionSpace"), count: 3 }),
      t("forceCompact.gaveUp", { session: notices().spaceName(SPACE), count: 3 }))).resolves.toBe(true);
    expect(spaceAppends()).toBe(1);
    expect(telegram.sent).toEqual([{ chatId: "test-owner", text: String(t("forceCompact.gaveUp", { session: named, count: 3 })) }]);

    // A failure kept out of the conversation: worded for the chat it lands in.
    failSpaceOnce();
    notices().reportSuppressedError(SPACE, notices().ownerNoticeTarget(SPACE, t("suppressed.turn.background")), "API Error: Example Model's safeguards flagged this message (https://example.invalid).");
    await waitFor(() => expect(telegram.sent).toHaveLength(2));
    expect(spaceAppends()).toBe(2);
    const told = telegram.sent[1]!;
    expect(told.chatId).toBe("test-owner");
    expect(told.text.split("\n")[0]).toBe(String(t("suppressed.header", { turn: t("suppressed.turn.background"), label: named })));
    expect(told.text).not.toContain(String(t("suppressed.label.space")));
    // The safeguard's recovery, without the /rewind a space does not have.
    expect(told.text).toContain("tomo lcm compact");
    expect(told.text).not.toContain("/rewind");
    // Nothing reached the space's feed, and a notice it did take was never sent twice.
    expect(store().get(SPACE).messages).toHaveLength(2);
    await notices().noticeAbout(SPACE, t("forceCompact.gaveUp", { session: t("forceCompact.sessionSpace"), count: 3 }), t("forceCompact.gaveUp", { session: named, count: 3 }));
    expect(store().get(SPACE).messages).toHaveLength(3);
    expect(telegram.sent).toHaveLength(2);
  });

  it("of a forced compaction of its full context is in its own feed, naming it as this space, and the owner's chat hears nothing", async () => {
    mockConfig.lcm = { ...mockConfig.lcm, forceCompactAtPct: 95 } as typeof mockConfig.lcm;
    mockSdk.contextUsage = { totalTokens: 196_000, maxTokens: 200_000 };
    await inSpace("a long one");
    await agentInternals(agent).forceCompactor.running(SPACE);
    // Its verdict waits for the next turn, which reached the API.
    mockSdk.contextUsage = { totalTokens: 80_000, maxTokens: 200_000 };
    await inSpace("still there?");
    const done = `[proactive] ${ownerT("notices")("forceCompact.done", { session: ownerT("notices")("forceCompact.sessionSpace"), before: 98, after: 40 })}`;
    // Told as that turn ends, ahead of its reply's record.
    await waitFor(() => expect(store().get(SPACE).messages.map((m) => m.content)).toContain(done));
    expect(await reloaded()).toContain(done);
    expect(telegram.sent).toEqual([]);
    expect(store().get(OWNER).messages).toEqual([]);
  });

  it("of a failed turn, a usage limit's included, is the error under the owner's own message in the space, as on the web in the DM", async () => {
    const LIMIT = "You've hit your 5-hour limit · resets 10:30pm (America/Los_Angeles)";
    mockSdk.responseFn = () => { mockSdk.nextResult = { subtype: "success", is_error: true, result: LIMIT }; return []; };
    const requestId = randomUUID();
    await web.receive({ requestId, text: "rewrite this", targetId: spaceId }); await drainQueue(agent);
    expect(web.request(requestId)).toMatchObject({ state: "failed", sessionId: spaceId });
    expect((await reloaded()).slice(-2)).toEqual(["rewrite this", expect.stringContaining(LIMIT)]);
    expect(events.flatMap((e) => e.type === "block" ? [e.sessionId] : [])).toEqual([spaceId]);
    expect(telegram.sent).toEqual([]);
    expect(store().get(OWNER).messages).toEqual([]);
  });
});
