/** Watching motion in a real browser, frame by frame (the E2E tests). */
import { expect as browserExpect, type Page } from "@playwright/test";

/**
 * Samples `read` (run in the page against `selector`) on every frame from
 * just before `act` until `ms` after `act` has returned: what the eye saw,
 * frame by frame.
 */
export async function frames(target: Page, selector: string, read: string, act: () => Promise<void>, settled: number | null): Promise<Array<number | null>> {
  await target.evaluate(({ selector, read }) => {
    const state = { out: [] as Array<number | null>, stop: false };
    (window as unknown as { frames$: typeof state }).frames$ = state;
    const pick = new Function("el", `return (${read})(el)`) as (el: Element) => number;
    const tick = () => { const el = document.querySelector(selector); state.out.push(el ? pick(el) : null); if (!state.stop) requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  }, { selector, read });
  await act();
  // Until it has settled (however long the chunk and the frames take), and a little after.
  await browserExpect.poll(() => target.evaluate(() => (window as unknown as { frames$: { out: Array<number | null> } }).frames$.out.at(-1)), { timeout: 10_000 }).toBe(settled);
  await target.waitForTimeout(100);
  return target.evaluate(() => { const state = (window as unknown as { frames$: { out: Array<number | null>; stop: boolean } }).frames$; state.stop = true; return state.out; });
}
/** Milliseconds from the event `act` dispatches (pointer or key) until `selector` no longer matches a shown element. */
export async function removedWithin(target: Page, selector: string, act: () => Promise<void>): Promise<number> {
  await target.evaluate((selector) => {
    const state = { start: 0, gone: 0 };
    (window as unknown as { removed$: typeof state }).removed$ = state;
    const mark = () => { if (!state.start) state.start = performance.now(); };
    for (const type of ["pointerdown", "keydown"]) document.addEventListener(type, mark, { capture: true, once: true });
    const observer = new MutationObserver(() => { if (state.start && !document.querySelector(selector)) { state.gone = performance.now(); observer.disconnect(); } });
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["hidden"] });
  }, selector);
  await act();
  await browserExpect.poll(() => target.evaluate(() => (window as unknown as { removed$: { gone: number } }).removed$.gone), { timeout: 5_000 }).toBeGreaterThan(0);
  return target.evaluate(() => { const s = (window as unknown as { removed$: { start: number; gone: number } }).removed$; return s.gone - s.start; });
}
