import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { turnRan } from "../src/agent/turn-outcome.js";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Channel, OutgoingMessage } from "../src/channels/types.js";
import { BackgroundTurns, type BackgroundTurnsDeps } from "../src/agent/background-turns.js";
import { DeliveryPipeline } from "../src/agent/delivery-pipeline.js";
import { isSilentReply } from "../src/agent/text-utils.js";
import { TurnRunner, type RunWithRetryRequest, type TurnRunnerDeps, type TurnSpec } from "../src/agent/turn-runner.js";
import { SessionStore } from "../src/sessions/store.js";
import { WebData } from "../src/web/data.js";
import { WebChannel } from "../src/channels/web.js";
import { WatchBus } from "../src/watch/bus.js";
import { webSessionId } from "../src/web/owner.js";
import { OutgoingMediaStore, outgoingImagesDir } from "../src/web/outgoing-media.js";
import { replyTargetFromRawSessionKey } from "../src/sessions/keys.js";

vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../src/config.js", () => ({ config: { owner: undefined, identities: [] } }));
const { ProactiveSendService } = await import("../src/agent/proactive-send.js");

/**
 * The owner reads his DM on the web, but a reply can go out on iMessage (a
 * turn he started there, a send_message). Every delivered attachment of the
 * conversation is filed for the web view under a ref the transcript record
 * carries; if only the web outlet filed what it sent, such a picture would
 * show on the web as "no longer available".
 */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
class FakeChannel implements Channel {
  sent: OutgoingMessage[] = [];
  constructor(readonly name = "imessage") {}
  onMessage(): void {}
  onCommand(): void {}
  async send(message: OutgoingMessage): Promise<void> { this.sent.push(message); }
  startTyping(): () => void { return () => {}; }
  async start(): Promise<void> {}
  closeIngestion(): void {}
  async quiesce(): Promise<void> {}
  async teardown(): Promise<void> {}
  async stop(): Promise<void> {}
}

let root: string;
let workspace: string;
let picture: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tomo-mirror-"));
  workspace = join(root, "workspace");
  mkdirSync(join(root, "tmp"), { recursive: true });
  picture = join(root, "tmp", "after-ipad.png");
  writeFileSync(picture, PNG);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function runner(channel: Channel, options: { mirror?: boolean; voiceReply?: TurnRunnerDeps["voiceReply"] } = {}) {
  const transcript: Array<{ sessionKey: string; content: string; channelName: string; correlation?: Record<string, unknown> }> = [];
  const mirrored: Array<{ sessionKey: string; ref: string; path: string; opts?: { harnessMade?: boolean } }> = [];
  const notes: Array<{ sessionKey: string; note: string }> = [];
  const deps: TurnRunnerDeps = {
    drainPendingNotes: () => "",
    runWithRetry: async (req: RunWithRetryRequest) => { await req.onBlock?.(`Before and after:\nMEDIA:${picture}`); return `Before and after:\nMEDIA:${picture}`; },
    appendAssistantTranscript: (sessionKey, content, channelName, correlation) => { transcript.push({ sessionKey, content, channelName, ...(correlation ? { correlation } : {}) }); },
    queuePendingErrorNote: () => {},
    queueDeliveryFailureNote: (sessionKey, note) => { notes.push({ sessionKey, note }); },
    startTurnTyping: () => () => {},
    isPrivateMemoryBarred: () => false,
    isAttachmentBarred: () => false,
    delivery: new DeliveryPipeline({ queuePendingErrorNote: () => {} }),
    ...(options.voiceReply ? { voiceReply: options.voiceReply } : {}),
    ...(options.mirror === false ? {} : { mirrorMedia: (sessionKey: string, ref: string, path: string, opts?: { harnessMade?: boolean }) => { mirrored.push({ sessionKey, ref, path, ...(opts ? { opts } : {}) }); } }),
  };
  return { runner: new TurnRunner(deps), transcript, mirrored, notes };
}
const spec = (channel: Channel, overrides: Partial<TurnSpec> = {}): TurnSpec => ({
  key: "dm:owner", source: "user", prompt: "show me", stampChannelName: channel.name,
  typing: { channel, chatId: "c1", passiveListen: false }, delivery: { kind: "reply", channel, chatId: "c1" },
  silentMatcher: isSilentReply, transcript: "on-delivery",
  errors: { visibleError: "reply", response: "deliver", thrown: "deliver", thrownLogMessage: "x" }, ...overrides,
});

describe("a reply delivered on another channel is filed for the web view", () => {
  it("the shipped picture is mirrored under the turn's id, and the transcript record names it (mediaRef, not turnId)", async () => {
    const channel = new FakeChannel("imessage");
    const h = runner(channel);
    expect(turnRan(await h.runner.runTurn(spec(channel)))).toBe(true);
    expect(channel.sent.some((m) => m.photo === picture)).toBe(true);
    expect(h.mirrored).toHaveLength(1);
    expect(h.mirrored[0]).toMatchObject({ sessionKey: "dm:owner", path: picture });
    expect(h.transcript).toHaveLength(1);
    expect(h.transcript[0].correlation).toEqual({ mediaRef: h.mirrored[0].ref, said: [{ start: 0, at: expect.any(Number) }] });
    // Not a web turn: no requestId / turnId (the web groups a turn's blocks by those).
    expect(h.transcript[0].correlation).not.toHaveProperty("turnId");
  });
  it("a spoken reply is filed and recorded like an attachment, so the web history keeps it", async () => {
    for (const name of ["imessage", "web"]) {
      const channel = new FakeChannel(name);
      // A home with a space in it: the record quotes the path so the history can parse it.
      const audio = join(root, "tmp", `voice reply ${name}.m4a`);
      const h = runner(channel, { voiceReply: async () => audio });
      const delivery = { kind: "reply" as const, channel, chatId: "c1", voiceReply: { group: false, spoken: true } };
      expect(turnRan(await h.runner.runTurn(spec(channel, { delivery, ...(name === "web" ? { requestId: "req-1" } : {}) })))).toBe(true);
      const record = h.transcript.find((r) => r.content === `MEDIA:"${audio}"`);
      expect(record, name).toBeDefined();
      if (name === "web") {
        // The outlet filed it under the request: the record carries the request and turn ids.
        expect(record!.correlation).toMatchObject({ requestId: "req-1" });
        expect(h.mirrored.some((m) => m.path === audio)).toBe(false);
      } else {
        const mirrored = h.mirrored.find((m) => m.path === audio);
        // Tomo's own file under data/: past the private-path refusal.
        expect(mirrored).toMatchObject({ sessionKey: "dm:owner", opts: { harnessMade: true } });
        expect(record!.correlation).toEqual({ mediaRef: mirrored!.ref });
      }
    }
  });
  it("the web outlet's own turn is not mirrored (the outlet files it)", async () => {
    const channel = new FakeChannel("web");
    const h = runner(channel);
    await h.runner.runTurn(spec(channel));
    expect(h.mirrored).toEqual([]);
  });
  it("a picture that did not ship (missing file) is not mirrored", async () => {
    const channel = new FakeChannel("imessage");
    rmSync(picture);
    const h = runner(channel);
    await h.runner.runTurn(spec(channel));
    expect(h.mirrored).toEqual([]);
  });
  it("a silent background turn that names attachments tells the next turn they were never delivered", async () => {
    const channel = new FakeChannel("imessage");
    const h = runner(channel);
    await h.runner.runTurn(spec(channel, { source: "continuity", delivery: { kind: "deferred-send", suppressDelivery: true, resolveTarget: () => ({ channel, chatId: "c1" }) } }));
    expect(channel.sent).toEqual([]);
    expect(h.mirrored).toEqual([]);
    expect(h.notes).toHaveLength(1);
    expect(h.notes[0].sessionKey).toBe("dm:owner");
    expect(h.notes[0].note).toContain("[not delivered]");
    expect(h.notes[0].note).toContain(picture);
    expect(h.notes[0].note).toContain("send_message");
    // A silent cron run is the same: noted.
    const cron = runner(channel);
    await cron.runner.runTurn(spec(channel, { source: "cron", delivery: { kind: "deferred-send", suppressDelivery: true, resolveTarget: () => ({ channel, chatId: "c1" }) } }));
    expect(cron.notes).toHaveLength(1);
    // A task's own turn speaks through task_* tools: no note there.
    const task = runner(channel);
    await task.runner.runTurn(spec(channel, { key: "task:s1", source: "continuity", delivery: { kind: "deferred-send", suppressDelivery: true, resolveTarget: () => undefined } }));
    expect(task.notes).toEqual([]);
  });
});

describe("a turn nobody's message started (a background subagent reported)", () => {
  function report(name: string) {
    const channel = new FakeChannel(name);
    const mirrored: Array<{ sessionKey: string; ref: string; path: string }> = [];
    const records: Array<{ content: string; correlation?: Record<string, unknown> }> = [];
    const target = { channel, chatId: "c1" };
    const turns = new BackgroundTurns({
      routing: {
        resolveDeliveryTargetForSession: () => target, routeProactive: () => target, startTurnTyping: () => async () => {}, isPassiveReplyTarget: () => false,
        appendAssistantRecord: (_key: string, content: string, _channel: string, correlation?: Record<string, unknown>) => { records.push({ content, correlation }); },
      },
      scope: { turnAudiences: { beginUnsent: () => 1, endUnsent: () => {} } },
      access: { isPrivateMemoryBarred: () => false, isAttachmentBarred: () => false },
      delivery: new DeliveryPipeline({ queuePendingErrorNote: () => {} }),
      mirrorMedia: (sessionKey: string, ref: string, path: string) => { mirrored.push({ sessionKey, ref, path }); },
    } as unknown as BackgroundTurnsDeps);
    return { channel, mirrored, records, turn: turns.createUnownedTurnRequest("dm:owner")! };
  }
  it("its picture is mirrored under a ref of the turn's own, which only the record that names it carries", async () => {
    const h = report("imessage");
    await h.turn.onBlock!("Checked.");
    await h.turn.onBlock!(`Before and after:\nMEDIA:${picture}`);
    expect(h.channel.sent.some((m) => m.photo === picture)).toBe(true);
    expect(h.mirrored).toEqual([{ sessionKey: "dm:owner", ref: expect.any(String), path: picture }]);
    expect(h.records.map((r) => r.correlation?.mediaRef)).toEqual([undefined, h.mirrored[0].ref]);
  });
  it("on the web the outlet files its own", async () => {
    const h = report("web");
    await h.turn.onBlock!(`Before and after:\nMEDIA:${picture}`);
    expect(h.mirrored).toEqual([]);
    expect(h.records[0].correlation).not.toHaveProperty("mediaRef");
  });
});

describe("end to end: an iMessage delivery shows on the web history", () => {
  it("TurnRunner → WebChannel-style mirror into the store → WebData history rewrites the tag to the filed id", async () => {
    const sessionsDir = join(root, "sessions"), sdkSessionsDir = join(root, "sdk");
    const sessions = new SessionStore(sessionsDir, 20, sdkSessionsDir);
    sessions.setSdkSessionId("dm:owner", "sdk-1");
    const store = new OutgoingMediaStore(outgoingImagesDir(workspace), { isPrivate: (_key, p) => p.includes("/memory/private/") });
    const channel = new FakeChannel("imessage");
    const deps: TurnRunnerDeps = {
      drainPendingNotes: () => "",
      runWithRetry: async (req) => { await req.onBlock?.(`Before and after:\nMEDIA:${picture}`); return ""; },
      appendAssistantTranscript: (sessionKey, content, channelName, correlation) => sessions.append(sessionKey, { role: "assistant", ...correlation, content, channel: channelName, timestamp: Date.now() }),
      queuePendingErrorNote: () => {},
      startTurnTyping: () => () => {},
      isPrivateMemoryBarred: () => false,
      isAttachmentBarred: () => false,
      delivery: new DeliveryPipeline({ queuePendingErrorNote: () => {} }),
      mirrorMedia: (sessionKey, ref, path) => { store.file(sessionKey, [ref], path); },
    };
    await new TurnRunner(deps).runTurn(spec(channel));
    // Older history (never filed) stays "gone"; the source file may go — the store has a copy.
    rmSync(picture);
    const owner = { name: "owner", telegram: ["test-owner"], imessage: [] as string[] };
    const data = new WebData({ sessionsDir, sdkSessionsDir, owner, workspaceDir: workspace });
    const id = webSessionId("dm:owner");
    const page = await data.history(id);
    const reply = page.messages.find((m) => m.role === "assistant")!;
    const token = /MEDIA:web:([a-f0-9]{32})/.exec(reply.content);
    expect(token).not.toBeNull();
    expect(reply.content).not.toContain(picture);
    expect(reply).not.toHaveProperty("mediaRef");
    expect(data.outgoingFile(id, token![1]).bytes.equals(PNG)).toBe(true);
    // The tag is a token of another length now: where each block starts is where it starts in what is sent.
    expect(reply.said).toEqual([{ start: 0, at: expect.any(Number) }]);
  });
});

describe("send_message (proactive) mirrors what it delivered", () => {
  it("each delivered attachment is mirrored under one ref, which the transcript record carries", async () => {
    const channel = new FakeChannel("telegram");
    const mirrored: Array<{ sessionKey: string; ref: string; path: string }> = [];
    const transcript: unknown[][] = [];
    const service = new ProactiveSendService({
      getChannel: (name) => (name === channel.name ? channel : undefined),
      isPrivateMemoryBarred: () => false,
      isAttachmentBarred: () => false,
      getSummonedIdentity: () => undefined,
      isAllowedChat: () => true,
      dmReplyTarget: () => undefined,
      sessionReplyTarget: (key) => replyTargetFromRawSessionKey(key),
      appendAssistantTranscript: (...args) => { transcript.push(args); },
      mirrorMedia: (sessionKey, ref, path) => { mirrored.push({ sessionKey, ref, path }); },
      setChatTitle: () => {},
      listActiveEntries: () => [],
      queuePendingNote: () => {},
      originAudience: () => undefined,
      runDelegateTurn: async () => true,
    });
    const result = await service.sendToSession("telegram:12345", `Here:\nMEDIA:${picture}\nMEDIA:${join(root, "tmp", "missing.png")}`, "telegram:12345");
    expect(result.ok).toBe(true);
    expect(mirrored).toEqual([{ sessionKey: "telegram:12345", ref: expect.any(String), path: picture }]);
    expect(transcript[0][3]).toEqual({ mediaRef: mirrored[0].ref });
    // Text only: nothing mirrored, and the record call keeps its three arguments.
    await service.sendToSession("telegram:12345", "plain", "telegram:12345");
    expect(transcript[1]).toHaveLength(3);
  });
});

describe("end to end: a send_message whose first line is an attachment shows on the web history", () => {
  /** send_message in direct mode to the owner over iMessage, recorded and mirrored as the daemon does; what the history then says. */
  async function sent(text: string, target = "imessage:+15550000000", session = "dm:owner", barred = false) {
    const sessionsDir = join(root, "sessions"), sdkSessionsDir = join(root, "sdk");
    const sessions = new SessionStore(sessionsDir, 20, sdkSessionsDir);
    const store = new OutgoingMediaStore(outgoingImagesDir(workspace), { isPrivate: (_key, p) => p.includes("/memory/private/") });
    if (session !== "dm:owner") sessions.setChatTitle(session, "Group");
    const web = new WebChannel({ name: "owner", telegram: [], imessage: ["+15550000000"] }, new WatchBus(), { outgoingMedia: store });
    const channel = new FakeChannel("imessage");
    const service = new ProactiveSendService({
      getChannel: () => channel,
      isPrivateMemoryBarred: () => barred,
      isAttachmentBarred: (_key, path) => path.includes("/memory/private/"),
      getSummonedIdentity: () => (session === "dm:owner" ? undefined : "owner"),
      isAllowedChat: () => true,
      dmReplyTarget: () => ({ channelName: "imessage", chatId: "+15550000000" }),
      sessionReplyTarget: (key) => replyTargetFromRawSessionKey(key),
      appendAssistantTranscript: (_key, content, channelName, correlation) => sessions.append(session, { role: "assistant", ...correlation, content, channel: channelName, timestamp: Date.now() }),
      mirrorMedia: (_key, ref, path) => web.mirrorMedia(session, ref, path),
      setChatTitle: () => {},
      listActiveEntries: () => [],
      queuePendingNote: () => {},
      originAudience: () => undefined,
      runDelegateTurn: async () => true,
    });
    const result = await service.sendToSession(target, text, "dm:owner");
    await web.stop();
    const data = new WebData({ sessionsDir, sdkSessionsDir, owner: { name: "owner", telegram: [], imessage: ["+15550000000"] }, workspaceDir: workspace });
    const id = webSessionId(session);
    return { result, channel, data, id, content: async () => (await data.history(id)).messages.at(-1)!.content };
  }
  const storedCopies = () => { try { return readdirSync(outgoingImagesDir(workspace)).filter((name) => name !== "index.jsonl"); } catch { return []; } };
  const put = (name: string, bytes: Buffer | string) => { const path = join(root, "tmp", name); mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, bytes); return path; };
  const FILE = (name: string) => `MEDIA:web:file:[a-f0-9]{32}:\\d+:${name.replaceAll(".", "\\.")}`;
  const PICTURE = "MEDIA:web:[a-f0-9]{32}";

  it("a video, a picture or any other file sent on its own is the copy filed for it, never its path", async () => {
    for (const [path, token] of [[put("clip.mp4", "a video"), FILE("clip.mp4")], [picture, PICTURE], [put("notes.zip", "zip"), FILE("notes.zip")]] as const) {
      const h = await sent(`MEDIA:${path}`);
      expect(h.result.ok).toBe(true);
      expect(h.channel.sent.map((m) => m.photo)).toEqual([path]);
      expect(await h.content(), path).toMatch(new RegExp(`^\\[proactive\\] ${token}$`));
    }
  });
  it("so are several in a row, and one with words around it", async () => {
    const clip = put("clip.mp4", "a video");
    expect(await (await sent(`MEDIA:"${clip}"\nMEDIA:${picture}\nboth of them`)).content()).toMatch(new RegExp(`^\\[proactive\\] ${FILE("clip.mp4")}\\n${PICTURE}\\nboth of them$`));
    expect(await (await sent(`Here:\nMEDIA:${clip}`)).content()).toMatch(new RegExp(`^\\[proactive\\] Here:\\n${FILE("clip.mp4")}$`));
  });
  it("a group's history shows neither the file nor its path", async () => {
    const clip = put("clip.mp4", "a video");
    const h = await sent(`MEDIA:${clip}`, "telegram:-1", "telegram:-1");
    expect(await h.content()).toBe("[via dm:owner (summoned)] MEDIA:web:gone");
  });
  it("a private file is filed only when it was delivered: not for a turn that may not send it, and a path in the words opens nothing", async () => {
    const secret = join(workspace, "memory", "private", "diary.mp4");
    mkdirSync(join(secret, ".."), { recursive: true });
    writeFileSync(secret, "private");
    // A turn that may not read it: the send is refused, so nothing went out and nothing is filed or recorded.
    const refused = await sent(`MEDIA:${secret}`, undefined, undefined, true);
    expect(refused.result.ok).toBe(false);
    expect(refused.channel.sent).toEqual([]);
    expect((await refused.data.history(refused.id)).messages).toEqual([]);
    expect(storedCopies()).toEqual([]);
    // The owner's own turn sent it to the owner's chat: the web view shows what was delivered, though the
    // store would refuse the same path as something the web chat sends (its `isPrivate`).
    const own = await sent(`MEDIA:${secret}`);
    expect(own.channel.sent.map((m) => m.photo)).toEqual([secret]);
    expect(await own.content()).toMatch(new RegExp(`^\\[proactive\\] ${FILE("diary.mp4")}$`));
    // A record that only names a path (nothing was filed under it) says gone; a token written by hand is broken up.
    const sessions = new SessionStore(join(root, "sessions"), 20, join(root, "sdk"));
    sessions.append("dm:owner", { role: "assistant", content: `[proactive] MEDIA:${picture}\nMEDIA:web:${"a".repeat(32)}`, channel: "imessage", timestamp: Date.now() });
    const data = new WebData({ sessionsDir: join(root, "sessions"), sdkSessionsDir: join(root, "sdk"), owner: { name: "owner", telegram: [], imessage: ["+15550000000"] }, workspaceDir: workspace });
    expect((await data.history(webSessionId("dm:owner"))).messages.at(-1)!.content).toBe(`[proactive] MEDIA:web:gone\nMEDIA:\u2060web:${"a".repeat(32)}`);
  });
});

describe("what a space's feed is handed is filed under the space", () => {
  const SPACE = "space:c1";
  function feedWeb() {
    const store = new OutgoingMediaStore(outgoingImagesDir(workspace), { isPrivate: (_key, p) => p.includes("/memory/private/") });
    const spaces = { list: () => [{ id: "c1", title: "Kitchen", createdAt: 1 }] } as never;
    const web = new WebChannel({ name: "owner", telegram: [], imessage: ["+15550000000"] }, new WatchBus(), { outgoingMedia: store, spaces });
    const shown = (key: string, ref: string, path: string) => store.rewrite(key, [ref], `MEDIA:${path}`).content;
    return { web, shown };
  }

  it("the space's history shows the copy; the owner's conversation and another space do not", async () => {
    const { web, shown } = feedWeb();
    web.mirrorMedia(SPACE, "ref-1", picture);
    await web.stop();

    expect(shown(SPACE, "ref-1", picture)).toMatch(/^MEDIA:web:[a-f0-9]{32}$/);
    expect(shown("dm:owner", "ref-1", picture)).toBe("MEDIA:web:gone");
    expect(shown("space:c2", "ref-1", picture)).toBe("MEDIA:web:gone");
  });

  it("a deleted or unknown space files nothing", async () => {
    const { web, shown } = feedWeb();
    web.mirrorMedia("space:c2", "ref-1", picture);
    await web.stop();

    expect(shown("space:c2", "ref-1", picture)).toBe("MEDIA:web:gone");
  });

  it("filing is the send there, so a private file is refused, though the owner's chat copy of one is kept", async () => {
    const secret = join(workspace, "memory", "private", "diary.png");
    mkdirSync(join(secret, ".."), { recursive: true });
    writeFileSync(secret, PNG);
    const { web, shown } = feedWeb();
    web.mirrorMedia(SPACE, "ref-1", secret);
    web.mirrorMedia("dm:owner", "ref-1", secret);
    await web.stop();

    expect(shown(SPACE, "ref-1", secret)).toBe("MEDIA:web:gone");
    expect(shown("dm:owner", "ref-1", secret)).toMatch(/^MEDIA:web:[a-f0-9]{32}$/);
  });
});
