import { describe, expect, it } from "vitest";
import { agentReactCalls, collectReactions, reactedReplies, reactionState } from "../web/src/reactions.js";
import { parseHistory, rowHidden } from "../web/src/conversation-rows.js";
import { formatReactionMarker } from "../src/channels/text-utils.js";
import type { HistoryMessage, SubagentItem, WebRequest } from "../src/web/protocol.js";

// Reading the markers themselves: web-reply-markers.test.ts.

const msg = (id: string, role: HistoryMessage["role"], content: string, extra: Partial<HistoryMessage> = {}): HistoryMessage =>
  ({ id, role, content, timestamp: Number(id), channel: "web", ...extra });

describe("collectReactions", () => {
  const history = [
    msg("1", "user", "ship it?", { requestId: "r1" }),
    msg("2", "assistant", "Shipped. Tests are green."),
    msg("3", "user", formatReactionMarker("like", "Shipped. Tests are green.")),
    msg("4", "assistant", "NO_REPLY"),
    msg("5", "user", formatReactionMarker("love", "Shipped. Tests are green.")),
  ];
  it("one reaction per sender per message, the latest winning; Tomo's come from the daemon by request id", () => {
    const shown = collectReactions(history, [], { r1: "laugh", gone: "love" }, false);
    expect(shown.get("2")).toEqual([{ from: "you", reaction: expect.objectContaining({ kind: "love" }), at: 5, channel: "web" }]);
    expect(shown.get("1")).toEqual([{ from: "agent", reaction: expect.objectContaining({ kind: "laugh" }) }]);
    expect([...shown.keys()].sort()).toEqual(["1", "2"]);
  });
  it("a pending reaction shows at once, marked as sending; in a group, tapbacks are someone's", () => {
    const pending: WebRequest = { requestId: "p", state: "queued", sessionId: "s", text: "", reply: { text: "ship it?", reaction: "question" } };
    expect(collectReactions(history, [pending], {}, false).get("1")).toEqual([{ from: "you", pending: true, reaction: expect.objectContaining({ kind: "question" }) }]);
    expect(collectReactions(history, [], {}, true).get("2")![0].from).toBe("participant");
  });
});

describe("Tomo's reactions on another channel's messages, from its react_to_message calls", () => {
  const im = (id: string, role: HistoryMessage["role"], content: string): HistoryMessage => msg(id, role, content, { channel: "imessage" });
  const react = (id: string, ts: number, activity: Record<string, unknown>, isError = false): SubagentItem[] => [
    { kind: "tool", id: `t${id}`, toolUseId: id, name: "mcp__tomo-internal__react_to_message", summary: "", input: "{}", inputTruncated: false, ts,
      activity: { kind: "react_to_message", target: "dm:owner", toOwner: true, reaction: "like", ...activity } } as SubagentItem,
    { kind: "result", id: `r${id}`, toolUseId: id, output: isError ? "react_to_message failed: x" : "OK. Reaction sent.", truncated: false, isError, ts: ts + 1 },
  ];
  const here = (a: { toOwner?: true }) => !!a.toOwner;
  const shownFor = (history: HistoryMessage[], items: SubagentItem[]) => reactionState(history, [], {}, false, true, agentReactCalls(items, here)).reactions;

  it("an iMessage 'ok' that Tomo only liked: the 👍 is on its bubble and the silence after it shows nothing", () => {
    const history = [im("100", "assistant", "Deployed."), im("200", "user", "ok"), im("400", "assistant", "NO_REPLY")];
    const calls = agentReactCalls(react("x", 300, {}), here);
    expect(shownFor(history, react("x", 300, {})).get("200")).toEqual([{ from: "agent", reaction: expect.objectContaining({ kind: "like", emoji: "👍" }) }]);
    const reacted = reactedReplies(history, calls);
    expect([...reacted]).toEqual(["400"]);
    const parsed = parseHistory(history);
    expect(rowHidden("assistant", parsed[2].parsed, false, false, false, reacted.has("400"))).toBe(true);
    // A silence with no reaction keeps its "No reply" line.
    expect(rowHidden("assistant", parsed[2].parsed, false, false, false, false)).toBe(false);
  });

  it("`match` picks the newest inbound message holding it; a tapback or Tomo's own text is never the target", () => {
    const history = [im("100", "user", "ship the build"), im("200", "assistant", "ship the build too?"), im("300", "user", "thanks"),
      im("400", "user", formatReactionMarker("love", "ship the build too?"))];
    const shown = shownFor(history, react("x", 500, { match: "SHIP", reaction: "love" }));
    expect(shown.get("100")).toEqual([{ from: "agent", reaction: expect.objectContaining({ kind: "love" }) }]);
    // Without match: the latest inbound message, skipping the owner's tapback.
    expect(shownFor(history, react("y", 500, {})).get("300")?.[0].from).toBe("agent");
  });

  it("the latest call wins, a removal takes it back, failed calls and other chats' calls count for nothing", () => {
    const history = [im("100", "user", "ok"), im("400", "assistant", "NO_REPLY")];
    expect(shownFor(history, [...react("a", 200, {}), ...react("b", 250, { reaction: "laugh" })]).get("100")?.map((r) => r.reaction.kind)).toEqual(["laugh"]);
    expect(shownFor(history, [...react("a", 200, {}), ...react("b", 250, { remove: true })]).get("100")).toBeUndefined();
    expect(shownFor(history, react("a", 200, {}, true)).get("100")).toBeUndefined();
    const elsewhere = react("a", 200, { target: "telegram:-5", toOwner: undefined, targetId: "other" });
    expect(shownFor(history, elsewhere).get("100")).toBeUndefined();
    expect(reactedReplies(history, agentReactCalls(react("a", 200, {}, true), here)).size).toBe(0);
  });

  it("a web message's reaction stays the daemon's (no second pill); a later turn's silence is not the reacting turn's", () => {
    const history = [msg("100", "user", "ok", { requestId: "r1" }), msg("150", "assistant", "NO_REPLY")];
    const items = react("a", 120, {});
    expect(reactionState(history, [], { r1: "like" }, false, true, agentReactCalls(items, here)).reactions.get("100")).toHaveLength(1);
    expect([...reactedReplies(history, agentReactCalls(items, here))]).toEqual(["150"]);
    const later = [im("100", "user", "ok"), im("200", "assistant", "Sure."), im("300", "user", "and now?"), im("400", "assistant", "NO_REPLY")];
    expect([...reactedReplies(later, agentReactCalls(react("a", 250, {}), here))]).toEqual([]);
  });
});
