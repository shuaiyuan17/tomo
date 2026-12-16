// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { SubagentPage, WebTask } from "../src/web/protocol.js";
import { SubagentView } from "../web/src/subagent-view.js";
import { useItemTime, useMinutesSince, useNow } from "../web/src/use-now.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("useNow", () => {
  let renders = 0;
  function Clock({ active }: { active: boolean }) { renders++; return <p>{useNow(active)}</p>; }

  it("a stopped clock does not re-render by itself, however slow the render", () => {
    // Every look at the clock is a later millisecond, as in a render that takes a while.
    let at = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => (at += 5));
    renders = 0;
    act(() => root.render(<Clock active={false} />));
    expect(renders).toBeLessThan(3);
  });

  it("pauses while the page is hidden and is right again the moment it is back", () => {
    vi.useFakeTimers();
    let hidden = false;
    vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    act(() => root.render(<Clock active />));
    act(() => { vi.advanceTimersByTime(2_000); });
    const before = Date.now();
    expect(host.textContent).toBe(String(before));
    hidden = true;
    act(() => { vi.advanceTimersByTime(60_500); });
    expect(host.textContent).toBe(String(before));
    hidden = false;
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(host.textContent).toBe(String(before + 60_500));
  });

  it("starts from the present, not from when the last clock stopped", () => {
    vi.useFakeTimers();
    act(() => root.render(<Clock active />));
    act(() => root.render(null));
    act(() => { vi.advanceTimersByTime(3_600_000); });
    act(() => root.render(<Clock active />));
    expect(host.textContent).toBe(String(Date.now()));
  });
});

it("a subagent transcript: jumping to the latest while earlier steps load leaves Load earlier usable", async () => {
  const task = { sessionId: "s", taskId: "t", taskType: "local_agent", description: "Map", state: "completed", ambient: false, background: false, startedAt: 1, endedAt: 2 } as unknown as WebTask;
  const page: SubagentPage = { items: [{ kind: "text", id: "a", text: "Latest step", truncated: false }], start: 100, end: 200, size: 200, hasEarlier: true };
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => url.includes("before=")
    ? new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))))
    : Promise.resolve(new Response(JSON.stringify(url.includes("/transcript") ? page : { text: "", truncated: false }))));
  const buttons = () => [...host.querySelectorAll("button")];
  const button = (text: RegExp) => buttons().find((b) => text.test(b.textContent ?? ""));
  await act(async () => root.render(<SubagentView task={task} onBack={() => {}} />));
  await vi.waitFor(() => act(async () => { expect(button(/earlier/i)).toBeDefined(); }));
  await act(async () => button(/earlier/i)!.click());
  expect(buttons().some((b) => b.disabled)).toBe(true);
  await act(async () => button(/latest/i)!.click());
  await vi.waitFor(() => act(async () => { expect(button(/earlier/i)?.disabled).toBe(false); }));
});

it("updates a Shelf timestamp by seconds only during its first minute", () => {
  vi.useFakeTimers();
  const at = Date.now() - 58_000;
  let renders = 0;
  function Stamp() { renders++; return <span>{useItemTime(at) - at}</span>; }
  act(() => root.render(<Stamp />));
  act(() => { vi.advanceTimersByTime(1_000); });
  expect(host.textContent).toBe("59000");
  act(() => { vi.advanceTimersByTime(1_000); });
  const firstMinute = renders;
  act(() => { vi.advanceTimersByTime(59_000); });
  expect(renders).toBe(firstMinute);
  act(() => { vi.advanceTimersByTime(1_000); });
  expect(host.textContent).toBe("120000");
});

it("counts whole minutes since a time, all rows on one timer, and renders only when the number changes", () => {
  vi.useFakeTimers();
  const at = Date.now() - 58_000;
  let renders = 0;
  function Age({ since }: { since: number }) { renders++; return <i>{useMinutesSince(since)} </i>; }
  act(() => root.render(<><Age since={at} /><Age since={at} /><Age since={at + 3_600_000} /></>));
  expect(vi.getTimerCount()).toBe(1);
  expect(host.textContent).toBe("0 0 0 ");
  act(() => { vi.advanceTimersByTime(1_000); });
  expect(renders).toBe(3);
  act(() => { vi.advanceTimersByTime(1_000); });
  expect(host.textContent).toBe("1 1 0 ");
  act(() => { vi.advanceTimersByTime(59_000); });
  expect(renders).toBe(5);
});
