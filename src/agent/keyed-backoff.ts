/**
 * One retry timer per key, with a delay that doubles per attempt up to a
 * cap and no attempt limit; optionally slower after a number of attempts
 * (`SlowerAfter`). In memory only: a restart starts every key from the base
 * again.
 */
export interface BackoffTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: BackoffTimers = {
  set: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** The longest one timer waits for a set time: timers stand still while the machine sleeps, so the clock is asked again. */
export const CLOCK_CHECK_MS = 10 * 60_000;

/** The delay before retry `attempt` (1-based): base, doubled per attempt, at most cap. */
export function backoffDelay(attempt: number, baseMs: number, capMs: number): number {
  return Math.min(capMs, baseMs * 2 ** Math.min(Math.max(attempt - 1, 0), 30));
}

/** After `attempts` attempts, the delays to wait instead, one per attempt; the last is kept for every attempt after them. */
export interface SlowerAfter {
  attempts: number;
  delaysMs: readonly number[];
}

export class KeyedBackoff {
  private readonly attempts = new Map<string, number>();
  private readonly timers = new Map<string, unknown>();

  constructor(
    private readonly baseMs: number,
    private readonly capMs: number,
    private readonly fire: (key: string) => void,
    private readonly timerApi: BackoffTimers = realTimers,
    private readonly slower?: SlowerAfter,
  ) {}

  /** A retry timer is pending for this key. */
  isPending(key: string): boolean {
    return this.timers.has(key);
  }

  /**
   * Arm the next retry for the key; undefined (nothing armed) while one is
   * already pending. `capped` is true for the first attempt that waits the
   * cap, `slowed` for the first past `SlowerAfter.attempts`.
   */
  schedule(key: string): { attempt: number; delayMs: number; capped: boolean; slowed: boolean } | undefined {
    if (this.timers.has(key)) return undefined;
    const attempt = (this.attempts.get(key) ?? 0) + 1;
    this.attempts.set(key, attempt);
    const slowAt = this.slower ? attempt - this.slower.attempts : 0;
    const delayMs = this.slower && slowAt > 0
      ? this.slower.delaysMs[Math.min(slowAt, this.slower.delaysMs.length) - 1]!
      : backoffDelay(attempt, this.baseMs, this.capMs);
    const capped = slowAt <= 0 && delayMs >= this.capMs && backoffDelay(attempt - 1, this.baseMs, this.capMs) < this.capMs;
    this.arm(key, delayMs, () => { this.fire(key); });
    return { attempt, delayMs, capped, slowed: slowAt === 1 };
  }

  /** Arm the key's timer for the time `at` (ms epoch), in place of a pending one. Not an attempt: the backoff stays where it was. */
  scheduleAt(key: string, at: number): void {
    const pending = this.timers.get(key);
    if (pending !== undefined) this.timerApi.clear(pending);
    this.arm(key, Math.min(CLOCK_CHECK_MS, Math.max(0, at - Date.now())), () => {
      if (Date.now() < at) this.scheduleAt(key, at);
      else this.fire(key);
    });
  }

  private arm(key: string, ms: number, then: () => void): void {
    this.timers.set(key, this.timerApi.set(() => {
      this.timers.delete(key);
      then();
    }, ms));
  }

  /** Forget the key's attempts and drop its pending timer. */
  reset(key: string): void {
    this.attempts.delete(key);
    const handle = this.timers.get(key);
    if (handle !== undefined) this.timerApi.clear(handle);
    this.timers.delete(key);
  }

  /** Drop every pending timer and attempt count. */
  stop(): void {
    for (const handle of this.timers.values()) this.timerApi.clear(handle);
    this.timers.clear();
    this.attempts.clear();
  }
}
