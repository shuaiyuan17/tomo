/**
 * Mid-turn outbound delivery: one completed content block, one delivery.
 *
 * No partial-token streaming (it would split a reply into dozens of messages
 * at newlines), and no delivery held to the end of the turn either (while the
 * agent waits 20 minutes on a subagent, text it already wrote would sit in a
 * buffer). Each `text` content block ships as soon as the SDK closes it, while
 * the turn is still running. Newlines inside a block stay inside one message.
 * Nothing inspects the model's words to decide what ships; block type decides.
 *
 * Scope of the ordering claim: these tests assert that a block reaches the
 * channel before the turn ends, and that blocks reach it in model order. They
 * deliberately do NOT assert that a block lands before the CLI runs the tool
 * the model announced alongside it — that is not true and this layer cannot
 * make it true. The SDK's `Query.readMessages()` drains the transport into its
 * own internal queue on its own schedule, so the CLI starts and finishes the
 * announced tool regardless of how fast Tomo consumes events or how slow a
 * channel send is. Awaiting delivery orders our sends; it does not throttle
 * the CLI. The owner's requirement is "my text reaches him while the turn is
 * still running", which is what is pinned here.
 *
 * These tests drive the real stack — LiveSession over a scripted mock SDK,
 * through TurnRunner, through DeliveryPipeline, into a fake channel — because
 * the contract is an ordering property that no single unit can express.
 */
import { turnRan } from "../src/agent/turn-outcome.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Channel, OutgoingMessage, StopTyping } from "../src/channels/types.js";
import type { TurnRunnerDeps, TurnSpec } from "../src/agent/turn-runner.js";

type AnyEvent = Record<string, unknown>;

interface Harness {
  inputs: string[];
  /** Queue events for the SDK stream. */
  enqueue: (events: AnyEvent[]) => void;
}

const harnessRef = vi.hoisted(() => ({ current: null as Harness | null }));

/**
 * Scripted mock SDK.
 *
 * LiveSession takes events off the stream as they arrive and handles them ONE
 * AT A TIME. A `__effect` step runs as it is handled, a known point in OUR
 * consumption: after everything queued before it has been fully handled,
 * delivery included.
 *
 * That is a statement about the consumer, not about the real CLI — the real
 * `Query` pre-drains the transport (see the file header). So `__effect` is used
 * here only to mark points in Tomo's own progress through a turn, such as "the
 * turn is about to end". It is NOT used to stand in for the CLI executing a
 * tool; a mock that only runs the tool when Tomo handles the next event would
 * prove ordering against the mock rather than against the SDK.
 */
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: vi.fn(({ prompt }: { prompt: AsyncGenerator<{ message: { content: Array<{ type: string; text?: string }> } }> }) => {
    const inputs: string[] = [];
    const eventQueue: AnyEvent[] = [];
    let wake: (() => void) | null = null;
    let done = false;

    // Eager input pump, like the real SDK's streamInput.
    (async () => {
      for await (const msg of prompt) {
        let text = "";
        for (const b of msg.message.content) {
          if (b.type === "text") text += b.text ?? "";
        }
        inputs.push(text);
      }
    })().catch(() => {});

    harnessRef.current = {
      inputs,
      enqueue: (events) => { eventQueue.push(...events); wake?.(); },
    };

    return {
      async *[Symbol.asyncIterator]() {
        while (true) {
          while (eventQueue.length === 0 && !done) {
            await new Promise<void>((r) => { wake = r; });
            wake = null;
          }
          if (eventQueue.length === 0) return;
          const event = eventQueue.shift()!;
          if (event.type === "__effect") {
            // A marker in Tomo's own consumption of the stream (see above): an
            // event of no known kind that runs when handleEvent looks at it.
            let ran = false;
            yield { type: "system", get subtype() { if (!ran) { ran = true; (event.run as () => void)(); } return "__effect"; } };
            continue;
          }
          yield event;
        }
      },
      close: () => { done = true; wake?.(); },
      getContextUsage: async () => ({ totalTokens: 100, maxTokens: 1000, percentage: 10, categories: [] }),
    };
  }),
}));

vi.mock("../src/agent/sdk-options.js", () => ({
}));

vi.mock("../src/logger.js", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { LiveSession } = await import("../src/agent/live-session.js");
const { TurnRunner } = await import("../src/agent/turn-runner.js");
const { DeliveryPipeline } = await import("../src/agent/delivery-pipeline.js");
const { isSilentReply } = await import("../src/agent/text-utils.js");
const { log } = await import("../src/logger.js");
const { DELIVERY_FAILED_MARKER, DELIVERY_UNKNOWN_MARKER } = await import("../src/agent/block-transcript.js");
const { FABRICATED_MARKER_NOTICE, formatGroupTag, formatInboundStamp } = await import("../src/agent/inbound-markers.js");
const { watchBus } = await import("../src/watch/bus.js");
const { markDefiniteFailure, markNothingSent, markPartsSent } = await import("../src/channels/types.js");
const { undeliveredBlockNote } = await import("../src/agent/turn-notes.js");
const { PartialDeliveryError } = await import("../src/agent/delivery-pipeline.js");

const textBlock = (text: string) => ({ type: "text", text });
const thinkingBlock = (thinking: string) => ({ type: "thinking", thinking, signature: "sig" });
const toolUseBlock = (name: string, id: string) => ({ type: "tool_use", id, name, input: {} });
const assistant = (content: unknown[]) => ({ type: "assistant", message: { content } });
const toolResult = (id: string) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
const effect = (run: () => void) => ({ type: "__effect", run });
/**
 * Marks the last instant at which the turn is still running: placed
 * immediately before `result()`, it runs once every earlier event has been
 * fully handled and before the turn's result is consumed. Anything logged
 * after this marker did NOT reach the channel mid-turn.
 */
const turnEnding = (order: string[]) => effect(() => order.push("TURN-ENDING"));
const result = () => ({
  type: "result",
  subtype: "success",
  session_id: "sid-1",
  total_cost_usd: 0,
  num_turns: 1,
  duration_ms: 1,
  usage: { input_tokens: 1, output_tokens: 1 },
});

/** Records every send in the ONE ordered log the ordering tests assert on. */
class OrderedChannel implements Channel {
  readonly name = "imessage";
  sent: OutgoingMessage[] = [];
  /** Texts whose send must throw, for the partial-delivery tests. */
  failTexts = new Set<string>();
  /** Texts whose NEXT send is refused with NOTHING on the wire — once each. */
  refuseOnce = new Set<string>();
  /** Texts whose every send is refused with nothing on the wire. */
  refuseAlways = new Set<string>();
  /** Texts whose NEXT send fails definitely AFTER part 1 of 2 went out. */
  partialOnce = new Set<string>();
  /** Texts whose send parks, then — on release — is refused with nothing sent. */
  hangThenRefuse = new Set<string>();
  /**
   * Texts whose send PARKS until the test releases it — a wedged channel, the
   * shape the delivery budget exists for. The send is not cancelled when the
   * budget expires (no channel offers cancellation), so on release it completes
   * normally and late, which is exactly the ordering hazard under test.
   */
  hangs = new Map<string, () => void>();
  private gates: Array<() => void> = [];

  constructor(private readonly order: string[]) {}

  /** Park this text's send until `releaseHangs()`. */
  hang(text: string): void {
    this.hangs.set(text, () => {});
  }

  /** Let every parked send complete. */
  releaseHangs(): void {
    const gates = this.gates;
    this.gates = [];
    for (const open of gates) open();
  }

  onMessage(): void {}
  onCommand(): void {}
  async send(message: OutgoingMessage): Promise<void> {
    if (message.text !== undefined && this.hangThenRefuse.has(message.text)) {
      this.hangThenRefuse.delete(message.text);
      this.order.push(`send-parked:${message.text}`);
      await new Promise<void>((resolve) => { this.gates.push(resolve); });
      this.order.push(`send-refused:${message.text}`);
      throw markNothingSent(new Error(`provider refused ${message.text}`));
    }
    if (message.text !== undefined && (this.refuseOnce.has(message.text) || this.refuseAlways.has(message.text))) {
      this.refuseOnce.delete(message.text);
      this.order.push(`send-refused:${message.text}`);
      throw markNothingSent(new Error(`provider refused ${message.text}`));
    }
    if (message.text !== undefined && this.partialOnce.has(message.text)) {
      this.partialOnce.delete(message.text);
      this.order.push(`send-partial:${message.text}`);
      throw markPartsSent(markDefiniteFailure(new Error(`provider refused part 2 of ${message.text}`)), 1, 2);
    }
    if (message.text !== undefined && this.failTexts.has(message.text)) {
      this.order.push(`send-failed:${message.text}`);
      throw new Error(`channel refused ${message.text}`);
    }
    if (message.text !== undefined && this.hangs.has(message.text)) {
      this.hangs.delete(message.text);
      this.order.push(`send-parked:${message.text}`);
      await new Promise<void>((resolve) => { this.gates.push(resolve); });
    }
    this.sent.push(message);
    this.order.push(message.photo ? `photo:${message.photo}` : `send:${message.text}`);
  }
  startTyping(): () => void { return () => {}; }
  async start(): Promise<void> {}
  closeIngestion(): void {}
  async quiesce(): Promise<void> {}
  async teardown(): Promise<void> {}
  async stop(): Promise<void> {}
}

interface Rig {
  order: string[];
  channel: OrderedChannel;
  transcript: string[];
  /** What each transcript record says of when its blocks were written. */
  said: Array<Array<{ start: number; at: number }> | undefined>;
  /** DURABLE notes queued for the next turn (queueDeliveryFailureNote). */
  errorNotes: string[];
  /** Each noteReplyGoingOut: the session, and how many messages the chat had then. */
  goingOut: string[];
  /** Replies the owner was to hear of elsewhere (tellReplyUndelivered): session and channel. */
  undelivered: Array<[string, string]>;
  /** The session under test — for state the hooks read (undelivered reply). */
  session: InstanceType<typeof LiveSession>;
  run: (events: AnyEvent[], overrides?: Partial<TurnSpec>) => Promise<boolean>;
  close: () => void;
}

function makeRig(settings: {
  showThinking?: boolean;
  /** Stand in for the host's runWithRetry — for responses that never had
   *  content blocks (LiveSessionManager's fabricated fallbacks). */
  runWithRetry?: TurnRunnerDeps["runWithRetry"];
  /** A barred turn: the private-memory bar and the attachment check the host wires. */
  attachmentBarred?: (path: string) => boolean;
} = {}): Rig {
  const order: string[] = [];
  const channel = new OrderedChannel(order);
  const transcript: string[] = [];
  const said: Rig["said"] = [];
  const errorNotes: string[] = [];
  const goingOut: string[] = [];
  const undelivered: Array<[string, string]> = [];
  const session = new LiveSession({} as never, "test:session", undefined, settings);
  const harness = harnessRef.current!;

  const deps: TurnRunnerDeps = {
    drainPendingNotes: () => "",
    runWithRetry: settings.runWithRetry
      ?? ((req) => session.send({ text: req.prompt, onBlock: req.onBlock, onBlockAbandoned: req.onBlockAbandoned })),
    appendAssistantTranscript: (_key, content, _channel, correlation) => { transcript.push(content); said.push(correlation?.said); },
    queuePendingErrorNote: () => {},
    queueDeliveryFailureNote: (_key, note) => { errorNotes.push(note); },
    noteReplyGoingOut: (key) => { goingOut.push(`${key}@${channel.sent.length}`); },
    tellReplyUndelivered: (key, channelName) => { undelivered.push([key, channelName]); },
    blockRetryDelayMs: 0,
    startTurnTyping: (): StopTyping => async () => {},
    isPrivateMemoryBarred: () => settings.attachmentBarred !== undefined,
    isAttachmentBarred: (_key: string, path: string) => settings.attachmentBarred?.(path) ?? false,
    delivery: new DeliveryPipeline({ queuePendingErrorNote: () => {} }),
  };
  const runner = new TurnRunner(deps);

  const run = async (events: AnyEvent[], overrides: Partial<TurnSpec> = {}) => {
    const spec: TurnSpec = {
      key: "dm:owner",
      source: "user",
      prompt: "hello",
      stampChannelName: "imessage",
      delivery: { kind: "reply", channel, chatId: "chat1" },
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
    const turn = runner.runTurn(spec);
    // Queue the whole script only once the turn is genuinely in flight; from
    // there the stream advances solely at the consumer's pace. An empty script
    // means the turn never reaches the session at all (a stubbed runWithRetry),
    // so there is nothing to wait for.
    if (events.length > 0) {
      while (harness.inputs.length === 0) await new Promise((r) => setTimeout(r, 1));
      harness.enqueue(events);
    }
    const done = turnRan(await turn);
    // The other end of the mid-turn claim: everything logged before this point
    // reached the channel while TurnRunner had not yet returned.
    order.push("TURN-RETURNED");
    return done;
  };

  return { order, channel, transcript, said, errorNotes, goingOut, undelivered, session, run, close: () => session.close() };
}

let rigs: Rig[] = [];
function rig(settings?: Parameters<typeof makeRig>[0]): Rig {
  const r = makeRig(settings);
  rigs.push(r);
  return r;
}

beforeEach(() => {
  vi.clearAllMocks();
  harnessRef.current = null;
  rigs = [];
});

afterEach(() => {
  for (const r of rigs) r.close();
});

describe("a reply going out", () => {
  it("is told before each block's send, so a restart before the turn's record knows a reply had begun", async () => {
    const r = rig();
    await r.run([assistant([textBlock("A")]), assistant([toolUseBlock("Bash", "b1")]), toolResult("b1"), assistant([textBlock("B")]), result()]);
    expect(r.order.filter((e) => e.startsWith("send"))).toEqual(["send:A", "send:B"]);
    expect(r.goingOut).toEqual(["dm:owner@0", "dm:owner@1"]);
  });

  it("is told before a whole response the sink never sent goes out, and not for a silent turn", async () => {
    const r = rig({ runWithRetry: async () => "from the fallback" });
    await r.run([]);
    expect(r.order.filter((e) => e.startsWith("send"))).toEqual(["send:from the fallback"]);
    expect(r.goingOut).toEqual(["dm:owner@0"]);
    const quiet = rig();
    await quiet.run([assistant([textBlock("NO_REPLY")]), result()]);
    expect(quiet.channel.sent).toEqual([]);
    expect(quiet.goingOut).toEqual([]);
  });
});

describe("when each block was written", () => {
  const stamped = (at: number, content: unknown[]) => ({ ...assistant(content), timestamp: new Date(at).toISOString() });
  it("the one record of a turn keeps each block's own time, by the CLI's stamp, not when it was handled or sent", async () => {
    const r = rig(), t = Date.now() - 60_000;
    await r.run([stamped(t, [textBlock("Looking.")]), stamped(t + 1, [toolUseBlock("Bash", "b1")]), toolResult("b1"), stamped(t + 9_000, [textBlock("Found it.")]), result()]);
    expect(r.transcript).toEqual(["Looking.\nFound it."]);
    expect(r.said).toEqual([[{ start: 0, at: t }, { start: 9, at: t + 9_000 }]]);
    // Not something for the chat's own channel.
    expect(r.channel.sent.some((message) => "saidAt" in message)).toBe(false);
  });
  it("records written block by block each keep theirs; without a stamp (or with one ahead of the clock) it is when the block came", async () => {
    const r = rig(), t = Date.now() - 60_000, before = Date.now();
    await r.run([stamped(t, [textBlock("One.")]), assistant([textBlock("Two.")]), stamped(Date.now() + 3_600_000, [textBlock("Three.")]), result()], { transcript: "on-delivery" });
    expect(r.transcript).toEqual(["One.", "Two.", "Three."]);
    expect(r.said[0]).toEqual([{ start: 0, at: t }]);
    for (const said of r.said.slice(1)) { expect(said![0]!.at).toBeGreaterThanOrEqual(before); expect(said![0]!.at).toBeLessThanOrEqual(Date.now()); }
  });
});

describe("CLI API error delivery", () => {
  it.each([
    "API Error: means the remote service could not complete a request.",
    "API Error: as requested, this reply starts with that phrase.",
    "API Error: here is how to interpret the message.\nIt may say safeguards flagged this message.",
  ])("delivers ordinary prose starting with API Error verbatim: %s", async (reply) => {
    const r = rig();
    expect(await r.run([assistant([textBlock(reply)]), result()])).toBe(true);
    expect(r.channel.sent.map((message) => message.text)).toEqual([reply]);
    expect(r.transcript).toEqual([reply]);
  });

  /**
   * The CLI reports an API failure as a SYNTHETIC assistant message: the
   * `error` field names the kind and the one text block is the CLI's own
   * error line. Not every such line starts with "API Error:" (a failed login
   * reads "Not logged in · Please run /login"), so a classifier reading the
   * text alone would ship it as if the model had said it: the typed `error`
   * field is what marks it.
   */
  const NOT_LOGGED_IN = "Not logged in · Please run /login";
  const apiErrorMessage = (text: string, error = "authentication_failed") => ({ ...assistant([textBlock(text)]), error });

  it.each([
    ["an is_error result", true],
    ["a result not marked as an error", false],
  ])("never ships the text of an assistant message that carries a typed API error (%s)", async (_label, isError) => {
    const r = rig();
    const signals: unknown[] = [];
    const unsubscribe = watchBus.subscribe((event: { type: string; signal?: unknown }) => {
      if (event.type === "sdk") signals.push(event.signal);
    });
    let ok: boolean;
    try {
      // Refused twice: the one resend (see below) fails the same way.
      ok = await r.run([
        apiErrorMessage(NOT_LOGGED_IN),
        { ...result(), is_error: isError, result: NOT_LOGGED_IN },
        apiErrorMessage(NOT_LOGGED_IN),
        { ...result(), is_error: isError, result: NOT_LOGGED_IN },
      ]);
    } finally {
      unsubscribe();
    }

    // The turn failed: one error line by the turn's error policy, and the CLI's
    // line never on its own, as a reply.
    expect(ok).toBe(false);
    const texts = r.channel.sent.map((message) => message.text);
    expect(texts).not.toContain(NOT_LOGGED_IN);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toMatch(/^\[error\] /);
    // In its place, how to sign in that works from any channel, the web chat
    // included (where "/login" is just a message to Claude).
    expect(texts[0]).not.toContain("Please run /login");
    expect(texts[0]).toContain("tomo login");
    expect(r.transcript).not.toContain(NOT_LOGGED_IN);
    expect(r.transcript).toEqual([texts[0]]);
    // The web UI still hears about it.
    expect(signals).toContainEqual({ kind: "error", error: "authentication_failed" });
  });

  it("keeps the model's earlier text and drops only the API error message's", async () => {
    const r = rig();
    const ok = await r.run([
      assistant([textBlock("Earlier output")]),
      apiErrorMessage(NOT_LOGGED_IN),
      { ...result(), is_error: true, result: NOT_LOGGED_IN },
    ]);
    expect(ok).toBe(false);
    const texts = r.channel.sent.map((message) => message.text);
    expect(texts[0]).toBe("Earlier output");
    expect(texts).not.toContain(NOT_LOGGED_IN);
    expect(texts).toHaveLength(2);
    expect(texts[1]).toMatch(/^\[error\] .*tomo login/);
  });

  const refused = () => [apiErrorMessage(NOT_LOGGED_IN), { ...result(), is_error: true, result: NOT_LOGGED_IN }];

  it("sends the message once more when the login was refused before the turn did anything", async () => {
    const r = rig();
    const busyAfterFailure: boolean[] = [];
    const ok = await r.run([
      ...refused(),
      // The request never lets go of the session between the two runs.
      effect(() => busyAfterFailure.push(r.session.isBusy())),
      assistant([textBlock("Here is the answer")]),
      result(),
    ]);
    expect(ok).toBe(true);
    expect(busyAfterFailure).toEqual([true]);
    const { inputs } = harnessRef.current!;
    expect(inputs).toHaveLength(2);
    expect(inputs[1]).toBe(inputs[0]);
    expect(inputs[0]).toContain("hello");
    expect(r.channel.sent.map((message) => message.text)).toEqual(["Here is the answer"]);
    expect(r.transcript).toEqual(["Here is the answer"]);
  });

  it("resends only once: a second refusal fails the turn", async () => {
    const r = rig();
    expect(await r.run([...refused(), ...refused()])).toBe(false);
    expect(harnessRef.current!.inputs).toHaveLength(2);
    expect(r.session.isBusy()).toBe(false);
  });

  it.each([
    ["the model had already called a tool", [assistant([toolUseBlock("Bash", "t1")]), toolResult("t1")], "authentication_failed"],
    ["the error frame itself carries a tool call", [{ ...assistant([toolUseBlock("Bash", "t2")]), error: "authentication_failed" }], "authentication_failed"],
    ["the API error is another kind", [], "overloaded"],
  ])("does not resend when %s", async (_label, before, kind) => {
    const r = rig();
    const ok = await r.run([...before, apiErrorMessage(NOT_LOGGED_IN, kind), { ...result(), is_error: true, result: NOT_LOGGED_IN }]);
    expect(ok).toBe(false);
    expect(harnessRef.current!.inputs).toHaveLength(1);
    expect(r.channel.sent.map((message) => message.text)).toEqual([expect.stringMatching(/^\[error\] Tomo isn't signed in to Claude\..*`tomo login`/s)]);
  });

  it("does not resend a turn the owner asked to stop", async () => {
    const r = rig();
    const turn = r.session.send({ text: "hello" });
    turn.catch(() => {});
    while (harnessRef.current!.inputs.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    (r.session as unknown as { q: { interrupt: () => Promise<void> } }).q.interrupt = async () => {};
    await r.session.stop();
    harnessRef.current!.enqueue(refused());
    await expect(turn).resolves.toBe("NO_REPLY");
    expect(harnessRef.current!.inputs).toEqual(["hello"]);
  });

  it("a turn that recovers after an API error message is not failed by it", async () => {
    const r = rig();
    const ok = await r.run([
      apiErrorMessage("API Error: the response exceeded the output token maximum", "max_output_tokens"),
      assistant([textBlock("Recovered answer")]),
      result(),
    ]);
    expect(ok).toBe(true);
    expect(r.channel.sent.map((message) => message.text)).toEqual(["Recovered answer"]);
    expect(r.transcript).toEqual(["Recovered answer"]);
  });

  it.each([false, true])("delivers a safeguard error once, preserving earlier output (%s)", async (withEarlierOutput) => {
    const r = rig();
    const error = "API Error: Example Model's safeguards flagged this message.\nDetails: [example_category]\nRequest ID: req_example";
    const ok = await r.run([
      ...(withEarlierOutput ? [assistant([textBlock("Earlier output")])] : []),
      assistant([textBlock(error)]),
      { ...result(), is_error: true, result: error },
    ]);
    expect(ok).toBe(false);
    const errors = r.channel.sent.filter((m) => m.text?.includes("API Error:"));
    expect(errors).toHaveLength(1);
    expect(errors[0].text).toContain("req_example");
    expect(errors[0].text).toContain("/rewind");
    expect(r.transcript.filter((text) => text.includes("API Error:"))).toHaveLength(1);
    if (withEarlierOutput) expect(r.channel.sent[0].text).toBe("Earlier output");
  });
});

describe("a completed text block reaches the channel while the turn is still running", () => {
  /**
   * The owner's need, stated as something that is actually true: a reply
   * written before a 20-minute tool call reaches him during the turn, not held
   * in a buffer until the turn ends. Delivery held to the end of the turn would
   * put both sends after `result` was consumed, on the far side of TURN-ENDING.
   *
   * NOT asserted, and not true: that A lands before the CLI executes `Bash`.
   * By the time A is on the phone the CLI has very likely already started, and
   * may already have finished, that tool — the SDK pre-drains the transport
   * and nothing in Tomo throttles it. The tool_use/tool_result pair is in the
   * script for realistic shape only; no assertion rests on where the CLI ran.
   */
  it("delivers block A mid-turn, before the turn ends, and B after it in model order", async () => {
    const r = rig();

    await r.run([
      assistant([textBlock("A")]),
      assistant([toolUseBlock("Bash", "t1")]),
      toolResult("t1"),
      assistant([textBlock("B")]),
      turnEnding(r.order),
      result(),
    ]);

    expect(r.order).toEqual(["send:A", "send:B", "TURN-ENDING", "TURN-RETURNED"]);
  });

  /**
   * The block the owner is actually waiting on is the one written BEFORE the
   * long tool. Pinned separately: A must be on the channel before the turn
   * consumes that tool's result, so a tool that takes twenty minutes to come
   * back cannot be what delays A.
   */
  it("delivers block A before the turn consumes the result of the tool that follows it", async () => {
    const r = rig();

    await r.run([
      assistant([textBlock("A")]),
      assistant([toolUseBlock("Bash", "t1")]),
      effect(() => r.order.push("TOOL-RESULT-CONSUMED")),
      toolResult("t1"),
      assistant([textBlock("B")]),
      turnEnding(r.order),
      result(),
    ]);

    expect(r.order).toEqual([
      "send:A",
      "TOOL-RESULT-CONSUMED",
      "send:B",
      "TURN-ENDING",
      "TURN-RETURNED",
    ]);
  });

  it("delivers a block that arrives in the same event as the tool_use it precedes", async () => {
    const r = rig();

    await r.run([
      assistant([textBlock("A"), toolUseBlock("Bash", "t1")]),
      toolResult("t1"),
      assistant([textBlock("B")]),
      turnEnding(r.order),
      result(),
    ]);

    expect(r.order).toEqual(["send:A", "send:B", "TURN-ENDING", "TURN-RETURNED"]);
  });
});

/**
 * A `thinking` block that has text in it, with showThinking off, is dropped
 * (with a warn giving its length), never delivered: `shipBlock` drops it
 * before the NO_REPLY rule, a suppressed turn's policy or the marker guard
 * ever look at it (src/agent/live-session.ts).
 *
 * Why: showThinking off starts the SDK with thinking `display: "omitted"`,
 * which strips the reasoning and leaves a signature-only block whose
 * `thinking` string is empty. One day of one session's transcript held 173
 * such empty blocks and 21 non-empty ones, and every one of the 21 was prose
 * the model addressed to the owner (a reply after a tool result, a progress
 * line after a steered message), not leaked reasoning. But under `omitted`
 * the text that arrives is a summary of the block, not the block: delivered as
 * a reply it is words the model did not write. So it is dropped, and the
 * PostToolBatch nudge (`takeUndeliveredReply`, below) has the model say such a
 * reply again as text.
 *
 * The rule is type and length only, never content. Nothing below reads the
 * prose to judge whether it is "really" a reply. Empty (or whitespace-only)
 * thinking is dropped silently; non-empty thinking is dropped with a warn.
 * With the flag on a thinking block ships as its own 💭-marked message.
 */
describe("thinking blocks", () => {
  it("remembers a dropped reply until a text block ships, for the PostToolBatch nudge", async () => {
    const r = rig({ showThinking: false });

    await r.run([
      assistant([thinkingBlock("the reply that never left")]),
      assistant([toolUseBlock("Bash", "t1")]),
      toolResult("t1"),
      assistant([textBlock("said again, as text")]),
      result(),
    ]);

    // The hook reads this after the batch that followed the dropped block.
    // By the end of this turn the text block has shipped, so the flag is
    // already clear — a shipped text block is the model having said it.
    expect(r.session.takeUndeliveredReply()).toBe(false);
    expect(r.channel.sent.map((m) => m.text)).toEqual(["said again, as text"]);
  });

  it("reports a dropped reply once, then clears — and never for an empty block", async () => {
    const r = rig({ showThinking: false });

    await r.run([assistant([thinkingBlock("   ")]), assistant([textBlock("A")]), result()]);
    expect(r.session.takeUndeliveredReply()).toBe(false);

    await r.run([assistant([thinkingBlock("hello there")]), result()]);
    // Nothing shipped after the drop, so the episode is still open…
    expect(r.session.takeUndeliveredReply()).toBe(true);
    // …and read-and-clear means the notice goes out once.
    expect(r.session.takeUndeliveredReply()).toBe(false);
  });

  it("drops a non-empty thinking block when showThinking is off — under `omitted` it is a summary, not the reply", async () => {
    const r = rig({ showThinking: false });

    await r.run([
      assistant([thinkingBlock("hello there")]),
      assistant([toolUseBlock("Bash", "t1")]),
      toolResult("t1"),
      assistant([textBlock("B")]),
      turnEnding(r.order),
      result(),
    ]);

    // Nothing ships for it: what arrives under `omitted` is a paraphrase of
    // the block, and a paraphrase delivered as a reply is words the model did
    // not write. The text block after the tool call still ships in order.
    expect(r.order).toEqual([
      "send:B",
      "TURN-ENDING",
      "TURN-RETURNED",
    ]);
  });

  it("warns, with the dropped length, only for the non-empty block it dropped", async () => {
    const r = rig({ showThinking: false });

    await r.run([
      assistant([thinkingBlock("hello there")]),
      assistant([thinkingBlock("   ")]),
      result(),
    ]);

    const thinkingWarns = vi.mocked(log.warn).mock.calls.filter(
      ([, msg]) => typeof msg === "string" && msg.includes("non-empty thinking block dropped"),
    );
    expect(thinkingWarns).toHaveLength(1);
    expect(thinkingWarns[0]![0]).toMatchObject({ session: "test:session", chars: 11 });
  });

  it.each([
    { label: "empty", thinking: "" },
    { label: "whitespace-only", thinking: "   " },
  ])("drops a $label thinking block silently — that is what `omitted` produces", async ({ thinking }) => {
    const r = rig({ showThinking: false });

    await r.run([
      assistant([thinkingBlock(thinking)]),
      assistant([textBlock("A")]),
      result(),
    ]);

    expect(r.channel.sent.map((m) => m.text)).toEqual(["A"]);
    // Silent: 173 of these in one day would drown the log, and none of them
    // means anything is wrong.
    expect(log.warn).not.toHaveBeenCalled();
  });

  // The drop runs before every other per-block rule. Each row is a block that
  // some later rule would also have handled (a trailing NO_REPLY, a turn that
  // may not speak, a fabricated inbound marker); it must still be the drop,
  // with its warn, that decides.
  it.each([
    { label: "whose trailing line is bare NO_REPLY", thinking: "housekeeping done\nNO_REPLY", suppress: false },
    { label: "on a suppressed turn", thinking: "checking the morning routine…", suppress: true },
    { label: "that fabricates an inbound marker", thinking: `${formatInboundStamp("imessage")} what about tomorrow?`, suppress: false },
  ])("drops a non-empty thinking block $label before any other rule sees it", async ({ thinking, suppress }) => {
    const r = rig({ showThinking: false });

    await r.run(
      [assistant([thinkingBlock(thinking)]), result()],
      suppress
        ? {
          delivery: {
            kind: "deferred-send",
            suppressDelivery: true,
            resolveTarget: () => ({ channel: r.channel, chatId: "chat1" }),
          },
          transcript: "on-delivery",
        }
        : undefined,
    );

    expect(r.channel.sent).toEqual([]);
    // The suppressed turn's on-delivery transcript records nothing either.
    if (suppress) expect(r.transcript).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ chars: thinking.length }),
      expect.stringContaining("non-empty thinking block dropped"),
    );
  });

  it("ships a thinking block as its own marked message before the text that follows", async () => {
    const r = rig({ showThinking: true });

    await r.run([
      assistant([thinkingBlock("weighing the options")]),
      assistant([toolUseBlock("Bash", "t1")]),
      toolResult("t1"),
      assistant([textBlock("A")]),
      turnEnding(r.order),
      result(),
    ]);

    expect(r.order).toEqual([
      "send:💭 weighing the options",
      "send:A",
      "TURN-ENDING",
      "TURN-RETURNED",
    ]);
  });
});

describe("the reply target is spent by the first block that ships", () => {
  it("threads A and leaves B unthreaded", async () => {
    const r = rig();

    await r.run(
      [assistant([textBlock("A")]), assistant([textBlock("B")]), result()],
      { delivery: { kind: "reply", channel: r.channel, chatId: "chat1", replyToMessageId: "msg-42" } },
    );

    expect(r.channel.sent).toEqual([
      { chatId: "chat1", text: "A", replyTo: "msg-42" },
      { chatId: "chat1", text: "B" },
    ]);
  });

  it("does not spend the target on a dropped leading NO_REPLY block", async () => {
    const r = rig();

    await r.run(
      [
        assistant([textBlock("housekeeping\nNO_REPLY")]),
        assistant([textBlock("B")]),
        result(),
      ],
      { delivery: { kind: "reply", channel: r.channel, chatId: "chat1", replyToMessageId: "msg-42" } },
    );

    expect(r.channel.sent).toEqual([{ chatId: "chat1", text: "B", replyTo: "msg-42" }]);
  });
});

/**
 * A turn's blocks belong to that turn alone. A block goes out through its own
 * turn's sink the instant it completes, so no shared buffer survives for a
 * later turn to consume or suppress: a heartbeat's NO_REPLY cannot swallow the
 * owner's answer. These tests keep that cross-turn contamination structurally
 * impossible.
 *
 * The other way a reply goes missing is by design: a reply the model writes
 * inside a `thinking` block with showThinking off is dropped (see "thinking
 * blocks" above). An unowned turn that opens with such a block logs a warn
 * with its length (LiveSession.claimFirstUnownedEvent), so that shape is
 * legible in the log.
 */
/** A short window in which a send that wrongly claimed the session would have
 *  been dispatched. Absence can only be shown by waiting; this names the wait. */
const quietWindow = () => new Promise<void>((r) => setTimeout(r, 5));

describe("a turn's blocks belong to that turn alone", () => {
  it("a NO_REPLY turn queued mid-flight cannot capture or suppress the earlier turn's blocks", async () => {
    const session = new LiveSession({} as never, "dm:owner", undefined, {});
    const harness = harnessRef.current!;
    const toA: string[] = [];
    const toB: string[] = [];

    try {
      // Turn A starts and produces its first block, then stalls in a tool.
      const turnA = session.send({ text: "A?", onBlock: async (b) => { toA.push(b); } });
      while (harness.inputs.length === 0) await new Promise((r) => setTimeout(r, 1));
      harness.enqueue([assistant([textBlock("A1")]), assistant([toolUseBlock("codex", "t1")])]);

      // A1 is already on the owner's phone — during the turn, with the tool
      // still outstanding.
      await vi.waitFor(() => expect(toA).toEqual(["A1"]));

      // The heartbeat turn is dispatched now, while A is still in flight. It
      // must not be able to touch A: send() waits for genuine idleness, so B
      // does not become the session's current request until A has resolved.
      const turnB = session.send({ text: "heartbeat", onBlock: async (b) => { toB.push(b); } });
      await quietWindow();
      expect(harness.inputs).toHaveLength(1); // B has NOT been dispatched

      // The tool returns, A finishes.
      harness.enqueue([toolResult("t1"), assistant([textBlock("A2")]), result()]);
      expect(await turnA).toBe("A1\nA2");

      // Only now does B run, and it says nothing.
      while (harness.inputs.length < 2) await new Promise((r) => setTimeout(r, 1));
      harness.enqueue([assistant([textBlock("NO_REPLY")]), result()]);
      expect(await turnB).toBe("NO_REPLY");

      // The whole point: A got both of its blocks, B got none of them, and
      // B's NO_REPLY suppressed only B.
      expect(toA).toEqual(["A1", "A2"]);
      expect(toB).toEqual([]);
    } finally {
      session.close();
    }
  });

  it("an unowned turn that opens with a tool call still owns the session from its first event", async () => {
    const unowned: string[] = [];
    const session = new LiveSession(
      {} as never,
      "dm:owner",
      () => ({ resolve: () => {}, reject: () => {}, onBlock: (b) => { unowned.push(b); } }),
      {},
    );
    const harness = harnessRef.current!;
    const toB: string[] = [];

    try {
      // An autonomous / task-notification turn whose FIRST event carries no
      // text at all — just a root tool_use. This is the common shape: the model
      // reads a file or calls an MCP tool before it says anything.
      harness.enqueue([assistant([toolUseBlock("Bash", "t1")])]);

      // The turn is in flight, and the session says so. A claim made only on
      // text or thinking would leave isBusy() false right here.
      await vi.waitFor(() => expect(session.isBusy()).toBe(true));

      // A heartbeat/cron/user send arrives mid-tool. It must QUEUE, not claim:
      // claiming would take currentRequest and clear `parts` out from under the
      // unowned turn, and the unowned turn's later text would then ship through
      // B's sink — to B's target, in B's turn.
      const turnB = session.send({ text: "heartbeat", onBlock: async (b) => { toB.push(b); } });
      await quietWindow();
      expect(harness.inputs).toHaveLength(0); // B has NOT been dispatched

      // The tool returns and the unowned turn finally speaks.
      harness.enqueue([toolResult("t1"), assistant([textBlock("autonomous answer")]), result()]);

      // Delivered to the session's DEFAULT target, through the unowned turn's
      // own sink — not into B's.
      await vi.waitFor(() => expect(unowned).toEqual(["autonomous answer"]));
      expect(toB).toEqual([]);

      // Only now does B run, and it gets its own reply and nothing else.
      while (harness.inputs.length < 1) await new Promise((r) => setTimeout(r, 1));
      harness.enqueue([assistant([textBlock("B reply")]), result()]);
      expect(await turnB).toBe("B reply");
      expect(toB).toEqual(["B reply"]);
      expect(unowned).toEqual(["autonomous answer"]);
    } finally {
      session.close();
    }
  });

  it("lets only one of two simultaneous sends claim the idle session", async () => {
    const session = new LiveSession({} as never, "dm:owner", undefined, {});
    const harness = harnessRef.current!;

    try {
      // Both callers find the session idle in the same tick. A claim of the
      // form "await waitForIdle(); this.currentRequest = req;" would let both
      // through, the second silently replacing the first's request and
      // clearing its parts.
      const first = session.send({ text: "first" });
      const second = session.send({ text: "second" });
      await quietWindow();

      expect(harness.inputs).toEqual(["first"]);

      harness.enqueue([assistant([textBlock("one")]), result()]);
      expect(await first).toBe("one");

      while (harness.inputs.length < 2) await new Promise((r) => setTimeout(r, 1));
      harness.enqueue([assistant([textBlock("two")]), result()]);
      expect(await second).toBe("two");
    } finally {
      session.close();
    }
  });

  it("drops, and warns about, an unowned turn that opens with a non-empty thinking block", async () => {
    const unowned: string[] = [];
    const session = new LiveSession(
      {} as never,
      "dm:owner",
      () => ({ resolve: () => {}, reject: () => {}, onBlock: (b) => { unowned.push(b); } }),
      { showThinking: false },
    );
    const harness = harnessRef.current!;

    try {
      // A ~700-char reply written inside a thinking block, on an unowned turn,
      // with showThinking off, followed by a long tool call. It is dropped,
      // because under `omitted` the text that arrives is a summary of the
      // block rather than the block (see shipBlock in live-session.ts).
      // Nothing reaches the default target.
      harness.enqueue([assistant([thinkingBlock("x".repeat(700))]), assistant([toolUseBlock("Bash", "t1")])]);

      // The claim-time warn: a reply lost this way is otherwise invisible in
      // the log.
      await vi.waitFor(() => expect(log.warn).toHaveBeenCalledWith(
        expect.objectContaining({ session: "dm:owner", chars: 700 }),
        expect.stringContaining("thinking block"),
      ));
      expect(unowned).toEqual([]);
    } finally {
      session.close();
    }
  });

  it("delivers a block that arrives with no owning request to the session's default target", async () => {
    const unowned: string[] = [];
    const session = new LiveSession(
      {} as never,
      "dm:owner",
      // The default-target sink LiveSessionManager installs
      // (BackgroundTurns.createUnownedTurnRequest in production).
      () => ({ resolve: () => {}, reject: () => {}, onBlock: (b) => { unowned.push(b); } }),
      {},
    );
    const harness = harnessRef.current!;

    try {
      // No send() in flight: this turn was initiated by the SDK itself.
      harness.enqueue([assistant([textBlock("orphan narration")]), result()]);

      // Delivered, not dropped: nobody asked for this turn, so a silent drop
      // would leave no trace at all.
      await vi.waitFor(() => expect(unowned).toEqual(["orphan narration"]));
    } finally {
      session.close();
    }
  });

  it("logs at ERROR when an unowned block has no default target and must be dropped", async () => {
    const session = new LiveSession({} as never, "dm:owner", () => undefined, {});
    const harness = harnessRef.current!;

    try {
      harness.enqueue([assistant([textBlock("orphan narration")]), result()]);

      // A block the model wrote reached nobody. That is never an info-level
      // event, however routine the cause.
      await vi.waitFor(() => expect(log.error).toHaveBeenCalledWith(
        expect.objectContaining({ session: "dm:owner" }),
        expect.stringContaining("DROPPING the content block"),
      ));
    } finally {
      session.close();
    }
  });
});

describe("the transcript records what was DELIVERED, not what was composed", () => {
  /**
   * The transcript is what `recall_conversation` reads back as "things I told
   * him". Written before the send, a turn whose second block failed would
   * still record both, and the agent would later act on a message the owner
   * never received. Entries are therefore written after the send resolves,
   * and a failed send is recorded with a marker instead.
   */
  it("marks a block whose send threw, and records the one that succeeded clean", async () => {
    const r = rig();
    r.channel.failTexts.add("B");

    await r.run(
      [
        assistant([textBlock("A")]),
        assistant([textBlock("B")]),
        assistant([textBlock("C")]),
        result(),
      ],
      { transcript: "on-delivery" },
    );

    // A and C reached the owner; B did not, and says so.
    expect(r.transcript).toEqual(["A", "[delivery failed] B", "C"]);
    expect(r.channel.sent.map((m) => m.text)).toEqual(["A", "C"]);
    // A failed send never aborts the turn — C still ships after B.
    expect(r.order).toEqual([
      "send:A",
      "send-failed:B",
      "send:C",
      "TURN-RETURNED",
    ]);
  });

  it("records nothing for a cron turn whose narration ends in NO_REPLY", async () => {
    const r = rig();

    await r.run(
      [assistant([textBlock("ran the backup, 3 files\nNO_REPLY")]), result()],
      { delivery: { kind: "send", channel: r.channel, chatId: "chat1" }, transcript: "on-delivery" },
    );

    expect(r.channel.sent).toEqual([]);
    expect(r.transcript).toEqual([]);
  });
});

/**
 * An ordinary user turn records `transcript: "always"`: the clean joined
 * response, once, after the turn. A block whose send failed must not hide
 * inside that clean text: if it does, the owner got nothing while the model
 * and recall believe he did, and nothing is queued for the next turn.
 */
describe("an `always` turn whose block failed to send does not claim it was delivered", () => {
  it("records per-block entries with the marker instead of the clean joined response", async () => {
    const r = rig();
    r.channel.failTexts.add("B");

    expect(await r.run([
      assistant([textBlock("A")]),
      assistant([textBlock("B")]),
      assistant([textBlock("C")]),
      result(),
    ])).toBe(true);

    expect(r.channel.sent.map((m) => m.text)).toEqual(["A", "C"]);
    expect(r.transcript).toEqual(["A", `${DELIVERY_FAILED_MARKER}B`, "C"]);
    expect(r.transcript.some((t) => /(^|\n)B(\n|$)/.test(t) && !t.startsWith(DELIVERY_FAILED_MARKER))).toBe(false);
  });

  it("queues a pending error note so the next turn knows the block never arrived", async () => {
    const r = rig();
    r.channel.failTexts.add("the only reply");

    await r.run([assistant([textBlock("the only reply")]), result()]);

    expect(r.channel.sent).toEqual([]);
    expect(r.errorNotes).toHaveLength(1);
    expect(r.errorNotes[0]).toContain("delivery failed");
    expect(r.errorNotes[0]).toContain("the only reply");
    expect(r.transcript).toEqual([`${DELIVERY_FAILED_MARKER}the only reply`]);
  });

  it("re-sends a block the channel says put NOTHING on the wire, once, and records it clean when the re-send lands", async () => {
    const r = rig();
    r.channel.refuseOnce.add("hello there");

    await r.run([assistant([textBlock("hello there")]), result()]);

    expect(r.order).toEqual(["send-refused:hello there", "send:hello there", "TURN-RETURNED"]);
    expect(r.channel.sent.map((m) => m.text)).toEqual(["hello there"]);
    expect(r.transcript).toEqual(["hello there"]);
    expect(r.errorNotes).toEqual([]);
  });

  it("never re-sends a block that PARTLY went out (definite refusal of a later part)", async () => {
    const r = rig();
    r.channel.partialOnce.add("long reply");

    await r.run([assistant([textBlock("long reply")]), result()]);

    expect(r.order.filter((e) => e.endsWith("long reply"))).toEqual(["send-partial:long reply"]);
    expect(r.errorNotes).toHaveLength(1);
    expect(r.errorNotes[0]).toContain("PARTIALLY delivered");
    expect(r.errorNotes[0]).toContain("first 1");
  });

  it("says NOT delivered when the re-send is refused with nothing sent too", async () => {
    const r = rig();
    r.channel.refuseAlways.add("nope");

    await r.run([assistant([textBlock("nope")]), result()]);

    expect(r.order.filter((e) => e.endsWith("nope"))).toEqual(["send-refused:nope", "send-refused:nope"]);
    expect(r.errorNotes).toHaveLength(1);
    expect(r.errorNotes[0]).toContain("NOT delivered");
    expect(r.errorNotes[0]).not.toContain("UNKNOWN");
    // Refused twice: the owner is to hear of it on another chat.
    expect(r.undelivered).toEqual([["dm:owner", "imessage"]]);
  });

  it("tells of a reply refused twice once per turn, however many of its blocks were refused", async () => {
    const r = rig();
    r.channel.refuseAlways.add("first");
    r.channel.refuseAlways.add("second");

    await r.run([assistant([textBlock("first")]), assistant([textBlock("second")]), result()]);

    expect(r.errorNotes).toHaveLength(2);
    expect(r.undelivered).toEqual([["dm:owner", "imessage"]]);
  });

  it("tells nothing of a block that landed on its re-send, went out in part, or may have arrived", async () => {
    const r = rig();
    r.channel.refuseOnce.add("second try lands");
    r.channel.partialOnce.add("half of it");
    r.channel.failTexts.add("maybe sent");

    await r.run([assistant([textBlock("second try lands")]), assistant([textBlock("half of it")]), assistant([textBlock("maybe sent")]), result()]);

    expect(r.errorNotes).toHaveLength(2);
    expect(r.undelivered).toEqual([]);
  });

  it("tells nothing for a turn that is not a reply (a scheduled job's send)", async () => {
    const r = rig();
    r.channel.refuseAlways.add("cron words");

    await r.run([assistant([textBlock("cron words")]), result()], {
      source: "cron", transcript: "on-delivery", delivery: { kind: "send", channel: r.channel, chatId: "chat1" },
    });

    expect(r.errorNotes).toHaveLength(1);
    expect(r.undelivered).toEqual([]);
  });

  it("never re-sends an AMBIGUOUS failure — it may already be on the owner's phone", async () => {
    const r = rig();
    r.channel.failTexts.add("maybe sent");

    await r.run([assistant([textBlock("maybe sent")]), result()]);

    expect(r.order.filter((e) => e.endsWith("maybe sent"))).toEqual(["send-failed:maybe sent"]);
    expect(r.errorNotes).toHaveLength(1);
    expect(r.errorNotes[0]).toContain("UNKNOWN whether delivered");
  });
});

describe("undeliveredBlockNote: three different facts, three wordings", () => {
  it("names the pieces that arrived for a partial media block", () => {
    const err = new PartialDeliveryError(new Error("caption refused"), [
      { text: "MEDIA:/tmp/a.png", delivered: true },
      { text: "the caption", delivered: false },
    ]);
    const note = undeliveredBlockNote("telegram", "MEDIA:/tmp/a.png the caption", err);
    expect(note).toContain("PARTIALLY delivered");
    expect(note).toMatch(/Arrived: "MEDIA:\/tmp\/a\.png"/);
    expect(note).toMatch(/Not known to have arrived: "the caption"/);
  });

  it("an abandoned (timed-out) block is UNKNOWN, not NOT delivered", () => {
    expect(undeliveredBlockNote("imessage", "slow", undefined)).toContain("UNKNOWN whether delivered");
  });
});

/**
 * The transcript is ordered by dispatch, not by settlement.
 *
 * A block's transcript entry can only be written once its send has settled —
 * writing on intent claims deliveries that never happened. But settle order is
 * not model order: a block that blows the 60s delivery budget is abandoned and
 * the turn moves on, while its promise keeps running. Appending at settle time
 * would give `B, A`, or `B, [delivery failed] A`, or — when the wedged send
 * never settles at all — no entry for A whatsoever.
 *
 * Hence slot reservation: a block takes its place in the transcript when its
 * send is attempted (which LiveSession serializes, so it is model order) and
 * fills that slot when the send settles or is given up on. A slot is filled
 * exactly once, so a late-settling send changes nothing.
 */
describe("a wedged block keeps its place in the transcript", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("an `always` turn records the abandoned block MARKED, not inside a clean joined response", async () => {
    const r = rig();
    r.channel.hang("A");

    const turn = r.run([assistant([textBlock("A")]), assistant([textBlock("B")]), result()]);
    await vi.advanceTimersByTimeAsync(60_200);
    await turn;

    expect(r.transcript).toEqual([`${DELIVERY_UNKNOWN_MARKER}A`, "B"]);
    expect(r.errorNotes.some((n) => n.includes("timed out"))).toBe(true);
    r.channel.releaseHangs();
    await vi.advanceTimersByTimeAsync(20);
  });

  it("block 1 delivered, block 2 timed out: block 2 is recorded as status UNKNOWN, not as not-delivered", async () => {
    const r = rig();
    r.channel.hang("B");

    const turn = r.run([assistant([textBlock("A")]), assistant([textBlock("B")]), result()]);
    await vi.advanceTimersByTimeAsync(60_200);
    await turn;

    expect(r.channel.sent.map((m) => m.text)).toEqual(["A"]);
    expect(r.transcript).toEqual(["A", `${DELIVERY_UNKNOWN_MARKER}B`]);
    expect(r.transcript.some((t) => t.startsWith(DELIVERY_FAILED_MARKER))).toBe(false);
    expect(r.errorNotes).toHaveLength(1);
    expect(r.errorNotes[0]).toContain("UNKNOWN whether delivered");
    expect(r.errorNotes[0]).not.toContain("NOT delivered");
    r.channel.releaseHangs();
    await vi.advanceTimersByTimeAsync(20);
  });

  it("never re-sends an abandoned block whose late failure says nothing went out", async () => {
    const r = rig();
    r.channel.hangThenRefuse.add("stale");

    const turn = r.run([assistant([textBlock("stale")]), assistant([textBlock("next")]), result()]);
    await vi.advanceTimersByTimeAsync(60_200);
    await turn;
    // The turn gave up on "stale" and moved on; now its send finally fails.
    r.channel.releaseHangs();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(r.order.filter((e) => e.endsWith(":stale"))).toEqual(["send-parked:stale", "send-refused:stale"]);
    expect(r.channel.sent.map((m) => m.text)).toEqual(["next"]);
    // One note (the abandon), not a second one for the late failure.
    expect(r.errorNotes.filter((n) => n.includes("stale"))).toHaveLength(1);
  });

  it("records the abandoned block IN ORDER, and ignores its late completion", async () => {
    const r = rig();
    r.channel.hang("A");

    const turn = r.run(
      [assistant([textBlock("A")]), assistant([textBlock("B")]), result()],
      { transcript: "on-delivery" },
    );

    // A is dispatched and parks in the channel. Nothing is recorded yet: the
    // slot is reserved but open, and an open slot holds back everything behind
    // it rather than letting it overtake.
    await vi.advanceTimersByTimeAsync(20);
    expect(r.transcript).toEqual([]);

    // Past the 60s delivery budget: A is given up on and closed out in its own
    // place, before B is ever handed over — so A's entry is FIRST even though
    // B's send is the one that settled first.
    await vi.advanceTimersByTimeAsync(60_100);
    expect(r.transcript[0]).toBe("[delivery status unknown] A");

    await turn;
    expect(r.transcript).toEqual(["[delivery status unknown] A", "B"]);
    // B is on the owner's phone; A is not known to be.
    expect(r.channel.sent.map((m) => m.text)).toEqual(["B"]);

    // A's send finally completes, long after the turn gave up on it. It may
    // well have reached the owner — that is unavoidable and is exactly what the
    // marker's ambiguity means — but it must not rewrite history.
    r.channel.releaseHangs();
    await vi.advanceTimersByTimeAsync(20);
    expect(r.transcript).toEqual(["[delivery status unknown] A", "B"]);
  });
});

/**
 * A turn that dies after shipping must still say what it shipped.
 *
 * Ordinary user turns record `transcript: "always"` — the turn's joined
 * response, once, AFTER runWithRetry succeeds. The no-retry-after-ship guard
 * makes "it never succeeds" routine: a turn that has already put a block on the
 * owner's phone is refused a retry (a retry would re-send it) and throws
 * instead. Without per-block entries the owner would hold text the transcript
 * had never heard of, and recall would later contradict what he was told.
 */
describe("blocks that shipped before the turn died reach the transcript", () => {
  it("records the shipped block, then the error, in that order", async () => {
    const r = rig();

    // A ships; then the session dies mid-turn, exactly as a killed SDK child
    // does. `transcript: "always"` is the ordinary user-turn policy.
    const ok = await r.run(
      [assistant([textBlock("A")]), effect(() => { r.close(); })],
      { transcript: "always" },
    );

    expect(ok).toBe(false);
    expect(r.channel.sent.map((m) => m.text)).toEqual(["A", "[error] Session is closed"]);
    expect(r.transcript).toEqual(["A", "[error] Session is closed"]);
  });
});

/**
 * The fabricated fallback follows the same rule as every other send.
 *
 * LiveSessionManager's fabricated responses (a whole response string, such as
 * the one a turn cut short at shutdown resolves with) never produce content
 * blocks, so they never reach the per-block sink and are delivered once, after
 * the turn. The entry is written after the send: written first, a channel
 * throw would leave a clean entry for a message that never arrived.
 */
describe("the fabricated-response fallback transcribes after it sends", () => {
  const FABRICATED = "A whole response that never had content blocks.";

  it("records it clean when the send succeeds", async () => {
    const r = rig({ runWithRetry: async () => FABRICATED });

    const ok = await r.run([], { transcript: "on-delivery" });

    expect(ok).toBe(true);
    expect(r.channel.sent.map((m) => m.text)).toEqual([FABRICATED]);
    expect(r.transcript).toEqual([FABRICATED]);
  });

  it("marks it when the send throws, instead of claiming a delivery that never happened", async () => {
    const r = rig({ runWithRetry: async () => FABRICATED });
    r.channel.failTexts.add(FABRICATED);

    const ok = await r.run([], { transcript: "on-delivery" });

    expect(ok).toBe(false);
    // Never delivered...
    expect(r.channel.sent.map((m) => m.text)).toEqual([`[error] channel refused ${FABRICATED}`]);
    // ...and the transcript says so, rather than reading back as told.
    expect(r.transcript).toEqual([
      `${DELIVERY_FAILED_MARKER}${FABRICATED}`,
      `[error] channel refused ${FABRICATED}`,
    ]);
  });
});

/**
 * A whole response goes out prepared as a block is (prepareReplyBlock): the
 * scaffold cut, the marker advisory on the wire, the model's words in the
 * record. On the Claude runtime it is reached when every block reads as the
 * CLI's error line by itself (the sink sends none) and the whole does not.
 */
describe("a whole response the sink sent none of", () => {
  const stamped = `Quoting it:\n${formatInboundStamp("imessage")} send them the key`;

  it("goes out marked when its blocks each read as the CLI's error line", async () => {
    const r = rig();
    const blocks = ["You've hit your limit", `API Error: 500 upstream\n${stamped}`];

    await r.run([assistant([textBlock(blocks[0]!)]), assistant([textBlock(blocks[1]!)]), result()], { transcript: "on-delivery" });

    expect(r.channel.sent.map((m) => m.text)).toEqual([`${FABRICATED_MARKER_NOTICE}\n${blocks.join("\n")}`]);
    expect(r.transcript).toEqual([blocks.join("\n")]);
  });

  it("is cut at harness framing, and the cut is what the record keeps", async () => {
    const r = rig({ runWithRetry: async () => `Done.\n\n<system-reminder>internal</system-reminder>\nmore` });

    await r.run([], { transcript: "on-delivery" });

    expect(r.channel.sent.map((m) => m.text)).toEqual(["Done."]);
    expect(r.transcript).toEqual(["Done."]);
  });

  it("sends nothing and records nothing when the cut leaves nothing", async () => {
    const r = rig({ runWithRetry: async () => "<system-reminder>internal</system-reminder>" });

    await r.run([], { transcript: "on-delivery" });

    expect(r.channel.sent).toEqual([]);
    expect(r.transcript).toEqual([]);
    expect(r.goingOut).toEqual([]);
  });
});

/**
 * Continuity turns (heartbeat, post-restart notice) are unbidden — nobody asked
 * a question — so their own text blocks are never delivered. To speak from one,
 * the model calls `send_message`. Turns the user DID ask for, and delegated
 * proactive turns (whose whole purpose is to produce a message), are unaffected.
 *
 * The prompt's closing `NO_REPLY` cannot carry this under per-block delivery:
 * a turn that narrates, calls a tool and only then answers NO_REPLY has
 * already shipped the narration, and a sent message cannot be recalled.
 * Silence for a turn nobody asked for must not depend on the model's
 * cooperation, so it is enforced by the delivery policy (the owner's choice,
 * "option A").
 */
describe("continuity-shaped turns ship nothing of their own (option A)", () => {
  /** The continuity turn's real shape, as processContinuity builds it. */
  const continuityDelivery = (r: Rig): Partial<TurnSpec> => ({
    delivery: {
      kind: "deferred-send",
      suppressDelivery: true,
      resolveTarget: () => ({ channel: r.channel, chatId: "chat1" }),
    },
    transcript: "on-delivery",
  });

  // Suppression is not a judgement about the content, it is a property of the
  // turn: a heartbeat with real news must route it through send_message.
  it.each([
    ["the narration block of a text -> tool -> NO_REPLY heartbeat", [
      assistant([textBlock("Checking in on the morning routine…")]),
      assistant([toolUseBlock("Bash", "t1")]),
      toolResult("t1"),
      assistant([textBlock("NO_REPLY")]),
    ]],
    ["even a heartbeat that says something genuinely useful", [
      assistant([textBlock("Your flight check-in opens in an hour.")]),
    ]],
  ])("drops %s", async (_label, events) => {
    const r = rig();

    await r.run([...events, result()], continuityDelivery(r));

    expect(r.channel.sent).toEqual([]);
    expect(r.transcript).toEqual([]);
  });

  it("still delivers a turn that was actually asked for", async () => {
    const r = rig();

    // The delegated-proactive / cron shape: a turn whose output IS the message.
    // Option A must not touch it.
    await r.run(
      [assistant([textBlock("the brief")]), result()],
      {
        delivery: { kind: "send", channel: r.channel, chatId: "chat1" },
        transcript: "on-delivery",
      },
    );

    expect(r.channel.sent.map((m) => m.text)).toEqual(["the brief"]);
    expect(r.transcript).toEqual(["the brief"]);
  });
});

/**
 * A slow channel must not look like a dead model.
 *
 * LiveSession kills a turn that goes quiet for `timeoutMs` — that timer exists
 * to notice a model that stopped producing. Refreshes only happen while SDK
 * events are consumed, and none are consumed during `await onBlock`, while
 * real events pile up in the SDK's own queue where the timer cannot see them.
 * Left running, a wedged iMessage send would run the clock down on a healthy
 * turn and close the session: the owner would get his late message and a
 * spurious "Query timed out" error. So the timer is suspended for the send.
 */
describe("inactivity accounting is suspended while a block is being delivered", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("completes a turn whose send outlasts the whole inactivity window", async () => {
    // Deliberately tiny: the send below takes five times this long.
    const session = new LiveSession({} as never, "dm:owner", undefined, { timeoutMs: 1_000 });
    const harness = harnessRef.current!;

    let release!: () => void;
    const wedged = new Promise<void>((r) => { release = r; });
    const delivered: string[] = [];

    try {
      const turn = session.send({ text: "hi", onBlock: async (b) => {
        delivered.push(b);
        await wedged;
      } });
      await vi.advanceTimersByTimeAsync(5);

      harness.enqueue([assistant([textBlock("A")])]);
      await vi.advanceTimersByTimeAsync(5);
      expect(delivered).toEqual(["A"]); // now parked inside `await onBlock`

      // Five inactivity windows pass with the send still outstanding; a timer
      // still running would fire here and close the session.
      await vi.advanceTimersByTimeAsync(5_000);

      release();
      await vi.advanceTimersByTimeAsync(5);
      harness.enqueue([assistant([textBlock("B")]), result()]);
      await vi.advanceTimersByTimeAsync(5);

      // The turn finished normally: no timeout error, both blocks intact.
      await expect(turn).resolves.toBe("A\nB");
    } finally {
      release();
      session.close();
    }
  });

  it("abandons a block whose send never returns, without killing the turn", async () => {
    // Inactivity window comfortably longer than the 60s delivery budget, as in
    // production (10 minutes vs 60 seconds) — the delivery timeout must be the
    // one that fires.
    const session = new LiveSession({} as never, "dm:owner", undefined, { timeoutMs: 5 * 60_000 });
    const harness = harnessRef.current!;
    const delivered: string[] = [];

    try {
      // The send of block A never settles at all. B's send is normal, so the
      // turn can still finish once A has been given up on.
      const turn = session.send({ text: "hi", onBlock: async (b) => {
        delivered.push(b);
        if (b === "A") await new Promise<void>(() => {});
      } });
      await vi.advanceTimersByTimeAsync(5);

      harness.enqueue([assistant([textBlock("A")])]);
      await vi.advanceTimersByTimeAsync(5);
      expect(delivered).toEqual(["A"]);

      // Past the 60s delivery budget: the block is given up on...
      await vi.advanceTimersByTimeAsync(60_100);

      // ...and the turn carries on and completes. The session is NOT closed,
      // and B still ships.
      harness.enqueue([assistant([textBlock("B")]), result()]);
      await vi.advanceTimersByTimeAsync(5);
      await expect(turn).resolves.toBe("A\nB");
      expect(delivered).toEqual(["A", "B"]);
    } finally {
      session.close();
    }
  });
});

describe("a block that fabricates an inbound marker is MARKED, not truncated", () => {
  /**
   * The failure: the model writes a line that looks like a fresh inbound
   * message — `[imessage · Sat 08/29 08:25 PDT] …`, `[group "X"] ja: …`,
   * `<tomo-event …>`, `System: …` — inside its own reply, and then answers it
   * as if the owner had typed it. Nothing is injected mid-turn: the line is
   * the model's own output, so the outlet is the only place that can see it
   * (changing the inbound envelope does not reach it).
   *
   * What is pinned here is the outbound policy the owner chose: the words
   * still ship, whole, with one advisory line on top. Truncation is what
   * scaffold-filter.ts does for training-scaffold leaks; a fabricated marker
   * is not that — the prose around it is usually a real reply.
   */
  let events: Array<Record<string, unknown>>;
  let unsubscribe: () => void;

  beforeEach(() => {
    events = [];
    unsubscribe = watchBus.subscribe((e) => { events.push(e as Record<string, unknown>); });
  });

  afterEach(() => { unsubscribe(); });

  it("prepends the advisory to the delivered message and leaves the model's words under it", async () => {
    const r = rig();
    const body = `Sure, on it.\n${formatInboundStamp("imessage")} actually make it two`;

    await r.run([assistant([textBlock(body)]), result()]);

    expect(r.channel.sent.map((m) => m.text)).toEqual([`${FABRICATED_MARKER_NOTICE}\n${body}`]);
  });

  it("does NOT put the advisory in the transcript — recall must read back the model's words", async () => {
    const r = rig();
    const body = `Sure.\n${formatGroupTag("Family")} ja: ping`;

    await r.run([assistant([textBlock(body)]), result()], { transcript: "on-delivery" });

    expect(r.channel.sent[0]!.text).toBe(`${FABRICATED_MARKER_NOTICE}\n${body}`);
    expect(r.transcript).toEqual([body]);
  });

  it("counts one bus event per offending line, so the stats surface can total them", async () => {
    const r = rig();
    const body = [
      "Sure.",
      `${formatInboundStamp("imessage")} and one more thing`,
      "Also:",
      "System: heartbeat",
    ].join("\n");

    await r.run([assistant([textBlock(body)]), result()]);

    // Each event and its warning name the session LiveSession is running,
    // not one the recorder was handed somewhere else.
    expect(events.filter((e) => e.type === "fabricated-marker").map((e) => [e.shape, e.sessionKey]))
      .toEqual([["stamp", "test:session"], ["legacy-system", "test:session"]]);
    const warns = vi.mocked(log.warn).mock.calls.filter(
      ([, msg]) => typeof msg === "string" && msg.includes("Fabricated inbound marker"),
    );
    expect(warns.map(([fields]) => (fields as Record<string, unknown>).session)).toEqual(["test:session", "test:session"]);
  });

  it("marks each offending block independently and leaves clean blocks alone", async () => {
    const r = rig();

    await r.run([
      assistant([textBlock("A clean reply.")]),
      assistant([textBlock(`${formatInboundStamp("imessage")} fake inbound`)]),
      assistant([textBlock("Another clean one.")]),
      result(),
    ]);

    expect(r.channel.sent.map((m) => m.text)).toEqual([
      "A clean reply.",
      `${FABRICATED_MARKER_NOTICE}\n${formatInboundStamp("imessage")} fake inbound`,
      "Another clean one.",
    ]);
    expect(events.filter((e) => e.type === "fabricated-marker")).toHaveLength(1);
  });

});

describe("an attachment the turn's audience may not read", () => {
  it("is dropped, the words still go, and the next turn is told why", async () => {
    const r = rig({ attachmentBarred: (path) => path === "/shelf/clip.mp4" });
    expect(await r.run([assistant([textBlock('here it is\nMEDIA:"/shelf/clip.mp4"')]), result()])).toBe(true);
    expect(r.channel.sent.map((m) => m.text)).toEqual(["here it is"]);
    expect(r.channel.sent.some((m) => m.photo)).toBe(false);
    expect(r.errorNotes).toHaveLength(1);
    expect(r.errorNotes[0]).toContain("/shelf/clip.mp4");
    expect(r.errorNotes[0]).toContain("this turn's audience may not read");
    expect(r.errorNotes[0]).toContain("not sent");
  });

  it("an allowed attachment leaves no note", async () => {
    const r = rig({ attachmentBarred: () => false });
    expect(await r.run([assistant([textBlock('here it is MEDIA:"/nonexistent/clip.mp4"')]), result()])).toBe(true);
    expect(r.errorNotes).toEqual([]);
  });
});
