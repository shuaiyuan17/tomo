import { describe, expect, it } from "vitest";
import { QUOTE_REACH, ownerSaidLately, unsaidQuote } from "../src/sessions/owner-said.js";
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

  it("names each message, so one message is told from the next with the same words", () => {
    const [a, b] = ownerSaidLately([owner("again"), owner("again")]);
    expect(a!.at).not.toBe(b!.at);
  });
});

describe("a quote", () => {
  it("is in a message whatever its spacing, and an empty one is in none", () => {
    const messages = ["please  make\nthe garden project", "ok"];
    expect(unsaidQuote(messages, ["make the garden project", "ok"])).toBeUndefined();
    expect(unsaidQuote(messages, ["ok", "make the roof project"])).toBe("make the roof project");
    expect(unsaidQuote(messages, ["  "])).toBe("  ");
    expect(unsaidQuote([], ["ok"])).toBe("ok");
  });
});
