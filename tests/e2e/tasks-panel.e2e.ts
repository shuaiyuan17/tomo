/** The Tasks rail: how each kind of task is marked, the tree lines under a parent, and rows that leave. */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, SessionStore, installAgentTestHooks, mockConfig } from "../helpers/agent-harness.js";
import { webPort } from "../helpers/e2e-web.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";
import { OutgoingMediaStore, outgoingImagesDir } from "../../src/web/outgoing-media.js";
import { uploadsDir } from "../../src/web/uploads.js";

installAgentTestHooks();
let agent: Agent;
let channel: WebChannel;
let provider: MockChannel;
let supervisor: WebSupervisor;
let browser: Browser;
let page: Page;
let url: string;
/** The model a subagent's transcript names, when a test gives one. */
let taskModel: string | undefined;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });
beforeEach(async () => {
  taskModel = undefined;
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  store.setChatTitle("telegram:-1", "Test group");
  store.append("telegram:-1", { role: "user", content: "A shared group note.", channel: "telegram", timestamp: Date.now() });
  agent = new Agent(); channel = new WebChannel(mockConfig.owner, undefined, { compact: (key, settled) => agent.requestOwnerCompact(key, settled),
    outgoingMedia: new OutgoingMediaStore(outgoingImagesDir(mockConfig.workspaceDir), { isPrivate: (path) => path.includes("/memory/private/") }),
    uploads: { dir: uploadsDir(mockConfig.tomoHome), workspaceDir: mockConfig.workspaceDir }, taskModel: async () => taskModel }); provider = new MockChannel("telegram");
  supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0 });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(provider);
  await channel.start();
  expect((await webPort(supervisor))).toBeTypeOf("number");
  url = `http://127.0.0.1:${(await webPort(supervisor))}`;
  page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`${url}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
  expect(new URL(page.url()).searchParams.has("t")).toBe(false);
});
afterEach(async () => { await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent.stop(); });

const task = (taskId: string, taskType: string, description: string, extra: Record<string, unknown> = {}) =>
  ({ taskId, taskType, description, ambient: false, background: true, startedAt: Date.now() - 10_000, ...extra });
const rail = () => page.getByRole("complementary", { name: "Tasks" });
const row = (name: RegExp) => rail().locator("li").filter({ has: page.getByRole("button", { name }) });

it("names each task's kind in words under its title, shell tasks by their label; children hang off CSS tree lines", async () => {
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [
    task("p1", "local_agent", "Review the release", { subagentType: "Explore" }),
    task("c1", "local_bash", "Rerun the codex review of #539 via stdin", { parentTaskId: "p1" }),
    task("c2", "local_bash", "cd /Users/alex/repo && npm test", { parentTaskId: "p1" }),
    task("m1", "monitor", "Watch the CI run"),
  ] });
  await page.getByRole("button", { name: /^Tasks/ }).click();
  // The kind is text in the row's small line, the same for every kind of row: no icon or pill to tell one from another.
  await browserExpect(row(/Review the release/).locator("[data-task-kind]")).toHaveText("Explore");
  await browserExpect(row(/npm test/).locator("[data-task-kind]")).toHaveText("shell");
  await browserExpect(row(/Watch the CI run/).locator("[data-task-kind]")).toHaveText("monitor");
  await browserExpect(rail().locator("[data-task-icon]")).toHaveCount(0);
  // One row style: every row's title starts at the same distance from its own left edge, after its mark.
  const inset = (name: RegExp) => row(name).evaluate((li) => li.querySelector("[data-row-title]")!.getBoundingClientRect().left - li.getBoundingClientRect().left);
  expect(new Set(await Promise.all([/Review the release/, /Rerun the codex/, /npm test/, /Watch the CI run/].map(inset))).size).toBe(1);
  // A description in words is the label, whole; a command line keeps its short name.
  await browserExpect(row(/Rerun the codex/).locator("[data-shell-label]")).toHaveText("Rerun the codex review of #539 via stdin");
  await browserExpect(row(/npm test/).locator("[data-shell-label]")).toHaveText("npm test");
  // Tree lines: the first child's line goes on to its sibling, the last one's stops at its elbow; top-level rows have none.
  const lines = (name: RegExp) => row(name).locator("[data-tree-lines] [data-tree-line]").evaluateAll((els) => els.map((el) => el.getAttribute("data-tree-line")));
  expect(await lines(/Rerun the codex/)).toEqual(["stem", "elbow"]);
  expect(await lines(/npm test/)).toEqual(["elbow"]);
  await browserExpect(row(/Review the release/).locator("[data-tree-lines]")).toHaveCount(0);
  await browserExpect(row(/Watch the CI run/).locator("[data-tree-lines]")).toHaveCount(0);
  await browserExpect(row(/Rerun the codex/).locator("[data-tree-lines]")).toHaveAttribute("aria-hidden", "true");
  // Drawn, not typed: no box-drawing characters in the list.
  expect(await rail().textContent()).not.toMatch(/[└├│]/);
});

it("a subagent that ended while a command it started still runs reads as working, not Done", async () => {
  const parentTask = task("p1", "local_agent", "UI demo subagent", { background: false, startedAt: Date.now() - 240_000 });
  const child = task("c1", "local_bash", "Sleep 60 seconds in background", { parentTaskId: "p1", startedAt: Date.now() - 60_000 });
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [parentTask, child] });
  // The subagent's own turn ends; the command it started runs on.
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [child], ended: [{ taskId: "p1", status: "completed" }] });
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const parent = row(/UI demo subagent/);
  await browserExpect(parent.getByTestId("task-children-running")).toBeVisible();
  await browserExpect(parent).toContainText("Working");
  await browserExpect(parent).not.toContainText("Done");
  await browserExpect(parent).toContainText("4m");
});

it("rows that left do not linger as invisible gaps when the rail re-renders mid-exit", async () => {
  const kids = (status?: string) => ["k1", "k2"].map((id) => task(id, "local_bash", `git status ${id}`, { parentTaskId: "p1", ...(status ? { status, endedAt: Date.now() } : {}) }));
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [task("p1", "local_agent", "Ship the attachments"), ...kids()] });
  await page.getByRole("button", { name: /^Tasks/ }).click();
  await browserExpect(rail().getByRole("button", { name: /git status/ })).toHaveCount(2);
  // Both finish: their cards leave, folded into one "2 shell commands done" row. Any other update
  // re-renders the rail before their exit is over (the clock does every second).
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [task("p1", "local_agent", "Ship the attachments"), ...kids("completed")] });
  await page.waitForTimeout(80); // wait-ok: the second update must land while the first's exit (200 ms) is still running
  watchBus.publish({ type: "tasks", sessionKey: "telegram:-1", tasks: [task("g1", "local_agent", "Group work")] });
  await browserExpect(rail()).toContainText("2 shell commands done");
  await browserExpect(rail().locator("li.motion-exit")).toHaveCount(0);
});

it("a title has a line of its own, two at most; the time and the background tag sit under it, never beside it", async () => {
  const long = "Audit the rename paths and find every place a live transcript could be clobbered by a second writer during a restart";
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [task("p1", "local_agent", long, { subagentType: "Explore", summary: "Reading src/sessions/store.ts" })] });
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const button = row(/Audit the rename/).getByRole("button");
  const box = await button.evaluate((el) => {
    const title = el.querySelector<HTMLElement>("[data-row-title]")!, meta = el.querySelector<HTMLElement>("[data-row-meta]")!;
    const t = title.getBoundingClientRect(), m = meta.getBoundingClientRect(), b = el.getBoundingClientRect();
    return { lines: Math.round(t.height / parseFloat(getComputedStyle(title).lineHeight)), cut: title.scrollHeight > title.clientHeight, titleRight: t.right, buttonRight: b.right,
      metaTop: m.top, titleBottom: t.bottom, metaSize: parseFloat(getComputedStyle(meta).fontSize), titleSize: parseFloat(getComputedStyle(title).fontSize) };
  });
  expect(box.lines).toBe(2);
  expect(box.cut).toBe(true);
  // Nothing shares the title's line: it runs to the row's right padding.
  expect(box.buttonRight - box.titleRight).toBeLessThanOrEqual(12);
  expect(box.metaTop).toBeGreaterThanOrEqual(box.titleBottom);
  expect(box.metaSize).toBeLessThan(box.titleSize);
  // The small line is one line: what the task is, its state and time. The step it is on has the next.
  // (Its "·" separators are drawn before each part: see the test of a wrapped small line.)
  expect(await button.locator("[data-row-part]").allTextContents()).toEqual(["Explore", "Working", expect.stringMatching(/^\d+s$/), "background"]);
  await browserExpect(button.locator("[data-row-detail]")).toHaveText("Reading src/sessions/store.ts");
  expect(await button.evaluate((el) => { const meta = el.querySelector("[data-row-meta]")!.getBoundingClientRect(), detail = el.querySelector("[data-row-detail]")!.getBoundingClientRect();
    return meta.height < 20 && detail.top >= meta.bottom; })).toBe(true);
  // The cut title is whole in the tooltip.
  await browserExpect(button).toHaveAttribute("title", `${long}\n\nExplore`);
  // A conversation's label is one line however long its name: the name is cut, its "group" tag never.
  watchBus.publish({ type: "tasks", sessionKey: "telegram:-1", tasks: [task("g1", "local_agent", "A group's task")] });
  const label = rail().locator("[data-rail-group]").filter({ hasText: "Test group" });
  await browserExpect(label).toHaveText("Test group · group");
  expect(await label.evaluate((el) => { const name = el.firstElementChild as HTMLElement; const style = getComputedStyle(name);
    return [style.whiteSpace, style.textOverflow, getComputedStyle(el.lastElementChild!).flexShrink, getComputedStyle(el).textTransform]; })).toEqual(["nowrap", "ellipsis", "0", "none"]);
});

it("a small line that wraps never leaves a \"·\" at a line's end or start; an opened task's model badge never takes the title's last word to its line", async () => {
  taskModel = "claude-sonnet-5";
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: ["t0", "t1", "t2", "t3", "t4"].map((id, i) =>
    task(id, "local_agent", i === 4 ? "Draft the release notes" : `Level ${i}`, { subagentType: "Explore", startedAt: Date.now() - 3_900_000, ...(i ? { parentTaskId: `t${i - 1}` } : {}) })) });
  await page.getByRole("button", { name: /^Tasks/ }).click();
  await page.locator("#tasks-rail").evaluate((el) => { (el as HTMLElement).style.width = "280px"; });
  const deepest = row(/Draft the release notes/);
  await browserExpect(deepest.locator("[data-row-model]")).toBeVisible();
  const lines = await deepest.evaluate((li) => {
    const meta = li.querySelector<HTMLElement>("[data-row-meta]")!;
    const clip = meta.getBoundingClientRect();
    const parts = [...meta.querySelectorAll<HTMLElement>("[data-row-part]")];
    return parts.map((part, i) => {
      const box = part.getBoundingClientRect(), sep = parseFloat(getComputedStyle(part, "::before").width) || 0;
      const first = i === 0 || box.top > parts[i - 1].getBoundingClientRect().top + 1;
      // A separator shows only where it is inside the clip: it must not at a line's start, and must between parts.
      return { first, separatorShown: box.left + sep > clip.left + 1, trailingDot: part.textContent!.trim().endsWith("·") };
    });
  });
  expect(lines.some((line, i) => i > 0 && line.first)).toBe(true); // it does wrap at this width
  for (const line of lines) expect(line).toEqual({ first: line.first, separatorShown: !line.first, trailingDot: false });

  await deepest.getByRole("button").click();
  const heading = page.locator("#subagent-heading");
  await browserExpect(heading).toContainText("Draft the release notes");
  const wrap = await heading.evaluate((h2) => {
    const text = [...h2.childNodes].find((node) => node.nodeType === Node.TEXT_NODE && node.textContent!.includes("Draft"))!;
    const range = document.createRange(); range.selectNodeContents(text);
    h2.style.width = "max-content";
    const words = range.getBoundingClientRect();
    // Wide enough for the title and half its badge, as the rail is when the badge just does not fit.
    const badgeWidth = h2.querySelector("[data-slot=badge]")!.getBoundingClientRect().width;
    h2.style.width = `${Math.ceil(words.width + badgeWidth / 2)}px`;
    const rects = [...range.getClientRects()];
    const badge = h2.querySelector("[data-slot=badge]")!.getBoundingClientRect();
    return { titleLines: new Set(rects.map((r) => Math.round(r.top))).size, badgeBelow: badge.top >= rects[0].bottom - 1 };
  });
  expect(wrap).toEqual({ titleLines: 1, badgeBelow: true });
});

// (Each state's own shape, and the running mark's motion, are pinned in tests/web-status-mark.test.tsx.)
it("every state says its state in words; the mark is hidden from screen readers", async () => {
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [
    task("r1", "local_agent", "Still going"),
    task("d1", "local_agent", "Went well", { status: "completed" }),
    task("f1", "local_agent", "Went wrong", { status: "failed" }),
    task("s1", "local_agent", "Was stopped", { status: "stopped" }),
  ] });
  await page.getByRole("button", { name: /^Tasks/ }).click();
  for (const [name, status, word] of [[/Still going/, "running", "Working"], [/Went well/, "done", "Done"], [/Went wrong/, "failed", "Failed"], [/Was stopped/, "stopped", "Stopped"]] as const) {
    const mark = row(name).locator("[data-status-mark]");
    await browserExpect(mark).toHaveAttribute("data-status-mark", status);
    await browserExpect(mark).toHaveAttribute("aria-hidden", "true");
    // The accessible name is the row's own text: its title and its state, in words.
    await browserExpect(rail().getByRole("button", { name: new RegExp(`${name.source}.*${word}`) })).toHaveCount(1);
    await browserExpect(row(name).locator("[data-row-state]")).toHaveText(word);
  }
});

it("a long kind and a long model, nested as deep as rows go in the narrowest rail, are cut; the state, the time, the background tag and the step are whole", async () => {
  const kind = "a-subagent-type-with-a-name-of-forty-chr";
  taskModel = "a-custom-model-with-a-very-long-identifier";
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: ["t0", "t1", "t2", "t3", "t4"].map((id, i) =>
    task(id, "local_agent", `Level ${i}`, { subagentType: kind, startedAt: Date.now() - 3_900_000, ...(i ? { parentTaskId: `t${i - 1}` } : {}), summary: "Reading a file" })) });
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const deepest = row(/Level 4/);
  await browserExpect(deepest.locator("[data-task-kind]")).toHaveText(kind);
  await browserExpect(deepest.locator("[data-row-model]")).toHaveText(taskModel);
  // The narrowest the rail can be dragged to (RAIL_MIN).
  await page.locator("#tasks-rail").evaluate((el) => { (el as HTMLElement).style.width = "280px"; });
  expect(await page.locator("#tasks-rail").evaluate((el) => el.getBoundingClientRect().width)).toBe(280);
  const seen = await deepest.evaluate((li) => {
    const box = li.querySelector("[data-row-meta]")!.getBoundingClientRect();
    // Whole: drawn, inside the small line's box, and none of its own text cut.
    const text = (el: Element) => { const range = document.createRange(); range.selectNodeContents(el); return range.getBoundingClientRect().width; };
    const whole = (selector: string) => { const el = li.querySelector<HTMLElement>(selector)!; const r = el.getBoundingClientRect();
      return r.width > 0 && r.left >= box.left - 1 && r.right <= box.right + 1 && r.top >= box.top - 1 && r.bottom <= box.bottom + 1 && text(el) <= r.width + 1; };
    const cut = (selector: string) => { const el = li.querySelector<HTMLElement>(selector)!; return el.scrollWidth > el.clientWidth; };
    return { state: whole("[data-row-state]"), time: whole("[data-row-time]"), timeText: li.querySelector("[data-row-time]")!.textContent, background: whole("[data-testid=task-background]"),
      kindCut: cut("[data-task-kind]"), modelCut: cut("[data-row-model]"), step: li.querySelector("[data-row-detail]")!.getBoundingClientRect().height > 0,
      inRow: box.right <= li.getBoundingClientRect().right };
  });
  expect(seen).toEqual({ state: true, time: true, timeText: "1h 05m", background: true, kindCut: true, modelCut: true, step: true, inRow: true });
});

it("the small watchers switch sits its thumb the same 1px in from either end, on and off", async () => {
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [task("w1", "monitor", "Watch the CI run", { ambient: true })] });
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const toggle = rail().getByRole("switch");
  await browserExpect(toggle).toBeVisible();
  // Thumb travel is a transition: read the gaps once it has stopped.
  const gaps = async () => {
    await page.waitForTimeout(300);
    return toggle.evaluate((track) => {
      const outer = track.getBoundingClientRect(), thumb = track.querySelector("[data-slot=switch-thumb]")!.getBoundingClientRect();
      const border = parseFloat(getComputedStyle(track).borderLeftWidth);
      return { left: Math.round((thumb.left - outer.left - border) * 2) / 2, right: Math.round((outer.right - border - thumb.right) * 2) / 2 };
    });
  };
  const off = await gaps();
  expect(off.left).toBe(1);
  await toggle.click();
  await browserExpect(toggle).toHaveAttribute("data-state", "checked");
  const on = await gaps();
  expect(on.right).toBe(1);
  expect(on.left).toBe(off.right);
});

it("text with its own colour inside a shimmering line shimmers with it, not as a solid island", async () => {
  const colours = await page.evaluate(() => {
    const line = document.createElement("span");
    line.className = "shimmer";
    line.innerHTML = 'Reading <b class="text-foreground">notes.md</b> for <span class="inline-block text-muted-foreground"><i>s3</i></span>';
    document.body.append(line);
    const out = { line: getComputedStyle(line).color, child: getComputedStyle(line.querySelector("b")!).color,
      own: getComputedStyle(document.body).color,
      // A pill is a box of its own, above the sweep: it keeps its colour.
      pill: getComputedStyle(line.querySelector("i")!).color, above: getComputedStyle(line.querySelector("span")!).zIndex };
    line.remove();
    return out;
  });
  expect(colours.line).not.toBe(colours.own);
  expect(colours.child).toBe(colours.line);
  expect(colours.pill).not.toBe(colours.line);
  expect(colours.above).toBe("1");
});

it("what loops while something runs is a transform or a fade: anything else repaints the page every frame, for hours", async () => {
  const { loops, wider } = await page.evaluate(() => {
    const box = document.createElement("div");
    box.innerHTML = '<span class="shimmer">Working</span><div class="flex" data-slot="trace-line" data-status="running"><span data-slot="trace-title">Read notes.md</span></div><i class="animate-mark"></i><i class="status-breathe"></i>';
    box.style.cssText = "overflow: auto; width: 100px";
    document.body.append(box);
    for (const a of box.getAnimations({ subtree: true })) { a.pause(); a.currentTime = 1_890; } // The veil at its furthest right.
    const wider = box.scrollWidth - box.clientWidth;
    const loops = box.getAnimations({ subtree: true }).map((a) => ({ name: (a as CSSAnimation).animationName,
      moves: [...new Set((a.effect as KeyframeEffect).getKeyframes().flatMap((k) => Object.keys(k)))].filter((k) => !["offset", "computedOffset", "easing", "composite"].includes(k)).sort() }));
    box.remove();
    return { loops, wider };
  });
  expect(wider, "the veil gives what it is in nothing to scroll to").toBe(0);
  expect(loops.map((l) => l.name).sort()).toEqual(["mark-draw", "shimmer", "shimmer", "status-breathe"]);
  expect(loops.flatMap((l) => l.moves).filter((property) => property !== "transform" && property !== "opacity")).toEqual([]);
});

it("the veil over a shimmering text has the colour it lies on: on the page, a card and the sidebar, under the pointer and pressed", async () => {
  const ROUNDING = 3; // Two tints and the veil, each rounded to 8 bits. The page's colour under a card's veil is 6 off.
  const reader = await browser.newPage();
  /** The most any pixel differs from the first one, in one channel. */
  const spread = async (png: Buffer) => reader.evaluate(async (data) => {
    const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
    const context = new OffscreenCanvas(image.width, image.height).getContext("2d")!;
    context.drawImage(image, 0, 0);
    const { data: pixels } = context.getImageData(0, 0, image.width, image.height);
    let most = 0;
    for (let i = 0; i < pixels.length; i++) most = Math.max(most, Math.abs(pixels[i]! - pixels[i % 4]!));
    return most;
  }, png.toString("base64"));
  for (const colorScheme of ["dark", "light"] as const) for (const [place, width] of [["page", 1280], ["card", 1280], ["#sidebar", 1280], ["#sidebar", 390]] as const) {
    await page.setViewportSize({ width, height: 800 });
    await page.emulateMedia({ colorScheme });
    await page.reload(); // Not in the middle of the theme's own change.
    await browserExpect(page.locator("#sidebar")).toBeAttached();
    // A row with nothing written in it: all there is to see is the veil.
    await page.evaluate((place) => {
      const holder = document.createElement("div");
      holder.id = "veil-check";
      holder.className = place === "card" ? "bg-card" : place === "page" ? "bg-background" : document.querySelector(place)!.className;
      holder.style.cssText = "position: fixed; inset: 0 auto auto 0; z-index: 9999; width: 300px; height: 100px; padding: 10px; translate: none; transform: none;";
      holder.innerHTML = '<button type="button" data-press="row" class="flex w-full p-3 transition-[background-color,opacity] duration-200 hover:bg-foreground/[0.06]"><span class="shimmer" style="width: 200px">&nbsp;</span></button>';
      document.body.append(holder);
      for (const a of holder.getAnimations({ subtree: true })) { a.pause(); a.currentTime = 1_000; }
    }, place);
    const row = page.locator("#veil-check button"), at = `${place} ${width} ${colorScheme}`;
    const box = (await row.boundingBox())!, clip = { x: box.x + 6, y: box.y + 6, width: box.width - 12, height: box.height - 12 };
    await page.mouse.move(700, 700);
    expect(await spread(await page.screenshot({ clip })), at).toBeLessThanOrEqual(ROUNDING);
    // Early in the hover's fade, then after it.
    await row.hover();
    await page.locator("#veil-check").evaluate((el) => { for (const a of el.getAnimations({ subtree: true })) if (a instanceof CSSTransition) { a.pause(); a.currentTime = 20; } });
    expect(await spread(await page.screenshot({ clip })), `${at}, fading in`).toBeLessThanOrEqual(ROUNDING);
    await page.locator("#veil-check").evaluate((el) => { for (const a of el.getAnimations({ subtree: true })) if (a instanceof CSSTransition) a.finish(); });
    expect(await spread(await page.screenshot({ clip })), `${at}, hovered`).toBeLessThanOrEqual(ROUNDING);
    await page.mouse.down();
    expect(await spread(await page.screenshot({ clip })), `${at}, pressed`).toBeLessThanOrEqual(ROUNDING);
    await page.mouse.up();
    await page.locator("#veil-check").evaluate((el) => el.remove());
  }
  await reader.close();
});

it("the veil's colour fades in the time the row's does: a task's, and a step's in the chat", async () => {
  const times = await page.evaluate(() => {
    const box = document.createElement("div");
    box.innerHTML = '<button class="transition-[background-color,opacity] duration-200"><span class="shimmer">a</span></button><button data-slot="trace-collapsible-trigger" class="transition-colors"><span data-slot="trace-line" data-status="running"><span data-slot="trace-title">b</span></span></button>';
    document.body.append(box);
    const time = (el: Element) => { const style = getComputedStyle(el); return `${style.transitionDuration.split(",")[0]} ${style.transitionTimingFunction.split(/,(?! )|(?<=\)),/)[0]}`; };
    const out = [...box.querySelectorAll("button")].map((row) => [time(row), time(row.querySelector(".shimmer, [data-slot=trace-title]")!)]);
    box.remove();
    return out;
  });
  for (const [row, veil] of times) expect(veil).toBe(row);
  expect(times[0]![0]).not.toBe(times[1]![0]);
});

it("a compaction's notice fits the narrow sidebar (≤800px) instead of starting off the screen's left edge", async () => {
  await page.setViewportSize({ width: 720, height: 800 });
  channel.events.publish({ type: "compact", request: { requestId: "r1", state: "declined", at: Date.now() } });
  const notice = page.locator("#sidebar [role=status]").filter({ hasText: "Tasks were running" });
  await browserExpect(notice).toBeVisible();
  const fit = await notice.evaluate((note) => {
    const side = note.closest("#sidebar")!.getBoundingClientRect(), box = note.getBoundingClientRect();
    return { inside: box.left >= side.left && box.right <= side.right, sidebar: Math.round(side.width) };
  });
  expect(fit).toEqual({ inside: true, sidebar: 204 });
});
