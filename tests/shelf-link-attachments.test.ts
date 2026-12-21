// A Shelf link (`[name](shelf://path)`) renders as a card on the web only. On
// iMessage and Telegram the link becomes words, and in the owner's private
// chat the file goes along after the text. Only the wire copy changes.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { DeliveryPipeline, deliveredEntry } from "../src/agent/delivery-pipeline.js";
import { planShelfLinks, type ShelfLinkOptions } from "../src/channels/shelf-links.js";
import { MAX_SHELF_FILE_BYTES } from "../src/shelf/files.js";
import { CAPS_ALL, DM_GUID, GROUP_GUID, makeChannel } from "./helpers/fake-imsg.js";

const ws = realpathSync(mkdtempSync(join(tmpdir(), "tomo-shelf-links-")));
const shelf = join(ws, "shelf");
mkdirSync(join(shelf, "Reports"), { recursive: true });
writeFileSync(join(shelf, "plan.html"), "<title>Plan</title>");
writeFileSync(join(shelf, "Reports", "q3 notes.md"), "# Q3");
writeFileSync(join(ws, "outside.md"), "not on the shelf");
symlinkSync(join(ws, "outside.md"), join(shelf, "link.md"));
const PLAN = join(shelf, "plan.html");
const NOTES = join(shelf, "Reports", "q3 notes.md");

afterAll(() => rmSync(ws, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());

const owner = (text: string) => planShelfLinks(text, { workspaceDir: ws, attach: true });

describe("planShelfLinks", () => {
  it("turns a link into words and the file to send", () => {
    expect(owner("Here: [The plan](shelf://plan.html) — have a look")).toEqual({
      text: "Here: 📎 The plan — have a look",
      files: [{ path: PLAN, name: "plan.html" }],
    });
  });

  it("sends a file linked twice once, in order of first mention", () => {
    const plan = owner("[A](shelf://plan.html), [notes](shelf://Reports/q3%20notes.md) and [A again](shelf://plan.html)");
    expect(plan?.text).toBe("📎 A, 📎 notes and 📎 A again");
    expect(plan?.files.map((f) => f.path)).toEqual([PLAN, NOTES]);
  });

  it("names a file the link gives no words for", () => {
    expect(owner("[](shelf://plan.html)")?.text).toBe("📎 plan.html");
  });

  it.each([
    ["missing", "shelf://gone.pdf", "gone.pdf"],
    ["climbing out", "shelf://../outside.md", "outside.md"],
    ["encoded climb", "shelf://%2E%2E/outside.md", "outside.md"],
    ["absolute", "shelf:///etc/hosts", "hosts"],
    ["too deep", "shelf://Reports/x/y.md", "y.md"],
    ["a link out of the shelf", "shelf://link.md", "link.md"],
  ])("leaves only the words for a path that is not a Shelf file (%s)", (_what, href, name) => {
    expect(owner(`see [${name}](${href})`)).toEqual({ text: `see ${name}`, files: [] });
  });

  it("refuses a file over the Shelf's size limit", () => {
    const big = join(shelf, "big.bin");
    writeFileSync(big, Buffer.alloc(MAX_SHELF_FILE_BYTES + 1));
    try {
      expect(owner("[big](shelf://big.bin)")).toEqual({ text: "big", files: [] });
    } finally {
      rmSync(big);
    }
  });

  it("gives a chat that is not the owner's only the words", () => {
    expect(planShelfLinks("[The plan](shelf://plan.html)", { workspaceDir: ws, attach: false })).toEqual({ text: "The plan", files: [] });
  });

  it("leaves links in code as written", () => {
    const text = "Write `[x](shelf://plan.html)` like this:\n```\n[x](shelf://plan.html)\n```";
    expect(owner(text)).toBeUndefined();
  });

  it("is undefined for text with no Shelf link", () => {
    expect(owner("plain [link](https://example.com)")).toBeUndefined();
  });
});

const shelfLinks = (ownerChats: string[]): ShelfLinkOptions => ({ workspaceDir: ws, isOwnerChat: (chatId) => ownerChats.includes(chatId) });
const SENDS = ["send", "send.rich", "send.attachment", "send.multipart"];

async function imsg() {
  const made = makeChannel({ caps: CAPS_ALL, config: { shelfLinks: shelfLinks([DM_GUID]) } });
  await made.channel.start();
  return { ...made, sends: () => made.requests().filter((r) => SENDS.includes(r.method)).map((r) => r.params) };
}

describe("iMessage", () => {
  it("in the owner's chat: the words, then the file as an attachment", async () => {
    const { channel, sends } = await imsg();
    await channel.send({ chatId: DM_GUID, text: "Done: [The plan](shelf://plan.html)" });
    expect(sends()).toEqual([
      expect.objectContaining({ text: "Done: 📎 The plan" }),
      expect.objectContaining({ file: PLAN }),
    ]);
    await channel.stop();
  });

  it("in a group: the name only, no file", async () => {
    const { channel, sends } = await imsg();
    await channel.send({ chatId: GROUP_GUID, text: "Done: [The plan](shelf://plan.html)" });
    expect(sends()).toEqual([expect.objectContaining({ text: "Done: The plan" })]);
    await channel.stop();
  });

  it("a path out of the shelf: the words, no file", async () => {
    const { channel, sends } = await imsg();
    await channel.send({ chatId: DM_GUID, text: "[secret](shelf://../outside.md)" });
    expect(sends()).toEqual([expect.objectContaining({ text: "secret" })]);
    await channel.stop();
  });

  it("a grouped send: the text part rewritten, the file after the group", async () => {
    const caps = { ...CAPS_ALL, rpcMethods: new Set([...CAPS_ALL.rpcMethods, "send.multipart"]), selectors: { ...CAPS_ALL.selectors, sendMultipart: true } };
    const made = makeChannel({ caps, config: { shelfLinks: shelfLinks([DM_GUID]) } });
    await made.channel.start();
    await made.channel.sendGroup({ chatId: DM_GUID, parts: [{ text: "see [notes](shelf://Reports/q3%20notes.md)" }, { file: PLAN }] });
    const sends = made.requests().filter((r) => SENDS.includes(r.method));
    expect(sends.map((r) => r.method)).toEqual(["send.multipart", "send"]);
    expect(sends[0]!.params.parts).toEqual([{ text: "see 📎 notes" }, { file: PLAN }]);
    expect(sends[1]!.params).toEqual(expect.objectContaining({ file: NOTES }));
    await made.channel.stop();
  });

  it("a reply block through the pipeline: the wire is rewritten, the transcript entry is the block as written", async () => {
    const { channel, sends } = await imsg();
    const block = "Here it is: [The plan](shelf://plan.html)\nand again [it](shelf://plan.html)";
    const receipt = await new DeliveryPipeline({ queuePendingErrorNote: () => {} }).createBlockSender(channel, DM_GUID).deliver(block);
    expect(deliveredEntry(block, receipt)).toBe(block);
    expect(sends()).toEqual([
      expect.objectContaining({ text: "Here it is: 📎 The plan\nand again 📎 it" }),
      expect.objectContaining({ file: PLAN }),
    ]);
    await channel.stop();
  });
});

describe("Telegram", () => {
  async function telegram() {
    const { TelegramChannel } = await import("../src/channels/telegram.js");
    const channel = new TelegramChannel("000000:test-token", { shelfLinks: shelfLinks(["42"]) });
    const api = (channel as unknown as { bot: { api: Record<string, unknown> } }).bot.api;
    const sendMessage = vi.fn(async (_chat: string, text: string) => ({ message_id: 1, text }));
    const sendDocument = vi.fn(async () => ({ message_id: 2 }));
    api.sendMessage = sendMessage;
    api.sendDocument = sendDocument;
    return { channel, sendMessage, sendDocument };
  }

  it("in the owner's chat: the words, then the file as a document", async () => {
    const { channel, sendMessage, sendDocument } = await telegram();
    await channel.send({ chatId: "42", text: "[The plan](shelf://plan.html)" });
    expect(sendMessage.mock.calls.map((c) => c[1])).toEqual(["📎 The plan"]);
    expect(sendDocument).toHaveBeenCalledTimes(1);
  });

  it("in a group: the name only", async () => {
    const { channel, sendMessage, sendDocument } = await telegram();
    await channel.send({ chatId: "-1001", text: "[The plan](shelf://plan.html)" });
    expect(sendMessage.mock.calls.map((c) => c[1])).toEqual(["The plan"]);
    expect(sendDocument).not.toHaveBeenCalled();
  });

  it("a file that fails to send does not fail the message", async () => {
    const { channel, sendDocument } = await telegram();
    sendDocument.mockRejectedValueOnce(new Error("too big"));
    await expect(channel.send({ chatId: "42", text: "[The plan](shelf://plan.html)" })).resolves.toEqual({ messageIds: ["1"] });
  });
});
