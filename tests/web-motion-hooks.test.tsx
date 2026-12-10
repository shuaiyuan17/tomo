// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useExiting, useMountedFor } from "../web/src/motion.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const render = (element: Parameters<Root["render"]>[0]) => act(() => root.render(element));

describe("useExiting", () => {
  it("keeps a departed item mounted on the very first render it leaves, then removes it after ms", () => {
    const snapshots: Array<Array<{ id: string; exiting: boolean }>> = [];
    const key = (item: { id: string }) => item.id;
    function List({ items }: { items: Array<{ id: string }> }) {
      const rows = useExiting(items, key, 200);
      snapshots.push(rows.map(({ item, exiting }) => ({ id: item.id, exiting })));
      return createElement("ul", null, rows.map(({ item, exiting }) =>
        createElement("li", { key: item.id, "data-exiting": exiting ? "1" : "0" }, item.id)));
    }

    render(createElement(List, { items: [{ id: "a" }, { id: "b" }] }));
    snapshots.length = 0;

    // Remove "b": the very first render must still include "b" with exiting: true (no 1-frame vanish).
    render(createElement(List, { items: [{ id: "a" }] }));
    expect(snapshots[0]).toEqual([{ id: "a", exiting: false }, { id: "b", exiting: true }]);
    expect(host.querySelectorAll("li")).toHaveLength(2);
    expect(host.querySelectorAll("li")[1].getAttribute("data-exiting")).toBe("1");

    // After 200ms the exiting item is removed.
    act(() => { vi.advanceTimersByTime(200); });
    expect(host.querySelectorAll("li")).toHaveLength(1);
    expect(host.querySelectorAll("li")[0].textContent).toBe("a");
  });
});

describe("useMountedFor", () => {
  it("open on its first render: shown at once, unless it was mounted by opening (`enter`), which starts closed and rises in", () => {
    const queued: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => queued.push(cb));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const seen: Record<string, boolean[]> = { plain: [], enter: [] };
    function Panel({ name, enter }: { name: string; enter: boolean }) {
      const { shown } = useMountedFor(true, 220, { enter });
      seen[name].push(shown);
      return null;
    }
    render(createElement("div", null, createElement(Panel, { name: "plain", enter: false }), createElement(Panel, { name: "enter", enter: true })));
    expect(seen.plain[0]).toBe(true);
    expect(seen.enter[0]).toBe(false);
    for (let i = 0; i < 4 && queued.length; i++) { const cbs = queued.splice(0); act(() => { for (const cb of cbs) cb(16); }); }
    expect(seen.enter.at(-1)).toBe(true);
  });

  it("`toggled` only once it has been opened or closed: what the page loaded with does not slide in", () => {
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    function Panel({ open }: { open: boolean }) {
      const { toggled } = useMountedFor(open, 220);
      return createElement("div", { "data-toggled": toggled ? "1" : "0" });
    }
    const toggled = () => host.firstElementChild?.getAttribute("data-toggled");
    render(createElement(Panel, { open: true }));
    expect(toggled()).toBe("0");
    render(createElement(Panel, { open: false }));
    expect(toggled()).toBe("1");
    render(createElement(Panel, { open: true }));
    expect(toggled()).toBe("1");
  });

  it("cancels the inner requestAnimationFrame when closed between frame 1 and frame 2", () => {
    let nextId = 1;
    const queued = new Map<number, FrameRequestCallback>();
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = nextId++;
      queued.set(id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      queued.delete(id);
    });

    function Panel({ open }: { open: boolean }) {
      const { mounted, shown } = useMountedFor(open, 220);
      return createElement("div", { "data-mounted": mounted ? "1" : "0", "data-shown": shown ? "1" : "0" });
    }

    render(createElement(Panel, { open: false }));
    render(createElement(Panel, { open: true }));
    expect(queued.size).toBe(1);

    // Run frame 1: this queues frame 2.
    const [firstId, firstCb] = [...queued.entries()][0];
    queued.delete(firstId);
    act(() => firstCb(16));
    expect(queued.size).toBe(1);

    // Close before frame 2 fires: frame 2 must be cancelled so `shown` never flips to true.
    render(createElement(Panel, { open: false }));
    expect(queued.size).toBe(0);
    expect(host.firstElementChild?.getAttribute("data-shown")).toBe("0");
  });
});
