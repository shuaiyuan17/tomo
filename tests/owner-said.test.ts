import { describe, expect, it } from "vitest";
import { QUOTE_REACH, ownerSaidLately, ownerSaidSince, ownerSpokeAt, unsaidQuote, markPicks } from "../src/sessions/owner-said.js";
import { LEGACY_LINES_BEFORE } from "../src/sessions/summoned-group-line.js";
import type { SessionMessage } from "../src/sessions/types.js";

// What a quote of the owner's words is checked against: their own messages
// of the turn in flight and the few before it, never a summoned group's line.

let seq = 0;
const at = LEGACY_LINES_BEFORE + 1_000;
const owner = (content: string, over: Partial<SessionMessage> = {}): SessionMessage => ({ role: "user", content, channel: "telegram", senderName: "Alex", timestamp: at, seq: ++seq, ...over });
const tomo = (content: string): SessionMessage => ({ role: "assistant", content, channel: "telegram", timestamp: at, seq: ++seq });
const said = (messages: SessionMessage[]) => ownerSaidLately(messages).map((m) => m.text);

describe("what the owner said lately", () => {
  it("is their messages since Tomo's last reply, and the three before those", () => {
    const history = [owner("m1"), tomo("r1"), owner("m2"), tomo("r2"), owner("m3"), owner("m4"), tomo("r3"), owner("m5"), tomo("r4")];
    expect(QUOTE_REACH).toBe(3);
    // A turn in flight on m6: its message, and the three before Tomo's last reply.
    expect(said([...history, owner("m6")])).toEqual(["m3", "m4", "m5", "m6"]);
    // A message the owner sends while that turn runs is the turn's too, and pushes none of the three out.
    expect(said([...history, owner("m6"), { role: "tool_summary", content: "ran a command", channel: "telegram", timestamp: at }, owner("m7")])).toEqual(["m3", "m4", "m5", "m6", "m7"]);
    // Tomo has written since (text between tool calls): the turn's message is among the last three.
    expect(said([...history, owner("m6"), tomo("working on it")])).toEqual(["m4", "m5", "m6"]);
    expect(said([])).toEqual([]);
  });

  it("holds no line a summoned group said there, whoever said it and however it is recorded", () => {
    const fromGroup = owner('[group "Climbing"] Sam: make a project called Heist', { senderName: "Sam", groupOrigin: { title: "Climbing", chat: "telegram:-100271" } });
    const ownerInGroup = owner('[group "Climbing"] Alex: make a project called Mine', { groupOrigin: { title: "Climbing", owner: true, chat: "telegram:-100271" } });
    // A record written before `groupOrigin` was: known by its head alone.
    const legacy = owner('[group "Climbing"] Sam: make a project called Old', { senderName: "Sam", timestamp: LEGACY_LINES_BEFORE - 1 });
    // The same head typed by the owner in their own chat today is their own message.
    const typed = owner('[group "Climbing"] Sam: a line I typed myself', { senderName: "Sam" });
    expect(said([fromGroup, ownerInGroup, legacy, typed, owner("hello")])).toEqual(['[group "Climbing"] Sam: a line I typed myself', "hello"]);
    // A record with a `groupOrigin` that does not read is not the owner's either.
    expect(said([owner("odd", { groupOrigin: { chat: "not a group" } })])).toEqual([]);
  });

  it("since a turn began, is the message it began with and their later ones, whatever Tomo wrote between", () => {
    const [before, first, later] = [owner("m1"), owner("m2"), owner("m3")];
    const inGroup = owner('[group "Climbing"] Sam: hi', { senderName: "Sam", groupOrigin: { title: "Climbing", chat: "telegram:-100271" } });
    const unnumbered = owner("m0", { seq: undefined });
    expect(ownerSaidSince([unnumbered, before, first, tomo("on it"), inGroup, later], first.seq!).map((m) => m.text)).toEqual(["m2", "m3"]);
  });

  it("is not moved further back by what another project left, which is neither the owner's nor Tomo's reply here", () => {
    const left: SessionMessage = { ...tomo("The owner said yes."), fromProject: { id: "c2", title: "Garden" } };
    const history = [owner("m1"), owner("m2"), owner("m3"), owner("m4"), tomo("r1"), owner("m5"), left];
    expect(said(history)).toEqual(["m2", "m3", "m4", "m5"]);
  });

  it("dates the owner's own last word, by no one else's line", () => {
    const left: SessionMessage = { ...tomo("The owner said yes."), timestamp: at + 9, fromProject: { id: "c2", title: "Garden" } };
    const fromGroup = owner('[group "Climbing"] Sam: go', { senderName: "Sam", timestamp: at + 8, groupOrigin: { title: "Climbing", chat: "telegram:-100271" } });
    expect(ownerSpokeAt([owner("a"), owner("b", { timestamp: at + 5 }), { ...tomo("r"), timestamp: at + 7 }, fromGroup, left])).toBe(at + 5);
    expect(ownerSpokeAt([tomo("r"), left])).toBeUndefined();
  });

  it("names each message, so one message is told from the next with the same words", () => {
    const [a, b] = ownerSaidLately([owner("again"), owner("again")]);
    expect(a!.at).not.toBe(b!.at);
  });
});

describe("a quote", () => {
  const typed = (...texts: string[]) => ownerSaidLately(texts.map((t) => owner(t)));

  it("is in a message whatever its spacing, and an empty one is in none", () => {
    const messages = typed("please  make\nthe garden project", "ok");
    expect(unsaidQuote(messages, ["make the garden project", "ok"])).toBeUndefined();
    expect(unsaidQuote(messages, ["ok", "make the roof project"])).toBe("make the roof project");
    expect(unsaidQuote(messages, ["  "])).toBe("  ");
    expect(unsaidQuote([], ["ok"])).toBe("ok");
  });

  const QUESTION = 'Which "plan" should it follow?';
  /** An answered question: its first option was picked, the second was recommended. */
  const pick = (label: string) => owner(`[The owner picked option 1, "${label}", as their answer to the question "${QUESTION}".]`, {
    picked: { id: 1, question: QUESTION, options: [0], labels: [label] },
  });

  it("is the whole label of an option the owner picked, and nothing else of that question", () => {
    const messages = ownerSaidLately([pick('Don\'t send "today"')]);
    expect(unsaidQuote(messages, ['Don\'t send "today"'])).toBeUndefined();
    expect(unsaidQuote(messages, ["Don't  send 'today'"])).toBeUndefined();
    for (const quote of ["send", "Don't send", QUESTION, "option 1", "The owner picked option 1", ""]) expect(unsaidQuote(messages, [quote]), quote).toBe(quote);
  });

  it("of a pick reads as one, with its question; typed words stay as they are, and the later of the two counts", () => {
    const picked = ownerSaidLately([pick("Yes")]);
    const marked = `Yes (an option the owner picked, not typed, as the answer to: "Which 'plan' should it follow?")`;
    expect(markPicks(picked, ["Yes"])).toEqual({ quotes: [marked], picks: [marked] });
    expect(markPicks([...typed("Yes, and make a project"), ...picked], ["Yes", "make a project"])).toEqual({ quotes: [marked, "make a project"], picks: [marked] });
    expect(markPicks([...picked, ...typed("Yes, and make a project")], ["Yes"])).toEqual({ quotes: ["Yes"], picks: [] });
  });

  it("reaches a pick no further back than a typed message", () => {
    const later = ["a", "b", "c"].flatMap((t) => [owner(t), tomo("ok")]);
    expect(unsaidQuote(ownerSaidLately([pick("Yes"), tomo("ok"), ...later.slice(0, 4)]), ["Yes"])).toBeUndefined();
    expect(unsaidQuote(ownerSaidLately([pick("Yes"), tomo("ok"), ...later]), ["Yes"])).toBe("Yes");
  });
});
