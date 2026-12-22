import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type Page } from "@playwright/test";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, SessionStore, installAgentTestHooks, mockConfig } from "../helpers/agent-harness.js";
import { mockSdk } from "../helpers/agent-mocks.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";
import { settledBox } from "../helpers/e2e-box.js";
import { useNoonZone } from "../helpers/noon-zone.js";
import { dayStart, weekStart } from "../../web/src/shelf/groups.js";

/**
 * The Shelf page end to end: the real page against the real web process
 * reading `<workspace>/shelf/`. The sandbox itself (the response's CSP, on
 * its own) is shelf-sandbox.e2e.ts; here a page runs in the Shelf's own
 * iframe, whose sandbox attribute is the second layer.
 */
installAgentTestHooks();
// Files here are dated minutes and hours back, and the list goes by the day.
useNoonZone();
let agent: Agent;
let browser: Browser;
let page: Page;
let base: string;
let shelf: string;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });
beforeEach(async () => {
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
  shelf = join(mockConfig.workspaceDir, "shelf");
  rmSync(shelf, { recursive: true, force: true });
  agent = new Agent();
  const channel = new WebChannel(mockConfig.owner, undefined, { shelfWorkspace: mockConfig.workspaceDir });
  const supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0 });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await channel.start();
  base = `http://127.0.0.1:${supervisor.status().port}`;
  page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
  // Logged in once; every test then navigates to its hash.
  await page.goto(`${base}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  await browserExpect(page.getByRole("textbox", { name: "Message Tomo" })).toBeEnabled();
});
afterEach(async () => { await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent.stop(); rmSync(shelf, { recursive: true, force: true }); });

function put(name: string, body: string | Buffer, ageS = 0) {
  const path = join(shelf, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  const at = Date.now() / 1000 - ageS;
  utimesSync(path, at, at);
}
const goShelf = async (hash = "#shelf") => { await page.evaluate((h) => { window.location.hash = h; }, hash); };
/** Opens the Shelf's one menu (view, type, order, refresh), once the last one has finished leaving. */
const shelfMenu = async () => {
  await browserExpect(page.getByRole("menu")).toHaveCount(0);
  await page.getByTestId("shelf").getByRole("button", { name: "View and filter" }).click();
  return page.getByRole("menu");
};
/** Picks a type in the menu ("All": every type). */
const pickType = async (type: string) => { await (await shelfMenu()).getByRole("menuitemradio", { name: type, exact: true }).click(); };
const refreshShelf = async () => { await (await shelfMenu()).getByRole("menuitem", { name: "Refresh" }).click(); };
/** The tag that says a type narrows the list; none while every type shows. */
const typeTag = () => page.locator("[data-shelf-filter]");

it("lists the shelf from the sidebar and opens a note in place", async () => {
  put("weekly-notes.md", "# Week of December 7\n\n- **Done:** the reading list\n", 60);
  put("tool.html", "<title>Pour-over calculator</title><p>hi</p>", 10);
  await page.getByRole("button", { name: "Shelf", exact: true }).click();
  await browserExpect(page).toHaveURL(/#shelf$/);
  const cards = page.locator("[data-shelf-item]");
  await browserExpect(cards).toHaveCount(2);
  // Newest first, by title.
  await browserExpect(cards.nth(0)).toContainText("Pour-over calculator");
  await browserExpect(cards.nth(1)).toContainText("Week of December 7");
  await page.getByRole("button", { name: "Open Week of December 7" }).click();
  const preview = page.locator("[data-file-preview]");
  await browserExpect(preview.locator("[data-preview-markdown] h1")).toHaveText("Week of December 7");
  await browserExpect(preview.locator("[data-preview-markdown] strong")).toHaveText("Done:");
  // Over the whole page, not trapped inside the (moving, so transformed) card.
  expect(await preview.boundingBox()).toMatchObject({ x: 0, y: 0, width: 1280, height: 820 });
  await page.keyboard.press("Escape");
  await browserExpect(preview).toHaveCount(0);
  await browserExpect(page).toHaveURL(/#shelf$/);
  // Back while it is open closes it and stays on the Shelf, as closing does.
  await page.getByRole("button", { name: "Open Week of December 7" }).click();
  await browserExpect(page).toHaveURL(/#shelf\/weekly-notes\.md$/);
  await browserExpect(preview.locator("[data-preview-markdown] h1")).toBeVisible();
  await page.goBack();
  await browserExpect(page).toHaveURL(/#shelf$/);
  await browserExpect(preview).toHaveCount(0);
  await browserExpect(page.getByTestId("shelf")).toBeVisible();
  // By its address too, again after closing it.
  for (let i = 0; i < 2; i++) {
    await goShelf("#shelf/weekly-notes.md");
    await browserExpect(preview.locator("[data-preview-markdown] h1")).toHaveText("Week of December 7");
    await page.keyboard.press("Escape");
    await browserExpect(preview).toHaveCount(0);
    await browserExpect(page).toHaveURL(/#shelf$/);
  }
  // Back from an item's address closes what it opened.
  await goShelf("#shelf/weekly-notes.md");
  await browserExpect(preview.locator("[data-preview-markdown] h1")).toBeVisible();
  await page.goBack();
  await browserExpect(page).toHaveURL(/#shelf$/);
  await browserExpect(preview).toHaveCount(0);
});

it("says so when the shelf folder cannot be read, rather than showing it empty", async () => {
  mkdirSync(join(mockConfig.workspaceDir), { recursive: true });
  writeFileSync(shelf, "not a folder");
  await goShelf();
  await browserExpect(page.getByText("The shelf folder can't be read.", { exact: false })).toBeVisible();
  await browserExpect(page.locator("[data-shelf-item]")).toHaveCount(0);
});

it("a page opens full size in the Shelf's sandboxed iframe, and reaches nothing from there", async () => {
  put("probe.html", `<!doctype html><title>Probe</title><body>running<script>
    const out = { violations: [] };
    document.addEventListener("securitypolicyviolation", (e) => out.violations.push(e.effectiveDirective));
    out.origin = self.origin;
    try { out.cookie = document.cookie; } catch { out.cookie = "threw"; }
    try { localStorage.setItem("k", "v"); out.storage = "ok"; } catch { out.storage = "threw"; }
    try { out.parent = String(parent.document.title); } catch { out.parent = "threw"; }
    Promise.allSettled([
      fetch("/api/v1/sessions", { headers: { "x-tomo-request": "1" } }),
      fetch("/api/v1/sessions", { credentials: "include", headers: { "x-tomo-request": "1" } }),
      fetch("https://example.com/"),
    ]).then((results) => setTimeout(() => {
      out.fetch = results.map((r) => r.status === "rejected" ? "blocked" : "answered " + r.value.status);
      document.body.textContent = JSON.stringify(out); document.body.dataset.done = "1";
    }, 200));
  </script></body>`);
  const served = page.waitForResponse((r) => r.url().includes("/api/v1/shelf/file?name=probe.html"));
  await goShelf("#shelf/probe.html");
  const response = await served;
  const csp = (await response.allHeaders())["content-security-policy"] ?? "";
  expect(csp).toMatch(/^sandbox allow-scripts allow-forms allow-modals;/);
  expect(csp).not.toContain("allow-same-origin");
  expect(csp).not.toContain("allow-popups");
  const frameElement = page.getByTestId("shelf-frame");
  await browserExpect(frameElement).toHaveAttribute("sandbox", "allow-scripts allow-forms allow-modals");
  const probe = async (selector: string) => {
    const frame = page.frameLocator(selector);
    await browserExpect(frame.locator("body[data-done]")).toBeAttached({ timeout: 10_000 });
    const result = JSON.parse(await frame.locator("body").textContent() ?? "{}") as { origin: string; cookie: string; storage: string; parent: string; fetch: string[]; violations: string[] };
    expect(result.origin).toBe("null");
    expect(["", "threw"]).toContain(result.cookie);
    expect(result.storage).toBe("threw");
    expect(result.parent).toBe("threw");
    expect(result.fetch).toEqual(["blocked", "blocked", "blocked"]);
    // Blocked by the page's own CSP, before anything left the frame.
    expect(result.violations.filter((d) => d === "connect-src")).toHaveLength(3);
  };
  await probe('[data-testid="shelf-frame"]');
  // The app around it is untouched and still signed in.
  await page.getByRole("button", { name: "Back to the shelf" }).click();
  await browserExpect(page.locator('[data-shelf-item="probe.html"]')).toBeVisible();
});


it("shows folders, opens one at its own address (kept across a reload), filters inside it, and comes back", async () => {
  put("top.md", "# Top note\n", 30);
  put("top.html", "<title>Top tool</title>", 40);
  put("Trip/plan.md", "# Kyoto plan\n", 10 * 86_400 + 20);
  put("Trip/fare.html", "<title>Fare calculator</title><p id=out>fare</p>", 10 * 86_400 + 10);
  put("Trip/deeper/hidden.md", "# Too deep\n", 5);
  mkdirSync(join(shelf, "Empty"));
  await goShelf();
  const folderCards = page.locator("[data-shelf-folder]");
  await browserExpect(folderCards).toHaveCount(2);
  await browserExpect(folderCards.nth(0)).toHaveAttribute("data-shelf-folder", "Trip");
  await browserExpect(folderCards.nth(0)).toHaveText("Trip2");
  await browserExpect(folderCards.nth(1)).toHaveText("Empty0");
  // Older than today, the folder's files stay in it; only the top's are listed.
  await browserExpect(page.locator("[data-shelf-item]")).toHaveCount(2);
  // A type folds the folders away and looks inside them too; its tag (or All) brings them back.
  await pickType("Apps");
  await browserExpect(folderCards).toHaveCount(0);
  await browserExpect(page.locator("[data-shelf-item]")).toHaveText([/Top tool/, /Fare calculator/]);
  await browserExpect(page.getByTestId("shelf").getByRole("button", { name: "View and filter" })).toHaveAttribute("data-filtered", "true");
  await page.getByRole("button", { name: "Show everything, not only Apps" }).click();
  await browserExpect(folderCards).toHaveCount(2);
  await browserExpect(typeTag()).toHaveCount(0);
  await page.getByRole("button", { name: "Open folder Trip" }).click();
  await browserExpect(page).toHaveURL(/#shelf\/Trip\/$/);
  await browserExpect(page.getByRole("heading", { level: 1 })).toContainText("Trip");
  const items = page.locator("[data-shelf-item]");
  await browserExpect(items).toHaveCount(2);
  await browserExpect(page.locator('[data-shelf-item="hidden.md"]')).toHaveCount(0);
  // The types work inside the folder too.
  await pickType("Docs");
  await browserExpect(items).toHaveCount(1);
  await browserExpect(page.locator('[data-shelf-item="plan.md"]')).toBeVisible();
  // A reload stays in the folder.
  await page.reload();
  await browserExpect(page).toHaveURL(/#shelf\/Trip\/$/);
  await browserExpect(items).toHaveCount(2);
  // A note opens from its path and closes back onto the folder.
  await page.getByRole("button", { name: "Open Kyoto plan" }).click();
  await browserExpect(page).toHaveURL(/#shelf\/Trip\/plan\.md$/);
  await browserExpect(page.locator("[data-file-preview] [data-preview-markdown] h1")).toHaveText("Kyoto plan");
  await page.keyboard.press("Escape");
  await browserExpect(page).toHaveURL(/#shelf\/Trip\/$/);
  // A page in the folder opens in the sandboxed frame from its path.
  const served = page.waitForResponse((r) => r.url().includes(`/api/v1/shelf/file?name=${encodeURIComponent("Trip/fare.html")}`));
  await page.getByRole("button", { name: "Open Fare calculator" }).click();
  expect((await served).status()).toBe(200);
  await browserExpect(page.frameLocator('[data-testid="shelf-frame"]').locator("#out")).toHaveText("fare");
  await page.getByRole("button", { name: "Back to the shelf" }).click();
  await browserExpect(page).toHaveURL(/#shelf\/Trip\/$/);
  // The folder's back button returns to the top.
  await page.getByRole("button", { name: "Back to the shelf" }).click();
  await browserExpect(page).toHaveURL(/#shelf$/);
  await browserExpect(folderCards).toHaveCount(2);
  // A folder that is gone says so.
  await goShelf("#shelf/Gone/");
  await browserExpect(page.getByText("There's no folder “Gone” on the shelf any more.")).toBeVisible();
});

it("on a wide screen, leaving a folder with one of its items open leaves no step of the folder behind", async () => {
  put("top.md", "# Top note\n", 30);
  put("F/a.md", "# Alpha\n", 20);
  put("F/b.md", "# Beta\n", 10);
  await page.setViewportSize({ width: 1600, height: 900 });
  await goShelf();
  await browserExpect(page.getByTestId("shelf")).toHaveAttribute("data-layout", "split");
  await page.getByRole("button", { name: "Open folder F" }).click();
  await browserExpect(page).toHaveURL(/#shelf\/F\/$/);
  await page.getByRole("button", { name: "Open Alpha" }).click();
  await browserExpect(page).toHaveURL(/#shelf\/F\/a\.md$/);
  await browserExpect(page.getByTestId("shelf-pane")).toContainText("Alpha");
  // A change of pick replaces, as at the top.
  await page.getByRole("button", { name: "Open Beta" }).click();
  await browserExpect(page).toHaveURL(/#shelf\/F\/b\.md$/);
  await page.getByRole("button", { name: "Back to the shelf" }).click();
  await browserExpect(page).toHaveURL(/#shelf$/);
  await browserExpect(page.locator('[data-shelf-folder="F"]')).toBeVisible();
  await browserExpect(page.getByTestId("shelf-pane")).toHaveCount(0);
  // Back from the top list leaves the Shelf: nothing of the folder is left in between.
  await page.goBack();
  await browserExpect(page).not.toHaveURL(/#shelf/);
  // From an item's own link (no list behind it): the same, the top list in its place.
  await goShelf("#shelf/F/a.md");
  await browserExpect(page.getByTestId("shelf-pane")).toContainText("Alpha");
  await page.getByRole("button", { name: "Back to the shelf" }).click();
  await browserExpect(page).toHaveURL(/#shelf$/);
  await page.goBack();
  await browserExpect(page).not.toHaveURL(/#shelf\/F/);
});

it("leaving a folder opened from a link, from one of its items on a wide screen, leaves no step of the folder behind", async () => {
  put("F/a.md", "# Alpha\n", 20);
  await page.setViewportSize({ width: 1600, height: 900 });
  await goShelf("#shelf/F/");
  await page.getByRole("button", { name: "Open Alpha" }).click();
  await browserExpect(page).toHaveURL(/#shelf\/F\/a\.md$/);
  // Back to the folder's own entry, which then becomes the top list.
  await page.getByRole("button", { name: "Back to the shelf" }).click();
  await browserExpect(page).toHaveURL(/#shelf$/);
  await browserExpect(page.locator('[data-shelf-folder="F"]')).toBeVisible();
  await page.goBack();
  await browserExpect(page).not.toHaveURL(/#shelf/);
});

it("says there is more when a list was cut, at the top and inside that folder only", async () => {
  mkdirSync(join(shelf, "Big"), { recursive: true });
  for (let i = 0; i < 501; i++) writeFileSync(join(shelf, "Big", `n${i}.txt`), "x");
  put("Small/one.md", "# One\n");
  const more = page.getByText("There is more on the shelf than this list shows.");
  await goShelf();
  await browserExpect(page.locator('[data-shelf-folder="Big"]')).toHaveText("Big501");
  await browserExpect(more).toBeVisible();
  await page.getByRole("button", { name: "Open folder Big" }).click();
  await browserExpect(page.getByRole("heading", { level: 1 })).toContainText("501 things");
  await browserExpect(more).toBeVisible();
  await browserExpect(page.locator("[data-shelf-item]")).toHaveCount(500);
  await page.getByRole("button", { name: "Back to the shelf" }).click();
  await page.getByRole("button", { name: "Open folder Small" }).click();
  await browserExpect(page.locator('[data-shelf-item="one.md"]')).toBeVisible();
  await browserExpect(more).toHaveCount(0);
});

it("a folder whose name needs encoding opens, keeps its place across a reload, and serves its files", async () => {
  const folder = "Trip #1 & 50%? 旅行";
  put(`${folder}/plan.md`, "# Kyoto plan\n", 10);
  await goShelf();
  await page.getByRole("button", { name: `Open folder ${folder}` }).click();
  await browserExpect(page).toHaveURL(new RegExp(`#shelf/${encodeURIComponent(folder).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/$`));
  await browserExpect(page.getByRole("heading", { level: 1 })).toContainText(folder);
  await page.reload();
  await browserExpect(page.getByRole("heading", { level: 1 })).toContainText(folder);
  const served = page.waitForResponse((r) => r.url().includes(`/api/v1/shelf/file?name=${encodeURIComponent(`${folder}/plan.md`)}`));
  await page.getByRole("button", { name: "Open Kyoto plan" }).click();
  expect((await served).status()).toBe(200);
  await browserExpect(page.locator("[data-file-preview] [data-preview-markdown] h1")).toHaveText("Kyoto plan");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Back to the shelf" }).click();
  await browserExpect(page).toHaveURL(/#shelf$/);
});

it("filters by kind and puts this week's things apart from earlier ones", async () => {
  // Dated from this week's Monday (a minute or two after it: at worst just ahead of the clock, which
  // counts as this week), so the test holds at any hour, Monday midnight too.
  const sinceMonday = (Date.now() - weekStart(Date.now())) / 1000;
  put("tool.html", "<title>Pour-over calculator</title><p>hi</p>", sinceMonday - 120);
  put("weekly-notes.md", "# Week of December 7\n", sinceMonday - 60);
  put("old-list.pdf", "%PDF-1.4\n", sinceMonday + 30 * 86_400);
  await goShelf();
  const sections = page.locator("[data-shelf-section]");
  await browserExpect(sections).toHaveCount(2);
  // On a Monday, the first minutes of the week are today's.
  await browserExpect(sections.nth(0).getByRole("heading")).toHaveText(dayStart(Date.now()) === weekStart(Date.now()) ? "Today" : "This week");
  await browserExpect(sections.nth(0).locator("[data-shelf-item]")).toHaveCount(2);
  await browserExpect(sections.nth(1).getByRole("heading")).toHaveText("Earlier");
  await browserExpect(sections.nth(1).locator('[data-shelf-item="old-list.pdf"]')).toBeVisible();
  // A type per kind present (no Slides, no Other), All first.
  const menu = await shelfMenu();
  await browserExpect(menu.locator("[data-shelf-type]")).toHaveText(["All", "Apps", "Docs", "PDF"]);
  await menu.getByRole("menuitemradio", { name: "PDF", exact: true }).click();
  await browserExpect(typeTag()).toHaveText("PDF");
  await browserExpect(page.locator("[data-shelf-item]")).toHaveCount(1);
  await browserExpect(page.locator('[data-shelf-item="old-list.pdf"]')).toBeVisible();
  await pickType("Apps");
  await browserExpect(page.locator("[data-shelf-item]")).toHaveCount(1);
  await browserExpect(sections).toHaveCount(1);
  // An address naming an item the type hides (a link, Back) brings everything back, and opens it.
  await goShelf("#shelf/weekly-notes.md");
  await browserExpect(page.locator("[data-file-preview] [data-preview-markdown] h1")).toHaveText("Week of December 7");
  await browserExpect(typeTag()).toHaveCount(0);
  await page.keyboard.press("Escape");
  await browserExpect(page.locator("[data-shelf-item]")).toHaveCount(3);
});

it("folds a batch (three or more files of one place written within ten minutes of each other) into one row that opens in place; search and a type list every file", async () => {
  for (let i = 0; i < 8; i++) put(`Pics/shot-${i}.png`, "png", 60 + i);
  put("Notes/am.md", "# Morning note\n", 4 * 3600);
  put("Notes/pm1.md", "# Afternoon one\n", 300);
  put("Notes/pm2.md", "# Afternoon two\n", 120);
  for (const [i, place] of ["X", "Y", "Z"].entries()) put(`${place}/one.md`, `# One in ${place}\n`, 30 + i);
  for (const [i, age] of [400, 1000, 1600].entries()) put(`r${i}.md`, `# Root ${i}\n`, age);
  writeFileSync(join(shelf, ".pins.json"), JSON.stringify({ v: 1, pins: ["Pics/shot-7.png"] }));
  await goShelf();
  const todaySection = page.locator('[data-shelf-section="today"]');
  const pics = todaySection.locator('[data-shelf-batch="Pics"]');
  await browserExpect(pics).toHaveText(/Pics.*7 pictures/);
  await browserExpect(todaySection.locator('[data-shelf-batch=""]')).toHaveText(/Shelf.*3 files/);
  await browserExpect(todaySection.locator("[data-shelf-batch]")).toHaveCount(2);
  await browserExpect(todaySection.locator('[data-shelf-path^="Pics/"]')).toHaveCount(0);
  // Hours apart in one folder, or one in each of three: no batch.
  for (const path of ["Notes/am.md", "Notes/pm1.md", "Notes/pm2.md", "X/one.md", "Y/one.md", "Z/one.md"]) await browserExpect(todaySection.locator(`[data-shelf-path="${path}"]`)).toHaveCount(1);
  await browserExpect(page.locator('[data-shelf-section="pinned"] [data-shelf-item]')).toHaveCount(1);
  // Opens in place: the address stays, its files show under it; again, they go.
  await browserExpect(pics).toHaveAttribute("aria-expanded", "false");
  await pics.click();
  await browserExpect(pics).toHaveAttribute("aria-expanded", "true");
  await browserExpect(todaySection.locator('[data-shelf-path^="Pics/"]')).toHaveCount(7);
  await browserExpect(page).toHaveURL(/#shelf$/);
  await pics.click();
  await browserExpect(todaySection.locator('[data-shelf-path^="Pics/"]')).toHaveCount(0);
  // A type, and a search: every file, no batch.
  await pickType("Images");
  await browserExpect(page.locator("[data-shelf-batch]")).toHaveCount(0);
  await browserExpect(page.locator('[data-shelf-path^="Pics/"]')).toHaveCount(8);
  await pickType("All");
  await page.locator("[data-shelf-search-open]").click();
  await page.getByRole("searchbox").fill("shot");
  await browserExpect(page.locator('[data-shelf-section="results"] [data-shelf-item]')).toHaveCount(8);
  await browserExpect(page.locator("[data-shelf-batch]")).toHaveCount(0);
});

it("puts what changed today first, a folder's too, under folder tags that wrap; a grid is remembered; Name sorts", async () => {
  // Today's are dated within the time since midnight, so the test holds at any hour.
  const sinceMidnight = (Date.now() - dayStart(Date.now())) / 1000;
  put("today.md", "# Today note\n", sinceMidnight / 4);
  put("Trip/route.md", "# Route\n", sinceMidnight / 2);
  put("Trip/old.md", "# Old route\n", sinceMidnight + 3 * 86_400);
  put("older.md", "# Older note\n", sinceMidnight + 40 * 86_400);
  await goShelf();
  const sections = page.locator("[data-shelf-section]");
  await browserExpect(sections).toHaveCount(3);
  await browserExpect(sections.nth(0)).toHaveAttribute("data-shelf-section", "folders");
  await browserExpect(sections.nth(1).getByRole("heading")).toHaveText("Today");
  await browserExpect(sections.nth(1).locator("[data-shelf-item]")).toHaveText([/Today note/, /Route.*Trip/]);
  await browserExpect(sections.nth(2).getByRole("heading")).toHaveText("Earlier");
  await browserExpect(sections.nth(2).locator("[data-shelf-item]")).toHaveText([/Older note/]);
  await browserExpect(page.locator('[data-shelf-item="old.md"]')).toHaveCount(0);
  // A folder's file opened from Today closes back onto the top list, not into its folder.
  await page.getByRole("button", { name: "Open Route" }).click();
  await browserExpect(page).toHaveURL(/#shelf\/Trip\/route\.md$/);
  await browserExpect(page.locator("[data-file-preview] [data-preview-markdown] h1")).toHaveText("Route");
  await browserExpect(page.locator("#shelf h1")).toHaveText("Shelf");
  await page.keyboard.press("Escape");
  await browserExpect(page).toHaveURL(/#shelf$/);
  await browserExpect(page.locator("[data-file-preview]")).toHaveCount(0);
  // Name: one list of what Recent shows (a folder's file from today too), in another order.
  await (await shelfMenu()).getByRole("menuitemradio", { name: "Name" }).click();
  await browserExpect(sections).toHaveCount(2);
  await browserExpect(page.locator("[data-shelf-item]")).toHaveText([/Older note/, /Route.*Trip/, /Today note/]);
  await browserExpect(page.getByRole("region", { name: "By name" })).toBeVisible();
  await (await shelfMenu()).getByRole("menuitemradio", { name: "Recent" }).click();
  // The grid, kept across a reload.
  await (await shelfMenu()).getByRole("menuitemradio", { name: "Grid" }).click();
  await browserExpect(page.getByTestId("shelf")).toHaveAttribute("data-view", "grid");
  await page.reload();
  await browserExpect(page.getByTestId("shelf")).toHaveAttribute("data-view", "grid");
  await (await shelfMenu()).getByRole("menuitemradio", { name: "List" }).click();
  await browserExpect(page.getByTestId("shelf")).toHaveAttribute("data-view", "list");
  // Many folders on a phone: every tag shows, wrapped onto more lines, nothing scrolls sideways.
  for (let i = 0; i < 14; i++) put(`Folder with a longer name ${i}/a.md`, "# A\n", sinceMidnight + 86_400 * (i + 2));
  await page.setViewportSize({ width: 390, height: 844 });
  await refreshShelf();
  const tags = page.locator("[data-shelf-folder]");
  await browserExpect(tags).toHaveCount(15);
  const boxes = await tags.evaluateAll((els) => els.map((el) => el.getBoundingClientRect()).map((r) => ({ left: r.left, right: r.right, top: r.top })));
  expect(new Set(boxes.map((b) => b.top)).size).toBeGreaterThan(3);
  for (const box of boxes) expect(box.left >= 0 && box.right <= 390).toBe(true);
  expect(await page.locator('[data-shelf-section="folders"] ul').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
});

it("on a wide screen, a folder's file opened from the top list keeps the top list under it, whatever is picked after", async () => {
  const sinceMidnight = (Date.now() - dayStart(Date.now())) / 1000;
  put("today.md", "# Today note\n", sinceMidnight / 4);
  put("Trip/route.md", "# Route\n", sinceMidnight / 2);
  put("older.html", "<title>Older app</title>", sinceMidnight + 40 * 86_400);
  await page.setViewportSize({ width: 1600, height: 900 });
  await goShelf();
  await page.getByRole("button", { name: "Open Route" }).click();
  await browserExpect(page).toHaveURL(/#shelf\/Trip\/route\.md$/);
  const title = page.getByRole("region", { name: "Shelf" }).getByRole("heading", { level: 1 });
  const pane = page.getByTestId("shelf-pane");
  await browserExpect(pane.locator("[data-preview-markdown] h1")).toHaveText("Route");
  await browserExpect(title).toHaveText("Shelf");
  // A type the file is not: the top list, narrowed, never the file's folder; the file stays beside it.
  await pickType("Apps");
  await browserExpect(typeTag()).toHaveText("Apps");
  await browserExpect(page.getByRole("button", { name: "View and filter, showing only Apps" })).toBeVisible();
  await browserExpect(page.locator("[data-shelf-item]")).toHaveText([/Older app/]);
  await browserExpect(title).toHaveText("Shelf");
  await browserExpect(page.locator("[data-shelf-back]")).toHaveCount(0);
  await browserExpect(pane.locator("[data-preview-markdown] h1")).toHaveText("Route");
  // Another order, then the type cleared: still the top list.
  await (await shelfMenu()).getByRole("menuitemradio", { name: "Size" }).click();
  await browserExpect(title).toHaveText("Shelf");
  await typeTag().click();
  await browserExpect(typeTag()).toHaveCount(0);
  await browserExpect(title).toHaveText("Shelf");
  await browserExpect(page.locator('[data-shelf-item="today.md"]')).toBeVisible();
  await browserExpect(page.getByRole("button", { name: "Open Route" })).toHaveAttribute("aria-current", "true");
});

it("the menu works from the keyboard, keeps the order across a reload, and a stored choice that is not one falls back", async () => {
  put("b.md", "# Bravo\n", 10);
  put("a.md", "# Alpha\n", 20);
  await page.evaluate(() => { localStorage.setItem("tomo.shelf.view", "tiles"); localStorage.setItem("tomo.shelf.sort", "{bad"); });
  await goShelf();
  const items = page.locator("[data-shelf-item]");
  await browserExpect(items).toHaveText([/Bravo/, /Alpha/]);
  await browserExpect(page.getByTestId("shelf")).toHaveAttribute("data-view", "list");
  const button = page.getByTestId("shelf").getByRole("button", { name: "View and filter" });
  const menu = page.getByRole("menu");
  await button.focus();
  await page.keyboard.press("Enter");
  await browserExpect(menu.getByRole("menuitemradio", { name: "List" })).toBeFocused();
  // Radix moves focus a task after the key: each step is awaited.
  for (const next of ["Grid", "Recent", "Name"]) {
    await page.keyboard.press("ArrowDown");
    await browserExpect(menu.getByRole("menuitemradio", { name: next })).toBeFocused();
  }
  await page.keyboard.press("Enter");
  await browserExpect(menu).toHaveCount(0);
  await browserExpect(items).toHaveText([/Alpha/, /Bravo/]);
  await browserExpect(button).toBeFocused();
  await page.keyboard.press("Enter");
  await browserExpect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await browserExpect(menu).toHaveCount(0);
  await browserExpect(button).toBeFocused();
  await page.reload();
  await browserExpect(items).toHaveText([/Alpha/, /Bravo/]);
});

it("searches names across folders, every word, best first with the matches marked; a type narrows; / opens it, Escape clears then closes", async () => {
  put("kyoto-map.png", "png", 30);
  put("Trip/Kyoto plan.md", "# Kyoto plan\n", 40 * 86_400);
  // Apart (more than ten minutes), so no batch folds them.
  put("notes.md", "# Reading notes\n", 1200);
  put("kyoto-receipt.md", "# Receipt\n", 2400);
  put("Kyoto/hotel.html", "<title>Hotel booking</title>", 60 * 86_400);
  await goShelf();
  await browserExpect(page.locator("[data-shelf-item]").first()).toBeVisible();
  // A type picked before the search carries in, and comes back when it closes.
  await pickType("Docs");
  await browserExpect(typeTag()).toHaveText("Docs");
  // Not while a menu is open.
  await shelfMenu();
  await page.keyboard.press("/");
  await browserExpect(page.getByRole("searchbox")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await browserExpect(page.getByRole("menu")).toHaveCount(0);
  await page.keyboard.press("/");
  const field = page.getByRole("searchbox", { name: "Search the shelf" });
  await browserExpect(field).toBeFocused();
  await field.fill("KYOTO");
  const results = page.locator('[data-shelf-section="results"] [data-shelf-item]');
  const types = page.getByRole("group", { name: "Type" }).getByRole("button");
  await browserExpect(types).toHaveText(["All", "Apps", "Docs", "Images"]);
  await browserExpect(page.getByRole("button", { name: "Docs", exact: true })).toHaveAttribute("aria-pressed", "true");
  await browserExpect(results).toHaveText([/^Kyoto plan.*Trip/, /^Receipt/]);
  await page.getByRole("button", { name: "All", exact: true }).click();
  // Titles that start with it, newest first; one found by its file name (shown, marked); one by its folder's name.
  await browserExpect(results).toHaveText([/^kyoto-map\.png/, /^Kyoto plan.*Trip/, /^Receipt.*kyoto-receipt\.md/, /^Hotel booking.*Kyoto/]);
  await browserExpect(page.getByRole("status").filter({ hasText: "4 results" })).toHaveCount(1);
  await browserExpect(page.locator('[data-shelf-item="Kyoto plan.md"] [data-shelf-mark]')).toHaveText(["Kyoto"]);
  await browserExpect(page.locator('[data-shelf-item="kyoto-receipt.md"] [data-shelf-file-name] [data-shelf-mark]')).toHaveText(["kyoto"]);
  await browserExpect(page.locator('[data-shelf-item="hotel.html"] [data-shelf-mark]')).toHaveCount(0);
  // No folder tags while searching: each result names its folder.
  await browserExpect(page.locator("[data-shelf-folder]")).toHaveCount(0);
  // Every word, each marked.
  await field.fill("plan kyoto");
  await browserExpect(results).toHaveText([/^Kyoto plan/]);
  await browserExpect(page.locator('[data-shelf-item="Kyoto plan.md"] [data-shelf-mark]')).toHaveText(["Kyoto", "plan"]);
  await browserExpect(page.getByRole("status").filter({ hasText: "1 result" })).toHaveCount(1);
  await field.fill("KYOTO");
  await page.getByRole("button", { name: "Images", exact: true }).click();
  await browserExpect(results).toHaveText([/^kyoto-map\.png/]);
  await page.getByRole("button", { name: "Docs", exact: true }).click();
  // A result in a folder opens over the results, and closing comes back to them.
  await page.getByRole("button", { name: "Open Kyoto plan" }).click();
  await browserExpect(page).toHaveURL(/#shelf\/Trip\/Kyoto%20plan\.md$/);
  await browserExpect(page.locator("[data-file-preview] [data-preview-markdown] h1")).toHaveText("Kyoto plan");
  await page.keyboard.press("Escape");
  await browserExpect(page).toHaveURL(/#shelf$/);
  await browserExpect(field).toHaveValue("KYOTO");
  await browserExpect(results).toHaveCount(2);
  await page.getByRole("button", { name: "All", exact: true }).click();
  await browserExpect(results).toHaveCount(4);
  await field.fill("nowhere");
  await browserExpect(page.locator("[data-shelf-no-results]")).toHaveText("Nothing named “nowhere”.");
  // Escape while an input method is composing belongs to it: the words stay.
  await field.evaluate((el) => { el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true })); });
  await field.evaluate((el) => { el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", keyCode: 229, bubbles: true })); });
  await browserExpect(field).toHaveValue("nowhere");
  await field.press("Escape");
  await browserExpect(field).toHaveValue("");
  await field.press("Escape");
  await browserExpect(field).toHaveCount(0);
  await browserExpect(page.getByRole("button", { name: "Search the shelf" })).toBeFocused();
  await browserExpect(typeTag()).toHaveText("Docs");
  await typeTag().click();
  await browserExpect(page.locator("[data-shelf-folder]")).toHaveCount(2);
});

it("on a wide screen, typing on after opening a result keeps the results beside it, never the result's folder", async () => {
  put("Trip/Kyoto plan.md", "# Kyoto plan\n", 40 * 86_400);
  put("kyoto-map.png", "png", 30);
  await page.setViewportSize({ width: 1600, height: 900 });
  await goShelf();
  await page.getByRole("button", { name: "Search the shelf" }).click();
  const field = page.getByRole("searchbox", { name: "Search the shelf" });
  await field.fill("kyoto");
  await page.getByRole("button", { name: "Open Kyoto plan" }).click();
  await browserExpect(page).toHaveURL(/#shelf\/Trip\/Kyoto%20plan\.md$/);
  await browserExpect(page.getByTestId("shelf-pane").locator("[data-preview-markdown] h1")).toHaveText("Kyoto plan");
  await field.fill("kyoto map");
  await browserExpect(page.locator('[data-shelf-section="results"] [data-shelf-item]')).toHaveText([/^kyoto-map\.png/]);
  await browserExpect(field).toBeVisible();
  await browserExpect(page.locator("[data-shelf-back]")).toHaveCount(0);
  await field.fill("");
  await browserExpect(page.locator("[data-shelf-back]")).toHaveCount(0);
  await browserExpect(page.locator('[data-shelf-item="kyoto-map.png"]')).toBeVisible();
  await browserExpect(page.getByTestId("shelf-pane").locator("[data-preview-markdown] h1")).toHaveText("Kyoto plan");
});

it("an item's menu downloads, copies its link and deletes it (asked first) with an Undo that puts it back; a right click or Delete asks too", async () => {
  put("weekly-notes.md", "# Week of December 7\n", 60);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
  await goShelf();
  const row = page.locator('[data-shelf-item="weekly-notes.md"]');
  const menu = page.getByRole("menu");
  const more = page.getByRole("button", { name: "More for Week of December 7" });
  const toast = page.locator("[data-shelf-toast]");
  await row.hover();
  await more.click();
  await menu.getByRole("menuitem", { name: "Copy link" }).click();
  await browserExpect(toast).toHaveText("Link copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`${base}/#shelf/weekly-notes.md`);
  await browserExpect(menu).toHaveCount(0);
  await more.click();
  const download = page.waitForEvent("download");
  await menu.getByRole("menuitem", { name: "Download" }).click();
  expect((await download).suggestedFilename()).toBe("weekly-notes.md");
  // A right click opens the same menu; Delete asks first, and Cancel keeps the file.
  await browserExpect(menu).toHaveCount(0);
  await row.click({ button: "right" });
  await menu.getByRole("menuitem", { name: "Delete…" }).click();
  const dialog = page.locator("[data-shelf-delete-dialog]");
  await browserExpect(dialog).toContainText("Delete “Week of December 7”?");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await browserExpect(dialog).toHaveCount(0);
  expect(existsSync(join(shelf, "weekly-notes.md"))).toBe(true);
  // The Delete key on a row asks too; then it is gone, from the list and the disk, until Undo.
  await page.getByRole("button", { name: "Open Week of December 7" }).focus();
  await page.keyboard.press("Delete");
  await dialog.getByRole("button", { name: "Delete", exact: true }).click();
  await browserExpect(row).toHaveCount(0);
  expect(existsSync(join(shelf, "weekly-notes.md"))).toBe(false);
  await browserExpect(toast).toContainText("Deleted “Week of December 7”");
  await toast.getByRole("button", { name: "Undo" }).click();
  await browserExpect(row).toHaveCount(1);
  expect(readFileSync(join(shelf, "weekly-notes.md"), "utf8")).toBe("# Week of December 7\n");
  // Changed on disk since the list was read: not deleted, and the dialog says why.
  put("weekly-notes.md", "# Week of December 14\n");
  await browserExpect(menu).toHaveCount(0);
  await row.click({ button: "right" });
  await menu.getByRole("menuitem", { name: "Delete…" }).click();
  await dialog.getByRole("button", { name: "Delete", exact: true }).click();
  await browserExpect(dialog).toContainText("It changed after this list was read.");
  expect(readFileSync(join(shelf, "weekly-notes.md"), "utf8")).toBe("# Week of December 14\n");
  await dialog.getByRole("button", { name: "Cancel" }).click();
});

it("after a delete focus goes to the next row; ⌘Z undoes; a notice held by the pointer or focus stays, and the next one is not held", async () => {
  put("a.md", "# Alpha\n", 10);
  put("b.md", "# Bravo\n", 20);
  await goShelf();
  const dialog = page.locator("[data-shelf-delete-dialog]");
  const toast = page.locator("[data-shelf-toast]");
  await page.getByRole("button", { name: "Open Alpha" }).focus();
  await page.keyboard.press("Delete");
  await dialog.getByRole("button", { name: "Delete", exact: true }).click();
  await browserExpect(page.locator('[data-shelf-item="a.md"]')).toHaveCount(0);
  await browserExpect(page.getByRole("button", { name: "Open Bravo" })).toBeFocused();
  await page.keyboard.press("ControlOrMeta+z");
  await browserExpect(page.locator('[data-shelf-item="a.md"]')).toHaveCount(1);
  await browserExpect(toast).toHaveText("Put back “Alpha”");
  // Undo pressed with the pointer on the notice: the notice that follows still goes by itself.
  await page.getByRole("button", { name: "Open Alpha" }).focus();
  await page.keyboard.press("Delete");
  await dialog.getByRole("button", { name: "Delete", exact: true }).click();
  await toast.getByRole("button", { name: "Undo" }).click();
  await browserExpect(toast).toHaveText("Put back “Alpha”");
  await page.mouse.move(0, 0);
  await browserExpect(toast).toHaveCount(0, { timeout: 9000 });
  // Focus on the notice holds it.
  await page.getByRole("button", { name: "Open Alpha" }).focus();
  await page.keyboard.press("Delete");
  await dialog.getByRole("button", { name: "Delete", exact: true }).click();
  await browserExpect(page.getByRole("button", { name: "Open Bravo" })).toBeFocused();
  await toast.getByRole("button", { name: "Undo" }).focus();
  await page.mouse.move(0, 0);
  await page.waitForTimeout(7000);
  await browserExpect(toast).toContainText("Deleted “Alpha”");
  await page.keyboard.press("Enter");
  await browserExpect(page.locator('[data-shelf-item="a.md"]')).toHaveCount(1);
});

it("an Undo that fails stays, one per file, with Try again, past its time and other notices, until it works or is dismissed", async () => {
  put("a.md", "# Alpha\n", 10);
  put("b.md", "# Bravo\n", 1200);
  put("c.md", "# Charlie\n", 2400);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
  await goShelf();
  const toast = page.locator("[data-shelf-toast]");
  const stuck = page.locator("[data-shelf-toast-stuck]");
  const deleteRow = async (title: string) => {
    await page.getByRole("button", { name: `Open ${title}` }).focus();
    await page.keyboard.press("Delete");
    await page.locator("[data-shelf-delete-dialog]").getByRole("button", { name: "Delete", exact: true }).click();
    await browserExpect(page.getByRole("button", { name: `Open ${title}` })).toHaveCount(0);
  };
  await page.route("**/api/v1/shelf/restore", (route) => route.abort());
  // Two files whose Undo fails one after the other: two notices, neither replacing the other.
  await deleteRow("Alpha");
  await toast.getByRole("button", { name: "Undo" }).click();
  await browserExpect(stuck).toHaveCount(1);
  await deleteRow("Bravo");
  await toast.getByRole("button", { name: "Undo" }).click();
  await browserExpect(stuck).toHaveCount(2);
  await browserExpect(stuck.first()).toContainText("Couldn't put back “a.md”. It's still in the shelf's trash");
  // Another notice comes and goes beside them; the time passes; they stay.
  await page.locator('[data-shelf-item="c.md"]').click({ button: "right" });
  await page.getByRole("menu").getByRole("menuitem", { name: "Copy link" }).click();
  await browserExpect(toast).toHaveText("Link copied");
  await page.mouse.move(0, 0);
  await browserExpect(toast).toHaveCount(0, { timeout: 9000 });
  await browserExpect(stuck).toHaveCount(2);
  await page.unroute("**/api/v1/shelf/restore");
  await stuck.first().getByRole("button", { name: "Try again" }).click();
  await browserExpect(page.locator('[data-shelf-item="a.md"]')).toHaveCount(1);
  await browserExpect(toast).toHaveText("Put back “Alpha”");
  expect(readFileSync(join(shelf, "a.md"), "utf8")).toBe("# Alpha\n");
  // Bravo's is still there, with its own Try again; dismissed by hand.
  await browserExpect(stuck).toHaveCount(1);
  await stuck.getByRole("button", { name: "Dismiss" }).click();
  await browserExpect(stuck).toHaveCount(0);
});

it("a delete the server quarantined says where it is kept, and the notice stays until dismissed", async () => {
  put("a.md", "# Alpha\n", 10);
  await goShelf();
  await page.route("**/api/v1/shelf/file", (route) => route.fulfill({ status: 409, contentType: "application/json",
    body: JSON.stringify({ error: "shelf_file_quarantined", trashId: "1700000000000-0123456789abcdef.suspect", trashPath: "shelf/.trash/1700000000000-0123456789abcdef.suspect" }) }));
  await page.getByRole("button", { name: "Open Alpha" }).focus();
  await page.keyboard.press("Delete");
  await page.locator("[data-shelf-delete-dialog]").getByRole("button", { name: "Delete", exact: true }).click();
  await browserExpect(page.locator("[data-shelf-delete-dialog]")).toHaveCount(0);
  const stuck = page.locator("[data-shelf-toast-stuck]");
  await browserExpect(stuck).toContainText("shelf/.trash/1700000000000-0123456789abcdef.suspect");
  await browserExpect(stuck.getByRole("button", { name: "Try again" })).toHaveCount(0);
  await page.waitForTimeout(7000);
  await browserExpect(stuck).toHaveCount(1);
  await stuck.getByRole("button", { name: "Dismiss" }).click();
  await browserExpect(stuck).toHaveCount(0);
});

it("a delete that moved the file but could not mark it safe to undo offers no Undo, only a notice of where it is", async () => {
  put("a.md", "# Alpha\n", 10);
  await goShelf();
  await page.route("**/api/v1/shelf/file", (route) => route.fulfill({ status: 409, contentType: "application/json",
    body: JSON.stringify({ error: "shelf_file_quarantined", trashId: "1700000000000-0123456789abcdef", trashPath: "shelf/.trash/1700000000000-0123456789abcdef", reason: "unverified" }) }));
  await page.getByRole("button", { name: "Open Alpha" }).focus();
  await page.keyboard.press("Delete");
  await page.locator("[data-shelf-delete-dialog]").getByRole("button", { name: "Delete", exact: true }).click();
  const stuck = page.locator("[data-shelf-toast-stuck]");
  await browserExpect(stuck).toContainText("can't be put back from here");
  await browserExpect(stuck).toContainText("shelf/.trash/1700000000000-0123456789abcdef");
  await browserExpect(page.getByRole("button", { name: "Undo" })).toHaveCount(0);
  await browserExpect(stuck.getByRole("button", { name: "Try again" })).toHaveCount(0);
});

it("a delete that fails for the network can be tried again; the dialog opens again without the old error; Cancel leads on a phone", async () => {
  put("a.md", "# Alpha\n", 10);
  await page.setViewportSize({ width: 390, height: 844 });
  await goShelf();
  const dialog = page.locator("[data-shelf-delete-dialog]");
  const confirm = dialog.getByRole("button", { name: "Delete", exact: true });
  await page.route("**/api/v1/shelf/file", (route) => route.abort());
  await page.locator('[data-shelf-item="a.md"]').click({ button: "right" });
  await page.getByRole("menu").getByRole("menuitem", { name: "Delete…" }).click();
  const [cancelBox, deleteBox] = [await dialog.getByRole("button", { name: "Cancel" }).boundingBox(), await confirm.boundingBox()];
  expect(cancelBox!.y).toBeLessThan(deleteBox!.y);
  await confirm.click();
  await browserExpect(dialog).toContainText("Couldn't delete it.");
  await browserExpect(confirm).toBeEnabled();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await browserExpect(dialog).toHaveCount(0);
  await page.unroute("**/api/v1/shelf/file");
  await page.locator('[data-shelf-item="a.md"]').click({ button: "right" });
  await page.getByRole("menu").getByRole("menuitem", { name: "Delete…" }).click();
  await browserExpect(dialog).not.toContainText("Couldn't delete it.");
  await confirm.click();
  await browserExpect(page.locator('[data-shelf-item="a.md"]')).toHaveCount(0);
});

it("a right click or a long press inside an item's open note is the note's, never the item's menu; Copy link works without the Clipboard API", async () => {
  put("weekly-notes.md", "# Week of December 7\n\nSome words to select.\n", 60);
  await page.setViewportSize({ width: 390, height: 844 });
  await goShelf();
  await page.getByRole("button", { name: "Open Week of December 7" }).click();
  const note = page.locator("[data-file-preview] [data-preview-markdown] p");
  await browserExpect(note).toHaveText("Some words to select.");
  await note.click({ button: "right" });
  const at = (await note.boundingBox())!;
  const touch = { pointerType: "touch", bubbles: true, clientX: at.x + 10, clientY: at.y + 5 };
  await note.dispatchEvent("pointerdown", touch);
  await page.waitForTimeout(700);
  await note.dispatchEvent("pointerup", touch);
  await browserExpect(page.getByRole("menu")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await browserExpect(page.locator("[data-file-preview]")).toHaveCount(0);
  await page.evaluate(() => { Object.defineProperty(navigator, "clipboard", { value: { writeText: () => Promise.reject(new Error("refused")) } }); });
  await page.locator('[data-shelf-item="weekly-notes.md"]').click({ button: "right" });
  await page.getByRole("menu").getByRole("menuitem", { name: "Copy link" }).click();
  await browserExpect(page.locator("[data-shelf-toast]")).toHaveText("Link copied");
});

it("a finger held on an item opens its menu, and the tap that ends the hold opens nothing", async () => {
  put("trip/plan.md", "# Kyoto plan\n", 120);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
  await goShelf();
  const menu = page.getByRole("menu");
  const plan = page.locator('[data-shelf-path="trip/plan.md"]');
  const at = (await plan.boundingBox())!;
  const touch = { pointerType: "touch", bubbles: true, clientX: at.x + 40, clientY: at.y + at.height / 2 };
  await plan.dispatchEvent("pointerdown", touch);
  await browserExpect(menu.getByRole("menuitem", { name: "Copy link" })).toBeVisible();
  await plan.dispatchEvent("pointerup", touch);
  await plan.getByRole("button", { name: "Open Kyoto plan" }).dispatchEvent("click");
  await menu.getByRole("menuitem", { name: "Copy link" }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`${base}/#shelf/trip/plan.md`);
  await browserExpect(page).toHaveURL(/#shelf$/);
});

it("pins a file and a folder to the top from their menus, kept by the server across a reload, and unpins", async () => {
  put("old-notes.md", "# Old notes\n", 10 * 86_400);
  put("fresh.md", "# Fresh\n", 60);
  put("Trip/plan.md", "# Kyoto plan\n", 12 * 86_400);
  put("Alpha/a.md", "# A\n", 5 * 86_400);
  await goShelf();
  const menu = page.getByRole("menu");
  const pinnedSection = page.locator('[data-shelf-section="pinned"]');
  const tags = page.locator("[data-shelf-folder]");
  await browserExpect(tags).toHaveText([/Alpha/, /Trip/]);
  await browserExpect(pinnedSection).toHaveCount(0);
  // A file from Earlier goes to Pinned, above Today, and leaves Earlier.
  await page.locator('[data-shelf-item="old-notes.md"]').click({ button: "right" });
  await menu.getByRole("menuitem", { name: "Pin to top" }).click();
  await browserExpect(pinnedSection.locator("[data-shelf-item]")).toHaveText([/Old notes/]);
  await browserExpect(pinnedSection).toHaveCount(1);
  const order = await page.locator("[data-shelf-section]").evaluateAll((all) => all.map((el) => el.getAttribute("data-shelf-section")));
  expect(order.slice(0, 3)).toEqual(["folders", "pinned", "today"]);
  await browserExpect(page.locator('[data-shelf-section="earlier"] [data-shelf-item="old-notes.md"]')).toHaveCount(0);
  // A folder's file pinned from inside it shows at the top too.
  await page.locator('[data-shelf-folder="Trip"]').click();
  await page.locator('[data-shelf-item="plan.md"]').click({ button: "right" });
  await menu.getByRole("menuitem", { name: "Pin to top" }).click();
  await browserExpect(page.locator('[data-shelf-section="pinned"] [data-shelf-item="plan.md"]')).toHaveCount(1);
  await page.locator("[data-shelf-back]").click();
  await browserExpect(pinnedSection.locator("[data-shelf-item]")).toHaveText([/Kyoto plan/, /Old notes/]);
  // A folder, from its tag's menu: it leads the tags, with a pin for its icon.
  await browserExpect(menu).toHaveCount(0);
  await page.locator('[data-shelf-folder="Trip"]').click({ button: "right" });
  await menu.getByRole("menuitem", { name: "Pin to top" }).click();
  await browserExpect(tags).toHaveText([/Trip/, /Alpha/]);
  await browserExpect(page.getByRole("button", { name: "Open folder Trip, 1 file, pinned" })).toBeVisible();
  expect(JSON.parse(readFileSync(join(shelf, ".pins.json"), "utf8"))).toEqual({ v: 1, pins: ["Trip/", "Trip/plan.md", "old-notes.md"] });
  // Kept by the server.
  await page.reload();
  await browserExpect(pinnedSection.locator("[data-shelf-item]")).toHaveText([/Kyoto plan/, /Old notes/]);
  await browserExpect(tags).toHaveText([/Trip/, /Alpha/]);
  // Unpin: back in its place.
  await page.locator('[data-shelf-item="old-notes.md"]').click({ button: "right" });
  await menu.getByRole("menuitem", { name: "Unpin" }).click();
  await browserExpect(pinnedSection.locator("[data-shelf-item]")).toHaveText([/Kyoto plan/]);
  await browserExpect(page.locator('[data-shelf-section="earlier"] [data-shelf-item="old-notes.md"]')).toHaveCount(1);
});

it("pins from the keyboard: focus stays on the row and the tag as they move; Shift+F10 opens a tag's menu", async () => {
  put("a.md", "# Alpha\n", 10);
  put("b.md", "# Bravo\n", 20 * 86_400);
  put("Trip/plan.md", "# Plan\n", 40 * 86_400);
  put("Alpha/notes.md", "# Notes\n", 50);
  await goShelf();
  const menu = page.getByRole("menu");
  const more = page.getByRole("button", { name: "More for Bravo" });
  await more.focus();
  await page.keyboard.press("Enter");
  await browserExpect(menu).toBeVisible();
  // Ask about this, Download, Copy link, Pin to top.
  for (const next of ["Download", "Copy link", "Pin to top"]) {
    await page.keyboard.press("ArrowDown");
    await browserExpect(menu.getByRole("menuitem", { name: next })).toBeFocused();
  }
  await page.keyboard.press("Enter");
  await browserExpect(page.locator('[data-shelf-section="pinned"] [data-shelf-item="b.md"]')).toHaveCount(1);
  await browserExpect(more).toBeFocused();
  const trip = page.locator('[data-shelf-folder="Trip"]');
  await trip.focus();
  await page.keyboard.press("Shift+F10");
  await browserExpect(menu.getByRole("menuitem", { name: "Pin to top" })).toBeFocused();
  await page.keyboard.press("Enter");
  await browserExpect(page.locator("[data-shelf-folder]")).toHaveText([/Trip/, /Alpha/]);
  await browserExpect(trip).toBeFocused();
  // Escape from the tag's menu gives focus back to the tag too: one opened afresh, not the last caught on its way out.
  await browserExpect(menu).toHaveCount(0);
  await page.keyboard.press("Shift+F10");
  await browserExpect(menu.getByRole("menuitem", { name: "Unpin" })).toBeFocused();
  await page.keyboard.press("Escape");
  await browserExpect(menu).toHaveCount(0);
  await browserExpect(trip).toBeFocused();
});

it("Ask about this opens the owner's conversation beside the Shelf: a strip over its composer, the agent told where it is, a card that opens it again", async () => {
  put("Trip/plan.md", "# Kyoto plan\n", 60);
  const seen: string[] = [];
  mockSdk.responseFn = (text) => { seen.push(text); return "It is missing day 3."; };
  await page.setViewportSize({ width: 1600, height: 900 });
  await goShelf("#shelf/Trip/");
  const panel = page.getByRole("main", { name: "Conversation" });
  await browserExpect(panel).toBeHidden();
  await page.locator('[data-shelf-item="plan.md"]').click({ button: "right" });
  await page.getByRole("menu").getByRole("menuitem", { name: "Ask about this" }).click();
  // The Shelf stays; the conversation opens beside it, remembered as open.
  await browserExpect(panel).toBeVisible();
  await browserExpect(page).toHaveURL(/#shelf\/Trip\/$/);
  // Once it has slid in, the Shelf is too narrow to split: its list alone (a row's menu opened before then goes with the old layout).
  await browserExpect(page.getByTestId("shelf")).toHaveAttribute("data-layout", "list");
  expect(await page.evaluate(() => localStorage.getItem("tomo-shelf-chat-open"))).toBe("1");
  const strip = panel.getByRole("group", { name: "Asking about a Shelf file" });
  await browserExpect(strip).toContainText("Kyoto plan");
  const input = panel.getByRole("textbox", { name: "Message Tomo" });
  await browserExpect(input).toBeFocused();
  // Escape lets it go; asked again (the conversation already open), it is back.
  await input.press("Escape");
  await browserExpect(strip).toHaveCount(0);
  await page.locator('[data-shelf-item="plan.md"]').click({ button: "right" });
  await page.getByRole("menu").getByRole("menuitem", { name: "Ask about this" }).click();
  await browserExpect(strip).toContainText("Kyoto plan");
  await browserExpect(input).toBeFocused();
  await input.fill("What's missing?");
  await input.press("Enter");
  await browserExpect(strip).toHaveCount(0);
  await browserExpect(panel.locator("article.message.assistant").filter({ hasText: "It is missing day 3." })).toBeVisible();
  expect(seen.join("\n")).toContain(`[Asking about a Shelf file: "Kyoto plan" (shelf:Trip/plan.md) at ${join(realpathSync(shelf), "Trip", "plan.md")}. Open it if you need its contents.] What's missing?`);
  await browserExpect(page).toHaveURL(/#shelf\/Trip\/$/);
  // The owner's bubble: the card, then the question, never the marker; the card opens the file on the Shelf.
  const bubble = panel.locator("article.message.user").filter({ hasText: "What's missing?" }).last();
  await browserExpect(bubble).not.toContainText("Asking about");
  await bubble.getByRole("link", { name: "Open Kyoto plan on the Shelf" }).click();
  await browserExpect(page).toHaveURL(/#shelf\/Trip\/plan\.md$/);
  // The conversation still beside it, the file takes the Shelf's place.
  await browserExpect(page.getByTestId("shelf")).toHaveAttribute("data-layout", "item");
  await browserExpect(page.getByTestId("shelf-pane").locator("[data-preview-markdown] h1")).toHaveText("Kyoto plan");
});

it("on a phone, Ask about this opens the conversation's drawer over the Shelf, the file in its composer", async () => {
  put("Trip/plan.md", "# Kyoto plan\n", 60);
  await page.setViewportSize({ width: 390, height: 844 });
  await goShelf("#shelf/Trip/");
  const panel = page.getByRole("dialog", { name: "Conversation" });
  await browserExpect(panel).toBeHidden();
  await page.locator('[data-shelf-item="plan.md"]').click({ button: "right" });
  await page.getByRole("menu").getByRole("menuitem", { name: "Ask about this" }).click();
  await browserExpect(panel).toBeVisible();
  await browserExpect(page).toHaveURL(/#shelf\/Trip\/$/);
  await browserExpect(panel.getByRole("group", { name: "Asking about a Shelf file" })).toContainText("Kyoto plan");
  const input = panel.getByRole("textbox", { name: "Message Tomo" });
  await browserExpect(input).toBeFocused();
  // Closed, the Shelf is there under it, focus back on the file asked about.
  await panel.locator("[data-chat-close]").click();
  await browserExpect(panel).toBeHidden();
  await browserExpect(page.locator('[data-shelf-item="plan.md"]')).toBeVisible();
  await browserExpect(page.getByRole("button", { name: "Open Kyoto plan" })).toBeFocused();
});

it("Ask about this from the keyboard while a group shows: the owner's own conversation takes the file, and closing it gives focus back to the file", async () => {
  new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath }).setChatTitle("telegram:-1", "Test group");
  new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath }).append("telegram:-1", { role: "user", content: "A shared group note.", channel: "telegram", timestamp: Date.now() });
  put("Trip/plan.md", "# Kyoto plan\n", 60);
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.reload();
  await page.getByRole("button", { name: /^Session/ }).click();
  await page.getByRole("menuitemradio", { name: /Test group/ }).click();
  await browserExpect(page.getByText("A shared group note.", { exact: true })).toBeVisible();
  await goShelf("#shelf/Trip/");
  const more = page.getByRole("button", { name: "More for Kyoto plan" });
  await page.getByRole("button", { name: "Open Kyoto plan" }).focus();
  await more.focus();
  await page.keyboard.press("Enter");
  const ask = page.getByRole("menu").getByRole("menuitem", { name: "Ask about this" });
  await browserExpect(ask).toBeVisible();
  await ask.focus();
  await page.keyboard.press("Enter");
  const panel = page.getByRole("main", { name: "Conversation" });
  await browserExpect(panel).toBeVisible();
  await browserExpect(page.getByTestId("shelf")).toHaveAttribute("data-layout", "list");
  // The owner's own conversation, not the group's: the field writable, the file in it, the group's note gone.
  const input = panel.getByRole("textbox", { name: "Message Tomo" });
  await browserExpect(input).toBeEnabled();
  await browserExpect(panel.getByRole("group", { name: "Asking about a Shelf file" })).toContainText("Kyoto plan");
  await browserExpect(panel.getByText("A shared group note.", { exact: true })).toHaveCount(0);
  await browserExpect(input).toBeFocused();
  await page.keyboard.press("Escape");
  await panel.locator("[data-chat-close]").focus();
  await page.keyboard.press("Enter");
  await browserExpect(panel).toBeHidden();
  // Kept there once the Shelf is wide enough to split again (its rows rebuilt).
  await browserExpect(page.getByTestId("shelf")).toHaveAttribute("data-layout", "split");
  await browserExpect(page.getByRole("button", { name: "Open Kyoto plan" })).toBeFocused();
  // Opened from the header instead, closing it leaves focus on the header's button.
  const toggle = page.getByRole("button", { name: /^Conversation beside the shelf/ });
  await toggle.click();
  await browserExpect(panel).toBeVisible();
  await panel.locator("[data-chat-close]").click();
  await browserExpect(toggle).toBeFocused();
});

it("on a wide screen the list takes the width until something opens; the preview has icon buttons, and Escape leaves full screen, then closes it", async () => {
  put("weekly-notes.md", "# Week of December 7\n", 20);
  put("other.md", "# Other\n", 30);
  await page.setViewportSize({ width: 1600, height: 900 });
  await goShelf();
  const list = page.getByRole("region", { name: "Shelf" });
  const pane = page.getByTestId("shelf-pane");
  await browserExpect(page.locator("[data-shelf-item]")).toHaveCount(2);
  await browserExpect(pane).toHaveCount(0);
  const wideList = (await list.boundingBox())!.width;
  expect(wideList).toBeGreaterThan(900);
  await page.getByRole("button", { name: "Open Week of December 7" }).click();
  await browserExpect(pane.locator("[data-preview-markdown] h1")).toHaveText("Week of December 7");
  expect((await list.boundingBox())!.width).toBeLessThan(500);
  // Icons only, each named and with a tooltip.
  const buttons = pane.getByRole("button");
  await browserExpect(buttons).toHaveCount(3);
  for (const button of await buttons.all()) {
    await browserExpect(button).toHaveText("");
    expect(await button.getAttribute("aria-label")).toBeTruthy();
  }
  const close = pane.getByRole("button", { name: "Close preview" });
  await close.hover();
  await browserExpect(page.getByRole("tooltip")).toHaveText("Close preview");
  // The close button: the list takes the width again, focus on the row.
  await close.click();
  await browserExpect(page).toHaveURL(/#shelf$/);
  await browserExpect(pane).toHaveCount(0);
  await browserExpect(page.getByRole("button", { name: "Open Week of December 7" })).toBeFocused();
  expect((await settledBox(list)).width).toBe(wideList);
  // Escape in full screen leaves it; once more closes the preview.
  await page.getByRole("button", { name: "Open Week of December 7" }).click();
  await pane.getByRole("button", { name: "Full screen" }).click();
  await browserExpect(pane).toHaveAttribute("data-expanded", "true");
  await page.keyboard.press("Escape");
  await browserExpect(pane).not.toHaveAttribute("data-expanded");
  await browserExpect(pane).toBeVisible();
  await page.keyboard.press("Escape");
  await browserExpect(pane).toHaveCount(0);
  await browserExpect(page).toHaveURL(/#shelf$/);
  await browserExpect(page.getByRole("button", { name: "Open Week of December 7" })).toBeFocused();
  // Escape in the search field is the field's: the preview stays.
  await page.getByRole("button", { name: "Open Other" }).click();
  await page.keyboard.press("/");
  await page.keyboard.press("Escape");
  await browserExpect(pane).toBeVisible();
});

it("on a wide screen shows the list and the chosen item side by side", async () => {
  put("tool.html", "<title>Pour-over calculator</title><body><p id=out>running</p><script>document.getElementById('out').textContent = 'ran in ' + self.origin</script></body>", 10);
  put("weekly-notes.md", "# Week of December 7\n\n- **Done:** the reading list\n", 20);
  await page.setViewportSize({ width: 1600, height: 900 });
  await goShelf();
  const shelfView = page.getByTestId("shelf");
  await browserExpect(shelfView).toHaveAttribute("data-layout", "split");
  const pane = page.getByTestId("shelf-pane");
  await browserExpect(pane).toHaveCount(0);
  await page.getByRole("button", { name: "Open Pour-over calculator" }).click();
  await browserExpect(page).toHaveURL(/#shelf\/tool\.html$/);
  // In the same doubly sandboxed frame as the full page, beside a list that stays.
  const frame = pane.getByTestId("shelf-frame");
  await browserExpect(frame).toHaveAttribute("sandbox", "allow-scripts allow-forms allow-modals");
  await browserExpect(page.frameLocator('[data-testid="shelf-pane"] [data-testid="shelf-frame"]').locator("#out")).toHaveText("ran in null");
  await browserExpect(page.locator('[data-shelf-item="weekly-notes.md"]')).toBeVisible();
  await browserExpect(page.getByRole("button", { name: "Open Pour-over calculator" })).toHaveAttribute("aria-current", "true");
  // Full screen covers the window (nothing transformed around it traps it), and Tab reaches the page's
  // own frame; Escape leaves.
  await pane.getByRole("button", { name: "Full screen" }).click();
  expect(await pane.boundingBox()).toMatchObject({ x: 0, y: 0, width: 1600, height: 900 });
  await page.keyboard.press("Shift+Tab");
  expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("shelf-frame");
  await pane.getByRole("button", { name: "Exit full screen" }).focus();
  await page.keyboard.press("Escape");
  await browserExpect(pane).not.toHaveAttribute("data-expanded");
  // A type picked while an app is shown still filters; the preview stays.
  await pickType("Docs");
  await browserExpect(typeTag()).toHaveText("Docs");
  await browserExpect(page.locator('[data-shelf-item="tool.html"]')).toHaveCount(0);
  await browserExpect(frame).toBeVisible();
  await pickType("All");
  // A note reads in the pane, not in an overlay.
  await page.getByRole("button", { name: "Open Week of December 7" }).click();
  await browserExpect(page).toHaveURL(/#shelf\/weekly-notes\.md$/);
  // Back from a pick (however many picks) is the list, still on the Shelf.
  await page.goBack();
  await browserExpect(page).toHaveURL(/#shelf$/);
  await browserExpect(pane).toHaveCount(0);
  await page.getByRole("button", { name: "Open Week of December 7" }).click();
  await browserExpect(pane.locator("[data-preview-markdown] strong")).toHaveText("Done:");
  await browserExpect(page.locator("[data-file-preview]")).toHaveCount(0);
  // Full screen keeps Tab inside it.
  await pane.getByRole("button", { name: "Full screen" }).click();
  await browserExpect(pane.getByRole("button", { name: "Exit full screen" })).toBeFocused();
  for (let i = 0; i < 3; i++) await page.keyboard.press("Tab");
  expect(await page.evaluate(() => !!document.activeElement?.closest('[data-testid="shelf-pane"]'))).toBe(true);
  await page.keyboard.press("Escape");
  // Narrower, the same address is the list with the note opened over it, and a page fills the view.
  await page.setViewportSize({ width: 900, height: 900 });
  await browserExpect(shelfView).toHaveAttribute("data-layout", "list");
  await browserExpect(page.locator("[data-file-preview] [data-preview-markdown] strong")).toHaveText("Done:");
  await page.keyboard.press("Escape");
  // Filtered beside a preview, then narrowed: the type goes back to All, so the named note is open.
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.getByRole("button", { name: "Open Week of December 7" }).click();
  await pickType("Apps");
  await browserExpect(pane.locator("[data-preview-markdown] strong")).toHaveText("Done:");
  await browserExpect(page.locator('[data-shelf-item="weekly-notes.md"]')).toHaveCount(0);
  await page.setViewportSize({ width: 900, height: 900 });
  await browserExpect(page.locator("[data-file-preview] [data-preview-markdown] strong")).toHaveText("Done:");
  await browserExpect(typeTag()).toHaveCount(0);
  await page.keyboard.press("Escape");
  // A note opened from the narrow list is in the address too, so widening shows it in the pane.
  await page.getByRole("button", { name: "Open Week of December 7" }).click();
  await browserExpect(page).toHaveURL(/#shelf\/weekly-notes\.md$/);
  await page.setViewportSize({ width: 1600, height: 900 });
  await browserExpect(pane.locator("[data-preview-markdown] strong")).toHaveText("Done:");
  await page.setViewportSize({ width: 900, height: 900 });
  await goShelf("#shelf/tool.html");
  await browserExpect(page.getByTestId("shelf-page")).toBeVisible();
  await browserExpect(page.getByTestId("shelf-pane")).toHaveCount(0);
});

it("Back from anything opened on the Shelf lands on the list, never out of the Shelf", async () => {
  put("tool.html", "<title>Pour-over calculator</title><p>hi</p>", 10);
  put("weekly-notes.md", "# Week of December 7\n", 1200);
  put("other.md", "# Other note\n", 2400);
  // Narrow: a page opened, left by its own back button; browser Back then does not reopen it.
  await goShelf();
  await page.getByRole("button", { name: "Open Pour-over calculator" }).click();
  await browserExpect(page.getByTestId("shelf-page")).toBeVisible();
  await page.getByRole("button", { name: "Back to the shelf" }).click();
  await browserExpect(page).toHaveURL(/#shelf$/);
  await page.goBack();
  await browserExpect(page).not.toHaveURL(/#shelf\/tool\.html$/);
  // Wide, from an item's own link (nothing of the Shelf behind it): picking another and going Back is the list.
  await page.setViewportSize({ width: 1600, height: 900 });
  await goShelf("#shelf/weekly-notes.md");
  await browserExpect(page.getByTestId("shelf-pane").locator("[data-preview-markdown] h1")).toHaveText("Week of December 7");
  await page.getByRole("button", { name: "Open Other note" }).click();
  await page.getByRole("button", { name: "Open Pour-over calculator" }).click();
  await browserExpect(page).toHaveURL(/#shelf\/tool\.html$/);
  await page.goBack();
  await browserExpect(page).toHaveURL(/#shelf$/);
  await browserExpect(page.getByTestId("shelf-pane")).toHaveCount(0);
  // Picked wide, closed narrow: still one step, so closing then Back leaves the list rather than standing still.
  await page.getByRole("button", { name: "Open Other note" }).click();
  await page.setViewportSize({ width: 900, height: 900 });
  await browserExpect(page.locator("[data-file-preview] [data-preview-markdown] h1")).toHaveText("Other note");
  await page.keyboard.press("Escape");
  await browserExpect(page).toHaveURL(/#shelf$/);
  expect(await page.evaluate(() => (history.state as { shelfFromList?: boolean } | null)?.shelfFromList ?? false)).toBe(false);
});

it("on a wide screen a PDF shows in the pane, in the browser's own viewer, with a new tab and a download beside it", async () => {
  const pdf = "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n";
  put("Reading list.pdf", pdf, 10);
  await page.setViewportSize({ width: 1600, height: 900 });
  // This headless browser has no PDF viewer (pdfViewerEnabled is false): with none, the pane offers the new tab.
  await goShelf("#shelf/Reading%20list.pdf");
  const pane = page.getByTestId("shelf-pane");
  await browserExpect(pane.getByRole("button", { name: "Open Reading list.pdf in a new tab" })).toBeVisible();
  await browserExpect(pane.getByTestId("shelf-pdf")).toHaveCount(0);
  // A browser with one (every desktop browser by default) frames it.
  await page.evaluate(() => { Object.defineProperty(Navigator.prototype, "pdfViewerEnabled", { get: () => true }); });
  await goShelf();
  const served = page.waitForResponse((r) => r.url().includes("/api/v1/shelf/pdf?name=Reading%20list.pdf") && r.request().resourceType() === "document");
  await page.getByRole("button", { name: "Open Reading list.pdf" }).click();
  // In the pane, from the PDF route, as the viewer needs it: no sandbox attribute, application/pdf, inline.
  const frame = pane.getByTestId("shelf-pdf");
  await browserExpect(frame).toBeVisible();
  await browserExpect(frame).toHaveAttribute("src", "/api/v1/shelf/pdf?name=Reading%20list.pdf");
  await browserExpect(frame).not.toHaveAttribute("sandbox");
  const response = await served;
  // Served: the route answers only an iframe navigation of the logged-in page.
  expect(response.status()).toBe(200);
  const headers = await response.allHeaders();
  expect(headers["content-type"]).toBe("application/pdf");
  expect(headers["content-disposition"]).toMatch(/^inline; /);
  // Sandboxed: Chrome's viewer accepts it (only Safari's asks for it without, `viewer=webkit`).
  expect(headers["content-security-policy"]).toMatch(/^sandbox; /);
  // The app's own CSP lets this frame load (frame-src 'self'), with nothing widened for it.
  const csp = (await page.request.get(`${base}/`)).headers()["content-security-policy"];
  expect(csp).toContain("frame-src 'self';");
  expect(csp).toContain("object-src 'none'");
  // Full screen takes the frame with it.
  await pane.getByRole("button", { name: "Full screen" }).click();
  expect(await pane.boundingBox()).toMatchObject({ x: 0, y: 0, width: 1600, height: 900 });
  expect((await frame.boundingBox())?.height).toBeGreaterThan(800);
  await page.keyboard.press("Escape");
  await browserExpect(pane).not.toHaveAttribute("data-expanded");
  // A new tab (the browser's viewer on its own) and the download are one click away. The new tab is a
  // same-origin wrapper (about:blank) that frames the PDF route, as the pane does — not a blob: of the
  // bytes, which inherits the app's object-src 'none' and so opens blank in the browser's own PDF viewer.
  // Watched across the context, since the new tab is its own page: the route actually loads there (not a
  // 403/404 the viewer would blank on), and nothing reads the raw file bytes (the blob: path this fix replaced).
  const framed: { status: number; type: string }[] = [];
  let readBytes = false;
  page.context().on("response", (r) => {
    if (r.url().includes("/api/v1/shelf/pdf?name=Reading%20list.pdf")) framed.push({ status: r.status(), type: r.headers()["content-type"] ?? "" });
    if (r.url().includes("/api/v1/shelf/file?name=Reading%20list.pdf")) readBytes = true;
  });
  const popup = page.waitForEvent("popup");
  await pane.getByRole("button", { name: "Open Reading list.pdf in a new tab" }).click();
  const tab = await popup;
  await browserExpect(tab).toHaveURL("about:blank");
  await browserExpect(tab.locator("iframe")).toHaveAttribute("src", "/api/v1/shelf/pdf?name=Reading%20list.pdf");
  // The framed route served the PDF to the new tab: HTTP 200, application/pdf.
  await browserExpect.poll(() => framed.find((h) => h.status === 200 && h.type.startsWith("application/pdf")) ?? framed).toMatchObject({ status: 200 });
  expect(readBytes).toBe(false);
  const download = page.waitForEvent("download");
  await pane.getByRole("button", { name: "Download Reading list.pdf" }).click();
  expect((await download).suggestedFilename()).toBe("Reading list.pdf");
  // A file named .pdf that is not one is never framed: the pane says there is no preview and offers the download.
  put("not-really.pdf", "<!doctype html><p>not a pdf</p>", 5);
  await refreshShelf();
  await page.getByRole("button", { name: "Open not-really.pdf" }).click();
  await browserExpect(pane).toContainText("No preview for this kind of file.");
  await browserExpect(pane.getByTestId("shelf-pdf")).toHaveCount(0);
  await browserExpect(pane.getByRole("button", { name: "Open not-really.pdf in a new tab" })).toHaveCount(0);
});

/** Four seconds of VP8 (a codec this open-source Chromium decodes; it has no H.264), a keyframe every half second. */
const CLIP = readFileSync(resolve(import.meta.dirname, "../fixtures/shelf-clip.webm"));

it("on a wide screen a video plays in the pane, in the browser's own player, read in ranges so it can seek", async () => {
  put("Walkthrough.webm", CLIP, 10);
  await page.setViewportSize({ width: 1600, height: 900 });
  const ranges: Array<{ range?: string; status: number }> = [];
  page.on("response", (r) => {
    if (r.url().includes("/api/v1/shelf/video?name=Walkthrough.webm")) ranges.push({ range: r.request().headers().range, status: r.status() });
  });
  await goShelf("#shelf/Walkthrough.webm");
  const pane = page.getByTestId("shelf-pane");
  const video = pane.getByTestId("shelf-video");
  await browserExpect(video).toBeVisible();
  await browserExpect(video).toHaveAttribute("src", "/api/v1/shelf/video?name=Walkthrough.webm");
  await browserExpect(video).toHaveAttribute("controls", "");
  await browserExpect(video).toHaveAttribute("playsinline", "");
  await browserExpect(video).toHaveAttribute("preload", "metadata");
  await browserExpect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(1);
  expect(await video.evaluate((v: HTMLVideoElement) => [Math.round(v.duration), v.videoWidth, v.videoHeight])).toEqual([4, 64, 48]);
  // Seeks: the player asks for the part it wants, and the server answers with it.
  expect(await video.evaluate((v: HTMLVideoElement) => new Promise<number>((done) => { v.addEventListener("seeked", () => done(v.currentTime), { once: true }); v.currentTime = 3; }))).toBe(3);
  // (A player may also read the whole file once; WebKit does for WebM. Every range asked for is answered as one.)
  expect(ranges.filter((r) => r.range).length).toBeGreaterThan(0);
  expect(ranges.filter((r) => r.range).every((r) => r.status === 206)).toBe(true);
  // Plays.
  await video.evaluate((v: HTMLVideoElement) => { v.muted = true; v.currentTime = 0; return v.play(); });
  await browserExpect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0.3);
  // Full screen and Download stay beside it.
  await pane.getByRole("button", { name: "Full screen" }).click();
  expect(await pane.boundingBox()).toMatchObject({ x: 0, y: 0, width: 1600, height: 900 });
  await page.keyboard.press("Escape");
  await browserExpect(pane).not.toHaveAttribute("data-expanded");
  const download = page.waitForEvent("download");
  await pane.getByRole("button", { name: "Download Walkthrough.webm" }).click();
  expect((await download).suggestedFilename()).toBe("Walkthrough.webm");
});

it("a video the browser cannot play gets the no-preview card and its download, never a black box", async () => {
  // An H.264 file (which this Chromium cannot decode) behaves the same: the player's error event.
  put("broken.mp4", "\u0000\u0000\u0000\u0018ftypmp42 not really a video", 10);
  await page.setViewportSize({ width: 1600, height: 900 });
  await goShelf("#shelf/broken.mp4");
  const pane = page.getByTestId("shelf-pane");
  await browserExpect(pane).toContainText("No preview for this kind of file.");
  await browserExpect(pane.getByTestId("shelf-video")).toHaveCount(0);
  await browserExpect(pane.getByRole("button", { name: "Download broken.mp4" })).toHaveCount(2);
  // Another video, picked next, gets its own try.
  put("Walkthrough.webm", CLIP, 5);
  await refreshShelf();
  await page.getByRole("button", { name: "Open Walkthrough.webm" }).click();
  await browserExpect(pane.getByTestId("shelf-video")).toBeVisible();
});

it("on a narrow screen a video plays in the file overlay, and one that cannot says so beside its download", async () => {
  put("Walkthrough.webm", CLIP, 10);
  put("broken.mov", "not a video", 5);
  await page.setViewportSize({ width: 900, height: 900 });
  await goShelf();
  await page.getByRole("button", { name: "Open Walkthrough.webm" }).click();
  const preview = page.locator("[data-file-preview]");
  const video = preview.locator("[data-preview-video]");
  await browserExpect(video).toHaveAttribute("src", "/api/v1/shelf/video?name=Walkthrough.webm");
  await browserExpect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(1);
  await page.keyboard.press("Escape");
  await browserExpect(preview).toHaveCount(0);
  await page.getByRole("button", { name: "Open broken.mov" }).click();
  await browserExpect(preview.locator("[data-preview-none]")).toBeVisible();
  await browserExpect(preview.locator("video")).toHaveCount(0);
  const download = page.waitForEvent("download");
  await preview.getByRole("button", { name: "Download broken.mov" }).click();
  expect((await download).suggestedFilename()).toBe("broken.mov");
});

it("on a narrow screen a PDF opens in the file overlay, in the browser's own viewer, not in a new tab", async () => {
  put("Reading list.pdf", "%PDF-1.4\n%%EOF\n", 10);
  await page.setViewportSize({ width: 900, height: 900 });
  // This headless browser has no PDF viewer (pdfViewerEnabled is false).
  await page.evaluate(() => { Object.defineProperty(Navigator.prototype, "pdfViewerEnabled", { get: () => true }); });
  let tabs = 0;
  page.context().on("page", () => { tabs++; });
  await goShelf();
  await page.getByRole("button", { name: "Open Reading list.pdf" }).click();
  const preview = page.locator("[data-file-preview]");
  await browserExpect(preview.locator("iframe")).toHaveAttribute("src", "/api/v1/shelf/pdf?name=Reading%20list.pdf");
  expect(tabs).toBe(0);
  await page.keyboard.press("Escape");
  await browserExpect(preview).toHaveCount(0);
  await browserExpect(page.locator('[data-shelf-item="Reading list.pdf"]')).toBeVisible();
});

it("on a touch screen a PDF is not framed (iPadOS draws only its first page): the pane offers the new tab", async () => {
  put("Reading list.pdf", "%PDF-1.4\n%%EOF\n", 10);
  const touch = await browser.newPage({ viewport: { width: 1600, height: 900 }, hasTouch: true });
  await touch.addInitScript(() => { Object.defineProperty(Navigator.prototype, "pdfViewerEnabled", { get: () => true }); });
  await touch.goto(`${base}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  await touch.evaluate(() => { window.location.hash = "#shelf/Reading%20list.pdf"; });
  expect(await touch.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
  const pane = touch.getByTestId("shelf-pane");
  await browserExpect(pane.getByRole("button", { name: "Open Reading list.pdf in a new tab" })).toBeVisible();
  await browserExpect(pane.getByTestId("shelf-pdf")).toHaveCount(0);
  await browserExpect(pane.getByRole("button", { name: "Download Reading list.pdf" })).toBeVisible();
});

it("a shelf:// link in the chat is a card that previews the file in place; a moved or outside path is not found", async () => {
  put("Reports/plan.md", "# Quarter plan\n\n- **ship** it\n");
  put("deck.html", "<title>Deck</title><p id=out>x</p><script>document.getElementById('out').textContent = 'ran in ' + origin</script>");
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  store.append("dm:owner", { role: "assistant", channel: "telegram", timestamp: Date.now(),
    content: "Here: [the plan](shelf://Reports/plan.md), [the deck](shelf://deck.html), [old](shelf://gone.md), [secret](shelf://../memory/MEMORY.md)" });
  await page.reload();
  const cards = page.locator("[data-shelf-link]");
  await browserExpect(cards).toHaveCount(4);
  await browserExpect(cards.nth(0)).toHaveAttribute("data-shelf-link", "found");
  await browserExpect(cards.nth(0)).toContainText("MD · plan.md");
  await browserExpect(cards.nth(2)).toHaveAttribute("data-shelf-link", "missing");
  await browserExpect(cards.nth(2)).toContainText("Not on the Shelf");
  await browserExpect(cards.nth(3)).toHaveAttribute("data-shelf-link", "missing");
  await page.getByRole("button", { name: "Open the plan from the Shelf" }).click();
  const preview = page.locator("[data-file-preview]");
  await browserExpect(preview.locator("[data-preview-markdown] h1")).toHaveText("Quarter plan");
  // Over the whole window, and the chat stays where it was.
  expect(await preview.boundingBox()).toMatchObject({ x: 0, y: 0, width: 1280, height: 820 });
  expect(new URL(page.url()).hash).toBe("");
  await page.keyboard.press("Escape");
  await browserExpect(preview).toHaveCount(0);
  await page.getByRole("button", { name: "Open the deck from the Shelf" }).click();
  // The Shelf's own sandbox: the page runs, in an opaque origin.
  await browserExpect(page.frameLocator("[data-preview-page]").locator("#out")).toHaveText("ran in null");
  await page.keyboard.press("Escape");
  rmSync(join(shelf, "Reports"), { recursive: true });
  await page.getByRole("button", { name: "Open the plan from the Shelf" }).click();
  await browserExpect(cards.nth(0)).toHaveAttribute("data-shelf-link", "missing");
  await browserExpect(preview).toHaveCount(0);
});

it("the conversation opens beside the Shelf from the header and trades places with it, each remembered apart from Home's", async () => {
  put("weekly-notes.md", "# Week of December 7\n", 20);
  await page.setViewportSize({ width: 1920, height: 900 });
  await goShelf();
  const toggle = page.getByRole("button", { name: /^Conversation beside the shelf/ });
  await browserExpect(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.click();
  const panel = page.getByRole("main", { name: "Conversation" });
  await browserExpect(panel).toBeVisible();
  await browserExpect(toggle).toHaveAttribute("aria-pressed", "true");
  const columns = () => page.evaluate(() => {
    const shelfColumn = document.querySelector<HTMLElement>("#shelf")?.parentElement, main = document.querySelector("main#conversation");
    if (!shelfColumn || !main) return null;
    const box = shelfColumn.getBoundingClientRect(), chat = main.getBoundingClientRect();
    return { chatFirst: chat.left < box.left, shelf: Math.round(box.width), chat: Math.round(chat.width), side: shelfColumn.dataset.side === "true" };
  });
  await browserExpect.poll(columns).toMatchObject({ chatFirst: false, side: false });
  expect(await page.evaluate(() => [localStorage.getItem("tomo-shelf-chat-open"), localStorage.getItem("tomo-home-chat-open")])).toEqual(["1", "0"]);
  // Escape beside the conversation is the Shelf's first: full screen goes, then the preview; the conversation stays.
  await page.getByRole("button", { name: "Open Week of December 7" }).click();
  const pane = page.getByTestId("shelf-pane");
  await pane.getByRole("button", { name: "Full screen" }).click();
  // No tooltip to take the Escape.
  await page.mouse.move(5, 300);
  await browserExpect(page.getByRole("tooltip")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await browserExpect(pane).not.toHaveAttribute("data-expanded");
  await browserExpect(panel).toBeVisible();
  await page.keyboard.press("Escape");
  await browserExpect(pane).toHaveCount(0);
  await browserExpect(panel).toBeVisible();
  // Traded: the conversation in the middle, the Shelf a side column on the right with its list alone.
  const swap = page.getByRole("button", { name: "Conversation in the middle" });
  await swap.hover();
  await browserExpect(page.getByRole("tooltip")).toHaveText("Put the conversation in the middle");
  await swap.click();
  await browserExpect.poll(columns).toMatchObject({ chatFirst: true, side: true });
  const traded = (await columns())!;
  expect(traded.shelf).toBeGreaterThanOrEqual(280); expect(traded.shelf).toBeLessThanOrEqual(420);
  expect(traded.chat).toBeGreaterThan(traded.shelf);
  await browserExpect(page.getByTestId("shelf")).toHaveAttribute("data-layout", "list");
  await page.mouse.move(0, 0);
  await swap.hover();
  await browserExpect(page.getByRole("tooltip")).toHaveText("Put the shelf back in the middle");
  expect(await page.evaluate(() => [localStorage.getItem("tomo-shelf-chat-main"), localStorage.getItem("tomo-home-chat-main")])).toEqual(["1", "0"]);
  await page.reload();
  await browserExpect.poll(columns).toMatchObject({ chatFirst: true, side: true });
  // Home keeps its own: the conversation is not open there.
  await page.evaluate(() => { window.location.hash = "home"; });
  await browserExpect(page.getByRole("button", { name: /^Conversation beside the room/ })).toHaveAttribute("aria-pressed", "false");
  await browserExpect(page.getByRole("main", { name: "Conversation" })).toBeHidden();
  await goShelf();
  await browserExpect(page.getByRole("main", { name: "Conversation" })).toBeVisible();
  // Closed, the Shelf takes the page back.
  await page.getByRole("button", { name: /^Conversation beside the shelf/ }).click();
  await browserExpect(page.getByRole("main", { name: "Conversation" })).toBeHidden();
  await browserExpect(page.locator("#shelf").locator("xpath=..")).not.toHaveAttribute("data-side");
});

it("a file previewed beside the list takes the Shelf's place when the conversation or Tasks opens, never a dialog, and comes back beside the list when it closes", async () => {
  put("weekly-notes.md", "# Week of December 7\n", 20);
  put("other.md", "# Other\n", 30);
  await page.setViewportSize({ width: 1600, height: 900 });
  await goShelf();
  await page.getByRole("button", { name: "Open Week of December 7" }).click();
  const shelfPage = page.getByTestId("shelf");
  const pane = page.getByTestId("shelf-pane");
  await browserExpect(pane.locator("[data-preview-markdown] h1")).toHaveText("Week of December 7");
  await browserExpect(shelfPage).toHaveAttribute("data-layout", "split");
  const paneLeft = (await pane.boundingBox())!.x;
  const opened = async () => {
    await browserExpect(shelfPage).toHaveAttribute("data-layout", "item");
    await browserExpect(pane.locator("[data-preview-markdown] h1")).toHaveText("Week of December 7");
    // Where the list was: no dialog over anything, the list gone, the preview from the Shelf's left edge.
    await browserExpect(page.getByRole("dialog")).toHaveCount(0);
    await browserExpect(page.locator("[data-file-preview]")).toHaveCount(0);
    await browserExpect(page.locator("[data-shelf-item]")).toHaveCount(0);
    expect((await pane.boundingBox())!.x).toBeLessThan(paneLeft);
    await browserExpect(page).toHaveURL(/#shelf\/weekly-notes\.md$/);
  };
  const back = async () => {
    await browserExpect(shelfPage).toHaveAttribute("data-layout", "split");
    await browserExpect(page.locator("[data-shelf-item]")).toHaveCount(2);
    await browserExpect(pane.locator("[data-preview-markdown] h1")).toHaveText("Week of December 7");
  };
  // The conversation.
  const chat = page.getByRole("button", { name: /^Conversation beside the shelf/ });
  await chat.click();
  await browserExpect(page.getByRole("main", { name: "Conversation" })).toBeVisible();
  await opened();
  await chat.click();
  await back();
  // Tasks.
  const tasks = page.getByRole("button", { name: /^Tasks/ });
  await tasks.click();
  await opened();
  await tasks.click();
  await back();
  // The preview closed while it has the Shelf's place: the list, focus on the file's row.
  await tasks.click();
  await opened();
  await page.mouse.move(5, 300);
  await pane.getByRole("button", { name: "Close preview" }).click();
  await browserExpect(page).toHaveURL(/#shelf$/);
  await browserExpect(page.locator("[data-shelf-item]")).toHaveCount(2);
  await browserExpect(page.getByRole("dialog")).toHaveCount(0);
  await browserExpect(page.getByRole("button", { name: "Open Week of December 7" })).toBeFocused();
  await tasks.click();
});

it("with the conversation already beside the Shelf, a PDF or a video opens in the Shelf's place too, and one at its address closes back to its row", async () => {
  // Apart in time, so they are not folded into one batch.
  put("Reading list.pdf", "%PDF-1.4\n%%EOF\n", 10);
  put("clip.mp4", Buffer.alloc(64), 1200);
  put("other.md", "# Other\n", 2400);
  await page.evaluate(() => localStorage.setItem("tomo-shelf-chat-open", "1"));
  await page.setViewportSize({ width: 1600, height: 900 });
  await goShelf();
  await page.reload();
  const shelfPage = page.getByTestId("shelf");
  const pane = page.getByTestId("shelf-pane");
  await browserExpect(page.getByRole("main", { name: "Conversation" })).toBeVisible();
  await browserExpect(shelfPage).toHaveAttribute("data-layout", "list");
  const popups: string[] = [];
  page.on("popup", (popup) => popups.push(popup.url()));
  for (const [name, title] of [["Reading list.pdf", "Reading list.pdf"], ["clip.mp4", "clip.mp4"]] as const) {
    await page.getByRole("button", { name: `Open ${title}` }).click();
    await browserExpect.poll(() => new URL(page.url()).hash).toBe(`#shelf/${encodeURIComponent(name)}`);
    await browserExpect(shelfPage).toHaveAttribute("data-layout", "item");
    await browserExpect(pane).toHaveAttribute("aria-label", title);
    await browserExpect(page.getByRole("dialog")).toHaveCount(0);
    await browserExpect(page.locator("[data-file-preview], [data-lightbox]")).toHaveCount(0);
    await page.mouse.move(5, 300);
    await pane.getByRole("button", { name: "Close preview" }).click();
    await browserExpect(shelfPage).toHaveAttribute("data-layout", "list");
    await browserExpect(page.getByRole("button", { name: `Open ${title}` })).toBeFocused();
  }
  expect(popups).toEqual([]);
  // Straight to a file's address (a reload): it has the Shelf's place, and closing it lands on its row once the list is there.
  await goShelf("#shelf/other.md");
  await page.reload();
  await browserExpect(shelfPage).toHaveAttribute("data-layout", "item");
  await browserExpect(pane.locator("[data-preview-markdown] h1")).toHaveText("Other");
  await page.mouse.move(5, 300);
  await pane.getByRole("button", { name: "Close preview" }).click();
  await browserExpect(page).toHaveURL(/#shelf$/);
  await browserExpect(page.getByRole("button", { name: "Open Other" })).toBeFocused();
});


it("chooses several files as Finder does (⌘ and Shift clicks, ⌘A, Escape) and pins, downloads, deletes and puts them all back", async () => {
  for (const [i, name] of ["Alpha", "Bravo", "Charlie", "Delta"].entries()) put(`${name.toLowerCase()}.md`, `# ${name}\n`, 10 + i * 1200);
  await goShelf();
  const bar = page.getByRole("toolbar", { name: "Selected files" });
  const row = (title: string) => page.getByRole("button", { name: `Open ${title}` });
  await row("Bravo").click({ modifiers: ["ControlOrMeta"] });
  await browserExpect(bar).toContainText("1 selected");
  await browserExpect(page).toHaveURL(/#shelf$/);
  await browserExpect(page.locator("[data-file-preview]")).toHaveCount(0);
  await row("Delta").click({ modifiers: ["ControlOrMeta"] });
  await browserExpect(bar).toContainText("2 selected");
  await row("Bravo").click({ modifiers: ["ControlOrMeta"] });
  await browserExpect(bar).toContainText("1 selected");
  // Shift: the run from the last one clicked (Bravo) to Alpha, Delta still chosen.
  await row("Alpha").click({ modifiers: ["Shift"] });
  await browserExpect(page.locator("[data-chosen]")).toHaveCount(3);
  await page.keyboard.press("ControlOrMeta+a");
  await browserExpect(bar).toContainText("4 selected");
  await page.keyboard.press("Escape");
  await browserExpect(bar).toHaveCount(0);
  // Two chosen: pinned together, then unpinned together.
  await row("Alpha").click({ modifiers: ["ControlOrMeta"] });
  await row("Bravo").click({ modifiers: ["ControlOrMeta"] });
  await bar.getByRole("button", { name: "Pin selected" }).click();
  await browserExpect(page.locator('[data-shelf-section="pinned"] [data-shelf-item]')).toHaveCount(2);
  await bar.getByRole("button", { name: "Unpin selected" }).click();
  await browserExpect(page.locator('[data-shelf-section="pinned"]')).toHaveCount(0);
  // Downloaded one by one.
  const names: string[] = [];
  page.on("download", (d) => names.push(d.suggestedFilename()));
  await bar.getByRole("button", { name: "Download selected" }).click();
  await browserExpect.poll(() => names.sort()).toEqual(["alpha.md", "bravo.md"]);
  // Deleted together; one Undo puts both back.
  await bar.getByRole("button", { name: "Delete selected" }).click();
  const dialog = page.locator("[data-shelf-delete-dialog]");
  await browserExpect(dialog.getByRole("heading")).toHaveText("Delete 2 files?");
  await browserExpect(dialog.locator("[data-shelf-delete-names]")).toHaveText("“Alpha” and “Bravo”");
  await dialog.getByRole("button", { name: "Delete", exact: true }).click();
  await browserExpect(page.locator("[data-shelf-toast]")).toContainText("Deleted 2 files");
  await browserExpect(page.locator("[data-shelf-item]")).toHaveCount(2);
  await browserExpect(bar).toHaveCount(0);
  await page.locator("[data-shelf-toast]").getByRole("button", { name: "Undo" }).click();
  await browserExpect(page.locator("[data-shelf-toast]")).toContainText("Put back 2 files");
  await browserExpect(page.locator("[data-shelf-item]")).toHaveCount(4);
  // One refused: the rest go, and the refused one is named until dismissed.
  await page.route("**/api/v1/shelf/file", (route) => route.request().method() === "DELETE" && route.request().postData()?.includes("charlie.md")
    ? route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "shelf_file_changed" }) }) : route.fallback());
  await row("Charlie").click({ modifiers: ["ControlOrMeta"] });
  await row("Delta").click({ modifiers: ["ControlOrMeta"] });
  await bar.getByRole("button", { name: "Delete selected" }).click();
  await dialog.getByRole("button", { name: "Delete", exact: true }).click();
  await browserExpect(page.locator("[data-shelf-toast]")).toContainText("Deleted 1 file");
  await browserExpect(page.locator("[data-shelf-toast-stuck]")).toContainText("Couldn't delete “Charlie”");
  await browserExpect(page.locator('[data-shelf-item="charlie.md"]')).toHaveCount(1);
  await browserExpect(page.locator('[data-shelf-item="delta.md"]')).toHaveCount(0);
});

it("on a touch screen, Select in an item's menu makes every row a checkbox until Done", async () => {
  for (const [i, name] of ["Alpha", "Bravo", "Charlie"].entries()) put(`${name.toLowerCase()}.md`, `# ${name}\n`, 10 + i * 1200);
  await goShelf();
  await page.locator('[data-shelf-item="bravo.md"]').click({ button: "right" });
  await page.getByRole("menuitem", { name: "Select" }).click();
  const boxes = page.getByRole("checkbox");
  await browserExpect(boxes).toHaveCount(3);
  await browserExpect(page.getByRole("checkbox", { name: "Bravo" })).toHaveAttribute("aria-checked", "true");
  await page.getByRole("checkbox", { name: "Alpha" }).click();
  await browserExpect(page.getByRole("toolbar", { name: "Selected files" })).toContainText("2 selected");
  await page.getByRole("checkbox", { name: "Bravo" }).click();
  await browserExpect(page.getByRole("checkbox", { name: "Bravo" })).toHaveAttribute("aria-checked", "false");
  // A tap chose; nothing opened.
  await browserExpect(page.locator("[data-file-preview]")).toHaveCount(0);
  await page.getByRole("button", { name: "Done" }).click();
  await browserExpect(boxes).toHaveCount(0);
  await browserExpect(page.getByRole("toolbar", { name: "Selected files" })).toHaveCount(0);
});

it("deletes a whole folder file by file into the trash, then the empty folder; Undo makes it again; one holding a hidden file stays", async () => {
  for (const [i, name] of ["one", "two", "three"].entries()) put(`Trip/${name}.md`, `# Trip ${name}\n`, 10 + i * 1200);
  put("Other/kept.md", "# Kept\n", 4000);
  put("Other/.hidden", "dot", 4000);
  writeFileSync(join(shelf, ".pins.json"), JSON.stringify({ v: 1, pins: ["Trip/"] }));
  await goShelf();
  await page.locator('[data-shelf-folder="Trip"]').click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete folder…" }).click();
  const dialog = page.locator("[data-shelf-delete-dialog]");
  await browserExpect(dialog.getByRole("heading")).toHaveText("Delete the folder “Trip”?");
  await browserExpect(dialog).toContainText("Its 3 files go to the shelf's trash");
  await dialog.getByRole("button", { name: "Delete", exact: true }).click();
  await browserExpect(page.locator("[data-shelf-toast]")).toContainText("Deleted the folder “Trip”");
  await browserExpect(page.locator('[data-shelf-folder="Trip"]')).toHaveCount(0);
  expect(existsSync(join(shelf, "Trip"))).toBe(false);
  await page.locator("[data-shelf-toast]").getByRole("button", { name: "Undo" }).click();
  await browserExpect(page.locator('[data-shelf-folder="Trip"]')).toHaveText(/Trip\s*3/);
  expect(["one", "two", "three"].every((name) => existsSync(join(shelf, "Trip", `${name}.md`)))).toBe(true);
  // Something the list never shows keeps the folder: its files still go, and the notice says why it stays.
  await page.locator('[data-shelf-folder="Other"]').click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete folder…" }).click();
  await dialog.getByRole("button", { name: "Delete", exact: true }).click();
  await browserExpect(page.locator("[data-shelf-toast-stuck]")).toContainText("The folder “Other” wasn't removed: it still holds something the list doesn't show.");
  expect(readFileSync(join(shelf, "Other", ".hidden"), "utf8")).toBe("dot");
  expect(existsSync(join(shelf, "Other", "kept.md"))).toBe(false);
});

it("draws the shelf without boxes: folder tags filled, not outlined; rows unboxed; no rule under the title", async () => {
  put("a.md", "# Alpha\n", 10);
  put("b.md", "# Bravo\n", 1200);
  put("F/c.md", "# Charlie\n", 2400);
  await goShelf();
  await browserExpect(page.locator("[data-shelf-item]")).toHaveCount(3);
  const style = (selector: string) => page.locator(selector).first().evaluate((el) => {
    const s = getComputedStyle(el);
    return { border: s.borderTopWidth + s.borderBottomWidth + s.borderLeftWidth, background: s.backgroundColor };
  });
  const tag = await style('[data-shelf-folder="F"]');
  expect(tag.border).toBe("0px0px0px");
  expect(tag.background).not.toBe("rgba(0, 0, 0, 0)");
  for (const selector of ['[data-shelf-item="a.md"]', '[data-shelf-section="today"] ul, [data-shelf-section="thisWeek"] ul, [data-shelf-section="earlier"] ul']) {
    expect((await style(selector)).border).toBe("0px0px0px");
  }
  // The title's rule keeps its pixel, so the header lines up with the Study's tabs, but is not drawn.
  expect(await page.locator("#shelf h1 >> xpath=..").evaluate((el) => getComputedStyle(el).borderBottomColor)).toBe("rgba(0, 0, 0, 0)");
});

it("chooses only rows that show: ⌘A and Shift pass over a folded batch, folding lets go of what was chosen in it, and the dialog names what goes", async () => {
  put("alpha.md", "# Alpha\n", 10);
  for (const [i, name] of ["one", "two", "three", "four"].entries()) put(`Shots/${name}.png`, Buffer.from("png"), 600 + i * 60);
  put("bravo.md", "# Bravo\n", 3000);
  await goShelf();
  const bar = page.getByRole("toolbar", { name: "Selected files" });
  const row = (title: string) => page.getByRole("button", { name: `Open ${title}` });
  const batch = page.locator('[data-shelf-batch="Shots"]');
  await browserExpect(batch).toHaveCount(1);
  await row("Alpha").click({ modifiers: ["ControlOrMeta"] });
  await page.keyboard.press("ControlOrMeta+a");
  await browserExpect(bar).toContainText("2 selected");
  await page.keyboard.press("Escape");
  // Shift from Alpha to Bravo: the folded batch between them is not part of the run.
  await row("Alpha").click({ modifiers: ["ControlOrMeta"] });
  await row("Bravo").click({ modifiers: ["Shift"] });
  await browserExpect(bar).toContainText("2 selected");
  await page.keyboard.press("Escape");
  // Unfolded, they can be chosen; folded again, they are let go, so a delete takes only what shows.
  await batch.click();
  await row("one.png").click({ modifiers: ["ControlOrMeta"] });
  await row("Alpha").click({ modifiers: ["ControlOrMeta"] });
  await browserExpect(bar).toContainText("2 selected");
  await batch.click();
  await browserExpect(bar).toContainText("1 selected");
  await bar.getByRole("button", { name: "Delete selected" }).click();
  const dialog = page.locator("[data-shelf-delete-dialog]");
  await browserExpect(dialog.getByRole("heading")).toHaveText("Delete “Alpha”?");
  await dialog.getByRole("button", { name: "Delete", exact: true }).click();
  await browserExpect(page.locator("[data-shelf-toast]")).toContainText("Deleted “Alpha”");
  expect(existsSync(join(shelf, "Shots", "one.png"))).toBe(true);
  // Every row showing: the first three named, then how many in all.
  await batch.click();
  await page.keyboard.press("ControlOrMeta+a");
  await browserExpect(bar).toContainText("5 selected");
  await bar.getByRole("button", { name: "Delete selected" }).click();
  await browserExpect(dialog.locator("[data-shelf-delete-names]")).toHaveText("“one.png”, “two.png”, “three.png” and others (5 in all)");
});

it("Delete on a row while several are chosen deletes those chosen, not the row it was pressed on", async () => {
  for (const [i, name] of ["Alpha", "Bravo", "Charlie"].entries()) put(`${name.toLowerCase()}.md`, `# ${name}\n`, 10 + i * 1200);
  await goShelf();
  const row = (title: string) => page.getByRole("button", { name: `Open ${title}` });
  await row("Alpha").click({ modifiers: ["ControlOrMeta"] });
  await row("Bravo").click({ modifiers: ["ControlOrMeta"] });
  await row("Charlie").focus();
  await page.keyboard.press("Delete");
  const dialog = page.locator("[data-shelf-delete-dialog]");
  await browserExpect(dialog.getByRole("heading")).toHaveText("Delete 2 files?");
  await dialog.getByRole("button", { name: "Delete", exact: true }).click();
  // While the dialog fades out it is still there, closed: the keys are the page's again already.
  await page.locator('[role=alertdialog][data-state="closed"]').waitFor({ state: "attached" });
  await page.keyboard.press("ControlOrMeta+a");
  await browserExpect(page.getByRole("toolbar", { name: "Selected files" })).toContainText("1 selected");
  await page.keyboard.press("Escape");
  await browserExpect(page.locator("[data-shelf-toast]")).toContainText("Deleted 2 files");
  expect(existsSync(join(shelf, "charlie.md"))).toBe(true);
  expect(existsSync(join(shelf, "alpha.md"))).toBe(false);
  // With none chosen, it is the focused row's again.
  await row("Charlie").focus();
  await page.keyboard.press("Delete");
  await browserExpect(dialog.getByRole("heading")).toHaveText("Delete “Charlie”?");
});

it("an empty folder deleted comes back with Undo", async () => {
  put("a.md", "# Alpha\n", 10);
  mkdirSync(join(shelf, "Drafts"));
  await goShelf();
  await page.locator('[data-shelf-folder="Drafts"]').click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete folder…" }).click();
  await page.locator("[data-shelf-delete-dialog]").getByRole("button", { name: "Delete", exact: true }).click();
  const toast = page.locator("[data-shelf-toast]");
  await browserExpect(toast).toContainText("Deleted the folder “Drafts”");
  expect(existsSync(join(shelf, "Drafts"))).toBe(false);
  await toast.getByRole("button", { name: "Undo" }).click();
  await browserExpect(toast).toContainText("Put back the folder “Drafts”");
  expect(lstatSync(join(shelf, "Drafts")).isDirectory()).toBe(true);
  await browserExpect(page.locator('[data-shelf-folder="Drafts"]')).toHaveCount(1);
});

it("an Undo of several where one name was taken since puts back the rest, and names the one with its own Try again", async () => {
  for (const [i, name] of ["Alpha", "Bravo"].entries()) put(`${name.toLowerCase()}.md`, `# ${name}\n`, 10 + i * 1200);
  await goShelf();
  const row = (title: string) => page.getByRole("button", { name: `Open ${title}` });
  await row("Alpha").click({ modifiers: ["ControlOrMeta"] });
  await row("Bravo").click({ modifiers: ["ControlOrMeta"] });
  await page.getByRole("toolbar", { name: "Selected files" }).getByRole("button", { name: "Delete selected" }).click();
  await page.locator("[data-shelf-delete-dialog]").getByRole("button", { name: "Delete", exact: true }).click();
  const toast = page.locator("[data-shelf-toast]");
  await browserExpect(toast).toContainText("Deleted 2 files");
  put("bravo.md", "# New Bravo\n", 5);
  await toast.getByRole("button", { name: "Undo" }).click();
  await browserExpect(toast).toContainText("Put back 1 file");
  const stuck = page.locator("[data-shelf-toast-stuck]");
  await browserExpect(stuck).toHaveCount(1);
  await browserExpect(stuck).toContainText("Couldn't put back “bravo.md”: there's a new file with that name.");
  expect(readFileSync(join(shelf, "alpha.md"), "utf8")).toBe("# Alpha\n");
  rmSync(join(shelf, "bravo.md"));
  await stuck.getByRole("button", { name: "Try again" }).click();
  await browserExpect(stuck).toHaveCount(0);
  expect(readFileSync(join(shelf, "bravo.md"), "utf8")).toBe("# Bravo\n");
});

it("a folder that could not be removed for another reason says so, not that something is hidden in it, and its files can come back from the notice", async () => {
  for (const [i, name] of ["one", "two"].entries()) put(`Trip/${name}.md`, `# Trip ${name}\n`, 10 + i * 1200);
  await goShelf();
  await page.route("**/api/v1/shelf/folder", (route) => route.request().method() === "DELETE"
    ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "shelf_folder_delete_failed" }) }) : route.fallback());
  await page.locator('[data-shelf-folder="Trip"]').click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete folder…" }).click();
  await page.locator("[data-shelf-delete-dialog]").getByRole("button", { name: "Delete", exact: true }).click();
  const stuck = page.locator("[data-shelf-toast-stuck]");
  await browserExpect(stuck).toContainText("The folder “Trip” wasn't removed: something went wrong on the Mac. Try again in a moment. Its 2 files are in the shelf's trash; Undo puts them back.");
  await browserExpect(stuck).not.toContainText("doesn't show");
  expect(existsSync(join(shelf, "Trip", "one.md"))).toBe(false);
  await page.mouse.move(0, 0);
  await browserExpect(page.locator("[data-shelf-toast]")).toHaveCount(0, { timeout: 9000 });
  await stuck.getByRole("button", { name: "Undo" }).click();
  await browserExpect(stuck).toHaveCount(0);
  await browserExpect.poll(() => ["one", "two"].every((name) => existsSync(join(shelf, "Trip", `${name}.md`)))).toBe(true);
  // Offline: said as such.
  await page.route("**/api/v1/shelf/folder", (route) => route.request().method() === "DELETE" ? route.abort() : route.fallback());
  await page.locator('[data-shelf-folder="Trip"]').click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete folder…" }).click();
  await page.locator("[data-shelf-delete-dialog]").getByRole("button", { name: "Delete", exact: true }).click();
  await browserExpect(stuck).toContainText("The folder “Trip” wasn't removed: not connected.");
});
