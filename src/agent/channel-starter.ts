/**
 * Starts the channels so that one failing does not stop the rest: a channel that cannot
 * start (imsg missing, no Full Disk Access, a bad Telegram token, no network)
 * no longer takes the daemon down with it. It is reported as down with a
 * reason a person can act on, retried with backoff, and the others carry on.
 *
 * Only when NO channel comes up does `startAll` reject: a daemon that nobody
 * can reach is a failed start.
 */
import type { Channel } from "../channels/types.js";
import { log } from "../logger.js";
import { explainChannelStartError, type StartupProblem } from "../startup-errors.js";
import type { ChannelHealth } from "../startup-report.js";

/** Retry delays after a failed start; the last one repeats. */
export const CHANNEL_RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 300_000, 600_000] as const;

export class NoChannelStartedError extends Error {
  constructor(readonly problems: ReadonlyArray<{ channel: string; problem: StartupProblem }>) {
    super(`No channel could start. ${problems.map((p) => `${p.channel}: ${p.problem.reason}`).join(" ")}`);
    this.name = "NoChannelStartedError";
  }
}

export interface ChannelStarterOptions {
  onHealth?: (channel: string, health: ChannelHealth) => void;
  /** A channel that failed its first start has come up on a retry. */
  onRecovered?: (channel: Channel) => void;
  retryDelaysMs?: readonly number[];
  explain?: (channel: string, err: unknown) => StartupProblem;
  now?: () => number;
}

export class ChannelStarter {
  private readonly health = new Map<string, ChannelHealth>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inFlight = new Set<Promise<unknown>>();
  private stopped = false;
  private readonly retryDelaysMs: readonly number[];
  private readonly explain: (channel: string, err: unknown) => StartupProblem;
  private readonly now: () => number;

  constructor(private readonly opts: ChannelStarterOptions = {}) {
    this.retryDelaysMs = opts.retryDelaysMs ?? CHANNEL_RETRY_DELAYS_MS;
    this.explain = opts.explain ?? ((channel, err) => explainChannelStartError(channel, err));
    this.now = opts.now ?? Date.now;
  }

  /** Start every channel; resolves once each has come up or failed. Rejects only if none came up. */
  async startAll(channels: readonly Channel[]): Promise<void> {
    for (const ch of channels) this.set(ch.name, { state: "starting" });
    await Promise.all(channels.map((ch) => this.attempt(ch, 0, false)));
    // By state, not by the first attempts: a quick failure may already have
    // been retried into "up" while a slower channel was still failing.
    if (channels.length > 0 && !channels.some((ch) => this.isUp(ch.name))) {
      for (const timer of this.timers.values()) clearTimeout(timer);
      this.timers.clear();
      // The process is about to exit: nothing will be retried.
      for (const [name, h] of this.health) if (h.state === "down" && h.retryAt !== null) this.set(name, { ...h, retryAt: null });
      throw new NoChannelStartedError(channels.map((ch) => {
        const h = this.health.get(ch.name);
        return { channel: ch.name, problem: h?.state === "down" ? h.problem : { reason: "did not start" } };
      }));
    }
  }

  snapshot(): Record<string, ChannelHealth> {
    return Object.fromEntries(this.health);
  }

  isUp(channel: string): boolean {
    return this.health.get(channel)?.state === "up";
  }

  /** No more retries from now on. Synchronous, so shutdown can call it before closing ingestion. */
  halt(): void {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  /** Settles when no start is running any more, so teardown does not race one. */
  async settled(): Promise<void> {
    await Promise.allSettled([...this.inFlight]);
  }

  async stop(): Promise<void> {
    this.halt();
    await this.settled();
  }

  private async attempt(ch: Channel, failures: number, isRetry: boolean): Promise<boolean> {
    const run = Promise.resolve().then(() => ch.start());
    this.inFlight.add(run);
    try {
      await run;
      this.set(ch.name, { state: "up", since: this.now() });
      if (isRetry && !this.stopped) {
        log.info({ channel: ch.name, attempts: failures + 1 }, `${ch.name} is up after a failed start`);
        try { this.opts.onRecovered?.(ch); } catch (err) { log.error({ err, channel: ch.name }, "Handling a recovered channel failed"); }
      }
      return true;
    } catch (err) {
      const problem = this.explain(ch.name, err);
      const delay = this.stopped ? null : this.retryDelaysMs[Math.min(failures, this.retryDelaysMs.length - 1)];
      const retryAt = delay === null || delay === undefined ? null : this.now() + delay;
      log.error({ err, channel: ch.name, fix: problem.fix, retryInMs: delay ?? undefined },
        `${ch.name} could not start: ${problem.reason}`);
      this.set(ch.name, { state: "down", since: this.now(), problem, retryAt });
      if (retryAt !== null && delay !== undefined && delay !== null) {
        const timer = setTimeout(() => {
          this.timers.delete(ch.name);
          if (this.stopped) return;
          void this.attempt(ch, failures + 1, true);
        }, delay);
        timer.unref?.();
        this.timers.set(ch.name, timer);
      }
      return false;
    } finally {
      this.inFlight.delete(run);
    }
  }

  private set(channel: string, health: ChannelHealth): void {
    this.health.set(channel, health);
    try { this.opts.onHealth?.(channel, health); } catch (err) { log.warn({ err }, "Channel health listener threw"); }
  }
}
