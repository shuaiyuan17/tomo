import { describe, expect, it } from "vitest";
import {
  CliTurnTracker, cliWentBeforeAnswering, stopStep, stopTarget, stoppedByOwner,
  type InterruptAnswer, type StopAction, type StopAsk, type StopEntry, type StopStep, type StopView,
} from "../src/agent/cli-turn-tracker.js";
import type { TurnRequest } from "../src/agent/turn-request.js";

/**
 * The pure state of src/agent/cli-turn-tracker.ts: what the CLI's frames
 * say, per view, and Stop as a function of where its request stands. Each
 * table row is (state, frame or call) → (state, action); LiveSession's I/O
 * around them is the turn harness's (tests/turn-dispatch-*.test.ts).
 */

function request(uuid?: string, source?: string): TurnRequest {
  return {
    ...(uuid ? { message: { type: "user", message: { role: "user", content: "x" }, parent_tool_use_id: null, uuid } } : {}),
    ...(source ? { replyContext: { usage: { source } } } : {}),
    resolve: async () => {}, reject: () => {},
  } as unknown as TurnRequest;
}

describe("the CLI turn, as the event loop follows it", () => {
  type Frame =
    | { init: string[] } | { between: [string, string] } | { took: string[] } | { end: true };
  function apply(t: CliTurnTracker, frame: Frame, waiting: string[] = []): unknown {
    if ("init" in frame) return t.handledInit(frame.init);
    if ("between" in frame) return t.handledBetweenTurns(frame.between[0], frame.between[1], waiting);
    if ("took" in frame) return t.turnTook(frame.took);
    return t.endTurn();
  }
  const table: Array<[string, Frame[], Frame, { opened?: boolean; turn: null | { selfStarted: boolean; took: string[] } }]> = [
    ["an init naming a message opens that message's turn", [], { init: ["m1"] }, { opened: true, turn: { selfStarted: false, took: ["m1"] } }],
    ["an init naming none, on a CLI that never named one, is not taken for the CLI's own", [], { init: [] }, { opened: true, turn: { selfStarted: false, took: [] } }],
    ["an init naming none, on a CLI that names them, is a turn the CLI started itself", [{ init: ["m1"] }, { end: true }], { init: [] }, { opened: true, turn: { selfStarted: true, took: [] } }],
    ["an init mid-turn opens none and adds what it names", [{ init: ["m1"] }], { init: ["m2"] }, { opened: false, turn: { selfStarted: false, took: ["m1", "m2"] } }],
    ["a waiting message started between turns is the next turn's, whatever its init names", [{ init: ["m0"] }, { end: true }, { between: ["m1", "started"] }], { init: [] }, { opened: true, turn: { selfStarted: false, took: ["m1"] } }],
    ["a started one that completed between turns is not", [{ init: ["m0"] }, { end: true }, { between: ["m1", "started"] }, { between: ["m1", "completed"] }], { init: [] }, { opened: true, turn: { selfStarted: true, took: [] } }],
    ["a turn takes what an echo or a stamped frame names", [{ init: ["m1"] }], { took: ["m2"] }, { turn: { selfStarted: false, took: ["m1", "m2"] } }],
    ["no turn runs: taking is a no-op", [], { took: ["m2"] }, { turn: null }],
    ["a result ends the turn", [{ init: ["m1"] }], { end: true }, { turn: null }],
  ];
  it.each(table)("%s", (_name, before, frame, expected) => {
    const t = new CliTurnTracker();
    for (const f of before) apply(t, f, ["m1"]);
    const opened = apply(t, frame, ["m1"]);
    if (expected.opened !== undefined) expect(opened).toBe(expected.opened);
    expect(t.turn && { selfStarted: t.turn.selfStarted, took: [...t.turn.took] }).toEqual(expected.turn);
  });

  it.each([
    ["no init yet", [], false],
    ["an init naming its messages", [["m1", "m2"]], true],
    ["inits naming none (a CLI that never names them)", [[], []], false],
    ["one naming some, then one naming none (its own turn): it still names them", [["m1"], []], true],
  ] as const)("whether this CLI names a turn's messages on its init: %s", (_name, inits, names) => {
    const t = new CliTurnTracker();
    for (const named of inits) { t.handledInit(named); t.endTurn(); }
    expect(t.initsNameMessages).toBe(names);
  });

  it("a message started between turns that is no waiting request's opens nothing", () => {
    const t = new CliTurnTracker();
    t.handledInit(["m0"]); t.endTurn();
    t.handledBetweenTurns("other", "started", ["m1"]);
    t.handledInit([]);
    expect(t.turn?.selfStarted).toBe(true);
  });

  it("the first-command window ends with the first init the loop handled", () => {
    const t = new CliTurnTracker();
    expect(t.cliTurnStarted).toBe(false);
    t.handledInit(["m1"]);
    expect(t.cliTurnStarted).toBe(false);
    t.handledInitFrame();
    expect(t.cliTurnStarted).toBe(true);
  });
});

describe("one message's facts, per view, as the decisions read them", () => {
  type Call = ["taken" | "result" | "started" | "cancelled" | "completed", string];
  // mayRun: the read-ahead view (parked); resultArrived: a result named it; dropped: the loop's view.
  const table: Array<[string, Call[], { mayRun: boolean; resultArrived: boolean; dropped: boolean }]> = [
    ["nothing seen", [], { mayRun: false, resultArrived: false, dropped: false }],
    ["cancelled, never started: dropped", [["cancelled", "m"]], { mayRun: false, resultArrived: false, dropped: true }],
    ["started then cancelled: owed its result, not dropped", [["started", "m"], ["cancelled", "m"]], { mayRun: false, resultArrived: false, dropped: false }],
    ["cancelled after its result arrived: not dropped", [["result", "m"], ["cancelled", "m"]], { mayRun: true, resultArrived: true, dropped: false }],
    ["taken read ahead says nothing to the loop's view", [["taken", "m"], ["cancelled", "m"]], { mayRun: true, resultArrived: false, dropped: true }],
    ["a completed frame is not kept", [["completed", "m"]], { mayRun: false, resultArrived: false, dropped: false }],
  ];
  it.each(table)("%s", (_name, calls, expected) => {
    const t = new CliTurnTracker();
    for (const [what, uuid] of calls) {
      if (what === "taken") t.arrivedTaken(uuid);
      else if (what === "result") t.arrivedResult([uuid], null);
      else expect(t.handledLifecycle(uuid, what)).toBe(what !== "completed");
    }
    const m = request("m");
    expect({ mayRun: t.parkedMayRun(m), resultArrived: t.resultArrived(m), dropped: t.droppedByCli(m) }).toEqual(expected);
  });
});

describe("a result, read ahead and settled", () => {
  it("one naming the message ends its turn for Stop; one naming none, only for the request given", () => {
    const t = new CliTurnTracker();
    const a = request("a"); const b = request("b");
    t.arrivedResult(["a"], b);
    expect([t.resultArrived(a), t.resultArrived(b)]).toEqual([true, false]);
    t.arrivedResult([], b);
    expect(t.resultArrived(b)).toBe(true);
    t.clearResultArrived();
    expect([t.resultArrived(a), t.resultArrived(b)]).toEqual([true, false]);
    t.settlingResult(b);
    expect(t.resultArrived(b)).toBe(true);
  });

  it("a parked request may run once more results arrived than settled, or once the CLI took its message", () => {
    const t = new CliTurnTracker();
    const p = request("p");
    expect(t.parkedMayRun(p)).toBe(false);
    t.arrivedResult(["x"], null);
    expect(t.parkedMayRun(p)).toBe(true);
    t.handledResult();
    expect(t.parkedMayRun(p)).toBe(false);
    t.arrivedTaken("p");
    expect(t.parkedMayRun(p)).toBe(true);
  });
});

describe("Stop's slot at a result", () => {
  const table: Array<[string, (t: CliTurnTracker, cur: TurnRequest, parked: TurnRequest) => void, "cur" | "parked" | "none", { stopped: boolean; stays: boolean }]> = [
    ["no Stop", () => {}, "cur", { stopped: false, stays: false }],
    ["a Stop on the current turn: stopped, and the slot clears", (t, cur) => t.stopInterrupting(cur), "cur", { stopped: true, stays: false }],
    ["a Stop on the parked one pressed after this result arrived stays for its own turn", (t, _c, parked) => { t.arrivedResult(["cur"], null); t.stopInterrupting(parked); }, "parked", { stopped: false, stays: true }],
    ["a Stop settling another request as dropped takes the slot, then clears it: the current's result is not stopped", (t, cur) => { t.stopInterrupting(cur); const r = request("r"); t.stopInterrupting(r); t.clearStop(r); }, "cur", { stopped: false, stays: false }],
    ["a Stop on the parked one, past the results it was pressed after: a later turn's, cleared", (t, _c, parked) => { t.stopInterrupting(parked); }, "none", { stopped: false, stays: false }],
    ["a Stop on a request still current, pressed after this result arrived, which the loop then parks: stays for its own turn, whatever an earlier Stop left", (t, _c, parked) => { t.arrivedResult(["before"], null); t.stopInterrupting(request("earlier")); t.handledResult(); t.arrivedResult(["cur"], null); t.stopInterrupting(parked); }, "parked", { stopped: false, stays: true }],
  ];
  it.each(table)("%s", (_name, setup, _which, expected) => {
    const t = new CliTurnTracker();
    const cur = request("cur"); const parked = request("parked");
    setup(t, cur, parked);
    expect(t.stoppedAtResult(cur, parked)).toBe(expected.stopped);
    expect(t.stopRequestedFor !== null).toBe(expected.stays);
  });

  // Each step: a Stop asks with only its cancel out ("cancel"), a Stop asks and its interrupt goes out ("interrupt"),
  // or the oldest Stop still asking answers this. The last Stop asking then finds the request kept.
  type KeptStep = "cancel" | "interrupt" | "stopped" | "still-running";
  it.each([
    ["this Stop alone, its interrupt answered: the slot clears", ["interrupt"], false],
    ["another Stop asking with its interrupt out: the slot stays", ["interrupt", "interrupt"], true],
    ["another Stop asking with only its cancel out: the slot clears", ["cancel", "interrupt"], false],
    ["another answered stopped: the slot stays", ["interrupt", "stopped", "interrupt"], true],
    ["another answered kept before: the slot clears", ["interrupt", "still-running", "interrupt"], false],
    ["this Stop with only its cancel out, another's interrupt out: the slot stays", ["interrupt", "cancel"], true],
  ] as const satisfies ReadonlyArray<readonly [string, readonly KeptStep[], boolean]>)("a Stop that finds the request kept: %s", (_name, steps, stays) => {
    const t = new CliTurnTracker();
    const r = request("r");
    const asks: StopAsk[] = [];
    for (const step of steps as readonly KeptStep[]) {
      if (step === "cancel") asks.push(t.asking(r));
      else if (step === "interrupt") { const ask = t.asking(r); t.stopInterrupting(r, ask); asks.push(ask); }
      else t.answered(r, asks.shift()!, step);
    }
    const last = asks.at(-1)!;
    t.stopKept(r, last);
    expect(t.stopRequestedFor === r).toBe(stays);
  });

  it("a Stop's ask ends once: a second answer for it changes nothing, and another request's ask is not this one's", () => {
    const t = new CliTurnTracker();
    const r = request("r"); const other = request("r");
    const a = t.asking(r); const b = t.asking(r);
    t.answered(r, a, "still-running");
    t.answered(r, a, "stopped");
    expect(t.markOf(r)?.saidStopped).toBeUndefined();
    expect(t.stopPending(r)).toBe(true);
    t.answered(other, b, "stopped");
    expect(t.markOf(other)).toBeUndefined();
    t.answered(r, b, "still-running");
    expect(t.stopPending(r)).toBe(false);
  });

  it("clearStop clears only its own request's", () => {
    const t = new CliTurnTracker();
    const a = request("a"); const b = request("b");
    t.stopInterrupting(a);
    t.clearStop(b);
    expect(t.stopRequestedFor).toBe(a);
    t.clearStop(a);
    expect(t.stopRequestedFor).toBeNull();
  });
});

describe("Stop's marks on an attempt", () => {
  const table: Array<[string, Array<"cover" | "cancel" | "answered" | "dropped">, { mark: { cancelInFlight: boolean; dropped: boolean } | undefined; dropEndsIt: boolean }]> = [
    ["unmarked: a drop is not the owner's", [], { mark: undefined, dropEndsIt: false }],
    ["asked: a drop ends it", ["cover"], { mark: { cancelInFlight: false, dropped: false }, dropEndsIt: true }],
    ["a cancel in flight decides first", ["cover", "cancel"], { mark: { cancelInFlight: true, dropped: false }, dropEndsIt: false }],
    ["the cancel answered: a drop ends it", ["cover", "cancel", "answered"], { mark: { cancelInFlight: false, dropped: false }, dropEndsIt: true }],
    ["dropped down the batch while its own cancel is in flight: both kept", ["cover", "cancel", "dropped"], { mark: { cancelInFlight: true, dropped: true }, dropEndsIt: false }],
    ["covered again: the mark is kept", ["cover", "dropped", "cover"], { mark: { cancelInFlight: false, dropped: true }, dropEndsIt: true }],
  ];
  it.each(table)("%s", (_name, calls, expected) => {
    const t = new CliTurnTracker();
    const r = request("m");
    t.handledLifecycle("m", "cancelled");
    for (const c of calls) {
      if (c === "cover") t.cover(r);
      else if (c === "cancel") t.cancelling(r, true);
      else if (c === "answered") t.cancelling(r, false);
      else t.markDropped(r);
    }
    expect(t.markOf(r)).toEqual(expected.mark);
    expect(t.dropEndsIt(r)).toBe(expected.dropEndsIt);
  });

  // Each step: one Stop asks ("ask"), or the oldest Stop still asking returns this (none asking: nothing to answer).
  type Step = "ask" | "stopped" | "still-running" | "nothing-running" | "threw";
  it.each([
    ["asked, no answer yet: pending, and a death under it is outlived", ["ask"], true],
    ["asked, then answered that the CLI keeps it: a death after is not the Stop's", ["ask", "still-running"], false],
    ["asked, then nothing left to stop: not pending", ["ask", "nothing-running"], false],
    ["asked, and its Stop threw before it returned: not pending", ["ask", "threw"], false],
    ["asked again after such an answer: pending again", ["ask", "still-running", "ask"], true],
    ["answered stopped: pending for good, the owner was told it stopped", ["ask", "stopped"], true],
    ["answered stopped, then a later Stop kept: still pending", ["ask", "stopped", "ask", "still-running"], true],
    ["two Stops asked, the first kept: the second is still asked, pending", ["ask", "ask", "still-running"], true],
    ["two Stops asked, both kept: not pending", ["ask", "ask", "still-running", "still-running"], false],
    ["two Stops asked, the first kept, the second stopped: pending", ["ask", "ask", "still-running", "stopped"], true],
    ["never asked (withdrawn, or no Stop): no mark", [], false],
    ["an answer no ask counted changes nothing", ["still-running", "ask"], true],
  ] as const satisfies ReadonlyArray<readonly [string, readonly Step[], boolean]>)("a pending Stop: %s", (_name, calls, outlived) => {
    const t = new CliTurnTracker();
    const r = request("m");
    const asks: StopAsk[] = [];
    for (const c of calls as readonly Step[]) {
      if (c === "ask") asks.push(t.asking(r));
      else { const ask = asks.shift(); if (ask) t.answered(r, ask, c === "threw" ? undefined : c); }
    }
    expect(t.stopPending(r)).toBe(outlived);
    expect(t.diedWith(r)).toBe(outlived);
    expect(t.markOf(r)?.outlived === true).toBe(outlived);
    // Another request of the same message is not the one Stop asked about.
    expect(t.diedWith(request("m"))).toBe(false);
  });

  it("a Stop kept after the turn's result arrived answers as the result will settle: stopped while the slot still names it, else nothing-running", () => {
    const kept = { do: "kept", outcome: "as-settled", why: "refused" } as const;
    // Alone: its own interrupt held the slot, which its refusal clears.
    const alone = new CliTurnTracker(); const a = request("m");
    const lone = alone.asking(a);
    alone.stopInterrupting(a, lone);
    expect(alone.settleStop(a, lone, kept)).toBe("nothing-running");
    expect(alone.stoppedAtResult(a, undefined)).toBe(false);
    // Another Stop said stopped: the slot stays, and the result settles stopped.
    const two = new CliTurnTracker(); const b = request("m");
    const first = two.asking(b); const second = two.asking(b);
    two.stopInterrupting(b, first); two.stopInterrupting(b, second);
    expect(two.settleStop(b, first, { do: "answer", outcome: "stopped" })).toBe("stopped");
    expect(two.settleStop(b, second, kept)).toBe("stopped");
    expect(two.stoppedAtResult(b, undefined)).toBe(true);
    // Another Stop's interrupt still out: the slot stays for its answer.
    const out = new CliTurnTracker(); const c = request("m");
    const x = out.asking(c); const y = out.asking(c);
    out.stopInterrupting(c, x); out.stopInterrupting(c, y);
    expect(out.settleStop(c, x, kept)).toBe("stopped");
    expect(out.stopRequestedFor).toBe(c);
  });

  it("a drop ends only the attempt Stop asked about, not another request of the same message", () => {
    const t = new CliTurnTracker();
    const asked = request("m"); const other = request("m");
    t.cover(asked);
    t.handledLifecycle("m", "cancelled");
    expect([t.dropEndsIt(asked), t.dropEndsIt(other)]).toEqual([true, false]);
  });
});

describe("who Stop is about", () => {
  const base: StopEntry = { alive: true, ownersParked: false, current: "message", currentResultArrived: false, ownersClaim: false };
  const table: Array<[string, Partial<StopEntry>, ReturnType<typeof stopTarget>]> = [
    ["a closed session", { alive: false, ownersParked: true }, "nothing"],
    ["the owner's message parked behind the CLI's turn", { ownersParked: true, current: "unowned", ownersClaim: true }, "parked"],
    ["the owner's send waiting behind an unowned turn", { current: "unowned", ownersClaim: true }, "withdraw-claim"],
    ["the owner's send waiting behind an unowned turn whose result arrived: withdrawn, not nothing", { current: "unowned", ownersClaim: true, currentResultArrived: true }, "withdraw-claim"],
    ["someone else's send waiting behind an unowned turn: the CLI's turn", { current: "unowned" }, "current"],
    ["the owner's waiting send, behind a message's turn: that turn", { ownersClaim: true }, "current"],
    ["an unowned turn whose result arrived", { current: "unowned", currentResultArrived: true }, "nothing"],
    ["a turn whose result arrived", { currentResultArrived: true }, "nothing"],
    ["no current turn", { current: "none" }, "nothing"],
    ["a running turn", {}, "current"],
  ];
  it.each(table)("%s", (_name, entry, target) => {
    expect(stopTarget({ ...base, ...entry })).toBe(target);
  });

  it.each([["owner", true], ["task", true], ["cron", false], ["heartbeat", false], [undefined, false]] as const)("a turn from %s is the owner's to stop: %s", (source, owners) => {
    expect(stoppedByOwner(request("m", source))).toBe(owners);
  });
});

describe("Stop's steps", () => {
  const current: StopView = { alive: true, place: "current", resultArrived: false, droppedByCli: false, mayRun: false, dropped: false, uuid: "m" };
  const parked: StopView = { ...current, place: "parked" };
  const ok: InterruptAnswer = { answered: true, failed: false, latchable: false };
  const table: Array<[string, StopView, StopStep, StopAction]> = [
    ["cancelled in the CLI's queue", current, { at: "cancel-answered", answer: "cancelled" }, { do: "answer", outcome: "stopped" }],
    ["parked, kept, the CLI's turn still running: no interrupt", parked, { at: "cancel-answered", answer: "kept" }, { do: "answer", outcome: "still-running", log: "kept-parked" }],
    ["parked, kept, and the CLI dropped it", { ...parked, droppedByCli: true }, { at: "cancel-answered", answer: "kept" }, { do: "settle-dropped", parked: true }],
    ["parked, unanswered", parked, { at: "cancel-answered", answer: "unanswered" }, { do: "hard-stop" }],
    ["parked, and the CLI may run it: the interrupt", { ...parked, mayRun: true }, { at: "cancel-answered", answer: "kept" }, { do: "interrupt" }],
    ["parked on a closed session", { ...parked, alive: false }, { at: "cancel-answered", answer: "kept" }, { do: "answer", outcome: "nothing-running" }],
    ["moved on while the cancel was asked", { ...current, place: "elsewhere" }, { at: "cancel-answered", answer: "kept" }, { do: "answer", outcome: "nothing-running" }],
    ["its result arrived while the cancel was asked", { ...current, resultArrived: true }, { at: "cancel-answered", answer: "unanswered" }, { do: "answer", outcome: "nothing-running" }],
    ["current, and the CLI dropped it", { ...current, droppedByCli: true }, { at: "cancel-answered", answer: "kept" }, { do: "settle-dropped", parked: false }],
    ["current, kept", current, { at: "cancel-answered", answer: "kept" }, { do: "interrupt" }],
    ["current, unanswered: the interrupt, in what is left of the budget", current, { at: "cancel-answered", answer: "unanswered" }, { do: "interrupt" }],
    ["interrupted", current, { at: "interrupt-answered", answer: ok }, { do: "answer", outcome: "stopped", log: "interrupted" }],
    ["dropped while the interrupt was asked", { ...current, dropped: true }, { at: "interrupt-answered", answer: { ...ok, failed: true } }, { do: "answer", outcome: "stopped" }],
    ["the interrupt unanswered", current, { at: "interrupt-answered", answer: { ...ok, answered: false } }, { do: "hard-stop" }],
    ["the interrupt unanswered, its result in meanwhile", { ...current, resultArrived: true }, { at: "interrupt-answered", answer: { ...ok, answered: false } }, { do: "answer", outcome: "stopped" }],
    ["the interrupt unanswered, the turn moved on", { ...current, place: "elsewhere" }, { at: "interrupt-answered", answer: { ...ok, answered: false } }, { do: "answer", outcome: "stopped" }],
    ["the interrupt refused", current, { at: "interrupt-answered", answer: { ...ok, failed: true } }, { do: "kept", outcome: "still-running", why: "refused" }],
    ["the interrupt refused by a CLI that has gone", { ...current, alive: false }, { at: "interrupt-answered", answer: { ...ok, failed: true } }, { do: "kept", outcome: "nothing-running", why: "refused" }],
    ["the receipt lists it: it survives", current, { at: "interrupt-answered", answer: { ...ok, stillQueued: ["m"] } }, { do: "kept", outcome: "still-running", why: "survived" }],
    ["the receipt lists another", current, { at: "interrupt-answered", answer: { ...ok, stillQueued: ["other"] } }, { do: "answer", outcome: "stopped", log: "interrupted" }],
    ["the receipt lists it, in the first-command window: latched", current, { at: "interrupt-answered", answer: { ...ok, stillQueued: ["m"], latchable: true } }, { do: "answer", outcome: "stopped", log: "interrupted" }],
    ["the receipt lists one, for a turn no send started", { ...current, uuid: undefined }, { at: "interrupt-answered", answer: { ...ok, stillQueued: ["m"] } }, { do: "answer", outcome: "stopped", log: "interrupted" }],
    // F15: its result settled stopped while the interrupt was out; what the CLI answers after cannot take that back.
    ["the interrupt refused after its result settled stopped: stopped, as recorded", { ...current, place: "elsewhere", resultArrived: true, endedStopped: true }, { at: "interrupt-answered", answer: { ...ok, failed: true } }, { do: "answer", outcome: "stopped" }],
    ["the interrupt refused after its result settled stopped, the CLI gone since: stopped", { ...current, alive: false, place: "elsewhere", endedStopped: true }, { at: "interrupt-answered", answer: { ...ok, failed: true } }, { do: "answer", outcome: "stopped" }],
    ["the receipt lists it after its result settled stopped: stopped, as recorded", { ...current, place: "elsewhere", endedStopped: true }, { at: "interrupt-answered", answer: { ...ok, stillQueued: ["m"] } }, { do: "answer", outcome: "stopped" }],
    // Its result arrived but has not settled: the turn is over, and ends as the slot settles it, never still-running.
    ["the interrupt refused, its result arrived but not yet settled: as it settles", { ...current, resultArrived: true }, { at: "interrupt-answered", answer: { ...ok, failed: true } }, { do: "kept", outcome: "as-settled", why: "refused" }],
    ["the receipt lists it, its result arrived but not yet settled: as it settles", { ...current, resultArrived: true }, { at: "interrupt-answered", answer: { ...ok, stillQueued: ["m"] } }, { do: "kept", outcome: "as-settled", why: "survived" }],
    ["the interrupt refused after its result settled unstopped: as settled", { ...current, place: "elsewhere", resultArrived: true }, { at: "interrupt-answered", answer: { ...ok, failed: true } }, { do: "kept", outcome: "as-settled", why: "refused" }],
    ["the receipt lists it in the first-command window, its result arrived: interrupted", { ...current, resultArrived: true }, { at: "interrupt-answered", answer: { ...ok, stillQueued: ["m"], latchable: true } }, { do: "answer", outcome: "stopped", log: "interrupted" }],
  ];
  it.each(table)("%s", (_name, view, step, action) => {
    expect(stopStep(view, step as never)).toEqual(action);
  });

  const lostTable: Array<[string, StopView, StopStep, StopAction]> = [
    ["the cancel lost as the CLI went, the request still in place: outlived", current, { at: "cancel-answered", answer: "lost" }, { do: "outlived" }],
    ["the cancel lost, parked: outlived", parked, { at: "cancel-answered", answer: "lost" }, { do: "outlived" }],
    ["the cancel lost, the session's failure already in: outlived", { ...current, alive: false, place: "elsewhere", outlived: true }, { at: "cancel-answered", answer: "lost" }, { do: "outlived" }],
    ["the cancel lost to a close of Tomo's: nothing left", { ...current, alive: false }, { at: "cancel-answered", answer: "lost" }, { do: "answer", outcome: "nothing-running" }],
    ["the cancel lost after the request's result arrived: nothing left", { ...current, resultArrived: true }, { at: "cancel-answered", answer: "lost" }, { do: "answer", outcome: "nothing-running" }],
    ["the cancel lost after the turn moved on: nothing left", { ...current, place: "elsewhere" }, { at: "cancel-answered", answer: "lost" }, { do: "answer", outcome: "nothing-running" }],
    ["the interrupt lost as the CLI went: outlived", current, { at: "interrupt-answered", answer: { ...ok, failed: true, lost: true } }, { do: "outlived" }],
    ["the interrupt lost, the session's failure already in: outlived", { ...current, alive: false, place: "elsewhere", outlived: true }, { at: "interrupt-answered", answer: { ...ok, failed: true, lost: true } }, { do: "outlived" }],
    ["the interrupt lost to a close of Tomo's: nothing left", { ...current, alive: false }, { at: "interrupt-answered", answer: { ...ok, failed: true, lost: true } }, { do: "kept", outcome: "nothing-running", why: "lost" }],
    ["the interrupt lost after the turn moved on (its result settled stopped)", { ...current, place: "elsewhere" }, { at: "interrupt-answered", answer: { ...ok, failed: true, lost: true } }, { do: "answer", outcome: "stopped" }],
    ["the interrupt lost after its turn ended stopped (its result settled so), the CLI gone (crashed between): stopped, as the turn ended", { ...current, alive: false, place: "elsewhere", endedStopped: true }, { at: "interrupt-answered", answer: { ...ok, failed: true, lost: true } }, { do: "answer", outcome: "stopped" }],
    ["the interrupt lost after the turn moved on, the CLI gone, its turn not ended stopped: nothing left", { ...current, alive: false, place: "elsewhere" }, { at: "interrupt-answered", answer: { ...ok, failed: true, lost: true } }, { do: "kept", outcome: "nothing-running", why: "lost" }],
    ["the interrupt lost, dropped meanwhile: stopped", { ...current, dropped: true }, { at: "interrupt-answered", answer: { ...ok, failed: true, lost: true } }, { do: "answer", outcome: "stopped" }],
  ];

  // The CLI died with a Stop pending, and the attempt ended stopped: every Stop still asked answers so, whatever its answer.
  const dead: StopView = { ...current, alive: false, place: "elsewhere", outlived: true };
  const outlivedTable: Array<[string, StopStep, StopAction]> = [
    ["the interrupt refused", { at: "interrupt-answered", answer: { ...ok, failed: true } }, { do: "outlived" }],
    ["the receipt lists it", { at: "interrupt-answered", answer: { ...ok, stillQueued: ["m"] } }, { do: "outlived" }],
    ["the interrupt unanswered", { at: "interrupt-answered", answer: { ...ok, answered: false } }, { do: "outlived" }],
    ["the interrupt answered", { at: "interrupt-answered", answer: ok }, { do: "outlived" }],
    ["the cancel kept", { at: "cancel-answered", answer: "kept" }, { do: "outlived" }],
    ["the cancel unanswered", { at: "cancel-answered", answer: "unanswered" }, { do: "outlived" }],
    ["the cancel took it out: stopped all the same", { at: "cancel-answered", answer: "cancelled" }, { do: "answer", outcome: "stopped" }],
  ];
  it.each(outlivedTable)("read after the death it outlived: %s", (_name, step, action) => {
    expect(stopStep(dead, step as never)).toEqual(action);
  });
  it.each(lostTable)("%s", (_name, view, step, action) => {
    expect(stopStep(view, step as never)).toEqual(action);
  });

  const transport = (message: string, transportError: string) => Object.assign(new Error(message), { transportError });
  const sdkError = (message: string, errorClass: string) => Object.assign(new Error(message), { errorClass });
  it.each([
    ["the query closed before it answered", transport("Query closed before response received", "query_closed"), true],
    ["written to a child already killed or exited", transport("Cannot write to terminated process", "process_gone"), true],
    ["written to a child that exited with an error", transport("Cannot write to process that exited with error: Claude Code process exited with code 1", "process_gone"), true],
    ["a write to the child's stdin that threw", transport("Failed to write to process stdin: EPIPE", "process_gone"), true],
    ["written once the child's exit cleared the transport", transport("ProcessTransport is not ready for writing", "process_not_ready"), true],
    ["the child's exit (the stream's error)", sdkError("Claude Code process exited with code 1", "process_exited_nonzero"), true],
    ["the child killed by a signal (the stream's error)", sdkError("Claude Code process terminated by signal SIGKILL", "process_killed_by_signal"), true],
    ["the CLI's refusal", sdkError("interrupt refused", "control_request_failed"), false],
    ["the death's words with no field: read as a refusal", new Error("Claude Code process exited with code 1"), false],
    ["a refusal with no field", new Error("interrupt refused"), false],
    ["another transport error", transport("ProcessTransport output stream not available", "process_output_missing"), false],
    ["no Error", "boom", false],
  ] as const)("a rejection that is the query ending, not an answer: %s → %s", (_name, err, lost) => {
    expect(cliWentBeforeAnswering(err)).toBe(lost);
  });
});
