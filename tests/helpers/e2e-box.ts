/**
 * Measuring an element in the e2e tests.
 *
 * `locator.boundingBox()` is null while the element is not laid out: just
 * after a page opens (the chat's history is measured as null on the first read
 * after `open()` in most runs), while it is detached by a re-render, or hidden.
 * A test that reads `(await x.boundingBox())!.y` straight away then fails with
 * `Cannot read properties of null`, and only on a slow or loaded runner.
 *
 * Playwright's `expect.poll` does not retry a callback that THROWS (only a
 * matcher that fails), so `poll(async () => (await x.boundingBox())!.y)` has
 * the same flaw: use {@link boxValue}, which reads a missing box as NaN, a
 * value every numeric matcher rejects, so the poll goes on.
 */
import { expect as browserExpect, type Locator, type Page } from "@playwright/test";

export interface Box { x: number; y: number; width: number; height: number }

const same = (a: Box, b: Box): boolean => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

/** The element's box once it is laid out and has stopped moving: two readings in a row the same. */
export async function settledBox(locator: Locator, timeout = 10_000): Promise<Box> {
  let last: Box | null = null;
  let settled: Box | null = null;
  await browserExpect.poll(async () => {
    const box = await locator.boundingBox();
    if (box && last && same(box, last)) settled = box;
    last = box;
    return settled !== null;
  }, { timeout, intervals: [50] }).toBe(true);
  return settled!;
}

/** One side of the element's box for `expect.poll`; NaN while there is no box. */
export async function boxValue(locator: Locator, key: keyof Box): Promise<number> {
  return (await locator.boundingBox())?.[key] ?? Number.NaN;
}

/** The element's scroll position once it has stopped moving (a wheel, a smooth scroll): two readings in a row the same. */
export async function settledScroll(locator: Locator, timeout = 10_000): Promise<number> {
  let last = Number.NaN;
  let settled: number | null = null;
  await browserExpect.poll(async () => {
    const top = await locator.evaluate((el) => el.scrollTop);
    if (top === last) settled = top;
    last = top;
    return settled !== null;
  }, { timeout, intervals: [50] }).toBe(true);
  return settled!;
}

/**
 * Every finite animation on the page (CSS, transitions, Web Animations, a view transition) has ended: what a
 * fixed sleep "for the animation" hoped for. Endless ones (a spinner, a shimmer) are not waited for.
 */
export async function animationsDone(page: Page, timeout = 10_000): Promise<void> {
  await browserExpect.poll(() => page.evaluate(() => document.getAnimations()
    .filter((a) => a.playState === "running" && a.effect?.getComputedTiming().endTime !== Infinity).length), { timeout }).toBe(0);
}
