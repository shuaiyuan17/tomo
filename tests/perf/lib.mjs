/* global MessageChannel, document, fetch, performance, process, requestAnimationFrame, setTimeout */
/** What the measurements share: a page on the sandbox, what the browser counted, and waiting for a quiet machine. */
import { chromium } from "@playwright/test";
import { readFileSync } from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";

export const sandbox = JSON.parse(readFileSync(join(process.env.PERF_DIR, "sandbox.json"), "utf8"));
export const phone = !!process.env.PERF_PHONE;
export const VIEW = "[data-slot=message-scroller-viewport]";
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
export const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
/** The median of each field, rounded. */
export const medians = (rows) => Object.fromEntries(Object.keys(rows[0]).map((key) => [key, Math.round(median(rows.map((row) => row[key])))]));

/** Asks the sandbox for something to happen: a message, a tool call, tasks at work (sandbox.perf.ts). */
export async function control(path) {
  const res = await fetch(sandbox.control + path);
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
}

export const launch = () => chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? "chrome", args: ["--enable-precise-memory-info", "--disable-background-timer-throttling"] });

/** Signed in, on an empty page, as slow as the profile says. */
export async function open(browser) {
  const context = await browser.newContext({ locale: "en-US", ...(phone ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, hasTouch: true, isMobile: true } : { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 }) });
  const page = await context.newPage(), cdp = await context.newCDPSession(page);
  await cdp.send("Performance.enable");
  await cdp.send("Network.enable");
  await page.goto(`${sandbox.url}/?t=${sandbox.token}`);
  await page.locator('[data-connection="live"]').waitFor({ state: "attached" });
  await page.goto("about:blank");
  if (phone) {
    await throttle(cdp, true);
    await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 60, downloadThroughput: 20e6 / 8, uploadThroughput: 5e6 / 8 });
  }
  return { context, page, cdp };
}
export const throttle = (cdp, on) => cdp.send("Emulation.setCPUThrottlingRate", { rate: on && phone ? 4 : 1 });

export async function openChat(page) {
  await page.goto(`${sandbox.url}/`);
  await page.locator('[data-connection="live"]').waitFor({ state: "attached" });
  await page.locator("article.message").first().waitFor();
  await page.locator("[data-slot=turn-block]").first().waitFor();
  await sleep(phone ? 1_500 : 800);
}

/** The browser's own counters; times in ms. */
export async function counters(cdp) {
  const { metrics } = await cdp.send("Performance.getMetrics");
  const of = Object.fromEntries(metrics.map((metric) => [metric.name, metric.value]));
  return { work: of.TaskDuration * 1000, heapMB: of.JSHeapUsedSize / 1e6 };
}

/** Runs `act` (in the page, with `arg`), then waits for the frame that first shows something matching `selector`. */
export const timeTo = (page, act, arg, selector) => page.evaluate(([source, arg, selector]) => new Promise((done, fail) => {
  const from = performance.now();
  const look = () => {
    if (performance.now() - from > 30_000) { fail(new Error(`nothing matched ${selector}`)); return; }
    if (![...document.querySelectorAll(selector)].some((el) => el.getClientRects().length)) { requestAnimationFrame(look); return; }
    const painted = new MessageChannel();
    painted.port1.onmessage = () => done(performance.now() - from);
    requestAnimationFrame(() => painted.port2.postMessage(0));
  };
  (0, eval)(`(${source})`)(arg);
  requestAnimationFrame(look);
}), [String(act), arg, selector]);

const ticks = () => cpus().reduce((sum, { times }) => ({ idle: sum.idle + times.idle, all: sum.all + Object.values(times).reduce((a, b) => a + b, 0) }), { idle: 0, all: 0 });
const CALM = Number(process.env.CALM ?? 60);
async function idle() {
  const a = ticks();
  await sleep(1_500);
  const b = ticks();
  return 100 * (b.idle - a.idle) / (b.all - a.all);
}
/** `sample` between two moments the machine was quiet. */
export async function quiet(sample) {
  for (let i = 0; i < 6; i++) {
    for (let waited = 0; await idle() < CALM; waited++) if (waited === 200) throw new Error("the machine never got quiet");
    const out = await sample();
    if (await idle() >= CALM) return out;
  }
  throw new Error("noisy: the machine was busy in every try");
}
