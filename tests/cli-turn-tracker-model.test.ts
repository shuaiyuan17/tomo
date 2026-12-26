import { describe, expect, it } from "vitest";
import { CliTurnTracker, stopStep, type StopAction, type StopAsk, type StopView } from "../src/agent/cli-turn-tracker.js";
import type { ReplyContext, TurnRequest } from "../src/agent/turn-request.js";
import type { StopOutcome } from "../src/runtime/session.js";

/**
 * Every ordering of overlapping Stops on one running turn, driven through the
 * real `CliTurnTracker` and `stopStep`, checked against one property: every
 * Stop's answer agrees with how the turn is recorded as ending. A `stopped`
 * answer means the turn ends stopped (never an error, never run again); no
 * `stopped` answer means the turn is not recorded stopped; and no Stop answers
 * `still-running` once the turn's result has arrived. No exemption: a
 * result settled stopped while an interrupt was out makes that Stop answer
 * `stopped` whatever the CLI says after (F15, docs/turn-dispatch-invariants.md).
 *
 * The glue around the tracker is a small copy of LiveSession's:
 * - press: `stopTarget` ("current" only while the session is alive and the
 *   turn's result has not arrived), then `stopTurnOf` (`asking`) and
 *   `askCliToStop` (`cancelling` around the cancel);
 * - an answer: `askCliToStop` reading `stopView`, then `applyStop`, whose
 *   tracker part is `settleStop` (the decision and the answer recorded in
 *   one step); `stopTurnOf`'s `finally` is a no-op after it;
 * - a result: `noteFrameArrived` (`arrivedResult`), then `handleResult`
 *   (`settlingResult`, `stoppedAtResult`, which marks `ReplyContext.stopped`);
 * - a block: `shipBlock`, which tells the tracker nothing (a tracker given a
 *   `shipped` hook would hear it here: a stopped answer must outlast it, as
 *   a block shipped after the answer may have been produced before it);
 * - the CLI's death: its rejections of what was still asked (`lost`, read
 *   by `cliWentBeforeAnswering`) and the stream's error (`consumeEvents` then
 *   `failTurn`, which asks `diedWith`), in either order.
 * A cancel the CLI answers true is not in the alphabet: once a turn took the
 * message, `cancelAsyncMessage` is a no-op (the queued case is the cancel
 * tests'). The settle-dropped action is not either (no `cancelled` frame).
 *
 * `TRACKER_MODEL_STOPS=3` widens it to three Stops (minutes; its timeout is an hour).
 */

type CancelKind = "kept" | "unanswered" | "lost";
type InterruptKind = "receipt" | "listed" | "refused" | "timeout" | "lost";
type Phase = "idle" | "cancel-out" | "interrupt-out" | "done";
type Ending = "stopped-result" | "stopped-outlived" | "stopped-hard" | "error-result" | "clean" | "error" | "retried";

interface StopState {
  phase: Phase;
  ask?: StopAsk;
  outcome?: StopOutcome;
  interruptSent?: boolean;
  /** The turn's result arrived while this Stop's interrupt was out. */
  resultWhileOut?: boolean;
  /** F15's shape: refused, or a receipt listing the message, read after the turn's result settled stopped while this interrupt was out. */
  keptAfterStoppedResult?: boolean;
  /** The turn's result had arrived when this Stop's answer was read. */
  answeredAfterResult?: boolean;
}

interface World {
  tracker: CliTurnTracker;
  request: TurnRequest & { replyContext: ReplyContext };
  /** The session's view: false once the stream's error was read, or Tomo closed it. */
  alive: boolean;
  /** The CLI process went: what is still asked can only be lost. */
  gone: boolean;
  current: boolean;
  resultArrived: boolean;
  /** An interrupt the CLI took (its receipt not listing the message): the result will be the interrupted turn's error result. */
  took: boolean;
  shipped: boolean;
  ending?: Ending;
  stops: StopState[];
  /** The H2 gap, put back: the answer recorded a step after the decision, the interrupt counted back before it. */
  gap: boolean;
  deferred: Array<() => void>;
}

interface Move { name: string; run: (w: World) => void }

const UUID = "u";

function fresh(stops: number, gap: boolean): World {
  const tracker = new CliTurnTracker();
  tracker.handledInitFrame();
  tracker.handledInit([UUID]);
  const request = { message: { uuid: UUID }, replyContext: {} } as unknown as World["request"];
  return {
    tracker, request, alive: true, gone: false, current: true, resultArrived: false, took: false, shipped: false,
    stops: Array.from({ length: stops }, () => ({ phase: "idle" as Phase })), gap, deferred: [],
  };
}

/** LiveSession.stopView. */
function view(w: World): StopView {
  const mark = w.tracker.markOf(w.request);
  return {
    alive: w.alive, place: w.current ? "current" : "elsewhere", resultArrived: w.tracker.resultArrived(w.request), droppedByCli: false, mayRun: false,
    dropped: mark?.dropped === true, outlived: mark?.outlived === true, endedStopped: w.request.replyContext.stopped === true, uuid: UUID,
  };
}

/** LiveSession.applyStop: settleStop, then the session's own part (only the hard stop changes the world here). */
function apply(w: World, s: StopState, action: StopAction): StopOutcome | "interrupt" {
  let done: StopOutcome | "interrupt";
  if (w.gap && action.do !== "interrupt") {
    // The H2 gap: the slot's part now, the answer recorded later (stopTurnOf's finally, a microtask on).
    s.ask!.interruptOut = false;
    if (action.do === "kept") w.tracker.stopKept(w.request, s.ask!);
    if (action.do === "outlived") w.tracker.stopInterrupting(w.request);
    const outcome = action.do === "answer" || action.do === "kept" ? action.outcome : "stopped";
    done = outcome !== "as-settled" ? outcome : w.tracker.stopRequestedFor === w.request ? "stopped" : "nothing-running";
    const ask = s.ask!;
    const said = done;
    w.deferred.push(() => { w.tracker.answered(w.request, ask, said); });
  } else {
    done = w.tracker.settleStop(w.request, s.ask!, action);
  }
  if (action.do === "hard-stop" && w.current) {
    // LiveSession.interrupt: the turn fails as stopped by the owner, and the session closes.
    w.ending ??= "stopped-hard";
    w.current = false;
    w.alive = false;
    w.gone = true;
  }
  return done;
}

function settled(s: StopState, outcome: StopOutcome): void {
  s.outcome = outcome;
  s.phase = "done";
}

function moves(w: World): Move[] {
  const out: Move[] = [];
  w.stops.forEach((s, i) => {
    // Stops are pressed in order; which one answers first is free.
    if (s.phase === "idle" && (i === 0 || w.stops[i - 1]!.phase !== "idle")) {
      out.push({ name: `press${i}`, run: (w) => {
        const s = w.stops[i]!;
        if (!w.alive || !w.current || w.tracker.resultArrived(w.request)) { settled(s, "nothing-running"); return; }
        s.ask = w.tracker.asking(w.request);
        w.tracker.cancelling(w.request, true);
        s.phase = "cancel-out";
      } });
    }
    if (s.phase === "cancel-out") {
      const kinds: CancelKind[] = w.gone ? ["lost"] : ["kept", "unanswered"];
      for (const kind of kinds) out.push({ name: `cancel${i}:${kind}`, run: (w) => {
        const s = w.stops[i]!;
        s.answeredAfterResult = w.tracker.resultArrived(w.request);
        w.tracker.cancelling(w.request, false);
        const done = apply(w, s, stopStep(view(w), { at: "cancel-answered", answer: kind }));
        if (done === "interrupt") { s.interruptSent = true; s.phase = "interrupt-out"; } else settled(s, done);
      } });
    }
    if (s.phase === "interrupt-out") {
      const kinds: InterruptKind[] = w.gone ? ["lost"] : ["receipt", "listed", "refused", "timeout"];
      for (const kind of kinds) out.push({ name: `interrupt${i}:${kind}`, run: (w) => {
        const s = w.stops[i]!;
        s.answeredAfterResult = w.tracker.resultArrived(w.request);
        if (kind === "receipt" && w.current && !w.resultArrived) w.took = true;
        if ((kind === "refused" || kind === "listed") && s.resultWhileOut && w.request.replyContext.stopped === true) s.keptAfterStoppedResult = true;
        const answer = {
          answered: kind !== "timeout", failed: kind === "refused" || kind === "lost", lost: kind === "lost",
          stillQueued: kind === "listed" ? [UUID] : [], latchable: false,
        };
        settled(s, apply(w, s, stopStep(view(w), { at: "interrupt-answered", answer })) as StopOutcome);
      } });
    }
  });
  if (w.deferred.length > 0) out.push({ name: "answered", run: (w) => { w.deferred.shift()!(); } });
  if (w.current && w.alive && !w.gone) {
    if (!w.shipped) out.push({ name: "ship", run: (w) => {
      w.shipped = true;
      (w.tracker as unknown as { shipped?: (request: TurnRequest) => void }).shipped?.(w.request);
    } });
    if (!w.resultArrived) {
      out.push({ name: "result-arrives", run: (w) => {
        w.tracker.arrivedResult([UUID], null);
        w.resultArrived = true;
        for (const s of w.stops) if (s.phase === "interrupt-out") s.resultWhileOut = true;
      } });
    } else {
      out.push({ name: "result-settles", run: (w) => {
        w.tracker.settlingResult(w.request);
        const stopped = w.tracker.stoppedAtResult(w.request, undefined);
        if (stopped) w.request.replyContext.stopped = true;
        w.tracker.handledResult();
        w.ending ??= stopped ? "stopped-result" : w.took ? "error-result" : "clean";
        w.current = false;
        w.tracker.settlingResult(null);
        w.tracker.endTurn();
        w.tracker.clearResultArrived();
      } });
    }
  }
  if (!w.gone && w.alive) out.push({ name: "cli-dies", run: (w) => { w.gone = true; } });
  if (w.gone && w.alive) out.push({ name: "stream-error", run: (w) => {
    w.alive = false;
    if (w.current) {
      const outlived = w.tracker.diedWith(w.request);
      if (outlived) w.request.replyContext.stopped = true;
      w.ending ??= outlived ? "stopped-outlived" : w.shipped ? "error" : "retried";
      w.current = false;
    }
    w.tracker.endTurn();
    w.tracker.clearResultArrived();
  } });
  return out;
}

/** What breaks the property in a finished run, by kind (empty: it holds). */
function disagreements(w: World): string[] {
  const found: string[] = [];
  const said = w.stops.some((s) => s.outcome === "stopped");
  const endedStopped = w.ending?.startsWith("stopped") === true;
  if (said && !endedStopped) found.push(`said-stopped-ended-${w.ending ?? "running"}`);
  if (endedStopped && !said) found.push(`stopped-unsaid-${w.ending}`);
  // A turn whose result had arrived is over: nothing of it will still run.
  if (w.stops.some((s) => s.outcome === "still-running" && s.answeredAfterResult)) found.push("still-running-after-result");
  if ((w.tracker.markOf(w.request)?.asks?.size ?? 0) > 0) found.push("ask-left");
  return found;
}

/** Depth-first over every ordering (state rebuilt by replaying the path: the tracker cannot be cloned). */
function explore(stops: number, gap = false): { runs: number; found: Map<string, string[]>; f15Reached: boolean } {
  const found = new Map<string, string[]>();
  let runs = 0;
  let f15Reached = false;
  const replay = (path: number[]): { w: World; log: string[] } => {
    const w = fresh(stops, gap);
    const log: string[] = [];
    for (const at of path) { const move = moves(w)[at]!; move.run(w); log.push(move.name); }
    return { w, log };
  };
  const walk = (path: number[]): void => {
    const { w, log } = replay(path);
    const next = moves(w);
    const finished = w.stops.every((s) => s.phase === "done") && w.deferred.length === 0 && !w.current;
    if (finished || next.length === 0) {
      runs++;
      if (w.stops.some((s) => s.keptAfterStoppedResult)) f15Reached = true;
      for (const kind of disagreements(w)) if (!found.has(kind)) found.set(kind, log);
      return;
    }
    for (let i = 0; i < next.length; i++) walk([...path, i]);
  };
  walk([]);
  return { runs, found, f15Reached };
}

const STOPS = Number(process.env.TRACKER_MODEL_STOPS ?? 2);

describe("overlapping Stops on one turn, every ordering (the real tracker and stopStep)", () => {
  it(`${STOPS} Stops: every answer agrees with the turn's recorded ending [P1, P2]`, () => {
    const { runs, found, f15Reached } = explore(STOPS);
    const unexpected = [...found].map(([kind, log]) => `${kind}: ${log.join(" → ")}`);
    expect(unexpected).toEqual([]);
    // F15's shape is reached (a result while an interrupt was out, then a refusal or a listing receipt), so the search covers it.
    expect(f15Reached).toBe(true);
    expect(runs).toBeGreaterThan(1000);
  }, STOPS > 2 ? 3_600_000 : 120_000);

  it("finds the H2 gap when it is put back (the answer recorded a step after the decision)", () => {
    const { found } = explore(2, true);
    expect([...found.keys()]).not.toEqual([]);
  }, 120_000);
});
