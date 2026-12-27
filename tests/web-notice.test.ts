import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scheduleWebNotice, type WebNoticeDeps } from "../src/cli/web-notice.js";
import { WEB_ASSETS_MISSING, WEB_PORT_IN_USE } from "../src/startup-errors.js";
import { raw } from "../src/i18n/index.js";
import type { ChannelHealth } from "../src/startup-report.js";

const WAIT = 10_000;
const portDown: ChannelHealth = { state: "down", since: 1, problem: { reason: "Another program is using the web UI's port (9465), so the web UI is not reachable." } };
const telegramUp: ChannelHealth = { state: "up", since: 1 };

/** A web supervisor that is not serving after its start, for `lastError` (a retry's failure: `failAgain`), and serves once `comeUp()` is called. */
function harness(firstError: string | null, o: { before?: ChannelHealth; channels?: Record<string, ChannelHealth> } = {}) {
  let serving = false;
  let lastError = firstError;
  const waiters: Array<() => void> = [];
  const sent: string[] = [];
  const skipped: string[] = [];
  const deps: WebNoticeDeps = {
    web: {
      isServing: () => serving,
      status: () => ({ state: serving ? "running" : "backoff", port: null, targetPort: 9465, pid: null, restarts: 1, nextRetryAt: null, lastError }),
      whenServing: () => (serving ? Promise.resolve() : new Promise<void>((resolve) => { waiters.push(resolve); })),
    },
    before: o.before,
    channels: () => o.channels ?? { telegram: telegramUp, web: portDown },
    text: (failure, port) => raw(`${failure} ${port}`),
    notify: async (text) => { sent.push(String(text)); return true; },
    skipped: (why) => { skipped.push(why); },
    waitMs: WAIT,
  };
  return { deps, sent, skipped, failAgain: (error: string) => { lastError = error; }, comeUp: () => { serving = true; for (const w of waiters.splice(0)) w(); } };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("the owner's notice that the web UI did not come up", () => {
  it("goes once the wait confirms the port is still taken", async () => {
    const h = harness(WEB_PORT_IN_USE);
    scheduleWebNotice(h.deps);
    await vi.advanceTimersByTimeAsync(WAIT - 1);
    expect(h.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.sent).toEqual([`${WEB_PORT_IN_USE} 9465`]);
  });

  it("is no alarm when a retry serves within the wait (a first launch that missed its deadline under load)", async () => {
    const h = harness(WEB_PORT_IN_USE);
    scheduleWebNotice(h.deps);
    await vi.advanceTimersByTimeAsync(500);
    h.comeUp();
    await vi.advanceTimersByTimeAsync(WAIT);
    expect(h.sent).toEqual([]);
  });

  it("is left to tomo status and doctor for a failure the owner cannot act on", async () => {
    const h = harness("startup timed out");
    scheduleWebNotice(h.deps);
    await vi.advanceTimersByTimeAsync(WAIT);
    expect(h.sent).toEqual([]);
  });

  it("goes when a retry within the wait finds the port taken, after a first launch that missed its deadline under load", async () => {
    const h = harness("startup timed out");
    scheduleWebNotice(h.deps);
    await vi.advanceTimersByTimeAsync(2_000);
    h.failAgain(WEB_PORT_IN_USE);
    await vi.advanceTimersByTimeAsync(WAIT);
    expect(h.sent).toEqual([`${WEB_PORT_IN_USE} 9465`]);
  });

  it("is not sent when the failure after the wait is one the owner cannot act on", async () => {
    const h = harness(WEB_PORT_IN_USE);
    scheduleWebNotice(h.deps);
    await vi.advanceTimersByTimeAsync(2_000);
    h.failAgain("startup timed out");
    await vi.advanceTimersByTimeAsync(WAIT);
    expect(h.sent).toEqual([]);
  });

  it("is sent once per outage: not again when the previous run had it down for the same reason", async () => {
    const h = harness(WEB_PORT_IN_USE, { before: portDown });
    scheduleWebNotice(h.deps);
    await vi.advanceTimersByTimeAsync(WAIT);
    expect(h.sent).toEqual([]);
    expect(h.skipped).toEqual(["the previous run already had it down for the same reason"]);
    // A different reason last time is a new outage.
    const other = harness(WEB_ASSETS_MISSING, { before: portDown, channels: { telegram: telegramUp,
      web: { state: "down", since: 2, problem: { setup: true, reason: "This Tomo install has no web UI files (dist/web-assets), so the web UI is not reachable." } } } });
    scheduleWebNotice(other.deps);
    await vi.advanceTimersByTimeAsync(WAIT);
    expect(other.sent).toEqual([`${WEB_ASSETS_MISSING} 9465`]);
  });

  it("is not sent when no other chat is up to carry it", async () => {
    const h = harness(WEB_ASSETS_MISSING, { channels: { web: portDown } });
    scheduleWebNotice(h.deps);
    await vi.advanceTimersByTimeAsync(WAIT);
    expect(h.sent).toEqual([]);
    expect(h.skipped).toEqual(["no other chat is up to carry it"]);
  });

  it("is dropped by a stop during the wait", async () => {
    const h = harness(WEB_PORT_IN_USE);
    const cancel = scheduleWebNotice(h.deps);
    await vi.advanceTimersByTimeAsync(1_000);
    cancel();
    await vi.advanceTimersByTimeAsync(WAIT);
    expect(h.sent).toEqual([]);
  });
});
