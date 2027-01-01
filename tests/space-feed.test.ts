import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const relayKey = vi.hoisted(() => ({ value: null as string | null }));
vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("../src/credentials/store.js", async (original) => ({
  ...await original<typeof import("../src/credentials/store.js")>(),
  KeychainBackend: class { async get() { return relayKey.value; } async put() {} },
}));

import {
  Agent,
  MockChannel,
  SessionStore,
  agentEnv,
  agentInternals,
  drainQueue,
  installAgentTestHooks,
  makeMsg,
  mockConfig,
  mockSdk,
  ownerIdentity,
  resetConfig,
  seedSession,
  waitFor,
} from "./helpers/agent-harness.js";
import { fakePhone, startFakeRelay } from "./helpers/push-relay.js";
import { webSessionId } from "../src/web/owner.js";
import { PushBell } from "../src/agent/push-bell.js";
import { SpaceFeed } from "../src/agent/space-feed.js";
import { OpencodeContextNudger } from "../src/agent/opencode-context-nudger.js";

installAgentTestHooks();

/**
 * A space has no chat. What Tomo says there that no message asked for (a
 * scheduled turn, a background agent's report) is recorded in the space's own
 * conversation and told to a registered phone, and reaches no chat.
 */
class FakeWeb extends MockChannel {
  constructor() { super("web"); }
  ownerConversationServing(): boolean { return true; }
}

let relay: Awaited<ReturnType<typeof startFakeRelay>>;
beforeEach(async () => { relay = await startFakeRelay(); relayKey.value = `${relay.address}#${relay.key}`; });
afterEach(async () => { await relay.close(); });

async function setup() {
  resetConfig({ identities: [ownerIdentity("shuai", { telegram: "12345" })], push: { relay: relay.address } } as never);
  const agent = new Agent();
  const tg = new MockChannel("telegram");
  const web = new FakeWeb();
  agent.addChannel(tg);
  agent.addChannel(web);
  await seedSession(agent, tg);
  const phone = fakePhone();
  relay.phones.push(phone);
  agent.push.register(phone);
  tg.clearDelivered();
  const space = agentInternals(agent).spaces.create("Kitchen");
  return { agent, tg, web, key: `space:${space.id}`, spaceId: space.id };
}

const settle = (agent: Agent) => agentInternals(agent).doorbell.flush();
const records = (key: string) => new SessionStore(mockConfig.sessionsDir, 50, mockConfig.sdkSessionsDir).get(key).messages
  .filter((m) => m.role === "assistant").map((m) => ({ content: m.content, channel: m.channel }));
const pushes = () => relay.pushes.map((p) => ({ kind: p.kind, body: p.note?.body, space: p.note?.space }));

describe("a turn on a space that answers no message", () => {
  it("is recorded in the space's conversation and told to the phone, naming the space; no chat hears it", async () => {
    const { agent, tg, web, key } = await setup();
    mockSdk.responseFn = () => "The oven is booked for Friday";

    await expect(agent.handleCronMessage("check the booking", key)).resolves.toBe(true);
    await settle(agent);

    expect(records(key)).toEqual([{ content: "The oven is booked for Friday", channel: "app" }]);
    expect(pushes()).toEqual([{ kind: "message", body: "The oven is booked for Friday", space: webSessionId(key) }]);
    expect(tg.sent).toEqual([]);
    expect(web.sent).toEqual([]);
    await agent.stop();
  });

  it("does not run for a deleted space, nor for one that never was", async () => {
    const { agent, key, spaceId } = await setup();
    const asked = vi.fn(() => "should not be asked");
    mockSdk.responseFn = asked;
    agentInternals(agent).spaces.remove(spaceId);

    await expect(agent.handleCronMessage("check the booking", key)).resolves.toBe(false);
    await expect(agent.handleCronMessage("check the booking", "space:c999")).resolves.toBe(false);

    expect(asked).not.toHaveBeenCalled();
    expect(records(key)).toEqual([]);
    await agent.stop();
  });

  it("does not run while the spaces cannot be read", async () => {
    const { agent, tg, key } = await setup();
    const asked = vi.fn(() => "should not be asked");
    mockSdk.responseFn = asked;
    vi.spyOn(agentInternals(agent).spaces, "get").mockImplementation(() => { throw new Error("unreadable"); });

    await expect(agent.handleCronMessage("check the booking", key)).resolves.toBe(false);
    await settle(agent);

    // Not a turn that began and failed: nothing is said about it anywhere.
    expect(asked).not.toHaveBeenCalled();
    expect(records(key)).toEqual([]);
    expect(relay.pushes).toEqual([]);
    expect(tg.sent).toEqual([]);
    await agent.stop();
  });

  it("records a turn the SDK started (a background agent's report) the same way", async () => {
    const { agent, tg, key } = await setup();
    const request = agentInternals(agent).backgroundTurns.createUnownedTurnRequest(key)!;

    await request.onBlock!("the agent finished: two recipes found");
    await request.resolve("the agent finished: two recipes found");
    await settle(agent);

    expect(records(key)).toEqual([{ content: "the agent finished: two recipes found", channel: "app" }]);
    expect(pushes()).toEqual([{ kind: "message", body: "the agent finished: two recipes found", space: webSessionId(key) }]);
    expect(tg.sent).toEqual([]);
    await agent.stop();
  });

  it("records its error in the space too", async () => {
    const { agent, tg, key } = await setup();
    mockSdk.responseFn = () => "API Error: 529 overloaded";

    await expect(agent.handleCronMessage("check the booking", key)).resolves.toBe(false);
    await settle(agent);

    expect(records(key)).toEqual([{ content: expect.stringContaining("[error]"), channel: "app" }]);
    expect(tg.sent).toEqual([]);
    await agent.stop();
  });

  it("tells the phone nothing of text that could not be recorded", async () => {
    const { agent, tg, key } = await setup();
    mockSdk.responseFn = () => "The oven is booked for Friday";
    const append = SessionStore.prototype.append;
    vi.spyOn(SessionStore.prototype, "append").mockImplementation(function (this: SessionStore, sessionKey, message) {
      if (sessionKey === key && message.role === "assistant") throw new Error("disk full");
      return append.call(this, sessionKey, message);
    });

    await agent.handleCronMessage("check the booking", key);
    await settle(agent);
    vi.mocked(SessionStore.prototype.append).mockRestore();

    expect(relay.pushes).toEqual([]);
    expect(tg.sent).toEqual([]);
    // A later message's push carries its own text only.
    mockSdk.responseFn = () => "And Saturday is free";
    await agent.handleCronMessage("check again", key);
    await settle(agent);
    expect(pushes().map((p) => p.body)).toEqual(["And Saturday is free"]);
    await agent.stop();
  });

  it("files its picture for the web view under the space, and the record names the ref", async () => {
    const { agent, tg, web, key } = await setup();
    const mirrored: Array<{ key: string; ref: string; path: string }> = [];
    (web as unknown as { mirrorMedia: (k: string, r: string, p: string) => void }).mirrorMedia = (k, ref, path) => { mirrored.push({ key: k, ref, path }); };
    const imagePath = join(agentEnv.tmpDir, "chart.png");
    writeFileSync(imagePath, "fake image");
    mockSdk.responseFn = () => `the chart\nMEDIA:"${imagePath}"`;

    await agent.handleCronMessage("weekly chart", key);
    await settle(agent);

    expect(mirrored).toEqual([{ key, ref: expect.any(String), path: imagePath }]);
    const record = new SessionStore(mockConfig.sessionsDir, 50, mockConfig.sdkSessionsDir).get(key).messages.find((m) => m.role === "assistant")!;
    expect(record.mediaRef).toBe(mirrored[0]!.ref);
    expect(tg.delivered).toEqual([]);
    expect(pushes().map((p) => p.body)).toEqual(["the chart"]);
    await agent.stop();
  });

  it("takes no steer: the owner's message in the space waits and is answered as its own request", async () => {
    const { agent, web, key } = await setup();
    const refuses = () => (agentInternals(agent).liveSessionManager as unknown as { deps: { refusesSteer(k: string): boolean } }).deps.refusesSteer(key);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let during: boolean | undefined;
    mockSdk.responseFn = async (text) => {
      if (text.includes("check the booking")) { during = refuses(); await gate; return "The oven is booked for Friday"; }
      return "Yes, at six";
    };

    const job = agent.handleCronMessage("check the booking", key);
    await waitFor(() => expect(during).toBe(true));
    await web.simulateMessage(makeMsg({ id: "00000000-0000-4000-9000-000000000001", chatId: key, text: "is it on?" }));
    release();
    await job;
    await drainQueue(agent);

    expect(refuses()).toBe(false);
    expect(web.sent.map((m) => m.text)).toEqual(["Yes, at six"]);
    expect(records(key).map((r) => r.channel)).toEqual(["app", "web"]);
    await agent.stop();
  });

  it("leaves a notice about the space where it was: in its feed, pushed with its name", async () => {
    const { agent, tg, key } = await setup();

    await expect(agentInternals(agent).ownerNotices.noticeAbout(key, "Tomo could not finish this turn." as never)).resolves.toBe(true);
    await settle(agent);

    expect(records(key)).toEqual([{ content: "[proactive] Tomo could not finish this turn.", channel: "app" }]);
    expect(pushes()).toEqual([{ kind: "message", body: "Tomo could not finish this turn.", space: webSessionId(key) }]);
    expect(tg.sent).toEqual([]);
    await agent.stop();
  });
});

describe("the task a push is about, per conversation", () => {
  const bell = () => new PushBell({ service: { available: () => true, ready: () => true, push: async () => [], presence: { active: () => false } } as never, lastSource: () => undefined });

  it("is the one whose relay runs on that conversation, whatever runs beside it", async () => {
    const push = bell();
    const seen: Array<Record<string, unknown>> = [];
    let endA!: () => void;
    const a = push.during("space:c1", { id: "s1", title: "Paint" }, () => new Promise<void>((resolve) => { endA = resolve; }));
    await push.during("space:c2", { id: "s2", title: "Tiles" }, async () => {
      seen.push({ c1: push.waitingTask("space:c1"), c2: push.waitingTask("space:c2"), owner: push.waitingTask("dm:shuai") });
    });
    seen.push({ c1: push.waitingTask("space:c1"), c2: push.waitingTask("space:c2") });
    endA();
    await a;
    seen.push({ c1: push.waitingTask("space:c1") });

    expect(seen).toEqual([
      { c1: { id: "s1", title: "Paint" }, c2: { id: "s2", title: "Tiles" }, owner: undefined },
      { c1: { id: "s1", title: "Paint" }, c2: undefined },
      { c1: undefined },
    ]);
  });

  /** A relay turn on `key` passing on a task that waits for the owner; `say` runs while it does. */
  async function relayOn(agent: Agent, key: string, say: () => Promise<unknown>): Promise<void> {
    const { subsessions, wakes } = agentInternals(agent);
    vi.spyOn(subsessions!, "hasWakeNote").mockReturnValueOnce(true).mockReturnValue(false);
    vi.spyOn(subsessions!, "waitingReport").mockImplementation((parentKey) => (parentKey === key ? { id: "s3", title: "Paint" } : undefined));
    mockSdk.responseFn = async () => { await say(); return "NO_REPLY"; };
    wakes.message(key);
    await drainQueue(agent);
    await settle(agent);
  }

  it("stays off the owner's push while a space's relay runs", async () => {
    const { agent, web, key } = await setup();
    // The owner last wrote from the app, so a notice to them is a push.
    mockSdk.responseFn = () => "hello";
    await web.simulateMessage(makeMsg({ id: "00000000-0000-4000-9000-000000000002", chatId: "owner", text: "hi", client: "ios" }));
    await drainQueue(agent);
    await settle(agent);
    relay.pushes.length = 0;
    await relayOn(agent, key, () => agent.notifyOwner("login expired" as never));

    expect(relay.pushes.map((p) => [p.kind, p.note?.task, p.note?.body])).toEqual([["message", undefined, "login expired"]]);
    await agent.stop();
  });

  it("goes on a space's push while that space's relay runs", async () => {
    const { agent, key } = await setup();
    await relayOn(agent, key, () => agentInternals(agent).ownerNotices.noticeAbout(key, "Pick a colour" as never));

    expect(relay.pushes.map((p) => [p.kind, p.note?.task, p.note?.space, p.note?.body])).toEqual([["waiting", "s3", webSessionId(key), "Pick a colour"]]);
    await agent.stop();
  });

  it("is read when a turn hands its text over, and goes out with it once recorded", () => {
    const pushed: unknown[] = [];
    let about: { id: string; title: string } | undefined = { id: "s3", title: "Paint" };
    const feed = new SpaceFeed({
      sessions: { append: () => {}, get: () => { throw new Error("unread"); } },
      doorbell: { pushAlone: (text, space, waiting) => { pushed.push([space, text, waiting]); } },
      pushBell: { waitingTask: () => about },
    });
    const { channel, chatId } = feed.target("space:c1");

    void channel.send({ chatId, text: "Pick a colour" });
    void channel.send({ chatId, text: "" });
    about = undefined;
    void channel.send({ chatId, text: "Blue or green" });
    expect(pushed).toEqual([]);
    feed.recorded("space:c1");
    feed.recorded("space:c1");

    expect(pushed).toEqual([[webSessionId("space:c1"), "Pick a colour\n\nBlue or green", { id: "s3", title: "Paint" }]]);
  });

  it("counts words as said on the page only when Tomo said them there, at or after the given time", () => {
    const records = [
      { role: "assistant", content: "[proactive] Old   words.", channel: "app", timestamp: 100 },
      { role: "assistant", content: "Left by the main conversation.", channel: "app", timestamp: 200, fromMain: true },
      { role: "assistant", content: "[proactive] Left by another project.", channel: "app", timestamp: 200, fromProject: { id: "c2", title: "Garden" } },
      { role: "user", content: "The owner's words.", channel: "web", timestamp: 200 },
      { role: "assistant", content: "[proactive] New\nwords.", channel: "app", timestamp: 200 },
      { role: "assistant", content: "The turn's own reply.", channel: "app", timestamp: 200 },
    ];
    const feed = new SpaceFeed({
      sessions: { append: () => {}, get: () => ({ messages: records }) as never },
      doorbell: { pushAlone: () => {} }, pushBell: { waitingTask: () => undefined },
    });
    expect(feed.saidSince("space:c1", "New words.", 200)).toBe(true);
    // Said before the turn began: the turn's own words are new.
    expect(feed.saidSince("space:c1", "Old words.", 200)).toBe(false);
    expect(feed.saidSince("space:c1", "Old words.", 100)).toBe(true);
    // What the main conversation left, and what the owner wrote, are not Tomo's words there.
    expect(feed.saidSince("space:c1", "Left by the main conversation.", 0)).toBe(false);
    expect(feed.saidSince("space:c1", "Left by another project.", 0)).toBe(false);
    expect(feed.saidSince("space:c1", "The owner's words.", 0)).toBe(false);
    // The turn's own reply, recorded as it was written, is not a tool's line: it is not compared with itself.
    expect(feed.saidSince("space:c1", "The turn's own reply.", 0)).toBe(false);
    expect(feed.saidSince("space:c1", "  ", 0)).toBe(false);
  });

  it("rings for the harness's own notice during a quiet turn, though not for what that turn says, nor for what the main conversation left; each new record is announced to an open page", async () => {
    const pushed: string[] = [];
    const recorded: Array<Record<string, unknown>> = [];
    const changed: string[] = [];
    const feed = new SpaceFeed({
      sessions: { append: (_key, m) => { recorded.push({ content: m.content, ...(m.fromMain ? { fromMain: true } : {}) }); return 0 as never; }, get: () => { throw new Error("unread"); } },
      doorbell: { pushAlone: (text) => { pushed.push(text); } },
      pushBell: { waitingTask: () => undefined },
      changed: (key) => { changed.push(key); },
    });
    const { channel, chatId } = feed.target("space:c1");
    await feed.quietly("space:c1", async () => {
      void channel.send({ chatId, text: "The venues are compared." });
      feed.recorded("space:c1");
      feed.post("space:c1", "This turn failed: the model refused.");
      feed.fromMain("space:c1", "Compare the venues.");
    });
    expect(pushed).toEqual(["This turn failed: the model refused."]);
    // What the main conversation left is its text alone, marked as that on the record.
    expect(recorded).toEqual([{ content: "[proactive] This turn failed: the model refused." }, { content: "Compare the venues.", fromMain: true }]);
    expect(changed).toEqual(["space:c1", "space:c1"]);
    // Unreadable, nothing counts as said already.
    expect(feed.saidSince("space:c1", "Compare the venues.", 0)).toBe(false);
  });
});

describe("a project's post", () => {
  const post = (agent: Agent, key: string, text: string) => agent.toolPorts.send.postToFeed(key, text);

  it("is recorded in the project's own conversation as said unasked, and told to the phone; no chat hears it", async () => {
    const { agent, tg, web, key } = await setup();

    await expect(post(agent, key, "The draft is ready")).resolves.toEqual({ ok: true });
    await settle(agent);

    expect(records(key)).toEqual([{ content: "[proactive] The draft is ready", channel: "app" }]);
    expect(records("dm:shuai").map((r) => r.content)).toEqual(["seeded"]);
    expect(pushes()).toEqual([{ kind: "message", body: "The draft is ready", space: webSessionId(key) }]);
    expect(tg.sent).toEqual([]);
    expect(web.sent).toEqual([]);
    await agent.stop();
  });

  it("says nothing for NO_REPLY or for harness framing alone", async () => {
    const { agent, key } = await setup();

    expect(await post(agent, key, "NO_REPLY")).toMatchObject({ ok: true, note: expect.stringContaining("nothing was posted") });
    expect(await post(agent, key, "<system-reminder>x</system-reminder>")).toMatchObject({ ok: false });
    await settle(agent);

    expect(records(key)).toEqual([]);
    expect(relay.pushes).toEqual([]);
    await agent.stop();
  });

  it("fails, with nothing recorded or told, for a deleted project", async () => {
    const { agent, key, spaceId } = await setup();
    agentInternals(agent).spaces.remove(spaceId);

    expect(await post(agent, key, "The draft is ready")).toMatchObject({ ok: false });
    await settle(agent);

    expect(records(key)).toEqual([]);
    expect(relay.pushes).toEqual([]);
    await agent.stop();
  });

  it("fails, with nothing told, when the record cannot be written", async () => {
    const { agent, key } = await setup();
    const sessions = agentInternals(agent).sessions;
    const append = sessions.append.bind(sessions);
    vi.spyOn(sessions, "append").mockImplementation((k, m) => { if (k === key) throw new Error("disk full"); return append(k, m); });

    expect(await post(agent, key, "The draft is ready")).toMatchObject({ ok: false, error: expect.stringContaining("could not be recorded") });
    // Nothing held over for the next thing said there.
    vi.mocked(sessions.append).mockRestore();
    expect(await post(agent, key, "Second try")).toEqual({ ok: true });
    await settle(agent);

    expect(pushes()).toEqual([{ kind: "message", body: "Second try", space: webSessionId(key) }]);
    await agent.stop();
  });

  it("files its picture for the page under the project, and the record names the ref", async () => {
    const { agent, web, key } = await setup();
    const picture = join(agentEnv.tmpDir, "chart.png");
    writeFileSync(picture, "png");
    const mirrored: Array<[string, string, string]> = [];
    (web as unknown as { mirrorMedia: (k: string, ref: string, path: string) => boolean }).mirrorMedia = (k, ref, path) => { mirrored.push([k, ref, path]); return true; };

    await expect(post(agent, key, `Here is the chart\nMEDIA:${picture}`)).resolves.toEqual({ ok: true });
    await settle(agent);

    const record = new SessionStore(mockConfig.sessionsDir, 50, mockConfig.sdkSessionsDir).get(key).messages.at(-1)!;
    expect(record.content).toBe(`[proactive] Here is the chart\nMEDIA:${picture}`);
    expect(mirrored).toEqual([[key, record.mediaRef, picture]]);
    expect(pushes()).toEqual([{ kind: "message", body: "Here is the chart", space: webSessionId(key) }]);
    await agent.stop();
  });
});

describe("a project's post of files", () => {
  const post = (agent: Agent, key: string, text: string) => agent.toolPorts.send.postToFeed(key, text);
  /** The page takes `chart.png` and refuses everything else, as it refuses a private file. */
  const filing = (web: unknown) => {
    for (const name of ["chart.png", "secret.md"]) writeFileSync(join(agentEnv.tmpDir, name), "x");
    (web as { mirrorMedia: (k: string, ref: string, path: string) => boolean }).mirrorMedia = (_k, _ref, path) => path.endsWith("chart.png");
  };

  it("with no words still tells the phone, by the file's name", async () => {
    const { agent, web, key } = await setup();
    filing(web);
    const picture = join(agentEnv.tmpDir, "chart.png");

    await expect(post(agent, key, `MEDIA:${picture}`)).resolves.toEqual({ ok: true });
    await settle(agent);

    expect(records(key)).toEqual([{ content: `[proactive] MEDIA:${picture}`, channel: "app" }]);
    expect(pushes()).toEqual([{ kind: "message", body: "chart.png", space: webSessionId(key) }]);
    await agent.stop();
  });

  it("takes an unquoted name with spaces whole, and the record says so", async () => {
    const { agent, web, key } = await setup();
    filing(web);
    const picture = join(agentEnv.tmpDir, "1 带空格的 chart.png");
    writeFileSync(picture, "x");

    await expect(post(agent, key, `Look\nMEDIA:${picture}`)).resolves.toEqual({ ok: true });
    await settle(agent);

    expect(records(key)).toEqual([{ content: `[proactive] Look\nMEDIA:"${picture}"`, channel: "app" }]);
    expect(pushes()).toEqual([{ kind: "message", body: "Look", space: webSessionId(key) }]);
    await agent.stop();
  });

  it("tells the coordinator which file the owner cannot open, and posts the rest", async () => {
    const { agent, web, key } = await setup();
    filing(web);
    const secret = join(agentEnv.tmpDir, "secret.md");

    const result = await post(agent, key, `Here it is\nMEDIA:${secret}`);
    await settle(agent);

    expect(result).toMatchObject({ ok: true, note: expect.stringContaining("secret.md could not be attached") });
    // The name, never the path, and why a file is refused.
    expect((result as { note: string }).note).not.toContain(agentEnv.tmpDir);
    expect((result as { note: string }).note).toContain("private memory");
    expect(records(key).map((r) => r.content)).toEqual([`[proactive] Here it is\nMEDIA:${secret}`]);
    expect(pushes()).toEqual([{ kind: "message", body: "Here it is", space: webSessionId(key) }]);
    await agent.stop();
  });

  it("posts nothing when all it held was a file the page refused", async () => {
    const { agent, web, key } = await setup();
    filing(web);

    const result = await post(agent, key, `MEDIA:${join(agentEnv.tmpDir, "secret.md")}`);
    await settle(agent);

    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("Nothing was posted") });
    expect(records(key)).toEqual([]);
    expect(relay.pushes).toEqual([]);
    await agent.stop();
  });
});

describe("a task's notice to a space it belongs to", () => {
  it("is recorded in the space's conversation and told to the phone, not held for the next thing said there", async () => {
    const { agent, key } = await setup();
    const service = agentInternals(agent).subsessions as unknown as { deps: { noticeToScope(parentKey: string, text: string): Promise<void> } };

    await service.deps.noticeToScope(key, "Task s3 needs a decision");
    await settle(agent);

    expect(records(key)).toEqual([{ content: "[proactive] Task s3 needs a decision", channel: "app" }]);
    expect(pushes()).toEqual([{ kind: "message", body: "Task s3 needs a decision", space: webSessionId(key) }]);
    await agent.stop();
  });
});

describe("OpenCode housekeeping", () => {
  it("is not asked of a space, which has none of the tools it names", async () => {
    const context = vi.fn();
    const handleCronMessage = vi.fn(async () => true);
    const nudger = new OpencodeContextNudger({ context, handleCronMessage });

    nudger.maybeNudge("space:c1", { contextUsed: 190_000, contextMax: 200_000 } as never);
    await new Promise((resolve) => setImmediate(resolve));

    expect(context).not.toHaveBeenCalled();
    expect(handleCronMessage).not.toHaveBeenCalled();
  });

  it("records what another project left, and a line of the harness's told quietly, without ringing a phone; an open page hears of both", () => {
    const pushed: string[] = [], changed: string[] = [], recorded: unknown[] = [];
    const feed = new SpaceFeed({
      sessions: { append: (key, m) => { recorded.push([key, m.role, m.content, m.fromProject]); return 0 as never; }, get: () => ({ messages: [] }) as never },
      doorbell: { pushAlone: (text) => { pushed.push(text); } }, pushBell: { waitingTask: () => undefined }, changed: (key) => { changed.push(key); },
    });
    const from = { id: "c2", title: "Garden" };
    feed.fromProject("space:c1", "The list is ready.", from);
    feed.tell("space:c1", "The two have stopped." as never);
    expect(recorded).toEqual([["space:c1", "assistant", "The list is ready.", from], ["space:c1", "assistant", "[proactive] The two have stopped.", undefined]]);
    expect(changed).toEqual(["space:c1", "space:c1"]);
    expect(pushed).toEqual([]);
  });
});
