import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import type { Channel, OutgoingMessage } from "../src/channels/types.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "tomo-tags-once-")));
const REAL = join(root, "chart.png");
writeFileSync(REAL, "png");
afterAll(() => rmSync(root, { recursive: true, force: true }));

const parses = vi.fn();
vi.mock("../src/config.js", () => ({ config: { workspaceDir: "/nonexistent-ws" } }));
vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("mdast-util-from-markdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("mdast-util-from-markdown")>();
  return { fromMarkdown: (...args: Parameters<typeof actual.fromMarkdown>) => { parses(); return actual.fromMarkdown(...args); } };
});

const { DeliveryPipeline } = await import("../src/agent/delivery-pipeline.js");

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

it("delivering a block parses its markdown once", async () => {
  const channel = new RecordingChannel();
  await new DeliveryPipeline({ queuePendingErrorNote: () => {} }).createBlockSender(channel, "chat").deliver(`one\nMEDIA:${REAL}\ntwo\nMEDIA:${REAL}`);
  expect(channel.sent.filter((m) => m.photo === REAL)).toHaveLength(2);
  expect(parses).toHaveBeenCalledTimes(1);
});
