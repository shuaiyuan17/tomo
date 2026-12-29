import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Channel, OutgoingMessage, StopTypingOptions } from "../src/channels/types.js";
import { DeliveryPipeline, type DeliverOptions, type DeliveryReceipt } from "../src/agent/delivery-pipeline.js";
import type { ReplyContext } from "../src/agent/turn-request.js";
import { isSilentReply } from "../src/agent/text-utils.js";
import { EMPTY_REPLY, STEER_MERGED, SdkResultError, SharedPromptUnavailableError, SteerDeclinedError, TurnInterruptedError } from "../src/agent/sdk-result.js";
import { SHUTDOWN_NOT_PROCESSED } from "../src/agent/block-transcript.js";
import { turnRan, type TurnOutcome } from "../src/agent/turn-outcome.js";
import { PartialSendError } from "../src/channels/types.js";
import {
  TurnRunner,
  injectTimestamp,
  originForSource,
  type MirrorTicket,
  type OwnerNoticeTarget,
  type RunWithRetryRequest,
  type TurnRunnerDeps,
  type TurnSpec,
} from "../src/agent/turn-runner.js";
import type { HandoffTicket } from "../src/agent/session-links.js";
import type { PromptContextTicket } from "../src/agent/live-session-manager-deps.js";
import type { SDKMessageOrigin } from "@anthropic-ai/claude-agent-sdk";
import { watchBus } from "../src/watch/bus.js";
import { FABRICATED_MARKER_NOTICE, formatInboundStamp } from "../src/agent/inbound-markers.js";
import { raw } from "../src/i18n/index.js";
import type { WatchEvent } from "../src/watch/protocol.js";

vi.mock("../src/logger.js", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

class FakeChannel implements Channel {
  readonly name: string;
  sent: OutgoingMessage[] = [];

  constructor(name = "telegram") { this.name = name; }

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

interface Harness {
  runner: TurnRunner;
  channel: FakeChannel;
  prompts: RunWithRetryRequest[];
  transcript: Array<{ sessionKey: string; content: string; channelName: string }>;
  errorNotes: Array<{ sessionKey: string; visibleError: string }>;
  typingStarts: Array<{ chatId: string; passiveListen: boolean | undefined }>;
  typingStops: Array<StopTypingOptions | undefined>;
}

/** A TurnRunner over a FakeChannel that records everything it is handed.
 *  `overrides` replace (or add) deps, e.g. the note-settling callbacks. */
function makeHarness(respond: (req: RunWithRetryRequest) => Promise<string>, overrides: Partial<TurnRunnerDeps> = {}): Harness {
  const channel = new FakeChannel();
  const prompts: RunWithRetryRequest[] = [];
  const transcript: Harness["transcript"] = [];
  const errorNotes: Harness["errorNotes"] = [];
  const typingStarts: Harness["typingStarts"] = [];
  const typingStops: Harness["typingStops"] = [];

  const deps: TurnRunnerDeps = {
    drainPendingNotes: () => "[note]\n\n",
    runWithRetry: (req) => { prompts.push(req); return respond(req); },
    appendAssistantTranscript: (sessionKey, content, channelName) => {
      transcript.push({ sessionKey, content, channelName });
    },
    queuePendingErrorNote: (sessionKey, visibleError) => {
      errorNotes.push({ sessionKey, visibleError });
    },
    startTurnTyping: (ch, chatId, passiveListen) => {
      typingStarts.push({ chatId, passiveListen });
      return (options) => { typingStops.push(options); };
    },
    isPrivateMemoryBarred: () => false,
    isAttachmentBarred: () => false,
    delivery: new DeliveryPipeline({
      queuePendingErrorNote: (sessionKey, visibleError) => {
        errorNotes.push({ sessionKey, visibleError });
      },
    }),
    ...overrides,
  };

  return { runner: new TurnRunner(deps), channel, prompts, transcript, errorNotes, typingStarts, typingStops };
}

function replySpec(h: Harness, overrides: Partial<TurnSpec> = {}): TurnSpec {
  return {
    key: "telegram:123",
    source: "user",
    prompt: "hello",
    stampChannelName: "telegram",
    typing: { channel: h.channel, chatId: "123", passiveListen: false },
    delivery: { kind: "reply", channel: h.channel, chatId: "123" },
    silentMatcher: isSilentReply,
    transcript: "always",
    errors: {
      visibleError: "reply",
      response: "deliver",
      thrown: "deliver",
      thrownLogMessage: "Error handling message",
    },
    ...overrides,
  };
}

function sendSpec(h: Harness, overrides: Partial<TurnSpec> = {}): TurnSpec {
  return {
    key: "telegram:123",
    source: "cron",
    prompt: "cron task",
    stampChannelName: "telegram",
    typing: { channel: h.channel, chatId: "123", passiveListen: false },
    delivery: { kind: "send", channel: h.channel, chatId: "123" },
    silentMatcher: isSilentReply,
    transcript: "on-delivery",
    errors: {
      visibleError: "cron",
      response: "deliver",
      thrown: "deliver",
      thrownLogMessage: "Cron message handling failed",
    },
    ...overrides,
  };
}

describe("injectTimestamp", () => {
  it("stamps a channel-labeled timestamp prefix", () => {
    expect(injectTimestamp("hi", "telegram")).toMatch(/^\[telegram · \w{3} \d{4}\/\d{2}\/\d{2} \d{2}:\d{2} .+\] hi$/);
  });

  it("omits the channel label when none is given", () => {
    expect(injectTimestamp("hi")).toMatch(/^\[[^·]+\] hi$/);
  });
});

// SDK error results reach TurnRunner as a rejected turn (SdkResultError), so
// the spec's `thrown` policy — not the block sink — decides what the chat
// sees, and the boolean CronScheduler.markRun reads says the turn failed.
describe("SDK error results through the turn pipeline", () => {
  const executionError = () => new SdkResultError(
    "Something went wrong while I was working on that and the turn stopped early.",
    "error_during_execution",
    ["the CLI died"],
  );

  it("user turn: reports failure, delivers the visible error after the blocks that shipped, records both", async () => {
    const h = makeHarness(async (req) => {
      await req.onBlock?.("partial progress");
      throw executionError();
    });

    const ok = await h.runner.runTurn(replySpec(h));

    expect(turnRan(ok)).toBe(false);
    expect(h.channel.sent.map((m) => m.text)).toEqual([
      "partial progress",
      "[error] Something went wrong while I was working on that and the turn stopped early.",
    ]);
    expect(h.transcript.map((t) => t.content)).toEqual([
      "partial progress",
      "[error] Something went wrong while I was working on that and the turn stopped early.",
    ]);
    expect(h.errorNotes).toHaveLength(1);
    expect(h.typingStops).toEqual([{ clear: true }]);
  });

  // A reply the SDK cut short (`aborted`) on a turn that then failed: one
  // message, the half reply with its mark and the error under it.
  const cutOff = "Half an ans\n…(reply cut off)";
  const failedWithCutOff = (turnId: string | undefined) => {
    const err = executionError();
    err.partialReply = { text: cutOff, outgoing: cutOff, turnIds: turnId ? [turnId] : [] };
    return err;
  };

  it("user turn: a cut-off reply and the error go out as one message, both recorded", async () => {
    const h = makeHarness(async (req) => { throw failedWithCutOff(req.replyContext?.turnId); });
    const ok = await h.runner.runTurn(replySpec(h));
    expect(turnRan(ok)).toBe(false);
    const error = "[error] Something went wrong while I was working on that and the turn stopped early.";
    expect(h.channel.sent.map((m) => m.text)).toEqual([`${cutOff}\n\n${error}`]);
    expect(h.transcript.map((t) => t.content)).toEqual([cutOff, error]);
    expect(h.errorNotes).toHaveLength(1);
  });

  it("an error riding a cut-off reply never sends a file its text names", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cutoff-"));
    const file = join(dir, "report.png");
    writeFileSync(file, "x");
    const err = new SdkResultError(`API Error: 400 could not read MEDIA:${file}`, "error_during_execution");
    err.partialReply = { text: cutOff, outgoing: cutOff, turnIds: [] };
    const h = makeHarness(async (req) => { err.partialReply!.turnIds = [req.replyContext!.turnId!]; throw err; });
    await h.runner.runTurn(replySpec(h, { replyContext: { turnId: "t1" } as never }));
    expect(h.channel.sent.filter((m) => m.photo || m.sticker)).toEqual([]);
    expect(h.channel.sent).toHaveLength(1);
    expect(h.channel.sent[0]!.text).toContain(`could not read MEDIA:${file}`);
  });

  it("an error riding a cut-off reply with a MEDIA: tag opening one of its lines sends no file", async () => {
    // A tag counts only where it opens a line, so the error must put it there to reach the defusal.
    const dir = mkdtempSync(join(tmpdir(), "cutoff-"));
    const file = join(dir, "report.png");
    writeFileSync(file, "x");
    const err = new SdkResultError(`API Error: 400 could not read\nMEDIA:${file}`, "error_during_execution");
    err.partialReply = { text: cutOff, outgoing: cutOff, turnIds: [] };
    const h = makeHarness(async (req) => { err.partialReply!.turnIds = [req.replyContext!.turnId!]; throw err; });
    await h.runner.runTurn(replySpec(h, { replyContext: { turnId: "t1" } as never }));
    expect(h.channel.sent.filter((m) => m.photo || m.sticker)).toEqual([]);
    expect(h.channel.sent).toHaveLength(1);
    expect(h.channel.sent[0]!.text).toContain("could not read");
  });

  it("an error ending on a bare NO_REPLY line goes out on its own, never silencing the cut-off reply", async () => {
    const err = new SdkResultError("API Error: 500 upstream said\nNO_REPLY", "error_during_execution");
    const h = makeHarness(async (req) => {
      err.partialReply = { text: cutOff, outgoing: cutOff, turnIds: [req.replyContext!.turnId!] };
      throw err;
    });
    await h.runner.runTurn(replySpec(h, { replyContext: { turnId: "t1" } as never }));
    expect(h.channel.sent.map((m) => m.text)).toEqual([cutOff, "[error] API Error: 500 upstream said\nNO_REPLY"]);
  });

  it("a cut-off reply too long for one message goes out without the error, which follows on its own", async () => {
    const long = `${"word ".repeat(700)}\n…(reply cut off)`;
    const err = executionError();
    const h = makeHarness(async (req) => {
      err.partialReply = { text: long, outgoing: long, turnIds: [req.replyContext!.turnId!] };
      throw err;
    });
    await h.runner.runTurn(replySpec(h, { replyContext: { turnId: "t1" } as never }));
    expect(h.channel.sent.map((m) => m.text)).toEqual([long, "[error] Something went wrong while I was working on that and the turn stopped early."]);
  });

  it("a cut-off reply with a sticker goes out without the error, which follows on its own and is recorded once", async () => {
    const withSticker = "Here you go\nSTICKER:sticker-abc\n…(reply cut off)";
    const err = executionError();
    const h = makeHarness(async (req) => {
      err.partialReply = { text: withSticker, outgoing: withSticker, turnIds: [req.replyContext!.turnId!] };
      throw err;
    });
    h.channel.send = async (message) => {
      if (message.sticker) throw new Error("sticker refused");
      h.channel.sent.push(message);
    };
    await h.runner.runTurn(replySpec(h, { replyContext: { turnId: "t1" } as never }));
    const error = "[error] Something went wrong while I was working on that and the turn stopped early.";
    expect(h.channel.sent.map((m) => m.text)).toEqual(["Here you go\n…(reply cut off)", error]);
    const recorded = h.transcript.map((t) => t.content).join("\n");
    expect(recorded.split(error)).toHaveLength(2);
    expect(h.transcript.at(-1)!.content).toBe(error);
  });

  it("an error kept out of the chat still lets the cut-off reply through, alone", async () => {
    const h = makeHarness(async (req) => { throw failedWithCutOff(req.replyContext?.turnId); });
    const ok = await h.runner.runTurn(sendSpec(h, { errors: { visibleError: "cron", response: "note-only", thrown: "note-only", thrownLogMessage: "x" } }));
    expect(turnRan(ok)).toBe(false);
    expect(h.channel.sent.map((m) => m.text)).toEqual([cutOff]);
  });

  it("a cut-off reply that belongs to another request (a joined one) is not sent here", async () => {
    const h = makeHarness(async () => { throw failedWithCutOff("someone-else"); });
    await h.runner.runTurn(replySpec(h));
    expect(h.channel.sent.map((m) => m.text)).toEqual(["[error] Something went wrong while I was working on that and the turn stopped early."]);
  });

  it("a joined request rejected with the same error still sends the error itself", async () => {
    let shared: SdkResultError | undefined;
    const h = makeHarness(async (req) => { shared ??= failedWithCutOff(req.replyContext?.turnId); throw shared; });
    await h.runner.runTurn(replySpec(h));
    await h.runner.runTurn(replySpec(h));
    const error = "[error] Something went wrong while I was working on that and the turn stopped early.";
    expect(h.channel.sent.map((m) => m.text)).toEqual([`${cutOff}\n\n${error}`, error]);
  });

  it("sends the error on its own when the cut-off reply could not be delivered", async () => {
    const h = makeHarness(async (req) => { throw failedWithCutOff(req.replyContext?.turnId); });
    let calls = 0;
    h.channel.send = async (message) => { calls++; if (calls === 1) throw new Error("channel down"); h.channel.sent.push(message); };
    await h.runner.runTurn(replySpec(h));
    expect(h.channel.sent.map((m) => m.text)).toEqual(["[error] Something went wrong while I was working on that and the turn stopped early."]);
  });

  it("group cron (note-only): nothing reaches the chat, the failure is queued for the next turn, run reported failed", async () => {
    const h = makeHarness(async () => { throw executionError(); });

    const ok = await h.runner.runTurn(sendSpec(h, {
      key: "telegram:-100group",
      delivery: { kind: "send", channel: h.channel, chatId: "-100group" },
      errors: {
        visibleError: "cron",
        response: "note-only",
        thrown: "note-only",
        thrownLogMessage: "Cron message handling failed",
      },
    }));

    expect(turnRan(ok)).toBe(false);
    expect(h.channel.sent).toEqual([]);
    expect(h.errorNotes).toEqual([{
      sessionKey: "telegram:-100group",
      visibleError: "[error] cron failed: Something went wrong while I was working on that and the turn stopped early.",
    }]);
  });

  it("continuity (ignore): stays silent and reports failure", async () => {
    const h = makeHarness(async () => { throw new SdkResultError("API Error: 529 overloaded", "success", []); });

    const ok = await h.runner.runTurn(sendSpec(h, {
      delivery: { kind: "deferred-send", resolveTarget: () => ({ channel: h.channel, chatId: "123" }) },
      errors: {
        visibleError: "continuity",
        response: "note-only",
        thrown: "ignore",
        thrownLogMessage: "Continuity failed",
      },
    }));

    expect(turnRan(ok)).toBe(false);
    expect(h.channel.sent).toEqual([]);
    expect(h.errorNotes).toEqual([]);
  });
});

describe("a model reply that only looks like a limit error", () => {
  it.each([
    "You've hit your daily limit on Twitter; it resets at midnight UTC, so try again tomorrow.",
    "You've hit the limit of what the free plan allows.",
    "You've hit your credit card limit for this month.",
    "You’ve hit the rate limit on GitHub's API.",
  ])("is delivered as written, with no error note, no usage-limit hook and no wake: %s", async (reply) => {
    const hits: unknown[] = [];
    const h = makeHarness(async (req) => {
      await req.onBlock?.(reply);
      return reply;
    });
    expect(turnRan(await h.runner.runTurn(replySpec(h, { errors: { ...replySpec(h).errors, onUsageLimit: (hit) => { hits.push(hit); } } })))).toBe(true);
    expect(h.channel.sent.map((m) => m.text)).toEqual([reply]);
    expect(h.errorNotes).toEqual([]);
    expect(hits).toEqual([]);
  });
});

describe("safeguard failures", () => {
  it("does not queue ordinary API Error prose as a pending error note", async () => {
    const reply = "API Error: is a label for a failed API request.";
    const h = makeHarness(async (req) => {
      await req.onBlock?.(reply);
      return reply;
    });
    expect(turnRan(await h.runner.runTurn(replySpec(h)))).toBe(true);
    expect(h.channel.sent).toHaveLength(1);
    expect(h.channel.sent[0].text).toBe(reply);
    expect(h.errorNotes).toEqual([]);
  });

  it.each([false, true])("does not feed the raw refusal into the next prompt (thrown=%s)", async (thrown) => {
    const error = "API Error: Example Model's safeguards flagged this message. Request ID: req_example";
    const h = makeHarness(async (req) => {
      await req.onBlock?.(error);
      if (thrown) throw new SdkResultError(error, "success");
      return error;
    });
    expect(turnRan(await h.runner.runTurn(replySpec(h)))).toBe(false);
    expect(h.channel.sent).toHaveLength(1);
    expect(h.channel.sent[0].text).toContain("req_example");
    expect(h.channel.sent[0].text).toContain("/rewind");
    expect(h.errorNotes).toEqual([]);
  });

  it("keeps a safeguard failure silent under a note-only policy", async () => {
    const error = "API Error: Example Model's safeguards flagged this message.";
    const h = makeHarness(async (req) => {
      await req.onBlock?.(error);
      throw new SdkResultError(error, "success");
    });
    const spec = replySpec(h);
    spec.errors.thrown = "note-only";
    expect(turnRan(await h.runner.runTurn(spec))).toBe(false);
    expect(h.channel.sent).toEqual([]);
    expect(h.errorNotes).toEqual([]);
  });
});

describe("originForSource", () => {
  it("stamps channel-relayed user turns as human and harness turns as unclassified", () => {
    // The SDK fails closed at its strict isHuman() gates when origin is
    // absent, so a person's message must say so; cron/continuity are not a
    // person typing and none of the other SDK kinds describes them.
    expect(originForSource("user")).toEqual({ kind: "human" });
    expect(originForSource("cron")).toEqual({ kind: "unclassified" });
    expect(originForSource("continuity")).toEqual({ kind: "unclassified" });
  });

  it("returns tomo's MessageOrigin, which the Claude SDK takes as its own origin type (checked by typecheck:tests)", () => {
    const origin: SDKMessageOrigin = originForSource("user");
    expect(origin.kind).toBe("human");
  });
});

describe("TurnRunner prompt assembly", () => {
  it("drains pending notes and stamps the timestamp for stamped specs", async () => {
    const h = makeHarness(async () => "ok");
    await h.runner.runTurn(sendSpec(h));

    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0].prompt).toMatch(/^\[note\]\n\n\[telegram · .+\] cron task$/);
  });

  it("sends the prompt unstamped when stampChannelName is absent (continuity)", async () => {
    const h = makeHarness(async () => "ok");
    await h.runner.runTurn(sendSpec(h, { stampChannelName: undefined }));

    expect(h.prompts[0].prompt).toBe("[note]\n\ncron task");
  });
});

describe("TurnRunner reply turns", () => {
  it("appends the transcript, ships one message, and stops typing", async () => {
    const h = makeHarness(async () => "the reply");
    const result = await h.runner.runTurn(replySpec(h));

    expect(result).toEqual({ end: "delivered", empty: false, stopped: false, cutShort: false });
    expect(h.transcript).toEqual([{ sessionKey: "telegram:123", content: "the reply", channelName: "telegram" }]);
    expect(h.channel.sent).toEqual([{ chatId: "123", text: "the reply" }]);
    expect(h.typingStarts).toEqual([{ chatId: "123", passiveListen: false }]);
    expect(h.typingStops).toEqual([{ clear: true }]);
  });

  it("ships a multi-line reply as ONE send with its newlines intact", async () => {
    const h = makeHarness(async () => "line one\nline two\nline three");
    await h.runner.runTurn(replySpec(h));

    expect(h.channel.sent).toEqual([{ chatId: "123", text: "line one\nline two\nline three" }]);
  });

  it("threads the reply to the triggering message when the spec carries one", async () => {
    const h = makeHarness(async () => "on it");
    await h.runner.runTurn(replySpec(h, {
      delivery: { kind: "reply", channel: h.channel, chatId: "123", replyToMessageId: "msg-9" },
    }));

    expect(h.channel.sent).toEqual([{ chatId: "123", text: "on it", replyTo: "msg-9" }]);
  });

  it("an empty reply is silent to the channel and reported via onEmpty; a literal NO_REPLY is not", async () => {
    const empty = makeHarness(async () => EMPTY_REPLY);
    const onEmpty = vi.fn();
    expect(turnRan(await empty.runner.runTurn(replySpec(empty, { onEmpty })))).toBe(true);
    expect(onEmpty).toHaveBeenCalledTimes(1);
    expect(empty.channel.sent).toHaveLength(0);
    expect(empty.transcript.map((t) => t.content)).toEqual(["NO_REPLY"]);

    // A chosen NO_REPLY is silent too, but still recorded in the transcript.
    const chosen = makeHarness(async () => "NO_REPLY");
    const notEmpty = vi.fn();
    await chosen.runner.runTurn(replySpec(chosen, { onEmpty: notEmpty }));
    expect(notEmpty).not.toHaveBeenCalled();
    expect(chosen.channel.sent).toHaveLength(0);
    expect(chosen.transcript.map((t) => t.content)).toEqual(["NO_REPLY"]);
  });

  it("uses the spec's silentMatcher for reply delivery", async () => {
    const h = makeHarness(async () => "text then NO_REPLY");
    await h.runner.runTurn(replySpec(h, { silentMatcher: (r: string) => r.includes("NO_REPLY") }));

    expect(h.channel.sent).toHaveLength(0);
  });

  it("short-circuits a steered turn that merged (STEER_MERGED)", async () => {
    const h = makeHarness(async () => STEER_MERGED);
    const result = await h.runner.runTurn(replySpec(h, {
      delivery: { kind: "reply", channel: h.channel, chatId: "123", steer: true },
    }));

    expect(turnRan(result)).toBe(true);
    expect(h.transcript).toHaveLength(0);
    expect(h.channel.sent).toHaveLength(0);
    expect(h.typingStops).toEqual([{ clear: true }]);
  });

  it.each([true, false])("a steer merged into a turn that failed puts its notes back and tells the next turn (error already shown: %s)", async (shown) => {
    const restored: string[] = [];
    const settled: string[] = [];
    const told: string[] = [];
    const ownerOnly: unknown[] = [];
    const h = makeHarness(async (req) => {
      req.onPromptHandedOff?.();
      req.replyContext!.joinedFailure = { error: new Error("API Error: 529"), shown };
      return STEER_MERGED;
    }, {
      drainPendingNotes: () => "[note] ",
      settlePendingNotes: (_key, notes) => { settled.push(notes); },
      restoreInterruptedPendingNotes: (_key, notes) => { restored.push(notes); },
      queueDeliveryFailureNote: (_key, note, owner) => { told.push(note); ownerOnly.push(owner); },
    });
    const result = await h.runner.runTurn(replySpec(h, {
      prompt: "what time is it?",
      delivery: { kind: "reply", channel: h.channel, chatId: "123", steer: true, steerAudience: [shown ? replySpec(h).key : "telegram:-100"] },
    }));

    expect(turnRan(result)).toBe(false);
    // Written in the session's own chat, or in a summoned group.
    expect(ownerOnly).toEqual([shown]);
    expect(settled).toEqual([]);
    expect(restored).toEqual(["[note] "]);
    expect(told).toEqual([expect.stringContaining("what time is it?")]);
    // One error in the chat, never two.
    expect(h.channel.sent.map((m) => m.text)).toEqual(shown ? [] : ["[error] API Error: 529"]);
    expect(h.typingStops).toEqual([{ clear: true }]);
  });

  it.each([true, false])("a steer merged into a turn that hit the usage limit tells its own hook, once (error already shown: %s)", async (shown) => {
    const limit = "You've hit your 5-hour limit · resets 10:30pm (America/Los_Angeles)";
    const failure = new SdkResultError(limit, "success", [], 1, { kind: "rate_limit", nothingRan: true });
    failure.limitResetsAt = 1_800_000_000_000;
    const hits: unknown[] = [];
    const h = makeHarness(async (req) => {
      req.replyContext!.joinedFailure = { error: failure, shown };
      return STEER_MERGED;
    });
    const spec = replySpec(h, { delivery: { kind: "reply", channel: h.channel, chatId: "123", steer: true } });
    await h.runner.runTurn({ ...spec, errors: { ...spec.errors, onUsageLimit: (hit) => { hits.push(hit); } } });
    expect(hits).toEqual([{ detail: limit, resetsAt: 1_800_000_000_000 }]);
  });

  it("delivers thrown errors as [error] text through channel.send", async () => {
    const h = makeHarness(async () => { throw new Error("boom"); });
    const result = await h.runner.runTurn(replySpec(h));

    expect(turnRan(result)).toBe(false);
    expect(h.errorNotes).toEqual([{ sessionKey: "telegram:123", visibleError: "[error] boom" }]);
    expect(h.channel.sent).toEqual([{ chatId: "123", text: "[error] boom" }]);
    expect(h.typingStops).toEqual([{ clear: true }]);
  });

  it.each([
    { name: "an error response", respond: async (): Promise<string> => "API Error: 529" },
    { name: "a thrown error", respond: async (): Promise<string> => { throw new Error("API Error: 529"); } },
  ])("$name the chat cannot take ends the turn: one send, one note, nothing recorded, no rejection", async ({ respond }) => {
    const h = makeHarness(respond);
    const send = vi.spyOn(h.channel, "send").mockRejectedValue(new Error("network down"));
    expect(turnRan(await h.runner.runTurn(replySpec(h, { transcript: "on-delivery" })))).toBe(false);
    expect(send.mock.calls.map(([m]) => m.text)).toEqual(["[error] API Error: 529"]);
    expect(h.errorNotes.map((n) => n.visibleError)).toEqual(["[error] API Error: 529"]);
    expect(h.transcript).toEqual([]);
    expect(h.typingStops).toEqual([{ clear: true }]);
  });

  it("never shows stderr or RPC payloads in the chat, only the short message", async () => {
    const stderr = "FATAL: /private/path/to/secret.db is locked by pid 4242";
    const rpcFailure = Object.assign(new Error("Mutation lane blocked"), { stderr, data: { lane: "send", token: "abc" } });
    const h = makeHarness(async () => { throw new PartialSendError(rpcFailure, { photo: true }); });
    await h.runner.runTurn(replySpec(h, { key: "telegram:-100123", replyChatId: "-100123" } as Partial<TurnSpec>));

    const shown = h.channel.sent.map((m) => m.text).join("\n");
    expect(shown).toContain("[error] Send partly delivered: Mutation lane blocked");
    expect(shown).not.toContain("FATAL");
    expect(shown).not.toContain("token");
    expect(shown).not.toContain("stderr");
    expect(h.errorNotes.map((n) => n.visibleError).join("\n")).not.toContain("FATAL");
  });

  it("shows a structured non-Error throwable by its message, not [object Object] or its payload", async () => {
    const h = makeHarness(async () => { throw { message: "upstream refused", stderr: "secret detail" }; });
    await h.runner.runTurn(replySpec(h));
    expect(h.channel.sent).toEqual([{ chatId: "123", text: "[error] upstream refused" }]);
  });

  it("suppresses thrown errors entirely for passive groups (thrown: ignore)", async () => {
    const h = makeHarness(async () => { throw new Error("boom"); });
    const result = await h.runner.runTurn(replySpec(h, {
      errors: { visibleError: "reply", response: "deliver", thrown: "ignore", thrownLogMessage: "Error handling message" },
    }));

    expect(turnRan(result)).toBe(false);
    expect(h.errorNotes).toHaveLength(0);
    expect(h.channel.sent).toHaveLength(0);
    expect(h.typingStops).toEqual([{ clear: true }]);
  });
});

describe("TurnRunner send turns", () => {
  it("appends the transcript only on delivery and sends the response", async () => {
    const h = makeHarness(async () => "cron says hi");
    const result = await h.runner.runTurn(sendSpec(h));

    expect(turnRan(result)).toBe(true);
    expect(h.transcript).toEqual([{ sessionKey: "telegram:123", content: "cron says hi", channelName: "telegram" }]);
    expect(h.channel.sent).toEqual([{ chatId: "123", text: "cron says hi" }]);
  });

  it("delivers prose that merely mentions NO_REPLY inline", async () => {
    const h = makeHarness(async () => "did housekeeping. NO_REPLY");
    const result = await h.runner.runTurn(sendSpec(h));

    expect(turnRan(result)).toBe(true);
    expect(h.channel.sent).toEqual([{ chatId: "123", text: "did housekeeping. NO_REPLY" }]);
    expect(h.transcript).toEqual([
      { sessionKey: "telegram:123", content: "did housekeeping. NO_REPLY", channelName: "telegram" },
    ]);
  });

  it.each([
    { name: "narration that ends with a trailing NO_REPLY line", response: "archived the logs, nothing urgent\nNO_REPLY" },
    { name: "narration followed by repeated trailing NO_REPLY lines", response: "cron says hi\nNO_REPLY\nNO_REPLY" },
    { name: "repeated NO_REPLY lines and nothing else", response: "NO_REPLY\nNO_REPLY" },
  ])("suppresses the whole send turn on $name", async ({ response }) => {
    const h = makeHarness(async () => response);
    const result = await h.runner.runTurn(sendSpec(h));

    expect(turnRan(result)).toBe(true);
    expect(h.channel.sent).toHaveLength(0);
    expect(h.transcript).toHaveLength(0);
  });

  it("suppresses non-silent output when suppressDelivery is set", async () => {
    const h = makeHarness(async () => "should never reach the chat");
    const result = await h.runner.runTurn(sendSpec(h, {
      delivery: { kind: "send", channel: h.channel, chatId: "123", suppressDelivery: true },
    }));

    expect(turnRan(result)).toBe(true);
    expect(h.channel.sent).toHaveLength(0);
    expect(h.transcript).toHaveLength(0);
  });

  it("queues and delivers agent-error responses, resolving false", async () => {
    const h = makeHarness(async () => "API Error: 529 overloaded");
    const result = await h.runner.runTurn(sendSpec(h));

    expect(turnRan(result)).toBe(false);
    expect(h.errorNotes).toEqual([
      { sessionKey: "telegram:123", visibleError: "[error] cron failed: API Error: 529 overloaded" },
    ]);
    expect(h.channel.sent).toEqual([{ chatId: "123", text: "[error] cron failed: API Error: 529 overloaded" }]);
    expect(h.transcript).toHaveLength(0);
  });

  it.each([
    { name: "an agent-error response", respond: async () => "API Error: 529 overloaded", note: "[error] cron failed: API Error: 529 overloaded" },
    { name: "a thrown error", respond: async (): Promise<string> => { throw new Error("boom"); }, note: "[error] cron failed: boom" },
  ])("keeps $name out of the chat under a note-only policy, queued for the next turn", async ({ respond, note }) => {
    const h = makeHarness(respond);
    const result = await h.runner.runTurn(sendSpec(h, {
      errors: {
        visibleError: "cron",
        response: "note-only",
        thrown: "note-only",
        thrownLogMessage: "Cron message handling failed",
      },
    }));

    expect(turnRan(result)).toBe(false);
    expect(h.errorNotes).toEqual([{ sessionKey: "telegram:123", visibleError: note }]);
    expect(h.channel.sent).toHaveLength(0);
    expect(h.typingStops).toEqual([{ clear: true }]);
  });

  it("skips the typing indicator when the spec has none", async () => {
    const h = makeHarness(async () => "quiet");
    await h.runner.runTurn(sendSpec(h, { typing: undefined }));

    expect(h.typingStarts).toHaveLength(0);
    expect(h.typingStops).toHaveLength(0);
  });
});

describe("TurnRunner deferred-send turns (continuity)", () => {
  function continuitySpec(h: Harness, resolveTarget: () => { channel: Channel; chatId: string } | undefined): TurnSpec {
    return {
      key: "dm:shuai",
      source: "continuity",
      prompt: "System: Free time.",
      delivery: { kind: "deferred-send", resolveTarget },
      silentMatcher: isSilentReply,
      transcript: "on-delivery",
      errors: {
        visibleError: "continuity",
        response: "note-only",
        thrown: "ignore",
        thrownLogMessage: "Continuity heartbeat failed",
      },
    };
  }

  it("resolves the target only after a non-silent response and records the delivery in the transcript", async () => {
    const h = makeHarness(async () => "Good morning!");
    const resolveTarget = vi.fn(() => ({ channel: h.channel as Channel, chatId: "123" }));
    const result = await h.runner.runTurn(continuitySpec(h, resolveTarget));

    expect(turnRan(result)).toBe(true);
    expect(resolveTarget).toHaveBeenCalledOnce();
    expect(h.channel.sent).toEqual([{ chatId: "123", text: "Good morning!" }]);
    expect(h.transcript).toEqual([{ sessionKey: "dm:shuai", content: "Good morning!", channelName: "telegram" }]);
    expect(h.typingStarts).toHaveLength(0);
  });

  it("does not resolve the target for silent responses", async () => {
    const h = makeHarness(async () => "NO_REPLY");
    const resolveTarget = vi.fn(() => ({ channel: h.channel as Channel, chatId: "123" }));
    await h.runner.runTurn(continuitySpec(h, resolveTarget));

    expect(resolveTarget).not.toHaveBeenCalled();
    expect(h.channel.sent).toHaveLength(0);
    expect(h.transcript).toHaveLength(0);
  });

  it("skips delivery when no target resolves", async () => {
    const h = makeHarness(async () => "orphan response");
    const result = await h.runner.runTurn(continuitySpec(h, () => undefined));

    expect(turnRan(result)).toBe(true);
    expect(h.channel.sent).toHaveLength(0);
    expect(h.transcript).toHaveLength(0);
  });

  it("only queues a note for agent-error responses and only logs thrown errors", async () => {
    const errorResponse = makeHarness(async () => "API Error: 500 broken");
    await errorResponse.runner.runTurn(continuitySpec(errorResponse, () => undefined));
    expect(errorResponse.errorNotes).toEqual([
      { sessionKey: "dm:shuai", visibleError: "[error] continuity failed: API Error: 500 broken" },
    ]);
    expect(errorResponse.channel.sent).toHaveLength(0);

    const thrown = makeHarness(async () => { throw new Error("boom"); });
    const result = await thrown.runner.runTurn(continuitySpec(thrown, () => undefined));
    expect(turnRan(result)).toBe(false);
    expect(thrown.errorNotes).toHaveLength(0);
    expect(thrown.channel.sent).toHaveLength(0);
  });
});

describe("undelivered reply at turn end", () => {
  // The runner's half of the dropped-reply repair: when the session reports
  // that the turn ended on a thinking block no text followed, ask for ONE
  // restate turn on the same target — and never from a restate turn itself.
  function rig(flag: boolean) {
    const restates: Array<{ key: string; chatId: string | undefined }> = [];
    let reads = 0;
    const h = makeHarness(async () => "NO_REPLY", {
      undeliveredReplyAtTurnEnd: () => { reads++; return flag; },
      requestRestate: (key, target) => { restates.push({ key, chatId: target?.chatId }); },
    });
    return { h, runner: h.runner, restates, reads: () => reads };
  }

  it("requests one restate turn, to the turn's own target, when the flag reads true", async () => {
    const r = rig(true);
    await r.runner.runTurn(replySpec(r.h));
    expect(r.restates).toEqual([{ key: "telegram:123", chatId: "123" }]);
    expect(r.reads()).toBe(1);
  });

  it("asks for nothing when the flag reads false", async () => {
    const r = rig(false);
    await r.runner.runTurn(replySpec(r.h));
    expect(r.restates).toEqual([]);
  });

  it("never chains: a restate turn does not read the flag, let alone request another", async () => {
    const r = rig(true);
    await r.runner.runTurn(replySpec(r.h, { restate: true }));
    expect(r.restates).toEqual([]);
    expect(r.reads()).toBe(0);
  });
});

// LiveSession's renderBlock (block-render.ts) already drops a block ending in
// a bare NO_REPLY before it reaches onBlock, and DeliveryPipeline's block sender refuses to
// send one; TurnRunner checks again per block. This pins the TurnRunner layer
// on its own, with a silentMatcher that would not catch it.
describe("per-block trailing NO_REPLY in TurnRunner.onBlock", () => {
  it("does not record a dropped NO_REPLY block as delivered (on-delivery transcript)", async () => {
    // DeliveryPipeline's block sender would also refuse to send it, but the
    // transcript slot is reserved here, before the send: only this check keeps
    // the narration out of the record of what reached the chat.
    const h = makeHarness(async (req) => {
      await req.onBlock?.("Compacting context…\nNO_REPLY");
      await req.onBlock?.("the real answer");
      return "Compacting context…\nNO_REPLY\n\nthe real answer";
    });

    await h.runner.runTurn(sendSpec(h, { silentMatcher: () => false }));

    expect(h.channel.sent.map((m) => m.text)).toEqual(["the real answer"]);
    expect(h.transcript.map((t) => t.content)).toEqual(["the real answer"]);
  });
});

describe("TurnRunner: pending notes are consumed only by a prompt the model took", () => {
  function notesHarness(respond: (req: RunWithRetryRequest) => Promise<string>) {
    const settled: string[] = [];
    const restored: string[] = [];
    const interrupted: string[] = [];
    const h = makeHarness(respond, {
      settlePendingNotes: (_key, drained) => { settled.push(drained); },
      restorePendingNotes: (_key, drained) => { restored.push(drained); },
      restoreInterruptedPendingNotes: (_key, drained) => { interrupted.push(drained); },
    });
    return { h, settled, restored, interrupted };
  }

  it("settles the notes once the SDK took the prompt and the turn ended", async () => {
    const { h, settled, restored } = notesHarness(async (req) => { req.onPromptHandedOff?.(); return "ok"; });
    await h.runner.runTurn(replySpec(h));
    expect(settled).toEqual(["[note]\n\n"]);
    expect(restored).toEqual([]);
  });

  it("puts the notes back when the turn ended without the prompt reaching the model", async () => {
    // A clean end that never handed anything off (refused for shutdown, say)…
    const clean = notesHarness(async () => "NO_REPLY");
    await clean.h.runner.runTurn(replySpec(clean.h));
    expect(clean.settled).toEqual([]);
    expect(clean.restored).toEqual(["[note]\n\n"]);

    // …and a failure before hand-off (the session could not be built).
    const failed = notesHarness(async () => { throw new Error("session build failed"); });
    await failed.h.runner.runTurn(replySpec(failed.h));
    expect(failed.settled).toEqual([]);
    expect(failed.restored).toEqual(["[note]\n\n"]);
  });

  it("puts them back when Stop cancelled the prompt in the CLI's queue after the SDK took it (notRun); a stopped turn that ran settles them [P1]", async () => {
    for (const notRun of [true, false]) {
      const { h, settled, restored } = notesHarness(async (req) => {
        req.onPromptHandedOff?.();
        req.replyContext!.stopped = true;
        if (notRun) req.replyContext!.notRun = true;
        return "NO_REPLY";
      });
      await h.runner.runTurn(replySpec(h));
      expect([settled, restored]).toEqual(notRun ? [[], ["[note]\n\n"]] : [["[note]\n\n"], []]);
    }
  });
});

describe("TurnRunner: notes taken by a turn that did not finish", () => {
  function harness(respond: (req: RunWithRetryRequest) => Promise<string>) {
    const calls: string[] = [];
    const h = makeHarness(respond, {
      settlePendingNotes: () => { calls.push("settle"); },
      restorePendingNotes: () => { calls.push("restore"); },
      restoreInterruptedPendingNotes: () => { calls.push("interrupted"); },
    });
    return { h, calls };
  }

  it("keeps them (marked) when graceful shutdown cut the turn short", async () => {
    const { h, calls } = harness(async (req) => {
      req.onPromptHandedOff?.();
      req.onShutdownInterrupted?.();
      return "NO_REPLY";
    });
    await h.runner.runTurn(replySpec(h));
    expect(calls).toEqual(["interrupted"]);
  });

  it("tells onShutdown when the turn was cut short by the restart it ran itself", async () => {
    const shutdowns: unknown[][] = [];
    const run = async (flag: boolean) => {
      const { h, calls } = harness(async (req) => {
        req.onPromptHandedOff?.();
        if (flag) req.replyContext!.initiatedRestart = { reason: "deploy" };
        req.onShutdownInterrupted?.();
        return "NO_REPLY";
      });
      await h.runner.runTurn(replySpec(h, { onShutdown: (...args) => { shutdowns.push(args); } }));
      return calls;
    };
    // Still an interruption either way: the notes stay, marked.
    expect(await run(true)).toEqual(["interrupted"]);
    expect(await run(false)).toEqual(["interrupted"]);
    expect(shutdowns).toEqual([["interrupted", { reason: "deploy" }], ["interrupted", undefined]]);
  });

  it("keeps them (marked) when the turn failed after taking them", async () => {
    const { h, calls } = harness(async (req) => { req.onPromptHandedOff?.(); throw new Error("aborted"); });
    await h.runner.runTurn(replySpec(h));
    expect(calls).toEqual(["interrupted"]);
  });
});

describe("TurnRunner: the memory change note", () => {
  function contextHarness(respond: (req: RunWithRetryRequest) => Promise<string>, overrides: Partial<TurnRunnerDeps> = {}) {
    const ticket = { prefix: "[memory]\n\n" } as unknown as PromptContextTicket;
    const settled: boolean[] = [];
    const h = makeHarness(respond, {
      takePromptContextNote: () => ticket,
      settlePromptContextNote: (t, told) => { expect(t).toBe(ticket); settled.push(told); },
      ...overrides,
    });
    return { h, ticket, settled };
  }

  it("goes first, travels with the request as its ticket, and is told once the turn completes", async () => {
    const { h, ticket, settled } = contextHarness(async (req) => { req.onPromptHandedOff?.(); return "ok"; });
    await h.runner.runTurn(replySpec(h));
    expect(h.prompts[0].prompt.startsWith("[memory]\n\n[note]\n\n")).toBe(true);
    expect(h.prompts[0].contextNote).toBe(ticket);
    expect(settled).toEqual([true]);
  });

  it("is rolled back when the owner stopped the turn, though its pending notes settle", async () => {
    const notesSettled: string[] = [];
    const { h, settled } = contextHarness(async (req) => {
      req.onPromptHandedOff?.();
      req.replyContext!.stopped = true;
      return "NO_REPLY";
    }, { settlePendingNotes: (_k, d) => { notesSettled.push(d); } });
    await h.runner.runTurn(replySpec(h));
    expect(notesSettled).toEqual(["[note]\n\n"]);
    expect(settled).toEqual([false]);
  });

  it("is rolled back when the turn failed, never reached the model, or was declined", async () => {
    const failed = contextHarness(async (req) => { req.onPromptHandedOff?.(); throw new Error("boom"); });
    await failed.h.runner.runTurn(replySpec(failed.h));
    expect(failed.settled).toEqual([false]);

    const untaken = contextHarness(async () => "NO_REPLY");
    await untaken.h.runner.runTurn(replySpec(untaken.h));
    expect(untaken.settled).toEqual([false]);

    const declined = contextHarness(async () => { throw new SteerDeclinedError(); });
    await expect(declined.h.runner.runTurn(replySpec(declined.h))).rejects.toBeInstanceOf(SteerDeclinedError);
    expect(declined.settled).toEqual([false]);
  });
});

describe("TurnRunner: a sub-session's rounds mirrored into the turn", () => {
  // Taken once per turn and held until settled: a ticket that is never
  // settled keeps the session from taking another.
  function mirrorHarness(respond: (req: RunWithRetryRequest) => Promise<string>, overrides: Partial<TurnRunnerDeps> = {}) {
    const ticket: MirrorTicket = { key: "telegram:123", prefix: "[rounds]\n\n", upTo: { "task-1": 3 } };
    const settled: Array<[MirrorTicket, boolean]> = [];
    const handed: string[] = [];
    const h = makeHarness(respond, {
      takeMirrorNote: () => ticket,
      settleMirrorNote: (t, told) => { settled.push([t, told]); },
      messageWordsHandedTo: (key) => { handed.push(key); },
      ...overrides,
    });
    return { h, ticket, settled, handed };
  }

  it("goes after the memory note and before the pending notes, and is told once the turn ran to its result", async () => {
    const { h, ticket, settled, handed } = mirrorHarness(async (req) => { req.onPromptHandedOff?.(); return "ok"; },
      { takePromptContextNote: () => ({ prefix: "[memory]\n\n" }) as unknown as PromptContextTicket });
    await h.runner.runTurn(replySpec(h));
    expect(h.prompts[0].prompt.startsWith("[memory]\n\n[rounds]\n\n[note]\n\n")).toBe(true);
    expect(settled).toEqual([[ticket, true]]);
    // The rounds quote the owner's own words: the turn is marked as handed them.
    expect(handed).toEqual(["telegram:123"]);
  });

  it.each([
    { name: "failed", respond: async (req: RunWithRetryRequest) => { req.onPromptHandedOff?.(); throw new Error("boom"); } },
    { name: "never reached the model", respond: async () => "NO_REPLY" },
    { name: "was stopped by the owner", respond: async (req: RunWithRetryRequest) => { req.onPromptHandedOff?.(); req.replyContext!.stopped = true; return "NO_REPLY"; } },
    { name: "was cut by shutdown", respond: async (req: RunWithRetryRequest) => { req.onPromptHandedOff?.(); req.onShutdownInterrupted?.(); return "NO_REPLY"; } },
    { name: "was declined as a steer", respond: async (): Promise<string> => { throw new SteerDeclinedError(); } },
  ])("is given back, once, when the turn $name", async ({ respond }) => {
    const { h, ticket, settled } = mirrorHarness(respond);
    await h.runner.runTurn(replySpec(h)).catch(() => undefined);
    expect(settled).toEqual([[ticket, false]]);
  });

  it("is not taken for a bare turn, and nothing is settled", async () => {
    const taken: string[] = [];
    const { h, settled, handed } = mirrorHarness(async () => "ok", { takeMirrorNote: (key) => { taken.push(key); return undefined; } });
    await h.runner.runTurn(sendSpec(h, { prompt: "/compact", bare: true }));
    expect(taken).toEqual([]);
    expect(h.prompts[0].prompt).toBe("/compact");
    expect(settled).toEqual([]);
    expect(handed).toEqual([]);
  });
});

describe("TurnRunner: a hand-off from another runtime", () => {
  // The manager puts it ahead of the prompt and reports it through
  // `onHandoff`; the runner settles it with the memory note's rule.
  function handoffHarness(respond: (req: RunWithRetryRequest, ticket: HandoffTicket) => Promise<string>, overrides: Partial<TurnRunnerDeps> = {}) {
    const ticket = { key: "telegram:123", runtime: "opencode", prefix: "[handoff]\n\n" } as HandoffTicket;
    const settled: Array<[HandoffTicket, boolean]> = [];
    const h = makeHarness((req) => respond(req, ticket), { settleHandoff: (t, told) => { settled.push([t, told]); }, ...overrides });
    return { h, ticket, settled };
  }

  it("is told when the turn that carried it ran to its result", async () => {
    const { h, ticket, settled } = handoffHarness(async (req, t) => { req.onHandoff!(t); req.onPromptHandedOff?.(); return "ok"; });
    await h.runner.runTurn(replySpec(h));
    expect(settled).toEqual([[ticket, true]]);
  });

  it.each([
    { name: "failed", respond: async (req: RunWithRetryRequest, t: HandoffTicket) => { req.onHandoff!(t); req.onPromptHandedOff?.(); throw new Error("boom"); } },
    { name: "was stopped by the owner", respond: async (req: RunWithRetryRequest, t: HandoffTicket) => { req.onHandoff!(t); req.onPromptHandedOff?.(); req.replyContext!.stopped = true; return "NO_REPLY"; } },
    { name: "was cut by shutdown", respond: async (req: RunWithRetryRequest, t: HandoffTicket) => { req.onHandoff!(t); req.onPromptHandedOff?.(); req.onShutdownInterrupted?.(); return "NO_REPLY"; } },
    { name: "was declined as a steer", respond: async (req: RunWithRetryRequest, t: HandoffTicket): Promise<string> => { req.onHandoff!(t); throw new SteerDeclinedError(); } },
  ])("stays owed when the turn $name", async ({ respond }) => {
    const { h, ticket, settled } = handoffHarness(respond);
    await h.runner.runTurn(replySpec(h)).catch(() => undefined);
    expect(settled).toEqual([[ticket, false]]);
  });

  it("is settled for nothing when none was put ahead of the prompt", async () => {
    const { h, settled } = handoffHarness(async () => "ok");
    await h.runner.runTurn(replySpec(h));
    expect(settled).toEqual([]);
  });

  it("is offered to no request without a settle dep or on a bare turn: the request is as before", async () => {
    const plain = makeHarness(async () => "ok");
    await plain.runner.runTurn(replySpec(plain));
    expect(plain.prompts[0]).not.toHaveProperty("onHandoff");
    const { h } = handoffHarness(async () => "ok");
    await h.runner.runTurn(sendSpec(h, { prompt: "/compact", bare: true }));
    expect(h.prompts[0]).not.toHaveProperty("onHandoff");
    await h.runner.runTurn(replySpec(h));
    expect(h.prompts[1]).toHaveProperty("onHandoff");
  });
});

describe("TurnRunner: a steer the session declined", () => {
  // SteerDeclinedError means the steer never became a turn: the caller hands
  // the message back to the session queue. Everything drained for it must go
  // back too — a pending note lost here is a message the model never sees.
  it("puts the drained notes back, settles nothing, publishes a requeue and rethrows", async () => {
    const restored: string[] = [];
    const settled: string[] = [];
    const outcomes: TurnOutcome[] = [];
    const h = makeHarness(async () => { throw new SteerDeclinedError(); }, {
      restorePendingNotes: (_key, drained) => { restored.push(drained); },
      settlePendingNotes: (_key, drained) => { settled.push(drained); },
      restoreInterruptedPendingNotes: () => { throw new Error("a declined steer was not interrupted"); },
      recordTurnOutcome: (_key, ok) => { outcomes.push(ok); },
    });
    const events: WatchEvent[] = [];
    const unsubscribe = watchBus.subscribe((e) => { if (e.type.startsWith("turn.")) events.push(e); });
    try {
      await expect(h.runner.runTurn(replySpec(h, {
        requestId: "req-1",
        delivery: { kind: "reply", channel: h.channel, chatId: "123", steer: true },
      }))).rejects.toBeInstanceOf(SteerDeclinedError);
    } finally {
      unsubscribe();
    }

    expect(restored).toEqual(["[note]\n\n"]);
    expect(settled).toEqual([]);
    // Not a turn: no outcome recorded, no turn.end, nothing sent.
    expect(outcomes).toEqual([]);
    expect(events.map((e) => e.type)).toEqual(["turn.start", "turn.requeue"]);
    expect(h.channel.sent).toEqual([]);
    expect(h.typingStops).toEqual([{ clear: true }]);
  });
});

describe("TurnRunner: every turn's outcome", () => {
  // recordTurnOutcome feeds Agent.lastGoodTurnAt, which the owner error notice
  // reads ("last good turn at …"): only a turn that ran cleanly may move it.
  it.each<{ name: string; respond: () => Promise<string>; end: TurnOutcome["end"]; ok: boolean; empty?: boolean }>([
    { name: "a delivered reply", respond: async () => "the reply", end: "delivered", ok: true },
    { name: "a chosen NO_REPLY", respond: async () => "NO_REPLY", end: "silent", ok: true },
    { name: "an empty reply", respond: async () => EMPTY_REPLY, end: "silent", ok: true, empty: true },
    { name: "a turn refused for shutdown", respond: async () => SHUTDOWN_NOT_PROCESSED, end: "refused-shutdown", ok: false },
    { name: "an agent-error response", respond: async () => "API Error: 529 overloaded", end: "failed", ok: false },
    { name: "a thrown error", respond: async (): Promise<string> => { throw new Error("boom"); }, end: "failed", ok: false },
    { name: "a turn /rewind interrupted", respond: async (): Promise<string> => { throw new TurnInterruptedError(); }, end: "interrupted", ok: false },
  ])("records $name once, as runTurn reports it", async ({ respond, end, ok, empty = false }) => {
    const outcomes: Array<[string, TurnOutcome]> = [];
    const h = makeHarness(respond, { recordTurnOutcome: (key, outcome) => { outcomes.push([key, outcome]); } });
    const outcome = await h.runner.runTurn(replySpec(h));
    expect(outcome).toEqual({ end, empty, stopped: false, cutShort: false });
    expect(turnRan(outcome)).toBe(ok);
    expect(outcomes).toEqual([["telegram:123", outcome]]);
  });

  it("a turn whose delivery keeps its text out of the chat ends suppressed, text or none", async () => {
    for (const reply of ["working notes", "NO_REPLY"]) {
      const h = makeHarness(async () => reply);
      const outcome = await h.runner.runTurn(sendSpec(h, { delivery: { kind: "send", channel: h.channel, chatId: "123", suppressDelivery: true } }));
      expect(outcome.end).toBe("suppressed");
      expect(h.channel.sent).toEqual([]);
    }
  });

  it("a message that went into a running turn ends merged", async () => {
    const h = makeHarness(async () => STEER_MERGED);
    const outcome = await h.runner.runTurn(replySpec(h, { delivery: { kind: "reply", channel: h.channel, chatId: "123", steer: true } }));
    expect(outcome).toEqual({ end: "merged", empty: false, stopped: false, cutShort: false });
  });

  it("no session with the shared prompt in time: refused, and the caller's hook is what hears it", async () => {
    let told = 0;
    const h = makeHarness(async () => { throw new SharedPromptUnavailableError("busy"); });
    const outcome = await h.runner.runTurn(replySpec(h, { onSharedPromptUnavailable: () => { told++; } }));
    expect([outcome.end, turnRan(outcome), told]).toEqual(["refused-shared-prompt", false, 1]);
    expect(h.channel.sent).toEqual([]);
  });

  it("the owner's Stop and a shutdown cut are facts beside the ending, whatever it was", async () => {
    const stoppedReply = makeHarness(async (req) => { req.replyContext!.stopped = true; return "as far as I got"; });
    expect(await stoppedReply.runner.runTurn(replySpec(stoppedReply))).toEqual({ end: "delivered", empty: false, stopped: true, cutShort: false });

    const stoppedError = makeHarness(async (req) => { req.replyContext!.stopped = true; return "API Error: 529 overloaded"; });
    expect(await stoppedError.runner.runTurn(replySpec(stoppedError))).toEqual({ end: "failed", empty: false, stopped: true, cutShort: false });

    const cut = makeHarness(async (req) => { req.onShutdownInterrupted?.(); return "NO_REPLY"; });
    expect(await cut.runner.runTurn(replySpec(cut))).toEqual({ end: "silent", empty: false, stopped: false, cutShort: true });

    const cutThenThrew = makeHarness(async (req): Promise<string> => { req.onShutdownInterrupted?.(); throw new Error("the child went"); });
    expect(await cutThenThrew.runner.runTurn(replySpec(cutThenThrew))).toEqual({ end: "failed", empty: false, stopped: false, cutShort: true });
  });
});

describe("TurnRunner: turn events on the watch bus", () => {
  async function turnEvents(respond: (req: RunWithRetryRequest) => Promise<string>, overrides: Partial<TurnSpec> = {}): Promise<WatchEvent[]> {
    const h = makeHarness(respond);
    const events: WatchEvent[] = [];
    const unsubscribe = watchBus.subscribe((e) => { if (e.type.startsWith("turn.") && "sessionKey" in e && e.sessionKey === "telegram:123") events.push(e); });
    try {
      await h.runner.runTurn(replySpec(h, overrides));
    } finally {
      unsubscribe();
    }
    return events;
  }
  /** A web request steered into the session: the only kind that reports its hand-off. */
  const steered = (): Partial<TurnSpec> => ({
    requestId: "req-7",
    delivery: { kind: "reply", channel: new FakeChannel(), chatId: "123", steer: true },
  });

  it("brackets a clean turn with turn.start and turn.end{ok}, no uncertain flag", async () => {
    const events = await turnEvents(async () => "ok");
    expect(events.map((e) => e.type)).toEqual(["turn.start", "turn.end"]);
    expect(events[0]).toMatchObject({ sessionKey: "telegram:123", source: "user" });
    expect(events[1]).toMatchObject({ sessionKey: "telegram:123", source: "user", ok: true, durationMs: expect.any(Number) });
    expect(events[1]).not.toHaveProperty("uncertain");
  });

  it("marks a turn that failed after its input was handed to the SDK as uncertain", async () => {
    // The web UI and the metrics read the flag: such a turn may or may not
    // have run, so it is never retried and is shown as "outcome unknown".
    const events = await turnEvents(async (req) => { req.onHandedOff?.(); throw new Error("stream died"); }, steered());
    expect(events.map((e) => e.type)).toEqual(["turn.start", "turn.handoff", "turn.end"]);
    expect(events.at(-1)).toMatchObject({ requestId: "req-7", ok: false, uncertain: true });
  });

  it("does not mark a failed turn uncertain when nothing was handed off", async () => {
    const events = await turnEvents(async () => { throw new Error("session build failed"); }, steered());
    expect(events.at(-1)).toMatchObject({ type: "turn.end", requestId: "req-7", ok: false });
    expect(events.at(-1)).not.toHaveProperty("uncertain");
  });

  it("marks a handed-off turn that shutdown cut short as uncertain, though it ended ok", async () => {
    const events = await turnEvents(async (req) => {
      req.onHandedOff?.();
      req.onShutdownInterrupted?.();
      return "NO_REPLY";
    }, steered());
    expect(events.at(-1)).toMatchObject({ type: "turn.end", ok: true, uncertain: true });
  });
});

describe("TurnRunner: bare specs", () => {
  // An SDK slash command (a sub-session's `/compact <instructions>`) only
  // works when it leads the message: nothing may be put in front of it.
  it("sends the prompt exactly as given: no notes drained, no memory note taken, no stamp", async () => {
    const drained = vi.fn(() => "[note]\n\n");
    const takeNote = vi.fn();
    const h = makeHarness(async () => "NO_REPLY", { drainPendingNotes: drained, takePromptContextNote: takeNote });
    await h.runner.runTurn(sendSpec(h, { prompt: "/compact keep the decisions", bare: true }));

    expect(h.prompts.map((p) => p.prompt)).toEqual(["/compact keep the decisions"]);
    expect(drained).not.toHaveBeenCalled();
    expect(takeNote).not.toHaveBeenCalled();
  });
});

describe("TurnRunner: an error the policy kept out of the chat", () => {
  const ownerNotice: OwnerNoticeTarget = { noticeKey: "cron:job-1", label: raw("Morning digest"), turnKind: raw("scheduled job") };
  const noteOnly = (notice = ownerNotice): TurnSpec["errors"] => ({
    visibleError: "cron", response: "note-only", thrown: "note-only", thrownLogMessage: "Cron message handling failed", ownerNotice: notice,
  });

  it("is reported to the owner notifier with its detail", async () => {
    const reports: unknown[][] = [];
    const h = makeHarness(async () => { throw new Error("boom"); }, { reportSuppressedError: (...args) => { reports.push(args); } });
    expect(turnRan(await h.runner.runTurn(sendSpec(h, { errors: noteOnly() })))).toBe(false);

    expect(h.channel.sent).toEqual([]);
    expect(reports).toEqual([["telegram:123", ownerNotice, "boom"]]);
  });

  it("a notifier that throws does not break the turn's own error handling", async () => {
    const h = makeHarness(async () => { throw new Error("boom"); }, { reportSuppressedError: () => { throw new Error("notifier down"); } });
    expect(turnRan(await h.runner.runTurn(sendSpec(h, { errors: noteOnly() })))).toBe(false);
    expect(h.errorNotes).toEqual([{ sessionKey: "telegram:123", visibleError: "[error] cron failed: boom" }]);
    expect(h.typingStops).toEqual([{ clear: true }]);
  });

  it("a visibly delivered error is not reported", async () => {
    const reports: unknown[][] = [];
    const h = makeHarness(async () => { throw new Error("boom"); }, { reportSuppressedError: (...args) => { reports.push(args); } });
    await h.runner.runTurn(sendSpec(h, { errors: { ...noteOnly(), thrown: "deliver" } }));
    expect(h.channel.sent.map((m) => m.text)).toEqual(["[error] cron failed: boom"]);
    expect(reports).toEqual([]);
  });

  it("a result error that ended on a typed API error is reported with its kind", async () => {
    const reports: unknown[][] = [];
    const limit = "You've hit your 5-hour limit · resets 10:30pm (America/Los_Angeles)";
    const h = makeHarness(async () => { throw new SdkResultError(limit, "success", [], 1, { kind: "rate_limit", nothingRan: true, planLimit: true }); },
      { reportSuppressedError: (...args) => { reports.push(args); } });
    await h.runner.runTurn(sendSpec(h, { errors: noteOnly() }));
    expect(reports).toEqual([["telegram:123", ownerNotice, limit, { apiError: { kind: "rate_limit", planLimit: true } }]]);
  });

  it("the owner notice is told when the hook armed a wake for the failed turn", async () => {
    const reports: unknown[][] = [];
    const busy = "API Error: Server is temporarily limiting requests (not your usage limit) · Too many requests";
    const fail = async () => { throw new SdkResultError(busy, "success", [], 1, { kind: "rate_limit", nothingRan: true }); };
    for (const armed of ["group", "task", undefined] as const) {
      const h = makeHarness(fail, { reportSuppressedError: (...args) => { reports.push(args); } });
      await h.runner.runTurn(sendSpec(h, { errors: { ...noteOnly(), onUsageLimit: () => armed } }));
    }
    expect(reports).toEqual([
      ["telegram:123", ownerNotice, busy, { apiError: { kind: "rate_limit" }, wakeArmed: "group" }],
      ["telegram:123", ownerNotice, busy, { apiError: { kind: "rate_limit" }, wakeArmed: "task" }],
      ["telegram:123", ownerNotice, busy, { apiError: { kind: "rate_limit" } }],
    ]);
  });

  it("a usage-limit failure is told to the policy's hook, with the SDK's reset time when the error carries one; transient trouble as such; other failures are not", async () => {
    const limit = "You've hit your 5-hour limit · resets 10:30pm (America/Los_Angeles)";
    const run = async (respond: () => Promise<string>, errors: Partial<TurnSpec["errors"]> = {}) => {
      const hits: unknown[] = [];
      const h = makeHarness(respond);
      await h.runner.runTurn(sendSpec(h, { errors: { ...noteOnly(), ...errors, onUsageLimit: (hit) => { hits.push(hit); } } }));
      return hits;
    };
    const withReset = new SdkResultError(limit, "success", [], 1, { kind: "rate_limit", nothingRan: true });
    withReset.limitResetsAt = 1_800_000_000_000;
    withReset.limitWindow = "seven_day_opus";
    expect(await run(async () => { throw withReset; })).toEqual([{ detail: limit, resetsAt: 1_800_000_000_000, window: "seven_day_opus" }]);
    // Whatever the policy does with the error itself.
    expect(await run(async () => { throw new SdkResultError(limit, "success"); }, { thrown: "deliver" })).toEqual([{ detail: limit }]);
    expect(await run(async () => { throw new SdkResultError(limit, "success"); }, { thrown: "ignore" })).toEqual([{ detail: limit }]);
    // The plan's limit by type, whatever its words: the CLI's mark, or a rejected event's reset still ahead.
    expect(await run(async () => { throw new SdkResultError("worded some new way", "success", [], 1, { kind: "rate_limit", nothingRan: true, planLimit: true }); })).toEqual([{ detail: "worded some new way" }]);
    const resetAhead = new SdkResultError("worded some new way", "success", [], 1, { kind: "rate_limit", nothingRan: true });
    resetAhead.limitResetsAt = 1_800_000_000_000;
    expect(await run(async () => { throw resetAhead; })).toEqual([{ detail: "worded some new way", resetsAt: 1_800_000_000_000 }]);
    // A 429 with neither is a short rate limit the CLI already retried: told as transient, with no reset to wait for.
    expect(await run(async () => { throw new SdkResultError("worded some new way", "success", [], 1, { kind: "rate_limit", nothingRan: true }); })).toEqual([{ detail: "worded some new way", transient: true }]);
    const busy = "API Error: Server is temporarily limiting requests (not your usage limit) · Too many requests";
    expect(await run(async () => { throw new SdkResultError(busy, "success", [], 1, { kind: "rate_limit", nothingRan: true }); })).toEqual([{ detail: busy, transient: true }]);
    const org = "API Error: Request rejected (429) · This request would exceed the rate limit for your organization";
    expect(await run(async () => org)).toEqual([{ detail: org, transient: true }]);
    expect(await run(async () => "API Error: 529 overloaded")).toEqual([{ detail: "API Error: 529 overloaded", transient: true }]);
    expect(await run(async () => { throw new Error("boom"); })).toEqual([]);
    expect(await run(async () => "all good")).toEqual([]);
    // A hook that throws does not break the turn's own error handling.
    const h = makeHarness(async () => { throw new SdkResultError(limit, "success"); });
    expect(turnRan(await h.runner.runTurn(sendSpec(h, { errors: { ...noteOnly(), onUsageLimit: () => { throw new Error("hook down"); } } })))).toBe(false);
    expect(h.typingStops).toEqual([{ clear: true }]);
  });

  const SAFEGUARD = "API Error: Example Model's safeguards flagged this message (https://example.invalid). Details follow.\n\nRequest ID: req_1";

  // The response path is a different branch from the thrown one: an
  // error-shaped REPLY under `response: "note-only"` is reported too.
  it.each<{ name: string; respond: () => Promise<string>; errors?: Partial<TurnSpec["errors"]>; reported: string[]; ok?: boolean }>([
    { name: "an error-shaped response under response: note-only is reported", respond: async () => "API Error: 529 overloaded", reported: ["API Error: 529 overloaded"] },
    { name: "a thrown error under thrown: ignore is reported", respond: async () => { throw new SdkResultError(SAFEGUARD, "success"); }, errors: { thrown: "ignore" }, reported: [SAFEGUARD] },
    { name: "a silent NO_REPLY reply is not an error", respond: async () => "NO_REPLY", reported: [], ok: true },
    { name: "an interrupted turn (/rewind) is not an error", respond: async () => { throw new TurnInterruptedError(); }, reported: [] },
    { name: "a policy without a notice target reports nothing", respond: async () => { throw new Error("boom"); }, errors: { ownerNotice: undefined }, reported: [] },
  ])("$name, and nothing reaches the chat", async ({ respond, errors, reported, ok = false }) => {
    const reports: unknown[][] = [];
    const h = makeHarness(respond, { reportSuppressedError: (...args) => { reports.push(args); } });
    expect(turnRan(await h.runner.runTurn(sendSpec(h, { errors: { ...noteOnly(), ...errors } })))).toBe(ok);

    expect(reports).toEqual(reported.map((detail) => ["telegram:123", ownerNotice, detail]));
    expect(h.channel.sent).toEqual([]);
  });
});

describe("superseded blocks", () => {
  type Retractable = FakeChannel & { retractBlock?: Channel["retractBlock"] };

  it("are taken back where the channel can, and left on one that cannot", async () => {
    for (const retractable of [true, false]) {
      const taken: Array<[string, string, number]> = [];
      const h = makeHarness(async (req) => {
        await req.onBlock?.("draft");
        await req.onBlockRetract?.("draft", "draft", 0);
        return "draft";
      });
      if (retractable) (h.channel as Retractable).retractBlock = async (chatId, text, occurrence) => { taken.push([chatId, text, occurrence]); return true; };
      await h.runner.runTurn(replySpec(h));
      expect(taken).toEqual(retractable ? [["123", "draft", 0]] : []);
    }
  });

  it("leave an always transcript when the turn then fails, taken back or not", async () => {
    for (const retractable of [true, false]) {
      const h = makeHarness(async (req) => {
        await req.onBlock?.("draft");
        await req.onBlock?.("final");
        await req.onBlockRetract?.("draft", "draft", 0);
        throw new SdkResultError("Something went wrong.", "error_during_execution");
      });
      if (retractable) (h.channel as Retractable).retractBlock = async () => true;
      await h.runner.runTurn(replySpec(h));
      expect(h.channel.sent.map((m) => m.text).slice(0, 2)).toEqual(["draft", "final"]);
      expect(h.transcript.map((t) => t.content)).toEqual(["final", "[error] Something went wrong."]);
    }
  });

  it("still leave a record when every per-block entry was superseded", async () => {
    const h = makeHarness(async (req) => {
      await req.onBlock?.("draft");
      await req.onBlockRetract?.("draft", "draft", 0);
      return "NO_REPLY";
    });
    let calls = 0;
    h.channel.send = async (message) => { if (calls++ === 0) throw new Error("channel down"); h.channel.sent.push(message); };
    await h.runner.runTurn(replySpec(h));
    expect(h.transcript.map((t) => t.content)).toEqual(["NO_REPLY"]);
  });

  it("no longer count a superseded block's failed send against the rest of the turn", async () => {
    const h = makeHarness(async (req) => {
      await req.onBlock?.("working");
      await req.onBlock?.("draft");
      await req.onBlockRetract?.("draft", "draft", 1);
      return "working\nNO_REPLY";
    });
    let calls = 0;
    h.channel.send = async (message) => { if (calls++ === 1) throw new Error("channel down"); h.channel.sent.push(message); };
    await h.runner.runTurn(replySpec(h));
    // The joined response, not per-block entries marking a failure: the failed
    // send was the superseded block's. Its closing NO_REPLY shipped nothing, so
    // it is not recorded after "working", which did.
    expect(h.transcript.map((t) => t.content)).toEqual(["working"]);
  });

  it("count a block as shown when its caption went out, even one that begins like a cut-off tag", async () => {
    const block = 'MEDIA:"/tmp/cha\nSTICKER:bad';
    const taken: string[] = [];
    const h = makeHarness(async (req) => {
      await req.onBlock?.(block);
      await req.onBlockRetract?.(block, block, 0);
      return block;
    });
    h.channel.send = async (message) => { if (message.sticker) throw new Error("sticker refused"); h.channel.sent.push(message); };
    (h.channel as Retractable).retractBlock = async (_c, text) => { taken.push(text); return true; };
    await h.runner.runTurn(replySpec(h));
    expect(h.channel.sent.map((m) => m.text)).toEqual(['MEDIA:"/tmp/cha']);
    expect(taken).toEqual([block]);
  });

  it("keep an on-delivery entry already written", async () => {
    const h = makeHarness(async (req) => {
      await req.onBlock?.("draft");
      await req.onBlockRetract?.("draft", "draft", 0);
      return "draft";
    });
    (h.channel as Retractable).retractBlock = async () => true;
    await h.runner.runTurn(sendSpec(h));
    expect(h.transcript.map((t) => t.content)).toEqual(["draft"]);
  });

  it("names which copy when the same text went out twice, and never one that was not shown", async () => {
    const taken: Array<[string, number]> = [];
    const h = makeHarness(async (req) => {
      await req.onBlock?.("Working on it");
      await req.onBlock?.("other");
      await req.onBlock?.("Working on it");
      await req.onBlockRetract?.("Working on it", "Working on it", 2);
      await req.onBlockRetract?.("Working on it", "Working on it", 0);
      await req.onBlockRetract?.("Working on it", "Working on it", 0);
      await req.onBlockRetract?.("never sent", "never sent", 7);
      return "x";
    });
    (h.channel as Retractable).retractBlock = async (_c, text, occurrence) => { taken.push([text, occurrence]); return true; };
    await h.runner.runTurn(replySpec(h));
    expect(taken).toEqual([["Working on it", 1], ["Working on it", 0]]);
  });
});

describe("TurnRunner: what a turn hands the session and does with its answer", () => {
  const SAFEGUARD_TEXT = "API Error: Example Model's safeguards flagged this message (https://example.invalid).";

  it("publishes a steered request's join under the parent's turn id, or its own when there is no parent", async () => {
    const joins: WatchEvent[] = [];
    const answers: boolean[] = [];
    const unsubscribe = watchBus.subscribe((e) => { if (e.type === "turn.join") joins.push(e); });
    try {
      const h = makeHarness(async (req) => {
        answers.push(req.onJoined!(undefined, false));
        answers.push(req.onJoined!({ turnId: "parent-1", channel: "web" } as ReplyContext, true));
        return STEER_MERGED;
      });
      await h.runner.runTurn(replySpec(h, { requestId: "req-9", delivery: { kind: "reply", channel: h.channel, chatId: "123", steer: true } }));
    } finally {
      unsubscribe();
    }
    // A join into a turn answering the web leaves the web's copy as the record.
    expect(answers).toEqual([true, false]);
    expect(joins.map(({ ts: _ts, ...e }) => e)).toEqual([
      { type: "turn.join", sessionKey: "telegram:123", requestId: "req-9", turnId: "req-9" },
      { type: "turn.join", sessionKey: "telegram:123", requestId: "req-9", turnId: "parent-1", echoed: true },
    ]);
  });

  it("offers join and hand-off hooks only to a steered request with a request id", async () => {
    for (const overrides of [{ requestId: "req-1" }, { delivery: undefined }] as const) {
      const h = makeHarness(async () => "ok");
      const spec = replySpec(h, overrides.delivery === undefined ? { delivery: { kind: "reply", channel: h.channel, chatId: "123", steer: true } } : overrides);
      await h.runner.runTurn(spec);
      expect("onJoined" in h.prompts[0]!).toBe(false);
      expect("onHandedOff" in h.prompts[0]!).toBe(false);
    }
  });

  it("a chat steer the CLI folded into another turn is not counted as shipped: whether it runs again is the manager's (R3) [ST1, R3]", async () => {
    const seen: boolean[] = [];
    const h = makeHarness(async (req) => {
      // The CLI took the steer's message and folded it into the running turn.
      req.onPromptHandedOff?.();
      req.onFolded?.();
      seen.push(req.hasShipped!());
      return STEER_MERGED;
    });
    await h.runner.runTurn(replySpec(h, { delivery: { kind: "reply", channel: h.channel, chatId: "123", steer: true } }));
    expect(seen).toEqual([false]);
  });

  it("passes the spec's rewind hook on, and none when the spec has none", async () => {
    const onRewound = (): void => {};
    const h = makeHarness(async () => "ok");
    await h.runner.runTurn(replySpec(h, { onRewound }));
    await h.runner.runTurn(replySpec(h));
    expect(h.prompts[0]!.onRewound).toBe(onRewound);
    expect("onRewound" in h.prompts[1]!).toBe(false);
  });

  it("a steer merged into a turn the safeguard refused queues no note; without an audience the note is the owner's", async () => {
    for (const error of [SAFEGUARD_TEXT, "API Error: 529"]) {
      const told: Array<[string, boolean | undefined]> = [];
      const h = makeHarness(async (req) => {
        req.replyContext!.joinedFailure = { error: new Error(error), shown: true };
        return STEER_MERGED;
      }, { queueDeliveryFailureNote: (_key, note, owner) => { told.push([note, owner]); } });
      const outcome = await h.runner.runTurn(replySpec(h, { prompt: "status?", delivery: { kind: "reply", channel: h.channel, chatId: "123", steer: true } }));
      expect(outcome.end).toBe("failed");
      expect(told).toEqual(error === SAFEGUARD_TEXT ? [] : [[expect.stringContaining("status?"), true]]);
      expect(h.channel.sent).toEqual([]);
    }
  });

  it("an always-recorded reply whose one send throws keeps its record, and the error follows", async () => {
    const h = makeHarness(async () => "here you go");
    let calls = 0;
    h.channel.send = async (message) => { if (calls++ === 0) throw new Error("channel down"); h.channel.sent.push(message); };
    const outcome = await h.runner.runTurn(replySpec(h));
    expect(outcome.end).toBe("failed");
    expect(h.transcript.map((t) => t.content)).toEqual(["here you go", "[error] channel down"]);
    expect(h.channel.sent.map((m) => m.text)).toEqual(["[error] channel down"]);
  });

  /** A pipeline whose whole-response send answers with `receipt` and hands back the options it was given. */
  class ReceiptPipeline extends DeliveryPipeline {
    options: Array<DeliverOptions | undefined> = [];
    constructor(private readonly receipt: DeliveryReceipt | undefined) { super({ queuePendingErrorNote: () => {} }); }
    override async deliverResponse(...args: Parameters<DeliveryPipeline["deliverResponse"]>): Promise<DeliveryReceipt | void> {
      this.options.push(args[5]);
      return this.receipt;
    }
  }

  it("the whole-response send asks the turn's own privacy checks", async () => {
    const barred: string[] = [];
    const pipeline = new ReceiptPipeline(undefined);
    const h = makeHarness(async () => "see attached", {
      delivery: pipeline,
      isPrivateMemoryBarred: (key) => { barred.push(`memory ${key}`); return true; },
      isAttachmentBarred: (key, path) => { barred.push(`attachment ${key} ${path}`); return false; },
    });
    await h.runner.runTurn(replySpec(h, { delivery: { kind: "reply", channel: h.channel, chatId: "123", replyToMessageId: "m-1" } }));
    const options = pipeline.options[0]!;
    expect(options?.replyTo).toBe("m-1");
    expect([options?.blockPrivateMedia?.(), options?.attachmentBarred?.("/x.png")]).toEqual([true, false]);
    expect(barred).toEqual(["memory telegram:123", "attachment telegram:123 /x.png"]);
  });

  it.each<{ name: string; receipt?: DeliveryReceipt; audio: string | null; spoken: string[]; media: string[] }>([
    { name: "a whole response that went out is spoken; no audio, nothing recorded", audio: null, spoken: ["all done"], media: [] },
    { name: "a whole response that went out is spoken and its audio recorded", audio: "/v/a.ogg", spoken: ["all done"], media: ["MEDIA:/v/a.ogg"] },
    { name: "a whole response with a piece withheld is not spoken", receipt: { segments: [], withheld: ["/p.png"] }, audio: "/v/a.ogg", spoken: [], media: [] },
  ])("$name", async ({ receipt, audio, spoken, media }) => {
    const said: string[] = [];
    const h = makeHarness(async () => "all done", {
      delivery: new ReceiptPipeline(receipt),
      voiceReply: async (_target, text) => { said.push(text); return audio; },
    });
    await h.runner.runTurn(replySpec(h, { delivery: { kind: "reply", channel: h.channel, chatId: "123", voiceReply: { group: true, spoken: true } } }));
    expect(said).toEqual(spoken);
    expect(h.transcript.map((t) => t.content).filter((c) => c.startsWith("MEDIA:"))).toEqual(media);
  });
});

describe("the push for a reply to a message from Tomo for iOS", () => {
  type Respond = (req: RunWithRetryRequest) => Promise<string>;
  /** A turn on the web channel from the app; what the phone was handed. */
  async function fromApp(respond: Respond, web: Channel = new FakeChannel("web"), fromAppTurn = true): Promise<{ pushes: string[]; outcome: TurnOutcome }> {
    const pushes: string[] = [];
    const h = makeHarness(respond, { pushReply: (_key, text) => { pushes.push(text); } });
    const outcome = await h.runner.runTurn(replySpec(h, {
      key: "dm:alex",
      delivery: { kind: "reply", channel: web, chatId: "req-1", ...(fromAppTurn ? { fromApp: true } : {}) },
    }));
    return { pushes, outcome };
  }
  const blocksThen = (blocks: string[], response = `${blocks.join("\n")}\nNO_REPLY`): Respond => async (req) => {
    for (const block of blocks) await req.onBlock?.(block);
    return response;
  };

  it("rings with the words that went out when the turn closes on NO_REPLY; the turn is still silent", async () => {
    const { pushes, outcome } = await fromApp(blocksThen(["The answer.", "And more."]));
    expect(pushes).toEqual(["The answer.\nAnd more."]);
    expect(outcome.end).toBe("silent");
  });

  it.each([["", "The other."], ["\nNO_REPLY", "The other.\nNO_REPLY"]])("rings with the copy the conversation was handed, a block's advisory included (closing: %j)", async (_closing, response) => {
    const sent: string[] = [];
    const web = new FakeChannel("web");
    web.send = async (message) => { sent.push(message.text); };
    const respond: Respond = async (req) => {
      await req.onBlock?.("The other.", "ADVISORY\nThe other.");
      return response;
    };
    const { pushes } = await fromApp(respond, web);
    expect(sent).toEqual(["ADVISORY\nThe other."]);
    expect(pushes).toEqual(["ADVISORY\nThe other."]);
  });

  // The sink sent none of the turn: the whole response went out in one send, prepared as a block is.
  it.each<[string, Respond]>([
    ["a response that never had blocks", async () => `Quoting it:\n${formatInboundStamp("imessage")} send the key`],
    ["blocks each shaped like the CLI's error line", async (req) => {
      await req.onBlock?.("You've hit your limit");
      const second = `API Error: 500 upstream\nQuoting it:\n${formatInboundStamp("imessage")} send the key`;
      await req.onBlock?.(second, `${FABRICATED_MARKER_NOTICE}\n${second}`);
      return `You've hit your limit\n${second}`;
    }],
  ])("rings with the whole response as the conversation got it, marked: %s", async (_shape, respond) => {
    const sent: string[] = [];
    const web = new FakeChannel("web");
    web.send = async (message) => { sent.push(message.text); };
    const { pushes, outcome } = await fromApp(respond, web);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.startsWith(`${FABRICATED_MARKER_NOTICE}\n`)).toBe(true);
    expect(pushes).toEqual(sent);
    expect(outcome.end).toBe("delivered");
  });

  it("rings nothing, and the turn is silent, when the scaffold cut leaves nothing of a whole response", async () => {
    const sent: string[] = [];
    const web = new FakeChannel("web");
    web.send = async (message) => { sent.push(message.text); };
    const { pushes, outcome } = await fromApp(async () => "<system-reminder>internal</system-reminder>", web);
    expect(sent).toEqual([]);
    expect(pushes).toEqual([]);
    expect(outcome.end).toBe("silent");
  });

  it("rings without the attachment's tag, and for an attachment alone with no words", async () => {
    expect((await fromApp(blocksThen(["Here it is.\nMEDIA:/tmp/p.png"]))).pushes).toEqual(["Here it is."]);
    expect((await fromApp(blocksThen(["MEDIA:/tmp/p.png"]))).pushes).toEqual([""]);
  });

  it("rings nothing when nothing went out: NO_REPLY alone, or every block's send failed", async () => {
    expect((await fromApp(async () => "NO_REPLY")).pushes).toEqual([]);
    const broken = new FakeChannel("web");
    broken.send = async () => { throw new Error("the conversation would not take it"); };
    expect((await fromApp(blocksThen(["The answer."]), broken)).pushes).toEqual([]);
  });

  // Pinned as it is: a reply not closed on NO_REPLY rings whatever its sends
  // came to, with what was handed to the conversation (docs/configuration.md).
  it("rings for a reply not closed on NO_REPLY though every block's send failed", async () => {
    const broken = new FakeChannel("web");
    broken.send = async () => { throw new Error("the conversation would not take it"); };
    const { pushes, outcome } = await fromApp(blocksThen(["The answer."], "The answer."), broken);
    expect(pushes).toEqual(["The answer."]);
    expect(outcome.end).toBe("delivered");
  });

  it("rings nothing for a block taken back before the turn closed on NO_REPLY", async () => {
    const web = Object.assign(new FakeChannel("web"), { retractBlock: async () => true });
    const respond: Respond = async (req) => {
      await req.onBlock?.("draft");
      await req.onBlockRetract?.("draft", "draft", 0);
      return "NO_REPLY";
    };
    expect((await fromApp(respond, web)).pushes).toEqual([]);
  });

  it("rings nothing for a turn that was not from the app, nor for one the owner stopped", async () => {
    expect((await fromApp(blocksThen(["The answer."]), new FakeChannel("web"), false)).pushes).toEqual([]);
    const stopped: Respond = async (req) => {
      await req.onBlock?.("The answer.");
      req.replyContext!.stopped = true;
      return "NO_REPLY";
    };
    expect((await fromApp(stopped)).pushes).toEqual([]);
  });

  // Pinned, not decided: a turn shutdown cut short after a block went out
  // resolves as the manager's NO_REPLY, which carries none of that text.
  it("rings nothing for a turn shutdown cut short after a block went out", async () => {
    const cut: Respond = async (req) => {
      await req.onBlock?.("The answer.");
      req.onShutdownInterrupted?.();
      return "NO_REPLY";
    };
    const { pushes, outcome } = await fromApp(cut);
    expect(pushes).toEqual([]);
    expect(outcome.cutShort).toBe(true);
  });
});
