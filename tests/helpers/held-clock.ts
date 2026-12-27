/**
 * Watching an animation in a browser test without timing the machine.
 *
 * Sampled on the browser's own frames, an animation shows as many in-between
 * frames as the runner had time to draw: a 150 ms fade is ten frames on a
 * laptop and one or none on a loaded CI runner, so a test that wants "some
 * frames part way" fails there. Here the page's clock (timers, animation
 * frames, `performance.now`, event times) is Playwright's, held still, and
 * moved one frame at a time by the test; Motion, without
 * `Element.prototype.animate`, plays its curves frame by frame on that clock.
 * The frames are then the same on any machine.
 *
 * Usage: `trackChunks` and `installHeldClock` before the page's first `goto`,
 * `holdClock` once it is up, then `frame` or `framesUntil`.
 */
import { expect as browserExpect, type Page } from "@playwright/test";

/** One frame of the held clock, in ms. */
export const FRAME = 16;

/** What each page has fetched. */
const chunks = new WeakMap<Page, string[]>();

/** Records what the page fetches, for {@link loaded}. Before the page's first `goto`. */
export function trackChunks(page: Page): void {
  const urls: string[] = [];
  chunks.set(page, urls);
  page.on("response", (response) => { if (response.ok()) urls.push(response.url()); });
}

/** A chunk the page fetches by itself (`/assets/<chunk>-<hash>.js`) has arrived and run. Needs {@link trackChunks}. */
export async function loaded(page: Page, chunk: string): Promise<void> {
  const url = () => chunks.get(page)?.find((at) => at.includes(`/assets/${chunk}-`)) ?? "";
  await browserExpect.poll(url, { timeout: 10_000 }).not.toBe("");
  // Imported in the page as it would itself (a string: the test's own transform rewrites `import()`).
  await page.evaluate(`import(${JSON.stringify(url())}).then(() => undefined)`);
}

/**
 * The page's clock becomes Playwright's (still running until {@link holdClock}). Motion hands opacity and
 * transforms to the browser's own clock where it can; without `Element.prototype.animate` it plays the same
 * curves frame by frame on the page's. `webAnimations` keeps them the browser's: for what Motion asks of it,
 * not for frames. Before the page's first `goto`.
 */
export async function installHeldClock(page: Page, { webAnimations = false, css = false } = {}): Promise<void> {
  await page.clock.install();
  if (!webAnimations) await page.addInitScript(() => { delete (Element.prototype as Partial<Element>).animate; });
  if (css) cssHeld.add(page);
}
/**
 * Pages whose CSS animations and transitions (the browser's own clock, not the page's) move with the held
 * clock too: the browser's animation clock stands still from {@link holdClock}, and each {@link frame}
 * moves every animation on by a frame.
 */
const cssHeld = new WeakSet<Page>();

/** Once the page is up: Motion's features have loaded, and from now on the clock moves only by {@link frame}. */
export async function holdClock(page: Page): Promise<void> {
  await loaded(page, "motion-features");
  if (cssHeld.has(page)) await holdAnimations(page);
  await page.clock.pauseAt(await page.evaluate(() => Date.now()) + 10_000);
  await settle(page);
}

/** Lets the page finish what it has been given (React renders and runs its effects in tasks of their own), its clock standing still. */
export const settle = (page: Page): Promise<void> => page.evaluate(async () => {
  for (let i = 0; i < 10; i++) await new Promise<void>((done) => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); done(); }; c.port2.postMessage(0); });
});

/** The held clock on by `count` frames, the page settled after each. */
export async function frame(page: Page, count = 1): Promise<void> {
  for (let i = 0; i < count; i++) {
    await page.clock.runFor(FRAME);
    if (cssHeld.has(page)) await page.evaluate((ms) => {
      for (const a of document.getAnimations()) if (a.playState === "running" || a.playState === "paused") a.currentTime = Number(a.currentTime ?? 0) + ms;
    }, FRAME);
    await settle(page);
  }
}

/** The browser's own animations (Web Animations, CSS, view transitions) stand still from now, however long it takes to look at them, until released. */
export async function holdAnimations(page: Page): Promise<() => Promise<void>> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Animation.enable");
  await cdp.send("Animation.setPlaybackRate", { playbackRate: 0 });
  return async () => { await cdp.send("Animation.setPlaybackRate", { playbackRate: 1 }); };
}

/**
 * `read` (the source of a function of nothing, run in the page) just before `act`, as things are once it has
 * returned, then after every frame of the held clock until `done` holds for what was read so far, then `tail` frames more.
 * What `act` starts may wait on the network first: those frames are read too, and the limit (`limit`
 * frames, 3.2 s of the page's time by default) is far past any animation here.
 */
export async function framesUntil<T>(page: Page, read: string, act: () => Promise<unknown>, done: (seen: readonly T[]) => boolean,
  { tail = 5, limit = 200 } = {}): Promise<T[]> {
  const sample = () => page.evaluate((read) => (new Function(`return (${read})()`) as () => unknown)(), read) as Promise<T>;
  const seen: T[] = [await sample()];
  await act();
  await settle(page);
  seen.push(await sample());
  for (let i = 0; i < limit && !done(seen); i++) { await frame(page); seen.push(await sample()); }
  if (!done(seen)) throw new Error(`not done after ${limit} frames of ${FRAME} ms: ${JSON.stringify(seen.slice(-8))}`);
  for (let i = 0; i < tail; i++) { await frame(page); seen.push(await sample()); }
  return seen;
}
