import { describe, expect, it } from "vitest";
import { USAGE_LIMIT_RETRY_MS, UsageLimits, retryAfterUsageLimit } from "../src/agent/usage-limits.js";
import type { SdkSignal } from "../src/agent/sdk-signals.js";

const KEY = "dm:owner";
const NOW = 1_800_000_000_000;

function limits() {
  const l = new UsageLimits();
  return {
    l,
    signal: (signal: SdkSignal, sessionKey = KEY) => { l.observe({ type: "sdk", ts: NOW, sessionKey, signal }); },
    turn: (sessionKey = KEY) => { l.observe({ type: "turn.start", ts: NOW, sessionKey, source: "cron" }); },
  };
}
const failed: SdkSignal = { kind: "error", error: "rate_limit" };

describe("UsageLimits", () => {
  it("keeps the reset time for the failures after the first, which do not repeat it", () => {
    const { l, signal, turn } = limits();
    turn();
    expect(l.hit(KEY)).toBeUndefined();
    signal({ kind: "rate_limit", status: "rejected", limit: "five_hour", resetsAt: NOW + 1000 });
    signal(failed);
    expect(l.hit(KEY)).toEqual({ resetsAt: NOW + 1000 });
    turn();
    // The new turn has not failed.
    expect(l.hit(KEY)).toBeUndefined();
    signal(failed);
    expect(l.hit(KEY)).toEqual({ resetsAt: NOW + 1000 });
    expect(l.hit("telegram:-1")).toBeUndefined();
  });

  it("forgets the reset time once the account is allowed again, and hits without one when none was given", () => {
    const { l, signal } = limits();
    signal({ kind: "rate_limit", status: "rejected", resetsAt: NOW + 1000 });
    signal({ kind: "rate_limit", status: "allowed" });
    signal(failed);
    expect(l.hit(KEY)).toEqual({});
    signal({ kind: "rate_limit", status: "rejected" });
    expect(l.hit(KEY)).toEqual({});
  });

  it("no other error is a usage limit", () => {
    const { l, signal } = limits();
    signal({ kind: "rate_limit", status: "rejected", resetsAt: NOW + 1000 });
    signal({ kind: "error", error: "server_error" });
    expect(l.hit(KEY)).toBeUndefined();
  });
});

describe("retryAfterUsageLimit", () => {
  it("is a little past the reset, or a slow retry when the reset is unknown or behind", () => {
    const at = retryAfterUsageLimit(NOW + 3_600_000, NOW);
    expect(at).toBeGreaterThan(NOW + 3_600_000);
    expect(at).toBeLessThanOrEqual(NOW + 3_600_000 + 5 * 60_000);
    expect(retryAfterUsageLimit(undefined, NOW)).toBe(NOW + USAGE_LIMIT_RETRY_MS);
    expect(retryAfterUsageLimit(NOW - 1, NOW)).toBe(NOW + USAGE_LIMIT_RETRY_MS);
  });
});
