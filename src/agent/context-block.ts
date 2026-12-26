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
 *            block ends; refused for size, blocked again.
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
 * In memory, like the compactor's own give-up state: after a restart the
 * session is open, and the first refused turn starts the compactor over.
 * `task:` and `space:` sessions are not held: their turns have their own
 * failure handling (subsessions/failure.ts).
 */

export const CONTEXT_BLOCK_RETRY_BASE_MS = 30 * 60_000;
export const CONTEXT_BLOCK_RETRY_CAP_MS = 4 * 60 * 60_000;
/** Between two probes whose result said nothing about size, and before asking again for a compaction that could not start. */
export const CONTEXT_BLOCK_PROBE_GAP_MS = 5 * 60_000;
/** Waiting turns per session; one more is refused (and logged) rather than kept. */
export const CONTEXT_BLOCK_MAX_HELD = 200;

/** gave-up: the compactor's hourly limit. failed: runs that changed nothing. waiting-for-summary: no summary to be had for now. */
export type ContextBlockReason = "gave-up" | "failed" | "waiting-for-summary";

/** Why the compactor cannot make a session fit for now, and when it will next try (ForceCompactor.blocked). */
export interface CompactorBlock {
  reason: ContextBlockReason;
  until?: number;
}

export interface HeldTurnInfo {
  /** What kind of turn it is, for the log: `scheduled job "x"`, `heartbeat`, `task-relay: subsession-report`. */
  kind: string;
  /** Turns with the same value are one while they wait; the newest prompt runs. Absent: each waits on its own. */
  coalesce?: string;
  /** `skip`: not kept, false at once (its producer asks again by itself). */
  whenBlocked?: "hold" | "skip";
  /** It starts waiting (a scheduled job gives its claim back). */
  onHeld?: () => void;
  /** Shutdown found it still waiting; it resolves false right after. */
  onShutdown?: () => void;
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
  retryTimer?: unknown;
  probeTimer?: unknown;
  held: HeldTurn[];
  /** Kinds already logged at info in this block. */
  logged: Set<string>;
}

const realTimers: BackoffTimers = {
  set: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export class ContextBlock {
  private readonly blocks = new Map<string, Block>();
  private readonly openedListeners: Array<(key: string) => void> = [];
  private readonly now: () => number;
  private readonly timers: BackoffTimers;
  private stopped = false;

  constructor(private readonly deps: ContextBlockDeps) {
    this.now = deps.now ?? Date.now;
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

  /** What is waiting on the key, for the log and tests. */
  state(key: string): { phase: "blocked" | "probing"; reason: ContextBlockReason; since: number; held: string[] } | undefined {
    const block = this.blocks.get(key);
    return block && { phase: block.phase, reason: block.reason, since: block.since, held: block.held.map((h) => h.info.kind) };
  }

  /** Told each time a block ends (the producers that skip while blocked ask again). */
  onOpened(listener: (key: string) => void): void {
    this.openedListeners.push(listener);
  }

  /**
   * Forced compaction gave up on the key. True when this starts a block (the
   * caller tells the owner once); false when one is already on, or the key is
   * not held. `retryAt`: when the compactor will take another run.
   */
  block(key: string, reason: ContextBlockReason, retryAt: number): boolean {
    if (this.stopped || !ContextBlock.gates(key)) return false;
    const existing = this.blocks.get(key);
    if (existing) {
      existing.phase = "blocked";
      if (retryAt > existing.retryAt) this.armRetry(key, existing, retryAt);
      return false;
    }
    const now = this.now();
    const block: Block = { reason, since: now, phase: "blocked", probeInFlight: false, nextProbeAt: 0, failures: 0, retryAt: 0, held: [], logged: new Set() };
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
    if (!changed) {
      // A probe is deciding already: its result re-arms the retry.
      if (block.phase === "probing") return;
      block.failures++;
      this.armRetry(key, block, this.now() + this.retryDelay(block));
      return;
    }
    this.letOneTry(key, block, "the session was compacted");
  }

  /** One automated turn may run, the oldest waiting first; its result opens the gate or closes it again. */
  private letOneTry(key: string, block: Block, why: string): void {
    this.clearRetry(block);
    if (block.phase !== "probing") {
      block.phase = "probing";
      block.nextProbeAt = this.now();
      log.info({ sessionKey: key, why, waiting: block.held.length }, "Context block: one automated turn will try the session");
    }
    this.pump(key, block);
  }

  /**
   * A turn on the key was refused for size. `wait`: the key is blocked and
   * its next compaction is not due, so the caller starts none.
   */
  refused(key: string): "go" | "wait" {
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

  /** The block is over: a turn reached the model, or the session started over. The waiting turns run, in order. */
  open(key: string, why: string): void {
    const block = this.blocks.get(key);
    if (!block) return;
    this.blocks.delete(key);
    this.clearRetry(block);
    this.clearProbeTimer(block);
    log.info({ sessionKey: key, why, waiting: block.held.length, heldForMs: this.now() - block.since },
      "Automated turns resumed: the session's context fits again");
    for (const turn of block.held.splice(0)) this.resume(key, turn, false);
    for (const listener of this.openedListeners) {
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
    if (info.whenBlocked === "skip") {
      this.logHeld(key, block, info.kind, "Automated turn skipped without a model call (the session's context is full; its producer asks again)");
      return false;
    }
    if (block.held.length === 0 && this.probeFree(block)) {
      block.probeInFlight = true;
      return this.runProbe(key, block, () => run(false));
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

  /** Shutdown: nothing waits past it. A scheduled job is still due on disk; the rest were in memory only. */
  stop(): void {
    this.stopped = true;
    for (const [key, block] of this.blocks) {
      this.clearRetry(block);
      this.clearProbeTimer(block);
      if (block.held.length > 0) log.warn({ sessionKey: key, waiting: block.held.map((h) => h.info.kind) }, "Shutdown with automated turns still held for a full context");
      for (const turn of block.held.splice(0)) {
        try {
          turn.info.onShutdown?.();
        } catch (err) {
          log.warn({ err, sessionKey: key }, "A held turn's shutdown hook failed");
        }
        turn.settle(false);
      }
    }
    this.blocks.clear();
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

  /** While probing: the oldest waiting turn goes back to the queue as the probe. */
  private pump(key: string, block: Block): void {
    if (block.held.length === 0 || !this.probeFree(block)) return;
    block.probeInFlight = true;
    this.resume(key, block.held.shift()!, true);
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
      if (!probe && asProbe) block.probeInFlight = false;
      if (probe || (block.held.length === 0 && this.probeFree(block))) {
        block.probeInFlight = true;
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

  /** The probe is over. Its verdict came through `open` or `refused`; without one, another turn may try after a gap. */
  private probeEnded(key: string, block: Block): void {
    if (this.blocks.get(key) !== block) return;
    block.probeInFlight = false;
    if (block.phase !== "probing") return;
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
      this.retryNow(key, block);
    }, Math.max(0, at - this.now()));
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
    // Started: its end comes back through `compacted`.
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
}
