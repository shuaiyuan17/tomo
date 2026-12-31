// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, useRef, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { domAnimation, LazyMotion, MotionGlobalConfig } from "motion/react";
import { listMotion, MOTION_MS, REVEAL, SWAP, ROLL, ROLL_PX, useExiting, useSettled, useToggleHeight } from "../web/src/motion.js";
import { Collapsible, CollapsibleContent, CollapsibleTrigger, Reveal } from "../web/src/components/ui/collapsible.js";
import { IconSwap, RollingCount } from "../web/src/components/ui/icon-swap.js";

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
  vi.unstubAllGlobals();
  MotionGlobalConfig.skipAnimations = false;
});
const render = (element: ReactNode) => act(() => root.render(element));
const reduced = (on: boolean) => vi.stubGlobal("matchMedia", (query: string) => ({ matches: on && query.includes("reduce"), addEventListener() {}, removeEventListener() {} }));

/** A fake Web Animation: what `el.animate` was asked, and a way to finish or catch it. */
function fakeAnimate(el: HTMLElement) {
  const calls: Array<{ keyframes: Keyframe[]; options: KeyframeAnimationOptions; animation: Animation & { finish(): void }; cancelled: boolean }> = [];
  el.animate = ((keyframes: Keyframe[], options: KeyframeAnimationOptions) => {
    const listeners: Array<() => void> = [];
    const call = { keyframes, options, cancelled: false, animation: null as unknown as Animation & { finish(): void } };
    call.animation = {
      addEventListener: (type: string, fn: () => void) => { if (type === "finish") listeners.push(fn); },
      cancel: () => { call.cancelled = true; },
      finish: () => { for (const fn of listeners) fn(); },
    } as unknown as Animation & { finish(): void };
    calls.push(call);
    return call.animation;
  }) as HTMLElement["animate"];
  return calls;
}

describe("useToggleHeight: a block whose content changes on a toggle eases to its new height", () => {
  // Heights come from a stub: happy-dom lays nothing out.
  let height = 60;
  function Clamp({ open, clamp }: { open: boolean; clamp?: boolean }) {
    const ref = useRef<HTMLParagraphElement>(null);
    useToggleHeight(ref, open, { clamp });
    return createElement("p", { ref, className: open ? "" : "line-clamp-3" }, "text");
  }
  const el = () => host.querySelector("p")!;
  beforeEach(() => {
    reduced(false);
    height = 60;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({ height }) as DOMRect);
  });

  it("opening: from the height it had to the one it has, over --motion-enter, clipped while it moves; nothing on the first render", () => {
    const calls = fakeAnimate(HTMLElement.prototype as HTMLElement);
    render(createElement(Clamp, { open: false, clamp: true }));
    expect(calls).toHaveLength(0);
    height = 140;
    render(createElement(Clamp, { open: true, clamp: true }));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.keyframes).toEqual([{ height: "60px" }, { height: "140px" }]);
    expect(calls[0]!.options.duration).toBe(MOTION_MS.enter);
    expect(el().style.overflow).toBe("hidden");
    calls[0]!.animation.finish();
    expect(el().style.overflow).toBe("");
  });

  it("closing: quicker, and the clamp waits until the height is in, so the lines go behind the edge", () => {
    const calls = fakeAnimate(HTMLElement.prototype as HTMLElement);
    // happy-dom drops -webkit-line-clamp: watch what is asked of the style.
    const set = vi.spyOn(CSSStyleDeclaration.prototype, "setProperty");
    const removed = vi.spyOn(CSSStyleDeclaration.prototype, "removeProperty");
    height = 140;
    render(createElement(Clamp, { open: true, clamp: true }));
    height = 60;
    render(createElement(Clamp, { open: false, clamp: true }));
    expect(calls[0]!.keyframes).toEqual([{ height: "140px" }, { height: "60px" }]);
    expect(calls[0]!.options.duration).toBe(MOTION_MS.quick);
    expect(set).toHaveBeenCalledWith("-webkit-line-clamp", "none");
    expect(removed).not.toHaveBeenCalledWith("-webkit-line-clamp");
    calls[0]!.animation.finish();
    expect(removed).toHaveBeenCalledWith("-webkit-line-clamp");
  });

  it("toggled again mid-way: turns back from the height it is at, not from where it started", () => {
    const calls = fakeAnimate(HTMLElement.prototype as HTMLElement);
    render(createElement(Clamp, { open: false, clamp: true }));
    height = 140;
    render(createElement(Clamp, { open: true, clamp: true }));
    // Caught at 95px on its way up (the running animation holds it there).
    height = 95;
    const back = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
    back.mockImplementationOnce(() => ({ height: 95 }) as DOMRect).mockImplementationOnce(() => ({ height: 60 }) as DOMRect);
    render(createElement(Clamp, { open: false, clamp: true }));
    expect(calls[0]!.cancelled).toBe(true);
    expect(calls[1]!.keyframes).toEqual([{ height: "95px" }, { height: "60px" }]);
    // The first one finishing late (cancelled) undoes nothing of the second.
    calls[0]!.animation.finish();
    expect(el().style.overflow).toBe("hidden");
  });

  it("closing a clamped block lifts its height limit with the clamp until the height is in", () => {
    const calls = fakeAnimate(HTMLElement.prototype as HTMLElement);
    height = 140;
    render(createElement(Clamp, { open: true, clamp: true }));
    height = 60;
    render(createElement(Clamp, { open: false, clamp: true }));
    expect(el().style.maxHeight).toBe("none");
    calls[0]!.animation.finish();
    expect(el().style.maxHeight).toBe("");
  });

  it("an element that mounts after the first render (a brief that loads) still eases on its first toggle", () => {
    const calls = fakeAnimate(HTMLElement.prototype as HTMLElement);
    function Late({ loaded, open }: { loaded: boolean; open: boolean }) {
      const ref = useRef<HTMLParagraphElement>(null);
      useToggleHeight(ref, open, { clamp: true });
      return loaded ? createElement("p", { ref }, "text") : null;
    }
    render(createElement(Late, { loaded: false, open: false }));
    render(createElement(Late, { loaded: true, open: false }));
    height = 140;
    render(createElement(Late, { loaded: true, open: true }));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.keyframes).toEqual([{ height: "60px" }, { height: "140px" }]);
  });

  it("under reduced motion: no animation, the new height at once", () => {
    reduced(true);
    const calls = fakeAnimate(HTMLElement.prototype as HTMLElement);
    render(createElement(Clamp, { open: false }));
    height = 140;
    render(createElement(Clamp, { open: true }));
    expect(calls).toHaveLength(0);
  });
});

describe("Collapsible and Reveal: content comes and goes with the shared height + fade", () => {
  beforeEach(() => { MotionGlobalConfig.skipAnimations = true; });
  const inMotion = (node: ReactNode) => createElement(LazyMotion, { features: domAnimation, strict: true }, node);

  it("closed, no content; opened by its trigger, the content is there with aria-expanded; closed again, it goes", async () => {
    render(inMotion(createElement(Collapsible, null,
      createElement(CollapsibleTrigger, null, "More"),
      createElement(CollapsibleContent, { className: "py-1" }, createElement("p", null, "Inside")))));
    const trigger = host.querySelector("button")!;
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(host.textContent).not.toContain("Inside");
    await act(async () => trigger.click());
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const content = host.querySelector("[data-slot=collapsible-content]")!;
    expect(content.id).toBe(trigger.getAttribute("aria-controls"));
    expect(content.className).toBe("motion-reveal");
    // The padding is inside the box whose height animates (padding on the box would stay when closed).
    expect(content.firstElementChild!.className).toBe("py-1");
    await act(async () => trigger.click());
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(host.querySelector("[data-slot=collapsible-content]")).toBeNull();
  });

  it("on its way out, the content is hidden from assistive technology and cannot be focused or clicked", () => {
    MotionGlobalConfig.skipAnimations = false;
    const reveal = (open: boolean) => inMotion(createElement(Reveal, { open }, createElement("button", null, "Inside")));
    render(reveal(true));
    render(reveal(false));
    const box = host.querySelector(".motion-reveal") as HTMLElement;
    expect(box.getAttribute("aria-hidden")).toBe("true");
    expect(box.hasAttribute("inert")).toBe(true);
    expect(box.style.pointerEvents).toBe("none");
  });

  it("controlled `open` and onOpenChange still work as Radix's did", async () => {
    const changes: boolean[] = [];
    render(inMotion(createElement(Collapsible, { open: false, onOpenChange: (open: boolean) => changes.push(open) },
      createElement(CollapsibleTrigger, null, "More"), createElement(CollapsibleContent, null, "Inside"))));
    await act(async () => host.querySelector("button")!.click());
    expect(changes).toEqual([true]);
    expect(host.textContent).not.toContain("Inside");
  });

  it("already open when first drawn: simply there (no entrance on a first render)", () => {
    const html = renderToStaticMarkup(createElement(Reveal, { open: true }, "Shown"));
    expect(html).toContain("Shown");
    expect(html).toContain("height:auto;opacity:1");
    expect(renderToStaticMarkup(createElement(Reveal, { open: false }, "Shown"))).toBe("");
  });

  it("the presets: height + opacity both ways, opening over --motion-enter and closing over --motion-quick", () => {
    expect(REVEAL.initial).toEqual({ height: 0, opacity: 0 });
    expect(REVEAL.exit).toMatchObject({ height: 0, opacity: 0 });
    expect(REVEAL.animate.height).toBe("auto");
    expect(REVEAL.animate.transition.duration * 1000).toBe(MOTION_MS.enter);
    expect(REVEAL.exit.transition.duration * 1000).toBe(MOTION_MS.quick);
  });
});

describe("IconSwap and RollingCount", () => {
  it("an icon swap shows one icon; on a change both are there for the cross-fade, the old one hidden and not focusable", () => {
    const swap = (name: string) => createElement(LazyMotion, { features: domAnimation, strict: true }, createElement(IconSwap, { swap: name, children: createElement("i", null, name) }));
    render(swap("copy"));
    expect(host.querySelectorAll("[data-slot=icon-swap-item]")).toHaveLength(1);
    render(swap("copied"));
    const items = [...host.querySelectorAll("[data-slot=icon-swap-item]")];
    expect(items.map((el) => el.textContent)).toEqual(["copy", "copied"]);
    expect(items[0]!.getAttribute("aria-hidden")).toBe("true");
    expect(items[0]!.hasAttribute("inert")).toBe(true);
    expect(items[1]!.hasAttribute("aria-hidden")).toBe(false);
    // Stacked in one grid cell: nothing around moves.
    for (const el of items) expect(el.className).toContain("col-start-1 row-start-1");
    expect(SWAP.initial).toEqual({ opacity: 0, scale: 0.8 });
    expect(SWAP.animate.transition.duration * 1000).toBe(MOTION_MS.quick);
  });

  it("a rolling count is for show only (the label says it), in tabular figures; 99+ past 99; it rolls up counting up and down counting down", () => {
    const html = renderToStaticMarkup(createElement(RollingCount, { value: 3 }));
    expect(html).toMatch(/^<span aria-hidden="true" data-slot="rolling-count" class="[^"]*tabular-nums/);
    expect(html).toContain(">3<");
    expect(renderToStaticMarkup(createElement(RollingCount, { value: 120 }))).toContain(">99+<");
    expect(ROLL.initial(1)).toEqual({ opacity: 0, y: ROLL_PX });
    expect(ROLL.exit(1)).toMatchObject({ opacity: 0, y: -ROLL_PX });
    expect(ROLL.initial(-1)).toEqual({ opacity: 0, y: -ROLL_PX });
    expect(ROLL_PX).toBeLessThanOrEqual(8);
  });
});

describe("lists and counts", () => {
  it("a card going fades and collapses (clicks pass through), a new one rises in", () => {
    expect(listMotion(true, false)).toBe("motion-exit pointer-events-none");
    expect(listMotion(false, true)).toBe("motion-enter");
    expect(listMotion(false, false)).toBeUndefined();
  });

  it("useExiting under reduced motion: what left is gone at once (no exit to wait for)", () => {
    reduced(true);
    const seen: string[][] = [];
    function List({ items }: { items: string[] }) {
      seen.push(useExiting(items, (id) => id).map(({ item, exiting }) => `${item}${exiting ? "x" : ""}`));
      return null;
    }
    render(createElement(List, { items: ["a", "b"] }));
    render(createElement(List, { items: ["a"] }));
    expect(seen.at(-1)).toEqual(["a"]);
  });

  it("useSettled: false while the page loads, true once it has been ready for a moment", () => {
    vi.useFakeTimers();
    const seen: boolean[] = [];
    function Probe({ ready }: { ready: boolean }) { seen.push(useSettled(ready, 1000)); return null; }
    render(createElement(Probe, { ready: false }));
    act(() => { vi.advanceTimersByTime(5000); });
    expect(seen.at(-1)).toBe(false);
    render(createElement(Probe, { ready: true }));
    act(() => { vi.advanceTimersByTime(999); });
    expect(seen.at(-1)).toBe(false);
    act(() => { vi.advanceTimersByTime(1); });
    expect(seen.at(-1)).toBe(true);
    // Settled stays settled (a reconnect is not a load).
    render(createElement(Probe, { ready: false }));
    expect(seen.at(-1)).toBe(true);
  });
});
