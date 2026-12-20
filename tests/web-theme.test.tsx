// @vitest-environment happy-dom
/**
 * The theme switch (web/src/theme.ts): one surface changing. With view
 * transitions the class changes inside the transition's update (so the new
 * picture is the new theme) and per-element transitions are off until it has
 * finished; without them, or with reduced motion, everything flips at once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useTheme, type Theme } from "../web/src/theme.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const html = document.documentElement;
const media = { dark: false, reduced: false };
const mediaListeners = new Set<() => void>();
let root: Root;
let host: HTMLElement;
let choose: (theme: Theme) => void = () => {};
let shown: Theme | null = null;

function Probe() {
  const [theme, setTheme] = useTheme();
  choose = setTheme;
  shown = theme;
  return null;
}

/** A stand-in for document.startViewTransition: the update runs when `run` is called, the transition ends with `end`. */
interface Fade { update: () => void; ran: boolean; classInUpdate: boolean | null; skipped: boolean; run: () => void; end: (ok?: boolean) => Promise<void> }
let fades: Fade[] = [];
let skipRunsUpdate = true;
/** happy-dom has no startViewTransition: the tests put their stand-in on the document. */
const viewDoc = document as unknown as { startViewTransition?: ReturnType<typeof vi.fn> };
function stubViewTransitions(): void {
  viewDoc.startViewTransition = vi.fn((update: () => void) => {
    let finish!: () => void, fail!: (error: Error) => void;
    const finished = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
    let ready!: (error: Error) => void;
    const readyPromise = new Promise<void>((_, reject) => { ready = reject; });
    const fade: Fade = {
      update, ran: false, classInUpdate: null, skipped: false,
      run: () => {
        if (fade.ran) return;
        fade.ran = true;
        update();
        // What the new picture would show: the class as the update left it.
        fade.classInUpdate = html.classList.contains("dark");
      },
      end: async (ok = true) => { if (ok) finish(); else fail(new Error("aborted")); await act(async () => { await Promise.resolve(); await Promise.resolve(); }); },
    };
    fades.push(fade);
    return {
      ready: readyPromise, updateCallbackDone: Promise.resolve(), finished,
      // A skipped transition still runs its update, later (a task the browser queues).
      skipTransition: () => { fade.skipped = true; ready(new Error("skipped")); if (skipRunsUpdate) queueMicrotask(() => { fade.run(); finish(); }); },
    };
  });
}
const startViewTransition = () => viewDoc.startViewTransition;
const nextFrame = () => act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

beforeEach(() => {
  media.dark = false; media.reduced = false; mediaListeners.clear(); fades = []; skipRunsUpdate = true;
  localStorage.setItem("tomo-theme", "light");
  html.className = ""; delete html.dataset.themeSwitch;
  vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
    get matches() { return query.includes("dark") ? media.dark : query.includes("reduce") ? media.reduced : false; },
    media: query,
    addEventListener: (_: string, listener: () => void) => { mediaListeners.add(listener); },
    removeEventListener: (_: string, listener: () => void) => { mediaListeners.delete(listener); },
  }) as unknown as MediaQueryList);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(createElement(Probe)));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  delete viewDoc.startViewTransition;
  vi.restoreAllMocks();
});

describe("with view transitions", () => {
  beforeEach(stubViewTransitions);

  it("changes the class inside the transition's update, with transitions off until it has finished", async () => {
    act(() => choose("dark"));
    expect(startViewTransition()).toHaveBeenCalledTimes(1);
    // Not yet: the old picture is taken first.
    expect(html.classList.contains("dark")).toBe(false);
    expect(html.dataset.themeSwitch).toBe("fade");
    act(() => fades[0]!.run());
    expect(fades[0]!.classInUpdate).toBe(true);
    expect(shown).toBe("dark");
    expect(localStorage.getItem("tomo-theme")).toBe("dark");
    expect(html.dataset.themeSwitch).toBe("fade");
    await fades[0]!.end();
    expect(html.dataset.themeSwitch).toBeUndefined();
  });

  it("cleans up when the transition is aborted", async () => {
    act(() => choose("dark"));
    act(() => fades[0]!.run());
    await fades[0]!.end(false);
    expect(html.classList.contains("dark")).toBe(true);
    expect(html.dataset.themeSwitch).toBeUndefined();
  });

  it("a second switch during the first skips it and ends on the last theme, with nothing left behind", async () => {
    act(() => choose("dark"));
    // Back to what the page still shows: no switch of its own (the pending one ends on it).
    act(() => choose("light"));
    expect(fades).toHaveLength(1);
    act(() => choose("dark"));
    expect(fades).toHaveLength(2);
    expect(fades[0]!.skipped).toBe(true);
    // The skipped one's update runs late and its transition finishes: it neither flips the page
    // before the newer one has taken its old picture nor ends the switch still in flight.
    await fades[0]!.end();
    expect(fades[0]!.ran).toBe(true);
    expect(html.classList.contains("dark")).toBe(false);
    expect(html.dataset.themeSwitch).toBe("fade");
    act(() => fades[1]!.run());
    expect(fades[1]!.classInUpdate).toBe(true);
    await fades[1]!.end();
    expect(shown).toBe("dark");
    expect(html.dataset.themeSwitch).toBeUndefined();
  });

  it("an overtaken update that runs late still shows the latest choice", async () => {
    skipRunsUpdate = false;
    act(() => choose("dark"));
    act(() => choose("light"));
    act(() => choose("dark"));
    // The newest update runs first, then the overtaken ones.
    act(() => fades.at(-1)!.run());
    act(() => fades[1]!.update());
    act(() => fades[0]!.update());
    expect(shown).toBe("dark");
    expect(html.classList.contains("dark")).toBe(true);
    for (const fade of fades) await fade.end();
    expect(html.dataset.themeSwitch).toBeUndefined();
  });

  it("a choice of the same colours as a pending switch waits for the old picture (it does not flip the page first)", async () => {
    media.dark = true;
    act(() => { for (const listener of mediaListeners) listener(); });
    expect(fades).toHaveLength(0);
    act(() => choose("dark"));
    // Dark is pending (the page still light): System on a dark OS is a change from what the page shows.
    act(() => choose("system"));
    expect(html.classList.contains("dark")).toBe(false);
    expect(fades).toHaveLength(2);
    await fades[0]!.end();
    act(() => fades[1]!.run());
    expect(fades[1]!.classInUpdate).toBe(true);
    expect(shown).toBe("system");
    await fades[1]!.end();
    expect(html.dataset.themeSwitch).toBeUndefined();
  });

  it("does not switch when the page keeps its colours (light to system on a light OS)", () => {
    act(() => choose("system"));
    expect(startViewTransition()).not.toHaveBeenCalled();
    expect(shown).toBe("system");
    expect(html.dataset.themeSwitch).toBeUndefined();
  });

  it("the OS theme changing on System takes the same path", async () => {
    act(() => choose("system"));
    media.dark = true;
    act(() => { for (const listener of mediaListeners) listener(); });
    expect(startViewTransition()).toHaveBeenCalledTimes(1);
    act(() => fades[0]!.run());
    expect(fades[0]!.classInUpdate).toBe(true);
    await fades[0]!.end();
    expect(html.dataset.themeSwitch).toBeUndefined();
  });

  it("with reduced motion never starts one: the page flips at once", async () => {
    media.reduced = true;
    act(() => choose("dark"));
    expect(startViewTransition()).not.toHaveBeenCalled();
    expect(html.classList.contains("dark")).toBe(true);
    await nextFrame();
    expect(html.dataset.themeSwitch).toBeUndefined();
  });
});

describe("without view transitions", () => {
  it("flips at once with transitions off for that change, and on again the next frame", async () => {
    let switchingAtChange: string | undefined | null = null;
    const observer = new MutationObserver(() => { switchingAtChange ??= html.dataset.themeSwitch; });
    observer.observe(html, { attributes: true, attributeFilter: ["class"] });
    act(() => choose("dark"));
    await act(async () => { await Promise.resolve(); });
    observer.disconnect();
    expect(html.classList.contains("dark")).toBe(true);
    expect(switchingAtChange).toBe("");
    await nextFrame();
    expect(html.dataset.themeSwitch).toBeUndefined();
  });

  it("toggled quickly, ends on the last theme with nothing left behind", async () => {
    act(() => choose("dark"));
    act(() => choose("light"));
    act(() => choose("dark"));
    await nextFrame();
    expect(html.classList.contains("dark")).toBe(true);
    expect(html.dataset.themeSwitch).toBeUndefined();
  });
});
