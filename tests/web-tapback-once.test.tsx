// @vitest-environment happy-dom
/**
 * A tapback is said once: as the pill on the message it reacted to. Its own line ("You loved …")
 * shows only where there is no pill for it (the message is not loaded, a later tapback replaced it,
 * or its request waits on the owner's Resend / Dismiss).
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { HistoryMessage, WebRequest } from "../src/web/protocol.js";
import { formatReactionMarker } from "../src/channels/text-utils.js";
import { parseHistory, RecordedMessage, type RowActions } from "../web/src/conversation-rows.js";
import { reactionState, REACTIONS } from "../web/src/reactions.js";
import { ReactionPills } from "../web/src/components/ai/message-actions.js";

const msg = (id: string, role: HistoryMessage["role"], content: string): HistoryMessage => ({ id, role, content, timestamp: Number(id) * 1000, channel: "imessage" });
const history = [
  msg("1", "assistant", "Sure, give me a minute."),
  msg("2", "user", formatReactionMarker("like", "Sure, give me a minute.")),
  msg("3", "assistant", "NO_REPLY"),
  msg("4", "user", formatReactionMarker("love", "Sure, give me a minute.")),
  msg("5", "user", formatReactionMarker("laugh", "A message from long ago that is not loaded")),
];

describe("pilledTapbacks", () => {
  it("is the latest tapback on each loaded message; a replaced one or one on a message not loaded is not", () => {
    expect([...reactionState(history, [], {}, false, true).pilled]).toEqual(["4"]);
    expect(reactionState([], [], {}, false, true).pilled).toEqual(new Set());
  });

  it("is not one whose pill a pending tapback of this page's has taken: that one keeps its line until it is recorded", () => {
    const pending: WebRequest = { requestId: "r9", state: "queued", sessionId: "dm:owner", text: "", timestamp: 6000, reply: { text: "Sure, give me a minute.", reaction: "laugh" } };
    expect([...reactionState(history, [pending], {}, false, true).pilled]).toEqual([]);
    // The pill shows the pending one, so the recorded one is said by its line.
    expect(reactionState(history, [pending], {}, false, true).reactions.get("1")).toEqual([{ from: "you", reaction: expect.objectContaining({ kind: "laugh" }), pending: true }]);
    // A pending tapback on another message leaves this pill alone.
    expect([...reactionState(history, [{ ...pending, reply: { text: "A message from long ago that is not loaded", reaction: "laugh" } }], {}, false, true).pilled]).toEqual(["4"]);
  });
});

describe("a recorded tapback", () => {
  const actions: RowActions = { startReply() {}, react() {}, resend() {}, dismiss() {}, confirmDismiss() {}, showMessage() {}, choose: async () => {} };
  const parsed = parseHistory(history);
  const render = (index: number, pilled: boolean) => renderToStaticMarkup(createElement(RecordedMessage, {
    message: history[index], parsed: parsed[index].parsed, quotedId: parsed[index].quotedId, reactions: [], pilled,
    showTime: true, showChannel: true, flash: false, confirming: false, receipts: true, agent: "Tomo", group: false, writable: true, live: true, sessionId: "dm:owner", actions,
  } as Parameters<typeof RecordedMessage>[0]));
  it("has no line of its own when its pill shows it", () => {
    expect(render(3, true)).toBe("");
  });
  it("keeps its line where no pill says it", () => {
    expect(render(4, false)).toContain("laughed at");
    expect(render(1, false)).toContain("liked");
  });
});

describe("a pill only where the tapback's message is certain", () => {
  const twoOks = [
    msg("1", "assistant", "OK"),
    msg("2", "user", "Can you book the table?"),
    msg("3", "assistant", "OK"),
    msg("4", "user", formatReactionMarker("like", "OK")),
    msg("5", "user", formatReactionMarker("love", "Can you book the table?")),
  ];
  it("a quote that fits two messages gets no pill, and its line stays", () => {
    expect([...reactionState(twoOks, [], {}, false, true).pilled]).toEqual(["5"]);
    const reactions = reactionState(twoOks, [], {}, false, true).reactions;
    expect(reactions.get("1")).toBeUndefined();
    expect(reactions.get("3")).toBeUndefined();
    expect(reactions.get("2")?.[0].reaction.kind).toBe("love");
  });
  it("nor does a pending one", () => {
    const pending: WebRequest = { requestId: "r9", state: "queued", sessionId: "dm:owner", text: "", timestamp: 6000, reply: { text: "OK", reaction: "laugh" } };
    const reactions = reactionState(twoOks, [pending], {}, false, true).reactions;
    expect(reactions.get("1")).toBeUndefined();
    expect(reactions.get("3")).toBeUndefined();
  });
});

describe("a pill says its tapback's time and channel", () => {
  it("carries them from the recorded tapback", () => {
    const [pill] = reactionState(history, [], {}, false, true).reactions.get("1")!;
    expect(pill).toMatchObject({ at: 4000, channel: "imessage" });
  });
  it("in its label, and as a quiet word shown on hover, focus or a tap on the message", () => {
    const today = new Date(); today.setHours(21, 54, 0, 0);
    const at = today.getTime();
    const html = renderToStaticMarkup(createElement(ReactionPills, { reactions: [{ from: "you", reaction: REACTIONS[0], at, channel: "imessage" }], agent: "Tomo" }));
    const host = document.createElement("div");
    host.innerHTML = html;
    const pill = host.querySelector('[role="img"]')!;
    expect(pill.getAttribute("aria-label")).toMatch(/^You loved this · 9:54\s?PM · iMessage$/);
    const when = pill.querySelector('[data-slot="reaction-when"]')!;
    expect(when.textContent).toMatch(/9:54\s?PM · iMessage/);
    expect(when.className).toMatch(/\bhidden\b/);
    expect(when.className).toMatch(/group-focus-within\/message:inline/);
    // Another day: the label names it, so a screen reader gets the date too.
    const earlier = new Date(today); earlier.setDate(earlier.getDate() - 1);
    const older = renderToStaticMarkup(createElement(ReactionPills, { reactions: [{ from: "you", reaction: REACTIONS[0], at: earlier.getTime(), channel: "imessage" }], agent: "Tomo" }));
    expect(older).toMatch(/aria-label="You loved this · Yesterday · 9:54\s?PM · iMessage"/);
    // Tomo's reactions carry no time: nothing added.
    const agentPill = renderToStaticMarkup(createElement(ReactionPills, { reactions: [{ from: "agent", reaction: REACTIONS[0] }], agent: "Tomo" }));
    expect(agentPill).not.toContain("reaction-when");
  });
});

describe("with older history still to load", () => {
  const loaded = [
    msg("1", "assistant", "OK"),
    msg("2", "assistant", "The migration renames files and never rewrites them."),
    msg("3", "user", formatReactionMarker("like", "OK")),
    msg("4", "user", formatReactionMarker("love", "The migration renames files and never rewrites them.")),
  ];
  it("a short quote is not sure (an older \"OK\" may be the one): no pill, its line stays", () => {
    expect([...reactionState(loaded, [], {}, false, false).pilled]).toEqual(["4"]);
    expect(reactionState(loaded, [], {}, false, false).reactions.get("1")).toBeUndefined();
    // Once everything is loaded, the only "OK" is the one.
    expect([...reactionState(loaded, [], {}, false, true).pilled].sort()).toEqual(["3", "4"]);
  });
  it("the conversation says whether older history is left to load", () => {
    const source = readFileSync(resolve(import.meta.dirname, "../web/src/conversation.tsx"), "utf8");
    expect(source).toMatch(/const complete = !history\.nextCursor;/);
    expect(source).toMatch(/reactionState\(said, pendingWithoutSent, webReactions, group, complete, reactCalls\)/);
  });
  it("a long quote names its message anyway", () => {
    expect(reactionState(loaded, [], {}, false, false).reactions.get("2")?.[0].reaction.kind).toBe("love");
  });
});

describe("a cut quote", () => {
  it("counts every message that starts with it, not only the one it equals", () => {
    const long = "Picked up the stale pull request and split it into three smaller ones, then merged the first";
    const cut = `${[...long].slice(0, 60).join("").trimEnd()}…`;
    // One message that is the cut text itself, one the quote may have been cut from.
    const list = [msg("1", "assistant", long), msg("2", "assistant", cut), msg("3", "user", formatReactionMarker("like", long))];
    expect(parseHistory(list)[2].parsed.tapback?.reply?.truncated).toBe(true);
    expect([...reactionState(list, [], {}, false, true).pilled]).toEqual([]);
  });
});
