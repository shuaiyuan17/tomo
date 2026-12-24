// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WebRateLimit, WebUsage, WebUsageProfile, WebUsageWindow } from "../src/web/protocol.js";

/** The sidebar's Plan usage card: when it reads again. */

const asked: string[] = [];
/** The server's cache, as src/web/usage.ts USAGE_TTL_MS keeps it. */
const TTL = 10 * 60_000;
let percent = 10;
/** A 7-day row too, at this percentage, when set. */
let weekly: number | undefined;
let weekLeft = 3_600_000;
/** Only a per-model limit is returned. */
let scopedOnly = false;
/** Signed in with an API key. */
let apiKey = false;
/** The request fails. */
let failing = false;
/** Accounts to switch between, when set. */
let profiles: WebUsageProfile[] | undefined;
vi.mock("../web/src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../web/src/api.js")>()),
  api: (path: string) => {
    asked.push(path);
    if (failing) return Promise.reject(new Error("away"));
    const now = Date.now();
    if (apiKey) return Promise.resolve({ state: "api_key", windows: [], fetchedAt: now, updatedAt: null, nextRefreshAt: now, expiresAt: now + TTL, serverNow: now } satisfies WebUsage);
    return Promise.resolve({ state: "ok", plan: "max", fetchedAt: now, updatedAt: now, nextRefreshAt: now, expiresAt: now + TTL, serverNow: now,
      windows: scopedOnly ? [{ ...window("opus", "weekly", 44), scoped: true, kind: "weekly_scoped", model: "Opus" }] : [window("five_hour", "session", percent), ...(weekly === undefined ? [] : [{ ...window("seven_day", "weekly", weekly), resetsAt: now + weekLeft }])], ...profiles ? { profiles } : {} } satisfies WebUsage);
  },
}));
const { PlanUsage } = await import("../web/src/plan-usage.js");
const { i18n } = await import("../web/src/i18n/index.js");

function window(id: string, group: "session" | "weekly", value: number): WebUsageWindow {
  return { id, label: id, group, scoped: false, percent: value, resetsAt: Date.now() + 3_600_000, active: true, elevated: false };
}

let host: HTMLDivElement;
let root: Root;
let hidden = false;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  await i18n.changeLanguage("en");
  asked.length = 0; percent = 10; weekly = undefined; weekLeft = 3_600_000; scopedOnly = false; apiKey = false; failing = false; hidden = false; profiles = undefined;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); });

const draw = (props: { epoch?: string; live?: WebRateLimit } = {}) => act(async () => root.render(createElement(PlanUsage, { ready: true, ...props })));
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const shown = () => host.querySelector("[data-meter-row]")?.textContent ?? "";

describe("the Plan usage card reads again by itself", () => {
  it("when the server's copy expires while the page is in view, not on a clock of its own, nor while it is hidden", async () => {
    await draw();
    expect(asked).toEqual(["/usage"]);
    await pass(60_000);
    expect(asked).toHaveLength(1);
    await pass(TTL);
    expect(asked).toHaveLength(2);
    hidden = true; document.dispatchEvent(new Event("visibilitychange"));
    await pass(3 * TTL);
    expect(asked).toHaveLength(2);
  });

  it("at once when the tab or the window comes back after that; sooner, it waits for it", async () => {
    await draw();
    hidden = true; document.dispatchEvent(new Event("visibilitychange"));
    await pass(TTL + 10_000);
    hidden = false;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(asked).toHaveLength(2);
    await pass(60_000);
    await act(async () => { globalThis.window.dispatchEvent(new Event("focus")); });
    expect(asked).toHaveLength(2);
    await pass(TTL);
    expect(asked).toHaveLength(3);
  });

  it("a restarted daemon (another epoch, as after an account switch): the old numbers go and it reads again", async () => {
    await draw({ epoch: "a" });
    expect(shown()).toContain("10%");
    percent = 70;
    await draw({ epoch: "b" });
    expect(asked).toHaveLength(2);
    expect(shown()).toContain("70%");
    expect(shown()).not.toContain("10%");
  });
});

describe("the warning and the bar say one percentage for one limit", () => {
  const live = (utilization: number, limit = "seven_day"): WebRateLimit => ({ status: "allowed_warning", limit, utilization, resetsAt: Date.now() + 3 * 86_400_000, at: Date.now() });
  const percents = () => host.textContent!.match(/\d+%/g) ?? [];

  it("a live limit at 81 over a weekly bar at 77: the row warns with its own 77%, the sentence is for a screen reader until the limit is reached", async () => {
    weekly = 77;
    await draw({ live: live(81) });
    const line = () => host.querySelector("p[role=status]")!;
    expect(line().textContent).toBe("Weekly limit almost reached");
    expect(line().className).toContain("sr-only");
    const week = [...host.querySelectorAll("[data-meter-row]")].find((row) => row.textContent!.includes("This week"))!;
    expect([...week.querySelectorAll(".text-warn")].map((e) => e.textContent)).toEqual(["77%"]);
    expect(percents().filter((p) => p === "81%" || p === "77%")).toEqual(["77%"]);
    await draw({ live: { ...live(100), status: "rejected" } });
    expect(line().textContent).toBe("Weekly limit reached");
    expect(line().className).not.toContain("sr-only");
  });

  it("with no bar for it (usage not loaded, or a per-model limit), the line keeps its percentage and reset", async () => {
    failing = true;
    await draw({ live: live(81) });
    expect(host.textContent).toContain("Weekly limit almost reached · 81% · resets in 3 days");
    failing = false;
    weekly = 82;
    await draw({ live: live(64, "seven_day_opus") });
    expect(host.textContent).toContain("64%");
  });
});

describe("the quiet rows", () => {
  it("only per-model limits: they stand by themselves, refresh beside them", async () => {
    scopedOnly = true;
    await draw();
    expect(shown()).toMatch(/^Opus.*44%/);
    expect(host.querySelector("[aria-label='Refresh plan usage']")).not.toBeNull();
  });

  it("a tick on the bar says how far the window has run, and the week's name opens the plan and the refresh", async () => {
    weekly = 20;
    await draw();
    const marks = [...host.querySelectorAll<HTMLElement>("[data-meter-mark]")].map((e) => Math.round(parseFloat(e.style.left)));
    expect(marks).toEqual([80, 99]); // an hour left of five, and of seven days
    expect(host.querySelector("[aria-label='Refresh plan usage']")).toBeNull();
    const name = [...host.querySelectorAll("button")].find((b) => b.textContent === "This week")!;
    await act(async () => name.click());
    const more = document.querySelector("[data-slot=popover-content]")!;
    expect(more.getAttribute("aria-label")).toBe("Plan usage");
    expect(more.textContent).toContain("Max · Updated just now");
    expect(more.textContent).not.toContain("At this pace");
    expect(more.querySelector("[aria-label='Refresh plan usage']")).not.toBeNull();
  });

  it("used faster than the week runs: what opens says when it runs out", async () => {
    weekly = 99;
    await draw();
    const name = [...host.querySelectorAll("button")].find((b) => b.textContent === "This week")!;
    await act(async () => name.click());
    // An hour left of the week: a tie, so nothing yet.
    expect(document.querySelector("[data-slot=popover-content]")!.textContent).not.toContain("At this pace");
    weekLeft = 69 * 3_600_000; weekly = 82;
    await pass(TTL + 10_000);
    expect(document.querySelector("[data-slot=popover-content]")!.textContent).toContain("At this pace it runs out in about 22h, before the reset.");
  });

  it("with an API key there is no plan, so nothing at all", async () => {
    apiKey = true;
    await draw();
    expect(host.innerHTML).toBe("");
  });

  it("nothing could be read: one line and the refresh", async () => {
    failing = true;
    await draw();
    expect(host.textContent).toContain("Couldn't reach Tomo for usage.");
    expect(host.querySelector("[aria-label='Refresh plan usage']")).not.toBeNull();
  });
});

describe("accounts to switch between", () => {
  it("each by name with what it is now: next turn, limit reached, available or unknown, over its own bars", async () => {
    profiles = [
      { name: "work", selected: true, state: "exhausted", windows: [window("five_hour", "session", 40)] },
      { name: "home", selected: false, state: "exhausted", windows: [] },
      { name: "spare", selected: false, state: "available", windows: [window("seven_day", "weekly", 5)] },
      { name: "old", selected: false, state: "unknown", windows: [] },
    ];
    await draw();
    const lines = [...host.querySelectorAll("section div.mb-4 > p")].map((p) => p.textContent);
    expect(lines).toEqual(["work · next turn", "home · limit reached", "spare · available", "old · usage unknown"]);
    expect([...host.querySelectorAll("section div.mb-4")].map((d) => d.querySelectorAll("[role=progressbar]").length)).toEqual([1, 0, 1, 0]);
  });
});
