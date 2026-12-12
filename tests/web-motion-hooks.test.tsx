// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ARRIVAL_SETTLE_MS, MOTION_MS, useArrival, useExiting, useMountedFor, useWaitShown } from "../web/src/motion.js";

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

describe("useArrival", () => {
  function View({ value, seen }: { value: string; seen: Array<string | undefined> }) {
    const [arriving, settle] = useArrival(value);
    seen.push(arriving);
    return createElement("button", { "data-arriving": arriving ?? "", onClick: settle });
  }
  const arriving = () => host.querySelector("button")!.getAttribute("data-arriving");

  it("not on the first value; a switch arrives from the render that makes it; a re-render keeps it; settle drops it; a switch mid-way arrives anew", () => {
    const seen: Array<string | undefined> = [];
    render(createElement(View, { value: "conversation", seen }));
    expect(seen).toEqual([undefined]);
    seen.length = 0;
    render(createElement(View, { value: "study", seen }));
    // Every committed render of the new view carries it: its first paint fades in.
    expect(arriving()).toBe("study");
    expect(seen.at(-1)).toBe("study");
    render(createElement(View, { value: "study", seen }));
    expect(arriving()).toBe("study");
    render(createElement(View, { value: "shelf", seen }));
    expect(arriving()).toBe("shelf");
    act(() => host.querySelector("button")!.click());
    expect(arriving()).toBe("");
    render(createElement(View, { value: "shelf", seen }));
    expect(arriving()).toBe("");
  });

  it("a fade that never ends (cancelled, a chunk that failed) settles anyway after a while", () => {
    const seen: Array<string | undefined> = [];
    render(createElement(View, { value: "conversation", seen }));
    render(createElement(View, { value: "home", seen }));
    expect(arriving()).toBe("home");
    act(() => { vi.advanceTimersByTime(ARRIVAL_SETTLE_MS - 1); });
    expect(arriving()).toBe("home");
    act(() => { vi.advanceTimersByTime(1); });
    expect(arriving()).toBe("");
  });

  it("nothing arrives while the page's entrance plays, nor under reduced motion", () => {
    const seen: Array<string | undefined> = [];
    render(createElement(View, { value: "conversation", seen }));
    document.documentElement.dataset.intro = "";
    try {
      render(createElement(View, { value: "study", seen }));
      expect(arriving()).toBe("");
    } finally { delete document.documentElement.dataset.intro; }
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduce"), media: query, addEventListener() {}, removeEventListener() {} }));
    render(createElement(View, { value: "home", seen }));
    expect(arriving()).toBe("");
    vi.unstubAllGlobals();
    render(createElement(View, { value: "shelf", seen }));
    expect(arriving()).toBe("shelf");
  });
});

describe("useWaitShown", () => {
  let now = 0;
  beforeEach(() => { now = 1_000; vi.spyOn(performance, "now").mockImplementation(() => now); });
  afterEach(() => { vi.restoreAllMocks(); });
  function Content({ waiting }: { waiting: boolean }) {
    return createElement("div", { "data-fade": useWaitShown(waiting) ? "1" : "0" });
  }
  const fade = () => host.querySelector("div")!.getAttribute("data-fade");

  it("content that came after the placeholder had shown fades in, for a moment; content that came sooner does not", () => {
    render(createElement(Content, { waiting: true }));
    expect(fade()).toBe("0");
    now += MOTION_MS.wait;
    render(createElement(Content, { waiting: false }));
    expect(fade()).toBe("1");
    // Once the fade is over the flag goes, so the content mounted again later does not fade a second time.
    act(() => { vi.advanceTimersByTime(400); });
    expect(fade()).toBe("0");
    // A quick wait: simply there.
    render(createElement(Content, { waiting: true }));
    now += MOTION_MS.wait - 1;
    render(createElement(Content, { waiting: false }));
    expect(fade()).toBe("0");
  });

  it("no wait at all (data already there, a refresh in the background) fades nothing", () => {
    render(createElement(Content, { waiting: false }));
    expect(fade()).toBe("0");
    now += 5_000;
    render(createElement(Content, { waiting: false }));
    expect(fade()).toBe("0");
  });

  it("a long wait mid-fade restarts the decision: each wait decides for itself", () => {
    render(createElement(Content, { waiting: true }));
    now += 1_000;
    render(createElement(Content, { waiting: false }));
    expect(fade()).toBe("1");
    render(createElement(Content, { waiting: true }));
    expect(fade()).toBe("0");
    now += 10;
    render(createElement(Content, { waiting: false }));
    expect(fade()).toBe("0");
  });
});
