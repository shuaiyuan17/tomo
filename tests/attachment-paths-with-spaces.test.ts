import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as fc from "fast-check";
import type { AttachableCheck } from "../src/agent/text-utils.js";
import type { Channel, OutgoingMessage } from "../src/channels/types.js";
import { replyTargetFromRawSessionKey } from "../src/sessions/keys.js";

// `MEDIA:/dir/1 a name.png`, unquoted. The whole rest of the line is the path
// when a file is there; else the path ends at the first space. The sender
// settles it with the disk, and what is sent and recorded says it in quotes, so
// a reader without the file agrees. And whichever way it is read, the path the
// privacy check sees is the path that is opened.

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "tomo-spaces-")));
const MEMORY = join(ROOT, "memory");
const PRIVATE = join(MEMORY, "private");
const PICS = join(ROOT, "pics");
mkdirSync(PRIVATE, { recursive: true });
mkdirSync(PICS, { recursive: true });

vi.mock("../src/config.js", () => ({ config: { workspaceDir: ROOT } }));
vi.mock("../src/workspace/index.js", () => ({ MEMORY_DIR: MEMORY, PRIVATE_MEMORY_DIR: PRIVATE, HOME_SCENE_DIR: "/nonexistent-ws/home", PRIVATE_MEMORY_SUBDIR: "private" }));
vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { extractAttachments, findAttachmentTags, isExistingFile, quoteBareTags, tagShapedValues, UNSEEN } = await import("../src/agent/text-utils.js");
const { DeliveryPipeline, attachableIn, deliveredEntry } = await import("../src/agent/delivery-pipeline.js");
const { ProactiveSendService } = await import("../src/agent/proactive-send.js");
const { isPrivateAttachmentPath } = await import("../src/agent/private-memory-guard.js");
const { isPrivateMemoryAccess, SEND_MESSAGE_TOOL } = await import("../src/agent/private-memory-access.js");
const { OutgoingMediaStore } = await import("../src/web/outgoing-media.js");
const { formatMirrorNote } = await import("../src/agent/subsessions/prompt.js");

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
const file = (path: string): string => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, "png"); return path; };
const media = (text: string, attachable: AttachableCheck = isExistingFile) => { const { cleanText, mediaPaths } = extractAttachments(text, attachable); return { cleanText, mediaPaths }; };

const NAMES: Array<[string, string]> = [
  ["Chinese, after a number", "1 带空格的名字.png"],
  ["several spaces, some doubled", "a  long   name here.png"],
  ["brackets", "chart (final) [v2].png"],
  ["double quotes", 'the "big" one.png'],
  ["a quote and no space", 'half"quoted.png'],
  ["the narrow no-break space of a macOS screenshot", "Screenshot 2026-11-01 at 9.41.00\u202fAM.png"],
  ["no extension", "read me first"],
  ["a dot in its first word", "v2.b final.png"],
  ["a backslash before a quote", 'odd \\"name.png'],
];

class RecordingChannel implements Channel {
  readonly name = "telegram";
  readonly sent: OutgoingMessage[] = [];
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
const opened = (channel: RecordingChannel) => channel.sent.flatMap((m) => [m.photo, m.sticker].filter((p) => p !== undefined));

/** One reply block as a turn sends it: quoted, sent, recorded. */
async function reply(text: string, barred = false) {
  const channel = new RecordingChannel();
  const bar = { blockPrivateMedia: () => barred, attachmentBarred: isPrivateAttachmentPath };
  const block = quoteBareTags(text, attachableIn(bar));
  const receipt = await new DeliveryPipeline({ queuePendingErrorNote: () => {} }).createBlockSender(channel, "chat", bar).deliver(block);
  return { channel, receipt, entry: deliveredEntry(block, receipt) };
}

/** `send_message` direct from `caller`. */
async function direct(text: string, caller: string) {
  const channel = new RecordingChannel();
  const transcript: string[] = [];
  const service = new ProactiveSendService({
    getChannel: (name: string) => (name === channel.name ? channel : undefined),
    isPrivateMemoryBarred: (key: string) => key !== "dm:owner",
    isAttachmentBarred: (_key: string, path: string) => isPrivateAttachmentPath(path),
    getSummonedIdentity: () => undefined,
    isAllowedChat: () => true,
    dmReplyTarget: () => undefined,
    sessionReplyTarget: (key: string) => replyTargetFromRawSessionKey(key),
    appendAssistantTranscript: (_k: string, content: string) => { transcript.push(content); },
    setChatTitle: () => {},
    listActiveEntries: () => [],
    queuePendingNote: () => {},
    originAudience: () => undefined,
    runDelegateTurn: async () => true,
  } as unknown as ConstructorParameters<typeof ProactiveSendService>[0]);
  return { result: await service.sendToSession("telegram:-100270", text, caller), channel, transcript };
}

describe("an unquoted path with spaces that names a file", () => {
  it.each(NAMES)("%s: is the whole line, and reads the same from the record once the file is gone", async (_what, name) => {
    const path = file(join(PICS, "names", name));
    const text = `前面\nMEDIA:${path}\nafter`;
    expect(media(text)).toEqual({ cleanText: "前面\nafter", mediaPaths: [path] });
    const { channel, entry } = await reply(text);
    expect(channel.sent).toEqual([{ chatId: "chat", photo: path, text: "前面\nafter" }]);
    rmSync(path);
    expect(media(entry, UNSEEN)).toEqual({ cleanText: "前面\nafter", mediaPaths: [path] });
  });

  it("a sticker by path, a `~/` path, an indented tag and trailing blanks", () => {
    const path = file(join(PICS, "my sticker.png"));
    expect(extractAttachments(`STICKER:${path}`).stickerIds).toEqual([path]);
    expect(media(`   MEDIA: ${path}  \t`).mediaPaths).toEqual([path]);
    const home = process.env.HOME;
    process.env.HOME = ROOT;
    try {
      expect(homedir()).toBe(ROOT);
      const quoted = quoteBareTags("MEDIA:~/pics/my sticker.png", isExistingFile);
      expect(quoted).toBe('MEDIA:"~/pics/my sticker.png"');
      expect(media(quoted, UNSEEN).mediaPaths).toEqual([path]);
    } finally { process.env.HOME = home; }
  });

  it("wins over a file named by its first word, which is taken when the whole line is none", async () => {
    const first = file(join(PICS, "prefix", "1"));
    const whole = file(join(PICS, "prefix", "1 two.png"));
    expect(media(`MEDIA:${whole}`).mediaPaths).toEqual([whole]);
    rmSync(whole);
    expect(media(`MEDIA:${whole}`)).toEqual({ cleanText: "two.png", mediaPaths: [first] });
    // The record says which: a reader without the files takes the same one.
    const { channel, entry } = await reply(`MEDIA:${whole}`);
    expect(opened(channel)).toEqual([first]);
    expect(media(entry, UNSEEN)).toEqual({ cleanText: "two.png", mediaPaths: [first] });
  });
});

describe("what was a tag before is the same tag", () => {
  const a = file(join(PICS, "a.png"));

  it.each([
    ["words after it", `MEDIA:${a} 后面跟说明`, "后面跟说明"],
    ["words that name another file", `MEDIA:${a} see b.png`, "see b.png"],
    ["a second tag after it", `MEDIA:${a} MEDIA:${a}`, `MEDIA:${a}`],
    ["quoted, with words after it", `MEDIA:"${a}" the look`, "the look"],
  ])("%s", async (_what, text, words) => {
    expect(media(text)).toEqual({ cleanText: words, mediaPaths: [a] });
    expect(media(text, UNSEEN)).toEqual({ cleanText: words, mediaPaths: [a] });
    expect((await reply(text)).entry).toBe(text);
  });

  it("in code it is words, and is not quoted", async () => {
    const path = file(join(PICS, "in code.png"));
    for (const text of [`\`\`\`\nMEDIA:${path}\n\`\`\``, `Code:\n\n    MEDIA:${path}`, `see MEDIA:${path}`]) {
      const { channel, entry } = await reply(text);
      expect(channel.sent).toEqual([{ chatId: "chat", text }]);
      expect(entry).toBe(text);
    }
  });

  it("naming no file, the line goes out whole, as words", async () => {
    const text = `MEDIA:${join(PICS, "not there.png")}`;
    const { channel, entry } = await reply(`look\n${text}`);
    expect(channel.sent).toEqual([{ chatId: "chat", text: `look\n${text}` }]);
    expect(entry).toBe(`look\n${text}`);
  });
});

describe("the web history, which does not look for the file", () => {
  const dir = join(ROOT, "outgoing");
  const rewrite = (turn: string, text: string) => new OutgoingMediaStore(dir).rewrite("dm:owner", [turn], text).content;

  it("a record from before paths were quoted: one attachment, and nothing of the path left over", () => {
    expect(rewrite("old", `Three:\nMEDIA:${PICS}/1 带空格的名字.png\nMEDIA:${PICS}/2 b.PNG\nend`)).toBe("Three:\nMEDIA:web:gone\nMEDIA:web:gone\nend");
  });

  it.each(["chart 说明见 README.md", "chart 说明见README.md", "chart see b.png", "a.png b.png", "v2.b final.png", "notes from May"])("an old record that is not plainly one path keeps its words: %s", (line) => {
    const [, ...words] = line.split(" ");
    expect(rewrite("old", `MEDIA:/x/${line}`)).toBe(`MEDIA:web:gone ${words.join(" ")}`);
  });

  it("an old record whose first word was filed keeps its picture and its words", () => {
    const first = file(join(PICS, "filed"));
    const { id } = new OutgoingMediaStore(dir).file("dm:owner", ["t"], first);
    expect(rewrite("t", `MEDIA:${first} see b.png`)).toMatch(new RegExp(`^MEDIA:web:file:${id}:3:filed see b\\.png$`));
  });

  it("the task mirror masks the whole of it", () => {
    const note = formatMirrorNote([{ record: { id: "s1", title: "T", status: "active" } as never, entries: [{ at: 1, from: "task", kind: "reply", text: `Done.\nMEDIA:${PICS}/1 带空格名字.png` } as never] }]);
    expect(note).toContain("[attachment]");
    expect(note).not.toContain("名字.png");
    expect(note).not.toContain(PICS);
  });
});

describe("the path judged is the path opened", () => {
  const secret = file(join(PRIVATE, "my diary.png"));
  const missing = join(PRIVATE, "no such diary.png");
  const link = join(MEMORY, "a public name.png");
  symlinkSync(secret, link);
  // Public up to the first space, private as a whole.
  const spaced = file(join(PRIVATE, "in a", "b.png"));
  const detour = join(MEMORY, "way in");
  symlinkSync(dirname(spaced), detour);
  const decoy = file(join(MEMORY, "way"));
  const viaDecoy = join(detour, "b.png");
  const PRIVATE_ONES = [secret, missing, link];
  beforeEach(() => vi.clearAllMocks());

  it.each(PRIVATE_ONES)("a barred turn's reply: withheld whole, there or not (%s)", async (path) => {
    for (const tag of ["MEDIA", "STICKER"]) {
      const { channel, receipt, entry } = await reply(`look\n${tag}:${path}`, true);
      expect(channel.sent).toEqual([{ chatId: "chat", text: "look" }]);
      expect(receipt?.withheld).toEqual([path]);
      expect(extractAttachments(entry.replaceAll("[delivery failed] ", ""), UNSEEN).cleanText).toBe("look");
    }
  });

  it.each(PRIVATE_ONES)("a group's send_message: refused by the tool gate and by the send itself (%s)", async (path) => {
    for (const text of [`look\nMEDIA:${path}`, `look\nSTICKER:${path}`, `look\nMEDIA:"${path}"`]) {
      expect(isPrivateMemoryAccess(SEND_MESSAGE_TOOL, { target: "x", message: text }, { cwd: ROOT, memoryDir: MEMORY, privateDir: PRIVATE })).toBe(true);
      const { result, channel, transcript } = await direct(text, "telegram:-100270");
      expect(result.ok).toBe(false);
      expect(channel.sent).toEqual([]);
      expect(transcript).toEqual([]);
    }
  });

  it("a readable file at the first word is all that goes out for a private path, and the tool gate refuses it", async () => {
    expect([isPrivateAttachmentPath(decoy), isPrivateAttachmentPath(viaDecoy)]).toEqual([false, true]);
    expect(opened((await reply(`MEDIA:${viaDecoy}`, true)).channel)).toEqual([decoy]);
    expect(opened((await direct(`MEDIA:${viaDecoy}`, "telegram:-100270")).channel)).toEqual([decoy]);
    expect(isPrivateMemoryAccess(SEND_MESSAGE_TOOL, { target: "x", message: `MEDIA:${viaDecoy}` }, { cwd: ROOT, memoryDir: MEMORY, privateDir: PRIVATE })).toBe(true);
    rmSync(decoy);
    const { channel, receipt } = await reply(`MEDIA:${viaDecoy}`, true);
    expect([opened(channel), receipt?.withheld]).toEqual([[], [viaDecoy]]);
  });

  it("words after a private path on its line still go out, there or not", async () => {
    for (const path of [file(join(PRIVATE, "plain.png")), join(PRIVATE, "none.png")]) {
      const { channel, receipt } = await reply(`MEDIA:${path} the look`, true);
      expect(channel.sent).toEqual([{ chatId: "chat", text: "the look" }]);
      expect(receipt?.withheld).toEqual([path]);
    }
  });

  it("a public file with spaces still goes to a group, and the owner may still send a private one", async () => {
    const pub = file(join(MEMORY, "the cat.png"));
    expect(opened((await reply(`MEDIA:${pub}`, true)).channel)).toEqual([pub]);
    const sent = await direct(`hi\nMEDIA:${pub}`, "telegram:-100270");
    expect(opened(sent.channel)).toEqual([pub]);
    expect(sent.transcript).toEqual([`[proactive] hi\nMEDIA:"${pub}"`]);
    expect(opened((await direct(`hi\nMEDIA:${secret}`, "dm:owner")).channel)).toEqual([secret]);
  });

  // Any text, and any answer the disk or the bar may give for a path.
  const LINE = fc.tuple(
    fc.constantFrom("", " ", "   ", "    ", "x ", "> "),
    fc.constantFrom("MEDIA:", "STICKER:", "MEDIA: ", "media:", "MEDIA:MEDIA:"),
    fc.array(fc.constantFrom("/", "~/", "a", "b.png", " ", "  ", '"', '\\"', "\\", "(", "名", "\u202f", "\t", "\r", "MEDIA:", "STICKER:/s", "."), { maxLength: 9 }).map((parts) => parts.join("")),
  ).map((parts) => parts.join(""));
  const TEXT = fc.array(fc.oneof(LINE, LINE, fc.constantFrom("", "```", "words", "`")), { maxLength: 5 }).map((lines) => lines.join("\n"));
  const DISK = fc.func(fc.constantFrom<ReturnType<AttachableCheck>>(true, false, "unseen", "barred"));
  const expand = (p: string) => (p.startsWith("~/") ? join(homedir(), "/") + p.slice(2) : p);

  it("tagShapedValues holds every value findAttachmentTags can give", async () => {
    await fc.assert(fc.property(TEXT, DISK, (text, disk) => {
      const guarded = tagShapedValues(text).map(expand);
      for (const tag of findAttachmentTags(text, disk)) expect(guarded).toContain(tag.value);
      const quoted = quoteBareTags(text, disk);
      for (const tag of findAttachmentTags(quoted, UNSEEN)) if (tag.text.includes('"')) expect(guarded).toContain(tag.value);
    }), { numRuns: 5000 });
  });

  it("what the sender took for attachments is what a reader of its text takes, whatever became of the files", async () => {
    await fc.assert(fc.property(TEXT.filter((t) => !t.includes("\\")), DISK, (text, disk) => {
      const sent = findAttachmentTags(text, disk).map((t) => `${t.kind} ${t.value}`);
      const read = findAttachmentTags(quoteBareTags(text, disk), UNSEEN).map((t) => `${t.kind} ${t.value}`);
      // The reader may take more: a tag that named no file is one to it. In order, none of the sender's is missing.
      let at = 0;
      for (const value of read) if (value === sent[at]) at++;
      expect(sent.slice(at)).toEqual([]);
    }), { numRuns: 5000 });
  });
});
