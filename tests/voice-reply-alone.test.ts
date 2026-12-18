import { describe, expect, it, vi } from "vitest";
import type { Channel, OutgoingMessage } from "../src/channels/types.js";
import { DeliveryPipeline } from "../src/agent/delivery-pipeline.js";
import { isSilentReply } from "../src/agent/text-utils.js";
import { TurnRunner, type RunWithRetryRequest, type TurnRunnerDeps, type TurnSpec } from "../src/agent/turn-runner.js";
import { SdkResultError } from "../src/agent/sdk-result.js";

vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

/**
 * Voice alone (src/voice/reply.ts): a private chat's voice message is
 * answered with the voice message only. The text is held back and goes out
 * only when the voice cannot carry it or did not go out; the transcript keeps
 * the text either way.
 */
class FakeChannel implements Channel {
  sent: OutgoingMessage[] = [];
  events: string[] = [];
  constructor(readonly name = "imessage") {}
  onMessage(): void {}
  onCommand(): void {}
  async send(message: OutgoingMessage): Promise<void> { this.sent.push(message); this.events.push(`text: ${message.text}`); }
  async sendVoice(): Promise<void> {}
  startTyping(): () => void { return () => {}; }
  async start(): Promise<void> {}
  closeIngestion(): void {}
  async quiesce(): Promise<void> {}
  async teardown(): Promise<void> {}
  async stop(): Promise<void> {}
}

interface Options {
  /** The model's blocks, in order; a function runs instead (retracts, throws). */
  blocks?: string[];
  run?: (req: RunWithRetryRequest) => Promise<string>;
  /** What the voice replier returns (null: TTS failed). */
  audio?: string | null;
  /** voice.replyTextToo off (true) or on (false). */
  alone?: boolean;
  group?: boolean;
  spoken?: boolean;
  transcript?: TurnSpec["transcript"];
}

async function turn(options: Options = {}) {
  const channel = new FakeChannel();
  const transcript: string[] = [];
  const voiced: Array<{ text: string; isGroup: boolean }> = [];
  const blocks = options.blocks ?? ["Sure, merging it now."];
  const deps: TurnRunnerDeps = {
    drainPendingNotes: () => "",
    runWithRetry: options.run ?? (async (req) => {
      for (const block of blocks) await req.onBlock?.(block);
      return blocks.join("\n\n");
    }),
    appendAssistantTranscript: (_key, content) => { transcript.push(content); },
    queuePendingErrorNote: () => {},
    queueDeliveryFailureNote: () => {},
    startTurnTyping: () => () => {},
    isPrivateMemoryBarred: () => false,
    delivery: new DeliveryPipeline({ queuePendingErrorNote: () => {} }),
    voiceReply: async (target, text) => {
      voiced.push({ text, isGroup: target.isGroup });
      channel.events.push(`voice: ${text}`);
      return options.audio === undefined ? "/voice/reply.m4a" : options.audio;
    },
    voiceReplyAlone: (target) => (options.alone ?? true) && !target.isGroup,
  };
  const spec: TurnSpec = {
    key: "dm:owner", prompt: "[Voice message]", stampChannelName: channel.name, source: "user",
    typing: { channel, chatId: "c1", passiveListen: false },
    delivery: { kind: "reply", channel, chatId: "c1", voiceReply: { group: options.group ?? false, spoken: options.spoken ?? true } },
    silentMatcher: isSilentReply, transcript: options.transcript ?? "always",
    errors: { visibleError: "reply", response: "deliver", thrown: "deliver", thrownLogMessage: "x" },
  };
  let result: boolean | undefined;
  let error: unknown;
  try {
    result = await new TurnRunner(deps).runTurn(spec);
  } catch (err) {
    error = err;
  }
  return { channel, transcript, voiced, result, error, texts: channel.sent.map((m) => m.text) };
}

describe("voice alone in a private chat", () => {
  it("sends only the voice; the transcript keeps the text, then the audio", async () => {
    const t = await turn();
    expect(t.texts).toEqual([]);
    expect(t.voiced).toEqual([{ text: "Sure, merging it now.", isGroup: false }]);
    expect(t.transcript).toEqual(["Sure, merging it now.", "MEDIA:/voice/reply.m4a"]);
  });

  it("records the text per block on an on-delivery turn too", async () => {
    const t = await turn({ transcript: "on-delivery", blocks: ["First part.", "Second part."] });
    expect(t.texts).toEqual([]);
    expect(t.voiced.map((v) => v.text)).toEqual(["First part.\n\nSecond part."]);
    expect(t.transcript).toEqual(["First part.", "Second part.", "MEDIA:/voice/reply.m4a"]);
  });

  it("speaks every block the chat would have shown, and not a bare NO_REPLY one", async () => {
    const t = await turn({ blocks: ["First part.", "NO_REPLY", "Second part."] });
    expect(t.texts).toEqual([]);
    expect(t.voiced.map((v) => v.text)).toEqual(["First part.\n\nSecond part."]);
  });

  it("sends the text when the voice could not be made, and does not try the voice again", async () => {
    const t = await turn({ audio: null, blocks: ["First part.", "Second part."] });
    expect(t.texts).toEqual(["First part.", "Second part."]);
    expect(t.voiced).toHaveLength(1);
    expect(t.transcript).toEqual(["First part.\n\nSecond part."]);
  });

  it.each([
    ["a bare link", "Here it is: https://example.com/pr/1"],
    ["a markdown link", "Here is [the PR](https://example.com/pr/1)."],
    ["a code block", "Run this:\n```\nnpm test\n```"],
    ["a table", "| a | b |\n|---|---|\n| 1 | 2 |"],
    ["an attachment", "The chart.\nMEDIA:/tmp/chart.png"],
    ["more than the spoken cap", "这是很长的一句话。".repeat(60)],
  ])("falls back to text then voice for %s", async (_what, reply) => {
    const t = await turn({ blocks: [reply] });
    expect(t.channel.events[0]).toMatch(/^text: /);
    // The link, the code, the table survive in the chat.
    expect(t.channel.events.join("\n")).toContain(reply.split("\nMEDIA:")[0]!.slice(0, 20));
    expect(t.voiced).toHaveLength(1);
    expect(t.channel.events.at(-1)).toMatch(/^voice: /);
  });

  it("keeps a link in a later block: the whole reply goes out as text, in order, then the voice", async () => {
    const t = await turn({ blocks: ["Looking now.", "Found it: https://example.com/x"] });
    expect(t.texts).toEqual(["Looking now.", "Found it: https://example.com/x"]);
    expect(t.channel.events.at(-1)).toBe("voice: Looking now.\n\nFound it: https://example.com/x");
  });

  it("sends nothing for a silent turn", async () => {
    const t = await turn({ blocks: ["NO_REPLY"] });
    expect(t.texts).toEqual([]);
    expect(t.voiced).toEqual([]);
  });

  it("sends the held text when the turn dies, before its error", async () => {
    const t = await turn({
      run: async (req) => {
        await req.onBlock?.("Checking.");
        throw new SdkResultError("boom", "error_during_execution");
      },
    });
    expect(t.result).toBe(false);
    expect(t.texts[0]).toBe("Checking.");
    expect(t.texts.length).toBeGreaterThan(1);
    expect(t.voiced).toEqual([]);
  });

  it("does not speak or send a block the model superseded", async () => {
    const t = await turn({
      run: async (req) => {
        await req.onBlock?.("Draft.");
        await req.onBlockRetract?.("Draft.", "Draft.", 0);
        await req.onBlock?.("Final.");
        return "Final.";
      },
    });
    expect(t.texts).toEqual([]);
    expect(t.voiced.map((v) => v.text)).toEqual(["Final."]);
  });

  it("with voice.replyTextToo on: text first, then the voice, as before", async () => {
    const t = await turn({ alone: false });
    expect(t.channel.events).toEqual(["text: Sure, merging it now.", "voice: Sure, merging it now."]);
  });

  it("a group's voice reply still follows its text", async () => {
    const t = await turn({ group: true });
    expect(t.channel.events).toEqual(["text: Sure, merging it now.", "voice: Sure, merging it now."]);
  });

  it("a typed message is answered with text only", async () => {
    const t = await turn({ spoken: false });
    expect(t.texts).toEqual(["Sure, merging it now."]);
    expect(t.voiced).toEqual([]);
  });
});
