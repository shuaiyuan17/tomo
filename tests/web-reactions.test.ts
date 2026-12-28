import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { agentReactCalls, reactionState, sameReactCalls } from "../web/src/reactions.js";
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
    const shown = reactionState(history, [], { r1: "laugh", gone: "love" }, false, true).reactions;
    expect(shown.get("2")).toEqual([{ from: "you", reaction: expect.objectContaining({ kind: "love" }), at: 5, channel: "web" }]);
    expect(shown.get("1")).toEqual([{ from: "agent", reaction: expect.objectContaining({ kind: "laugh" }) }]);
    expect([...shown.keys()].sort()).toEqual(["1", "2"]);
  });
  it("a pending reaction shows at once, marked as sending; in a group, tapbacks are someone's", () => {
    const pending: WebRequest = { requestId: "p", state: "queued", sessionId: "s", text: "", reply: { text: "ship it?", reaction: "question" } };
    expect(reactionState(history, [pending], {}, false, true).reactions.get("1")).toEqual([{ from: "you", pending: true, reaction: expect.objectContaining({ kind: "question" }) }]);
    expect(reactionState(history, [], {}, true, true).reactions.get("2")![0].from).toBe("participant");
  });
});

describe("Tomo's reactions on another channel's messages, from the message the daemon named", () => {
  const im = (id: string, role: HistoryMessage["role"], content: string, extra: Partial<HistoryMessage> = {}): HistoryMessage =>
    msg(id, role, content, { channel: "imessage", ...extra });
  /** A react_to_message call and its result, naming the message by channel, timestamp and text (as the daemon does). */
  const react = (id: string, ts: number, target: { channel?: string; at: number; text: string } | null, activity: Record<string, unknown> = {}, isError = false): SubagentItem[] => [
    { kind: "tool", id: `t${id}`, toolUseId: id, name: "mcp__tomo-internal__react_to_message", summary: "", input: "{}", inputTruncated: false, ts,
      activity: { kind: "react_to_message", target: "dm:owner", reaction: "like", ...activity } } as SubagentItem,
    { kind: "result", id: `r${id}`, toolUseId: id, output: "", truncated: false, isError, ts: ts + 1,
      ...(target && !isError ? { outcome: { reacted: { channel: "imessage", ...target } } } : {}) } as SubagentItem,
  ];
  const shownFor = (history: HistoryMessage[], items: SubagentItem[]) => reactionState(history, [], {}, false, true, agentReactCalls(items)).reactions;
  const agent = (kind: string) => [{ from: "agent", reaction: expect.objectContaining({ kind }) }];

  it("an iMessage 'ok' that Tomo only liked: the 👍 is on its bubble, and the silence after it shows nothing", () => {
    const history = [im("100", "assistant", "Deployed."), im("200", "user", "ok"), im("400", "assistant", "NO_REPLY")];
    expect(shownFor(history, react("x", 300, { at: 200, text: "ok" })).get("200")).toEqual([{ from: "agent", reaction: expect.objectContaining({ kind: "like", emoji: "👍" }) }]);
    expect(rowHidden("assistant", parseHistory(history)[2].parsed, false, false)).toBe(true);
  });

  it("a group line (its sender in front) and a summoned one are found by their channel, time and recorded words", () => {
    const history = [im("200", "user", "Alice ✨ (Alice Example): see you at 8"), im("300", "user", "[group Family] Bob:   dinner?")];
    expect(shownFor(history, react("x", 400, { at: 200, text: "Alice ✨ (Alice Example): see you at 8" })).get("200")).toEqual(agent("like"));
    expect(shownFor(history, react("y", 400, { at: 300, text: "[group Family] Bob: dinner?" })).get("300")).toEqual(agent("like"));
    // Only part of the line is not the line.
    expect(shownFor(history, react("z", 400, { at: 200, text: "see you at 8" })).size).toBe(0);
  });

  it("whole words, not contained ones: \"ok\" in the same second as \"ok, looks good\" is not that one; a long one is found by its start", () => {
    const second = [msg("1", "user", "ok, looks good", { channel: "telegram", timestamp: 7000 }), msg("2", "user", "ok", { channel: "telegram", timestamp: 7000 })];
    const tg = (id: string, text: string) => react(id, 8000, { channel: "telegram", at: 7000, text });
    expect([...shownFor(second, tg("a", "ok")).keys()]).toEqual(["2"]);
    expect([...shownFor(second.slice(0, 1), tg("b", "ok")).keys()]).toEqual([]);
    const long = "A".repeat(50) + " and then some more words after the cut";
    const cut = [...long].slice(0, 60).join("");
    expect([...shownFor([im("9", "user", long)], react("c", 20, { at: 9, text: cut })).keys()]).toEqual(["9"]);
  });

  it("the channel and time must both fit: the same words on another channel, or at another time, get nothing", () => {
    const history = [msg("200", "user", "ok", { channel: "telegram" }), im("250", "user", "ok")];
    const shown = shownFor(history, react("x", 300, { at: 250, text: "ok" }));
    expect(shown.get("250")).toEqual(agent("like"));
    expect(shown.get("200")).toBeUndefined();
    expect(shownFor(history, react("y", 300, { channel: "telegram", at: 250, text: "ok" })).size).toBe(0);
    // Not loaded (an old message the call matched), or words that do not fit: no pill, no error.
    expect(shownFor(history, react("z", 300, { at: 5, text: "ok" })).size).toBe(0);
    expect(shownFor(history, react("w", 300, { at: 250, text: "something else" })).size).toBe(0);
    expect(shownFor(history, react("v", 300, { at: 250, text: "o" })).size).toBe(0);
  });

  it("whatever the call named as its target (a bare handle, an identity), the message is the one the daemon named", () => {
    const history = [im("200", "user", "ok")];
    expect(shownFor(history, react("x", 300, { at: 200, text: "ok" }, { target: "imessage:+15550100" })).get("200")).toEqual(agent("like"));
  });

  it("two messages of one millisecond and channel: the words decide, and if they cannot, nothing shows", () => {
    const history = [im("200", "user", "ok"), msg("201", "user", "ok too", { channel: "imessage", timestamp: 200 })];
    expect([...shownFor(history, react("x", 300, { at: 200, text: "ok too" })).keys()]).toEqual(["201"]);
    expect([...shownFor(history, react("y", 300, { at: 200, text: "ok" })).keys()]).toEqual(["200"]);
    const twice = [im("200", "user", "ok"), msg("201", "user", "ok", { channel: "imessage", timestamp: 200 })];
    expect(shownFor(twice, react("z", 300, { at: 200, text: "ok" })).size).toBe(0);
  });

  it("the latest call wins, a removal takes it back; failed calls and older records (no target) count for nothing", () => {
    const history = [im("100", "user", "ok"), im("400", "assistant", "NO_REPLY")];
    const at = { at: 100, text: "ok" };
    expect(shownFor(history, [...react("a", 200, at), ...react("b", 250, at, { reaction: "laugh" })]).get("100")).toEqual(agent("laugh"));
    expect(shownFor(history, [...react("a", 200, at), ...react("b", 250, at, { remove: true })]).get("100")).toBeUndefined();
    expect(shownFor(history, react("a", 200, at, {}, true)).get("100")).toBeUndefined();
    expect(shownFor(history, react("a", 200, null)).get("100")).toBeUndefined();
  });

  it("reacted, then answered in words: the answer shows", () => {
    const history = [im("100", "user", "ok"), im("300", "assistant", "Done, it's merged.")];
    expect(shownFor(history, react("a", 200, { at: 100, text: "ok" })).get("100")).toEqual(agent("like"));
    expect(rowHidden("assistant", parseHistory(history)[1].parsed, false, false)).toBe(false);
  });

  it("a web message's reaction stays the daemon's record (no second pill)", () => {
    const history = [msg("100", "user", "ok", { requestId: "r1" })];
    const items = react("a", 120, { channel: "web", at: 100, text: "ok" });
    expect(reactionState(history, [], { r1: "like" }, false, true, agentReactCalls(items)).reactions.get("100")).toHaveLength(1);
  });

  it("the same calls keep the same list: a poll bringing other tool calls recomputes nothing", () => {
    const one = agentReactCalls(react("a", 200, { at: 100, text: "ok" }));
    expect(sameReactCalls(one, agentReactCalls([...react("a", 200, { at: 100, text: "ok" })]))).toBe(true);
    expect(sameReactCalls(one, agentReactCalls([...react("a", 200, { at: 100, text: "ok" }), ...react("b", 300, { at: 100, text: "ok" })]))).toBe(false);
    const source = readFileSync(resolve(import.meta.dirname, "../web/src/conversation.tsx"), "utf8");
    expect(source).toMatch(/if \(!sameReactCalls\(lastReactCalls\.current, next\)\) lastReactCalls\.current = next;/);
  });
});
