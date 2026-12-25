// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WebCronJob, WebMcpView, WebSession } from "../src/web/protocol.js";

/** Each read answers from `answers` by path. */
const answers = new Map<string, unknown>();
vi.mock("../web/src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../web/src/api.js")>()),
  api: (path: string) => Promise.resolve(answers.get(path)),
}));
const { CronJobRow } = await import("../web/src/study-cron.js");
const { describeSchedule } = await import("../web/src/cron-schedule.js");
const { formatWhen } = await import("../web/src/study-data.js");
const { Study } = await import("../web/src/study.js");
const { i18n } = await import("../web/src/i18n/index.js");

/** The Study's Cron and MCP pages speak like the Tasks rail: words for schedules, names for conversations, a badge only for what is not the default. */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLElement;
beforeEach(async () => {
  // A fixed morning: "in 2h" must not cross midnight into "Tomorrow" when the suite runs late in the day.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 10, 20, 9, 0) });
  await i18n.changeLanguage("en");
  answers.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); });

const job = (extra: Partial<WebCronJob> = {}): WebCronJob => ({
  revision: "0".repeat(64), id: "j1", name: "Morning brief", enabled: true, schedule: { kind: "cron", expr: "30 8 * * *" }, scheduleLabel: "30 8 * * *",
  message: "m", sessionKey: "telegram:-2", sessionId: "g1", deleteAfterRun: false, createdAt: 0, nextRunAt: Date.now() + 2 * 3_600_000 + 300_000, lastRunAt: null,
  lastStatus: null, interruptedAt: null, ...extra });
const sessions = [{ id: "g1", title: "Book club", kind: "group" }] as WebSession[];

describe("a schedule in words", () => {
  it.each([
    [{ kind: "cron", expr: "30 8 * * *" }, "Every day at 8:30 AM"],
    [{ kind: "cron", expr: "0 18 * * 5" }, "Every Friday at 6:00 PM"],
    [{ kind: "cron", expr: "0 9 * * 1-5" }, "Weekdays at 9:00 AM"],
    [{ kind: "cron", expr: "15 7 * * 1,3,5" }, "Mon, Wed, and Fri at 7:15 AM"],
    [{ kind: "cron", expr: "*/15 * * * *" }, "Every 15 minutes"],
    [{ kind: "cron", expr: "0 */2 * * *" }, "Every 2 hours"],
    [{ kind: "cron", expr: "5 * * * *" }, "Every hour at :05"],
    [{ kind: "every", everyMs: 3 * 3_600_000 }, "Every 3 hours"],
    [{ kind: "every", everyMs: 86_400_000 }, "Every day"],
    [{ kind: "at", at: "2026-11-14T12:30:00Z" }, "Once"],
  ] as const)("%o → %s", (schedule, words) => {
    const said = describeSchedule(schedule as WebCronJob["schedule"], "en-US");
    expect(said.text).toBe(words);
    expect(said.raw).toBeUndefined();
    if (schedule.kind === "cron") expect(said.title).toBe(schedule.expr);
  });
  it("an expression it cannot say stays itself, in mono", () => {
    expect(describeSchedule({ kind: "cron", expr: "0 9 1 * *" }, "en-US")).toEqual({ text: "0 9 1 * *", title: "0 9 1 * *", raw: true });
  });
  it.each(["*/40 * * * *", "0 */5 * * *", "*/7 * * * *"])("a step that does not divide its field's cycle is not an even interval: %s stays itself", (expr) => {
    expect(describeSchedule({ kind: "cron", expr }, "en-US")).toEqual({ text: expr, title: expr, raw: true });
  });
  it("names the job's zone when it is not the reader's", () => {
    expect(describeSchedule({ kind: "cron", expr: "30 8 * * *", tz: "Antarctica/Troll" }, "en-US").text).toBe("Every day at 8:30 AM (Antarctica/Troll)");
  });
});

describe("a Cron row", () => {
  it("names the conversation, says when in the rail's words, and leaves out what is unknown", async () => {
    await act(async () => root.render(createElement(CronJobRow, { job: job(), sessions })));
    const text = host.textContent!;
    expect(host.querySelector("[data-cron-schedule]")!.textContent).toContain("Every day at 8:30 AM");
    expect(host.querySelector("[data-cron-schedule] [title='30 8 * * *']")).not.toBeNull();
    expect(host.querySelector("[data-cron-target]")!.textContent).toBe("Book club");
    expect(host.querySelector("[data-cron-target]")!.getAttribute("title")).toBe("telegram:-2");
    expect(text).toContain("in 2h");
    expect(text).not.toContain("Enabled");
    expect(text).not.toContain("—");
    expect(text).not.toContain("Last run");
    // Its state is a mark of its own shape: a dot while a run is ahead.
    expect(host.querySelector("[data-status-mark]")!.getAttribute("data-status-mark")).toBe("active");
    expect(host.querySelector("[data-cron-message]")!.textContent).toBe("m");
  });
  it("badges a paused job, and a conversation the catalog does not list keeps its key", async () => {
    await act(async () => root.render(createElement(CronJobRow, { job: job({ enabled: false, sessionId: "unknown", lastRunAt: Date.now() - 60_000, lastStatus: "ok" }), sessions })));
    expect(host.textContent).toContain("Paused");
    expect(host.textContent).not.toContain("Next run");
    expect(host.textContent).toContain("Last run ok");
    expect(host.querySelector("[data-cron-target]")!.textContent).toBe("telegram:-2");
    expect(host.querySelector("[data-status-mark]")!.getAttribute("data-status-mark")).toBe("waiting");
  });
  it("says how the last run went and when, in its colour when it went wrong, with a mark of its own", async () => {
    const ran = Date.now() - 60_000;
    await act(async () => root.render(createElement(CronJobRow, { job: job({ lastRunAt: ran, lastStatus: "error" }), sessions })));
    expect(host.querySelector("[data-cron-last]")!.textContent).toBe(`·Last run failed (${formatWhen(ran)})`);
    expect(host.querySelector("[data-cron-last] .text-destructive")).not.toBeNull();
    expect(host.querySelector("[data-status-mark]")!.getAttribute("data-status-mark")).toBe("failed");
    await act(async () => root.render(createElement(CronJobRow, { job: job({ enabled: false, nextRunAt: null, lastRunAt: ran, interruptedAt: ran }), sessions })));
    expect(host.querySelector("[data-cron-last]")!.textContent).toBe(`·Interrupted (${formatWhen(ran)})`);
    expect(host.querySelector("[data-cron-last] .text-warn")).not.toBeNull();
    expect(host.querySelector("[data-status-mark]")!.getAttribute("data-status-mark")).toBe("needsYou");
    await act(async () => root.render(createElement(CronJobRow, { job: job({ nextRunAt: null }), sessions })));
    expect(host.querySelector("[data-cron-last]")).toBeNull();
    expect(host.querySelector("[data-status-mark]")!.getAttribute("data-status-mark")).toBe("queued");
  });
  it("shows a message that is more than its first line whole on demand", async () => {
    await act(async () => root.render(createElement(CronJobRow, { job: job({ message: "First line\nSecond line" }), sessions })));
    const message = host.querySelector<HTMLElement>("[data-cron-message]")!;
    const more = host.querySelector<HTMLButtonElement>("[data-cron-more]")!;
    expect(message.className).toContain("line-clamp-1");
    expect(more.getAttribute("aria-expanded")).toBe("false");
    await act(async () => more.click());
    expect(message.className).not.toContain("line-clamp-1");
    expect(more.getAttribute("aria-expanded")).toBe("true");
    expect(more.getAttribute("aria-label")).toBe("Show less of the message");
  });
});

describe("a Cron row over time", () => {
  afterEach(() => { vi.useRealTimers(); });
  it("a paused one-shot (its next run cleared) still says when it was set for", async () => {
    const at = new Date(2026, 10, 14, 12, 30);
    await act(async () => root.render(createElement(CronJobRow, { job: job({ enabled: false, nextRunAt: null, schedule: { kind: "at", at: at.toISOString() }, deleteAfterRun: true }), sessions })));
    expect(host.querySelector("[data-cron-at]")!.textContent).toContain("Nov 14");
    expect(host.querySelector("[data-cron-at]")!.textContent).toContain("12:30 PM");
  });
  it("a paused one-shot that keeps its next run says that time; one counting down says no other", async () => {
    const next = Date.UTC(2026, 10, 20, 15);
    await act(async () => root.render(createElement(CronJobRow, { job: job({ enabled: false, nextRunAt: next, schedule: { kind: "at", at: "2026-12-10T09:00" }, deleteAfterRun: true }), sessions })));
    expect(host.querySelector("[data-cron-at]")!.textContent).toBe(`· ${formatWhen(next)}`);
    await act(async () => root.render(createElement(CronJobRow, { job: job({ enabled: true, nextRunAt: next, schedule: { kind: "at", at: "2026-12-10T09:00" }, deleteAfterRun: true }), sessions })));
    expect(host.querySelector("[data-cron-at]")).toBeNull();
  });
  it("a one-shot time without an offset is the daemon's wall clock: shown as written, never shifted into the browser's zone", async () => {
    await act(async () => root.render(createElement(CronJobRow, { job: job({ enabled: false, nextRunAt: null, schedule: { kind: "at", at: "2026-12-10T09:00" }, deleteAfterRun: true }), sessions })));
    expect(host.querySelector("[data-cron-at]")!.textContent).toBe("· 2026-12-10 09:00");
    // A date alone is midnight UTC to the scheduler: an instant, shown in the reader's zone with its time.
    await act(async () => root.render(createElement(CronJobRow, { job: job({ enabled: false, nextRunAt: null, schedule: { kind: "at", at: "2026-12-10" }, deleteAfterRun: true }), sessions })));
    expect(host.querySelector("[data-cron-at]")!.textContent).toBe(`· ${formatWhen(Date.UTC(2026, 11, 10))}`);
    expect(host.querySelector("[data-cron-at]")!.textContent).toMatch(/\d:\d\d/);
    await act(async () => root.render(createElement(CronJobRow, { job: job({ enabled: false, nextRunAt: null, schedule: { kind: "at", at: "1h" }, deleteAfterRun: true }), sessions })));
    expect(host.querySelector("[data-cron-at]")).toBeNull();
  });
  it("counts the next run down while the page stays open", async () => {
    vi.useFakeTimers({ now: new Date(2026, 10, 14, 9, 0) });
    await act(async () => root.render(createElement(CronJobRow, { job: job({ nextRunAt: Date.now() + 12 * 60_000 }), sessions })));
    expect(host.textContent).toContain("in 12m");
    await act(async () => { vi.advanceTimersByTime(5 * 60_000); });
    expect(host.textContent).toContain("in 7m");
  });
});

describe("an MCP row", () => {
  it("badges a disabled server only", async () => {
    const view: WebMcpView = { missing: false, live: { available: true, sessions: [], oauth: [] }, servers: [
      { name: "on-server", enabled: true, type: "stdio", oauth: false, timeout: null, alwaysLoad: false, configured: [], target: null, problem: null },
      { name: "off-server", enabled: false, type: "stdio", oauth: false, timeout: null, alwaysLoad: false, configured: [], target: null, problem: null }] };
    answers.set("/mcp", view);
    await act(async () => root.render(createElement(Study, { page: "mcp", onPage: () => {}, reload: 0, mutator: {} as never })));
    const card = (name: string) => [...host.querySelectorAll("li")].find((li) => li.querySelector("h3")?.textContent === name)!;
    const badges = (name: string) => [...card(name).querySelectorAll("[data-chip]")].map((badge) => badge.textContent);
    expect(badges("on-server")).toEqual(["stdio"]);
    expect(badges("off-server")).toEqual(["stdio", "Disabled"]);
  });
});
