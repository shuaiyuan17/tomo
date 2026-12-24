import { afterEach, describe, expect, it, vi } from "vitest";
import { shutdownOnSignal } from "../src/cli/shutdown-signal.js";
import { LAUNCH_AGENT_EXIT_TIMEOUT_SEC, SHUTDOWN_DEADLINE_MS } from "../src/cli/service.js";

describe("shutdownOnSignal", () => {
  afterEach(() => { vi.useRealTimers(); });

  function harness(stopAgent: () => Promise<void>) {
    const log = { warn: vi.fn(), error: vi.fn() };
    const exit = vi.fn();
    const stopParts = vi.fn(async () => {});
    const agentStop = vi.fn(stopAgent);
    const beginShutdown = vi.fn();
    const onSignal = shutdownOnSignal({ log, beginShutdown, stopParts, stopAgent: agentStop, deadlineMs: 1_000, exit });
    return { log, exit, stopParts, agentStop, beginShutdown, onSignal };
  }

  it("marks the shutdown begun in the signal's own tick, before the parts it stops first (they may take seconds), and once", async () => {
    let partsDone!: () => void;
    const h = harness(async () => {});
    h.stopParts.mockImplementation(() => new Promise<void>((resolve) => { partsDone = resolve; }));
    h.onSignal();
    expect(h.beginShutdown).toHaveBeenCalledOnce();
    expect(h.beginShutdown.mock.invocationCallOrder[0]).toBeLessThan(h.stopParts.mock.invocationCallOrder[0]!);
    expect(h.agentStop).not.toHaveBeenCalled();
    h.onSignal();
    partsDone();
    await vi.waitFor(() => expect(h.exit).toHaveBeenCalled());
    expect(h.beginShutdown).toHaveBeenCalledOnce();
  });

  it("stops anyway when marking the shutdown throws", async () => {
    const h = harness(async () => {});
    h.beginShutdown.mockImplementation(() => { throw new Error("no parts yet"); });
    h.onSignal();
    await vi.waitFor(() => expect(h.exit).toHaveBeenCalledExactlyOnceWith("stopped"));
    expect(h.agentStop).toHaveBeenCalledOnce();
  });

  it("runs one shutdown however many signals arrive", async () => {
    let finish!: () => void;
    const h = harness(() => new Promise<void>((resolve) => { finish = resolve; }));
    h.onSignal();
    h.onSignal();
    await vi.waitFor(() => expect(h.agentStop).toHaveBeenCalled());
    h.onSignal();
    finish();
    await vi.waitFor(() => expect(h.exit).toHaveBeenCalled());
    expect(h.stopParts).toHaveBeenCalledOnce();
    expect(h.agentStop).toHaveBeenCalledOnce();
    expect(h.exit).toHaveBeenCalledExactlyOnceWith("stopped");
  });

  it("exits by the deadline when a step never settles, and only once", async () => {
    vi.useFakeTimers();
    const h = harness(() => new Promise<void>(() => {}));
    h.onSignal();
    await vi.advanceTimersByTimeAsync(999);
    expect(h.exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.exit).toHaveBeenCalledExactlyOnceWith("overran");
    expect(h.log.error).toHaveBeenCalledWith({ deadlineMs: 1_000 }, "Shutdown did not finish in time; exiting without it");
  });

  it("clears the deadline once the stop is done", async () => {
    vi.useFakeTimers();
    const h = harness(async () => {});
    h.onSignal();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.exit).toHaveBeenCalledExactlyOnceWith("stopped");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives up before launchd's SIGKILL", () => {
    expect(SHUTDOWN_DEADLINE_MS).toBeLessThan(LAUNCH_AGENT_EXIT_TIMEOUT_SEC * 1000);
  });
});
