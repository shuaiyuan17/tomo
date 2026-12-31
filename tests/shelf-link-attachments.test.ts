// A Shelf link (`[name](shelf://path)`) renders as a card on the web only. On
// iMessage and Telegram the link becomes words, and in the owner's private
// chat the file goes along after the text, once per reply. Only the wire copy
// changes.
import { chmodSync, existsSync, lutimesSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { Channel, OutgoingMessage } from "../src/channels/types.js";
import type { OwnerConfig } from "../src/owner.js";
import { CAPS_ALL, DM_GUID, GROUP_GUID, defaultResponder, makeChannel, type Responder } from "./helpers/fake-imsg.js";

const fx = vi.hoisted(() => ({ ws: "" }));
vi.mock("../src/config.js", () => ({ config: { get workspaceDir() { return fx.ws; }, proactiveDelivery: "chat", owner: undefined } }));
vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

fx.ws = realpathSync(mkdtempSync(join(tmpdir(), "tomo-shelf-links-")));
const ws = fx.ws;
const shelf = join(ws, "shelf");
const copyDir = join(ws, "copies");
mkdirSync(join(shelf, "Reports"), { recursive: true });
writeFileSync(join(shelf, "plan.html"), "<title>Plan</title>");
writeFileSync(join(shelf, "Reports", "q3 notes.md"), "# Q3");
writeFileSync(join(ws, "outside.md"), "not on the shelf");
symlinkSync(join(ws, "outside.md"), join(shelf, "link.md"));
const PLAN = join(shelf, "plan.html");
const NOTES = join(shelf, "Reports", "q3 notes.md");

const { planShelfLinks, ownerShelfLinks, sweepShelfCopies } = await import("../src/channels/shelf-links.js");
const { MAX_SHELF_FILE_BYTES } = await import("../src/shelf/files.js");
const { DeliveryPipeline, deliveredEntry } = await import("../src/agent/delivery-pipeline.js");
const { ProactiveSendService } = await import("../src/agent/proactive-send.js");
const { replyTargetFromRawSessionKey } = await import("../src/sessions/keys.js");

afterAll(() => rmSync(ws, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());

const owner = (text: string, sent?: (p: string) => boolean) => planShelfLinks(text, { workspaceDir: ws, copyDir, attach: true, sent });
const copies = () => (existsSync(copyDir) ? readdirSync(copyDir) : []);

describe("planShelfLinks", () => {
  it("turns a link into words and a private copy of the file to send; cleanup removes the copy", () => {
    const plan = owner("Here: [The plan](shelf://plan.html) — have a look")!;
    expect(plan.text).toBe("Here: 📎 The plan — have a look");
    expect(plan.files).toHaveLength(1);
    const [file] = plan.files;
    expect(file).toMatchObject({ name: "plan.html", realPath: PLAN });
    expect(file!.path.startsWith(copyDir + "/")).toBe(true);
    expect(readFileSync(file!.path, "utf8")).toBe("<title>Plan</title>");
    plan.cleanup();
    expect(existsSync(file!.path)).toBe(false);
    expect(copies()).toEqual([]);
  });

  it("sends what was checked: a file swapped for a link after the check is not what goes", () => {
    const path = join(shelf, "swap.md");
    writeFileSync(path, "checked");
    const plan = owner("[s](shelf://swap.md)")!;
    rmSync(path);
    symlinkSync(join(ws, "outside.md"), path);
    try {
      expect(readFileSync(plan.files[0]!.path, "utf8")).toBe("checked");
    } finally {
      plan.cleanup();
      rmSync(path);
    }
  });

  it("sends a file linked twice once, in order of first mention", () => {
    const plan = owner("[A](shelf://plan.html), [notes](shelf://Reports/q3%20notes.md) and [A again](shelf://plan.html)")!;
    expect(plan.text).toBe("📎 A, 📎 notes and 📎 A again");
    expect(plan.files.map((f) => f.realPath)).toEqual([PLAN, NOTES]);
    plan.cleanup();
  });

  it("names but does not send again a file the reply already sent", () => {
    const plan = owner("[A](shelf://plan.html)", (p) => p === PLAN)!;
    expect(plan).toMatchObject({ text: "📎 A", files: [] });
    expect(copies()).toEqual([]);
  });

  it("keeps the words as the page renders them: nested brackets, none at all", () => {
    const nested = owner("[[草稿]](shelf://plan.html)")!;
    expect(nested.text).toBe("📎 [草稿]");
    nested.cleanup();
    const bare = owner("[](shelf://plan.html)")!;
    expect(bare.text).toBe("📎 plan.html");
    bare.cleanup();
  });

  it.each([
    ["missing", "shelf://gone.pdf", "gone.pdf"],
    ["climbing out", "shelf://../outside.md", "outside.md"],
    ["encoded climb", "shelf://%2E%2E/outside.md", "outside.md"],
    ["absolute", "shelf:///etc/hosts", "hosts"],
    ["too deep", "shelf://Reports/x/y.md", "y.md"],
    ["a link out of the shelf", "shelf://link.md", "link.md"],
  ])("leaves only the words for a path that is not a Shelf file (%s)", (_what, href, name) => {
    expect(owner(`see [${name}](${href})`)).toMatchObject({ text: `see ${name}`, files: [] });
  });

  it.each([
    ["spaces", "海边 旅行 清单.html", "海边 旅行 清单.html"],
    ["spaces in a folder's file", "Reports/q3 notes.md", "Reports/q3 notes.md"],
    ["paired parentheses", "方案(1).pdf", "方案(1).pdf"],
    ["spaces and paired parentheses", "方案 (1).pdf", "方案 (1).pdf"],
    ["markup characters", "a _b_ *c* d.md", "a _b_ *c* d.md"],
    ["an escaped parenthesis", "a 1\\).md", "a 1).md"],
    ["a title after it", "方案 (1).pdf \"Plan\"", "方案 (1).pdf"],
  ])("sends the file when its path is written as it is named (%s)", (_what, path, file) => {
    const real = join(shelf, file);
    writeFileSync(real, "x");
    const plan = owner(`Here: [the **file**](shelf://${path}) (as asked)`)!;
    expect(plan.text).toBe("Here: 📎 the file (as asked)");
    expect(plan.files.map((f) => f.realPath)).toEqual([real]);
    plan.cleanup();
    expect(planShelfLinks(`[f](shelf://${path})`, { workspaceDir: ws, copyDir, attach: false })).toMatchObject({ text: "f", files: [] });
  });

  it.each([
    ["climbing out", "shelf://../my notes.md"],
    ["climbing out of a folder", "shelf://Reports/../../my notes.md"],
    ["a folder with a space climbed out of", "shelf://My folder/../../my notes.md"],
    ["encoded climb", "shelf://%2E%2E/my notes.md"],
    ["absolute", "shelf:///etc/my notes.md"],
    ["too deep", "shelf://Reports/x y/my notes.md"],
    ["a link out of the shelf", "shelf://a link.md"],
    ["a leading space", "shelf:// plan.html"],
    ["the trash", "shelf://.trash/my notes.md"],
  ])("a path with spaces passes the same checks (%s)", (_what, href) => {
    writeFileSync(join(ws, "my notes.md"), "not on the shelf");
    mkdirSync(join(shelf, "Reports", "x y"), { recursive: true });
    mkdirSync(join(shelf, "My folder"), { recursive: true });
    mkdirSync(join(shelf, ".trash"), { recursive: true });
    writeFileSync(join(shelf, "Reports", "x y", "my notes.md"), "deep");
    writeFileSync(join(shelf, ".trash", "my notes.md"), "deleted");
    if (!existsSync(join(shelf, "a link.md"))) symlinkSync(join(ws, "outside.md"), join(shelf, "a link.md"));
    expect(owner(`see [words](${href})`)).toMatchObject({ text: "see words", files: [] });
    expect(copies()).toEqual([]);
  });

  it("an address left open does not take the next link with it", () => {
    const plan = owner("[a](shelf://a (1.pdf), [plan](shelf://plan.html)) and [b](shelf://b c")!;
    expect(plan.text).toBe("[a](shelf://a (1.pdf), 📎 plan) and [b](shelf://b c");
    plan.cleanup();
  });

  it("refuses a file over the Shelf's size limit", () => {
    const big = join(shelf, "big.bin");
    writeFileSync(big, Buffer.alloc(MAX_SHELF_FILE_BYTES + 1));
    try {
      expect(owner("[big](shelf://big.bin)")).toMatchObject({ text: "big", files: [] });
    } finally {
      rmSync(big);
    }
  });

  it("gives a chat that is not the owner's only the words", () => {
    expect(planShelfLinks("[The plan](shelf://plan.html)", { workspaceDir: ws, copyDir, attach: false })).toMatchObject({ text: "The plan", files: [] });
  });

  it.each([
    ["inline code", "Write `[x](shelf://plan.html)` like this."],
    ["inline code across lines", "Write `the\n[x](shelf://plan.html)\nlink` like this."],
    ["a fenced block", "```\n[x](shelf://plan.html)\n```"],
    ["an indented code block", "Example:\n\n    [x](shelf://plan.html)"],
    ["inline code, with a space", "Write `[x](shelf://my plan.html)` like this."],
    ["a fenced block, with a space", "```\n[x](shelf://my plan.html)\n```"],
  ])("leaves a link in %s as written", (_what, text) => {
    expect(owner(text)).toBeUndefined();
  });

  it("a copy that cannot be removed is logged, not thrown", () => {
    const plan = owner("[A](shelf://plan.html)")!;
    chmodSync(copyDir, 0o500);
    try {
      expect(() => plan.cleanup()).not.toThrow();
    } finally {
      chmodSync(copyDir, 0o700);
      plan.cleanup();
    }
    expect(copies()).toEqual([]);
  });

  it("is undefined for text with no Shelf link", () => {
    expect(owner("plain [link](https://example.com)")).toBeUndefined();
  });
});

/** The owner's handles, as `tomo config` stores them; every chat check goes through start.ts's own builder. */
const OWNER: OwnerConfig = { name: "shuai", telegram: ["42"], imessage: ["+15551234567"] };
const shelfLinksOn = (channelName: string) => ownerShelfLinks(channelName, { workspaceDir: ws, copyDir, owner: () => OWNER });
const SENDS = ["send", "send.rich", "send.attachment", "send.multipart"];
const GUEST_GUID = "any;-;+15550000000";

async function imsg(caps = CAPS_ALL, responder?: Responder) {
  const made = makeChannel({ caps, ...(responder ? { responder } : {}), config: { shelfLinks: shelfLinksOn("imessage") } });
  await made.channel.start();
  const sends = () => made.requests().filter((r) => SENDS.includes(r.method)).map((r) => r.params as Record<string, unknown>);
  const files = () => sends().flatMap((p) => (typeof p.file === "string" ? [p.file] : []));
  return { ...made, sends, files };
}

const MULTIPART = { ...CAPS_ALL, rpcMethods: new Set([...CAPS_ALL.rpcMethods, "send.multipart"]), selectors: { ...CAPS_ALL.selectors, sendMultipart: true } };
const isCopy = (path: unknown) => typeof path === "string" && path.startsWith(copyDir + "/");

describe("iMessage", () => {
  it("in the owner's chat: the words, then a copy of the file as an attachment, removed after", async () => {
    const { channel, sends } = await imsg();
    await channel.send({ chatId: DM_GUID, text: "Done: [The plan](shelf://plan.html)" });
    const [text, file] = sends();
    expect(text).toEqual(expect.objectContaining({ text: "Done: 📎 The plan" }));
    expect(isCopy(file?.file)).toBe(true);
    expect(String(file?.file).endsWith("/plan.html")).toBe(true);
    expect(sends()).toHaveLength(2);
    expect(copies()).toEqual([]);
    await channel.stop();
  });

  it.each([["a group", GROUP_GUID], ["a guest's private chat", GUEST_GUID]])("in %s: the name only, no file", async (_what, chatId) => {
    const { channel, sends } = await imsg();
    await channel.send({ chatId, text: "Done: [The plan](shelf://plan.html)" });
    expect(sends()).toEqual([expect.objectContaining({ text: "Done: The plan" })]);
    await channel.stop();
  });

  it("a picture whose caption links the same file: the file goes once", async () => {
    const { channel, files } = await imsg();
    await channel.send({ chatId: DM_GUID, photo: PLAN, text: "[The plan](shelf://plan.html)" });
    expect(files()).toEqual([PLAN]);
    await channel.stop();
  });

  it("a grouped send: the text part rewritten, a file already in the group not sent again, another after the group", async () => {
    const { channel, sends } = await imsg(MULTIPART);
    await channel.sendGroup!({ chatId: DM_GUID, parts: [{ text: "see [notes](shelf://Reports/q3%20notes.md) and [plan](shelf://plan.html)" }, { file: PLAN }] });
    const all = sends();
    expect(all).toHaveLength(2);
    expect(all[0]!.parts).toEqual([{ text: "see 📎 notes and 📎 plan" }, { file: PLAN }]);
    expect(String(all[1]!.file).endsWith("/q3 notes.md")).toBe(true);
    await channel.stop();
  });
});

function pipelineSender(channel: Channel, chatId: string) {
  return new DeliveryPipeline({ queuePendingErrorNote: () => {} }).createBlockSender(channel, chatId);
}

describe("through the delivery pipeline", () => {
  it("a reply's blocks: each rewritten, the file once per reply, the transcript entry the block as written", async () => {
    const { channel, sends, files } = await imsg();
    const sender = pipelineSender(channel, DM_GUID);
    const first = "Here it is: [The plan](shelf://plan.html)";
    const second = "And once more: [the plan](shelf://plan.html)";
    expect(deliveredEntry(first, await sender.deliver(first))).toBe(first);
    expect(deliveredEntry(second, await sender.deliver(second))).toBe(second);
    expect(sends().flatMap((p) => (typeof p.text === "string" ? [p.text] : []))).toEqual(["Here it is: 📎 The plan", "And once more: 📎 the plan"]);
    expect(files()).toHaveLength(1);
    await channel.stop();
  });

  it("a block that attaches the file by MEDIA: and links it: the file goes once", async () => {
    const { channel, files } = await imsg();
    await pipelineSender(channel, DM_GUID).deliver(`[The plan](shelf://plan.html)\nMEDIA:${PLAN}`);
    expect(files()).toEqual([PLAN]);
    await channel.stop();
  });

  it("a file a link sent in an earlier block is not sent again for a later MEDIA: tag, which stands delivered", async () => {
    const { channel, files, sends } = await imsg();
    const sender = pipelineSender(channel, DM_GUID);
    await sender.deliver("Here: [The plan](shelf://plan.html)");
    const second = `And again\nMEDIA:${PLAN}`;
    expect(deliveredEntry(second, await sender.deliver(second))).toBe(second);
    expect(files()).toHaveLength(1);
    expect(isCopy(files()[0])).toBe(true);
    expect(sends().at(-1)).toEqual(expect.objectContaining({ text: "And again" }));
    await channel.stop();
  });

  it("a grouped send refused, then its picture refused: the file is not counted as sent, so the caption's link sends it", async () => {
    const refusingOriginal: Responder = (req, child) => {
      if (req.method === "send.multipart" || req.params.file === PLAN) child.respondError(req.id, -32000, "refused");
      else defaultResponder(req, child);
    };
    const { channel, files } = await imsg(MULTIPART, refusingOriginal);
    await pipelineSender(channel, DM_GUID).deliver(`[The plan](shelf://plan.html)\nMEDIA:${PLAN}`).catch(() => undefined);
    expect(files().filter(isCopy)).toHaveLength(1);
    await channel.stop();
  });

  it.each([
    ["a reply in a group (the owner spoke there)", "deliver"],
    ["a scheduled job's or a task's report delivered to a group", "deliverResponse"],
  ])("%s: the name only", async (_what, how) => {
    const { channel, files, sends } = await imsg();
    const block = "Done: [The plan](shelf://plan.html)";
    if (how === "deliver") await pipelineSender(channel, GROUP_GUID).deliver(block);
    else await new DeliveryPipeline({ queuePendingErrorNote: () => {} }).deliverResponse("imessage:group", channel, GROUP_GUID, block);
    expect(files()).toEqual([]);
    expect(sends()).toEqual([expect.objectContaining({ text: "Done: The plan" })]);
    await channel.stop();
  });
});

function directSend(channel: Channel) {
  return new ProactiveSendService({
    getChannel: (name) => (name === channel.name ? channel : undefined),
    isPrivateMemoryBarred: () => false,
    isAttachmentBarred: () => false,
    getSummonedIdentity: () => undefined,
    isAllowedChat: () => true,
    dmReplyTarget: () => undefined,
    sessionReplyTarget: (key) => replyTargetFromRawSessionKey(key),
    appendAssistantTranscript: () => {},
    mirrorMedia: () => {},
    setChatTitle: () => {},
    listActiveEntries: () => [],
    queuePendingNote: () => {},
    originAudience: () => undefined,
    runDelegateTurn: async () => true,
  } as ConstructorParameters<typeof ProactiveSendService>[0]);
}

describe("a link to a project's file", () => {
  it.each([["the owner's chat", DM_GUID], ["a group", GROUP_GUID], ["a guest's private chat", GUEST_GUID]])("in %s: its words, never a file, even one the Shelf has by that name", async (_what, chatId) => {
    const { channel, files, sends } = await imsg();
    await channel.send({ chatId, text: "Done: [The plan](project://plan.html), [](project://out/my chart.png)" });
    expect(files()).toEqual([]);
    expect(sends()).toEqual([expect.objectContaining({ text: "Done: The plan, my chart.png" })]);
    await channel.stop();
  });
  it("beside a Shelf link: only the Shelf's file goes along", () => {
    const plan = owner("[draft](project://plan.html) and [plan](shelf://plan.html)")!;
    expect(plan.text).toBe("draft and 📎 plan");
    expect(plan.files).toHaveLength(1);
    plan.cleanup();
  });
});

describe("send_message", () => {
  it("to a group: the name only", async () => {
    const { channel, files, sends } = await imsg();
    expect(await directSend(channel).sendToSession(`imessage:${GROUP_GUID}`, "For you all: [The plan](shelf://plan.html)", "dm:shuai")).toEqual({ ok: true });
    expect(files()).toEqual([]);
    expect(sends()).toEqual([expect.objectContaining({ text: "For you all: The plan" })]);
    await channel.stop();
  });

  it("to the owner, attaching the file by MEDIA: and linking it: the file goes once", async () => {
    const { channel, files } = await imsg();
    await directSend(channel).sendToSession(`imessage:${DM_GUID}`, `[The plan](shelf://plan.html)\nMEDIA:${PLAN}`, "dm:shuai");
    expect(files()).toEqual([PLAN]);
    await channel.stop();
  });
});

describe("Telegram", () => {
  async function telegram() {
    const { TelegramChannel } = await import("../src/channels/telegram.js");
    const channel = new TelegramChannel("000000:test-token", { shelfLinks: shelfLinksOn("telegram") });
    const api = (channel as unknown as { bot: { api: Record<string, unknown> } }).bot.api;
    const sendMessage = vi.fn(async (_chat: string, text: string) => ({ message_id: 1, text }));
    const sendDocument = vi.fn(async () => ({ message_id: 2 }));
    const sendPhoto = vi.fn(async () => ({ message_id: 3 }));
    Object.assign(api, { sendMessage, sendDocument, sendPhoto });
    return { channel, sendMessage, sendDocument, sendPhoto };
  }

  it("in the owner's chat: the words, then the file as a document", async () => {
    const { channel, sendMessage, sendDocument } = await telegram();
    await channel.send({ chatId: "42", text: "[The plan](shelf://plan.html)" });
    expect(sendMessage.mock.calls.map((c) => c[1])).toEqual(["📎 The plan"]);
    expect(sendDocument).toHaveBeenCalledTimes(1);
    expect(copies()).toEqual([]);
  });

  it.each([["a group", "-1001"], ["a guest's private chat", "77"]])("in %s: the name only", async (_what, chatId) => {
    const { channel, sendMessage, sendDocument } = await telegram();
    await channel.send({ chatId, text: "[The plan](shelf://plan.html)" });
    expect(sendMessage.mock.calls.map((c) => c[1])).toEqual(["The plan"]);
    expect(sendDocument).not.toHaveBeenCalled();
  });

  it("a picture whose caption links the same file: no second copy", async () => {
    const { channel, sendDocument, sendPhoto } = await telegram();
    await channel.send({ chatId: "42", photo: PLAN, text: "[The plan](shelf://plan.html)" } satisfies OutgoingMessage);
    expect(sendPhoto).toHaveBeenCalledTimes(1);
    expect(sendDocument).not.toHaveBeenCalled();
  });

  it("a file that fails to send does not fail the message", async () => {
    const { channel, sendDocument } = await telegram();
    sendDocument.mockRejectedValueOnce(new Error("too big"));
    await expect(channel.send({ chatId: "42", text: "[The plan](shelf://plan.html)" })).resolves.toEqual({ messageIds: ["1"] });
    expect(copies()).toEqual([]);
  });
});

describe("sweepShelfCopies", () => {
  const HOUR = 60 * 60 * 1000;
  const now = Date.now();
  const old = new Date(now - 2 * HOUR);

  it("removes entries over an hour old, keeps newer ones, and never follows a link", () => {
    const dir = join(ws, "sweep");
    const target = join(ws, "sweep-target");
    mkdirSync(join(dir, "stale"), { recursive: true });
    mkdirSync(join(dir, "fresh"), { recursive: true });
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "keep.md"), "keep");
    writeFileSync(join(dir, "stale", "a.md"), "a");
    symlinkSync(target, join(dir, "link"));
    utimesSync(join(dir, "stale"), old, old);
    lutimesSync(join(dir, "link"), old, old);
    sweepShelfCopies(dir, now);
    expect(readdirSync(dir)).toEqual(["fresh"]);
    expect(readFileSync(join(target, "keep.md"), "utf8")).toBe("keep");
  });

  it("leaves a copy folder that is itself a link alone, and a missing one is fine", () => {
    const real = join(ws, "sweep-real");
    mkdirSync(join(real, "stale"), { recursive: true });
    utimesSync(join(real, "stale"), old, old);
    symlinkSync(real, join(ws, "sweep-link"));
    sweepShelfCopies(join(ws, "sweep-link"), now);
    expect(readdirSync(real)).toEqual(["stale"]);
    expect(() => sweepShelfCopies(join(ws, "no-such-dir"), now)).not.toThrow();
  });
});
