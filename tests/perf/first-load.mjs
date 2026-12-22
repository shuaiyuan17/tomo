/* global MessageChannel, MutationObserver, PerformanceObserver, console, document, performance, requestAnimationFrame, window */
/** Until the conversation is on screen, with an empty browser cache and with a filled one. */
import { counters, launch, medians, open, openChat, quiet, sleep } from "./lib.mjs";

const browser = await launch();
for (const cache of ["cold", "warm"]) {
  const rows = [];
  for (let i = 0; i < 5; i++) rows.push(await quiet(async () => {
    const { context, page, cdp } = await open(browser);
    if (cache === "cold") await cdp.send("Network.clearBrowserCache");
    else { await openChat(page); await page.goto("about:blank"); }
    await page.addInitScript(() => {
      window.long$ = [];
      new PerformanceObserver((list) => { for (const entry of list.getEntries()) window.long$.push(entry.duration); }).observe({ type: "longtask", buffered: true });
      const seen = new MutationObserver(() => {
        if (!document.querySelector("article.message")) return;
        seen.disconnect();
        requestAnimationFrame(() => { const painted = new MessageChannel(); painted.port1.onmessage = () => { window.chat$ = performance.now(); }; painted.port2.postMessage(0); });
      });
      seen.observe(document, { childList: true, subtree: true });
    });
    let bytes = 0;
    cdp.on("Network.loadingFinished", (event) => { bytes += event.encodedDataLength; });
    await openChat(page);
    await sleep(2_500); // What is fetched ahead counts too.
    const { work } = await counters(cdp);
    const seen = await page.evaluate(() => ({ firstPaint: performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? 0, chat: window.chat$, longest: Math.max(0, ...window.long$) }));
    await context.close();
    return { "first paint ms": seen.firstPaint, "conversation ms": seen.chat, "longest task ms": seen.longest, "main thread ms": work, "transferred KB": bytes / 1024 };
  }));
  console.log(cache, medians(rows));
}
await browser.close();
