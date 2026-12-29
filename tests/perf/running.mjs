/* global console, document, performance, process */
/** What the page costs while something runs and nobody touches it: instructions per second of its renderer and the GPU process, over 20 s. macOS only (instructions.c). */
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { VIEW, control, launch, medians, open, openChat, quiet, sleep } from "./lib.mjs";

const counter = join(process.env.PERF_DIR, "instructions");
execFileSync("cc", ["-O1", "-o", counter, join(import.meta.dirname, "instructions.c")]);

const SCENES = {
  "nothing running": async () => {},
  "8 running rows in the Tasks rail": async (page) => { await page.locator('button[aria-controls="tasks-rail"]').click(); await control("/tasks?on=1"); },
  // Last: the sandbox answers its first question only.
  "a running call in the chat": async (page) => {
    await page.evaluate((view) => { const el = document.querySelector(view); el.scrollTop = el.scrollHeight; }, VIEW);
    await page.locator("textarea").first().fill("[held]");
    await page.keyboard.press("Enter");
    await sleep(1_500);
    await control("/call");
  },
};
for (const [name, start] of Object.entries(SCENES)) {
  const browser = await launch();
  const { page } = await open(browser);
  // The tasks' own state, as if each were in a turn.
  await page.route(/\/api\/v1\/subsessions\?groups=1&projects=1$/, async (route) => {
    const response = await route.fetch({ headers: { ...await route.request().allHeaders(), "sec-fetch-site": "same-origin" } });
    const body = await response.json();
    for (const task of body.tasks ?? []) if (task.status === "active") task.working = true;
    await route.fulfill({ response, body: JSON.stringify(body) });
  });
  await openChat(page);
  await start(page);
  await sleep(2_500);
  const processes = await browser.newBrowserCDPSession();
  const read = async () => {
    const { processInfo } = await processes.send("SystemInfo.getProcessInfo");
    const count = (type) => execFileSync(counter, processInfo.filter((p) => p.type === type).map((p) => String(p.id)), { encoding: "utf8" }).trim().split("\n").reduce((sum, line) => sum + Number(line), 0) / 1e6;
    return { page: count("renderer"), gpu: count("GPU"), at: performance.now() / 1000 };
  };
  const rows = [];
  for (let i = 0; i < 3; i++) rows.push(await quiet(async () => {
    const a = await read();
    await sleep(20_000);
    const b = await read(), rate = (key) => (b[key] - a[key]) / (b.at - a.at);
    return { "page M/s": rate("page"), "GPU M/s": rate("gpu"), "both M/s": rate("page") + rate("gpu") };
  }));
  const loops = await page.evaluate(() => document.getAnimations().filter((a) => a.playState === "running" && a.effect?.getTiming().iterations === Infinity).length);
  console.log(name, { ...medians(rows), loops });
  await control("/tasks?on=0");
  await browser.close();
}
