// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WebCompactState } from "../src/web/protocol.js";
import { CompactButton } from "../web/src/compact-button.js";
import { COMPACT_DONE_MS, COMPACT_NOTICE_MS } from "../web/src/compact.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
beforeEach(() => { vi.useFakeTimers(); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); });

const render = (state: WebCompactState["state"], running = 0) => act(() => root.render(createElement(CompactButton, {
  refresh: async () => { throw new Error("unused"); }, ownerSession: true, running, request: { requestId: "r1", state } as WebCompactState })));
const pass = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
const notice = () => host.querySelector("[role=status]");

describe("CompactButton notices", () => {
  it.each(["declined", "failed"] as const)("%s: its time passes while running tasks hide it, so it does not show up once they finish", (state) => {
    render("accepted", 1);
    render(state, 1);
    expect(notice()).toBeNull();
    pass(10 * 60_000);
    render(state, 0);
    expect(notice()).toBeNull();
  });

  it.each([["declined", COMPACT_NOTICE_MS], ["failed", COMPACT_NOTICE_MS], ["unverified", COMPACT_NOTICE_MS], ["done", COMPACT_DONE_MS]] as const)("%s shows for its time, then goes, and leaves no timer behind", (state, ms) => {
    render("accepted");
    render(state);
    expect(notice()).not.toBeNull();
    pass(ms - 50);
    expect(notice()).not.toBeNull();
    pass(100);
    expect(notice()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});
