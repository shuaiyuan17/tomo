import { describe, expect, it } from "vitest";
import { QUERY_TIMEOUT_ERROR_PREFIX, SdkResultError, SharedPromptUnavailableError, SteerDeclinedError, StopOutlivedError, TurnInterruptedError } from "../src/agent/sdk-result.js";
import { RequestDispatch, classifyAttemptError, retryDiedWith, type ClassifyFacts } from "../src/agent/turn-attempts.js";
import type { RunWithRetryRequest } from "../src/agent/turn-runner.js";
import type { ReplyContext } from "../src/agent/turn-request.js";

/**
 * The pure parts of the manager's attempt runner (src/agent/turn-attempts.ts):
 * how a failed attempt is classified, first attempt and retry, and the facts
 * an attempt keeps apart from its request.
 */

const first: ClassifyFacts = { retry: false, interrupted: false, stopping: false, quotaRetry: false };
const retry: ClassifyFacts = { ...first, retry: true };

const exited = new Error("Claude Code process exited with code 1");
const killed = new Error("Claude Code process terminated by signal SIGKILL");
const closed = new Error("Session is closed");
const timedOut = new Error(`${QUERY_TIMEOUT_ERROR_PREFIX} 10 minutes`);
const errorResult = new SdkResultError("boom", "error_during_execution", ["boom"], 2);
const resumeMissing = new SdkResultError("No conversation found with session ID x", "error_during_execution", ["No conversation found with session ID x"], 0);
const timeoutResult = new SdkResultError(`${QUERY_TIMEOUT_ERROR_PREFIX} 10 minutes`, "error_during_execution", [], 1);
const rewound = new TurnInterruptedError();
const byNew = new TurnInterruptedError("Turn stopped by /new.");

describe("classifyAttemptError", () => {
  const table: Array<[string, unknown, ClassifyFacts, string]> = [
    ["a declined steer", new SteerDeclinedError(), first, "declined"],
    ["a declined steer, its token marked", new SteerDeclinedError(), { ...first, interrupted: true }, "declined"],
    ["an interrupted turn", byNew, first, "interrupted"],
    ["any error once the token is marked", exited, { ...first, interrupted: true }, "interrupted"],
    ["a refused shared prompt", new SharedPromptUnavailableError("a turn is running"), first, "shared-prompt-unavailable"],
    ["a refused shared prompt, its token marked", new SharedPromptUnavailableError("a turn is running"), { ...first, interrupted: true }, "interrupted"],
    ["an error result", errorResult, first, "error-result"],
    ["an error result taken for a quota retry", errorResult, { ...first, quotaRetry: true }, "session-error"],
    ["a resume that found no conversation", resumeMissing, first, "session-error"],
    ["a resume that found no conversation, on the retry", resumeMissing, retry, "error-result"],
    ["an error result with the timeout's text, on the retry", timeoutResult, retry, "timed-out"],
    ["an error result with the timeout's text, on the first attempt", timeoutResult, first, "error-result"],
    ["a CLI that exited", exited, first, "session-error"],
    ["a CLI killed by a signal", killed, retry, "session-error"],
    ["a closed session", closed, first, "session-error"],
    ["a session closed by stop()", closed, { ...first, stopping: true }, "closed-by-shutdown"],
    ["a session closed by stop(), on the retry", closed, { ...retry, stopping: true }, "closed-by-shutdown"],
    ["a CLI that died with the owner's Stop pending", new StopOutlivedError(exited), first, "stop-outlived"],
    ["the same on the retry", new StopOutlivedError(killed), retry, "stop-outlived"],
    ["the same once shutdown began: the Stop's ending stands", new StopOutlivedError(closed), { ...first, stopping: true }, "stop-outlived"],
    ["the same, its token marked: the mark's ending", new StopOutlivedError(exited), { ...first, interrupted: true }, "interrupted"],
    ["the inactivity timeout", timedOut, first, "timed-out"],
    ["anything else", new Error("disk full"), first, "thrown"],
    ["a thrown value that is no Error", "boom", first, "thrown"],
  ];
  it.each(table)("%s", (_name, err, facts, kind) => {
    expect(classifyAttemptError(err, facts).kind).toBe(kind);
  });

  it("keeps a TurnInterruptedError's own text on a first attempt, and raises a fresh one for a marked token on the retry", () => {
    const keptFirst = classifyAttemptError(byNew, { ...first, interrupted: true });
    expect(keptFirst.kind === "interrupted" && keptFirst.raised).toBe(byNew);
    const freshOnRetry = classifyAttemptError(byNew, { ...retry, interrupted: true });
    expect(freshOnRetry.kind === "interrupted" && freshOnRetry.raised).toEqual(rewound);
    expect(freshOnRetry.kind === "interrupted" && freshOnRetry.raised).not.toBe(byNew);
    // Unmarked (a forced compaction's interrupt): the error itself, on either attempt.
    const unmarked = classifyAttemptError(rewound, retry);
    expect(unmarked.kind === "interrupted" && unmarked.raised).toBe(rewound);
  });

  it("a retry that ended stopped as its CLI died tells the steers merged into it no failure: they went with a stopped turn", () => {
    expect(retryDiedWith(classifyAttemptError(new StopOutlivedError(exited), retry))).toBeUndefined();
    expect(retryDiedWith(classifyAttemptError(exited, retry))).toBe(exited);
  });

  it("gives a missing conversation the phrase the retry's reset matches on", () => {
    const outcome = classifyAttemptError(resumeMissing, first);
    expect(outcome.kind === "session-error" && outcome.message).toBe("No conversation found");
  });
});

describe("an attempt's facts and the request's", () => {
  function dispatch(replyContext: ReplyContext = { turnId: "T1", channel: "telegram" }, extra: Partial<RunWithRetryRequest> = {}) {
    const retracted: number[] = [];
    const req: RunWithRetryRequest = {
      key: "dm:owner", prompt: "p", replyContext,
      onBlock: async () => {},
      onBlockRetract: async (_b, _o, seq) => { retracted.push(seq); },
      ...extra,
    };
    return { turn: new RequestDispatch(req, { interrupted: false }, () => {}), req, retracted };
  }

  it("the first attempt is sent as the request was; the retry always as a turn of its own", () => {
    const { turn } = dispatch(undefined, { steer: true });
    const a = turn.begin();
    expect([a.retry, a.steer]).toEqual([false, true]);
    const b = turn.begin();
    expect([b.retry, b.steer, b.earlier]).toEqual([true, false, a]);
  });

  it("not run is the request's only when no earlier attempt was handed off", () => {
    const { turn, req } = dispatch();
    const a = turn.begin();
    a.onNotRun();
    expect(req.replyContext!.notRun).toBe(true);
    expect(a.ran()).toBe(false);

    const handedOff = dispatch();
    const one = handedOff.turn.begin();
    handedOff.turn.onPromptHandedOff();
    const two = handedOff.turn.begin();
    two.onNotRun();
    expect(handedOff.req.replyContext!.notRun).toBeUndefined();
    // Per attempt: the first attempt's facts are not the retry's.
    expect([one.ranNothing, two.ranNothing]).toEqual([false, true]);
    expect(two.handOffsBefore).toBe(1);
  });

  it("the retry starts from facts of its own: what the first attempt ran or handed off is not the retry's", () => {
    const { turn, req } = dispatch();
    const a = turn.begin();
    turn.onPromptHandedOff();
    a.onNotRun();
    const b = turn.begin();
    expect(b.ranNothing).toBe(false);
    // Stopped before its own prompt was taken: the first attempt's hand-off does not make it one that ran.
    req.replyContext!.stopped = true;
    expect(b.ran()).toBe(false);
    turn.onPromptHandedOff();
    expect(b.ran()).toBe(true);
  });

  it("a stopped attempt whose prompt no CLI took did not run; one whose prompt was taken did", () => {
    const { turn, req } = dispatch();
    const a = turn.begin();
    req.replyContext!.stopped = true;
    expect(a.ran()).toBe(false);
    turn.onPromptHandedOff();
    expect(a.ran()).toBe(true);
  });

  it("the retry's retractions count past the sink calls of the attempts before it", async () => {
    const { turn, retracted } = dispatch();
    const a = turn.begin();
    await turn.onBlock!("x");
    await turn.onBlock!("y");
    a.onBlockRetract()!("x", "x", 0);
    const b = turn.begin();
    expect(b.blockCallsBefore).toBe(2);
    b.onBlockRetract()!("z", "z", 0);
    expect(retracted).toEqual([0, 2]);
  });

  it("closing the dispatch tells the steers folded into each attempt it was not retried", async () => {
    const { turn } = dispatch();
    const a = turn.begin();
    const b = turn.begin();
    turn.close();
    expect(await a.folds.ended).toBe("other");
    expect(await b.folds.retryFailed).toBeUndefined();
  });

  it("an attempt's end, once said, stands: stopped is not turned into other by the close, and ends the retry's wait", async () => {
    const { turn } = dispatch();
    const a = turn.begin();
    a.folds.settle("stopped");
    turn.close();
    expect(await a.folds.ended).toBe("stopped");
    expect(await a.folds.retryFailed).toBeUndefined();
  });

  it("each attempt keeps the tool calls its session reported; an attempt's retry note lists every earlier attempt's, oldest first, and none of its own", () => {
    const { turn } = dispatch();
    const a = turn.begin();
    expect(a.retryNote()).toBeUndefined();
    a.toolCalls.started({ id: "t1", name: "A", input: {} });
    a.toolCalls.answered({ id: "t1", isError: false, content: "ok" });
    const b = turn.begin();
    expect(b.toolCalls.calls).toEqual([]);
    b.toolCalls.started({ id: "t2", name: "B", input: {} });
    const c = turn.begin();
    c.toolCalls.started({ id: "t3", name: "C", input: {} });
    expect(b.retryNote()).toContain(`1. Tool "A"`);
    expect(b.retryNote()).not.toContain(`Tool "B"`);
    const note = c.retryNote()!;
    expect(note).toContain("Earlier attempts at answering the message this note comes with were cut short");
    expect(note.indexOf(`1. Tool "A"`)).toBeLessThan(note.indexOf(`2. Tool "B"`));
    expect(note).not.toContain(`Tool "C"`);
  });

  it("a retry whose earlier attempt started no tool call has no note", () => {
    const { turn } = dispatch();
    turn.begin();
    expect(turn.begin().retryNote()).toBeUndefined();
  });

  it("retried, an attempt's retry wait lasts until the retry ends", async () => {
    const { turn } = dispatch();
    const a = turn.begin();
    a.folds.settle("retried");
    let failed: Error | undefined | "waiting" = "waiting";
    void a.folds.retryFailed.then((err) => { failed = err; });
    await Promise.resolve();
    expect(failed).toBe("waiting");
    a.folds.endRetry(exited);
    await Promise.resolve();
    expect(failed).toBe(exited);
    expect(await a.folds.ended).toBe("retried");
  });
});
