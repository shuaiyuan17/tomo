// @vitest-environment happy-dom
/**
 * A tapback is said once: as the pill on the message it reacted to. Its own line ("You loved …")
 * shows only where there is no pill for it (the message is not loaded, a later tapback replaced it,
 * or its request waits on the owner's Resend / Dismiss).
 */
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { HistoryMessage, WebRequest } from "../src/web/protocol.js";
import { formatReactionMarker } from "../src/channels/text-utils.js";
import { parseHistory, RecordedMessage, type RowActions } from "../web/src/conversation-rows.js";
import { collectReactions, pilledTapbacks } from "../web/src/reactions.js";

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
    expect([...pilledTapbacks(history)]).toEqual(["4"]);
    expect(pilledTapbacks([])).toEqual(new Set());
  });

  it("is not one whose pill a pending tapback of this page's has taken: that one keeps its line until it is recorded", () => {
    const pending: WebRequest = { requestId: "r9", state: "queued", sessionId: "dm:owner", text: "", timestamp: 6000, reply: { text: "Sure, give me a minute.", reaction: "laugh" } };
    expect([...pilledTapbacks(history, [pending])]).toEqual([]);
    // The pill shows the pending one, so the recorded one is said by its line.
    expect(collectReactions(history, [pending], {}, false).get("1")).toEqual([{ from: "you", reaction: expect.objectContaining({ kind: "laugh" }), pending: true }]);
    // A pending tapback on another message leaves this pill alone.
    expect([...pilledTapbacks(history, [{ ...pending, reply: { text: "A message from long ago that is not loaded", reaction: "laugh" } }])]).toEqual(["4"]);
  });
});

describe("a recorded tapback", () => {
  const actions: RowActions = { startReply() {}, react() {}, resend() {}, dismiss() {}, confirmDismiss() {}, showMessage() {} };
  const parsed = parseHistory(history);
  const render = (index: number, pilled: boolean) => renderToStaticMarkup(createElement(RecordedMessage, {
    message: history[index], parsed: parsed[index].parsed, quotedId: parsed[index].quotedId, reactions: [], afterTapback: false, pilled,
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
