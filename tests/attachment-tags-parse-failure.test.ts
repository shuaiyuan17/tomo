import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { Channel, OutgoingMessage } from "../src/channels/types.js";

// When the markdown parser throws, a reply holds no tags: it is still
// delivered, as text, with nothing attached.

const root = realpathSync(mkdtempSync(join(tmpdir(), "tomo-tags-throw-")));
const REAL = join(root, "chart.png");
writeFileSync(REAL, "png");
afterAll(() => rmSync(root, { recursive: true, force: true }));

const warn = vi.fn();
vi.mock("../src/config.js", () => ({ config: { workspaceDir: "/nonexistent-ws" } }));
vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() } }));
vi.mock("mdast-util-from-markdown", () => ({ fromMarkdown: () => { throw new Error("parser broke"); } }));

const { extractAttachments } = await import("../src/agent/text-utils.js");
const { DeliveryPipeline } = await import("../src/agent/delivery-pipeline.js");
const { OutgoingMediaStore } = await import("../src/web/outgoing-media.js");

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

describe("a reply the parser cannot read", () => {
  const text = `Here's the chart\nMEDIA:${REAL}`;

  it("is delivered as text with nothing attached, and a warning is logged", async () => {
    const channel = new RecordingChannel();
    await new DeliveryPipeline({ queuePendingErrorNote: () => {} }).createBlockSender(channel, "chat").deliver(text);
    expect(channel.sent).toEqual([{ chatId: "chat", text }]);
    expect(extractAttachments(text).mediaPaths).toEqual([]);
    expect(warn).toHaveBeenCalled();
  });

  it("is left as written in the web history", () => {
    const out = new OutgoingMediaStore(join(root, "outgoing")).rewrite("dm:owner", ["t1"], text);
    expect(out).toMatchObject({ ids: [], content: text });
  });
});
