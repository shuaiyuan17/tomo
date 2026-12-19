// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

const calls: { path: string; resolve: (value: unknown) => void }[] = [];
vi.mock("../web/src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../web/src/api.js")>()),
  api: (path: string, { signal }: { signal: AbortSignal }) => new Promise((resolve, reject) => {
    calls.push({ path, resolve });
    signal.addEventListener("abort", () => reject(signal.reason));
  }),
}));
const { useResource, useRestartPolling, POLL_DEADLINE_MS } = await import("../web/src/study-data.js");
type R = ReturnType<typeof useResource<{ total: number }>>[0];

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLElement;
const seen: R[] = [];
function Probe({ path, reload }: { path: string | null; reload: number }) { seen.push(useResource<{ total: number }>(path, reload)[0]); return null; }
const render = (path: string | null, reload = 0) => act(() => root.render(createElement(Probe, { path, reload })));
beforeEach(() => { calls.length = 0; seen.length = 0; host = document.createElement("div"); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); vi.useRealTimers(); });

describe("useResource: a result belongs to the path it was read from", () => {
  it("switching to another path (7 days → 30 days) never shows the old path's value", async () => {
    render("/cost?days=7");
    await act(async () => calls[0].resolve({ total: 7 }));
    expect(seen.at(-1)).toEqual({ state: "ready", value: { total: 7 } });
    seen.length = 0;
    render("/cost?days=30");
    // Every render since the switch: loading until the 30-day figures land.
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((r) => r.state === "loading")).toBe(true);
    await act(async () => calls[1].resolve({ total: 30 }));
    expect(seen.at(-1)).toEqual({ state: "ready", value: { total: 30 } });
  });

  it("refreshing the same path keeps its value until the new one lands", async () => {
    render("/cost?days=7");
    await act(async () => calls[0].resolve({ total: 7 }));
    seen.length = 0;
    render("/cost?days=7", 1);
    expect(calls).toHaveLength(2);
    expect(seen.every((r) => r.state === "ready" && (r.value as { total: number }).total === 7)).toBe(true);
    await act(async () => calls[1].resolve({ total: 8 }));
    expect(seen.at(-1)).toEqual({ state: "ready", value: { total: 8 } });
  });

  it("a late answer for the previous path is not shown under the new one", async () => {
    render("/memory/file?path=a");
    render("/memory/file?path=b");
    await act(async () => calls[0].resolve({ total: 1 }));
    expect(seen.at(-1)).toEqual({ state: "loading" });
    await act(async () => calls[1].resolve({ total: 2 }));
    expect(seen.at(-1)).toEqual({ state: "ready", value: { total: 2 } });
  });
});

it("keeps the last reading and runs one queued refresh after a stalled poll", async () => {
  vi.useFakeTimers();
  let refresh!: () => void;
  function Poll() {
    const [reading, refetch] = useResource<{ total: number }>("/mcp", 0, { keepLast: true });
    refresh = refetch;
    seen.push(reading);
    return null;
  }
  act(() => root.render(createElement(Poll)));
  await act(async () => calls[0].resolve({ total: 1 }));
  act(() => refresh());
  act(() => { refresh(); refresh(); });
  expect(calls).toHaveLength(2);
  // The server answers a stuck daemon after RPC_TIMEOUT_MS (20 s): a poll must still be waiting then.
  await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
  expect(calls).toHaveLength(2);
  await act(async () => { await vi.advanceTimersByTimeAsync(POLL_DEADLINE_MS - 20_000); });
  expect(calls).toHaveLength(3);
  expect(seen.at(-1)).toEqual({ state: "ready", value: { total: 1 } });
  await act(async () => calls[2].resolve({ total: 2 }));
  expect(seen.at(-1)).toEqual({ state: "ready", value: { total: 2 } });
});

it("restarts the poll schedule on a second restart and cancels it on unmount", () => {
  vi.useFakeTimers();
  const refetch = vi.fn();
  let poll!: ReturnType<typeof useRestartPolling>;
  function Restart() {
    poll = useRestartPolling(refetch);
    return null;
  }
  act(() => root.render(createElement(Restart)));
  act(() => poll.onRestarted());
  act(() => { vi.advanceTimersByTime(10_000); });
  expect(refetch).toHaveBeenCalledTimes(2);
  act(() => poll.onRestarted());
  act(() => { vi.advanceTimersByTime(31_000); });
  expect(refetch).toHaveBeenCalledTimes(6);
  expect(poll.restarting).toBe(false);
  act(() => poll.onRestarted());
  act(() => root.render(null));
  vi.runAllTimers();
  expect(refetch).toHaveBeenCalledTimes(6);
});
