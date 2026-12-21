// @vitest-environment happy-dom
/**
 * The owner's own messages sit on the right in their conversation, like a message app's: no
 * "You" header, the bubble in a right-hand column, its time and channel as a small line under it.
 * Tomo's replies and a group's participants stay on the left under their header. A pending bubble
 * is laid out as its recorded copy, so nothing moves when one replaces the other.
 */
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { HistoryMessage, WebRequest } from "../src/web/protocol.js";
import { formatReactionMarker } from "../src/channels/text-utils.js";
import { parseHistory, PendingMessage, RecordedMessage, type RowActions } from "../web/src/conversation-rows.js";
import { REACTIONS } from "../web/src/reactions.js";

const actions: RowActions = { startReply() {}, react() {}, resend() {}, dismiss() {}, confirmDismiss() {}, showMessage() {} };
const msg = (id: string, role: HistoryMessage["role"], content: string): HistoryMessage => ({ id, role, content, timestamp: Number(id) * 60_000, channel: "web" });
const history = [
  msg("1", "assistant", "Here is the plan."),
  msg("2", "user", "Looks good, go ahead."),
  msg("3", "user", formatReactionMarker("like", "Here is the plan.")),
];
const parsed = parseHistory(history);

const recorded = (index: number, group: boolean, reactions: Parameters<typeof RecordedMessage>[0]["reactions"] = []) => {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(createElement(RecordedMessage, {
    message: history[index], parsed: parsed[index].parsed, quotedId: parsed[index].quotedId, reactions, pilled: false,
    showTime: true, showChannel: true, flash: false, confirming: false, receipts: !group, agent: "Tomo", group, writable: !group, live: true,
    sessionId: group ? "group:1" : "dm:owner", actions,
  }));
  return host;
};
const pending = (req: Partial<WebRequest> = {}) => {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(createElement(PendingMessage, {
    request: { requestId: "r1", state: "queued", sessionId: "dm:owner", text: "Looks good, go ahead.", timestamp: 1, ...req },
    reactions: [], receipts: true, confirming: false, agent: "Tomo", writable: true, sessionId: "dm:owner", actions,
  }));
  return host;
};
/** The order of the row's parts: the column, the bubble, the pills, the meta line. */
/** Text a sighted reader sees (not the screen-reader-only sender). */
const visibleText = (host: HTMLElement) => { const copy = host.cloneNode(true) as HTMLElement; copy.querySelectorAll(".sr-only").forEach((el) => el.remove()); return copy.textContent; };
const parts = (host: HTMLElement) => {
  const column = host.querySelector('[data-slot="owner-column"]');
  // The bubble and its pills share a box (as wide as the bubble); a screen-reader-only "You" names the sender.
  const flat = (el: Element): Array<string | null> => el.matches('[data-slot="owner-bubble"]') ? [...el.children].flatMap(flat)
    : [el.matches(".own-bubble") ? "bubble" : el.matches(".sr-only") ? "sender" : el.getAttribute("data-slot")];
  return column && [...column.children].flatMap(flat);
};

describe("the owner's own message", () => {
  it("sits in a right-hand column without a header, its time and channel under the bubble", () => {
    const host = recorded(1, false, [{ from: "agent", reaction: REACTIONS[0] }]);
    const column = host.querySelector('[data-slot="owner-column"]')!;
    expect(column.className).toMatch(/\bml-auto\b/);
    expect(column.className).toMatch(/\bitems-end\b/);
    expect(column.className).toMatch(/\bmax-w-\[70%\]/);
    expect(parts(host)).toEqual(["sender", "bubble", "reactions", "owner-meta"]);
    expect(visibleText(host)).not.toContain("You");
    expect(host.querySelector(".sr-only")!.textContent).toBe("You");
    const meta = host.querySelector('[data-slot="owner-meta"]')!;
    expect(meta.querySelector("time")).not.toBeNull();
    expect(meta.textContent).toContain("Web");
    // The bubble's small corner points at its meta line (bottom right), not up at a header.
    expect(host.querySelector(".own-bubble .markdown")!.className).toMatch(/\brounded-br-md\b/);
  });

  it("its tapback line sits on the right too", () => {
    expect(recorded(2, false).querySelector('[data-slot="owner-column"]')).not.toBeNull();
  });

  it("is pending in the same right-hand column, with the same parts in the same order", () => {
    const host = pending();
    expect(parts(host)).toEqual(["sender", "bubble", "owner-meta"]);
    expect(host.querySelector('[data-slot="owner-column"]')!.className).toBe(recorded(1, false).querySelector('[data-slot="owner-column"]')!.className);
    expect(host.querySelector(".own-bubble")!.className).toBe(recorded(1, false).querySelector(".own-bubble")!.className);
    expect(visibleText(host)).not.toContain("You");
    expect(host.querySelector('[data-slot="owner-meta"]')!.textContent).toContain("Web");
    expect(pending({ reply: { text: "Here is the plan.", reaction: "like" }, text: "" }).querySelector('[data-slot="owner-column"]')).not.toBeNull();
  });
});

describe("what stays on the left", () => {
  it("a group's messages keep their header and the left side", () => {
    const host = recorded(1, true);
    expect(host.querySelector('[data-slot="owner-column"]')).toBeNull();
    expect(host.textContent).toContain("Participant");
    expect(host.querySelector(".own-bubble .markdown")!.className).toMatch(/\brounded-tl-md\b/);
    expect(recorded(2, true).querySelector('[data-slot="owner-column"]')).toBeNull();
  });

  it("Tomo's reply keeps its header and the full column", () => {
    const host = recorded(0, false);
    expect(host.querySelector('[data-slot="owner-column"]')).toBeNull();
    expect(host.textContent).toContain("Tomo");
  });
});

describe("a summoned group's line in the owner's conversation", () => {
  const groupLine = (id: string, group: NonNullable<HistoryMessage["group"]>, head = `[group "${group.title ?? ""}"] ${group.sender}: `): HistoryMessage =>
    ({ id, role: "user", content: `${head}${group.text}`, timestamp: 60_000, channel: "imessage", group });
  const render = (message: HistoryMessage) => {
    const [row] = parseHistory([message]);
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(RecordedMessage, {
      message, parsed: row!.parsed, reactions: [], pilled: false, showTime: true, showChannel: true, flash: false, confirming: false,
      receipts: true, agent: "Tomo", group: false, writable: true, live: true, sessionId: "dm:owner", actions,
    }));
    return host;
  };

  it("someone else's sits on the left under their name and the group's, without the head", () => {
    const host = render(groupLine("g1", { title: "Book club", sender: "Kevin", text: "liner?" }));
    expect(host.querySelector('[data-slot="owner-column"]')).toBeNull();
    expect(host.querySelector(".own-bubble .markdown")!.className).toMatch(/\brounded-tl-md\b/);
    expect(visibleText(host)).toContain("Kevin");
    expect(visibleText(host)).toContain("In Book club");
    expect(host.querySelector(".markdown")!.textContent).toBe("liner?");
    expect(visibleText(host)).not.toContain("[group");
  });

  it("another agent's in the group is not the owner's either, and its quote is read as one", () => {
    const host = render(groupLine("g2", { title: "Book club", sender: "claw", text: '[replying to: "liner?"] lunch and dinner' }));
    expect(host.querySelector('[data-slot="owner-column"]')).toBeNull();
    expect(visibleText(host)).toContain("claw");
    expect(host.querySelector(".markdown")!.textContent).not.toContain("[replying to");
  });

  it("the owner's own stays on the right, saying which group", () => {
    const host = render(groupLine("g3", { title: "Book club", sender: "Shuai", owner: true, text: "lunch" }));
    expect(host.querySelector('[data-slot="owner-column"]')).not.toBeNull();
    expect(host.querySelector('[data-slot="owner-meta"]')!.textContent).toContain("In Book club");
    expect(host.querySelector(".markdown")!.textContent).toBe("lunch");
  });

  it("a group with no known title still says it came from a group", () => {
    const host = render(groupLine("g4", { sender: "Alice", text: "hi" }, "[group] Alice: "));
    expect(visibleText(host)).toContain("In a group");
  });
});
