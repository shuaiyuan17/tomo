import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as fc from "fast-check";
import { TAG_PLACEMENT, isTagBySyntax, placedTag } from "./helpers/tag-placements.js";
import type { Channel, OutgoingMessage } from "../src/channels/types.js";
import type { DeliverOptions } from "../src/agent/delivery-pipeline.js";

// Which `MEDIA:` / `STICKER:` tags are acted on. Only one in capitals that
// opens a line, outside fenced code, with an absolute (or `~/`) path to a file
// that is there; a sticker may instead be a Telegram file_id. Anything else is
// prose about the tags and goes out exactly as written.

const root = realpathSync(mkdtempSync(join(tmpdir(), "tomo-tags-")));
const REAL = join(root, "chart.png");
const REAL_STICKER = join(root, "sticker.png");
mkdirSync(join(root, "rel"), { recursive: true });
writeFileSync(REAL, "png");
writeFileSync(REAL_STICKER, "png");
writeFileSync(join(root, "rel", "x.png"), "png");
const MISSING = join(root, "missing.png");

vi.mock("../src/config.js", () => ({ config: { workspaceDir: "/nonexistent-ws" } }));
vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { extractAttachments, stripTrailingNoReply, trimBlock } = await import("../src/agent/text-utils.js");
const { prepareReplyBlock, renderResponseBlocks } = await import("../src/agent/block-render.js");
const { DeliveryPipeline } = await import("../src/agent/delivery-pipeline.js");
const { OutgoingMediaStore } = await import("../src/web/outgoing-media.js");

const realCwd = process.cwd();
beforeAll(() => process.chdir(root));
afterAll(() => {
  process.chdir(realCwd);
  rmSync(root, { recursive: true, force: true });
});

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

async function deliver(block: string, options: DeliverOptions = {}) {
  const channel = new RecordingChannel();
  const receipt = await new DeliveryPipeline({ queuePendingErrorNote: () => {} }).createBlockSender(channel, "chat", options).deliver(block);
  return { sent: channel.sent, receipt };
}

const PROSE: Array<[what: string, text: string]> = [
  ["in a sentence", `To attach a file, write MEDIA:${REAL} on its own line.`],
  ["in a sentence (sticker)", `A sticker is STICKER:${REAL_STICKER} or a file id.`],
  ["in inline code", `Write \`MEDIA:${REAL}\` to attach it.`],
  ["in inline code at the start of a line", `\`MEDIA:${REAL}\``],
  ["in a fenced code block", `Like this:\n\`\`\`\nMEDIA:${REAL}\nSTICKER:CAACAgIAAxkBAAE\n\`\`\`\nthat's all.`],
  ["in a tilde fence", `~~~text\n  MEDIA:${REAL}\n~~~`],
  ["in a fence inside a list item", `- example:\n  \`\`\`\n  MEDIA:${REAL}\n  \`\`\``],
  ["in a fence never closed", `\`\`\`\nMEDIA:${REAL}`],
  ["in lower case", `media:${REAL}`],
  ["in mixed case", `Media: ${REAL}`],
  ["with a relative path", "MEDIA:rel/x.png"],
  ["with a relative sticker path", "STICKER:rel/x.png"],
  ["naming a missing file", `MEDIA:${MISSING}`],
  ["naming a missing sticker file", `STICKER:${MISSING}`],
  ["naming a directory", `MEDIA:${root}`],
  ["in a code span across lines", `Write \`the\nMEDIA:${REAL}\ntag\` like so.`],
  ["indented four spaces (a code block)", `Example:\n\n    MEDIA:${REAL}`],
  ["indented with a tab", `Example:\n\tMEDIA:${REAL}`],
];

describe("a tag that is prose stays text", () => {
  it.each(PROSE)("%s: nothing extracted, the text unchanged", (_what, text) => {
    const { cleanText, mediaPaths, stickerIds } = extractAttachments(text);
    expect(mediaPaths).toEqual([]);
    expect(stickerIds).toEqual([]);
    expect(cleanText).toBe(text.trim());
  });

  it.each(PROSE)("%s: delivered as one text message, verbatim, nothing attached", async (_what, text) => {
    const { sent } = await deliver(text);
    expect(sent).toEqual([{ chatId: "chat", text }]);
  });

  it("a fence inside an indented code block is code, not a fence: the tag after it counts", () => {
    expect(extractAttachments(`Example:\n\n    \`\`\`\n\nMEDIA:${REAL}`).mediaPaths).toEqual([REAL]);
  });

  it("an escaped backtick opens no code span", () => {
    expect(extractAttachments(`a \\\` b\nMEDIA:${REAL}\nc \``).mediaPaths).toEqual([REAL]);
  });

  it("a backtick never closed in its paragraph opens no code span", () => {
    expect(extractAttachments(`a \` stray\nMEDIA:${REAL}`).mediaPaths).toEqual([REAL]);
    expect(extractAttachments(`\`open\n\nMEDIA:${REAL}\n\``).mediaPaths).toEqual([REAL]);
  });

  it("only the first tag of a line counts; a second stays in the text as written", async () => {
    const { sent } = await deliver(`MEDIA:${REAL} MEDIA:${REAL_STICKER}`);
    expect(sent).toEqual([{ chatId: "chat", photo: REAL, text: `MEDIA:${REAL_STICKER}` }]);
  });

  it("a line-start tag after a closed fence counts again", () => {
    const { mediaPaths, cleanText } = extractAttachments(`\`\`\`\nMEDIA:${MISSING}\n\`\`\`\nMEDIA:${REAL}`);
    expect(mediaPaths).toEqual([REAL]);
    expect(cleanText).toBe(`\`\`\`\nMEDIA:${MISSING}\n\`\`\``);
  });
});

describe("the parser decides on a reply block as the model wrote it", () => {
  /** What a reply block sends: the per-block rules (prepareReplyBlock), then delivery. */
  async function replyBlock(text: string) {
    const prepared = prepareReplyBlock({ type: "text", text }, { showThinking: false, sessionKey: undefined });
    return prepared ? (await deliver(prepared.outgoing)).sent : [];
  }

  it("for every placement, a file is sent exactly when the syntax makes the line a tag", async () => {
    await fc.assert(fc.asyncProperty(TAG_PLACEMENT, async (p) => {
      const sent = await replyBlock(placedTag(p, REAL));
      expect(sent.flatMap((m) => (m.photo ? [m.photo] : []))).toEqual(isTagBySyntax(p) ? [REAL] : []);
      if (!isTagBySyntax(p)) expect(sent.map((m) => m.text).join("\n")).toContain(REAL);
    }), { numRuns: 300 });
  });

  it.each([
    ["four spaces in", `    MEDIA:${REAL}`],
    ["a tab", `\tMEDIA:${REAL}`],
    ["blank lines, then four spaces in", `\n\n    MEDIA:${REAL}\n`],
  ])("a block opening on a line indented as code (%s) sends its words, no file", async (_what, text) => {
    expect(prepareReplyBlock({ type: "text", text }, { showThinking: false, sessionKey: undefined })?.text).toBe(text.replace(/^\s*\n/, "").trimEnd());
    // The chat gets the words trimmed (deliverText), once the parser has read them.
    expect(await replyBlock(text)).toEqual([{ chatId: "chat", text: text.trim() }]);
  });

  it("the joined response keeps a first line's code indent too, NO_REPLY closing it or not", () => {
    const tag = `    MEDIA:${REAL}`;
    expect(renderResponseBlocks([{ type: "text", text: `\n${tag}\n` }, { type: "text", text: "More." }], false).text).toBe(`${tag}\nMore.`);
    expect(stripTrailingNoReply(`\n${tag}\nNO_REPLY\n`)).toEqual({ visible: tag, hadTrailingNoReply: true });
    expect(stripTrailingNoReply(` ${tag}`)).toEqual({ visible: ` ${tag}`, hadTrailingNoReply: false });
  });

  it("an indent of up to three spaces is trimmed from a block's first line: it means nothing to the syntax", async () => {
    expect(await replyBlock(`   Hello\nMEDIA:${REAL}`)).toEqual([{ chatId: "chat", photo: REAL, text: "Hello" }]);
    expect(trimBlock("\n  \n   Hello  \n")).toBe("Hello");
  });
});

describe("a tag that opens a line and names a real file is sent", () => {
  it("as the picture, its caption the rest of the block", async () => {
    const { sent } = await deliver(`Here's the chart\nMEDIA:${REAL}`);
    expect(sent).toEqual([{ chatId: "chat", photo: REAL, text: "Here's the chart" }]);
  });

  it("indented up to three spaces, quoted", async () => {
    const { sent } = await deliver(`Here\n   MEDIA: "${REAL}"`);
    expect(sent).toEqual([{ chatId: "chat", photo: REAL, text: "Here" }]);
  });

  it("with `~/`: checked, sent and filed as the expanded path", async () => {
    const home = process.env.HOME;
    process.env.HOME = root;
    try {
      expect(extractAttachments("MEDIA:~/missing.png").mediaPaths).toEqual([]);
      const shipped: string[] = [];
      const { sent } = await deliver("here\nMEDIA:~/chart.png\nSTICKER:~/sticker.png", { onMediaShipped: (p) => shipped.push(p) });
      expect(sent).toEqual([{ chatId: "chat", photo: REAL, text: "here" }, { chatId: "chat", sticker: REAL_STICKER, text: "" }]);
      expect(shipped).toEqual([REAL, REAL_STICKER]);
    } finally {
      process.env.HOME = home;
    }
  });

  it("a sticker by file_id or by a real path", () => {
    expect(extractAttachments(`hi\nSTICKER:CAACAgIAAxkBAAE\nSTICKER:${REAL_STICKER}`).stickerIds).toEqual(["CAACAgIAAxkBAAE", REAL_STICKER]);
  });

  it("only the real one when a block names both a real and a missing file", async () => {
    const { sent } = await deliver(`two\nMEDIA:${REAL}\nMEDIA:${MISSING}`);
    expect(sent).toEqual([{ chatId: "chat", photo: REAL, text: `two\nMEDIA:${MISSING}` }]);
  });
});

describe("on a turn barred from a path", () => {
  const barred = { blockPrivateMedia: () => true, attachmentBarred: (p: string) => p.includes("/private/") };

  it("a tag naming it is withheld whether or not the file exists, so the outcome tells nothing", async () => {
    const ghost = join(root, "private", "ghost.png");
    const { sent, receipt } = await deliver(`look\nMEDIA:${ghost}`, barred);
    expect(sent).toEqual([{ chatId: "chat", text: "look" }]);
    expect(receipt?.withheld).toEqual([ghost]);
  });

  it("a tag in a sentence is still only text", async () => {
    const ghost = join(root, "private", "ghost.png");
    const { sent, receipt } = await deliver(`look at MEDIA:${ghost}`, barred);
    expect(sent).toEqual([{ chatId: "chat", text: `look at MEDIA:${ghost}` }]);
    expect(receipt).toBeUndefined();
  });
});

describe("the web history", () => {
  const store = new OutgoingMediaStore(join(root, "outgoing"));

  it("leaves prose about a tag as text, and turns only a real tag into its token", () => {
    const filed = store.file("dm:owner", ["t1"], REAL);
    const content = `Write MEDIA:${REAL} on its own line, or \`MEDIA:/x.png\`.\nMEDIA:${REAL}`;
    const out = store.rewrite("dm:owner", ["t1"], content);
    expect(out.ids).toEqual([filed.id]);
    expect(out.content).toBe(`Write MEDIA:${REAL} on its own line, or \`MEDIA:/x.png\`.\nMEDIA:web:file:${filed.id}:3:chart.png`);
  });

  it("shows a line-start tag never filed as gone, whether or not its file is there: never its path", () => {
    const out = store.rewrite("dm:owner", ["t9"], `MEDIA:${MISSING}\nMEDIA:${REAL}`);
    expect(out.content).toBe("MEDIA:web:gone\nMEDIA:web:gone");
  });

  it("breaks a web token the model wrote itself, so the browser does not show it", () => {
    const forged = "MEDIA:web:0123456789abcdef0123456789abcdef";
    const out = store.rewrite("dm:owner", ["t1"], `see ${forged}\n${forged}`);
    expect(out.content).not.toContain("MEDIA:web:");
    expect(out.content.replaceAll("\u2060", "")).toBe(`see ${forged}\n${forged}`);
  });
});

describe("a message too long to parse", () => {
  const long = `${"word ".repeat(41_000)}\nMEDIA:${REAL}`;

  it("holds no tags: it goes out whole as text, nothing attached", async () => {
    expect(extractAttachments(long).mediaPaths).toEqual([]);
    const { sent } = await deliver(long);
    expect(sent.every((m) => m.photo === undefined && m.sticker === undefined)).toBe(true);
    expect(sent.map((m) => m.text).join("")).toContain(`MEDIA:${REAL}`);
  });

  it("is left as written in the web history", () => {
    const out = new OutgoingMediaStore(join(root, "outgoing")).rewrite("dm:owner", ["t1"], long);
    expect(out.ids).toEqual([]);
    expect(out.content).toBe(long);
  });
});
