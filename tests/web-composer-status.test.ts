import { describe, expect, it } from "vitest";
import type { WebRequest } from "../src/web/protocol.js";
import { composerStatus, composerStatusIsProblem, composerStatusSpoken, elapsedLabel, rateLimitNotice, requestStamp, stopNote, stopOutcomeOf, toolName, turnDetail, turnOutcome, TYPING_ACTIVITY, type ComposerNote, type TurnStatus } from "../web/src/composer-status.js";
import { modelLabel } from "../web/src/tasks.js";
import { deferred } from "../web/src/i18n/message.js";

const req = (state: WebRequest["state"], requestId = "r1"): WebRequest => ({ requestId, state, sessionId: "s" });

describe("composer status: one line, one source", () => {
  it("follows the latest request through its whole life, then clears once settled", () => {
    const at = (latest: WebRequest | undefined, extra: Partial<Parameters<typeof composerStatus>[0]> = {}) =>
      composerStatus({ activity: undefined, note: { text: null, at: "" }, latest, settled: null, ...extra });
    expect(at(undefined, { note: { text: deferred.t("chat:composer.sending"), at: "" } })).toBe("Sending…");
    expect(at(req("queued"))).toBe("Queued");
    // Running with nothing to add: no words (the chat shows the turn working).
    expect(at(req("running"))).toBe("");
    expect(at(req("running"), { activity: "Bash · running" })).toBe("Bash · running");
    // A turn that simply finished says nothing, settled or not: the reply is the news.
    expect(at(req("completed"))).toBe("");
    expect(at(req("completed"), { settled: "r1" })).toBe("");
    expect(at(req("completed", "r2"), { settled: "r1" })).toBe("");
    // Unless the owner asked ("Check message status"): then it answers, and still settles.
    expect(at(req("completed"), { checked: "r1" })).toBe("Completed");
    expect(at(req("completed"), { checked: "r1", settled: "r1" })).toBe("");
    expect(at(req("completed"), { checked: "r1", turn: { status: { kind: "stopped" }, at: 0 } })).toBe("Stopped");
  });

  it("Stop says which of three things happened, and a turn it could not stop that ends stopped after all is then told Stopped (F10)", () => {
    const running = req("running");
    const after = (outcome: Parameters<typeof stopNote>[0]) => {
      const note = stopNote(outcome);
      const input = { activity: undefined, note: { text: note?.text ?? null, at: requestStamp(running), warn: note?.warn }, latest: running, settled: null };
      return { line: composerStatus(input), problem: composerStatusIsProblem(input) };
    };
    expect(stopNote("stopped")).toBeNull();
    expect(after("nothing-running")).toEqual({ line: "Nothing was running to stop.", problem: false });
    expect(after("still-running")).toEqual({ line: "Could not stop it. The message will still run.", problem: true });
    // The CLI drops the message later: its request ends and the turn reports stopped.
    const note = stopNote("still-running")!;
    const ended = { activity: undefined, note: { text: note.text, at: requestStamp(running), warn: note.warn }, latest: req("completed"), settled: null, turn: { status: { kind: "stopped" as const }, at: 0 } };
    expect(composerStatus(ended)).toBe("Stopped");
    expect(composerStatusIsProblem(ended)).toBe(false);
  });

  it("reads Stop's answer from a daemon that sends no `outcome` (older than the page) by `stopped` alone (F10)", () => {
    expect(stopOutcomeOf({ stopped: true })).toBe("stopped");
    expect(stopOutcomeOf({ stopped: false })).toBe("nothing-running");
    expect(stopNote(stopOutcomeOf({ stopped: false }))?.text).toEqual(deferred.t("chat:composer.nothingToStop"));
    expect(stopOutcomeOf({ stopped: false, outcome: "still-running" })).toBe("still-running");
  });

  it("states that need the owner's attention never clear on their own", () => {
    for (const state of ["failed", "interrupted", "unknown", "refused"] as const) {
      expect(composerStatus({ activity: undefined, note: { text: null, at: "" }, latest: req(state), settled: "r1" })).not.toBe("");
    }
  });

  it("a note the page just produced wins over the request state it was written at", () => {
    const latest = req("completed");
    const note: ComposerNote = { text: deferred.t("chat:composer.failure.tooLarge"), at: requestStamp(latest) };
    expect(composerStatus({ activity: undefined, note, latest, settled: null })).toBe("Message is too large. Shorten it and send again; your draft is kept.");
  });

  it("a note never holds back the request: Queued shows, then the line goes quiet through the run and the end", () => {
    // The note was written while the request was queued (e.g. a check that came back "Queued").
    const queued = req("queued");
    const note: ComposerNote = { text: deferred.t("chat:request.queued"), at: requestStamp(queued) };
    const line = (latest: WebRequest, settled: string | null = null) => composerStatus({ activity: undefined, note, latest, settled });
    expect(line(queued)).toBe("Queued");
    // Running: the note has lapsed, and the line has nothing of its own to say.
    expect(line(req("running"))).toBe("");
    expect(line(req("completed"))).toBe("");
    expect(line(req("completed"), "r1")).toBe("");
    // A note written before the request was accepted lapses once it is.
    expect(composerStatus({ activity: undefined, note: { text: deferred.t("chat:composer.sending"), at: "" }, latest: queued, settled: null })).toBe("Queued");
  });
});

describe("composer status: what the SDK says about the turn", () => {
  const none: ComposerNote = { text: null, at: "" };
  const line = (latest: WebRequest | undefined, turn: TurnStatus | undefined, extra: Partial<Parameters<typeof composerStatus>[0]> = {}) =>
    composerStatus({ activity: undefined, note: none, latest, settled: null, turn, now: 10_000, ...extra });

  it("a running turn with nothing to add shows no words: never a bare \"… is working…\"", () => {
    const typing = { activity: TYPING_ACTIVITY };
    expect(line(req("running"), undefined)).toBe("");
    expect(line(undefined, undefined, typing)).toBe("");
    expect(line(req("running"), undefined, { ...typing, agent: "Claw" })).toBe("");
    // A tool that has only just started is not worth a word either.
    expect(line(req("running"), { status: { kind: "tool", tool: "Bash", elapsed: 1 }, at: 10_000 })).toBe("");
    // Typing over an earlier request's end: its "Completed" / "Stopped" / failure gives way, to nothing.
    expect(line(req("completed"), { status: { kind: "stopped" }, at: 0 }, typing)).toBe("");
    expect(line(req("failed"), undefined, typing)).toBe("");
    // Waiting in line is not working: it keeps its word (no dots show for it).
    expect(line(req("queued"), undefined)).toBe("Queued");
  });

  it("a screen reader still hears that the turn is working, exactly while the line is the running turn's", () => {
    const spoken = (latest: WebRequest | undefined, extra: Partial<Parameters<typeof composerStatus>[0]> = {}) =>
      composerStatusSpoken({ activity: undefined, note: none, latest, settled: null, now: 10_000, ...extra });
    expect(spoken(req("running"))).toBe("Tomo is working…");
    expect(spoken(undefined, { activity: TYPING_ACTIVITY, agent: "Claw" })).toBe("Claw is working…");
    expect(spoken(req("completed"), { activity: TYPING_ACTIVITY })).toBe("Tomo is working…");
    // With a detail shown, it is said ahead of it.
    expect(spoken(req("running"), { turn: { status: { kind: "retry", attempt: 2, max: 10, delayMs: 4000, error: "overloaded" }, at: 9_000 } })).toBe("Tomo is working…");
    // Any other line speaks for itself.
    for (const state of ["queued", "failed", "refused", "unknown", "interrupted"] as const) expect(spoken(req(state))).toBe("");
    // A plain finish shows nothing, so it is said instead, until settled; a stopped one shows "Stopped" and speaks for itself.
    expect(spoken(req("completed"))).toBe("Completed");
    expect(spoken(req("completed"), { settled: "r1" })).toBe("");
    expect(spoken(req("completed"), { turn: { status: { kind: "stopped" }, at: 0 } })).toBe("");
    expect(spoken(undefined)).toBe("");
    expect(spoken(req("running"), { activity: "Bash · running" })).toBe("");
    const running = req("running");
    expect(spoken(running, { note: { text: deferred.t("chat:composer.checkFailed"), at: requestStamp(running), warn: true } })).toBe("");
    expect(spoken(running, { note: { text: deferred.t("chat:composer.sending"), at: "" } })).toBe("Tomo is working…");
  });

  it("a retry is named while the turn runs, and never once it is over", () => {
    const retry: TurnStatus = { status: { kind: "retry", attempt: 2, max: 10, delayMs: 4000, error: "overloaded" }, at: 9_000 };
    expect(line(req("running"), retry)).toBe("Retrying 2/10 · claude is overloaded");
    expect(line(undefined, retry, { activity: TYPING_ACTIVITY })).toBe("Retrying 2/10 · claude is overloaded");
    expect(line(req("completed"), retry)).toBe("");
  });

  it("a tool's progress is shown only once it has run a while, counting on between reports", () => {
    const tool = (elapsed: number): TurnStatus => ({ status: { kind: "tool", tool: "mcp__tomo-internal__recall", elapsed }, at: 4_000 });
    expect(turnDetail(tool(1), 5_000)).toBe("");
    expect(turnDetail(tool(31), 4_000)).toBe("recall · 31s");
    expect(line(req("running"), tool(31))).toBe("recall · 37s");
    expect(toolName("Bash")).toBe("Bash");
    expect([elapsedLabel(59.9), elapsedLabel(125), elapsedLabel(3725)]).toEqual(["59s", "2m 05s", "1h 02m"]);
  });

  it("how the turn went outranks the bare request state, and still clears with a completed request", () => {
    const stopped: TurnStatus = { status: { kind: "stopped" }, at: 0 };
    expect(line(req("completed"), stopped)).toBe("Stopped");
    expect(line(req("completed"), stopped, { settled: "r1" })).toBe("");
    // A running turn is not the stopped one: the old outcome is not shown over it.
    expect(line(req("running"), stopped)).toBe("");
    expect(line(req("failed"), { status: { kind: "error", error: "authentication_failed" }, at: 0 }))
      .toBe("Claude didn't accept Tomo's sign-in. Run tomo login, then tomo restart, in a terminal on the Mac running Tomo, or check the API key in tomo config — not answered");
    expect(turnOutcome({ status: { kind: "error", error: "brand_new" }, at: 0 })).toBe("The model returned an error — not answered");
  });

  it("a refusal names the models", () => {
    const fallback: TurnStatus = { status: { kind: "refusal", model: "claude-fable-5-1[1m]", fallbackModel: "claude-opus-5-5" }, at: 0 };
    expect(line(req("running"), fallback)).toBe("Fable 5.1 declined · continuing on Opus 5.5");
    expect(line(req("completed"), fallback)).toBe("Fable 5.1 declined this; answered by Opus 5.5");
    expect(turnOutcome({ status: { kind: "refusal", model: "claude-fable-5-1" }, at: 0 })).toBe("Fable 5.1 declined this request");
    expect(modelLabel("claude-opus-5-5[1m]")).toBe("Opus 5.5");
  });

  it("the live rate-limit line is silent while allowed and names the window and reset otherwise", () => {
    const now = 1_000_000;
    expect(rateLimitNotice(undefined, now)).toBe("");
    expect(rateLimitNotice({ status: "allowed", at: now }, now)).toBe("");
    expect(rateLimitNotice({ status: "allowed_warning", limit: "five_hour", utilization: 91, resetsAt: now + 125 * 60_000, at: now }, now))
      .toBe("5-hour limit almost reached · 91% · resets in 2h 05m");
    expect(rateLimitNotice({ status: "rejected", limit: "seven_day_opus", resetsAt: now + 30 * 60_000, at: now }, now)).toBe("Weekly Opus limit reached · resets in 30m");
    expect(rateLimitNotice({ status: "rejected", at: now }, now)).toBe("Usage limit reached");
  });
});

describe("composer status: problems read as problems", () => {
  const problem = (latest: WebRequest | undefined, extra: Partial<Parameters<typeof composerStatus>[0]> = {}) =>
    composerStatusIsProblem({ activity: undefined, note: { text: null, at: "" }, latest, settled: null, now: 10_000, ...extra });
  it("marks failed, refused, unknown and interrupted requests; never progress or success", () => {
    for (const state of ["failed", "refused", "unknown", "interrupted"] as const) expect(problem(req(state))).toBe(true);
    for (const state of ["queued", "running", "completed"] as const) expect(problem(req(state))).toBe(false);
    expect(problem(undefined)).toBe(false);
    expect(problem(req("failed"), { activity: "Bash · running" })).toBe(false);
  });
  it("follows the SDK's outcome when that is what the line shows", () => {
    expect(problem(req("completed"), { turn: { status: { kind: "stopped" }, at: 0 } })).toBe(false);
    expect(problem(req("failed"), { turn: { status: { kind: "error", error: "rate_limit" }, at: 0 } })).toBe(true);
    expect(problem(req("completed"), { turn: { status: { kind: "refusal", model: "claude-fable-5-1" }, at: 0 } })).toBe(true);
    expect(problem(req("completed"), { turn: { status: { kind: "refusal", model: "claude-fable-5-1", fallbackModel: "claude-opus-5-5" }, at: 0 } })).toBe(false);
    // While a turn runs, a retry is progress.
    expect(problem(req("running"), { turn: { status: { kind: "retry", attempt: 2, max: 10, delayMs: 1, error: "overloaded" }, at: 0 } })).toBe(false);
  });
  it("follows the note that is shown: a warning note is a problem, a neutral one is not", () => {
    expect(problem(undefined, { note: { text: deferred.t("chat:composer.failure.tooLarge"), at: "", warn: true } })).toBe(true);
    expect(problem(undefined, { note: { text: deferred.t("chat:composer.sending"), at: "" } })).toBe(false);
    expect(problem(req("failed"), { note: { text: deferred.t("chat:composer.resendReview"), at: requestStamp(req("failed")) } })).toBe(false);
    expect(problem(req("completed"), { note: { text: deferred.t("chat:composer.checkFailed"), at: "old", warn: true } })).toBe(false);
  });
});

describe("what the owner just pressed", () => {
  const base = { settled: null, activity: TYPING_ACTIVITY, latest: req("running"), note: { text: null, at: "" } };
  it("a send on its way, or one that waits, is said over a running turn", () => {
    const input = { ...base, own: { text: deferred.t("chat:composer.sending") } };
    expect(composerStatus(input)).toBe("Sending…");
    expect(composerStatusSpoken(input)).toBe("");
    expect(composerStatusIsProblem(input)).toBe(false);
  });
  it("one that was taken back is a problem, said over a running turn too", () => {
    const input = { ...base, own: { text: deferred.t("chat:composer.unsent.changed"), warn: true } };
    expect(composerStatus(input)).toContain("Not sent");
    expect(composerStatusIsProblem(input)).toBe(true);
  });
  it("a send that failed is said over a running turn; other notes still wait for it", () => {
    const at = requestStamp(req("running")), text = deferred.t("chat:composer.failure.tooLarge");
    const failed = { ...base, note: { text, at, warn: true } };
    expect(composerStatus(failed)).toContain("too large");
    expect(composerStatusSpoken(failed)).toBe("");
    expect(composerStatusIsProblem(failed)).toBe(true);
    expect(composerStatus({ ...base, note: { text, at } })).toBe("");
    expect(composerStatus({ ...base, note: { text, at: "old", warn: true } })).toBe("");
  });
});
