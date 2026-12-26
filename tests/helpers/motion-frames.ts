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
/**
 * A side column sliding in or out beside `beside`, frame by frame for `ms` after `act`: how much of
 * `panel` is on screen (0 when it is gone or hidden) and the gap from `beside`'s right edge to the
 * panel (or the window's edge without one), its right margin included. A slide shows partial widths; an empty column shows as a gap that grows.
 */
export async function slideFrames(target: Page, beside: string, panel: string, act: () => Promise<void>, ms = 700): Promise<Array<{ shown: number; gap: number }>> {
  await target.evaluate(({ beside, panel }) => {
    const state = { out: [] as Array<{ shown: number; gap: number }>, stop: false };
    (window as typeof window & { slide$: typeof state }).slide$ = state;
    const tick = () => {
      const near = document.querySelector(beside)!;
      // With its margin: a column centred by auto margins reaches as far as them.
      const b = { right: near.getBoundingClientRect().right + parseFloat(getComputedStyle(near).marginRight) };
      const p = document.querySelector(panel) as HTMLElement | null;
      const r = p && !p.closest("[hidden]") ? p.getBoundingClientRect() : null;
      const edge = r ? r.left : window.innerWidth;
      state.out.push({ shown: r ? Math.max(0, Math.min(r.right, window.innerWidth) - r.left) : 0, gap: Math.round(edge - b.right) });
      if (!state.stop) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, { beside, panel });
  await act();
  await target.waitForTimeout(ms); // wait-ok: the sampling window; expectSlide checks the slide ended inside it
  return target.evaluate(() => { const state = (window as typeof window & { slide$: { out: Array<{ shown: number; gap: number }>; stop: boolean } }).slide$; state.stop = true; return state.out; });
}
/**
 * The frames of a slide `in` or `out` of a column `full` wide: partway on screen for some frames (it
 * moves, it does not appear or vanish), steadily one way, ending fully in or out, and the gap beside
 * it the same on every frame (what the column gives up, its neighbour takes: no empty column, no jump).
 */
export function expectSlide(seen: Array<{ shown: number; gap: number }>, full: number, way: "in" | "out"): void {
  const shown = seen.map((frame) => frame.shown);
  expect(shown.filter((width) => width > 2 && width < full - 2).length, `partway frames in ${shown.join(",")}`).toBeGreaterThan(0);
  for (let i = 1; i < shown.length; i++) {
    if (way === "in") expect(shown[i]).toBeGreaterThanOrEqual(shown[i - 1] - 0.5); else expect(shown[i]).toBeLessThanOrEqual(shown[i - 1] + 0.5);
  }
  expect(shown.at(-1)).toBeCloseTo(way === "in" ? full : 0, 0);
  const gaps = seen.map((frame) => frame.gap);
  expect(Math.max(...gaps) - Math.min(...gaps), `gaps ${gaps.join(",")}`).toBeLessThanOrEqual(1);
}
