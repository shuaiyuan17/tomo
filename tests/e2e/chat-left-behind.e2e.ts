import { expect, it, vi } from "vitest";
import { expect as browserExpect } from "@playwright/test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { SessionStore, mockConfig, mockSdk } from "../helpers/agent-harness.js";
import { agent, page, useChatPage } from "./chat-harness.js";
import { watchBus } from "../../src/watch/bus.js";

/** What a turn left behind, as rows under its reply: many of them, a failed one, opened by keyboard, while the turn runs, and as older messages load. CHAT_MOTION_BROWSER=webkit runs them in the engine Safari uses. Shared setup: chat-harness.ts. */
useChatPage();

type Call = { id: string; tool: string; input: object; out: string; failed?: boolean };
const I = "mcp__tomo-internal__";
const spawn = (id: string, title: string): Call => ({ id, tool: "task_spawn", input: { title, brief: `Do ${title}` }, out: `Started ${id} (active). Its messages show as [${id} · ${title}].` });
const add = (id: string, title: string): Call => ({ id, tool: "todo_add", input: { title, next: "look", waiting_on: "me", review_in: "1d" }, out: `Added ${id} ${title} · next: look · waiting on me · review Nov 15` });
const send = (id: string, message: string, failed = false): Call => ({ id, tool: "send_message", input: { target: `telegram:-${id}`, mode: "direct", message }, out: failed ? "send_message failed: the bot was removed from this chat." : "OK (direct).", failed });
/** More than the two lines a message has on its row. */
const LONG_WORDS = "On my way, and bringing the maps. ".repeat(12).trim();
const bash = (id: string, description: string): Call => ({ id, tool: "Bash", input: { command: "true", description }, out: "ok" });
const called = ({ id, tool, input }: Call) => ["assistant", { type: "tool_use", id, name: tool === "Bash" ? tool : I + tool, input }] as const;
const returned = ({ id, out, failed }: Call) => ["user", { type: "tool_result", tool_use_id: id, content: out, ...(failed ? { is_error: true } : {}) }] as const;
const line = ([role, content]: readonly [string, object], at: number) =>
  JSON.stringify({ type: role, isSidechain: false, timestamp: new Date(at).toISOString(), message: { role, content: [content] } }) + "\n";

const history = () => page.getByLabel("Conversation history");
const input = () => page.getByRole("textbox", { name: "Message Tomo" });
const rows = () => history().locator("[data-slot=left-behind] li[data-left]");
const names = () => rows().locator("[data-slot=left-name]").evaluateAll((all) => all.map((el) => [...el.childNodes].filter((n) => !(n as Element).classList?.contains("sr-only")).map((n) => n.textContent).join("")));
const shot = async (name: string) => { if (!process.env.CHAT_LEFT_SHOTS) return; await page.screenshot({ path: resolve(process.env.CHAT_LEFT_SHOTS, `${name}.png`) }); };
const newStore = () => new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
/** A recorded conversation: its messages, and the calls made in it, a tenth of a second each. */
function record(messages: Array<[role: "user" | "assistant", content: string, at: number]>, calls: Array<[Call, at: number]>): void {
  const store = newStore();
  store.setSdkSessionId("dm:owner", "sdk-left");
  for (const [role, content, timestamp] of messages) store.append("dm:owner", { role, channel: "web", content, timestamp });
  mkdirSync(mockConfig.sdkSessionsDir, { recursive: true });
  writeFileSync(resolve(mockConfig.sdkSessionsDir, "sdk-left.jsonl"), calls.map(([call, at]) => line(called(call), at) + line(returned(call), at + 100)).join(""));
}

it("a turn that did twelve things: the failed one first and red, one row a kind, words sent out in full; the same after a reload, and across a phone's width", async () => {
  const t = Date.now() - 60_000;
  const long = "Saturday at nine in the Kehoe Beach car park, two miles there and back, dogs on a lead are welcome. ".repeat(4);
  const calls = [bash("b1", "Look at the list"), add("t-1", "Call the vet"), spawn("s1", "Collect the changes"), add("t-2", "Pay the rent"), send("7", long), spawn("s2", "Compare the movers"), add("t-3", "Water the plants"),
    send("8", "See you there", true), add("t-4", "Book the table"), send("9", "On my way"), spawn("s3", "Sort the photos"), add("t-5", "Post the parcel"), spawn("s4", "Plan the walk")];
  record([["user", "Tidy up the day.", t], ["assistant", "All tidied.", t + 20_000]], calls.map((call, i) => [call, t + 1_000 * (i + 1)]));
  await page.reload();
  const shown = ["Not sent to telegram:-8", "To-dos5", "Tasks4", "To telegram:-7", "To telegram:-9"];
  await browserExpect.poll(names).toEqual(shown);
  // Under the reply; the command above it.
  const at = (text: string) => history().getByText(text).first().evaluate((el) => el.getBoundingClientRect().top);
  expect(await at("Look at the list")).toBeLessThan(await at("All tidied."));
  expect(await at("All tidied.")).toBeLessThan(await at("the bot was removed"));
  await browserExpect(rows().first()).toHaveAttribute("data-failed", "true");
  await browserExpect(rows().first()).toContainText("the bot was removed from this chat.");
  // One line each, as wide as its words; what was sent to somebody has two lines.
  const boxes = () => rows().evaluateAll((all) => all.map((el) => { const { width, height } = el.getBoundingClientRect(); return { width: Math.round(width), height: Math.round(height), column: Math.round(el.parentElement!.clientWidth) }; }));
  const wide = await boxes();
  expect(wide.map(({ height }) => height > 40)).toEqual([false, false, false, true, false]);
  for (const [i, { width, column }] of wide.entries()) if (i !== 3) expect(width, shown[i]).toBeLessThan(column - 40);
  await shot("twelve");
  await page.reload();
  await browserExpect.poll(names).toEqual(shown);
  expect(await boxes()).toEqual(wide);
  await page.setViewportSize({ width: 390, height: 844 });
  await browserExpect.poll(async () => (await boxes()).every(({ width, column }) => width === column)).toBe(true);
  for (const { height } of await boxes()) expect(height).toBeLessThanOrEqual(76);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

/** (Safari on a Mac goes to buttons with Option held, unless set otherwise.) */
const tab = process.env.CHAT_MOTION_BROWSER === "webkit" ? "Alt+Tab" : "Tab";
it("the keyboard goes from row to row, opens one under itself and closes it; its raw data is at its end; one with nothing to add is no stop", async () => {
  const t = Date.now() - 60_000;
  record([["user", "Two things.", t], ["assistant", "Done.", t + 9_000]], [[add("t-1", "Call the vet"), t + 1_000], [send("8", "Short"), t + 1_500], [send("7", LONG_WORDS), t + 2_000]]);
  await page.reload();
  await browserExpect(rows()).toHaveCount(3);
  const [first, second, third] = [rows().nth(0), rows().nth(1), rows().nth(2)];
  // All of it is on its row.
  await browserExpect(second).toContainText("Short");
  await browserExpect(second.getByRole("button")).toHaveCount(0);
  const opener = first.getByRole("button", { name: /^Added a to-do: Call the vet/ });
  await opener.focus();
  await page.keyboard.press(tab);
  await browserExpect(third.getByRole("button", { name: /To telegram:-7 On my way/ })).toBeFocused();
  await page.keyboard.press(`Shift+${tab}`);
  await browserExpect(opener).toBeFocused();
  const narrow = (await first.boundingBox())!, below = (await second.boundingBox())!;
  await page.keyboard.press("Enter");
  await browserExpect(opener).toHaveAttribute("aria-expanded", "true");
  await browserExpect(first.getByRole("group", { name: /^Added a to-do: Call the vet/ })).toContainText("review Nov 15");
  // Once it has opened all the way: the row below has gone down by as much as this one grew.
  const grown = async () => (await first.boundingBox())!.height - narrow.height;
  await browserExpect.poll(async () => { const by = await grown(); await page.waitForTimeout(100); return by > 20 && by === await grown(); }).toBe(true);
  const opened = (await first.boundingBox())!;
  await shot("opened");
  expect(opened.y).toBeCloseTo(narrow.y, 0);
  expect(opened.width).toBeGreaterThan(narrow.width + 40);
  expect((await second.boundingBox())!.y - below.y).toBeCloseTo(opened.height - narrow.height, 0);
  // The next stop is the raw data, out of sight until now.
  await page.keyboard.press(tab);
  await browserExpect(first.getByRole("button", { name: "Raw data" })).toBeFocused();
  await page.keyboard.press("Enter");
  await browserExpect(first.locator("[data-slot=activity-raw]")).toContainText("mcp__tomo-internal__todo_add");
  await opener.focus();
  await page.keyboard.press("Space");
  await browserExpect(opener).toHaveAttribute("aria-expanded", "false");
  await browserExpect(first.getByRole("button", { name: "Raw data" })).toHaveCount(0);
  await browserExpect.poll(async () => (await first.boundingBox())!.width).toBeCloseTo(narrow.width, 0);
});

it("a sentence the column cuts opens to the whole of it, and where it fits there is nothing to open; opening and closing, the row's name stays put and no frame jumps", async () => {
  const t = Date.now() - 60_000, note = "Use the cheaper model from the next step on, and one sentence a change";
  record([["user", "Tell it.", t], ["assistant", "Told.", t + 9_000]], [[{ id: "n1", tool: "task_message", input: { id: "s13", text: note }, out: "Passed to s13." }, t + 1_000], [send("7", LONG_WORDS), t + 2_000]]);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.reload();
  const row = rows().first(), opener = row.locator("[data-slot=left-row]");
  await browserExpect(row).toContainText(note);
  await browserExpect(row.getByRole("button")).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await browserExpect(row.getByRole("button")).toHaveCount(1);
  for (const open of [true, false]) {
    const { eased, before, frames } = await opener.evaluate((button, open) => new Promise<{ eased: string[]; before: number; frames: { name: number; line: number; text: number }[] }>((done) => {
      const li = button.closest("li")!, line = button.parentElement!, frames: { name: number; line: number; text: number }[] = [], before = line.getBoundingClientRect().height;
      const height = (el: Element | null) => el?.getBoundingClientRect().height ?? 0;
      // The name from the row's own top: the chat may be scrolling with what grows at its end.
      const read = () => frames.push({ name: li.querySelector("[data-slot=left-name]")!.getBoundingClientRect().top - li.getBoundingClientRect().top, line: height(line), text: height(li.querySelector(".motion-reveal")) });
      // Read as the row changes: a machine that drops frames can be past it by the next one.
      let eased: string[] = [];
      new MutationObserver((_, seen) => { seen.disconnect(); eased = line.getAnimations().flatMap((a) => (a.effect as KeyframeEffect).getKeyframes().map((k) => String(k.height))); })
        .observe(li, { attributes: true, attributeFilter: ["data-open"] });
      read(); (button as HTMLElement).click();
      const still = () => (li.getAttribute("data-open") === "true") === open && !li.querySelector("[data-moving]") && !line.getAnimations().length;
      const tick = () => { read(); if (frames.length > 240 || (frames.length > 10 && still())) done({ eased, before, frames }); else requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
    }), open);
    const told = frames.map((f) => `${f.line.toFixed(1)}+${f.text.toFixed(1)}`).join(" "), end = frames.at(-1)!;
    for (const { name } of frames) expect(name, told).toBeCloseTo(frames[0]!.name, 0);
    // The line under the name goes as the text below it comes: from the height it had to the one it gets, each one way only.
    expect(Math.abs(end.line - before), told).toBeGreaterThan(10);
    expect(eased.map(parseFloat).map(Math.round), told).toEqual([Math.round(before), Math.round(end.line)]);
    const way = open ? 1 : -1;
    frames.slice(1).forEach((f, i) => {
      expect((f.line - frames[i]!.line) * -way, told).toBeGreaterThan(-1);
      expect((f.text - frames[i]!.text) * way, told).toBeGreaterThan(-1);
    });
    if (open) { await browserExpect(row.locator("[data-slot=left-text]")).toHaveText(note); await browserExpect(row.locator("[data-slot=left-words]")).toHaveCount(0); }
    else await browserExpect(row.locator("[data-slot=left-words]")).toHaveText(note);
  }
});

const pause = (ms = 30) => new Promise((done) => setTimeout(done, ms));
/** The running turn's own transcript, a line at a time. */
async function wrote(entry: readonly [string, object]): Promise<void> {
  await pause();
  mkdirSync(mockConfig.sdkSessionsDir, { recursive: true });
  appendFileSync(resolve(mockConfig.sdkSessionsDir, "mock-sdk-session-123.jsonl"), line(entry, Date.now()));
  watchBus.publish({ type: "tool.start", ts: Date.now(), sessionKey: "dm:owner", tool: "Bash" } as never);
}
async function does(call: Call): Promise<void> { await wrote(called(call)); await wrote(returned(call)); }
async function says(text: string): Promise<void> {
  await pause();
  mockSdk.queryControllers.at(-1)!.pushEvent({ type: "assistant", parent_tool_use_id: null, timestamp: new Date().toISOString(), message: { content: [{ type: "text", text }] } });
}
/** A turn first, so the conversation has its SDK session; the next one's end is in the test's hands. */
async function begin(): Promise<(text: string) => void> {
  mockSdk.responseFn = () => "Good morning.";
  await input().fill("Morning"); await input().press("Enter");
  await browserExpect(page.locator(".feedback .sr-only")).toHaveText(/Completed/);
  let answer!: (text: string) => void;
  mockSdk.responseFn = () => new Promise<string>((done) => { answer = done; });
  return (text) => answer(text);
}
/** Every glide the chat starts waits at its first moment, for the test to move by hand (`to`): nothing here depends on how fast frames come. */
async function holdGlides(): Promise<void> {
  await page.addInitScript(() => {
    const w = window as typeof window & { held$: Animation[] }; w.held$ = [];
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (this: Element, ...args: Parameters<typeof animate>) {
      const animation = animate.apply(this, args);
      if (this.matches("[data-slot=left-behind], [data-slot=left-behind] *") || (args[0] as Keyframe[])[0]?.clipPath || this.matches("[data-slot=chat-row-box], [data-slot=composer-frame]")) {
        w.held$.push(animation);
        queueMicrotask(() => { animation.pause(); animation.currentTime = 0; });
      }
      return animation;
    };
  });
  await page.reload();
  await browserExpect(history()).toContainText("Good morning.");
  await page.waitForTimeout(700); // wait-ok: what comes as a conversation opens is simply there, for a time the page sets (OPENING_MS)
}
const to = (ms: number) => page.evaluate((ms) => { for (const animation of (window as typeof window & { held$: Animation[] }).held$) if (animation.playState !== "idle") animation.currentTime = Math.min(ms, Number(animation.effect!.getComputedTiming().endTime)); }, ms);
/** Every glide is over, also those that begin with the next frame: what has just come is laid out by then. */
const settle = () => page.evaluate(async () => {
  const held = () => (window as typeof window & { held$: Animation[] }).held$.filter((animation) => animation.playState !== "idle" && animation.playState !== "finished");
  const frame = () => new Promise((done) => requestAnimationFrame(done));
  do { for (const animation of held()) animation.finish(); await frame(); await frame(); } while (held().length);
});
/** The last block of rows, and how far down the words above it are uncovered. */
const place = () => page.evaluate(() => {
  const box = [...document.querySelectorAll("[data-slot=left-behind]")].at(-1)!, above = box.previousElementSibling as HTMLElement;
  const covered = Number(/inset\(\S+ \S+ ([\d.-]+)px/.exec(getComputedStyle(above).clipPath)?.[1] ?? 0);
  const { top } = above.getBoundingClientRect();
  return { rows: box.getBoundingClientRect().top, wordsTop: top, wordsEnd: above.getBoundingClientRect().bottom - Math.max(0, covered) };
});
const reply = "Here is the plan.\n\n- The parking is with a task\n- The card is on the list\n- The club knows when to come";

it("words that come in above the rows push them down smoothly and never lie under them; recorded, everything stays where it is", async () => {
  const finish = await begin();
  await holdGlides();
  await input().fill("Line up tomorrow"); await input().press("Enter");
  await browserExpect(page.locator("[data-slot=thinking-dots]")).toBeVisible();
  await does(spawn("s1", "Book the parking"));
  await does(send("7", "Meet at nine"));
  await browserExpect.poll(names).toEqual(["Book the parking", "To telegram:-7"]);
  await settle();
  const was = await place();

  await says(reply);
  await browserExpect(history()).toContainText("The club knows when to come");
  await browserExpect.poll(() => page.evaluate(() => (window as typeof window & { held$: Animation[] }).held$.some((a) => a.playState === "paused"))).toBe(true);
  const path = [await place()];
  for (const ms of [30, 60, 100, 160, 240]) { await to(ms); path.push(await place()); }
  await settle();
  const rest = await place();
  // From where they were, one way, to under the words; the words stand still.
  expect(Math.abs(path[0]!.rows - was.rows)).toBeLessThanOrEqual(1);
  expect(rest.rows - was.rows).toBeGreaterThan(100);
  for (const [i, { rows: top, wordsTop, wordsEnd }] of [...path, rest].entries()) {
    expect(wordsEnd, `uncovered at ${i}`).toBeLessThanOrEqual(top + 0.5);
    expect(Math.abs(wordsTop - rest.wordsTop), `words at ${i}`).toBeLessThanOrEqual(12.5); // (They fade in from a little lower: `.motion-enter`.)
    if (i) expect(top).toBeGreaterThanOrEqual((path[i - 1] ?? path.at(-1)!).rows - 0.5);
  }
  expect(path[2]!.rows).toBeGreaterThan(was.rows + 10);
  expect(path[2]!.rows).toBeLessThan(rest.rows - 10);

  // Half a reply, then more work: it goes under the same rows' roof, and the words before it do not move.
  await does(add("t-1", "Take the card"));
  await browserExpect.poll(names).toEqual(["Book the parking", "To telegram:-7", "Take the card"]);
  await settle();
  expect(Math.abs((await place()).rows - rest.rows)).toBeLessThanOrEqual(1);
  await does(bash("b1", "Check the weather"));
  await browserExpect(history()).toContainText("Check the weather");
  await says("It will be dry.");
  await browserExpect(history()).toContainText("It will be dry.");
  await settle();
  const before = await place(), shown = await names();
  await shot("running");

  finish("NO_REPLY");
  await browserExpect(history().getByText("Reply in progress")).toHaveCount(0);
  await settle();
  expect(await names()).toEqual(shown);
  expect(Math.abs((await place()).rows - before.rows)).toBeLessThanOrEqual(1);
  await shot("recorded");
  await page.reload();
  await browserExpect.poll(names).toEqual(shown);
  await browserExpect.poll(async () => Math.abs((await place()).rows - before.rows)).toBeLessThanOrEqual(1);
});

it("in a chat that fills its view the rows stay where they are on screen, and the words come up above them", async () => {
  const store = newStore(), t = Date.now() - 3_600_000;
  for (let i = 0; i < 30; i++) store.append("dm:owner", { role: i % 2 ? "assistant" : "user", channel: "web", timestamp: t + i * 60_000, content: `Line ${i}` });
  await begin();
  await holdGlides();
  await input().fill("Line up tomorrow"); await input().press("Enter");
  await browserExpect(page.locator("[data-slot=thinking-dots]")).toBeVisible();
  await does(spawn("s1", "Book the parking"));
  await browserExpect.poll(names).toEqual(["Book the parking"]);
  await settle();
  const was = await place();
  await says(reply);
  await browserExpect(history()).toContainText("The club knows when to come");
  await browserExpect.poll(() => page.evaluate(() => (window as typeof window & { held$: Animation[] }).held$.some((a) => a.playState === "paused"))).toBe(true);
  for (const ms of [0, 40, 90, 160, 300]) {
    await to(ms);
    const { rows: top, wordsEnd } = await place();
    expect(Math.abs(top - was.rows), `rows at ${ms}`).toBeLessThanOrEqual(1.5);
    expect(wordsEnd).toBeLessThanOrEqual(top + 0.5);
  }
});

it("with reduced motion the rows are in their place at once", async () => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await begin();
  await holdGlides();
  await input().fill("Line up tomorrow"); await input().press("Enter");
  await does(spawn("s1", "Book the parking"));
  await browserExpect.poll(names).toEqual(["Book the parking"]);
  await says(reply);
  await browserExpect(history()).toContainText("The club knows when to come");
  await browserExpect(rows().first()).toHaveCSS("animation-name", "none");
  expect(await page.evaluate(() => (window as typeof window & { held$: Animation[] }).held$.length)).toBe(0);
  const { rows: top, wordsEnd } = await place();
  expect(top).toBeGreaterThan(wordsEnd);
});

it("a page of history that begins with a reply has all its turn did: loading earlier messages changes nothing in it", async () => {
  const t = Date.now() - 3_600_000;
  // The page read first is the last hundred: it begins with the reply.
  const messages = Array.from({ length: 111 }, (_, i): ["user" | "assistant", string, number] => [i % 2 ? "assistant" : "user", i === 11 ? "The oldest reply here." : `Line ${i}`, t + i * 10_000]);
  record(messages, [[spawn("s1", "Book the parking"), t + 101_000], [bash("b1", "Check the weather"), t + 103_000], [send("7", "Meet at nine"), t + 105_000]]);
  await page.reload();
  const row = history().locator("[data-message-id]").filter({ hasText: "The oldest reply here." });
  await browserExpect(row).toContainText("Meet at nine");
  await browserExpect(history().locator("[data-message-id]")).toHaveCount(100);
  const height = await row.evaluate((el) => el.getBoundingClientRect().height), text = await row.textContent();
  await page.getByRole("button", { name: "Load earlier" }).click();
  await browserExpect(history().locator("[data-message-id]")).toHaveCount(111);
  await page.waitForTimeout(300);
  expect(await row.textContent()).toBe(text);
  expect(await row.evaluate((el) => el.getBoundingClientRect().height)).toBe(height);
});

/** What stands in the chat from top to bottom: what was said, and each turn's rows as one. */
const standing = () => history().locator("article[id^=msg-], [data-slot=left-behind]").evaluateAll((all) => all.flatMap((el) => el.matches("[data-slot=left-behind]")
  ? [[...el.querySelectorAll("[data-slot=left-name]")].map((name) => name.lastChild!.textContent).join("+")]
  : [...el.querySelectorAll("p")].map((words) => words.textContent)));

it("the owner's turn, two silent ones, one that speaks up, the owner's again: each keeps its own rows where it did them, the same after a reload", async () => {
  await begin();
  const answers: Array<(text: string) => void> = [];
  mockSdk.responseFn = () => new Promise<string>((done) => { answers.push(done); });
  let turns = 0;
  /** One turn, begun by `start`: its prompt in the transcript as the CLI writes it, what it did, and what it said. */
  const turn = async (start: () => unknown, calls: Call[], answer: string) => {
    const before = answers.length, over = start();
    await expect.poll(() => answers.length).toBe(before + 1);
    await pause();
    appendFileSync(resolve(mockConfig.sdkSessionsDir, "mock-sdk-session-123.jsonl"),
      JSON.stringify({ type: "user", isSidechain: false, promptId: `p${++turns}`, timestamp: new Date().toISOString(), message: { role: "user", content: [{ type: "text", text: "…" }] } }) + "\n");
    for (const call of calls) await does(call);
    await browserExpect(rows().filter({ hasText: (calls.at(-1)!.input as { title: string }).title })).toHaveCount(1);
    answers.at(-1)!(answer);
    await over;
    await pause();
  };
  const asks = (text: string) => async () => { await input().fill(text); await input().press("Enter"); };
  mkdirSync(mockConfig.sdkSessionsDir, { recursive: true });
  await turn(asks("Line up tomorrow"), [spawn("s1", "Book the parking"), add("t-1", "Take the card")], "All lined up.");
  await browserExpect(history()).toContainText("All lined up.");
  await turn(() => agent.handleCronMessage("Look at the mail", "dm:owner"), [add("t-2", "Answer the club")], "NO_REPLY");
  await turn(() => agent.handleContinuity("Anything to do?"), [spawn("s2", "Sort the photos"), add("t-3", "Water the plants")], "NO_REPLY");
  // Nothing was said since: they stand under the owner's turn, each on its own.
  const silent = ["Answer the club", "Sort the photos+Water the plants"];
  await browserExpect.poll(async () => (await standing()).slice(-4)).toEqual(["All lined up.", "Book the parking+Take the card", ...silent]);
  await turn(() => agent.handleCronMessage("Watch the parcel", "dm:owner"), [add("t-4", "Fetch the parcel")], "The parcel has come.");
  await browserExpect(history()).toContainText("The parcel has come.");
  await turn(asks("And the walk?"), [spawn("s3", "Plan the walk")], "It is being planned.");
  await browserExpect(history()).toContainText("It is being planned.");
  const whole = ["Line up tomorrow", "All lined up.", "Book the parking+Take the card", ...silent, "The parcel has come.", "Fetch the parcel", "And the walk?", "It is being planned.", "Plan the walk"];
  await browserExpect.poll(async () => (await standing()).slice(-whole.length)).toEqual(whole);
  await shot("turns");
  await page.reload();
  await browserExpect.poll(async () => (await standing()).slice(-whole.length)).toEqual(whole);
});

it("a call in the running turn renders its own rows, none of the history's", async () => {
  const t = Date.now() - 3_600_000, turns = 8;
  const store = newStore();
  for (let i = 0; i < turns; i++) {
    store.append("dm:owner", { role: "user", channel: "web", content: `Ask ${i}`, timestamp: t + i * 60_000 });
    store.append("dm:owner", { role: "assistant", channel: "web", content: `First ${i}.\nThen ${i}.`, timestamp: t + i * 60_000 + 30_000, said: [{ start: 0, at: t + i * 60_000 + 10_000 }, { start: 9, at: t + i * 60_000 + 29_000 }] });
  }
  mkdirSync(mockConfig.sdkSessionsDir, { recursive: true });
  const past = (call: Call, at: number) => line(called(call), at) + line(returned(call), at + 100);
  writeFileSync(resolve(mockConfig.sdkSessionsDir, "mock-sdk-session-123.jsonl"), Array.from({ length: turns }, (_, i) =>
    past(add(`t-${i}`, `Thing ${i}`), t + i * 60_000 + 5_000) + past(bash(`b${i}`, `Step ${i}`), t + i * 60_000 + 20_000)).join(""));
  // React tells what it rendered: an element it made anew has new props.
  await page.addInitScript(() => {
    const w = window as typeof window & { renders$: Map<string, number>; __REACT_DEVTOOLS_GLOBAL_HOOK__: object }, props = new WeakMap<Element, unknown>();
    w.renders$ = new Map();
    w.__REACT_DEVTOOLS_GLOBAL_HOOK__ = { supportsFiber: true, inject: () => 1, onCommitFiberUnmount: () => undefined, onPostCommitFiberRoot: () => undefined, onCommitFiberRoot: () => {
      for (const el of document.querySelectorAll("[data-slot=left-behind], article[id^=msg-]")) {
        const now = (el as unknown as Record<string, unknown>)[Object.keys(el).find((key) => key.startsWith("__reactProps$"))!];
        if (props.get(el) === now) continue;
        props.set(el, now);
        const name = el.textContent.slice(0, 40);
        w.renders$.set(name, (w.renders$.get(name) ?? 0) + 1);
      }
    } };
  });
  await begin();
  await page.reload();
  await browserExpect(rows()).toHaveCount(turns);
  await input().fill("Line up tomorrow"); await input().press("Enter");
  await does(spawn("s1", "Book the parking"));
  await browserExpect(rows()).toHaveCount(turns + 1);
  await page.waitForTimeout(500);
  const rendered = () => page.evaluate(() => { const { renders$ } = window as typeof window & { renders$: Map<string, number> }; const all = [...renders$]; renders$.clear(); return all; });
  expect((await rendered()).length).toBeGreaterThan(turns * 3);
  for (const more of [2, 3, 4]) { await does(add(`t-9${more}`, `New ${more}`)); await browserExpect(rows()).toHaveCount(turns + more); }
  const after = await rendered();
  // The running turn's rows, for each of the calls; nothing said and no row before them.
  expect(after.map(([name]) => name)).toEqual([expect.stringContaining("Book the parking")]);
  expect(after[0]![1]).toBeGreaterThanOrEqual(3);
});
