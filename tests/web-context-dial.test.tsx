// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WebCompactState, WebSession } from "../src/web/protocol.js";
import type { WebBootstrap } from "../web/src/api.js";
import { COMPACT_DONE_MS, COMPACT_NOTICE_MS } from "../web/src/compact.js";

const requestCompact = vi.hoisted(() => vi.fn());
vi.mock("../web/src/api.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../web/src/api.js")>()), requestCompact }));
const { ApiError } = await import("../web/src/api.js");
const { ContextDial } = await import("../web/src/context-dial.js");
const { i18n } = await import("../web/src/i18n/index.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
beforeEach(async () => { await i18n.changeLanguage("en"); requestCompact.mockReset(); request++; vi.useFakeTimers(); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); });

/** Each test's request is its own: what was seen of one is remembered past the component. */
let request = 0;
interface Shown { percent?: number; estimated?: boolean; state?: WebCompactState["state"]; running?: number; kind?: WebSession["kind"] }
const render = ({ percent = 34, estimated = false, state, running = 0, kind = "dm" }: Shown = {}) => act(async () => root.render(createElement(ContextDial, {
  key: kind, session: { id: kind === "dm" ? "owner" : "other", title: "t", kind, stats: { contextUsed: percent * 10_000, contextMax: percent ? 1_000_000 : 0, contextEstimated: estimated } } as WebSession,
  bootstrap: { ownerId: "owner" } as WebBootstrap, refresh: async () => { throw new Error("unused"); }, running,
  request: state && { requestId: `r${request}`, state } as WebCompactState })));
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const dial = () => host.querySelector("button")!;
const more = () => document.querySelector<HTMLElement>("[data-slot=popover-content]");
const compact = () => more()?.querySelector("button") ?? null;
const toggle = () => act(async () => dial().click());
const notice = () => host.querySelector("[role=status]");

describe("the ring", () => {
  it.each([[34, "", "stroke-primary"], [49, "", "stroke-primary"], [50, "50%", "stroke-primary"], [78, "78%", "stroke-primary"], [80, "80%", "stroke-warn"], [94, "94%", "stroke-warn"], [95, "95%", "stroke-destructive"]])(
    "%i%%: says %j beside itself, in %s, and always its percentage to a screen reader", async (percent, text, colour) => {
      await render({ percent });
      expect(dial().textContent).toBe(text);
      expect(dial().getAttribute("aria-label")).toBe(`Context window, ${percent}% used`);
      expect(host.querySelector("[data-ring]")!.getAttribute("class")).toBe(colour);
    });

  it("becomes the fold icon while a compact is under way, and its name says so", async () => {
    await render({ percent: 85, state: "accepted" });
    expect(host.querySelector("[data-compacting]")).not.toBeNull();
    expect(host.querySelector("[data-ring]")).toBeNull();
    expect(dial().getAttribute("aria-label")).toBe("Context window, 85% used · Compact requested…");
  });

  it("nothing reported yet: an empty ring that says when there will be", async () => {
    await render({ percent: 0 });
    expect(dial().getAttribute("aria-label")).toBe("Context window");
    await toggle();
    expect(more()!.textContent).toContain("Shown after the next reply.");
  });
});

describe("what it opens", () => {
  it("the figures, estimates marked, and one press asks for a compact", async () => {
    await render({ percent: 78, estimated: true });
    await toggle();
    expect(more()!.textContent).toContain("~780K / 1M78%");
    requestCompact.mockResolvedValue(undefined);
    await act(async () => compact()!.click());
    expect(requestCompact).toHaveBeenCalledTimes(1);
  });

  it("another conversation (a space, a group): figures only", async () => {
    await render({ percent: 78, kind: "space" });
    await toggle();
    expect(more()!.textContent).toContain("780K / 1M");
    expect(compact()).toBeNull();
  });

  it.each([["requested", { state: "accepted" }, "Requested…"], ["busy", { running: 2 }, "2 tasks running. Wait for them to finish."]] as const)("%s: the button keeps its place but does nothing", async (_name, shown, text) => {
    await render(shown);
    await toggle();
    expect(more()!.textContent).toContain(text);
    expect(compact()!.getAttribute("aria-disabled")).toBe("true");
    await act(async () => compact()!.click());
    expect(requestCompact).not.toHaveBeenCalled();
  });

  it("a refusal says why where it was asked, or under the ring once that is closed, then goes", async () => {
    await render();
    await toggle();
    requestCompact.mockRejectedValue(new ApiError(409, "tasks_running"));
    await act(async () => compact()!.click());
    expect(more()!.querySelector("[role=status]")!.textContent).toBe("Tasks are still running. Try again when they finish.");
    expect(notice()).toBeNull();
    await toggle();
    expect(notice()!.textContent).toBe("Tasks are still running. Try again when they finish.");
    await pass(COMPACT_NOTICE_MS + 50);
    expect(notice()).toBeNull();
  });
});

describe("what came of a compact, with nothing open", () => {
  it.each(["declined", "failed"] as const)("%s: its time passes while running tasks hide it, so it does not show up once they finish", async (state) => {
    await render({ state: "accepted", running: 1 });
    await render({ state, running: 1 });
    expect(notice()).toBeNull();
    await pass(10 * 60_000);
    await render({ state });
    expect(notice()).toBeNull();
  });

  it.each([["declined", COMPACT_NOTICE_MS], ["failed", COMPACT_NOTICE_MS], ["unverified", COMPACT_NOTICE_MS], ["done", COMPACT_DONE_MS]] as const)("%s shows for its time, then goes, and leaves no timer behind", async (state, ms) => {
    await render({ state: "accepted" });
    await render({ state });
    expect(notice()).not.toBeNull();
    await pass(ms - 50);
    expect(notice()).not.toBeNull();
    await pass(100);
    expect(notice()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["done", "failed"] as const)("%s, seen and gone, does not come back after a look at another conversation", async (state) => {
    await render({ state: "accepted" });
    await render({ state });
    expect(notice()).not.toBeNull();
    await pass(COMPACT_NOTICE_MS + 50);
    await render({ state, kind: "space" });
    await render({ state });
    expect(notice()).toBeNull();
  });

  it("left and back within its time, it shows for what is left of it", async () => {
    await render({ state: "failed" });
    await pass(COMPACT_NOTICE_MS - 1_000);
    await render({ state: "failed", kind: "space" });
    await render({ state: "failed" });
    expect(notice()).not.toBeNull();
    await pass(1_050);
    expect(notice()).toBeNull();
  });

  it("one that came while another conversation was open is still news on the way back", async () => {
    await render({ state: "accepted" });
    await render({ state: "accepted", kind: "space" });
    await render({ state: "done", kind: "space" });
    expect(vi.getTimerCount()).toBe(0);
    await pass(60_000);
    expect(notice()).toBeNull();
    await render({ state: "done" });
    expect(notice()!.textContent).toBe("Compacted");
    await pass(COMPACT_DONE_MS + 50);
    expect(notice()).toBeNull();
  });
});
