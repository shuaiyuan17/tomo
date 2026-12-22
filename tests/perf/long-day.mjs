/* global console, document, location, requestAnimationFrame, window */
/** A page left open at the end of the chat while 400 messages arrive: memory, the cost of one more, the way back from the Study, and whether the view stayed at its end. */
import { VIEW, control, counters, launch, median, open, openChat, phone, quiet, sleep, throttle, timeTo } from "./lib.mjs";

const browser = await launch();
const { page, cdp } = await open(browser);
await openChat(page);
await throttle(cdp, false);
await page.mouse.move(phone ? 200 : 720, 400);
for (let i = 0; i < 12; i++) { await page.mouse.wheel(0, 3_000); await sleep(60); }
await sleep(800);
await page.evaluate((view) => {
  window.offEnd$ = 0;
  const look = () => {
    const el = document.querySelector(view);
    if (el?.clientHeight && el.scrollHeight - el.scrollTop - el.clientHeight > 8) window.offEnd$++;
    requestAnimationFrame(look);
  };
  look();
}, VIEW);

const go = (hash) => { location.hash = hash; };
async function report(name) {
  await cdp.send("HeapProfiler.collectGarbage");
  await sleep(200);
  await cdp.send("HeapProfiler.collectGarbage");
  const { heapMB } = await counters(cdp);
  const size = await page.evaluate(() => ({ elements: document.querySelectorAll("*").length, messages: document.querySelectorAll("article.message").length }));
  const cost = await quiet(async () => {
    await throttle(cdp, true);
    const before = await counters(cdp);
    await control("/say?n=5&ms=1500");
    await sleep(1_500);
    const after = await counters(cdp), back = [];
    for (let i = 0; i < 5; i++) {
      await page.evaluate(go, "study/cost");
      await sleep(700);
      back.push(await timeTo(page, go, "", "#conversation:not([hidden]) article.message"));
      await sleep(500);
    }
    await throttle(cdp, false);
    return { "main thread ms per message": Math.round((after.work - before.work) / 5), "back to the chat ms": Math.round(median(back)) };
  });
  console.log(name, { "heap MB": Math.round(heapMB), ...size, ...cost, offEnd: await page.evaluate(() => window.offEnd$) });
}
await report("at first");
await control("/say?n=400&ms=150");
await sleep(2_000);
await report("400 messages later");
await browser.close();
