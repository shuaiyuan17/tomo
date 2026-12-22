/* global KeyboardEvent, console, document, location */
/** The first opening of what is not on screen after a page load, on a fresh browser each time, until its content is there. */
import { launch, median, open, openChat, quiet, sleep, timeTo } from "./lib.mjs";

const go = (hash) => { location.hash = hash; };
const VIEWS = {
  Shelf: [go, "shelf", "#shelf li, #shelf tr, #shelf [role=row], #shelf button[title]"],
  "Study, Memory": [go, "study/memory", "#study li, #study [data-path]"],
  "Tasks rail": [(selector) => { document.querySelector(selector).click(); }, 'button[aria-controls="tasks-rail"]', "#tasks-rail li"],
  "⌘K": [() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", code: "KeyK", metaKey: true, bubbles: true })); }, undefined, "[data-slot=command-dialog] input"],
};
for (const [name, [act, arg, content]] of Object.entries(VIEWS)) {
  const times = [];
  for (let i = 0; i < 5; i++) times.push(await quiet(async () => {
    const browser = await launch();
    const { page } = await open(browser);
    await openChat(page);
    await sleep(4_000);
    const ms = await timeTo(page, act, arg, content);
    await browser.close();
    return ms;
  }));
  console.log(name, Math.round(median(times)), "ms", times.map(Math.round));
}
