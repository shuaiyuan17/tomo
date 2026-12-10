// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** A fresh intro.ts (it starts once per page). */
const load = async () => { vi.resetModules(); return import("../web/src/intro.js"); };
const reduced = (reduce: boolean) => vi.spyOn(window, "matchMedia").mockImplementation((query: string) =>
  ({ matches: reduce && query.includes("reduce"), media: query, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList);

let root: Root | undefined;
let host: HTMLElement;
beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.append(host);
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = undefined;
  host.remove();
  delete document.documentElement.dataset.intro;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the entrance on a cold start", () => {
  const css = readFileSync(resolve(__dirname, "../web/src/styles.css"), "utf8");

  it("is short: every layer is over within 600ms, the content last", async () => {
    const { INTRO_MS, INTRO_RISE_MS, INTRO_CONTENT_AT, INTRO_WINDOW_MS, INTRO_TITLE_MS, INTRO_TITLE_AT, INTRO_CONTENT_GAP } = await load();
    const ms = (name: string) => Number(new RegExp(`--intro-${name}: (\\d+)ms;`).exec(css)?.[1]);
    expect(ms("rise")).toBe(INTRO_RISE_MS);
    expect(ms("title")).toBe(INTRO_TITLE_MS);
    expect(ms("title-at")).toBe(INTRO_TITLE_AT);
    expect(INTRO_WINDOW_MS + INTRO_TITLE_MS).toBeLessThanOrEqual(INTRO_MS);
    expect(INTRO_MS).toBeLessThanOrEqual(600);
    expect(INTRO_WINDOW_MS + INTRO_CONTENT_GAP + INTRO_RISE_MS).toBeLessThanOrEqual(INTRO_MS);
    // Shell, then names, then content.
    expect(ms("shell")).toBeLessThanOrEqual(INTRO_MS);
    expect(ms("title-at")).toBeGreaterThan(0);
    expect(ms("title-at")).toBeLessThan(INTRO_CONTENT_AT);
    expect(ms("title-at") + ms("title")).toBeLessThanOrEqual(INTRO_MS);
    // A few px, not a slide.
    const rise = Number(/@keyframes intro-rise \{ from \{[^}]*translateY\(var\(--intro-y, (\d+)px\)\)/.exec(css)?.[1]);
    expect(rise).toBeGreaterThan(0);
    expect(rise).toBeLessThanOrEqual(8);
  });

  it("content rises on its beat when ready in the first moment, still after the names when close to it, and later just appears", async () => {
    const { introPhase, INTRO_CONTENT_AT, INTRO_WINDOW_MS, INTRO_CONTENT_GAP, INTRO_TITLE_AT } = await load();
    expect(introPhase(0, true)).toEqual({ phase: "rise", delay: INTRO_CONTENT_AT });
    // Close to its beat (or a view's chunk bringing names and content late): the names at once, the content still after them.
    expect(introPhase(INTRO_WINDOW_MS, true)).toEqual({ phase: "rise", delay: INTRO_CONTENT_GAP });
    expect(introPhase(INTRO_WINDOW_MS, true, INTRO_TITLE_AT, "title")).toEqual({ phase: "rise", delay: 0 });
    expect(introPhase(50, false)).toEqual({ phase: "wait" });
    expect(introPhase(INTRO_WINDOW_MS + 1, true)).toEqual({ phase: "done" });
    expect(introPhase(INTRO_WINDOW_MS + 1, false)).toEqual({ phase: "done" });
    expect(introPhase(null, true)).toEqual({ phase: "done" });
  });

  it("plays once per page, and is over by itself", async () => {
    reduced(false);
    const { startIntro, INTRO_MS } = await load();
    expect(startIntro()).toBe(true);
    expect(document.documentElement.dataset.intro).toBe("");
    expect(startIntro()).toBe(false);
    vi.advanceTimersByTime(INTRO_MS + 100);
    expect(document.documentElement.dataset.intro).toBeUndefined();
  });

  it("a name mounted with its view's chunk rises as a name, on the names' beat", async () => {
    reduced(false);
    const { startIntro, useIntro, INTRO_TITLE_AT } = await load();
    startIntro();
    function Tabs() { return createElement("div", { id: "tabs", ...useIntro(true, INTRO_TITLE_AT, "title") }); }
    root = createRoot(host);
    act(() => root!.render(createElement(Tabs)));
    expect(host.querySelector("#tabs")!.className).toBe("intro-title");
  });

  it("the owner's first touch, click, key or scroll (or Back / Forward) ends it at once, and content ready after that just appears", async () => {
    reduced(false);
    for (const input of ["pointerdown", "keydown", "wheel", "touchstart", "hashchange", "popstate"]) {
      const { startIntro, introPhase, useIntro } = await load();
      expect(startIntro()).toBe(true);
      expect(introPhase(0, true).phase).toBe("rise");
      window.dispatchEvent(new Event(input));
      expect(document.documentElement.dataset.intro).toBeUndefined();
      function Piece() { return createElement("div", { id: "after-input", ...useIntro(true) }); }
      root = createRoot(host);
      act(() => root!.render(createElement(Piece)));
      expect(host.querySelector("#after-input")!.className).toBe("");
      act(() => root!.unmount());
      root = undefined;
    }
  });

  it("content mid-rise drops its class when the first input ends the entrance (a remount then cannot replay it)", async () => {
    reduced(false);
    const { startIntro, useIntro } = await load();
    startIntro();
    function Piece() { return createElement("div", { id: "rising", ...useIntro(true) }); }
    root = createRoot(host);
    act(() => root!.render(createElement(Piece)));
    expect(host.querySelector("#rising")!.className).toBe("intro-rise");
    act(() => { window.dispatchEvent(new Event("pointerdown")); });
    expect(host.querySelector("#rising")!.className).toBe("");
  });

  it("does not play under reduced motion, nor in a tab opened in the background", async () => {
    reduced(true);
    expect((await load()).startIntro()).toBe(false);
    expect(document.documentElement.dataset.intro).toBeUndefined();
    vi.restoreAllMocks();
    reduced(false);
    const hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    expect((await load()).startIntro()).toBe(false);
    expect(document.documentElement.dataset.intro).toBeUndefined();
    hidden.mockRestore();
  });

  it("content waits hidden for its data, rises when it comes, and drops the class after (a view shown again never replays it)", async () => {
    reduced(false);
    const { startIntro, useIntro, INTRO_RISE_MS } = await load();
    startIntro();
    function Piece({ ready }: { ready: boolean }) {
      const intro = useIntro(ready);
      return createElement("div", { id: "piece", ...intro });
    }
    root = createRoot(host);
    act(() => root!.render(createElement(Piece, { ready: false })));
    const piece = () => host.querySelector<HTMLElement>("#piece")!;
    expect(piece().className).toBe("intro-wait");
    act(() => root!.render(createElement(Piece, { ready: true })));
    expect(piece().className).toBe("intro-rise");
    expect(piece().style.getPropertyValue("--intro-delay")).toMatch(/^\d+ms$/);
    act(() => { vi.advanceTimersByTime(600 + INTRO_RISE_MS); });
    expect(piece().className).toBe("");
  });

  it("content mounted after the first moment (another view opened later) has no entrance", async () => {
    reduced(false);
    const { startIntro, useIntro, INTRO_MS } = await load();
    startIntro();
    vi.advanceTimersByTime(INTRO_MS);
    vi.spyOn(performance, "now").mockReturnValue(performance.now() + INTRO_MS);
    function Piece() { return createElement("div", { id: "late", ...useIntro(true) }); }
    root = createRoot(host);
    act(() => root!.render(createElement(Piece)));
    expect(host.querySelector("#late")!.className).toBe("");
  });

  it("content still waiting when the first moment is over just appears", async () => {
    reduced(false);
    const { startIntro, useIntro, INTRO_WINDOW_MS } = await load();
    startIntro();
    function Piece() { return createElement("div", { id: "slow", ...useIntro(false) }); }
    root = createRoot(host);
    act(() => root!.render(createElement(Piece)));
    expect(host.querySelector("#slow")!.className).toBe("intro-wait");
    act(() => { vi.advanceTimersByTime(INTRO_WINDOW_MS + 1); });
    expect(host.querySelector("#slow")!.className).toBe("");
  });
});
