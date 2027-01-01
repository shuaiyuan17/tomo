import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type Page } from "@playwright/test";
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, installAgentTestHooks, mockConfig } from "../helpers/agent-harness.js";
import { webPort } from "../helpers/e2e-web.js";
import { IPHONE_14 } from "../helpers/e2e-devices.js";
import { seedCostLedger, seedCostSpaces, type CostFixtureOptions } from "../helpers/cost-fixture.js";
import { SubsessionStore } from "../../src/agent/subsessions/store.js";
import { ledgerFileName } from "../../src/usage/ledger.js";
import { usageDataDir } from "../../src/usage/dir.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";
import type { WebCost } from "../../src/web/protocol.js";
import { frames, holdNext } from "../helpers/motion-frames.js";

// The page opens on today, and a day that has just begun holds next to nothing: in a zone where it is
// evening now, today has a day's worth of records whenever this runs. (POSIX: `Etc/GMT-3` is UTC+3.)
const HOST_TZ = process.env.TZ;
const east = ((18 - new Date().getUTCHours() + 12 + 24) % 24) - 12;
process.env.TZ = `Etc/GMT${east > 0 ? "-" : "+"}${Math.abs(east)}`;
afterAll(() => { if (HOST_TZ === undefined) delete process.env.TZ; else process.env.TZ = HOST_TZ; });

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

/** Seeds the ledger (or not; `spaces`: with a few spaces and records of their sub-sessions), then boots the web stack: the web process reads the ledger itself. */
async function boot(ledger: CostFixtureOptions | null, { spaces = false } = {}): Promise<void> {
  if (ledger) seedCostLedger(mockConfig.tomoHome, ledger);
  if (spaces) {
    const tasks = new SubsessionStore(resolve(mockConfig.tomoHome, "data", "subsessions.json"), { dbPath: mockConfig.dbPath });
    // The main ledger's nine come first, so that ids match its rows.
    for (let n = 1; n <= 9; n++) tasks.create({ parentKey: "dm:owner", title: `Errand number ${n}`, brief: "x" });
    seedCostSpaces(mockConfig.tomoHome, { tasks });
  }
  agent = new Agent();
  const channel = new WebChannel(mockConfig.owner, undefined, { stop: (key) => agent.stopTurn(key) });
  supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0, cronDbPath: mockConfig.dbPath });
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
const api = (page: Page, query: string) => page.evaluate(async (path) => (await fetch(path, { headers: { "x-tomo-request": "1" } })).json(), `/api/v1/cost?${query}`) as Promise<WebCost>;
const total = (page: Page) => page.getByTestId("cost-total");
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
const shownDay = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });

it("sits with what is running, between Cron and Machine, and opens on today; the time picked survives a reload, and Back undoes it", async () => {
  await boot({});
  const page = await open({ viewport: { width: 1280, height: 900 } }, "study/todos");
  const tabs = await page.getByRole("tab").allTextContents();
  expect(tabs.slice(tabs.indexOf("Cron"), tabs.indexOf("Cron") + 3)).toEqual(["Cron", "Cost", "Machine"]);
  await page.getByRole("tab", { name: "Cost" }).click();
  await browserExpect(page).toHaveURL(/#study\/cost$/);
  await browserExpect(page.getByRole("heading", { level: 1, name: "Cost" })).toBeVisible();
  await browserExpect(total(page)).toHaveText(/^\$[\d,.]+est\.$/i);
  await browserExpect(page.getByRole("radio", { name: "Today" })).toBeChecked();
  // The page's one headline: set in the reading serif, large.
  expect(await total(page).evaluate((el) => [getComputedStyle(el).fontFamily.startsWith('"Source Serif 4"'), getComputedStyle(el).fontSize])).toEqual([true, "52px"]);
  const today = await total(page).textContent();

  const target = day(9), cell = page.locator(`[data-day="${target}"]`), said = page.getByTestId("cost-said");
  await cell.click();
  await browserExpect(page).toHaveURL(new RegExp(`#study/cost/${target}$`));
  await browserExpect(cell).toHaveAttribute("aria-pressed", "true");
  await browserExpect(said).toContainText(shownDay(target));
  const picked = await total(page).textContent();
  await page.reload();
  await browserExpect(said).toContainText(shownDay(target));
  await browserExpect(total(page)).toHaveText(picked!);
  await browserExpect(cell).toHaveAttribute("aria-pressed", "true");
  await page.goBack();
  await browserExpect(page).toHaveURL(/#study\/cost$/);
  await browserExpect(total(page)).toHaveText(today!);
  await browserExpect(cell).toHaveAttribute("aria-pressed", "false");

  // A range rings its days; a day picked over it, then again, gives the range back. By keyboard.
  await page.getByRole("radio", { name: "7 days" }).click();
  await browserExpect(page).toHaveURL(/#study\/cost\/7$/);
  await browserExpect(total(page)).not.toHaveText(today!);
  const week = await total(page).textContent();
  await cell.focus(); await page.keyboard.press("Enter");
  await browserExpect(total(page)).toHaveText(picked!);
  await browserExpect(page.getByRole("group", { name: "Period" }).getByRole("radio", { checked: true })).toHaveCount(0);
  await browserExpect(cell).toBeFocused();
  await page.keyboard.press("Enter");
  await browserExpect(page).toHaveURL(/#study\/cost\/7$/);
  await browserExpect(total(page)).toHaveText(week!);
  await browserExpect(page.getByRole("radio", { name: "7 days" })).toBeChecked();

  // The busiest day links to itself.
  await page.locator('dl[aria-label="At a glance"]').getByRole("button").click();
  await browserExpect(page).toHaveURL(/#study\/cost\/\d{4}-\d{2}-\d{2}$/);
  expect(await fits(page)).toBe(true);
});

it("an empty ledger says nothing is recorded yet", async () => {
  await boot(null);
  const page = await open({ viewport: { width: 1280, height: 900 } });
  await browserExpect(page.getByText("Nothing recorded yet")).toBeVisible();
});

it("the calendar is beside the total where there is room and under it on a phone; while another day loads, what is under them keeps its room", async () => {
  await boot({}, { spaces: true });
  const boxes = (target: Page) => target.evaluate(() => {
    const box = (selector: string) => { const r = document.querySelector(selector)!.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; };
    return { total: box('[data-testid="cost-total"]'), glance: box('#study dl[aria-label="At a glance"]'), calendar: box('#study section[aria-label="Ten weeks"]'), places: box('#study section[aria-label="Where it went"]') };
  });
  const page = await open({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
  const places = page.getByRole("region", { name: "Where it went" });
  await browserExpect(places).toBeVisible();
  const wide = await boxes(page);
  expect(wide.calendar.left).toBeGreaterThan(wide.glance.right);
  expect(wide.calendar.top).toBeLessThan(wide.total.bottom);
  expect(wide.places.top).toBeGreaterThan(Math.max(wide.glance.bottom, wide.calendar.bottom));
  expect(wide.places.top).toBeLessThan(600);

  const under = async () => (await page.getByText("Estimated at API list prices, not a bill.").boundingBox())!.y;
  const before = await under();
  let answer = () => {};
  const held = new Promise<void>((done) => { answer = done; });
  await page.route((url) => url.pathname === "/api/v1/cost" && url.searchParams.get("from") === day(1), async (route) => { await held; await route.continue(); });
  await page.locator(`[data-day="${day(1)}"]`).click();
  await browserExpect(places).toHaveCount(0);
  expect(Math.abs(await under() - before)).toBeLessThanOrEqual(1);
  expect((await page.locator("#study section[aria-label='Ten weeks']").boundingBox())!.y).toBeCloseTo(wide.calendar.top, 0);
  answer();
  await browserExpect(places).toBeVisible();

  const phone = await open({ ...IPHONE_14, reducedMotion: "reduce" });
  await browserExpect(phone.getByRole("region", { name: "Where it went" })).toBeVisible();
  const narrow = await boxes(phone);
  expect(narrow.glance.top).toBeGreaterThan(narrow.total.bottom);
  expect(narrow.calendar.top).toBeGreaterThan(narrow.glance.bottom);
  expect(narrow.places.top).toBeGreaterThan(narrow.calendar.bottom);
  expect(await fits(phone)).toBe(true);
  // A day picked by touch leaves the calendar under the finger where it was.
  await phone.locator(`[data-day="${day(9)}"]`).tap();
  await browserExpect(phone.getByTestId("cost-said")).toContainText(shownDay(day(9)));
  expect((await boxes(phone)).calendar.top).toBeCloseTo(narrow.calendar.top, 0);
});

it("a ledger a few days old shows those days and leaves the rest of the calendar blank; on a phone too", async () => {
  await boot({ days: 3, overcountedDays: 0, limits: false });
  const page = await open(IPHONE_14);
  await browserExpect(page.getByRole("region", { name: "Ten weeks" }).getByRole("button")).toHaveCount(3);
  await browserExpect(page.getByText("over-counted (before Sep 23)")).toHaveCount(0);
  expect(await fits(page)).toBe(true);
});

it("lists every place the money went, adding up to the total; one opens by keyboard to its sub-sessions and turns, by name, and is in the address", async () => {
  await boot({}, { spaces: true });
  for (const options of [{ viewport: { width: 1280, height: 900 } }, IPHONE_14]) {
    const page = await open({ ...options, reducedMotion: "reduce" }, "study/cost/7");
    const places = page.getByRole("region", { name: "Where it went" });
    const cost = await api(page, `from=${day(6)}&to=${day(0)}`);
    const rows = places.locator("[data-place]");
    await browserExpect(rows).toHaveCount(cost.places!.length);
    expect(cost.places!.map((place) => place.label).sort()).toEqual(expect.arrayContaining(["French practice", "House move", "Main conversation", "Old podcast edits", "Reading notes site"]));
    expect(cost.places!.reduce((sum, place) => sum + place.costUsd, 0)).toBeCloseTo(cost.totals.costUsd, 6);
    await browserExpect(places.getByRole("button", { name: /^Old podcast edits Deleted / })).toBeVisible();

    const move = places.getByRole("button", { name: /^House move / });
    await move.focus();
    await page.keyboard.press("Enter");
    await browserExpect(move).toHaveAttribute("aria-expanded", "true");
    await browserExpect(page).toHaveURL(/#study\/cost\/7\.[\w-]{43}$/);
    const tasks = places.getByRole("list", { name: "Sub-sessions", exact: true });
    await browserExpect(tasks.getByRole("listitem")).toHaveText([/^Floor plan with the furniture to scale/, /^Compare the moving companies/]);
    await browserExpect(places.getByRole("list", { name: "Costliest turns" }).getByRole("listitem").first()).toContainText(/quotes in a table|packed this week/);
    // What a place is made of comes to its row's figure.
    const own = await api(page, `from=${day(6)}&to=${day(0)}&place=${cost.places!.find((place) => place.label === "House move")!.id}`);
    expect(own.totals.costUsd).toBeCloseTo(cost.places!.find((place) => place.label === "House move")!.costUsd, 6);
    // Nothing on the page is called by an internal id.
    expect(await page.locator("#study").innerText()).not.toMatch(/\bs\d+\b|\bc\d+\b|space:|task:/);
    expect(await fits(page)).toBe(true);

    await page.reload();
    await browserExpect(move).toHaveAttribute("aria-expanded", "true");
    await browserExpect(tasks).toBeVisible();
    await page.goBack();
    await browserExpect(move).toHaveAttribute("aria-expanded", "false");
    await browserExpect(page).toHaveURL(/#study\/cost\/7$/);
    await page.close();
  }
});

it("closes a list at once when the open place is among those it folds away", async () => {
  await boot({ days: 3, overcountedDays: 0, tasks: false });
  const groups = Array.from({ length: 10 }, (_, i) => ({ v: 1, ts: Date.now() - 1000, sessionKey: `telegram:-20${i}`, source: "group", costUsd: 0.1 - i / 1000, tokens: { input: 0, output: 0, cacheRead: 0, cacheCreated: 0 } }));
  appendFileSync(resolve(usageDataDir(mockConfig.tomoHome), ledgerFileName(Date.now())), groups.map((row) => JSON.stringify(row) + "\n").join(""));
  const page = await open({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" }, "study/cost/7");
  const rows = page.getByRole("region", { name: "Where it went" }).locator("[data-place]");
  await browserExpect(rows).toHaveCount(8);
  await page.getByRole("button", { name: /^Show \d+ more/ }).click();
  await rows.last().click();
  await browserExpect(rows.last()).toHaveAttribute("aria-expanded", "true");
  await page.getByRole("button", { name: "Show fewer" }).last().click();
  await browserExpect(rows).toHaveCount(8);
  // One that stays listed stays open.
  await page.getByRole("button", { name: /^Show \d+ more/ }).click();
  await rows.first().click();
  await page.getByRole("button", { name: "Show fewer" }).last().click();
  await browserExpect(rows).toHaveCount(8);
  await browserExpect(rows.first()).toHaveAttribute("aria-expanded", "true");
});

it("shows cloud tasks where nothing else was spent, as money billed and not an estimate", async () => {
  await boot({ days: 1, overcountedDays: 0, tasks: false });
  const at = new Date(); at.setDate(at.getDate() - 1); at.setHours(12, 0, 0, 0);
  appendFileSync(resolve(usageDataDir(mockConfig.tomoHome), ledgerFileName(at.getTime())), JSON.stringify({ v: 1, ts: at.getTime(), sessionKey: "task:s1", source: "task", taskId: "s1",
    costUsd: 12.4, cloud: true, tokens: { input: 0, output: 0, cacheRead: 0, cacheCreated: 0 } }) + "\n");
  const page = await open({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" }, `study/cost/${day(1)}`);
  await browserExpect(page.getByTestId("cost-said")).toContainText("Only cloud tasks, billed apart");
  await browserExpect(page.getByText("Nothing was spent in this time")).toHaveCount(0);
  const more = page.getByRole("region", { name: "More" });
  await browserExpect(more.getByRole("button")).toHaveCount(1);
  await more.getByRole("button", { name: /^Cloud tasks \$12 billed, not in the total$/ }).click();
  await browserExpect(more.getByRole("listitem")).toContainText("$12");
  await browserExpect(page.getByRole("region", { name: "Where it went" })).toHaveCount(0);
  await browserExpect(page.getByText("Estimated at API list prices, not a bill.")).toHaveCount(0);
});

it("More opens to the trend, the models (adding up, each to who started it, turns and tokens) and the jobs, by keyboard", async () => {
  await boot({});
  for (const options of [{ viewport: { width: 1280, height: 900 } }, IPHONE_14]) {
    const page = await open({ ...options, reducedMotion: "reduce" }, "study/cost/30");
    const more = page.getByRole("region", { name: "More" });
    const unfold = async (name: RegExp) => { const line = more.getByRole("button", { name }); await line.focus(); await page.keyboard.press("Enter"); await browserExpect(line).toHaveAttribute("aria-expanded", "true"); };
    await unfold(/^Over time/);
    await browserExpect(more.getByRole("group", { name: "Cost by day" }).getByRole("img")).toHaveCount(30);
    await browserExpect(more.getByRole("list", { name: "Cost by who started it" }).getByRole("listitem")).toHaveText([/^Conversation/, /^Background/, /^Scheduled/, /^Sub-sessions/]);
    await unfold(/^Scheduled jobs/);
    await browserExpect(more.getByRole("list", { name: "Scheduled jobs" }).getByText("Morning brief")).toBeVisible();
    await unfold(/^Costliest turns/);
    await browserExpect(more.getByRole("list", { name: "Costliest turns" }).getByRole("listitem")).toHaveCount(6);
    await unfold(/^Models Opus 5\.5 \d+%/);
    const list = more.getByRole("list", { name: "Cost by model" });
    const cost = await api(page, `from=${day(29)}&to=${day(0)}&top=0`);
    const hidden = list.locator("xpath=following-sibling::button");
    if (await hidden.count()) await hidden.click();
    await browserExpect(list.locator("> li")).toHaveCount(cost.models.length + (cost.unsplitCostUsd > 0 ? 1 : 0));
    const first = list.getByRole("button").first();
    await browserExpect(first).toHaveAccessibleName(/^Opus 5\.5 \d+% \$[\d,.]+$/);
    await first.focus(); await page.keyboard.press("Enter");
    await browserExpect(list.getByRole("list", { name: "Cost by who started it" }).getByRole("listitem")).toHaveCount(CATEGORY_KEYS.filter((c) => cost.models[0].byCategory[c] > 0).length);
    await browserExpect(list.locator("dt")).toHaveText(["Turns", "Input", "Output", "Cache read", "Cache write"]);
    await browserExpect(list.locator("dd").first()).toHaveText(cost.models[0].turns.toLocaleString("en-US"));
    // What is unfolded stays so in another range, and so does the open model.
    await page.getByRole("radio", { name: "7 days" }).click();
    await browserExpect(list.locator("dd").first()).toHaveText((await api(page, `from=${day(6)}&to=${day(0)}&top=0`)).models[0].turns.toLocaleString("en-US"));
    expect(await fits(page)).toBe(true);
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
  await browserExpect(total(phone)).toBeVisible();
  // The page itself did not move.
  expect(await phone.evaluate(() => document.scrollingElement!.scrollTop)).toBe(0);
});
