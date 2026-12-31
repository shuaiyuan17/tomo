import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, installAgentTestHooks, mockConfig } from "../helpers/agent-harness.js";
import { webPort } from "../helpers/e2e-web.js";
import { IPHONE_14 } from "../helpers/e2e-devices.js";
import { seedCostLedger, type CostFixtureOptions } from "../helpers/cost-fixture.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";
import type { WebCost } from "../../src/web/protocol.js";
import { frames, holdNext } from "../helpers/motion-frames.js";

installAgentTestHooks();
const CATEGORY_KEYS = ["you", "background", "scheduled", "tasks"] as const;
let agent: Agent;
let supervisor: WebSupervisor;
let browser: Browser;
let url: string;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });
beforeEach(() => {
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
});
afterEach(async () => { await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent?.stop(); });

/** Seeds the ledger (or not), then boots the web stack: the web process reads the ledger itself. */
async function boot(ledger: CostFixtureOptions | null): Promise<void> {
  if (ledger) seedCostLedger(mockConfig.tomoHome, ledger);
  agent = new Agent();
  const channel = new WebChannel(mockConfig.owner, undefined, { stop: (key) => agent.stopTurn(key) });
  supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0 });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await channel.start();
  url = `http://127.0.0.1:${(await webPort(supervisor))}`;
}
async function open(options: Parameters<Browser["newPage"]>[0], hash = "study/cost"): Promise<Page> {
  const page = await browser.newPage(options);
  await page.goto(`${url}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}#${hash}`);
  await browserExpect(page.locator("#study")).toBeVisible();
  return page;
}
/** Local `YYYY-MM-DD` `back` days ago: the web process splits days on this machine's clock here. */
function day(back: number): string {
  const d = new Date(); d.setDate(d.getDate() - back);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
const longDay = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" });

it("sits with what is running, between Cron and Machine, opens on today, and a picked day survives a reload", async () => {
  await boot({});
  const page = await open({ viewport: { width: 1280, height: 900 } }, "study/todos");
  const tabs = await page.getByRole("tab").allTextContents();
  expect(tabs.slice(tabs.indexOf("Cron"), tabs.indexOf("Cron") + 3)).toEqual(["Cron", "Cost", "Machine"]);
  await page.getByRole("tab", { name: "Cost" }).click();
  await browserExpect(page).toHaveURL(/#study\/cost$/);
  await browserExpect(page.getByRole("heading", { level: 1, name: "Cost" })).toBeVisible();
  const panel = page.getByRole("region", { name: longDay(day(0)) });
  await browserExpect(panel.getByText("Today so far")).toBeVisible();
  await browserExpect(panel.getByTestId("day-cost")).toHaveText(/^\$[\d,.]+est\.$/i);
  // The day's total is the page's headline: set in the reading serif, large.
  expect(await panel.getByTestId("day-cost").evaluate((el) => [getComputedStyle(el).fontFamily.startsWith('"Source Serif 4"'), getComputedStyle(el).fontSize])).toEqual([true, "52px"]);
  await browserExpect(panel.getByRole("list", { name: "Costliest turns" }).getByRole("listitem").first()).toBeVisible();
  // Plan usage shows once on the screen: the sidebar's (live), not again in the page.
  await browserExpect(page.locator("#sidebar").getByText("Plan usage", { exact: false }).first()).toBeVisible();
  await browserExpect(page.locator("#study").getByRole("region", { name: "Plan usage" })).toBeHidden();
  // On a phone the sidebar is a drawer: there the page's quota bar shows, from the newest sample, plan-wide windows only.
  const phone = await open({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const quota = phone.locator("#study").getByRole("region", { name: "Plan usage" });
  await browserExpect(quota.getByText("61%")).toBeVisible();
  await browserExpect(quota.getByText("72%")).toHaveCount(0);
  await phone.close();
  // Over-counted days are drawn and labelled, and never the busiest.
  await browserExpect(page.getByText("over-counted (before Sep 23)")).toBeVisible();

  const target = day(9);
  await page.locator(`[data-day="${target}"]`).click();
  await browserExpect(page).toHaveURL(new RegExp(`#study/cost/${target}$`));
  const picked = page.getByRole("region", { name: longDay(target) });
  await browserExpect(picked.getByText("That day")).toBeVisible();
  await browserExpect(page.locator(`[data-day="${target}"]`)).toHaveAttribute("aria-pressed", "true");
  const cost = await picked.getByTestId("day-cost").textContent();

  await page.reload();
  await browserExpect(page.getByRole("region", { name: longDay(target) }).getByTestId("day-cost")).toHaveText(cost!);
  await browserExpect(page.locator(`[data-day="${target}"]`)).toHaveAttribute("aria-pressed", "true");

  // The period cards follow the 7 / 30 day toggle.
  const who = page.getByRole("region", { name: "Who started it" });
  const week = await who.getByText(/turns\./).textContent();
  await who.getByRole("radio", { name: "30 days" }).click();
  await browserExpect(who.getByText(/turns\./)).not.toHaveText(week!);
  await browserExpect(page.getByRole("region", { name: "Scheduled jobs" }).getByText("Morning brief")).toBeVisible();

  // Busiest links to its day.
  await page.getByRole("region", { name: "At a glance" }).getByRole("button").click();
  await browserExpect(page).toHaveURL(/#study\/cost\/\d{4}-\d{2}-\d{2}$/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

it("an empty ledger says nothing is recorded yet, with no quota bar", async () => {
  await boot(null);
  const page = await open({ viewport: { width: 1280, height: 900 } });
  await browserExpect(page.getByText("Nothing recorded yet")).toBeVisible();
  await browserExpect(page.locator("#study").getByRole("region", { name: "Plan usage" })).toHaveCount(0);
});

it("the picked day leads, with the calendar beside its total where there is room and under it on a phone; picking another day moves what is under it once", async () => {
  await boot({});
  const boxes = (target: Page) => target.evaluate(() => {
    const box = (el: Element | null) => { const r = el!.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; };
    return { total: box(document.querySelector('[data-testid="day-cost"]')), calendar: box(document.querySelector('#study section[aria-label="Ten weeks"]')),
      said: box(document.querySelector('[data-testid="day-cost"] + p')), glance: box(document.querySelector('#study section[aria-label="At a glance"]')),
      chart: box(document.querySelector('#study [role="group"][aria-label="Cost by hour"]')) };
  });
  const page = await open({ viewport: { width: 1280, height: 900 } });
  await browserExpect(page.getByRole("region", { name: longDay(day(0)) }).getByTestId("day-cost")).toBeVisible();
  const wide = await boxes(page);
  expect(wide.calendar.left).toBeGreaterThan(wide.total.right);
  expect(wide.calendar.top).toBeLessThan(wide.total.bottom);
  // The day's chart runs under both, across the column.
  expect(wide.chart.top).toBeGreaterThan(Math.max(wide.total.bottom, wide.calendar.bottom));
  expect(wide.chart.right).toBeGreaterThan(wide.calendar.left);
  // Wider still, the figures are one row and the calendar is taller than the column beside it: what is left over is shared over and under the figures, not one hole between them and the day's total.
  const roomy = await open({ viewport: { width: 1700, height: 900 } });
  await browserExpect(roomy.getByRole("region", { name: longDay(day(0)) }).getByTestId("day-cost")).toBeVisible();
  const most = await boxes(roomy);
  const spare = most.calendar.bottom - most.said.bottom - (most.glance.bottom - most.glance.top) - 22;
  expect(spare).toBeGreaterThan(8);
  expect(most.glance.top - most.said.bottom - 22, `${spare} spare`).toBeCloseTo(spare / 2, 0);
  await roomy.close();

  // While the next day loads, the chart and lists keep their room: the sections under them go to their new place, never up and back.
  const who = "#study section[aria-label='Who started it']";
  await page.evaluate((selector) => {
    const state = { tops: [] as number[], stop: false };
    (window as typeof window & { tops$: typeof state }).tops$ = state;
    const tick = () => { state.tops.push(Math.round(document.querySelector(selector)!.getBoundingClientRect().top)); if (!state.stop) requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  }, who);
  await page.locator(`[data-day="${day(1)}"]`).click();
  await browserExpect(page.getByRole("region", { name: longDay(day(1)) }).getByTestId("day-cost")).toBeVisible();
  await page.waitForTimeout(300); // wait-ok: the sampling window of the day switch
  const tops = await page.evaluate(() => { const state = (window as typeof window & { tops$: { tops: number[]; stop: boolean } }).tops$; state.stop = true; return state.tops; });
  expect(new Set(tops).size).toBeLessThanOrEqual(2);
  expect(tops.filter((top, i) => i > 0 && top !== tops[i - 1])).toHaveLength(tops[0] === tops.at(-1) ? 0 : 1);

  const phone = await open({ viewport: { width: 390, height: 844 }, hasTouch: true });
  await browserExpect(phone.getByTestId("day-cost")).toBeVisible();
  const narrow = await boxes(phone);
  expect(narrow.calendar.top).toBeGreaterThan(narrow.total.bottom);
  expect(narrow.chart.top).toBeGreaterThan(narrow.calendar.bottom);
  expect(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

it("a ledger a few days old shows those days and leaves the rest of the calendar blank; on a phone too", async () => {
  await boot({ days: 3, overcountedDays: 0, limits: false });
  const page = await open(IPHONE_14);
  await browserExpect(page.getByRole("region", { name: "Ten weeks" }).getByRole("button")).toHaveCount(3);
  await browserExpect(page.getByText(/^since /)).toBeVisible();
  await browserExpect(page.locator("#study").getByRole("region", { name: "Plan usage" })).toHaveCount(0);
  await browserExpect(page.getByText("over-counted (before Sep 23)")).toHaveCount(0);
  await browserExpect(page.getByRole("region", { name: "At a glance" }).getByText("No fair comparison yet")).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

it("Tasks is its own category, and Sub-sessions shows every task's own turns plus the main conversation's for it", async () => {
  await boot({});
  // On a desktop and a phone: the phone pass is also the overflow check on the full ledger.
  for (const options of [{ viewport: { width: 1280, height: 900 } }, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }]) {
    const page = await open({ ...options, reducedMotion: "reduce" });
    const who = page.getByRole("region", { name: "Who started it" });
    await who.getByRole("radio", { name: "30 days" }).click();
    await browserExpect(who.getByRole("list", { name: "Cost by who started it" }).getByRole("listitem")).toHaveText([/^You/, /^Background/, /^Scheduled/, /^Tasks/]);
    const tasks = page.getByRole("region", { name: "Sub-sessions" });
    await browserExpect(tasks.getByTestId("cost-tasks-total")).toHaveText(/^\$[\d,.]+ in all: \$[\d,.]+ their own turns, \$[\d,.]+ the main conversation's for them$/);
    const rows = tasks.getByRole("list", { name: "Cost by sub-session" }).getByRole("listitem");
    await browserExpect(rows).toHaveCount(6);
    // A task with a report turn on the main conversation says how much of its total that was.
    await browserExpect(rows.filter({ hasText: "from the main conversation" }).first()).toBeVisible();
    // The old-style task (written as background) is read into Tasks too.
    await tasks.getByRole("button", { name: /^Show \d+ more$/ }).click();
    await browserExpect(rows).toHaveCount(9);
    // (Its relay row was "background" too, so it has no "from the main conversation" part: that is in the unattributed line.)
    await browserExpect(rows.filter({ hasText: /^Task\d+ turns?\$/ })).toHaveCount(1);
    await browserExpect(tasks.getByText(/were for several at once/)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.close();
  }
});

it("By model adds up for the period and the picked day, and a row opens by keyboard to who started it, turns and tokens", async () => {
  await boot({});
  for (const options of [{ viewport: { width: 1280, height: 900 } }, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }]) {
    const page = await open({ ...options, reducedMotion: "reduce" }, `study/cost/${day(1)}`);
    const api = (from: string, to: string) => page.evaluate(async (path) => (await fetch(path, { headers: { "x-tomo-request": "1" } })).json(), `/api/v1/cost?from=${from}&to=${to}&top=0`) as Promise<WebCost>;
    for (const [region, from, to] of [[page.getByRole("region", { name: longDay(day(1)) }), day(1), day(1)], [page.getByRole("region", { name: "By model" }), day(6), day(0)]] as const) {
      const list = region.getByRole("list", { name: "Cost by model" });
      const cost = await api(from, to);
      await browserExpect(list.locator("> li")).toHaveCount(cost.models.length + (cost.unsplitCostUsd > 0 ? 1 : 0));
      const first = list.getByRole("button").first();
      await browserExpect(first).toHaveAccessibleName(/^Opus 5\.5 \d+% \$[\d,.]+$/);
      await browserExpect(first).toHaveAttribute("aria-expanded", "false");
      await first.focus();
      await page.keyboard.press("Enter");
      await browserExpect(first).toHaveAttribute("aria-expanded", "true");
      const shown = CATEGORY_KEYS.filter((c) => cost.models[0].byCategory[c] > 0);
      await browserExpect(list.getByRole("list", { name: "Cost by who started it" }).getByRole("listitem")).toHaveCount(shown.length);
      await browserExpect(list.locator("dt")).toHaveText(["Turns", "Input", "Output", "Cache read", "Cache write"]);
      await browserExpect(list.locator("dd").first()).toHaveText(cost.models[0].turns.toLocaleString("en-US"));
    }
    // The period list follows the 7 / 30 day toggle, and the open row stays open.
    const period = page.getByRole("region", { name: "By model" });
    await page.getByRole("radio", { name: "30 days" }).click();
    await browserExpect(period.getByText("last 30 days")).toBeVisible();
    const month = await api(day(29), day(0));
    await browserExpect(period.locator("dd").first()).toHaveText(month.models[0].turns.toLocaleString("en-US"));
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.close();
  }
});

it("Refresh turns its icon a whole turn (never snapping back from halfway); a page switched to opens at its top on its first frame", async () => {
  await boot({});
  const page = await open({ viewport: { width: 1280, height: 600 } });
  await browserExpect(page.getByRole("heading", { level: 1, name: "Cost" })).toBeAttached();
  const angle = "(el) => { const m = getComputedStyle(el).transform; if (!m || m === 'none') return 0; const [a, b] = m.slice(7, -1).split(',').map(Number); return Math.round(((Math.atan2(b, a) * 180 / Math.PI) + 360) % 360); }";
  const icon = "#study [aria-label='Refresh'] svg";
  // A turn's start, its end, and the spin taken off the icon, in the order they come: events, however few frames the machine draws.
  await page.evaluate((icon) => {
    const w = window as typeof window & { spin$: string[] }; w.spin$ = [];
    for (const type of ["animationstart", "animationiteration"]) document.addEventListener(type, (event) => {
      if ((event as AnimationEvent).animationName === "spin" && (event.target as Element).matches(icon)) w.spin$.push(type);
    }, true);
    new MutationObserver(() => {
      const el = document.querySelector(icon);
      if (w.spin$.length && w.spin$.at(-1) !== "off" && !el?.classList.contains("animate-spin")) w.spin$.push("off");
    }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["class"] });
  }, icon);
  const turn = await holdNext<number>(page, icon, angle, { at: [0.75], name: "spin" });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  // It turns: three quarters of the way through its turn, the icon is three quarters round.
  expect((await turn.caught())?.readings[0]).toBeGreaterThan(200);
  // The spin comes off only as a turn ends (the event of a turn ended, then the class gone): never from partway round.
  const spin = () => page.evaluate(() => (window as typeof window & { spin$: string[] }).spin$);
  await browserExpect.poll(async () => (await spin()).at(-1), { timeout: 10_000 }).toBe("off");
  const seen = await spin();
  expect(seen[0], seen.join()).toBe("animationstart");
  expect(seen.at(-2), seen.join()).toBe("animationiteration");
  await browserExpect(page.locator(icon)).toHaveCSS("transform", "none");

  // Read far down the Cost page, then switch page by the address (not a click): the new page's first frame is at its top.
  const panel = page.getByRole("tabpanel");
  await panel.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  expect(await panel.evaluate((el) => el.scrollTop)).toBeGreaterThan(100);
  const tops = await frames(page, "#study [role=tabpanel]", "(el) => el.getAttribute('aria-label') === 'Cost' ? -1 : el.scrollTop", () => page.evaluate(() => { window.location.hash = "study/config"; }), 0);
  expect(tops.every((v) => v === null || v <= 0)).toBe(true);
});

it("the index's highlight comes to rest on the picked page's row, and on a phone the page is picked from the title's menu", async () => {
  await boot({});
  const page = await open({ viewport: { width: 1280, height: 900 } }, "study/todos");
  await page.getByRole("tab", { name: "Cost" }).click();
  const pill = page.locator('#study [role="tablist"] [data-slot="selection-pill"]');
  await browserExpect(page.getByRole("tab", { name: "Cost" })).toHaveAttribute("data-state", "active");
  // Once the glide (a spring) has settled, no transform is left on the highlight and it is the row's own box.
  // Polled as a whole: the layout animation can start a frame after the row turns active, so a single
  // "no transform" reading may come before it, and a read just after can catch its last frames.
  const drawn = () => pill.evaluate((el: HTMLElement) => {
    const tab = document.querySelector<HTMLElement>('[role="tab"][data-state="active"]')!.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return { transform: style.transform, scale: style.scale, left: Math.round(box.left - tab.left), top: Math.round(box.top - tab.top),
      width: Math.round(box.width - tab.width), height: Math.round(box.height - tab.height) };
  });
  const settled = { transform: "none", scale: "none", left: 0, top: 0, width: 0, height: 0 };
  // Settled and still so 300 ms later: a match read before the glide began is not taken for the end of it.
  await browserExpect.poll(async () => {
    const first = await drawn();
    await page.waitForTimeout(300); // wait-ok: the gap between two readings that must be equal
    return [first, await drawn()];
  }, { timeout: 8_000 }).toEqual([settled, settled]);
  // One highlight, on one row.
  await browserExpect(pill).toHaveCount(1);

  // A phone has no room for the index: the page's name is the menu of pages, in the same groups.
  const phone = await open(IPHONE_14, "study/cron");
  await browserExpect(phone.locator('#study [role="tablist"]')).toBeHidden();
  const menu = phone.locator("#study [data-study-pages]");
  await browserExpect(menu).toHaveText("Cron");
  await menu.click();
  await browserExpect(phone.getByRole("menuitemradio", { name: "Cron" })).toHaveAttribute("aria-checked", "true");
  await browserExpect(phone.getByRole("menuitemradio")).toHaveCount(11);
  await phone.getByRole("menuitemradio", { name: "Cost" }).click();
  await browserExpect(phone).toHaveURL(/#study\/cost$/);
  await browserExpect(menu).toHaveText("Cost");
  await browserExpect(phone.locator('[data-testid="day-cost"]')).toBeVisible();
  // The page itself did not move.
  expect(await phone.evaluate(() => document.scrollingElement!.scrollTop)).toBe(0);
});
