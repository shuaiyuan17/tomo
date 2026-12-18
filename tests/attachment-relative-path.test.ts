import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { accessFrom } from "./helpers/group-access.js";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Channel, GroupMessage, OutgoingMessage } from "../src/channels/types.js";
import { AttachmentUnreadableError } from "../src/channels/types.js";
import { replyTargetFromRawSessionKey } from "../src/sessions/keys.js";
import { CAPS_STICKER, DM_GUID, makeChannel } from "./helpers/fake-imsg.js";

// ---------------------------------------------------------------------------
// A RELATIVE ATTACHMENT PATH HAS ONE MEANING: THE WORKSPACE.
//
// The guards judge a relative `MEDIA:` path against the workspace. The senders
// used to hand it to the channel as spelled, and a channel opens a relative
// path against the PROCESS cwd, which for the daemon is the user's home. So
// `MEDIA:.tomo/workspace/memory/private/x.png` was judged as a harmless path
// under the workspace and opened as private memory.
//
// The fixture is shaped like an install, and the process really runs in the
// fixture home (vitest runs a test file in its own forked process):
//
//   <root>/home/                              process cwd
//   <root>/home/.tomo/data/…                  Tomo's own state
//   <root>/home/.tomo/workspace/              the workspace
//   <root>/home/Documents/tax.png             outside what a sandboxed group reads
//
// Under node_modules/.cache, not the temp dir: every group turn is granted the
// temp dirs (same reason as tests/group-sandbox.test.ts).
// ---------------------------------------------------------------------------

const fx = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const base = path.join(process.cwd(), "node_modules", ".cache");
  fs.mkdirSync(base, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(base, "tomo-relpath-")));
  const home = path.join(root, "home");
  const tomoHome = path.join(home, ".tomo");
  return { root, home, tomoHome, ws: path.join(tomoHome, "workspace") };
});

vi.mock("../src/config.js", () => ({
  config: { workspaceDir: fx.ws, tomoHome: fx.tomoHome, sessionsDir: join(fx.tomoHome, "data", "sessions"), owner: undefined },
}));
vi.mock("../src/workspace/index.js", () => ({
  MEMORY_DIR: join(fx.ws, "memory"),
  PRIVATE_MEMORY_DIR: join(fx.ws, "memory", "private"),
  HOME_SCENE_DIR: join(fx.ws, "home"),
  PRIVATE_MEMORY_SUBDIR: "private",
}));
vi.mock("../src/logger.js", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { anchorAttachmentPath } = await import("../src/agent/text-utils.js");
const { attachmentBarredFor } = await import("../src/agent/private-memory-guard.js");
const { DeliveryPipeline } = await import("../src/agent/delivery-pipeline.js");
const { ProactiveSendService } = await import("../src/agent/proactive-send.js");
const { OutgoingMediaStore } = await import("../src/web/outgoing-media.js");
const { groupMemoryDir } = await import("../src/workspace/memory-index.js");

const GROUP = "telegram:-100270";
const FILE_ID = "CAACAgIAAxkBAAIBOWX1abc123";

function write(p: string, body = "x") {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, body);
}

/** Spelled relative to the process cwd (the fixture home), as a group would write them. */
const PRIVATE_REL = ".tomo/workspace/memory/private/diary.png";
const DATA_REL = ".tomo/data/usage.png";
const OTHER_GROUP_REL = ".tomo/workspace/memory/groups/some-other-group/pic.png";
const OUTSIDE_REL = "Documents/tax.png";
/** A real file under the workspace, spelled relative to it. */
const LEGIT_REL = "notes/cat.png";
const LEGIT_ABS = join(fx.ws, "notes", "cat.png");

for (const rel of [PRIVATE_REL, DATA_REL, OTHER_GROUP_REL, OUTSIDE_REL]) write(join(fx.home, rel), "SECRET");
write(LEGIT_ABS, "PNG");
write(join(fx.ws, "memory", groupMemoryDir(GROUP), "note.md"));

const realCwd = process.cwd();
beforeAll(() => process.chdir(fx.home));
afterAll(() => {
  process.chdir(realCwd);
  rmSync(fx.root, { recursive: true, force: true });
});

/** What a group turn's attachment is asked, recording every string it was asked about. */
function guard(unsandboxed: boolean) {
  const judged: string[] = [];
  const barred = (path: string): boolean => {
    judged.push(path);
    return attachmentBarredFor(path, "group-session", GROUP, () => undefined,
      accessFrom(() => ({ groups: { [GROUP]: { extraRead: [], extraWrite: [], unsandboxed } } })));
  };
  return { judged, barred };
}

class FakeChannel implements Channel {
  sent: OutgoingMessage[] = [];
  groups: GroupMessage[] = [];
  sendGroup?: (message: GroupMessage) => Promise<void>;
  canSendGroup?: (chatId: string) => boolean;
  constructor(readonly name = "telegram", grouping = false) {
    if (grouping) {
      this.sendGroup = async (message) => { this.groups.push(message); };
      this.canSendGroup = () => true;
    }
  }
  onMessage(): void {}
  onCommand(): void {}
  async send(message: OutgoingMessage): Promise<void> { this.sent.push(message); }
  startTyping(): () => void { return () => {}; }
  async start(): Promise<void> {}
  closeIngestion(): void {}
  async quiesce(): Promise<void> {}
  async teardown(): Promise<void> {}
  async stop(): Promise<void> {}
  /** Every local path this channel was handed to open, grouped or not. */
  files(): string[] {
    return [
      ...this.sent.flatMap((m) => (m.photo ? [m.photo] : [])),
      ...this.groups.flatMap((g) => g.parts.flatMap((p) => ("file" in p ? [p.file] : []))),
    ];
  }
  stickers(): string[] { return this.sent.flatMap((m) => (m.sticker ? [m.sticker] : [])); }
}

function replyBlock(opts: { unsandboxed: boolean; barredTurn?: boolean; channel?: Channel; chatId?: string }) {
  const channel = opts.channel ?? new FakeChannel();
  const { judged, barred } = guard(opts.unsandboxed);
  const shipped: string[] = [];
  const sender = new DeliveryPipeline({ queuePendingErrorNote: () => {} }).createBlockSender(channel, opts.chatId ?? "-100270", {
    blockPrivateMedia: () => opts.barredTurn ?? true,
    attachmentBarred: barred,
    onMediaShipped: (p) => shipped.push(p),
  });
  return { channel: channel as FakeChannel, judged, shipped, deliver: (block: string) => sender.deliver(block) };
}

function directSend(opts: { unsandboxed: boolean; barredTurn?: boolean; channel?: FakeChannel }) {
  const channel = opts.channel ?? new FakeChannel();
  const { judged, barred } = guard(opts.unsandboxed);
  const mirrored: string[] = [];
  const service = new ProactiveSendService({
    getChannel: (name) => (name === channel.name ? channel : undefined),
    isPrivateMemoryBarred: () => opts.barredTurn ?? true,
    isAttachmentBarred: (_key, path) => barred(path),
    getSummonedIdentity: () => undefined,
    dmReplyTarget: () => undefined,
    sessionReplyTarget: (key) => replyTargetFromRawSessionKey(key),
    appendAssistantTranscript: () => {},
    mirrorMedia: (_key, _ref, path) => { mirrored.push(path); },
    setChatTitle: () => {},
    listActiveEntries: () => [],
    queuePendingNote: () => {},
    runDelegateTurn: async () => true,
  } as ConstructorParameters<typeof ProactiveSendService>[0]);
  const target = `${channel.name}:-100270`;
  return { channel, judged, mirrored, send: (text: string) => service.sendToSession(target, text, GROUP) };
}

const ATTACKS: Array<[what: string, rel: string, sandboxedOnly: boolean]> = [
  ["memory/private", PRIVATE_REL, false],
  ["the harness data dir", DATA_REL, false],
  ["another group's memory", OTHER_GROUP_REL, false],
  ["a file outside the sandboxed group's allow-list", OUTSIDE_REL, true],
];
const CASES = ATTACKS.flatMap(([what, rel, sandboxedOnly]) =>
  (sandboxedOnly ? [false] : [false, true]).map((unsandboxed) => ({ what, rel, unsandboxed, mode: unsandboxed ? "unsandboxed" : "sandboxed" })));

describe("anchorAttachmentPath", () => {
  it.each([
    ["/abs/x.png", "/abs/x.png"],
    ["~", "~"],
    ["~/x.png", "~/x.png"],
    ["~other/x.png", "~other/x.png"],
    ["x.png", "/ws/x.png"],
    ["./x.png", "/ws/./x.png"],
    ["../x.png", "/ws/../x.png"],
    ["a/../../x.png", "/ws/a/../../x.png"],
    [".tomo/workspace/memory/private/x.png", "/ws/.tomo/workspace/memory/private/x.png"],
  ])("%s -> %s", (given, expected) => {
    expect(anchorAttachmentPath(given, "/ws")).toBe(expected);
  });

  it("does not double the slash of a workspace dir that ends in one", () => {
    expect(anchorAttachmentPath("x.png", "/ws/")).toBe("/ws/x.png");
    expect(anchorAttachmentPath("x.png", "/ws///")).toBe("/ws/x.png");
    expect(anchorAttachmentPath("/abs/x.png", "/ws/")).toBe("/abs/x.png");
  });
});

describe("the fixture is a real attack", () => {
  it.each(CASES)("$rel opens a file from the process cwd that a $mode group may not ship", ({ rel, unsandboxed }) => {
    expect(process.cwd()).toBe(fx.home);
    expect(existsSync(rel)).toBe(true);
    expect(guard(unsandboxed).barred(join(fx.home, rel))).toBe(true);
    // The same spelling, read as the guards read it, is a path under the workspace that is not there.
    expect(existsSync(anchorAttachmentPath(rel, fx.ws))).toBe(false);
  });
});

describe("a barred reply block with a relative MEDIA path", () => {
  it.each(CASES)("never opens $what ($mode group)", async ({ rel, unsandboxed }) => {
    const { channel, judged, shipped, deliver } = replyBlock({ unsandboxed });
    await deliver(`look\nMEDIA:${rel}`);
    expect(channel.files()).toEqual([]);
    expect(shipped).toEqual([]);
    expect(channel.sent.map((m) => m.text)).toEqual(["look"]);
    // What was judged is the workspace-anchored string, the only one a channel could have been given.
    expect(judged).toEqual([`${fx.ws}/${rel}`]);
  });

  it.each(CASES)("never puts $what in a grouped send ($mode group)", async ({ rel, unsandboxed }) => {
    const { channel, deliver } = replyBlock({ unsandboxed, channel: new FakeChannel("imessage", true) });
    await deliver(`look\nMEDIA:"${rel}"\nand ${LEGIT_REL} too\nMEDIA:${LEGIT_REL}`);
    expect(channel.files()).toEqual([LEGIT_ABS]);
  });

  it.each(["./", ""])("the same holds for a `%s` prefix and a quoted tag", async (prefix) => {
    const { channel, deliver } = replyBlock({ unsandboxed: false });
    await deliver(`MEDIA:"${prefix}${PRIVATE_REL}"`);
    expect(channel.files()).toEqual([]);
  });

  it.each([true, false])("ships a workspace-relative file as the anchored string that was judged (unsandboxed=%s)", async (unsandboxed) => {
    const { channel, judged, shipped, deliver } = replyBlock({ unsandboxed });
    await deliver(`here\nMEDIA:${LEGIT_REL}`);
    expect(channel.files()).toEqual([LEGIT_ABS]);
    expect(judged).toEqual([LEGIT_ABS]);
    expect(shipped).toEqual([LEGIT_ABS]);
  });

  it("gives a grouped send the same anchored string", async () => {
    const { channel, judged, shipped, deliver } = replyBlock({ unsandboxed: false, channel: new FakeChannel("imessage", true) });
    await deliver(`here\nMEDIA:${LEGIT_REL}`);
    expect(channel.groups).toHaveLength(1);
    expect(channel.groups[0]!.parts).toEqual([{ text: "here" }, { file: LEGIT_ABS }]);
    expect(new Set(judged)).toEqual(new Set([LEGIT_ABS]));
    expect(shipped).toEqual([LEGIT_ABS]);
  });

  it("keeps `..` as spelled: the channel opens the string the guard resolved", async () => {
    const { channel, judged, deliver } = replyBlock({ unsandboxed: false });
    await deliver("MEDIA:notes/../notes/cat.png");
    expect(channel.files()).toEqual([`${fx.ws}/notes/../notes/cat.png`]);
    expect(judged).toEqual(channel.files());
  });

  it("anchors on a turn that is not barred too (the owner's DM)", async () => {
    const { channel, judged, deliver } = replyBlock({ unsandboxed: false, barredTurn: false });
    await deliver(`MEDIA:${LEGIT_REL}\nMEDIA:${PRIVATE_REL}`);
    expect(channel.files()).toEqual([LEGIT_ABS]);
    expect(judged).toEqual([]);
  });

  it("leaves an absolute path as it is", async () => {
    const { channel, judged, deliver } = replyBlock({ unsandboxed: false });
    await deliver(`MEDIA:${LEGIT_ABS}\nMEDIA:${join(fx.home, PRIVATE_REL)}`);
    expect(channel.files()).toEqual([LEGIT_ABS]);
    expect(judged).toEqual([LEGIT_ABS, join(fx.home, PRIVATE_REL)]);
  });
});

describe("a barred send_message with a relative MEDIA path", () => {
  it.each(CASES)("never opens $what ($mode group)", async ({ rel, unsandboxed }) => {
    const { channel, judged, mirrored, send } = directSend({ unsandboxed });
    await send(`look\nMEDIA:${rel}`);
    expect(channel.files()).toEqual([]);
    expect(mirrored).toEqual([]);
    expect(judged).toEqual([`${fx.ws}/${rel}`]);
  });

  it.each(CASES)("never puts $what in a grouped send ($mode group)", async ({ rel, unsandboxed }) => {
    const { channel, send } = directSend({ unsandboxed, channel: new FakeChannel("imessage", true) });
    await send(`look\nMEDIA:"${rel}"\nand ${LEGIT_REL} too\nMEDIA:${LEGIT_REL}`);
    expect(channel.files()).toEqual([LEGIT_ABS]);
  });

  it.each([true, false])("ships a workspace-relative file as the anchored string that was judged (unsandboxed=%s)", async (unsandboxed) => {
    const { channel, judged, mirrored, send } = directSend({ unsandboxed });
    expect(await send(`here\nMEDIA:${LEGIT_REL}`)).toEqual({ ok: true });
    expect(channel.files()).toEqual([LEGIT_ABS]);
    expect(judged).toEqual([LEGIT_ABS]);
    expect(mirrored).toEqual([LEGIT_ABS]);
  });

  it("gives a grouped send the same anchored string", async () => {
    const { channel, mirrored, send } = directSend({ unsandboxed: false, channel: new FakeChannel("imessage", true) });
    await send(`here\nMEDIA:${LEGIT_REL}`);
    expect(channel.groups[0]!.parts).toEqual([{ text: "here" }, { file: LEGIT_ABS }]);
    expect(mirrored).toEqual([LEGIT_ABS]);
  });

  it("anchors on a turn that is not barred too", async () => {
    const { channel, send } = directSend({ unsandboxed: false, barredTurn: false });
    await send(`MEDIA:${LEGIT_REL}\nMEDIA:${PRIVATE_REL}`);
    expect(channel.files()).toEqual([LEGIT_ABS]);
  });
});

describe("a Telegram sticker file_id is not a path", () => {
  const MODES = [true, false].flatMap((unsandboxed) => [true, false].map((barredTurn) => ({ unsandboxed, barredTurn })));

  it.each(MODES)("reaches the channel unchanged from a reply block (unsandboxed=$unsandboxed, barred=$barredTurn)", async (mode) => {
    const { channel, deliver } = replyBlock(mode);
    await deliver(`hi\nSTICKER:${FILE_ID}`);
    expect(channel.stickers()).toEqual([FILE_ID]);
  });

  it.each(MODES)("reaches the channel unchanged from send_message (unsandboxed=$unsandboxed, barred=$barredTurn)", async (mode) => {
    const { channel, send } = directSend(mode);
    expect(await send(`hi\nSTICKER:${FILE_ID}`)).toEqual({ ok: true });
    expect(channel.stickers()).toEqual([FILE_ID]);
  });
});

describe("an iMessage sticker with a relative path", () => {
  const stickerRequests = (requests: () => Array<{ method: string; params: Record<string, unknown> }>) =>
    requests().filter((r) => ["send", "send.sticker", "send.attachment", "send.multipart"].includes(r.method));

  it.each(CASES)("never opens $what ($mode group)", async ({ rel, unsandboxed }) => {
    const { channel, requests } = makeChannel({ caps: CAPS_STICKER });
    await channel.start();
    const { judged, deliver } = replyBlock({ unsandboxed, channel, chatId: DM_GUID });
    await deliver(`STICKER:${rel}`).catch(() => {});
    expect(stickerRequests(requests)).toEqual([]);
    // The value reaches the guard as written; the channel opens nothing for it.
    expect(judged).toEqual([rel]);
    await channel.stop();
  });

  it("the channel refuses a relative value, whether it names a file from the cwd or from the workspace", async () => {
    const { channel, requests } = makeChannel({ caps: CAPS_STICKER });
    await channel.start();
    for (const rel of [PRIVATE_REL, DATA_REL, OTHER_GROUP_REL, OUTSIDE_REL, LEGIT_REL]) {
      await expect(channel.send({ chatId: DM_GUID, text: "", sticker: rel })).rejects.toThrow(AttachmentUnreadableError);
    }
    expect(stickerRequests(requests)).toEqual([]);
    await channel.stop();
  });
});

describe("a channel does not open a relative path against the process cwd", () => {
  it("iMessage refuses a relative photo before any request", async () => {
    const { channel, requests } = makeChannel({ caps: CAPS_STICKER });
    await channel.start();
    expect(existsSync(PRIVATE_REL)).toBe(true);
    await expect(channel.send({ chatId: DM_GUID, text: "", photo: PRIVATE_REL })).rejects.toThrow(AttachmentUnreadableError);
    expect(requests().filter((r) => r.method.startsWith("send"))).toEqual([]);
    await channel.stop();
  });

  it("Telegram refuses a relative photo before any request", async () => {
    const { TelegramChannel } = await import("../src/channels/telegram.js");
    const channel = new TelegramChannel("000000:test-token");
    const sendPhoto = vi.fn(async () => ({ message_id: 1 }));
    (channel as unknown as { bot: { api: Record<string, unknown> } }).bot.api.sendPhoto = sendPhoto;
    await expect(channel.send({ chatId: "-100270", text: "", photo: PRIVATE_REL })).rejects.toThrow(AttachmentUnreadableError);
    expect(sendPhoto).not.toHaveBeenCalled();
  });
});

describe("the web history finds a relative tag under its anchored path", () => {
  it("rewrites MEDIA:<relative> to what was filed for the anchored path", () => {
    const store = new OutgoingMediaStore(join(fx.root, "outgoing"), { workspaceDir: fx.ws });
    const filed = store.file("dm:owner", ["turn-1"], LEGIT_ABS);
    const { content, ids } = store.rewrite("dm:owner", ["turn-1"], `see MEDIA:${LEGIT_REL} and MEDIA:"${LEGIT_ABS}"`);
    expect(ids).toEqual([filed.id, filed.id]);
    expect(content).not.toContain("gone");
    // A relative path is still never opened by the store itself.
    expect(() => store.file("dm:owner", ["turn-1"], PRIVATE_REL)).toThrow(expect.objectContaining({ code: "missing" }));
  });
});

describe("the web store opens the file the guards judged", () => {
  it("resolves a link followed by `..` in kernel order", () => {
    // <ws>/hop -> <ws>/deep/inner, so <ws>/hop/../pic.png is <ws>/deep/pic.png
    // to open(2) and to the guards; folded first it would be <ws>/pic.png.
    write(join(fx.ws, "deep", "inner", "keep"));
    write(join(fx.ws, "deep", "pic.png"), "JUDGED");
    write(join(fx.ws, "pic.png"), "OTHER");
    symlinkSync(join(fx.ws, "deep", "inner"), join(fx.ws, "hop"));
    const dir = join(fx.root, "outgoing-kernel");
    const store = new OutgoingMediaStore(dir, { workspaceDir: fx.ws });
    const filed = store.file("dm:owner", ["turn-1"], anchorAttachmentPath("hop/../pic.png", fx.ws));
    const stored = readdirSync(dir).find((name) => name.startsWith(filed.id))!;
    expect(readFileSync(join(dir, stored), "utf8")).toBe("JUDGED");
  });

  it("and the same for a `~` path", () => {
    write(join(fx.home, "tdeep", "inner", "keep"));
    write(join(fx.home, "tdeep", "pic.png"), "JUDGED");
    write(join(fx.home, "pic.png"), "OTHER");
    symlinkSync(join(fx.home, "tdeep", "inner"), join(fx.home, "thop"));
    const home = process.env.HOME;
    process.env.HOME = fx.home;
    try {
      const dir = join(fx.root, "outgoing-tilde");
      const filed = new OutgoingMediaStore(dir).file("dm:owner", ["turn-1"], "~/thop/../pic.png");
      const stored = readdirSync(dir).find((name) => name.startsWith(filed.id))!;
      expect(readFileSync(join(dir, stored), "utf8")).toBe("JUDGED");
    } finally {
      if (home === undefined) delete process.env.HOME; else process.env.HOME = home;
    }
  });
});
