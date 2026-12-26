import type { WatchEvent } from "../watch/protocol.js";

/** Past the reset time the account's window has opened, give or take a clock. */
const RESET_MARGIN_MS = 60_000;
/** When to try again after a usage limit with no reset time known. */
export const USAGE_LIMIT_RETRY_MS = 15 * 60_000;

/** When to try again a turn a usage limit ended: just past the reset, or a slow retry when that is unknown or already gone by. */
export function retryAfterUsageLimit(resetsAt: number | undefined, now: number): number {
  return resetsAt !== undefined && resetsAt > now ? resetsAt + RESET_MARGIN_MS : now + USAGE_LIMIT_RETRY_MS;
}

/** The last turn on a session ended on a usage limit. `resetsAt`: ms epoch, when the CLI said. */
export interface UsageLimitHit { resetsAt?: number }

/**
 * Which sessions' turns end on a Claude usage limit, and until when, from the
 * watch events. The CLI reports a rejection (`rate_limit`) once, as it
 * starts, and not again with the failures after it, which only say
 * `rate_limit` as their error: so the reset time is kept until the CLI says
 * the account is allowed again.
 */
export class UsageLimits {
  /** The rejection in force per session; its value undefined when the CLI gave no reset time. */
  private readonly rejected = new Map<string, number | undefined>();
  /** Sessions whose running or last turn ended on the limit. */
  private readonly failed = new Set<string>();

  observe(event: WatchEvent): void {
    if (event.type === "turn.start") this.failed.delete(event.sessionKey);
    if (event.type !== "sdk" || !event.sessionKey) return;
    const { signal, sessionKey } = event;
    if (signal.kind === "error" && signal.error === "rate_limit") this.failed.add(sessionKey);
    if (signal.kind !== "rate_limit") return;
    if (signal.status === "rejected") this.rejected.set(sessionKey, signal.resetsAt);
    else this.rejected.delete(sessionKey);
  }

  hit(sessionKey: string): UsageLimitHit | undefined {
    if (!this.failed.has(sessionKey)) return undefined;
    const resetsAt = this.rejected.get(sessionKey);
    return resetsAt === undefined ? {} : { resetsAt };
  }
}
