/** Watching motion in a real browser, frame by frame (the E2E tests). */
import { expect as browserExpect, type Page } from "@playwright/test";
import { expect } from "vitest";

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
 * A side column sliding in or out beside `beside`, frame by frame for `ms` after `act`: how much of
 * `panel` is on screen (0 when it is gone or hidden) and the gap from `beside`'s right edge to the
 * panel (or the window's edge without one), its right margin included. A slide shows partial widths; an empty column shows as a gap that grows.
 *
 * The frames drawn are as many as the machine had time for, and a busy one draws none of a 200 ms
 * slide: so the first animation the column gets after `act` is also caught as it is made (in the
 * microtask after the change that starts it), held at half its duration, read, and let go where it was.
 */
export async function slideFrames(target: Page, beside: string, panel: string, act: () => Promise<void>, ms = 700): Promise<Slide> {
  await target.evaluate(({ beside, panel }) => {
    const state = { out: [] as SlideFrame[], midway: null as SlideFrame | null, stop: false };
    (window as typeof window & { slide$: typeof state }).slide$ = state;
    const read = (): SlideFrame => {
      const near = document.querySelector(beside)!;
      // With its margin: a column centred by auto margins reaches as far as them.
      const b = { right: near.getBoundingClientRect().right + parseFloat(getComputedStyle(near).marginRight) };
      const p = document.querySelector(panel) as HTMLElement | null;
      const r = p && !p.closest("[hidden]") ? p.getBoundingClientRect() : null;
      const edge = r ? r.left : window.innerWidth;
      return { shown: r ? Math.max(0, Math.min(r.right, window.innerWidth) - r.left) : 0, gap: Math.round(edge - b.right) };
    };
    const tick = () => { state.out.push(read()); if (!state.stop) requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
    // What runs on the column already (before `act`) is not its slide.
    const before = new Set(document.querySelector(panel)?.getAnimations() ?? []);
    const hold = () => {
      if (state.stop || state.midway) { watch.disconnect(); return; }
      for (const animation of document.querySelector(panel)?.getAnimations() ?? []) {
        const duration = Number(animation.effect?.getComputedTiming().duration ?? 0);
        if (before.has(animation) || !Number.isFinite(duration) || duration <= 0) continue;
        const at = animation.currentTime, running = animation.playState === "running";
        animation.pause(); animation.currentTime = duration / 2;
        state.midway = read();
        animation.currentTime = at ?? 0; if (running) animation.play();
        watch.disconnect();
        return;
      }
    };
    const watch = new MutationObserver(hold);
    watch.observe(document.body, { subtree: true, childList: true, attributes: true });
  }, { beside, panel });
  await act();
  await target.waitForTimeout(ms); // wait-ok: the sampling window; expectSlide checks the slide ended inside it
  return target.evaluate(() => {
    const state = (window as typeof window & { slide$: { out: SlideFrame[]; midway: SlideFrame | null; stop: boolean } }).slide$;
    state.stop = true;
    return { frames: state.out, midway: state.midway };
  });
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
