import { log } from "../logger.js";
import { isSpaceSessionKey, isTaskSessionKey } from "../sessions/keys.js";
import type { TurnEnd } from "./deferred-group-turns.js";
import type { BackoffTimers } from "./keyed-backoff.js";

/**
 * Automated turns held on a session forced compaction could not shrink
 * (force-compactor.ts): each one would be refused with "Prompt is too long",
 * and a refused turn can still be billed for the whole prompt.
 *
 *   blocked  no automated turn starts. Each waits here, in order, without a
 *            model call. A person's message is never asked about: it may be
 *            the owner fixing the session.
 *   probing  a compaction changed the file (the compactor's own retry, a
 *            `tomo lcm` run by hand, a /rewind): ONE automated turn runs, the
 *            oldest waiting first. Its result decides: reached the model, the
 *            block ends; refused for size, blocked again. A result that says
 *            neither lets another turn try after a gap, a few times at most.
 *
 * The block ends when a turn on the session reaches the model, or the
 * session starts over (/new). The waiting turns then go back through the
 * session's queue in the order they came, each asking again when its turn
 * comes, so a session that fills again holds the rest.
 *
 * While blocked the compaction is tried again only on this schedule (the
 * compactor's hourly limit first, then CONTEXT_BLOCK_RETRY_BASE_MS doubling
 * per attempt that did not help, up to CONTEXT_BLOCK_RETRY_CAP_MS), so at
 * most one probe is spent per attempt. When no compaction can be started
 * from here at all, the schedule lets one turn through instead: nothing else
 * would ever ask the compactor again while every automated turn is held.
 *
 * A timer is armed for as long as a block lasts, held turns or not: the
 * producers that skip rather than wait (sub-session and usage-limit wakes,
 * the rollup nudge) leave nothing here to probe with. While probing with
 * nothing held they are told (`onMayRun`) that one turn may try, and the
 * first to come is the probe; the timer tells them again on the schedule,
 * with no compaction while the last one is untested. A compaction started
 * here that never reports back (its run threw) is asked for again. After a
 * compaction that changed nothing, the next step lets one turn try before
 * compacting again: the session may take turns anyway, and with no person
 * writing nothing else would ever find out.
 *
 * A person's message is not held, but in a group's own session, on a
 * channel that marks every group text addressed (iMessage), each one would
 * still be a doomed call: there a group turn starts at most once per
 * CONTEXT_BLOCK_GROUP_TURN_GAP_MS while turns would be held
 * (`groupTurnMayStart`). What comes inside the window is held back in the
 * inbound queue (about one window of traffic), still owed in the inbox, and
 * runs as one turn when the window ends, or at once when one turn may try the
 * session or the block ends (`onMayRun`), so the limit never keeps a try from
 * happening. Nothing on the key runs ahead of what is held back: a later
 * message joins it, in order (InboundTurns, InboundQueue.holdBackInbound).
 *
 * In memory, like the compactor's own give-up state: after a restart the
 * session is open, and the first refused turn starts the compactor over.
 * `task:` and `space:` sessions are not held: their turns have their own
 * failure handling (subsessions/failure.ts).
 */

export const CONTEXT_BLOCK_RETRY_BASE_MS = 30 * 60_000;
export const CONTEXT_BLOCK_RETRY_CAP_MS = 4 * 60 * 60_000;
/** Between two probes whose result said nothing about size, and before asking again for a compaction that could not start. */
export const CONTEXT_BLOCK_PROBE_GAP_MS = 5 * 60_000;
/**
 * Probes in a row whose result said nothing about size before the gate closes
 * again. Such a result never reached the API with tokens in (the turn threw,
 * was stopped, or ended in the CLI): it is no proof the session fits, so the
 * gate does not open on it; past this many the schedule takes over again.
 */
export const CONTEXT_BLOCK_MAX_SILENT_PROBES = 3;
/** Waiting turns per session; one more is refused (and logged) rather than kept. */
export const CONTEXT_BLOCK_MAX_HELD = 200;
/** While blocked, between two group turns on a channel where every group text counts as addressed (`groupTurnMayStart`). */
export const CONTEXT_BLOCK_GROUP_TURN_GAP_MS = 5 * 60_000;

/** gave-up: the compactor's hourly limit. failed: runs that changed nothing. waiting-for-summary: no summary to be had for now. */
export type ContextBlockReason = "gave-up" | "failed" | "waiting-for-summary";

/** Why the compactor cannot make a session fit for now, and when it will next try (ForceCompactor.blocked). */
export interface CompactorBlock {
  reason: ContextBlockReason;
  until?: number;
}

/** What a held turn is, as the owner is told it was dropped at shutdown. */
export type HeldTurnCategory = "heartbeat" | "subsessionReport" | "systemNotice" | "restartNotice" | "other";

/** A held turn a shutdown dropped, with nothing on disk to run it after the restart. */
export interface DroppedHeldTurn {
  key: string;
  category: HeldTurnCategory;
}

export interface HeldTurnInfo {
  /** What kind of turn it is, for the log: `scheduled job "x"`, `heartbeat`, `task-relay: subsession-report`. */
  kind: string;
  /** For the owner, when a shutdown drops it. */
  category?: HeldTurnCategory;
  /** Something on disk runs it after a restart (a due scheduled job, a reserved deferred turn). */
  kept?: boolean;
  /** Turns with the same value are one while they wait; the newest prompt runs. Absent: each waits on its own. */
  coalesce?: string;
  /** `skip`: not kept, false at once (its producer asks again by itself). */
  whenBlocked?: "hold" | "skip";
  /** It starts waiting (a scheduled job gives its claim back). */
  onHeld?: () => void;
  /** Shutdown found it still waiting; it resolves false right after. */
  onShutdown?: () => void;
  /** Asked once it has settled: it was not run, being too late (a scheduled job past its window). */
  late?: () => boolean;
}

/** What became of the turns held in a block that ended, once they have all settled. */
export interface BlockEnd {
  /**
   * Held turns that ran to a result (the probe that ended the block among
   * them). One that threw, failed, or was not run for another reason than
   * lateness is in neither count: the owner's line stays short and true.
   */
  ran: number;
  /** Held turns not run as too late. */
  late: number;
}

export interface ContextBlockDeps {
  /** The session's turn queue (SessionQueue.enqueue). */
  enqueue(key: string, task: () => Promise<void>): Promise<unknown>;
  /** Start a forced compaction no turn asked for (ForceCompactor.retryBlocked). `busy`: not now. `off`: never in this process. */
  retryCompaction(key: string): "started" | "busy" | "off";
  /**
   * Asked before each automated turn on a key that is not blocked: is the
   * compactor unable to make it fit for now (ForceCompactor.blocked)? The one
   * place the compactor's states are read, so a new one closes the gate too.
   */
  blockedBy?(key: string): CompactorBlock | undefined;
  /** A block began on that answer (the compactor tells the owner). */
  onBlocked?(key: string, reason: ContextBlockReason): void;
  /** A compact published from outside the session's own turns is waiting to be loaded (`tomo lcm` by hand). */
  compactPending?(key: string): boolean;
  now?: () => number;
  timers?: BackoffTimers;
}

interface HeldTurn {
  info: HeldTurnInfo;
  /** `held` is true: the turn waited (a scheduled job claims its run again). */
  run: (held: boolean) => Promise<TurnEnd>;
  settle: (ok: boolean) => void;
  done: Promise<boolean>;
}

interface Block {
  reason: ContextBlockReason;
  since: number;
  phase: "blocked" | "probing";
  /** A probe is queued or running. */
  probeInFlight: boolean;
  nextProbeAt: number;
  /** Compactions and probes that did not help, for the retry delay. */
  failures: number;
  /** When the compaction may be tried again. */
  retryAt: number;
  /** The last compaction changed nothing: the schedule's next step lets one turn try instead of compacting again. */
  tryNext: boolean;
  /** Probing on that check, not after a compaction that changed something: if no turn comes, the schedule compacts again. */
  checking: boolean;
  /** A compaction this started has not reported its end (`compacted`). */
  retryRunning: boolean;
  /** Probes in this probing phase whose result said nothing about size. */
  silentProbes: number;
  /** Turns of an earlier block on the key whose end was not told yet: this block's end tells them. */
  carried: HeldTurn[];
  /** The held turn running as the probe, while it runs. */
  probeTurn?: HeldTurn;
  retryTimer?: unknown;
  probeTimer?: unknown;
  /** When the last group turn `groupTurnMayStart` let start, and the timer for the end of its window. */
  groupTurnAt?: number;
  groupTimer?: unknown;
  held: HeldTurn[];
  /** Kinds already logged at info in this block. */
  logged: Set<string>;
}

/** `setTimeout` fires at once past this. */
const MAX_TIMER_MS = 2 ** 31 - 1;

const realTimers: BackoffTimers = {
  set: (fn, ms) => {
    const t = setTimeout(fn, Math.min(ms, MAX_TIMER_MS));
    t.unref?.();
    return t;
  },
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export class ContextBlock {
  private readonly blocks = new Map<string, Block>();
  private readonly refusalCount = new Map<string, number>();
  private readonly mayRunListeners: Array<(key: string) => void> = [];
  private readonly endedListeners: Array<(key: string, end: BlockEnd) => void> = [];
  private readonly now: () => number;
  private readonly timers: BackoffTimers;
  private stopped = false;
  /** Per key, the turns of the block that ended last, until they have settled and its end is told. */
  private readonly ending = new Map<string, HeldTurn[]>();

  constructor(private readonly deps: ContextBlockDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.timers = deps.timers ?? realTimers;
  }

  /** Sessions whose automated turns this can hold. */
  static gates(key: string): boolean {
    return !isTaskSessionKey(key) && !isSpaceSessionKey(key);
  }

  /** Automated turns are held on the key (blocked, or waiting for a probe's result). */
  isBlocked(key: string): boolean {
    return this.blocks.has(key);
  }

  /**
   * An automated turn sent now would wait or be skipped: blocked, or probing
   * with the probe taken or not due. False when it would run (open, or it
   * would be the probe). What a producer that skips rather than waits asks.
   * Asks the compactor as `through` does, so a block it reports begins here
   * (the owner told, the schedule armed) rather than on the skipped turn.
   */
  wouldHold(key: string): boolean {
    const block = this.blocks.get(key) ?? this.blockFromCompactor(key);
    return !!block && !(block.held.length === 0 && this.probeFree(block));
  }

  /**
   * A group turn on a channel where every group text counts as addressed,
   * asked once `wouldHold` said true: may it start now? One per
   * CONTEXT_BLOCK_GROUP_TURN_GAP_MS. True starts the window. False inside it;
   * `onWindowEnd` is then called once, when the window ends, unless the block
   * ends first (its end tells `onMayRun`).
   */
  groupTurnMayStart(key: string, onWindowEnd: () => void): boolean {
    const block = this.blocks.get(key);
    if (!block) return true;
    const now = this.now();
    // A clock set back counts as the window over: else it could last for as long as the clock went back.
    if (block.groupTurnAt === undefined || now < block.groupTurnAt || now - block.groupTurnAt >= CONTEXT_BLOCK_GROUP_TURN_GAP_MS) {
      block.groupTurnAt = now;
      return true;
    }
    if (block.groupTimer === undefined) {
      block.groupTimer = this.timers.set(() => {
        block.groupTimer = undefined;
        if (this.blocks.get(key) !== block || this.stopped) return;
        try {
          onWindowEnd();
        } catch (err) {
          log.warn({ err, sessionKey: key }, "A context-block listener failed");
        }
      }, block.groupTurnAt + CONTEXT_BLOCK_GROUP_TURN_GAP_MS - now);
    }
    return false;
  }

  /** What is waiting on the key, for the log and tests. */
  state(key: string): { phase: "blocked" | "probing"; reason: ContextBlockReason; since: number; held: string[] } | undefined {
    const block = this.blocks.get(key);
    return block && { phase: block.phase, reason: block.reason, since: block.since, held: block.held.map((h) => h.info.kind) };
  }

  /**
   * Told when automated turns may run on a key again: its block ended, or one
   * turn may try the session and nothing held is there to be it. The
   * producers that skipped while it was held ask again.
   */
  onMayRun(listener: (key: string) => void): void {
    this.mayRunListeners.push(listener);
  }

  /**
   * Told when a block has ended and every turn it held has settled: how many
   * ran, how many were too late. Once per block: a block that begins before
   * the last one's turns settled carries them, and its end tells both.
   */
  onEnded(listener: (key: string, end: BlockEnd) => void): void {
    this.endedListeners.push(listener);
  }

  /**
   * Forced compaction gave up on the key. True when this starts a block (the
   * caller tells the owner once); false when one is already on, or the key is
   * not held. `retryAt`: when the compactor will take another run; on a block
   * already on it only pushes the schedule's next step later. The compactor
   * saying so is the end of any retry this started.
   */
  block(key: string, reason: ContextBlockReason, retryAt: number): boolean {
    if (this.stopped || !ContextBlock.gates(key)) return false;
    const existing = this.blocks.get(key);
    if (existing) {
      existing.phase = "blocked";
      existing.retryRunning = false;
      // A timer that just fired (early, or on a clock set back) leaves none armed: one is armed again.
      if (retryAt > existing.retryAt || existing.retryTimer === undefined) this.armRetry(key, existing, Math.max(retryAt, this.now()));
      return false;
    }
    const now = this.now();
    const block: Block = { reason, since: now, phase: "blocked", probeInFlight: false, nextProbeAt: 0, failures: 0, retryAt: 0, tryNext: false, checking: false, retryRunning: false, silentProbes: 0, carried: [], held: [], logged: new Set() };
    // Blocked again before the last block's turns settled: one block to the
    // owner, whose end is told once, when this one ends.
    const ending = this.ending.get(key);
    if (ending) {
      this.ending.delete(key);
      block.carried = ending;
    }
    this.blocks.set(key, block);
    this.armRetry(key, block, Math.max(retryAt, now));
    log.warn({ sessionKey: key, reason, retryAt: new Date(block.retryAt).toISOString() },
      "Automated turns paused: the session's context is full and forced compaction could not shrink it");
    return true;
  }

  /**
   * A compaction of a blocked key ended (forced, or a manual one the session
   * loaded). `changed`: it rewrote something, so one turn may try.
   */
  compacted(key: string, changed: boolean): void {
    const block = this.blocks.get(key);
    if (!block) return;
    block.retryRunning = false;
    if (!changed) {
      // Probing: a probe's result re-arms the retry, and without one the
      // schedule's timer (armed by letOneTry) is still running.
      if (block.phase === "probing") return;
      block.failures++;
      block.tryNext = true;
      this.armRetry(key, block, this.now() + this.retryDelay(block));
      return;
    }
    this.letOneTry(key, block, "the session was compacted");
  }

  /**
   * One automated turn may run, the oldest waiting first; its result opens
   * the gate or closes it again. The retry stays armed for a probe that never
   * comes.
   */
  private letOneTry(key: string, block: Block, why: string, checking = false): void {
    block.checking = checking;
    if (block.phase !== "probing") {
      block.phase = "probing";
      block.silentProbes = 0;
      block.nextProbeAt = this.now();
      log.info({ sessionKey: key, why, waiting: block.held.length }, "Context block: one automated turn will try the session");
    }
    this.armRetry(key, block, this.now() + this.retryDelay(block));
    this.pump(key, block);
  }

  /**
   * A turn on the key was refused for size. `wait`: the key is blocked and
   * its next compaction is not due, so the caller starts none.
   */
  refused(key: string): "go" | "wait" {
    this.refusalCount.set(key, this.refusals(key) + 1);
    const block = this.blocks.get(key);
    if (!block) return "go";
    const now = this.now();
    if (block.phase === "probing") {
      block.phase = "blocked";
      block.failures++;
      this.clearProbeTimer(block);
      this.armRetry(key, block, now + this.retryDelay(block));
      log.warn({ sessionKey: key, waiting: block.held.length, retryAt: new Date(block.retryAt).toISOString() },
        "Context block: the turn after the compaction was still refused as too long; automated turns stay paused");
      return "wait";
    }
    if (now < block.retryAt) return "wait";
    // Due: the caller tries now. Armed again first, so a try that cannot start is asked again.
    this.armRetry(key, block, now + CONTEXT_BLOCK_PROBE_GAP_MS);
    return "go";
  }

  /** How many turns on the key were refused for size in this process: a turn compares it before and after itself. */
  refusals(key: string): number {
    return this.refusalCount.get(key) ?? 0;
  }

  /** The block is over: a turn reached the model, or the session started over. The waiting turns run, in order. */
  open(key: string, why: string): void {
    const block = this.blocks.get(key);
    if (!block) return;
    this.blocks.delete(key);
    this.clearRetry(block);
    this.clearProbeTimer(block);
    this.clearGroupTimer(block);
    log.info({ sessionKey: key, why, waiting: block.held.length, heldForMs: this.now() - block.since },
      "Automated turns resumed: the session's context fits again");
    const turns = [...new Set([...block.carried, ...(block.probeInFlight && block.probeTurn ? [block.probeTurn] : []), ...block.held])];
    for (const turn of block.held.splice(0)) this.resume(key, turn, false);
    this.ending.set(key, turns);
    this.tellMayRun(key);
    void Promise.all(turns.map((t) => t.done)).then((ok) => {
      // Superseded by a block that carries these turns, or shutdown began.
      if (this.ending.get(key) !== turns || this.stopped) return;
      this.ending.delete(key);
      const late = turns.map((t) => this.wasLate(t));
      this.tellEnded(key, { ran: ok.filter((ran, i) => ran && !late[i]).length, late: late.filter(Boolean).length });
    });
  }

  private wasLate(turn: HeldTurn): boolean {
    try {
      return turn.info.late?.() === true;
    } catch {
      return false;
    }
  }

  private tellEnded(key: string, end: BlockEnd): void {
    for (const listener of this.endedListeners) {
      try {
        listener(key, end);
      } catch (err) {
        log.warn({ err, sessionKey: key }, "A context-block listener failed");
      }
    }
  }

  private tellMayRun(key: string): void {
    for (const listener of this.mayRunListeners) {
      try {
        listener(key);
      } catch (err) {
        log.warn({ err, sessionKey: key }, "A context-block listener failed");
      }
    }
  }

  /**
   * Run an automated turn on `key`, or keep it while the key is blocked. Called
   * from inside the session's queue; a kept turn leaves the queue at once and
   * answers through `deferred`.
   */
  async through(key: string, info: HeldTurnInfo, run: (held: boolean) => Promise<TurnEnd>): Promise<TurnEnd> {
    const block = this.blocks.get(key) ?? this.blockFromCompactor(key);
    if (!block) return run(false);
    if (block.phase === "blocked" && this.compactPending(key)) this.compacted(key, true);
    if (block.held.length === 0 && this.probeFree(block)) {
      block.probeInFlight = true;
      return this.runProbe(key, block, () => run(false));
    }
    if (info.whenBlocked === "skip") {
      this.logHeld(key, block, info.kind, "Automated turn skipped without a model call (the session's context is full)");
      return false;
    }
    return this.hold(key, block, info, run);
  }

  /** The compactor says the key cannot fit for now, and no block is on yet: one begins here. */
  private blockFromCompactor(key: string): Block | undefined {
    let why: CompactorBlock | undefined;
    try {
      why = this.deps.blockedBy?.(key);
    } catch (err) {
      log.warn({ err, sessionKey: key }, "Could not ask the compactor whether the session is blocked");
    }
    if (!why || !this.block(key, why.reason, why.until ?? this.now() + CONTEXT_BLOCK_RETRY_BASE_MS)) return undefined;
    try {
      this.deps.onBlocked?.(key, why.reason);
    } catch (err) {
      log.warn({ err, sessionKey: key }, "A context-block listener failed");
    }
    return this.blocks.get(key);
  }

  /**
   * Shutdown: nothing waits past it. What was kept on disk (a scheduled job
   * still due) runs after the restart; the rest were in memory only, and
   * are returned so the owner can be told.
   */
  stop(): DroppedHeldTurn[] {
    this.stopped = true;
    const dropped: DroppedHeldTurn[] = [];
    for (const [key, block] of this.blocks) {
      this.clearRetry(block);
      this.clearProbeTimer(block);
      this.clearGroupTimer(block);
      if (block.held.length > 0) log.warn({ sessionKey: key, waiting: block.held.map((h) => h.info.kind) }, "Shutdown with automated turns still held for a full context");
      for (const turn of block.held.splice(0)) {
        if (!turn.info.kept) dropped.push({ key, category: turn.info.category ?? "other" });
        try {
          turn.info.onShutdown?.();
        } catch (err) {
          log.warn({ err, sessionKey: key }, "A held turn's shutdown hook failed");
        }
        turn.settle(false);
      }
    }
    this.blocks.clear();
    return dropped;
  }

  private hold(key: string, block: Block, info: HeldTurnInfo, run: (held: boolean) => Promise<TurnEnd>): TurnEnd {
    const same = info.coalesce === undefined ? undefined : block.held.find((h) => h.info.coalesce === info.coalesce);
    if (same) {
      // One turn for all of them, on the newest prompt, where the first one waits.
      same.run = run;
      same.info = { ...info, onHeld: undefined };
      log.debug({ sessionKey: key, turn: info.kind }, "Automated turn merged into the one already held for a full context");
      return { deferred: same.done };
    }
    if (block.held.length >= CONTEXT_BLOCK_MAX_HELD) {
      log.error({ sessionKey: key, turn: info.kind, waiting: block.held.length }, "Automated turn dropped: too many are already held for this session's full context");
      return false;
    }
    let settle!: (ok: boolean) => void;
    const done = new Promise<boolean>((resolve) => { settle = resolve; });
    block.held.push({ info, run, settle, done });
    try {
      info.onHeld?.();
    } catch (err) {
      log.warn({ err, sessionKey: key, turn: info.kind }, "A held turn's hook failed");
    }
    this.logHeld(key, block, info.kind, "Automated turn held without a model call (the session's context is full and forced compaction could not shrink it)");
    return { deferred: done };
  }

  /** At info once per kind in a block, then at debug: a producer that asks every minute says it once. */
  private logHeld(key: string, block: Block, kind: string, message: string): void {
    const fields = { sessionKey: key, turn: kind, waiting: block.held.length };
    if (block.logged.has(kind)) {
      log.debug(fields, message);
      return;
    }
    block.logged.add(kind);
    log.info(fields, message);
  }

  private compactPending(key: string): boolean {
    try {
      return this.deps.compactPending?.(key) ?? false;
    } catch (err) {
      log.warn({ err, sessionKey: key }, "Could not check for a compaction waiting to be loaded");
      return false;
    }
  }

  private probeFree(block: Block): boolean {
    return block.phase === "probing" && !block.probeInFlight && this.now() >= block.nextProbeAt;
  }

  /**
   * While probing: the oldest waiting turn goes back to the queue as the
   * probe. With none waiting, the producers that skipped are told one may try.
   */
  private pump(key: string, block: Block): void {
    if (!this.probeFree(block)) return;
    if (block.held.length === 0) {
      this.tellMayRun(key);
      return;
    }
    block.probeInFlight = true;
    const turn = block.held.shift()!;
    block.probeTurn = turn;
    this.resume(key, turn, true);
  }

  /** Back through the session's queue. Asked again when its turn comes: the key may be blocked again by then. */
  private resume(key: string, turn: HeldTurn, asProbe: boolean): void {
    let end: TurnEnd | undefined;
    this.deps.enqueue(key, async () => {
      const block = this.blocks.get(key);
      if (this.stopped) {
        turn.info.onShutdown?.();
        end = false;
        return;
      }
      if (!block) {
        end = await turn.run(true);
        return;
      }
      const probe = asProbe && block.probeInFlight && block.phase === "probing";
      if (!probe && asProbe) {
        block.probeInFlight = false;
        block.probeTurn = undefined;
      }
      if (probe || (block.held.length === 0 && this.probeFree(block))) {
        block.probeInFlight = true;
        block.probeTurn = turn;
        end = await this.runProbe(key, block, () => turn.run(true));
        return;
      }
      // Blocked again before its turn came: it waits where it was.
      if (asProbe) block.held.unshift(turn);
      else block.held.push(turn);
    }).then(
      () => { if (end !== undefined) void Promise.resolve(typeof end === "boolean" ? end : end.deferred).then(turn.settle, () => turn.settle(false)); },
      (err: unknown) => {
        log.error({ err, sessionKey: key, turn: turn.info.kind }, "A held automated turn failed in the queue");
        const block = this.blocks.get(key);
        if (asProbe && block) this.probeEnded(key, block);
        turn.settle(false);
      },
    );
  }

  private async runProbe(key: string, block: Block, run: () => Promise<TurnEnd>): Promise<TurnEnd> {
    try {
      return await run();
    } finally {
      this.probeEnded(key, block);
    }
  }

  /**
   * The probe is over. Its verdict came through `open` or `refused`. Without
   * one, another turn may try after a gap; but a check step gets one try,
   * and a compaction CONTEXT_BLOCK_MAX_SILENT_PROBES, before the gate closes
   * again as on a refusal.
   */
  private probeEnded(key: string, block: Block): void {
    if (this.blocks.get(key) !== block) return;
    block.probeInFlight = false;
    block.probeTurn = undefined;
    if (block.phase !== "probing") return;
    block.silentProbes++;
    if (block.checking || block.silentProbes >= CONTEXT_BLOCK_MAX_SILENT_PROBES) {
      block.phase = "blocked";
      block.checking = false;
      block.failures++;
      this.clearProbeTimer(block);
      this.armRetry(key, block, this.now() + this.retryDelay(block));
      log.info({ sessionKey: key, probes: block.silentProbes, waiting: block.held.length, retryAt: new Date(block.retryAt).toISOString() },
        "Context block: the turns that tried the session said nothing about its size; automated turns stay paused");
      return;
    }
    block.nextProbeAt = this.now() + CONTEXT_BLOCK_PROBE_GAP_MS;
    this.clearProbeTimer(block);
    block.probeTimer = this.timers.set(() => {
      block.probeTimer = undefined;
      if (this.blocks.get(key) === block) this.pump(key, block);
    }, CONTEXT_BLOCK_PROBE_GAP_MS);
  }

  private retryDelay(block: Block): number {
    return Math.min(CONTEXT_BLOCK_RETRY_CAP_MS, CONTEXT_BLOCK_RETRY_BASE_MS * 2 ** Math.min(Math.max(block.failures - 1, 0), 20));
  }

  private armRetry(key: string, block: Block, at: number): void {
    this.clearRetry(block);
    block.retryAt = at;
    block.retryTimer = this.timers.set(() => {
      block.retryTimer = undefined;
      if (this.blocks.get(key) !== block || this.stopped) return;
      this.retryDue(key, block);
    }, Math.max(0, at - this.now()));
  }

  /** The schedule's next step. */
  private retryDue(key: string, block: Block): void {
    // A probe is deciding: its result re-arms.
    if (block.probeInFlight) {
      this.armRetry(key, block, this.now() + CONTEXT_BLOCK_PROBE_GAP_MS);
      return;
    }
    if (block.phase === "probing" && block.checking) {
      // Nobody came to check a session no compaction changed: back to compacting.
      block.checking = false;
      block.phase = "blocked";
      block.failures++;
      this.clearProbeTimer(block);
    } else if (block.phase === "probing") {
      // Nothing came to try the last compaction. Compacting again would be
      // blind: the producers that skipped are told again, a step later.
      block.failures++;
      log.info({ sessionKey: key, waiting: block.held.length }, "Context block: no automated turn has tried the compaction yet");
      this.armRetry(key, block, this.now() + this.retryDelay(block));
      this.pump(key, block);
      return;
    }
    if (block.retryRunning) {
      // Started and never reported back (its run threw): counted as an
      // attempt that did not help, so the next waits longer.
      block.retryRunning = false;
      block.failures++;
      log.warn({ sessionKey: key }, "Context block: the last compaction retry never reported its end");
    }
    if (this.compactPending(key)) {
      this.compacted(key, true);
      return;
    }
    // A compaction that changed nothing may still leave a session that takes
    // turns (a larger window after a model switch, a CLI that measures
    // differently): one turn checks before the next compaction. At most one
    // per step, so a refused one costs one turn per 30 minutes to 4 hours.
    if (block.tryNext) {
      block.tryNext = false;
      this.letOneTry(key, block, "the last compaction changed nothing; one turn checks the session", true);
      return;
    }
    this.retryNow(key, block);
  }

  private retryNow(key: string, block: Block): void {
    let outcome: "started" | "busy" | "off";
    try {
      outcome = this.deps.retryCompaction(key);
    } catch (err) {
      log.error({ err, sessionKey: key }, "Could not start the compaction retry of a blocked session");
      outcome = "busy";
    }
    log.info({ sessionKey: key, outcome, waiting: block.held.length }, "Context block: trying the forced compaction again");
    // Started: its end comes back through `compacted`. A run that throws
    // never does, so the schedule's next step is armed meanwhile.
    if (outcome === "started") {
      block.retryRunning = true;
      this.armRetry(key, block, this.now() + this.retryDelay(block));
    }
    // Off: no compaction can be started from here, and only a turn's end asks
    // the compactor again. With every automated turn held that would never
    // come: one is let through, and its result decides as after a compaction.
    if (outcome === "off") this.letOneTry(key, block, "no compaction can be started from here");
    // Busy: asked again after a gap, unless the compactor said when (its hourly limit, through `block`).
    if (outcome === "busy" && block.retryAt <= this.now()) this.armRetry(key, block, this.now() + CONTEXT_BLOCK_PROBE_GAP_MS);
  }

  private clearRetry(block: Block): void {
    if (block.retryTimer !== undefined) this.timers.clear(block.retryTimer);
    block.retryTimer = undefined;
  }

  private clearProbeTimer(block: Block): void {
    if (block.probeTimer !== undefined) this.timers.clear(block.probeTimer);
    block.probeTimer = undefined;
  }

  private clearGroupTimer(block: Block): void {
    if (block.groupTimer !== undefined) this.timers.clear(block.groupTimer);
    block.groupTimer = undefined;
  }
}
