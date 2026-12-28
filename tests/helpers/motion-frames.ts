/**
 * Watching motion in a real browser (the E2E tests).
 *
 * The frames a browser draws are as many as the machine had time for: a loaded runner draws one or none
 * of a 200 ms slide, and two frames of a glide far apart in time look like a jump. So an assertion here
 * never needs some frame to have been drawn partway, nor bounds how far apart two drawn frames are:
 * it holds the animation and reads it (`holdNext`), or, for what Motion plays on the page's own clock,
 * steps that clock (`tests/helpers/held-clock.ts`). What every drawn frame must show (an order, a value
 * never left) may still be read frame by frame (`frames`): fewer frames show less of it, never a false fault.
 */
import { expect as browserExpect, type Page } from "@playwright/test";
import { expect } from "vitest";

/** What `read` gave with the animation caught by {@link holdNext} held at each of its points, and the animation's duration. */
export type Held<T> = { readings: T[]; duration: number };
/** Waits for {@link holdNext}'s catch: null when none came. `release` lets a kept animation go on from where it is held. */
export type Hold<T> = { caught: () => Promise<Held<T> | null>; release: () => Promise<void> };

/** Runs in the page (serialised: everything it uses is inside it). */
const installHold = ({ key, selector, read, at, name, keep }: { key: string; selector: string; read: string; at: number[]; name: string | null; keep: boolean }) => {
  const pick = new Function("el", `return (${read})(el)`) as (el: Element) => unknown;
  const state = { held: null as { readings: unknown[]; duration: number } | null, kept: null as Animation | null, stop: () => {} };
  (window as unknown as Record<string, typeof state>)[key] = state;
  const all = () => [...document.querySelectorAll(selector)];
  // What runs on it already (before `act`) is not what `act` starts.
  const before = new Set(all().flatMap((el) => el.getAnimations()));
  const named = (a: Animation) => name === null || (a as CSSAnimation).animationName === name || (a as CSSTransition).transitionProperty === name
    || ((a.effect as KeyframeEffect | null)?.getKeyframes() ?? []).some((frame) => name in frame);
  let stopped = false;
  const hold = () => {
    if (stopped) return;
    for (const el of all()) for (const animation of el.getAnimations()) {
      const duration = Number(animation.effect?.getComputedTiming().duration ?? 0);
      if (before.has(animation) || !Number.isFinite(duration) || duration <= 0 || !named(animation)) continue;
      const was = animation.currentTime, running = animation.playState === "running";
      animation.pause();
      const readings = at.map((point) => { animation.currentTime = duration * point; return pick(el); });
      state.held = { readings, duration };
      if (keep) state.kept = animation;
      else { animation.currentTime = was ?? 0; if (running) animation.play(); }
      state.stop();
      return;
    }
  };
  // Caught as it is made, whatever the machine's speed: a CSS one by the change that starts it (`getAnimations`
  // brings the style up to date), a Web Animation by `animate` itself, a late one by its first event or frame.
  const watch = new MutationObserver(hold);
  watch.observe(document.body, { subtree: true, childList: true, attributes: true });
  const animate = Element.prototype.animate as typeof Element.prototype.animate | undefined;
  const wrapped = function (this: Element, ...args: Parameters<Element["animate"]>) {
    const animation = animate!.apply(this, args);
    queueMicrotask(hold);
    return animation;
  };
  // Not where a held clock took it away (Motion then plays on the page's clock, nothing to catch here).
  if (animate) Element.prototype.animate = wrapped;
  for (const type of ["animationstart", "transitionrun"]) document.addEventListener(type, hold, true);
  const look = () => { hold(); frame = requestAnimationFrame(look); };
  let frame = requestAnimationFrame(look);
  state.stop = () => {
    stopped = true;
    watch.disconnect(); cancelAnimationFrame(frame);
    // Another hold may have wrapped it since: that one, a pass-through once this has stopped, puts it back.
    if (Element.prototype.animate === wrapped) Element.prototype.animate = animate!;
    for (const type of ["animationstart", "transitionrun"]) document.removeEventListener(type, hold, true);
  };
};

let holds = 0;
/**
 * From now until it is caught: the first animation `selector`'s element gets (a Web Animation, a CSS animation or
 * transition; with `name`, only one by that animation name or of that property), held at each point of its duration
 * in `at` (0.5: halfway), `read` there (the source of a function of the element, run in the page), and let go where
 * it was. With `keep` it stays held at the last point until `release`, so whatever else the page does meanwhile, it
 * does with that animation still partway. Call before the act that starts it.
 */
export async function holdNext<T>(page: Page, selector: string, read: string, { at = [0.5], name = null, keep = false }: { at?: number[]; name?: string | null; keep?: boolean } = {}): Promise<Hold<T>> {
  const key = `hold$${++holds}`;
  await page.evaluate(installHold, { key, selector, read, at, name, keep });
  const state = () => page.evaluate((key) => (window as unknown as Record<string, { held: Held<T> | null }>)[key]!.held, key);
  return {
    caught: async () => {
      const held = await browserExpect.poll(state, { timeout: 10_000 }).not.toBeNull().then(() => state(), () => null);
      await page.evaluate((key) => (window as unknown as Record<string, { stop: () => void }>)[key]!.stop(), key);
      return held;
    },
    release: () => page.evaluate((key) => {
      const state = (window as unknown as Record<string, { kept: Animation | null }>)[key]!;
      state.kept?.play(); state.kept = null;
    }, key),
  };
}

/**
 * Samples `read` (run in the page against `selector`) on every frame from
 * just before `act` until `ms` after `act` has returned: what the eye saw,
 * frame by frame.
 */
export async function frames(target: Page, selector: string, read: string, act: () => Promise<void>, settled: number | null): Promise<Array<number | null>> {
  await target.evaluate(({ selector, read }) => {
    const state = { out: [] as Array<number | null>, stop: false };
    (window as typeof window & { frames$: typeof state }).frames$ = state;
    const pick = new Function("el", `return (${read})(el)`) as (el: Element) => number;
    const tick = () => { const el = document.querySelector(selector); state.out.push(el ? pick(el) : null); if (!state.stop) requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  }, { selector, read });
  await act();
  // Until it has settled (however long the chunk and the frames take), and a little after.
  await browserExpect.poll(() => target.evaluate(() => (window as typeof window & { frames$: { out: Array<number | null> } }).frames$.out.at(-1)), { timeout: 10_000 }).toBe(settled);
  await target.waitForTimeout(100); // wait-ok: frames after the settle, to show it stays there
  return target.evaluate(() => { const state = (window as typeof window & { frames$: { out: Array<number | null>; stop: boolean } }).frames$; state.stop = true; return state.out; });
}
/** One frame of a side column's slide: how much of it is on screen, and the gap beside it. */
type SlideFrame = { shown: number; gap: number };
/** A side column's slide: the frames the browser drew, and the column held at half its animation. */
export type Slide = { frames: SlideFrame[]; midway: SlideFrame | null };
/**
 * A side column sliding in or out beside `beside`, frame by frame from just before `act` until nothing animates it
 * any more: how much of `panel` is on screen (0 when it is gone or hidden) and the gap from `beside`'s right edge to
 * the panel (or the window's edge without one), its right margin included. A slide shows partial widths; an empty
 * column shows as a gap that grows. The first animation the column gets is also held at half its duration and read
 * there ({@link holdNext}): a busy machine draws none of a 200 ms slide.
 */
export async function slideFrames(target: Page, beside: string, panel: string, act: () => Promise<void>): Promise<Slide> {
  const read = `() => {
    const near = document.querySelector(${JSON.stringify(beside)});
    // With its margin: a column centred by auto margins reaches as far as them.
    const b = { right: near.getBoundingClientRect().right + parseFloat(getComputedStyle(near).marginRight) };
    const p = document.querySelector(${JSON.stringify(panel)});
    const r = p && !p.closest("[hidden]") ? p.getBoundingClientRect() : null;
    const edge = r ? r.left : window.innerWidth;
    return { shown: r ? Math.max(0, Math.min(r.right, window.innerWidth) - r.left) : 0, gap: Math.round(edge - b.right) };
  }`;
  const midway = await holdNext<SlideFrame>(target, panel, read);
  await target.evaluate((read) => {
    const pick = new Function(`return (${read})()`) as () => SlideFrame;
    const state = { out: [] as SlideFrame[], stop: false };
    (window as typeof window & { slide$: typeof state }).slide$ = state;
    const tick = () => { state.out.push(pick()); if (!state.stop) requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  }, read);
  await act();
  const held = await midway.caught();
  // Then until nothing animates the column (however long the machine takes over it), and two frames drawn after that.
  await browserExpect.poll(() => target.evaluate((panel) => !document.querySelector(panel)?.getAnimations().some((a) => a.playState === "running" || a.pending), panel), { timeout: 10_000 }).toBe(true);
  const drawn = () => target.evaluate(() => (window as typeof window & { slide$: { out: SlideFrame[] } }).slide$.out.length);
  const now = await drawn();
  await browserExpect.poll(drawn, { timeout: 10_000 }).toBeGreaterThan(now + 1);
  const frames = await target.evaluate(() => {
    const state = (window as typeof window & { slide$: { out: SlideFrame[]; stop: boolean } }).slide$;
    state.stop = true;
    return state.out;
  });
  return { frames, midway: held?.readings[0] ?? null };
}
/**
 * A slide `in` or `out` of a column `full` wide: an animation that has it partway on screen halfway
 * through (it moves, it does not appear or vanish), the frames drawn steadily one way, ending fully in
 * or out, and the gap beside it the same on every frame and halfway (what the column gives up, its
 * neighbour takes: no empty column, no jump).
 */
export function expectSlide({ frames, midway }: Slide, full: number, way: "in" | "out"): void {
  const shown = frames.map((frame) => frame.shown);
  expect(midway, `no animation on the column; frames ${shown.join(",")}`).not.toBeNull();
  expect(midway!.shown, `halfway; frames ${shown.join(",")}`).toBeGreaterThan(2);
  expect(midway!.shown, `halfway; frames ${shown.join(",")}`).toBeLessThan(full - 2);
  for (let i = 1; i < shown.length; i++) {
    if (way === "in") expect(shown[i]).toBeGreaterThanOrEqual(shown[i - 1] - 0.5); else expect(shown[i]).toBeLessThanOrEqual(shown[i - 1] + 0.5);
  }
  expect(shown.at(-1)).toBeCloseTo(way === "in" ? full : 0, 0);
  const gaps = [...frames, midway!].map((frame) => frame.gap);
  expect(Math.max(...gaps) - Math.min(...gaps), `gaps ${gaps.join(",")}`).toBeLessThanOrEqual(1);
}
