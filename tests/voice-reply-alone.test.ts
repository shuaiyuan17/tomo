import { mkdtempSync, writeFileSync } from "node:fs";
import { turnRan } from "../src/agent/turn-outcome.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Channel, OutgoingMessage } from "../src/channels/types.js";
import { DeliveryPipeline } from "../src/agent/delivery-pipeline.js";
import { isSilentReply } from "../src/agent/text-utils.js";
import { TurnRunner, type RunWithRetryRequest, type TurnRunnerDeps, type TurnSpec } from "../src/agent/turn-runner.js";
import { SdkResultError, TurnInterruptedError } from "../src/agent/sdk-result.js";
import { VOICE_BLOCK_SYNTH_TIMEOUT_MS, type VoiceReplyOptions } from "../src/voice/reply.js";

vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

/**
 * Voice instead of text, block by block (src/voice/reply.ts): on a private
 * chat's voice turn each reply block is decided as it ships. One the voice
 * can say whole goes out as a voice message in place of its text; one it
 * cannot, or whose voice was not made, goes out as text. The transcript
 * keeps the text either way.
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
  /** The model's blocks, in order; a function runs instead. */
  blocks?: string[];
  run?: (req: RunWithRetryRequest) => Promise<string>;
  /** What the voice replier returns for a text (null: not made or not sent). */
  audio?: (text: string) => string | null;
  /** Awaited while the voice is being made; the replier then honours shouldSend, as the real one does. */
  making?: Promise<void>;
  /** The upload had begun when the block was given up on: the replier sends it anyway. */
  uploaded?: boolean;
  /** voice.replyTextToo off (true, the default) or on (false). */
  alone?: boolean;
  group?: boolean;
  spoken?: boolean;
  transcript?: TurnSpec["transcript"];
}

async function turn(options: Options = {}) {
  const channel = new FakeChannel();
  const transcript: string[] = [];
  const voiceOptions: Array<VoiceReplyOptions | undefined> = [];
  const blocks = options.blocks ?? ["Sure, merging it now."];
  let n = 0;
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
    isAttachmentBarred: () => false,
    delivery: new DeliveryPipeline({ queuePendingErrorNote: () => {} }),
    voiceReply: async (_target, text, opts) => {
      voiceOptions.push(opts);
      if (options.making) {
        await options.making;
        if (!options.uploaded && opts?.shouldSend && !opts.shouldSend()) { channel.events.push(`given up: ${text}`); return null; }
      }
      const audio = options.audio ? options.audio(text) : `/voice/${++n}.m4a`;
      channel.events.push(audio ? `voice: ${text}` : `no voice: ${text}`);
      return audio;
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
  const result = turnRan(await new TurnRunner(deps).runTurn(spec));
  return { channel, transcript, voiceOptions, result, events: channel.events, texts: channel.sent.map((m) => m.text) };
}

describe("voice instead of text in a private chat, block by block", () => {
  it("a block the voice can say goes out as voice only; the transcript keeps the text, then the audio", async () => {
    const t = await turn();
    expect(t.events).toEqual(["voice: Sure, merging it now."]);
    expect(t.texts).toEqual([]);
    expect(t.transcript).toEqual(["Sure, merging it now.", "MEDIA:/voice/1.m4a"]);
  });

  it("caps the voice's making well inside the block's delivery budget", async () => {
    const t = await turn();
    expect(t.voiceOptions).toEqual([{ synthTimeoutMs: VOICE_BLOCK_SYNTH_TIMEOUT_MS, shouldSend: expect.any(Function) }]);
    expect(VOICE_BLOCK_SYNTH_TIMEOUT_MS).toBeLessThanOrEqual(20_000);
  });

  it("decides each block as it ships: two speakable blocks are two voice messages, in order", async () => {
    const t = await turn({ blocks: ["Looking now.", "Found it, merging."] });
    expect(t.events).toEqual(["voice: Looking now.", "voice: Found it, merging."]);
    expect(t.transcript).toEqual(["Looking now.\n\nFound it, merging.", "MEDIA:/voice/1.m4a", "MEDIA:/voice/2.m4a"]);
  });

  it("records each block on an on-delivery turn too", async () => {
    const t = await turn({ transcript: "on-delivery", blocks: ["First part.", "Second part."] });
    expect(t.texts).toEqual([]);
    expect(t.transcript).toEqual(["First part.", "Second part.", "MEDIA:/voice/1.m4a", "MEDIA:/voice/2.m4a"]);
  });

  it.each([
    ["a bare link", "Here it is: https://example.com/pr/1"],
    ["a domain", "It is at github.com/x/y"],
    ["a markdown link", "Here is [the PR](https://example.com/pr/1)."],
    ["a code block", "Run this:\n```\nnpm test\n```"],
    ["a table", "| a | b |\n|---|---|\n| 1 | 2 |"],
    ["more than the spoken cap", "这是很长的一句话。".repeat(60)],
  ])("a block with %s goes out as text, with no voice", async (_what, reply) => {
    const t = await turn({ blocks: [reply] });
    expect(t.texts).toEqual([reply]);
    expect(t.events.some((e) => e.startsWith("voice"))).toBe(false);
  });

  it("an attachment block goes out as it is, with no voice", async () => {
    const chart = join(mkdtempSync(join(tmpdir(), "voice-alone-")), "chart.png");
    writeFileSync(chart, "x");
    const t = await turn({ blocks: [`The chart.\nMEDIA:${chart}`] });
    expect(t.events.some((e) => e.startsWith("voice"))).toBe(false);
    expect(t.texts.join("\n")).toContain("The chart.");
  });

  it("mixes in model order: a speakable block as voice, a link block as text", async () => {
    const t = await turn({ blocks: ["Found it.", "Link: https://example.com/x", "Merging now."] });
    expect(t.events).toEqual(["voice: Found it.", "text: Link: https://example.com/x", "voice: Merging now."]);
  });

  it("a block whose voice was not made goes out as text, and the next is tried again", async () => {
    const t = await turn({ blocks: ["First part.", "Second part."], audio: (text) => (text === "First part." ? null : "/voice/b.m4a") });
    expect(t.events).toEqual(["no voice: First part.", "text: First part.", "voice: Second part."]);
    expect(t.transcript).toEqual(["First part.\n\nSecond part.", "MEDIA:/voice/b.m4a"]);
  });

  it("sends nothing for a silent turn, and skips a bare NO_REPLY block", async () => {
    expect((await turn({ blocks: ["NO_REPLY"] })).events).toEqual([]);
    expect((await turn({ blocks: ["First.", "NO_REPLY", "Second."] })).events).toEqual(["voice: First.", "voice: Second."]);
  });

  it("a typed message steered in turns the voice off for the blocks after it", async () => {
    const t = await turn({
      run: async (req) => {
        await req.onBlock?.("First part.");
        req.replyContext!.voice = false;
        await req.onBlock?.("Second part.");
        return "First part.\n\nSecond part.";
      },
    });
    expect(t.events).toEqual(["voice: First part.", "text: Second part."]);
  });

  it("with voice.replyTextToo on: text first, then the voice, as before", async () => {
    const t = await turn({ alone: false, blocks: ["First part.", "Second part."] });
    expect(t.events).toEqual(["text: First part.", "text: Second part.", "voice: First part.\n\nSecond part."]);
    expect(t.voiceOptions).toEqual([undefined]);
  });

  it("a group's voice reply still follows its text", async () => {
    const t = await turn({ group: true });
    expect(t.events).toEqual(["text: Sure, merging it now.", "voice: Sure, merging it now."]);
  });

  it("a typed message is answered with text only", async () => {
    const t = await turn({ spoken: false });
    expect(t.events).toEqual(["text: Sure, merging it now."]);
  });

  it("a block given up on while its voice is made (its budget) sends neither the voice nor the text", async () => {
    let made!: () => void;
    const making = new Promise<void>((r) => { made = r; });
    let shipping: Promise<void> | undefined;
    const t = await turn({
      making,
      run: async (req) => {
        shipping = req.onBlock?.("Sure, merging it now.");
        await new Promise((r) => setTimeout(r, 5));
        req.onBlockAbandoned?.();
        made();
        await shipping;
        return "Sure, merging it now.";
      },
    });
    expect(t.events).toEqual(["given up: Sure, merging it now."]);
    expect(t.texts).toEqual([]);
    expect(t.transcript.join("\n")).not.toContain("MEDIA:");
  });

  it("a turn stopped (/rewind, /new) while a block's voice is made sends neither the voice nor the text", async () => {
    let made!: () => void;
    const making = new Promise<void>((r) => { made = r; });
    let shipping: Promise<void> | undefined;
    const t = await turn({
      making,
      run: async (req) => {
        shipping = req.onBlock?.("Sure, merging it now.");
        await new Promise((r) => setTimeout(r, 5));
        throw new TurnInterruptedError();
      },
    });
    made();
    await shipping;
    expect(t.result).toBe(false);
    expect(t.events).toEqual(["given up: Sure, merging it now."]);
    expect(t.texts).toEqual([]);
  });

  it("a turn that fails after a block went out as voice keeps that block's text and audio in the transcript, then says the error", async () => {
    const t = await turn({
      run: async (req) => {
        await req.onBlock?.("Checking.");
        throw new SdkResultError("boom", "error_during_execution");
      },
    });
    expect(t.result).toBe(false);
    expect(t.events[0]).toBe("voice: Checking.");
    expect(t.texts.join("\n")).toContain("boom");
    expect(t.transcript.slice(0, 2)).toEqual(["Checking.", "MEDIA:/voice/1.m4a"]);
  });

  it("a voice whose upload finished after its block was given up on is not recorded, and no text follows", async () => {
    let made!: () => void;
    const making = new Promise<void>((r) => { made = r; });
    let shipping: Promise<void> | undefined;
    const t = await turn({
      making,
      uploaded: true,
      run: async (req) => {
        shipping = req.onBlock?.("Sure, merging it now.");
        await new Promise((r) => setTimeout(r, 5));
        req.onBlockAbandoned?.();
        made();
        await shipping;
        return "Sure, merging it now.";
      },
    });
    expect(t.events).toEqual(["voice: Sure, merging it now."]);
    expect(t.texts).toEqual([]);
    expect(t.transcript.join("\n")).not.toContain("MEDIA:");
  });
});

