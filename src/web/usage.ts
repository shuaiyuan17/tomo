import { profileUsageViews } from "../agent/profile-usage.js";
import type { SubscriptionProfileMonitor } from "../agent/subscription-profiles.js";
import { requestFailure, subscriptionLabel, usageWindows, type UsageResult } from "../agent/usage.js";
import type { WebUsage } from "./protocol.js";

/**
 * Served from cache this long: the claude.ai endpoint is read at most once in
 * ten minutes however many pages are open. The card asks again when it
 * expires (web/src/usage.ts nextUsageDelay).
 */
export const USAGE_TTL_MS = 10 * 60_000;
/** A forced refresh (`?refresh=1`) closer than this to the last attempt is served from cache. */
export const USAGE_REFRESH_MIN_MS = 30_000;
/**
 * The browser gets an answer within this, even when the endpoint or Claude
 * Code's token refresh is slower: then it is a "timeout" state, and the read
 * still finishes in the background and updates the cache.
 */
export const USAGE_DEADLINE_MS = 20_000;
/** After a deadline miss the card asks again this soon (the read has usually finished by then). */
export const USAGE_TIMEOUT_RETRY_MS = 60_000;
/** A failed read (no login, network, endpoint error, …) is cached as long as a good one: a failing endpoint is not read more often. */
export const USAGE_FAILURE_TTL_MS = USAGE_TTL_MS;
/**
 * After a 429 the endpoint is left alone, a forced refresh included, for this
 * long, doubled on each 429 in a row up to {@link USAGE_BACKOFF_MAX_MS}; or
 * for its `Retry-After`, when that is longer (within the same cap). Never
 * shorter than a good read's cache: a 429 must not make anyone ask sooner.
 */
export const USAGE_BACKOFF_MIN_MS = USAGE_TTL_MS;
export const USAGE_BACKOFF_MAX_MS = 30 * 60_000;

/**
 * Daemon-side cache in front of the claude.ai usage endpoint (the same reader
 * `/usage` uses). One request at a time; results, including failures, are
 * kept for USAGE_TTL_MS; a forced refresh is debounced by
 * USAGE_REFRESH_MIN_MS so the browser cannot hammer the endpoint, and held
 * back entirely while a 429 is backed off from. A failure keeps the last good
 * windows (marked stale) so the card still shows them.
 */
export class UsageCache {
  private value: WebUsage | undefined;
  /** When `value` stops being served from cache. */
  private validUntil = -Infinity;
  private lastAttemptAt = -Infinity;
  /** 429s in a row, and until when the endpoint is not read after the last. */
  private rateLimits = 0;
  private blockedUntil = -Infinity;
  private inFlight: Promise<WebUsage> | undefined;

  constructor(private readonly fetchUsage: () => Promise<UsageResult>, private readonly now: () => number = Date.now) {}

  async get(refresh = false): Promise<WebUsage> {
    const now = this.now();
    if (this.inFlight) return this.withDeadline(this.inFlight);
    const fresh = this.value && now < this.validUntil;
    const debounced = now - this.lastAttemptAt < USAGE_REFRESH_MIN_MS || now < this.blockedUntil;
    if (this.value && (refresh ? debounced : fresh)) return this.decorate(this.value, now);
    this.lastAttemptAt = now;
    const load = this.load().finally(() => { this.inFlight = undefined; });
    this.inFlight = load;
    return this.withDeadline(load);
  }

  private withDeadline(load: Promise<WebUsage>): Promise<WebUsage> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<WebUsage>((resolve) => {
      timer = setTimeout(() => {
        const now = this.now();
        const previous = this.value?.windows.length ? this.value : undefined;
        resolve(this.decorate({ state: "timeout", message: "Claude usage unavailable: usage request timed out.", windows: previous?.windows ?? [],
          plan: previous?.plan, fetchedAt: now, updatedAt: previous?.updatedAt ?? null, stale: !!previous,
          nextRefreshAt: 0, expiresAt: 0, serverNow: now }, now, now + USAGE_TIMEOUT_RETRY_MS));
      }, USAGE_DEADLINE_MS);
      timer.unref?.();
    });
    return Promise.race([load, late]).finally(() => clearTimeout(timer));
  }

  private async load(): Promise<WebUsage> {
    let result: UsageResult;
    try { result = await this.fetchUsage(); }
    catch { result = requestFailure("network"); }
    const now = this.now();
    if (result.ok) {
      const windows = usageWindows(result.data);
      this.value = { state: windows.length ? "ok" : "empty", windows, plan: subscriptionLabel(result.subscriptionType) || undefined,
        fetchedAt: now, updatedAt: now, nextRefreshAt: now + USAGE_REFRESH_MIN_MS, expiresAt: now + USAGE_TTL_MS, serverNow: now };
      this.validUntil = now + USAGE_TTL_MS;
      this.rateLimits = 0;
      this.blockedUntil = -Infinity;
    } else {
      let ttl = USAGE_FAILURE_TTL_MS;
      if (result.rateLimited) {
        this.rateLimits++;
        const backoff = Math.min(USAGE_BACKOFF_MAX_MS, USAGE_BACKOFF_MIN_MS * 2 ** (this.rateLimits - 1));
        ttl = Math.min(USAGE_BACKOFF_MAX_MS, Math.max(backoff, result.rateLimited.retryAfterMs ?? 0));
        this.blockedUntil = now + ttl;
      }
      const previous = this.value?.windows.length ? this.value : undefined;
      this.value = { state: result.reason, message: result.message, windows: previous?.windows ?? [], plan: previous?.plan,
        fetchedAt: now, updatedAt: previous?.updatedAt ?? null, stale: !!previous, nextRefreshAt: now + USAGE_REFRESH_MIN_MS,
        expiresAt: now + ttl, serverNow: now };
      this.validUntil = now + ttl;
    }
    return this.decorate(this.value, now);
  }

  private decorate(value: WebUsage, now: number, expiresAt = this.validUntil): WebUsage {
    return { ...value, nextRefreshAt: Math.max(now, this.lastAttemptAt + USAGE_REFRESH_MIN_MS, this.blockedUntil), expiresAt, serverNow: now };
  }
}


/** The profile monitor already polls while the page is closed. A manual refresh joins one bounded probe. */
export function profileWebUsage(monitor: Pick<SubscriptionProfileMonitor, "rows" | "select" | "refresh">): (refresh?: boolean) => Promise<WebUsage> {
  let lastRequest = -Infinity;
  return async (refresh = false) => {
    if (refresh && Date.now() - lastRequest >= USAGE_REFRESH_MIN_MS) {
      lastRequest = Date.now();
      await monitor.refresh();
    }
    const profiles = profileUsageViews(monitor);
    const now = Date.now();
    const observedAt = Math.max(...profiles.map((p) => p.observedAt ?? 0));
    return { state: "ok", profiles, windows: [], updatedAt: observedAt || null,
      fetchedAt: observedAt || now, nextRefreshAt: Math.max(now, lastRequest + USAGE_REFRESH_MIN_MS),
      expiresAt: now + USAGE_FAILURE_TTL_MS, serverNow: now };
  };
}
