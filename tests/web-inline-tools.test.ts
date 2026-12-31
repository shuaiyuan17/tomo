import { describe, expect, it } from "vitest";
import type { HistoryMessage, SessionTools, SubagentItem, ToolActivity, WebRequest } from "../src/web/protocol.js";
import { asSaid, blockKey, interleave, jumpLabel, jumpVisible, keepSame, mergeTools, messageKey, NO_TOOLS, pendingKey, unseenKeys } from "../web/src/inline-tools.js";
import { chatRows, rowId, runningStep } from "../web/src/chat-rows.js";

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
});

describe("what a turn left behind goes under everything else it put out", () => {
  const block = (id: string, at: number) => ({ type: "block" as const, sessionId: "s", requestId: "q", id, text: id, at });
  const did = (id: string, ts: number, activity: ToolActivity, done = true): SubagentItem[] => {
    const [tool, result] = call(id, `mcp__tomo-internal__${activity.kind}`, ts, done);
    return [{ ...tool, activity } as SubagentItem, ...(result ? [{ ...result, outcome: {} } as SubagentItem] : [])];
  };
  const spawn = (id: string, ts: number, done = true) => did(id, ts, { kind: "task_spawn", title: id, brief: "b" }, done);
  const send = (id: string, ts: number, over: object = {}) => did(id, ts, { kind: "send_message", target: "telegram:-2", mode: "direct", text: "hi", chars: 2, ...over } as ToolActivity);
  const said = (id: string, recorded: number, ...at: number[]) => {
    const words = at.map((_, i) => `Word ${i}.`);
    let start = 0;
    return msg(id, "assistant", recorded, { content: words.join("\n"), said: words.map((text, i) => { const place = { start, at: at[i]! }; start += text.length + 1; return place; }) });
  };
  const calls = (out: ReturnType<typeof interleave>) => [...out.entries.flatMap((e) => e.kind === "tools" ? [e.block] : []), ...out.beforePending.flat(), ...out.trailing]
    .flatMap((b) => b.kind === "left" ? [b.calls.map((c) => c.toolUseId)] : []);
  const u1 = msg("u1", "user", 100);

  it("one block under the reply, whenever each was done; the other steps stay where they came", () => {
    const items = [...spawn("s1", 150), ...call("r1", "Read", 200), ...spawn("s2", 250), ...call("b1", "Bash", 350), ...spawn("s3", 450)];
    const out = interleave(asSaid([u1, said("a1", 500, 300, 400)]), items);
    expect(shape(out)).toEqual(["u1", "tool:call:r1", "a1", "left:left:s1", "|"]);
    expect(out.entries[2]).toMatchObject({ parts: [{ kind: "words" }, { key: "call:b1" }, { kind: "words" }] });
    expect(calls(out)).toEqual([["s1", "s2", "s3"]]);
    // In the reply's own row, after it.
    expect(chatRows(out.entries, [], false).map((row) => row.kind === "message" ? [row.id, row.before.length, row.after.map((b) => b.key)] : [])).toEqual([["u1", 0, []], ["a1", 1, ["left:s1"]]]);
  });
  it("while it runs: the same block under the words so far, under the same key once it is recorded", () => {
    const items = [...spawn("s1", 150), ...spawn("s2", 250), ...call("b1", "Bash", 350)];
    const live = interleave([u1], items, 0, { live: [block("w1", 200), block("w2", 300)] });
    expect(shape(live)).toEqual(["u1", "|", "live:w1", "live:w2", "tool:call:b1", "left:left:s1"]);
    const recorded = interleave(asSaid([u1, said("a1", 500, 200, 300)]), items);
    expect(shape(recorded)).toEqual(["u1", "a1", "tool:call:b1", "left:left:s1", "|"]);
    expect(calls(recorded)).toEqual(calls(live));
  });
  it("work done after the last words, up to the end of the turn, is that turn's; the next turn's is not", () => {
    const messages = asSaid([u1, said("a1", 500, 200), msg("u2", "user", 600), said("a2", 900, 800)]);
    const items = [...spawn("s1", 400), ...spawn("s2", 700)];
    expect(shape(interleave(messages, items))).toEqual(["u1", "a1", "left:left:s1", "u2", "a2", "left:left:s2", "|"]);
    // A turn nobody asked for, right after: its work begins after the first was recorded.
    expect(calls(interleave(asSaid([u1, said("a1", 500, 200), said("a2", 900, 800)]), items))).toEqual([["s1"], ["s2"]]);
  });
  it("a turn without words: under its steps, above the owner's next message", () => {
    const items = [...spawn("s1", 200), ...call("r1", "Read", 300)];
    const out = interleave([u1, msg("u2", "user", 400)], items);
    expect(shape(out)).toEqual(["u1", "tool:call:r1", "left:left:s1", "u2", "|"]);
    expect(chatRows(out.entries, [], false)[1]).toMatchObject({ before: [{ kind: "tool" }, { kind: "left" }], after: [] });
    expect(shape(interleave([u1], items))).toEqual(["u1", "|", "tool:call:r1", "left:left:s1"]);
  });
  it("the owner wrote while it worked: what was done before stays above their message, the rest goes under the reply", () => {
    const items = [...spawn("s1", 200), ...spawn("s2", 400)];
    expect(shape(interleave(asSaid([u1, msg("u2", "user", 300), said("a1", 600, 500)]), items))).toEqual(["u1", "left:left:s1", "u2", "a1", "left:left:s2", "|"]);
    const out = interleave([u1], [...spawn("s1", 200, false)], 0, { pending: [{ requestId: "q2", sessionId: "s", state: "running", text: "x", timestamp: 300 } as WebRequest] });
    expect(out.beforePending.map((list) => list.map((b) => b.key))).toEqual([["left:s1"]]);
    expect(runningStep(chatRows(out.entries, [], true).concat(chatRows([], [{ requestId: "q2", sessionId: "s", state: "running", text: "x", timestamp: 300 } as WebRequest], true, out.beforePending)))).toBe("left:s1");
  });
  it("a request stays a card among the steps, where it was asked", () => {
    const ask = did("p1", 250, { kind: "request_permission", path: "~/x", access: "read", reason: "y" });
    expect(shape(interleave([u1, msg("a1", "assistant", 500)], [...spawn("s1", 200), ...ask, ...call("r1", "Read", 300)])))
      .toEqual(["u1", "card:card:p1", "tool:call:r1", "a1", "left:left:s1", "|"]);
  });
  it("a direct message to the conversation on screen is a bubble there: its call is a step; elsewhere, or with a problem, it is left behind", () => {
    const here = { sessionId: "w-1", ownerConversation: true };
    const kinds = (items: SubagentItem[]) => interleave([u1], items, 0, { here }).trailing.map((b) => b.kind);
    expect(kinds(send("m1", 200, { toOwner: true }))).toEqual(["tool"]);
    expect(kinds(send("m1", 200, { targetId: "w-1" }))).toEqual(["tool"]);
    expect(kinds(send("m1", 200, { targetId: "w-2" }))).toEqual(["left"]);
    expect(kinds(send("m1", 200, { toOwner: true, mode: "delegate" }))).toEqual(["left"]);
    const [tool, result] = send("m1", 200, { toOwner: true });
    expect(kinds([tool, { ...result, isError: true } as SubagentItem])).toEqual(["left"]);
  });
});

describe("what is written to another conversation", () => {
  const u1 = msg("u1", "user", 100);
  const wrote = (id: string, ts: number, result: "sent" | "failed" | "pruned" | "unread" | "empty" | "none"): SubagentItem[] => {
    const [tool, out] = call(id, "mcp__tomo-internal__main_notify", ts, result !== "none");
    return [{ ...tool, activity: { kind: "main_notify", text: "Is Saturday free?", chars: 17 } } as SubagentItem,
      ...(out ? [{ ...out, isError: result === "failed", output: { pruned: "[pruned — 1,204 chars from mcp__tomo-internal__main_notify]", unread: "Something new.", empty: "" }[result as string] ?? "Left.", ...(result === "sent" ? { outcome: {} } : {}) } as SubagentItem] : [])];
  };
  it("stands under the reply of its turn once it went, a pruned result too; one that failed, has no result or one the page cannot read stays a step", () => {
    const placed = (result: Parameters<typeof wrote>[2]) => shape(interleave([u1, msg("a1", "assistant", 300)], wrote("n1", 200, result)));
    expect(placed("sent")).toEqual(["u1", "a1", "left:left:n1", "|"]);
    expect(placed("pruned")).toEqual(["u1", "a1", "left:left:n1", "|"]);
    expect(placed("failed")).toEqual(["u1", "tool:call:n1", "a1", "|"]);
    expect(placed("unread")).toEqual(["u1", "tool:call:n1", "a1", "|"]);
    expect(placed("empty")).toEqual(["u1", "tool:call:n1", "a1", "|"]);
    expect(placed("none")).toEqual(["u1", "tool:call:n1", "a1", "|"]);
    // The same while the turn runs.
    expect(shape(interleave([u1], wrote("n1", 200, "sent")))).toEqual(["u1", "|", "left:left:n1"]);
  });
  it("what another conversation leaves here in the middle of a turn takes nothing of that turn under itself", () => {
    const left = [msg("m1", "assistant", 250, { fromMain: true }), { ...msg("m1", "assistant", 250), fromProject: { title: "Garden", sessionId: "g" } }];
    for (const line of left) expect(shape(interleave([u1, line, msg("a1", "assistant", 300)], wrote("n1", 200, "sent")))).toEqual(["u1", "m1", "a1", "left:left:n1", "|"]);
  });
});

describe("each turn keeps what it did to itself", () => {
  const did = (id: string, ts: number, done = true): SubagentItem[] => {
    const [tool, result] = call(id, "mcp__tomo-internal__task_spawn", ts, done);
    return [{ ...tool, activity: { kind: "task_spawn", title: id, brief: "b" } } as SubagentItem, ...(result ? [{ ...result, outcome: {} } as SubagentItem] : [])];
  };
  const begins = (id: string, at: number) => ({ id, offset: (offset += 100), at });
  const words = (id: string, recorded: number, at: number) => msg(id, "assistant", recorded, { said: [{ start: 0, at }] });
  const block = (id: string, at: number) => ({ type: "block" as const, sessionId: "s", requestId: "q", id, text: id, at });
  const u1 = msg("u1", "user", 100), u2 = msg("u2", "user", 900);

  it("a turn that ended without a word keeps its rows where they happened; the next turn's reply has only its own", () => {
    const t1 = begins("t1", 101), one = did("s1", 200);
    const t2 = begins("t2", 400), two = [...did("s2", 410), ...call("r1", "Read", 420)];
    const t3 = begins("t3", 500), three = did("s3", 510);
    const t4 = begins("t4", 600), four = [...call("b1", "Bash", 610), ...did("s4", 620)];
    const t5 = begins("t5", 901), five = did("s5", 910);
    const turns = [t1, t2, t3, t4, t5], items = [...one, ...two, ...three, ...four, ...five];
    const all = asSaid([u1, words("a1", 300, 290), words("a4", 700, 650), u2, words("a5", 960, 950)]);
    const whole = ["u1", "a1", "left:left:s1", "tool:call:r1", "left:left:s2", "left:left:s3", "tool:call:b1", "a4", "left:left:s4", "u2", "a5", "left:left:s5", "|"];
    expect(shape(interleave(all, items, 0, { turns }))).toEqual(whole);
    // As it happened: the silent ones stand at the end until something is said, each already on its own.
    const live = interleave(all.slice(0, 2), [...one, ...two, ...three, ...four.slice(0, 3)], 0, { turns: [t1, t2, t3, t4], live: [block("w", 650)] });
    expect(shape(live)).toEqual(["u1", "a1", "left:left:s1", "|", "tool:call:r1", "left:left:s2", "left:left:s3", "tool:call:b1", "live:w", "left:left:s4"]);
    // A reply that did nothing of the kind has none, and an older record, dated only by its end, the same.
    expect(shape(interleave([u1, msg("a4", "assistant", 700)], [...two, ...three], 0, { turns: [t1, t2, t3, t4] }))).toEqual(["u1", "tool:call:r1", "left:left:s2", "left:left:s3", "a4", "|"]);
    // Without the turns (an older daemon) the calls are still all there.
    expect(shape(interleave(all, items)).filter((it) => it.startsWith("left"))).toEqual(["left:left:s1", "left:left:s2", "left:left:s5"]);
  });
  it("by where the transcript has them, not by the clock: a turn that began in the instant the last call was made, or while the reply before it was being recorded", () => {
    const t1 = begins("t1", 101), one = did("s1", 200), t2 = begins("t2", 200), two = did("s2", 200);
    expect(shape(interleave(asSaid([u1, words("a1", 300, 150)]), [...one, ...two], 0, { turns: [t1, t2] }))).toEqual(["u1", "a1", "left:left:s1", "|", "left:left:s2"]);
  });
  it("a turn's list and pages stay with it", () => {
    const list = (id: string, ts: number): SubagentItem[] => [{ kind: "todos", id: `${(offset += 100)}:0`, toolUseId: id, todos: [], ts } as SubagentItem];
    const t1 = begins("t1", 101), one = [...list("l1", 150), ...did("s1", 200)], t2 = begins("t2", 300), two = list("l2", 350);
    expect(shape(interleave([u1, msg("a1", "assistant", 500)], [...one, ...two], 0, { turns: [t1, t2] }))).toEqual(["u1", "todos:todos:l1", "left:left:s1", "todos:todos:l2", "a1", "|"]);
  });
  it("wherever a page of history begins, what is on it is as with everything loaded, the calls made in the very instant of its edge too", () => {
    const t1 = begins("t1", 100), one = did("s1", 100), t2 = begins("t2", 301), two = [...did("s2", 700), ...did("s3", 700)], t3 = begins("t3", 701), three = [...did("s4", 701), ...did("s5", 900)], t4 = begins("t4", 901), four = did("s6", 910);
    const items = [...one, ...two, ...three, ...four], turns = [t1, t2, t3, t4];
    const messages = [u1, words("a1", 300, 290), words("a2", 700, 690), msg("n", "assistant", 701), u2, words("a5", 960, 950)];
    const all = interleave(asSaid(messages), items, 0, { turns }), whole = shape(all);
    expect(whole).toEqual(["u1", "a1", "left:left:s1", "a2", "left:left:s2", "n", "left:left:s4", "u2", "left:left:s5", "a5", "left:left:s6", "|"]);
    for (let i = 1; i < messages.length; i++) {
      const { id, role, timestamp, said } = messages[i - 1]!;
      const page = shape(interleave(asSaid(messages.slice(i)), items, timestamp, { turns, previous: { id, role, at: timestamp, ...(said ? { saidAt: said.at(-1)!.at } : {}) } }));
      // All that comes after the message before, and after what is that message's own.
      const from = all.entries.findIndex((entry, at) => at > all.entries.findIndex((it) => it.kind === "message" && it.message.id === id) && !("after" in entry));
      expect(page, `before ${messages[i]!.id}`).toEqual(whole.slice(from));
    }
  });
  it("words still being written stay, above the page that has moved on past them", () => {
    const previous = { id: "u0", role: "user" as const, at: 90 };
    expect(shape(interleave([u1], [], 90, { previous, live: [block("w", 50)] }))).toEqual(["live:w", "u1", "|"]);
  });
  it("a call changes the turn it was made in; every other block, and a reply's parts, stay the same objects", () => {
    const split = msg("a1", "assistant", 300, { content: "One.\nTwo.", said: [{ start: 0, at: 150 }, { start: 5, at: 290 }] });
    const items = [...did("s1", 200), ...call("b1", "Bash", 210), ...call("r1", "Read", 910), ...did("s2", 920), ...did("s3", 930, false)];
    const messages = asSaid([u1, split, u2]);
    const first = interleave(messages, items), again = keepSame(first, interleave(messages, [...items]));
    const objects = (out: typeof first): unknown[] => [...out.entries.flatMap((e): unknown[] => e.kind === "tools" ? [e.block] : e.parts ? [e.parts] : []), ...out.trailing];
    expect(objects(again)).toHaveLength(4);
    for (const [i, it] of objects(again).entries()) expect(it).toBe(objects(first)[i]);
    const more = keepSame(again, interleave(messages, [...items, ...did("s4", 940)]));
    expect(objects(more).map((it, i) => it === objects(first)[i])).toEqual([true, true, true, false]);
    // A result, too, is something new.
    const end = Number(items.at(-1)!.id.split(":")[0]) + 50;
    const done = keepSame(again, interleave(messages, [...items, { kind: "result", id: `${end}:0`, toolUseId: "s3", output: "ok", truncated: false, isError: false, outcome: {} }]));
    expect(objects(done).map((it, i) => it === objects(first)[i])).toEqual([true, true, true, false]);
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
  it("the turns come along: each once, from its first record; a turn that did nothing yet is news as well", () => {
    const turn = (id: string, at: number) => ({ id, offset: at, at });
    const page = (end: number, turns?: ReturnType<typeof turn>[], transcript = "x"): SessionTools => ({ items: [], end, transcript, complete: true, ...(turns ? { turns } : {}) });
    const first = mergeTools(NO_TOOLS, page(10, [turn("b", 5)]), "full");
    const next = mergeTools(first, page(10, [turn("c", 9)]), "newer");
    expect(next.turns.map(({ id }) => id)).toEqual(["b", "c"]);
    expect(mergeTools(next, page(10, [turn("c", 9)]), "newer")).toBe(next);
    expect(mergeTools(next, page(20, [turn("c", 15)]), "newer").turns).toBe(next.turns);
    expect(mergeTools(next, page(20, [turn("a", 1), turn("b", 5)]), "full").turns.map(({ id }) => id)).toEqual(["a", "b", "c"]);
    expect(mergeTools(next, page(20, undefined, "y"), "full").turns).toEqual([]);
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
  const shapeOf = (rows: ReturnType<typeof chatRows>) => rows.map((row) => `${row.id}${row.kind === "message" && row.before.length ? `[${row.before.map((t) => t.key).join(",")}]` : ""}`);
  it("tool calls ride in the row of the message they precede: loading them grows a row, never inserts one", () => {
    const messages = [msg("u1", "user", 100), msg("a1", "assistant", 500), msg("u2", "user", 600), msg("a2", "assistant", 900)];
    const before = chatRows(interleave(messages, []).entries, [], false);
    const after = chatRows(interleave(messages, [...call("r1", "Read", 200), ...call("b1", "Bash", 300), ...call("g1", "Grep", 700)]).entries, [], false);
    expect(after.map((row) => row.id)).toEqual(before.map((row) => row.id));
    expect(shapeOf(after)).toEqual(["u1", "a1[calls:r1]", "u2", "a2[call:g1]"]);
  });
  it("a web message keeps one id from bubble to record", () => {
    const history = [msg("u1", "user", 100), msg("a1", "assistant", 200)];
    const sent = chatRows(interleave(history, []).entries, [request("q2")], true);
    expect(shapeOf(sent)).toEqual(["u1", "a1", "sent:q2"]);
    const recorded = chatRows(interleave([...history, msg("x9", "user", 300, { requestId: "q2" })], []).entries, [], true);
    expect(shapeOf(recorded)).toEqual(["u1", "a1", "sent:q2"]);
    expect(rowId(msg("x9", "user", 300, { requestId: "q2" }))).toBe("sent:q2");
    expect(rowId(msg("a9", "assistant", 300, { requestId: "q2" }))).toBe("a9");
    const queued = chatRows(interleave(history, []).entries, [request("q2"), request("q3", { state: "queued" })], false);
    expect(shapeOf(queued)).toEqual(["u1", "a1", "sent:q2", "sent:q3"]);
  });
  it("history paged in above only prepends; live content with no row to ride in gets one", () => {
    const newer = chatRows(interleave([msg("u2", "user", 600), msg("a2", "assistant", 700)], []).entries, [], false).map((row) => row.id);
    const paged = chatRows(interleave([msg("u1", "user", 100), msg("a1", "assistant", 200), msg("u2", "user", 600), msg("a2", "assistant", 700)], []).entries, [], false).map((row) => row.id);
    expect(paged.slice(-newer.length)).toEqual(newer);
    expect(shapeOf(chatRows([], [], true))).toEqual(["live"]);
    expect(chatRows([], [], false)).toEqual([]);
  });
});
