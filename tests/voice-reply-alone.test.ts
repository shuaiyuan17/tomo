import { describe, expect, it, vi } from "vitest";
import type { Channel, OutgoingMessage } from "../src/channels/types.js";
import { DeliveryPipeline } from "../src/agent/delivery-pipeline.js";
import { isSilentReply } from "../src/agent/text-utils.js";
import { TurnRunner, type RunWithRetryRequest, type TurnRunnerDeps, type TurnSpec } from "../src/agent/turn-runner.js";
import { SdkResultError, TurnInterruptedError } from "../src/agent/sdk-result.js";
import { markNothingSent } from "../src/channels/types.js";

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
  /** Refuse this many sends with nothing on the wire (a Telegram 429) before taking them. */
  refuse = 0;
  onSent?: () => void;
  constructor(readonly name = "imessage") {}
  onMessage(): void {}
  onCommand(): void {}
  async send(message: OutgoingMessage): Promise<void> {
    if (this.refuse > 0) {
      this.refuse--;
      this.events.push(`refused: ${message.text}`);
      throw markNothingSent(new Error("429 Too Many Requests"));
    }
    this.sent.push(message);
    this.onSent?.(); this.events.push(`text: ${message.text}`); }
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
  run?: (req: RunWithRetryRequest, channel: FakeChannel) => Promise<string>;
  /** What the voice replier returns (null: TTS failed). */
  audio?: string | null;
  /** voice.replyTextToo off (true) or on (false). */
  alone?: boolean;
  group?: boolean;
  spoken?: boolean;
  transcript?: TurnSpec["transcript"];
  /** Sends the channel refuses first. */
  refuse?: number;
  /** Runs while the voice is being made (a /rewind or shutdown coming then). */
  duringVoice?: (state: { rewinds: number; stopping: boolean }) => void | Promise<void>;
  /** Runs after each text the channel took. */
  onSent?: (state: { rewinds: number; stopping: boolean }) => void;
  onRunner?: (runner: TurnRunner) => void;
}

async function turn(options: Options = {}) {
  const channel = new FakeChannel();
  channel.refuse = options.refuse ?? 0;
  const transcript: string[] = [];
  const notes: string[] = [];
  const ownerOnly: Array<boolean | undefined> = [];
  const state = { rewinds: 0, stopping: false };
  const voiced: Array<{ text: string; isGroup: boolean }> = [];
  const blocks = options.blocks ?? ["Sure, merging it now."];
  const deps: TurnRunnerDeps = {
    drainPendingNotes: () => "",
    runWithRetry: options.run ? (req) => options.run!(req, channel) : (async (req) => {
      for (const block of blocks) await req.onBlock?.(block);
      return blocks.join("\n\n");
    }),
    appendAssistantTranscript: (_key, content) => { transcript.push(content); },
    queuePendingErrorNote: () => {},
    queueDeliveryFailureNote: (_key, note, owner) => { notes.push(note); ownerOnly.push(owner); },
    isStopping: () => state.stopping,
    rewindGeneration: () => state.rewinds,
    blockRetryDelayMs: 0,
    startTurnTyping: () => () => {},
    isPrivateMemoryBarred: () => false,
    delivery: new DeliveryPipeline({ queuePendingErrorNote: () => {} }),
    voiceReply: async (target, text, voiceOptions) => {
      await options.duringVoice?.(state);
      if (voiceOptions?.cancelled?.()) return null;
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
  const runner = new TurnRunner(deps);
  options.onRunner?.(runner);
  if (options.onSent) channel.onSent = () => options.onSent!(state);
  try {
    result = await runner.runTurn(spec);
  } catch (err) {
    error = err;
  }
  return { channel, transcript, notes, ownerOnly, runner, voiced, result, error, texts: channel.sent.map((m) => m.text) };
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

  it("re-sends a held block once when the channel refused it with nothing sent, as for any block", async () => {
    const t = await turn({ audio: null, refuse: 1 });
    expect(t.channel.events).toEqual(["voice: Sure, merging it now.", "refused: Sure, merging it now.", "text: Sure, merging it now."]);
    expect(t.notes).toEqual([]);
  });

  it("a shutdown cutting the turn records the held blocks as not delivered, tells the next turn, and never records NO_REPLY", async () => {
    const t = await turn({
      run: async (req) => {
        await req.onBlock?.("Checking the build.");
        req.flushOnShutdown?.();
        req.onShutdownInterrupted?.();
        return "NO_REPLY";
      },
    });
    expect(t.texts).toEqual([]);
    expect(t.voiced).toEqual([]);
    expect(t.transcript).toHaveLength(1);
    expect(t.transcript[0]).toContain("Checking the build.");
    expect(t.transcript[0]).not.toBe("Checking the build.");
    expect(t.transcript.join("\n")).not.toContain("NO_REPLY");
    expect(t.notes.join("\n")).toMatch(/NOT delivered/);
  });

  it("keeps holding after a typed message steers the voice off, and sends it all after the turn, not inside a block's budget", async () => {
    const sentDuringTurn: number[] = [];
    const t = await turn({
      run: async (req, channel) => {
        await req.onBlock?.("First part.");
        req.replyContext!.voice = false;
        await req.onBlock?.("Second part.");
        sentDuringTurn.push(channel.sent.length);
        return "First part.\n\nSecond part.";
      },
    });
    expect(sentDuringTurn).toEqual([0]);
    expect(t.texts).toEqual(["First part.", "Second part."]);
    expect(t.voiced).toEqual([]);
  });

  it("a held silent or error block does not count as shipped: the turn may still be re-run", async () => {
    const shipped: boolean[] = [];
    await turn({
      run: async (req) => {
        await req.onBlock?.("NO_REPLY");
        shipped.push(req.hasShipped?.() ?? false);
        await req.onBlock?.("API Error: 500 internal error");
        shipped.push(req.hasShipped?.() ?? false);
        await req.onBlock?.("Done.");
        shipped.push(req.hasShipped?.() ?? false);
        return "Done.";
      },
    });
    expect(shipped).toEqual([false, false, true]);
  });

  it("a held block's not-delivered note waits for the owner's own turn (ownerOnly)", async () => {
    const t = await turn({
      run: async (req) => {
        await req.onBlock?.("Checking the build.");
        req.flushOnShutdown?.();
        req.onShutdownInterrupted?.();
        return "NO_REPLY";
      },
    });
    expect(t.notes).toHaveLength(1);
    expect(t.ownerOnly).toEqual([true]);
  });

  it("a turn stopped on purpose (/rewind, /new) drops its held blocks: not sent, not recorded, no note", async () => {
    const t = await turn({
      run: async (req) => {
        await req.onBlock?.("Checking the build.");
        throw new TurnInterruptedError();
      },
    });
    expect(t.result).toBe(false);
    expect(t.channel.events).toEqual([]);
    expect(t.transcript).toEqual([]);
    expect(t.notes).toEqual([]);
  });

  it("a /rewind while the voice is being made: no voice, and the held text is dropped, not sent or recorded", async () => {
    const t = await turn({ duringVoice: (state) => { state.rewinds++; } });
    expect(t.channel.events).toEqual([]);
    expect(t.voiced).toEqual([]);
    expect(t.transcript).toEqual([]);
    expect(t.notes).toEqual([]);
  });

  it("shutdown while the voice is being made: no voice, nothing sent, the held text recorded as not delivered", async () => {
    const t = await turn({ duringVoice: (state) => { state.stopping = true; } });
    expect(t.channel.events).toEqual([]);
    expect(t.voiced).toEqual([]);
    expect(t.transcript).toHaveLength(1);
    expect(t.transcript[0]).not.toBe("Sure, merging it now.");
    expect(t.transcript[0]).toContain("Sure, merging it now.");
    expect(t.notes.join("\n")).toMatch(/NOT delivered/);
  });

  it("the held text released after a failed voice stops at a /rewind between blocks", async () => {
    const t = await turn({
      audio: null,
      blocks: ["First part.", "Second part."],
      onSent: (state) => { state.rewinds++; },
    });
    expect(t.texts).toEqual(["First part."]);
    expect(t.transcript).toEqual(["First part."]);
  });

  it("idle() waits for a delivery still under way after the model run", async () => {
    let finishVoice!: () => void;
    const voiceGate = new Promise<void>((r) => { finishVoice = r; });
    let runner: TurnRunner | undefined;
    let idled = false;
    let idledEarly: boolean | undefined;
    const pending = turn({
      duringVoice: async () => {
        void runner!.idle().then(() => { idled = true; });
        await new Promise((r) => setTimeout(r, 10));
        idledEarly = idled;
        finishVoice();
        await voiceGate;
      },
      run: async (req) => { await req.onBlock?.("Hi."); return "Hi."; },
      onRunner: (r) => { runner = r; },
    });
    await pending;
    await new Promise((r) => setTimeout(r, 0));
    expect(idledEarly).toBe(false);
    expect(idled).toBe(true);
  });
});
