// Text + pictures of one reply block as ONE grouped iMessage (imsg 0.22
// `send.multipart`), with the separate sends as the fallback whenever the
// group cannot be used or provably did not go out — and never a second copy
// when it may have.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeliveryPipeline, PartialDeliveryError, failedDeliveryEntry } from "../src/agent/delivery-pipeline.js";
import { DELIVERY_FAILED_MARKER } from "../src/agent/block-transcript.js";
import { multipartProvablyNotSent } from "../src/channels/imessage-imsg.js";
import { ImsgRpcResponseError, type ImsgCapabilities } from "../src/channels/imsg-rpc.js";
import { notSentError } from "../src/channels/imsg-rpc-connection.js";
import { markNothingSent } from "../src/channels/types.js";
import { CAPS_ATTACHMENT, CAPS_ALL, DM_GUID, defaultResponder, dyingOn, makeChannel, refusing, withTempDir, type Responder } from "./helpers/fake-imsg.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const CAPS_MULTIPART: ImsgCapabilities = {
  ...CAPS_ALL,
  rpcMethods: new Set([...CAPS_ALL.rpcMethods, "send.multipart"]),
  selectors: { ...CAPS_ALL.selectors, sendMultipart: true },
};

const SEND_METHODS = ["send", "send.rich", "send.attachment", "send.sticker", "send.multipart"];

/** Two real files in a fresh temp dir. */
const withFiles = (fn: (a: string, b: string, dir: string) => Promise<void>) =>
  withTempDir("tomo-imsg-multipart-", async (dir) => {
    const a = join(dir, "a.png");
    const b = join(dir, "b.jpg");
    writeFileSync(a, "png");
    writeFileSync(b, "jpg");
    await fn(a, b, dir);
  });

async function deliver(options: { caps?: ImsgCapabilities; responder?: Responder; replyTo?: string }, block: string) {
  const made = makeChannel({ caps: options.caps ?? CAPS_MULTIPART, ...(options.responder ? { responder: options.responder } : {}) });
  await made.channel.start();
  const pipeline = new DeliveryPipeline({ queuePendingErrorNote: () => {} });
  const sender = pipeline.createBlockSender(made.channel, DM_GUID, options.replyTo ? { replyTo: options.replyTo } : {});
  let error: unknown;
  let receipt: unknown;
  try {
    receipt = await sender.deliver(block);
  } catch (err) {
    error = err;
  }
  const sends = made.requests().filter((r) => SEND_METHODS.includes(r.method));
  await made.channel.stop();
  return { sends, error, receipt };
}

describe("imsg grouped send of a reply block", () => {
  it("sends text and pictures as one send.multipart, in the block's order", async () => {
    await withFiles(async (a, b) => {
      const { sends, error } = await deliver({}, `看这两张\nMEDIA:${a}\n中间一句\nMEDIA:"${b}"\n最后`);
      expect(error).toBeUndefined();
      expect(sends.map((r) => r.method)).toEqual(["send.multipart"]);
      expect(sends[0].params).toEqual({
        chat_guid: DM_GUID,
        parts: [{ text: "看这两张" }, { file: a }, { text: "中间一句" }, { file: b }, { text: "最后" }],
      });
    });
  });

  it("groups a picture whose unquoted name has spaces, by its whole path", async () => {
    await withFiles(async (_a, _b, dir) => {
      const spaced = join(dir, "1 带空格的 名字.png");
      writeFileSync(spaced, "png");
      const { sends } = await deliver({}, `看\nMEDIA:${spaced}\n最后`);
      expect(sends.map((r) => r.params)).toEqual([{ chat_guid: DM_GUID, parts: [{ text: "看" }, { file: spaced }, { text: "最后" }] }]);
    });
  });

  it("sends the pieces separately, as before, when the helper has no send.multipart", async () => {
    await withFiles(async (a) => {
      const { sends } = await deliver({ caps: CAPS_ATTACHMENT }, `caption\nMEDIA:${a}`);
      expect(sends.map((r) => r.method)).toEqual(["send", "send"]);
      expect(sends[0].params).toEqual({ chat_guid: DM_GUID, file: a });
      expect(sends[1].params).toEqual({ chat_guid: DM_GUID, text: "caption" });
    });
  });

  it("falls back to separate sends, once each, when imsg refuses before dispatch", async () => {
    await withFiles(async (a) => {
      const responder = refusing("send.multipart", -32603, "Delivery failed", { retry_safe: true, disposition: "not_started" });
      const { sends, error } = await deliver({ responder }, `caption\nMEDIA:${a}`);
      expect(error).toBeUndefined();
      expect(sends.map((r) => r.method)).toEqual(["send.multipart", "send", "send"]);
      expect(sends[1].params).toEqual({ chat_guid: DM_GUID, file: a });
      expect(sends[2].params).toEqual({ chat_guid: DM_GUID, text: "caption" });
    });
  });

  it.each([
    ["-32001 (may have completed)", refusing("send.multipart", -32001, "Delivery outcome unknown", { retry_safe: false, disposition: "may_have_completed" })],
    ["-32001 with no data", refusing("send.multipart", -32001, "Delivery outcome unknown")],
    ["the child dying mid-send", dyingOn("send.multipart")],
  ])("never sends the pieces again after %s, and records them as not known delivered", async (_label, responder) => {
    await withFiles(async (a) => {
      const block = `caption\nMEDIA:${a}`;
      const { sends, error } = await deliver({ responder }, block);
      expect(sends.map((r) => r.method)).toEqual(["send.multipart"]);
      expect(error).toBeInstanceOf(PartialDeliveryError);
      const entry = failedDeliveryEntry(block, error);
      expect(entry).toContain(`${DELIVERY_FAILED_MARKER}caption`);
      expect(entry).toContain(`${DELIVERY_FAILED_MARKER}MEDIA:${a}`);
    });
  });

  it("keeps the separate path for a block that must thread (a grouped send cannot)", async () => {
    await withFiles(async (a) => {
      const { sends } = await deliver({ replyTo: "guid-target" }, `caption\nMEDIA:${a}`);
      expect(sends.map((r) => r.method)).not.toContain("send.multipart");
      expect(sends[0].params).toMatchObject({ file: a, reply_to: "guid-target" });
    });
  });

  it("leaves plain text, a lone picture and stickers as they were", async () => {
    await withFiles(async (a, b) => {
      expect((await deliver({}, "just words")).sends.map((r) => r.method)).toEqual(["send"]);
      expect((await deliver({}, `MEDIA:${a}`)).sends.map((r) => r.method)).toEqual(["send"]);
      // Text + picture group; the sticker goes on its own afterwards.
      const mixed = await deliver({}, `hi\nMEDIA:${a}\nSTICKER:${b}`);
      expect(mixed.sends.map((r) => r.method)).toEqual(["send.multipart", "send.sticker"]);
      expect(mixed.sends[0].params.parts).toEqual([{ text: "hi" }, { file: a }]);
    });
  });

  it("groups only the pictures that are there; a missing one's line goes as text", async () => {
    await withFiles(async (a, _b, dir) => {
      const gone = join(dir, "gone.png");
      const block = `hi\nMEDIA:${a}\nMEDIA:${gone}`;
      const { sends, error } = await deliver({}, block);
      expect(sends.map((r) => r.method)).toEqual(["send.multipart"]);
      expect(sends[0].params.parts).toEqual([{ text: "hi" }, { file: a }, { text: `MEDIA:${gone}` }]);
      expect(error).toBeUndefined();
    });
  });

  it("sends separately when the block has more parts than a group takes", async () => {
    await withFiles(async (a) => {
      const block = Array.from({ length: 11 }, (_, i) => `t${i}\nMEDIA:${a}`).join("\n");
      const { sends } = await deliver({ responder: defaultResponder }, block);
      expect(sends.map((r) => r.method)).not.toContain("send.multipart");
    });
  });
});

describe("multipartProvablyNotSent", () => {
  const rpcError = (code: number, data?: unknown) => new ImsgRpcResponseError("x", { code, data });
  it("trusts retry_safe when imsg gives it, and treats -32001 and transport errors as unknown", () => {
    expect(multipartProvablyNotSent(rpcError(-32603, { retry_safe: true }))).toBe(true);
    expect(multipartProvablyNotSent(rpcError(-32603, { retry_safe: false }))).toBe(false);
    expect(multipartProvablyNotSent(rpcError(-32602))).toBe(true);
    expect(multipartProvablyNotSent(rpcError(-32001))).toBe(false);
    expect(multipartProvablyNotSent(new Error("imsg rpc send.multipart timed out"))).toBe(false);
    // Never written to imsg at all: the channel stopped, or never started.
    expect(multipartProvablyNotSent(notSentError("send.multipart", "the iMessage channel has stopped"))).toBe(true);
    expect(multipartProvablyNotSent(markNothingSent(new Error("refused locally")))).toBe(true);
  });
});
