import { describe, expect, it } from "vitest";
import type { HistoryMessage, SessionTools, SubagentItem, WebRequest } from "../src/web/protocol.js";
import { asSaid, blockKey, interleave, jumpLabel, jumpVisible, mergeTools, messageKey, NO_TOOLS, pendingKey, unseenKeys } from "../web/src/inline-tools.js";
import { chatRows, openingAnchors, rowId, runningStep } from "../web/src/chat-rows.js";

const msg = (id: string, role: "user" | "assistant", timestamp: number, extra: Partial<HistoryMessage> = {}): HistoryMessage =>
  ({ id, role, content: id, channel: "web", timestamp, ...extra });
let offset = 0;
const call = (id: string, name: string, ts: number, done = true): SubagentItem[] => {
  const at = (offset += 100);
  return [{ kind: "tool", id: `${at}:0`, toolUseId: id, name, summary: `${name} x`, input: "{}", inputTruncated: false, ts },
    ...(done ? [{ kind: "result" as const, id: `${at + 50}:0`, toolUseId: id, output: "ok", truncated: false, isError: false }] : [])];
};
const shape = (out: ReturnType<typeof interleave>) => [
  ...out.entries.map((e) => e.kind === "message" ? e.message.id : `${e.block.kind}:${e.block.key}`), "|",
  ...out.trailing.map((b) => `${b.kind}:${b.key}`)];

describe("interleave: tool calls between the chat's messages", () => {
  it("places each turn's calls before the message that follows them; one call is a row, a run is a group", () => {
    const messages = [msg("u1", "user", 100), msg("a1", "assistant", 500), msg("u2", "user", 600), msg("a2", "assistant", 900)];
    const items = [...call("r1", "Read", 200), ...call("b1", "Bash", 300), ...call("g1", "Grep", 700)];
    expect(shape(interleave(messages, items))).toEqual(["u1", "group:calls:r1", "a1", "u2", "tool:call:g1", "a2", "|"]);
  });
  it("text is interleaved, never folded: narration between two runs splits them", () => {
    const messages = [msg("u1", "user", 100), msg("a1", "assistant", 300), msg("a2", "assistant", 600)];
    const items = [...call("r1", "Read", 200), ...call("r2", "Read", 250), ...call("b1", "Bash", 400), ...call("b2", "Bash", 500)];
    expect(shape(interleave(messages, items))).toEqual(["u1", "group:calls:r1", "a1", "group:calls:b1", "a2", "|"]);
  });
  it("calls after the last message are the running turn's (how its group is labelled: web-subagent.test.ts)", () => {
    const items = [...call("r1", "Read", 200), ...call("b1", "Bash", 300, false)];
    const out = interleave([msg("u1", "user", 100)], items);
    expect(shape(out)).toEqual(["u1", "|", "group:calls:r1"]);
    expect(out.trailing[0]).toMatchObject({ kind: "group", tools: [{ toolUseId: "r1" }, { toolUseId: "b1" }] });
  });
  it("drops calls before the oldest loaded message (older history not loaded) and calls without a time", () => {
    const items = [...call("old", "Read", 50), { kind: "tool", id: "1:0", toolUseId: "nots", name: "X", summary: "", input: "{}", inputTruncated: false } as SubagentItem,
      ...call("r1", "Read", 200)];
    expect(shape(interleave([msg("u1", "user", 100), msg("a1", "assistant", 300)], items, 100))).toEqual(["u1", "tool:call:r1", "a1", "|"]);
  });
  it("leaves reactions out, done or failed: the reaction shows on the bubble; a turn that only reacted has no row", () => {
    const react = (id: string, ts: number, isError = false): SubagentItem[] => {
      const [tool, result] = call(id, "mcp__tomo-internal__react_to_message", ts);
      return [{ ...tool, activity: { kind: "react_to_message", target: "dm:o", reaction: "like" } } as SubagentItem, { ...result, isError } as SubagentItem];
    };
    const messages = [msg("u1", "user", 100), msg("a1", "assistant", 500), msg("u2", "user", 600), msg("a2", "assistant", 900)];
    const items = [...react("x1", 200, true), ...react("x2", 300), ...call("r1", "Read", 700), ...react("x3", 750), ...call("b1", "Bash", 800),
      ...react("x4", 950)];
    const out = interleave(messages, items);
    expect(shape(out)).toEqual(["u1", "a1", "u2", "group:calls:r1", "a2", "|"]);
    expect(out.entries[3]).toMatchObject({ block: { tools: [{ toolUseId: "r1" }, { toolUseId: "b1" }] } });
    // A call whose input could not be read has no activity: its name is enough.
    expect(shape(interleave([msg("u1", "user", 100)], call("x5", "mcp__tomo-internal__react_to_message", 200)))).toEqual(["u1", "|"]);
  });
  it("keys are stable: paging in older history and live growth keep a run's key", () => {
    const base = [...call("r1", "Read", 200), ...call("r2", "Read", 210)];
    const before = interleave([msg("u1", "user", 100)], base).trailing[0].key;
    const grown = interleave([msg("u1", "user", 100)], [...base, ...call("b1", "Bash", 220)]).trailing[0].key;
    const paged = interleave([msg("u0", "user", 10), msg("a0", "assistant", 20), msg("u1", "user", 100)], [...call("e1", "Read", 15), ...base]);
    expect(grown).toBe(before);
    expect(paged.trailing[0].key).toBe(before);
    expect(before).toBe("calls:r1");
  });
});

describe("a turn's words and steps stand in the order they came", () => {
  const block = (id: string, at?: number) => ({ type: "block" as const, sessionId: "s", requestId: "q", id, text: id, ...(at !== undefined ? { at } : {}) });
  const pending = (requestId: string, timestamp: number) => ({ requestId, sessionId: "s", state: "running", text: requestId, timestamp }) as WebRequest;
  /** One.\nTwo.\nThree. */
  const reply = (...at: number[]) => {
    const words = ["One.", "Two.", "Three."].slice(0, at.length);
    let start = 0;
    return msg("a1", "assistant", 900, { content: words.join("\n"), said: words.map((text, i) => { const place = { start, at: at[i]! }; start += text.length + 1; return place; }) });
  };
  const partsOf = (out: ReturnType<typeof interleave>, id: string) => out.entries.flatMap((e) => e.kind === "message" && e.message.id === id && e.parts ? e.parts.map((p) => p.kind === "words" ? p.text.trim() : p.key) : []);

  it("while it runs: words among the calls by when they were written, the running call last; words in the same instant lead to the call", () => {
    const items = [...call("r1", "Read", 200), ...call("b1", "Bash", 400, false)];
    expect(shape(interleave([msg("u1", "user", 100)], items, 0, { live: [block("w1", 200), block("w2", 300)] })))
      .toEqual(["u1", "|", "live:w1", "tool:call:r1", "live:w2", "tool:call:b1"]);
    // From a Tomo that sends no time: after the calls.
    expect(shape(interleave([msg("u1", "user", 100)], items, 0, { live: [block("w1")] }))).toEqual(["u1", "|", "group:calls:r1", "live:w1"]);
  });
  it("recorded: the same order, inside the one message; words with nothing between them stay one text", () => {
    const items = [...call("p1", "Read", 150), ...call("r1", "Read", 250), ...call("b1", "Bash", 350)];
    const out = interleave(asSaid([msg("u1", "user", 100), reply(200, 300, 400)]), items);
    expect(shape(out)).toEqual(["u1", "tool:call:p1", "a1", "|"]);
    expect(partsOf(out, "a1")).toEqual(["One.", "call:r1", "Two.", "call:b1", "Three."]);
    expect(partsOf(interleave(asSaid([reply(200, 300, 400)]), call("b1", "Bash", 350)), "a1")).toEqual(["One.\nTwo.", "call:b1", "Three."]);
    expect(partsOf(interleave(asSaid([reply(200, 300, 400)]), call("b1", "Bash", 150)), "a1")).toEqual([]);
  });
  it("a call after a reply's last words comes after it, whenever the reply was recorded", () => {
    expect(shape(interleave(asSaid([msg("u1", "user", 100), reply(200), msg("u2", "user", 950)]), call("b1", "Bash", 300)))).toEqual(["u1", "a1", "tool:call:b1", "u2", "|"]);
  });
  it("a reply the owner wrote into is in pieces around their message, each dated by its own last words", () => {
    const messages = [msg("u1", "user", 100), msg("u2", "user", 250), reply(200, 300, 400)];
    const said = asSaid(messages);
    expect(said.map((m) => [m.id, m.content, m.timestamp])).toEqual([["u1", "u1", 100], ["a1~0", "One.", 200], ["u2", "u2", 250], ["a1", "Two.\nThree.", 400]]);
    // The same objects for the same record, so a poll re-renders nothing.
    expect(asSaid([...messages])[1]).toBe(said[1]);
    expect(shape(interleave(said, [...call("r1", "Read", 220), ...call("b1", "Bash", 350)]))).toEqual(["u1", "a1~0", "tool:call:r1", "u2", "a1", "|"]);
    // Without times nothing is split or moved.
    const old = [msg("u1", "user", 100), msg("a1", "assistant", 900)];
    expect(asSaid(old)).toBe(old);
  });
  it("a message not recorded yet keeps what came before it above it, in its row; the step still running is told there", () => {
    const items = call("b1", "Bash", 300, false);
    const out = interleave([msg("u1", "user", 100)], items, 0, { live: [block("w1", 200), block("w2", 500)], pending: [pending("q2", 400)] });
    expect(out.beforePending.map((list) => list.map((b) => b.key))).toEqual([["w1", "call:b1"]]);
    expect(out.trailing.map((b) => b.key)).toEqual(["w2"]);
    const rows = chatRows(out.entries, [pending("q2", 400)], true, out.beforePending);
    expect(rows.map((row) => row.id)).toEqual(["u1", "sent:q2"]);
    expect(runningStep(rows)).toBe("call:b1");
    expect(runningStep(chatRows(interleave([msg("u1", "user", 100), msg("u2", "user", 400), msg("u3", "user", 450)], items).entries, [], true))).toBe("call:b1");
    // It returned, or a reply came after it: nothing up there runs.
    expect(runningStep(chatRows(interleave([msg("u1", "user", 100), msg("u2", "user", 400)], call("b2", "Bash", 300)).entries, [], true))).toBeUndefined();
    expect(runningStep(chatRows(interleave([msg("u1", "user", 100), msg("a1", "assistant", 400)], items).entries, [], true))).toBeUndefined();
  });
  it("words are never folded with a turn's cards", () => {
    const cards = Array.from({ length: 8 }, (_, i) => {
      const [tool, result] = call(`c${i}`, "mcp__tomo-internal__task_spawn", 200 + i * 10);
      return [{ ...tool, activity: { kind: "task_spawn", title: `T${i}`, brief: "b" } } as SubagentItem, { ...result, outcome: { kind: "task_spawn", id: `s${i}` } } as unknown as SubagentItem];
    }).flat();
    const out = interleave([msg("u1", "user", 100)], cards, 0, { live: [block("w1", 265)] });
    expect(out.trailing.map((b) => b.kind)).toEqual([...Array.from({ length: 6 }, () => "card"), "more", "live", "more"]);
  });
});

describe("mergeTools", () => {
  const page = (items: SubagentItem[], end: number, transcript = "t"): SessionTools => ({ items, end, transcript, complete: true });
  it("a scan replaces; a tail appends only new ids; a new transcript replaces", () => {
    const a = call("a", "Read", 1); const b = call("b", "Bash", 2);
    const full = mergeTools(NO_TOOLS, page(a, 10), "full");
    const tail = mergeTools(full, page([...a, ...b], 20), "newer");
    expect(tail.items.map((i) => i.id)).toEqual([...a, ...b].map((i) => i.id));
    expect(tail.end).toBe(20);
    expect(mergeTools(tail, page(b, 5, "other"), "newer").items).toEqual(b);
  });
  it("a scan that stopped at its cap takes away no call that is here; one of a shorter transcript does", () => {
    const [a, b, c] = [call("a", "Read", 1), call("b", "Bash", 2), call("c", "Read", 3)];
    const loaded = mergeTools(NO_TOOLS, page([...a, ...b], 20), "full");
    expect(mergeTools(loaded, page([...b, ...c], 30), "full").items).toEqual([...a, ...b, ...c]);
    expect(mergeTools(loaded, page(b, 10), "full").items).toEqual(b);
  });
  it("a scan that stopped at its cap is marked incomplete (the chat says older calls are not shown); tails keep the mark", () => {
    const capped = mergeTools(NO_TOOLS, { items: call("a", "Read", 1), end: 10, transcript: "t", complete: false }, "full");
    expect(capped.complete).toBe(false);
    expect(mergeTools(capped, page(call("b", "Bash", 2), 20), "newer").complete).toBe(false);
    expect(mergeTools(capped, page([], 30), "full").complete).toBe(true);
  });
  it("a tail that brings nothing new returns the same state, so the chat does not re-render for a quiet poll", () => {
    const full = mergeTools(NO_TOOLS, page(call("a", "Read", 1), 10), "full");
    expect(mergeTools(full, page([], 10), "newer")).toBe(full);
    expect(mergeTools(full, page(full.items, 10), "newer")).toBe(full);
    expect(mergeTools(full, page([], 12), "newer")).not.toBe(full);
    expect(mergeTools(full, { ...page([], 10), unreadable: 1 }, "newer").unreadable).toBe(true);
  });
});

describe("new-message counter", () => {
  it("a streamed reply and its recorded copy count once; paged-in older messages never count", () => {
    const baseline = new Set([messageKey(msg("u1", "user", 1, { requestId: "q1" })), "reply:x"]);
    const streaming = [...baseline, blockKey({ requestId: "q2", turnId: "turn2" })];
    expect(unseenKeys(baseline, streaming).size).toBe(1);
    const recorded = [...baseline, messageKey(msg("a2", "assistant", 5, { requestId: "q2", turnId: "turn2" })), blockKey({ requestId: "q2", turnId: "turn2" })];
    expect([...unseenKeys(baseline, recorded)]).toEqual(["reply:turn2"]);
    expect(unseenKeys(baseline, ["msg:older", ...baseline]).size).toBe(0);
    expect(pendingKey({ requestId: "q3" })).toBe(messageKey(msg("u3", "user", 6, { requestId: "q3" })));
  });
  it("labels, and the pill shows only with conversation below: a new message, or the last row out of view", () => {
    expect(jumpLabel(0)).toBe(""); expect(jumpLabel(1)).toBe("1 new message"); expect(jumpLabel(3)).toBe("3 new messages");
    // At the end (or following it) the scroller reports nothing below: never shown.
    expect(jumpVisible({ canScrollEnd: false, lastRowVisible: false, unseen: 4 })).toBe(false);
    expect(jumpVisible({ canScrollEnd: true, lastRowVisible: true, unseen: 0 })).toBe(false);
    expect(jumpVisible({ canScrollEnd: true, lastRowVisible: false, unseen: 0 })).toBe(true);
    expect(jumpVisible({ canScrollEnd: true, lastRowVisible: true, unseen: 2 })).toBe(true);
  });
});

describe("chatRows: the Message Scroller's rows", () => {
  const request = (requestId: string, extra: Partial<WebRequest> = {}): WebRequest => ({ requestId, sessionId: "s", state: "running", text: requestId, ...extra } as WebRequest);
  const shapeOf = (rows: ReturnType<typeof chatRows>) => rows.map((row) => `${row.id}${row.anchor ? "*" : ""}${row.kind === "message" && row.before.length ? `[${row.before.map((t) => t.key).join(",")}]` : ""}`);
  it("tool calls ride in the row of the message they precede: loading them grows a row, never inserts one", () => {
    const messages = [msg("u1", "user", 100), msg("a1", "assistant", 500), msg("u2", "user", 600), msg("a2", "assistant", 900)];
    const before = chatRows(interleave(messages, []).entries, [], false);
    const after = chatRows(interleave(messages, [...call("r1", "Read", 200), ...call("b1", "Bash", 300), ...call("g1", "Grep", 700)]).entries, [], false);
    expect(after.map((row) => row.id)).toEqual(before.map((row) => row.id));
    expect(shapeOf(after)).toEqual(["u1", "a1[calls:r1]", "u2*", "a2[call:g1]"]);
  });
  it("only the latest user message anchors (pending or recorded); a web message keeps one id from bubble to record", () => {
    const history = [msg("u1", "user", 100), msg("a1", "assistant", 200)];
    const sent = chatRows(interleave(history, []).entries, [request("q2")], true);
    expect(shapeOf(sent)).toEqual(["u1", "a1", "sent:q2*"]);
    const recorded = chatRows(interleave([...history, msg("x9", "user", 300, { requestId: "q2" })], []).entries, [], true);
    expect(shapeOf(recorded)).toEqual(["u1", "a1", "sent:q2*"]);
    expect(rowId(msg("x9", "user", 300, { requestId: "q2" }))).toBe("sent:q2");
    expect(rowId(msg("a9", "assistant", 300, { requestId: "q2" }))).toBe("a9");
    const queued = chatRows(interleave(history, []).entries, [request("q2"), request("q3", { state: "queued" })], false);
    expect(shapeOf(queued)).toEqual(["u1", "a1", "sent:q2", "sent:q3*"]);
  });
  it("only the rows a conversation opened with may anchor; what this tab sends never does", () => {
    const opened = openingAnchors(["u1", "a1", "u2"], new Set());
    expect([...opened]).toEqual(["u1", "a1", "u2"]);
    expect(opened.has("sent:q9")).toBe(false);
    // A first message into an empty conversation, claimed by this tab before its row shows.
    expect([...openingAnchors(["sent:q1"], new Set(["sent:q1"]))]).toEqual([]);
  });
  it("history paged in above only prepends; live content with no row to ride in gets one", () => {
    const newer = chatRows(interleave([msg("u2", "user", 600), msg("a2", "assistant", 700)], []).entries, [], false).map((row) => row.id);
    const paged = chatRows(interleave([msg("u1", "user", 100), msg("a1", "assistant", 200), msg("u2", "user", 600), msg("a2", "assistant", 700)], []).entries, [], false).map((row) => row.id);
    expect(paged.slice(-newer.length)).toEqual(newer);
    expect(shapeOf(chatRows([], [], true))).toEqual(["live"]);
    expect(chatRows([], [], false)).toEqual([]);
  });
});
