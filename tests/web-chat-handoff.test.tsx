// @vitest-environment happy-dom
/**
 * The chat's handoffs: what a pending bubble, a streamed reply and the dots
 * look like must match what takes over from them, so nothing jumps when the
 * transcript records the turn.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { HistoryMessage, WebRequest } from "../src/web/protocol.js";
import { LiveReply, parseHistory, PendingMessage, RecordedMessage, ThinkingDots, type RowActions } from "../web/src/conversation-rows.js";
import { Thinking } from "../web/src/tool-calls.js";
import { ReactionPills } from "../web/src/components/ai/message-actions.js";
import { REACTIONS } from "../web/src/reactions.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const actions: RowActions = { startReply() {}, react() {}, resend() {}, dismiss() {}, confirmDismiss() {}, showMessage() {}, choose: async () => {} };
const request = (extra: Partial<WebRequest> = {}): WebRequest => ({ requestId: "r1", state: "queued", sessionId: "dm:owner", text: "Look at this", timestamp: 1, ...extra });
const pending = (req: WebRequest, sent?: { images?: string[]; files?: Array<{ name: string; size: number }> }) => {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(createElement(PendingMessage, { request: req, sent, reactions: [], receipts: true, confirming: false, agent: "Tomo", writable: true, sessionId: "dm:owner", actions }));
  return host;
};

describe("a pending bubble is laid out as its recorded message will be", () => {
  it("its pictures and files are pieces of their own above the bubble with its words", () => {
    const host = pending(request(), { images: ["blob:a"], files: [{ name: "notes.md", size: 120 }] });
    const above = host.querySelector('[data-slot="user-above"]')!;
    expect(above.querySelector("img")?.getAttribute("src")).toBe("blob:a");
    expect(above.querySelector("[data-file-card]")).not.toBeNull();
    const bubble = host.querySelector('.own-bubble [data-slot="user-bubble"]')!;
    expect(bubble.textContent).toBe("Look at this");
    expect(above.compareDocumentPosition(bubble) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(host.querySelectorAll("img")).toHaveLength(1);
  });

  it("a picture alone is the message: no empty bubble", () => {
    const host = pending(request({ text: "" }), { images: ["blob:a"] });
    expect(host.querySelector(".own-bubble img")).not.toBeNull();
    expect(host.querySelector('[data-slot="user-bubble"]')).toBeNull();
  });
});

describe("a streamed reply", () => {
  it("a later block of the same reply has no header of its own and closes the gap above it", () => {
    const block = { id: "b2", requestId: "r1", sessionId: "dm:owner", text: "More." } as Parameters<typeof LiveReply>[0]["block"];
    const first = renderToStaticMarkup(createElement(LiveReply, { block, enter: false, agent: "Tomo", sessionId: "dm:owner" }));
    const later = renderToStaticMarkup(createElement(LiveReply, { block, enter: false, continued: true, agent: "Tomo", sessionId: "dm:owner" }));
    expect(first).toContain("Tomo");
    expect(later).not.toContain(">Tomo<");
    expect(later).toMatch(/class="[^"]*-mt-7/);
  });
});

describe("the agent's name over a reply", () => {
  it("is for a screen reader only, live and recorded alike, under the same gap; anyone else's still shows", () => {
    const header = (html: string, name: string) => { const host = document.createElement("div"); host.innerHTML = html; return [...host.querySelectorAll("span")].find((el) => el.textContent === name)!; };
    const block = { id: "b1", requestId: "r1", sessionId: "dm:owner", text: "Hello." } as Parameters<typeof LiveReply>[0]["block"];
    const live = header(renderToStaticMarkup(createElement(LiveReply, { block, enter: false, agent: "Tomo", sessionId: "dm:owner" })), "Tomo");
    const row = (message: HistoryMessage) => { const [{ parsed }] = parseHistory([message]); return renderToStaticMarkup(createElement(RecordedMessage, { message, parsed, reactions: [], pilled: false, showTime: false, showChannel: false,
      flash: false, confirming: false, receipts: true, agent: "Tomo", group: false, writable: true, live: false, sessionId: "dm:owner", actions })); };
    const recorded = header(row({ id: "1", role: "assistant", channel: "web", content: "Hello.", timestamp: 1 }), "Tomo");
    expect(live.className).toBe("sr-only");
    expect(recorded.className).toBe("sr-only");
    expect(live.parentElement!.className).toBe(recorded.parentElement!.className);
    const friend = header(row({ id: "2", role: "user", channel: "imessage", content: "[group: Hikers] Robin: 8 works", timestamp: 1, group: { title: "Hikers", sender: "Robin", text: "8 works" } } as HistoryMessage), "Robin");
    expect(friend.className).not.toContain("sr-only");
  });
});

describe("the dots", () => {
  it("sit in the narrower gap under a tapback line without reaching into it", () => {
    expect(renderToStaticMarkup(createElement(ThinkingDots))).toMatch(/-mt-6 mb-1/);
    expect(renderToStaticMarkup(createElement(ThinkingDots, { afterTapback: true }))).toMatch(/-mt-5 mb-0/);
  });
});

describe("Thinking", () => {
  let root: Root | undefined;
  afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.innerHTML = ""; });

  it("stays open for the reader when the recorded message replaces the streamed one", () => {
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(createElement(Thinking, { key: "live", text: "Weighing the two options." })));
    const trigger = () => host.querySelector<HTMLElement>("[data-kind=thinking] button, [data-kind=thinking] [aria-expanded]")!;
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    act(() => trigger().click());
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    // A new element (another key) with the same thinking: open.
    act(() => root!.render(createElement(Thinking, { key: "recorded", text: "Weighing the two options." })));
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    // Other thinking is not.
    act(() => root!.render(createElement(Thinking, { key: "other", text: "Something else." })));
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
  });
});

describe("ReactionPills", () => {
  it("a reaction added on screen pops in once: the class goes once the pop is over, so a page shown again does not replay it", () => {
    vi.useFakeTimers();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      const love = { from: "you" as const, reaction: REACTIONS[0]! };
      act(() => root.render(createElement(ReactionPills, { reactions: [], agent: "Tomo" })));
      act(() => root.render(createElement(ReactionPills, { reactions: [love], agent: "Tomo" })));
      expect(host.querySelectorAll(".motion-enter")).toHaveLength(1);
      act(() => { vi.advanceTimersByTime(1_000); });
      expect(host.querySelector("[data-slot=reactions] span")).not.toBeNull();
      expect(host.querySelectorAll(".motion-enter")).toHaveLength(0);
      // The owner's reaction goes before Tomo's: it pops too, though it is not at the end.
      const tomo = { from: "agent" as const, reaction: REACTIONS[1]! };
      act(() => root.render(createElement(ReactionPills, { reactions: [tomo], agent: "Tomo" })));
      act(() => { vi.advanceTimersByTime(1_000); });
      const laugh = { from: "you" as const, reaction: REACTIONS[2]! };
      act(() => root.render(createElement(ReactionPills, { reactions: [laugh, tomo], agent: "Tomo" })));
      expect([...host.querySelectorAll("[data-slot=reactions] > span")].map((el) => el.classList.contains("motion-enter"))).toEqual([true, false]);
      act(() => { vi.advanceTimersByTime(1_000); });
      // One that went and came back pops again.
      act(() => root.render(createElement(ReactionPills, { reactions: [tomo], agent: "Tomo" })));
      act(() => root.render(createElement(ReactionPills, { reactions: [laugh, tomo], agent: "Tomo" })));
      expect(host.querySelectorAll(".motion-enter")).toHaveLength(1);
      act(() => { vi.advanceTimersByTime(1_000); });
      // One there from the start never pops.
      act(() => root.unmount());
      const again = createRoot(host);
      act(() => again.render(createElement(ReactionPills, { reactions: [love], agent: "Tomo" })));
      expect(host.querySelectorAll(".motion-enter")).toHaveLength(0);
      act(() => again.unmount());
    } finally { vi.useRealTimers(); host.remove(); }
  });
});
