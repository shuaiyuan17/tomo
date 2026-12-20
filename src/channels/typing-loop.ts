/**
 * The repeating "typing…" indicator: providers expire it after seconds. Ticks
 * never overlap (an interval during a slow tick is skipped), it gives up after
 * `maxErrors` failures in a row, stops on its own after `ttlMs`, and with an
 * `onStop` hook waits for an in-flight tick, so "off" never lands before a
 * late "on".
 */

export interface TypingLoopOptions {
  /** One indicator refresh. A rejection counts as a failed tick. */
  tick: () => Promise<unknown>;
  intervalMs: number;
  /** Hard cap on how long the loop runs without being stopped. */
  ttlMs: number;
  /** Consecutive failed ticks after which the loop stops itself. */
  maxErrors: number;
  /** Once, after any in-flight tick settled. Errors are swallowed. */
  onStop?: () => Promise<unknown> | void;
  /** Called (before stopping) when the loop gives up after `maxErrors`. */
  onGiveUp?: () => void;
}

export interface TypingLoop {
  /** Stop the loop. Resolves once `onStop` (if any) has run. Idempotent. */
  stop: () => Promise<void>;
}

export function startTypingLoop(options: TypingLoopOptions): TypingLoop {
  const { tick, intervalMs, ttlMs, maxErrors, onStop, onGiveUp } = options;

  let stopped = false;
  let tickInFlight: Promise<void> | null = null;
  let consecutiveErrors = 0;
  let interval: ReturnType<typeof setInterval> | null = null;
  let ttl: ReturnType<typeof setTimeout> | null = null;

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    if (interval) clearInterval(interval);
    if (ttl) clearTimeout(ttl);
    if (!onStop) return;
    if (tickInFlight) await tickInFlight;
    try {
      await onStop();
    } catch {
      // best-effort
    }
  };

  const runTick = () => {
    if (stopped || tickInFlight) return;
    if (consecutiveErrors >= maxErrors) {
      onGiveUp?.();
      void stop();
      return;
    }
    tickInFlight = (async () => {
      try {
        await tick();
        consecutiveErrors = 0;
      } catch {
        consecutiveErrors++;
      } finally {
        tickInFlight = null;
      }
    })();
  };

  runTick();
  interval = setInterval(runTick, intervalMs);
  ttl = setTimeout(() => void stop(), ttlMs);

  return { stop };
}
