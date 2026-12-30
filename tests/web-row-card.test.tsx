// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RowCard } from "../web/src/row-card.js";
import { i18n } from "../web/src/i18n/index.js";
import type { WebSubsession } from "../src/web/protocol.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The card beside a row of the Tasks rail: what the row's two lines cut short.
let host: HTMLElement;
let root: Root;
let asked: string[];
let plan: { text: string; status: "in_progress" | "pending" | "left" }[] | undefined;
let revision = 1;
beforeEach(async () => {
  await i18n.changeLanguage("en");
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  asked = []; plan = undefined; revision = 1;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => { asked.push(String(url)); return new Response(JSON.stringify({ plan, revision }), { status: 200, headers: { "content-type": "application/json" } }); }));
});
afterEach(async () => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); await i18n.changeLanguage("en"); });

const task = (over: Partial<WebSubsession> = {}): WebSubsession => ({ id: "s7", title: "Retry offline pack downloads", status: "active", working: true,
  model: "claude-opus-5-5", createdAt: 1, lastActivityAt: Date.now() - 5 * 24 * 3_600_000 - 60_000, activeMs: 0, revision: 1, writable: true, ...over });
const card = async (over: Partial<WebSubsession> = {}) => {
  await act(async () => { root.render(<RowCard task={task(over)} tone="text-primary" />); });
  const one = (selector: string) => host.querySelector<HTMLElement>(selector);
  return { one, text: () => (host.textContent ?? "").replace(/\s+/g, " ") };
};
const long = "Look at the merged table and check the six points in the notes: the duplicate charge in March, the two foreign fees that need receipts, and whether last year's numbers are worth another pass.\nThen say which of the three cards to close.";

it("says what a task asks whole, however long, under its whole title and its state, id, model and group", async () => {
  const title = "Reconcile the statements of all three cards into one table, in English, with every fee explained";
  const { one } = await card({ id: "s41", title, status: "finished", working: false, ownerAction: long, reportSeq: 1, group: { sessionId: "g1", title: "Book club" } });
  expect(one("[data-card-title]")!.textContent).toBe(title);
  expect(one("[data-card-ask]")!.textContent).toBe(`Yours to do${long}`);
  expect(one("[data-card-ask]")!.innerHTML).not.toMatch(/truncate|line-clamp|fade-end/);
  // One line: the time as short as the row has it, the moment itself on hover; the group's name is what gives way.
  expect(one("[data-card-facts]")!.textContent).toBe("Needs you · s41 · Opus 5.5 · In Book club · 5d ago");
  expect(one("[data-card-facts]")!.className).toContain("whitespace-pre");
  expect(one("[data-card-facts] time")!.title).toMatch(/^[A-Z][a-z]{2} \d+, \d{4}, /);
  expect((await card({ backend: "acp", agent: "Codex", model: "gpt-6-luna", status: "finished", working: false })).text()).toContain(" · Codex gpt-6-luna · ");
  // A task that is over has no plan to read.
  expect(asked).toEqual([]);
  expect(one("[data-card-plan]")).toBeNull();
  expect((await card({ working: true })).one("[data-card-facts]")!.textContent).toBe("Working · s7 · Opus 5.5 · Active now");
});

it("shows the step the list has at once, then the plan read for it: how many are done, the one it is on, the next three, and how many more", async () => {
  let answer!: () => void;
  vi.stubGlobal("fetch", vi.fn((url: string) => { asked.push(String(url)); return new Promise<Response>((resolve) => { answer = () => resolve(new Response(JSON.stringify({ plan, revision }), { status: 200, headers: { "content-type": "application/json" } })); }); }));
  plan = ["Run the suite", "Read the failures", "Fix the first", "Fix the second", "Open the pull request", "Report"].map((text, i) => ({ text, status: i === 0 ? "in_progress" as const : "pending" as const }));
  const { one } = await card({ step: "Run the suite", progress: { done: 2, total: 8 } });
  const steps = () => [...one("[data-card-plan]")!.querySelectorAll("li")].map((li) => `${li.dataset.look}: ${li.lastElementChild!.textContent}`);
  expect(asked).toEqual([expect.stringMatching(/\/api\/v1\/subsessions\/s7\?groups=1&projects=1$/)]);
  expect(one("[data-card-plan]")!.textContent).toContain("2 steps done");
  expect(steps()).toEqual(["running: Run the suite"]);
  await act(async () => { answer(); });
  expect(steps()).toEqual(["running: Run the suite", "pending: Read the failures", "pending: Fix the first", "pending: Fix the second"]);
  expect(one("[data-card-plan]")!.textContent).toContain("2 more steps after these");
  // Opened again, the steps last read are there before the answer.
  act(() => root.unmount());
  root = createRoot(host);
  await card({ step: "Run the suite", progress: { done: 2, total: 8 } });
  expect(steps()).toHaveLength(4);
  // Not when the task has moved on since: then the row's own step, until the new steps are read, and for good if they cannot be.
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
  act(() => root.unmount());
  root = createRoot(host);
  await card({ step: "Read the failures", progress: { done: 3, total: 8 }, revision: 2 });
  expect(steps()).toEqual(["running: Read the failures"]);
  expect(one("[data-card-plan]")!.textContent).toContain("3 steps done");
});

it("a task at work again before it has a new plan shows the last one's steps as not done, and counts none of them as ahead", async () => {
  plan = ["Left one", "Left two", "Left three", "Left four", "Left five"].map((text) => ({ text, status: "left" as const }));
  const { one } = await card({ id: "s8", working: true });
  expect([...one("[data-card-plan]")!.querySelectorAll("li")].map((li) => li.dataset.look)).toEqual(["left", "left", "left"]);
  expect(one("[data-card-plan]")!.textContent).not.toMatch(/more step/);
});

it("says what came of a task that is over, and has each pull request as a link with its title", async () => {
  const { one, text } = await card({ status: "finished", working: false, result: "**Both retries land;** the third was not needed.", step: "An old step",
    pullRequests: [{ url: "https://github.com/acme/app/pull/12", provider: "github", number: 12, state: "merged", title: "Retry a stalled download" },
      { url: "https://github.com/acme/app/pull/14", provider: "github", number: 14, state: "open", ci: "failed" }, { url: "javascript:alert(1)", provider: "github", number: 15 }] });
  expect(one("[data-card-result]")!.textContent).toBe("Both retries land; the third was not needed.");
  expect(text()).not.toContain("An old step");
  const links = [...host.querySelectorAll<HTMLAnchorElement>('[data-testid="card-pull-requests"] a')];
  expect(links.map((a) => [a.getAttribute("href"), a.target, a.textContent])).toEqual([["https://github.com/acme/app/pull/12", "_blank", "#12Retry a stalled download"], ["https://github.com/acme/app/pull/14", "_blank", expect.stringMatching(/^#14acme\/app/)]]);
  expect(links[1]!.getAttribute("aria-label")).toBe("Pull request #14, open, CI failed");
});

it("is in Chinese where the page is", async () => {
  await i18n.changeLanguage("zh-Hans");
  plan = ["一", "二", "三", "四", "五"].map((text, i) => ({ text, status: i === 0 ? "in_progress" as const : "pending" as const }));
  const working = await card({ id: "s9", step: "一", progress: { done: 1, total: 6 }, working: false });
  expect(working.text()).toContain("后面还有 1 步");
  expect(working.one("[data-card-facts] time")!.textContent).toBe("5天前");
  const asking = await card({ id: "s10", status: "finished", working: false, ownerAction: "看一下", reportSeq: 1 });
  expect(asking.one("[data-card-ask]")!.textContent).toBe("要你做的看一下");
});
