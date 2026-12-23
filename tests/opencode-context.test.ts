/**
 * Tomo's context management for OpenCode, without the package: the view
 * (context-view.ts), the record (context-store.ts) and the operations on
 * them (context.ts). The real package is driven in
 * opencode-context-contract.test.ts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../src/config.js";
import { log } from "../src/logger.js";
import { OpencodeContextStore, EMPTY_CONTEXT, ContextStoreError, type ContextBlock, type ContextState } from "../src/runtime/opencode/context-store.js";
import { renderView, prunedPlaceholder, blockText, ContextViewError, conversationView, withBlock, prunable, selectForcedStretch, summaryInput, INSTRUCTION_CARRY_CHARS } from "../src/runtime/opencode/context-view.js";
import { OpencodeContext, OpencodeContexts, ContextUnavailableError, type BrokenRecord } from "../src/runtime/opencode/context.js";
import { FORCE_COMPACT_MAX_ROUNDS } from "../src/lcm/force-compact.js";

const user = (id: string, text: string) => ({ id, role: "user", content: [{ type: "text", text }] });
const said = (id: string, text: string) => ({ id, role: "assistant", content: [{ type: "text", text }] });
const calls = (id: string, callId: string) => ({ id, role: "assistant", content: [{ type: "tool-call", id: callId, name: "read", input: { path: "x" } }] });
const result = (callId: string, value: string) => ({ role: "tool", content: [{ type: "tool-result", id: callId, name: "read", result: { type: "text", value } }] });

const BIG = "B".repeat(3000);
/** Two turns: the first reads a big file, the second is talk. */
function conversation(): unknown[] {
  return [
    user("m1", "first question"),
    calls("m2", "c1"),
    result("c1", BIG),
    said("m3", "first answer"),
    user("m4", "second question"),
    said("m5", "second answer"),
  ];
}

const block = (over: Partial<ContextBlock> = {}): ContextBlock => ({
  firstId: "m1", lastId: "m3", text: "SUMMARY", tokens: 2, messages: 3, createdAt: "2026-12-01T10:00:00.000Z", ...over,
});

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "tomo-oc-context-")); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

describe("renderView", () => {
  it("is the messages, unchanged, with an empty record", () => {
    const messages = conversation();
    expect(renderView(messages, EMPTY_CONTEXT)).toEqual(messages);
  });

  it("puts a block in place of its range, the tool results answering its last message included", () => {
    const messages = conversation();
    const copy = structuredClone(messages);
    const view = renderView(messages, { blocks: [block({ lastId: "m2" })] });
    expect(view).toHaveLength(4);
    expect(view[0]).toEqual({ role: "user", content: [{ type: "text", text: blockText(block({ lastId: "m2" })) }] });
    // The tool result of m2 went with it: no result without its call.
    expect(view.slice(1)).toEqual(messages.slice(3));
    expect(messages).toEqual(copy);
  });

  it("replaces tool results through the prune mark with a placeholder, and nothing else", () => {
    const messages = conversation();
    const copy = structuredClone(messages);
    const view = renderView(messages, { blocks: [], pruned: [{ through: "m2", minChars: 500, images: true }] });
    expect((view[2] as { content: Array<{ id: string; result: unknown }> }).content[0]).toEqual({ type: "tool-result", id: "c1", name: "read", result: { type: "text", value: prunedPlaceholder(3000) } });
    expect(view[1]).toBe(messages[1]);
    expect(messages).toEqual(copy);
  });

  it("leaves results smaller than the mark's size, and results after the mark", () => {
    const messages = [...conversation(), calls("m6", "c2"), result("c2", BIG)];
    const small = renderView(messages, { blocks: [], pruned: [{ through: "m6", minChars: 5000, images: true }] });
    expect(small).toEqual(messages);
    const early = renderView(messages, { blocks: [], pruned: [{ through: "m1", minChars: 500, images: true }] });
    expect(early).toEqual(messages);
  });

  it("is byte-stable: the same record and messages render the same", () => {
    const state: ContextState = { blocks: [block()], pruned: [{ through: "m5", minChars: 500, images: true }] };
    expect(JSON.stringify(renderView(conversation(), state))).toBe(JSON.stringify(renderView(conversation(), state)));
  });

  it("fails closed on a block naming a message that is not there", () => {
    expect(() => renderView(conversation(), { blocks: [block({ firstId: "gone" })] })).toThrow(ContextViewError);
    expect(() => renderView(conversation(), { blocks: [block({ lastId: "gone" })] })).toThrow(ContextViewError);
  });

  it("fails closed on a block that ends before it starts", () => {
    expect(() => renderView(conversation(), { blocks: [block({ firstId: "m4", lastId: "m1" })] })).toThrow(/ends before it starts/);
  });

  it("fails closed on overlapping or out-of-order blocks", () => {
    expect(() => renderView(conversation(), { blocks: [block(), block({ firstId: "m3", lastId: "m4" })] })).toThrow(/same messages/);
    expect(() => renderView(conversation(), { blocks: [block({ firstId: "m4", lastId: "m5" }), block()] })).toThrow(/same messages/);
  });

  it("fails closed on a prune mark naming a message that is not there", () => {
    expect(() => renderView(conversation(), { blocks: [], pruned: [{ through: "gone", minChars: 1, images: true }] })).toThrow(ContextViewError);
  });
});

describe("withBlock", () => {
  const times = new Map(["m1", "m2", "m3", "m4", "m5"].map((id, i) => [id, Date.parse("2026-12-01T10:00:00") + i * 1000]));

  it("covers whole messages: a block ending on a tool call takes its result too", () => {
    const messages = conversation();
    const view = conversationView(messages, EMPTY_CONTEXT, times);
    const next = withBlock(messages, EMPTY_CONTEXT, view, 0, 1, { text: "S", createdAt: "2026-12-01T12:00:00.000Z" });
    expect(next.blocks[0]).toMatchObject({ firstId: "m1", lastId: "m2", messages: 2 });
    const rendered = renderView(messages, next);
    expect(rendered.some((m) => (m as { role: string }).role === "tool")).toBe(false);
  });

  it("replaces a block inside its range", () => {
    const messages = conversation();
    const first: ContextState = { blocks: [block()] };
    const view = conversationView(messages, first, times);
    const next = withBlock(messages, first, view, 0, view.events.length - 1, { text: "ALL", createdAt: "2026-12-01T12:00:00.000Z" });
    expect(next.blocks).toHaveLength(1);
    expect(next.blocks[0]).toMatchObject({ firstId: "m1", lastId: "m5", messages: 5 });
  });

  it("puts a new block before a later one already there", () => {
    const messages = conversation();
    const later: ContextState = { blocks: [block({ firstId: "m4", lastId: "m5", messages: 2, text: "LATER" })] };
    const view = conversationView(messages, later, times);
    const next = withBlock(messages, later, view, 0, 2, { text: "EARLIER", createdAt: "2026-12-01T12:00:00.000Z" });
    expect(next.blocks.map((b) => b.text)).toEqual(["EARLIER", "LATER"]);
  });

  it("refuses a range outside the conversation", () => {
    const messages = conversation();
    const view = conversationView(messages, EMPTY_CONTEXT, times);
    expect(() => withBlock(messages, EMPTY_CONTEXT, view, 2, 1, { text: "S", createdAt: "x" })).toThrow(ContextViewError);
    expect(() => withBlock(messages, EMPTY_CONTEXT, view, 0, 99, { text: "S", createdAt: "x" })).toThrow(ContextViewError);
  });
});

describe("prunable", () => {
  it("does not count again what the mark already took out", () => {
    const messages = conversation();
    expect(prunable(messages, EMPTY_CONTEXT, { through: "m5", minChars: 500, images: true }).results).toBe(1);
    expect(prunable(messages, { blocks: [], pruned: [{ through: "m5", minChars: 500, images: true }] }, { through: "m5", minChars: 500, images: true }).results).toBe(0);
  });

  it("does not count results inside a block", () => {
    expect(prunable(conversation(), { blocks: [block()] }, { through: "m5", minChars: 500, images: true }).results).toBe(0);
  });
});

describe("selectForcedStretch", () => {
  it("never reaches the event it is told to stop before", () => {
    const messages = conversation();
    const times = new Map(["m1", "m2", "m3", "m4", "m5"].map((id) => [id, Date.parse("2026-12-01T10:00:00")]));
    const view = conversationView(messages, EMPTY_CONTEXT, times);
    expect(selectForcedStretch(messages, view, { freshTail: 1, minTail: 1, maxInputTokens: 100_000, stopBefore: 2 })).toMatchObject({ fromIdx: 0, toIdx: 1 });
    expect(selectForcedStretch(messages, view, { freshTail: 1, minTail: 1, maxInputTokens: 100_000, stopBefore: 0 })).toBeNull();
  });

  it("never reaches into the fresh tail", () => {
    const messages = conversation();
    const times = new Map(["m1", "m2", "m3", "m4", "m5"].map((id) => [id, Date.parse("2026-12-01T10:00:00")]));
    const view = conversationView(messages, EMPTY_CONTEXT, times);
    const stretch = selectForcedStretch(messages, view, { freshTail: 2, minTail: 2, maxInputTokens: 100_000 });
    expect(stretch).toMatchObject({ fromIdx: 0, toIdx: 2, tag: "daily 2026-12-01", from: "2026-12-01 10:00", to: "2026-12-01 10:00" });
    expect(selectForcedStretch(messages, view, { freshTail: 4, minTail: 4, maxInputTokens: 100_000 })).toBeNull();
  });
});

describe("an instruction file under a block", () => {
  it("is carried past the block as it is, since OpenCode does not load it again", () => {
    const instruction = { id: "m2i", role: "user", content: [{ type: "text", text: "INSTRUCTION-FILE-TEXT" }], metadata: { instruction: { paths: ["/w/AGENTS.md"] } } };
    const messages = [...conversation().slice(0, 3), instruction, ...conversation().slice(3)];
    const view = renderView(messages, { blocks: [block()] });
    expect(view[1]).toBe(instruction);
    expect(JSON.stringify(view[0])).toContain("SUMMARY");
    expect(view.slice(2)).toEqual(conversation().slice(4));
    expect(renderView(messages, { blocks: [block()] })).toEqual(view);
  });
});

describe("instruction files under blocks, past the carry budget", () => {
  /** Four turns, each reading a folder whose AGENTS.md OpenCode loads: each file a little over a quarter of the budget, all under one block. */
  const files = [1, 2, 3, 4].map((n) => ({ id: `i${n}`, role: "user", content: [{ type: "text", text: `FILE-${n} ${"a".repeat(Math.floor(INSTRUCTION_CARRY_CHARS / 3.5))}` }], metadata: { instruction: { paths: [`/w/d${n}/AGENTS.md`] } } }));
  const messages = [user("m1", "q"), ...files.flatMap((file, k) => [said(`a${k}`, `read ${k}`), file]), said("m3", "done"), user("m4", "next"), said("m5", "answer")];
  const state: ContextState = { blocks: [block({ firstId: "m1", lastId: "m3" })] };

  it("carries the newest files while they fit, and leaves the oldest out, telling how many", () => {
    const dropped: Array<{ count: number; chars: number }> = [];
    const view = renderView(messages, state, (d) => { dropped.push(d); });
    expect(view.slice(1, -2)).toEqual([files[1], files[2], files[3]]);
    expect(JSON.stringify(view.slice(1, -2)).length).toBeLessThanOrEqual(INSTRUCTION_CARRY_CHARS + 10);
    expect(JSON.stringify(view)).not.toContain("FILE-1 ");
    expect(dropped).toEqual([{ count: 1, chars: JSON.stringify(files[0]).length }]);
  });

  it("never carries more than the budget, however many files there are", () => {
    const many = Array.from({ length: 40 }, (_, n) => ({ id: `j${n}`, role: "user", content: [{ type: "text", text: `MANY-${n} ${"b".repeat(4_000)}` }], metadata: { instruction: { paths: [`/w/m${n}/AGENTS.md`] } } }));
    const long = [user("m1", "q"), ...many.flatMap((file, k) => [said(`b${k}`, `read ${k}`), file]), said("m3", "done"), user("m4", "next")];
    const view = renderView(long, state);
    const carried = view.filter((message) => (message as { metadata?: { instruction?: unknown } }).metadata?.instruction !== undefined);
    expect(JSON.stringify(carried).length).toBeLessThanOrEqual(INSTRUCTION_CARRY_CHARS + carried.length);
    expect(carried.length).toBeGreaterThan(0);
    expect(carried.at(-1)).toBe(many.at(-1));
    expect(carried).toEqual(many.slice(-carried.length));
  });

  it("logs the files left out once for each new count, not on every model call", () => {
    const warn = vi.spyOn(log, "warn");
    try {
      const store = { path: () => "/nowhere/record.json", setAside: () => undefined, read: () => state, write: () => undefined } as unknown as OpencodeContextStore;
      const context = new OpencodeContext({ store, key: "k", sessionID: "ses_c", storedMessages: async () => [], summarize: async () => "S" });
      context.view(messages);
      context.view(messages);
      const told = warn.mock.calls.filter((call) => String(call[1]).includes("instruction files under summary blocks"));
      expect(told).toHaveLength(1);
      expect(told[0]![0]).toMatchObject({ dropped: 1, budget: INSTRUCTION_CARRY_CHARS });
    } finally {
      warn.mockRestore();
    }
  });
});

describe("summaryInput", () => {
  it("leaves out an instruction file OpenCode loaded after a read, so a summary does not carry one a stripping turn never sent", () => {
    const messages = [...conversation().slice(0, 3), { id: "m2i", role: "user", content: [{ type: "text", text: "INSTRUCTION-FILE-TEXT" }], metadata: { instruction: { paths: ["/w/AGENTS.md"] } } }, ...conversation().slice(3)];
    const times = new Map(["m1", "m2", "m2i", "m3", "m4", "m5"].map((id) => [id, Date.parse("2026-12-01T10:00:00")]));
    const view = conversationView(messages, EMPTY_CONTEXT, times);
    // As OpenCode stores it: a message of its own (a synthetic user message).
    expect(view.events.map((event) => event.uuid)).toContain("m2i");
    const text = summaryInput(messages, view, 0, view.events.length - 1);
    expect(text).toContain("first answer");
    expect(text).not.toContain("INSTRUCTION-FILE-TEXT");
  });

  it("gives each message its local time, and cuts a long tool call and a long result", () => {
    const input = { q: "x".repeat(400) };
    const messages = [
      { id: "m1", role: "assistant", content: [{ type: "tool-call", id: "c1", name: "read", input }] },
      result("c1", "y".repeat(1_600)),
      said("m2", "done"),
    ];
    const view = conversationView(messages, EMPTY_CONTEXT, new Map([["m1", new Date(2026, 11, 1, 9, 5).getTime()]]));
    expect(summaryInput(messages, view, 0, view.events.length - 1).split("\n\n")).toEqual([
      `[2026-12-01 09:05] assistant: [called read ${JSON.stringify(input).slice(0, 300)}… [108 more chars]]`,
      `[2026-12-01 09:05] [tool result: ${"y".repeat(1_500)}… [100 more chars]]`,
      expect.stringMatching(/assistant: done$/),
    ]);
  });
});

describe("OpencodeContextStore", () => {
  it("creates nothing until the first write", () => {
    const store = new OpencodeContextStore(join(dir, "lazy"));
    expect(store.read("k", "ses_1")).toEqual(EMPTY_CONTEXT);
    expect(existsSync(join(dir, "lazy"))).toBe(false);
    store.write("k", "ses_1", { blocks: [block()] });
    expect(existsSync(store.path("k", "ses_1"))).toBe(true);
  });

  it("reads back what it wrote, in a fresh store too", () => {
    const sub = join(dir, "roundtrip");
    const state: ContextState = { blocks: [block({ tag: "daily 2026-12-01", level: "daily", period: "2026-12-01" })], pruned: [{ through: "m5", minChars: 500, images: false }] };
    new OpencodeContextStore(sub).write("chat:1", "ses_2", state);
    expect(new OpencodeContextStore(sub).read("chat:1", "ses_2")).toEqual(state);
    expect(new OpencodeContextStore(sub).read("chat:1", "ses_none")).toEqual(EMPTY_CONTEXT);
    // The chat id is not in the file name.
    expect(new OpencodeContextStore(sub).path("chat:1", "ses_2")).not.toContain("chat");
  });

  it("refuses a file it cannot read, in a format it does not know, or of another conversation", () => {
    const sub = join(dir, "bad");
    const store = new OpencodeContextStore(sub);
    store.write("k", "ses_a", { blocks: [] });
    const path = store.path("k", "ses_a");
    writeFileSync(path, "{not json");
    expect(() => new OpencodeContextStore(sub).read("k", "ses_a")).toThrow(ContextStoreError);
    writeFileSync(path, JSON.stringify({ v: 99, key: "k", sessionID: "ses_a", blocks: [] }));
    expect(() => new OpencodeContextStore(sub).read("k", "ses_a")).toThrow(/format/);
    writeFileSync(path, JSON.stringify({ v: 1, key: "other", sessionID: "ses_a", blocks: [] }));
    expect(() => new OpencodeContextStore(sub).read("k", "ses_a")).toThrow(/another conversation/);
    writeFileSync(path, JSON.stringify({ v: 1, key: "k", sessionID: "ses_a", blocks: [{ firstId: "m1", text: "x", messages: 1, tokens: 1 }] }));
    expect(() => new OpencodeContextStore(sub).read("k", "ses_a")).toThrow(/no range/);
    writeFileSync(path, JSON.stringify({ v: 1, key: "k", sessionID: "ses_a", blocks: [], pruned: { through: "m1" } }));
    expect(() => new OpencodeContextStore(sub).read("k", "ses_a")).toThrow(/prune mark/);
  });

  it("serves a cached record only while the file is the one it read: a replaced or removed file is read again", () => {
    const sub = join(dir, "cache");
    const store = new OpencodeContextStore(sub);
    store.write("k", "ses_d", { blocks: [block({ text: "FIRST" })] });
    expect(store.read("k", "ses_d").blocks[0]!.text).toBe("FIRST");
    new OpencodeContextStore(sub).write("k", "ses_d", { blocks: [block({ text: "SECOND, LONGER" })] });
    expect(store.read("k", "ses_d").blocks[0]!.text).toBe("SECOND, LONGER");
    rmSync(store.path("k", "ses_d"));
    expect(store.read("k", "ses_d")).toEqual(EMPTY_CONTEXT);
    // A damaged file drops the cache: the next good file is read, not the record from before.
    writeFileSync(store.path("k", "ses_d"), "{");
    expect(() => store.read("k", "ses_d")).toThrow(ContextStoreError);
    expect(() => store.read("k", "ses_d")).toThrow(expect.objectContaining({ unreadable: false, reason: "the record is not valid JSON" }));
    expect(store.lastGood("k", "ses_d")).toBeUndefined();
    new OpencodeContextStore(sub).write("k", "ses_d", { blocks: [block({ text: "THIRD" })] });
    expect(store.read("k", "ses_d").blocks[0]!.text).toBe("THIRD");
  });

  it.skipIf(process.getuid?.() === 0)("takes only a missing file for no record: any other read error is one", () => {
    const sub = join(dir, "eacces-store");
    const store = new OpencodeContextStore(sub);
    store.write("k", "ses_e", { blocks: [block()] });
    chmodSync(sub, 0o000);
    try {
      expect(() => store.read("k", "ses_e")).toThrow(/cannot be read/);
    } finally {
      chmodSync(sub, 0o700);
    }
  });

  it.skipIf(process.getuid?.() === 0)("keeps the last good state of a record that cannot be read", () => {
    const sub = join(dir, "eacces-last-good");
    const store = new OpencodeContextStore(sub);
    store.write("k", "ses_e", { blocks: [block()] });
    chmodSync(sub, 0o000);
    try {
      // Unreadable, not damaged: what was last written is kept as the last good state.
      const err = (() => { try { store.read("k", "ses_e"); } catch (e) { return e as ContextStoreError; } return undefined; })();
      expect(err?.unreadable).toBe(true);
      expect(store.lastGood("k", "ses_e")?.blocks).toHaveLength(1);
      // Nor does a write that fails lose it.
      expect(() => store.write("k", "ses_e", { blocks: [] })).toThrow();
      expect(store.lastGood("k", "ses_e")?.blocks).toHaveLength(1);
    } finally {
      chmodSync(sub, 0o700);
    }
  });

  it("refuses to write an invalid record, and a session id that is not one", () => {
    const store = new OpencodeContextStore(join(dir, "invalid"));
    expect(() => store.write("k", "ses_b", { blocks: [{ ...block(), text: 5 as unknown as string }] })).toThrow(/no text/);
    expect(() => store.path("k", "../escape")).toThrow(/session id/);
    expect(existsSync(join(dir, "invalid"))).toBe(false);
  });
});

describe("OpencodeContext", () => {
  const saved = config.lcm.dailyFreshTail;
  afterEach(() => { config.lcm.dailyFreshTail = saved; });

  const DAY = Date.parse("2026-12-01T10:00:00");
  function make(sub: string, summarize?: (stretch: { text: string }, signal?: AbortSignal) => Promise<string>) {
    const store = new OpencodeContextStore(join(dir, sub));
    const notices: BrokenRecord[] = [];
    const context = new OpencodeContext({
      store, key: "k", sessionID: "ses_c",
      storedMessages: async () => ["m1", "m2", "m3", "m4", "m5", "m6"].map((id, i) => ({ id, time: { created: DAY + i * 1000 } })),
      ...(summarize ? { summarize } : {}),
      onBroken: (broken) => { notices.push(broken); },
    });
    return { store, context, notices };
  }

  it("needs a model call before it can work on anything", async () => {
    const { context } = make("none");
    expect(() => context.prune()).toThrow(ContextUnavailableError);
    await expect(context.rollup("daily", "2026-12-01", "S")).rejects.toThrow(ContextUnavailableError);
    expect(await context.forceCompact(1000)).toBeNull();
    expect(context.viewTokens()).toBeUndefined();
  });

  it("rolls a day up into a block the next view carries in place of the day", async () => {
    config.lcm.dailyFreshTail = 2;
    const { store, context } = make("rollup");
    context.view(conversation());
    const outcome = await context.rollup("daily", "2026-12-01", "THE DAY");
    // A past day is rolled up whole: the fresh tail only holds back today's.
    expect(outcome).toMatchObject({ status: "ok", blockTag: "daily 2026-12-01", messages: 5 });
    if (outcome.status !== "ok") throw new Error("unreachable");
    expect(outcome.tokensAfter).toBeLessThan(outcome.tokensBefore);
    expect(store.read("k", "ses_c").blocks).toHaveLength(1);
    const next = JSON.stringify(context.view(conversation()));
    expect(next).toContain("THE DAY");
    expect(next).not.toContain(BIG);
    expect(next).not.toContain("second question");
  });

  it("prunes through the newest message seen, and a dry run writes nothing", () => {
    const { store, context } = make("prune");
    context.view(conversation());
    expect(context.prune({ dryRun: true })).toEqual({ results: 1, chars: 3000 - prunedPlaceholder(3000).length, dryRun: true });
    expect(store.read("k", "ses_c")).toEqual(EMPTY_CONTEXT);
    expect(context.prune().results).toBe(1);
    expect(store.read("k", "ses_c").pruned).toEqual([{ through: "m5", minChars: 500, images: true }]);
    expect(JSON.stringify(context.view(conversation()))).not.toContain(BIG);
  });

  it("never brings a pruned result back, and counts only what a prune newly takes out", () => {
    const { store, context } = make("prune-oneway");
    const SMALLER = "S".repeat(800);
    const longer = [...conversation(), calls("m6", "c2"), result("c2", SMALLER)];
    context.view(conversation());
    expect(context.prune().results).toBe(1);
    // A later prune asking only for bigger results: the first result stays pruned, nothing new is taken out, nothing written.
    context.view(longer);
    const before = store.read("k", "ses_c");
    expect(context.prune({ minChars: 5000 })).toMatchObject({ results: 0 });
    expect(store.read("k", "ses_c")).toBe(before);
    expect(JSON.stringify(context.view(longer))).not.toContain(BIG);
    expect(JSON.stringify(context.view(longer))).toContain(SMALLER);
    // One that covers the new result counts that one only, and still leaves the first pruned.
    expect(context.prune({ minChars: 100 })).toMatchObject({ results: 1, chars: 800 - prunedPlaceholder(800).length });
    const view = JSON.stringify(context.view(longer));
    expect(view).not.toContain(BIG);
    expect(view).not.toContain(SMALLER);
    // The second mark makes the first redundant: one mark left.
    expect(store.read("k", "ses_c").pruned).toEqual([{ through: "m6", minChars: 100, images: true }]);
    // A text-only prune later does not bring back a result an earlier one covered.
    expect(context.prune({ minChars: 100, images: false }).results).toBe(0);
    expect(JSON.stringify(context.view(longer))).not.toContain(SMALLER);
  });

  it("keeps an earlier prune's results pruned when a later prune with a higher size writes its own mark", () => {
    const { store, context } = make("prune-keep");
    const HUGE = "H".repeat(6000);
    const longer = [...conversation(), calls("m6", "c2"), result("c2", HUGE)];
    context.view(conversation());
    expect(context.prune().results).toBe(1);
    context.view(longer);
    expect(context.prune({ minChars: 5000 }).results).toBe(1);
    expect(store.read("k", "ses_c").pruned).toHaveLength(2);
    const view = JSON.stringify(context.view(longer));
    expect(view).not.toContain(BIG);
    expect(view).not.toContain(HUGE);
  });

  it("a record that does not fit the conversation: plain history, the file set aside, the owner told once", () => {
    const { store, context, notices } = make("unfit");
    store.write("k", "ses_c", { blocks: [block({ firstId: "elsewhere" })] });
    const path = store.path("k", "ses_c");
    expect(context.view(conversation())).toEqual(conversation());
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ key: "k", path, reason: expect.stringContaining("elsewhere") });
    // The path is told once, beside the reason; the reason does not claim the turn stopped.
    expect(notices[0]!.reason).not.toContain(path);
    expect(notices[0]!.reason).not.toMatch(/guess/);
    expect(existsSync(path)).toBe(false);
    expect(notices[0]!.movedTo).toMatch(/\.broken-\d+$/);
    expect(existsSync(notices[0]!.movedTo!)).toBe(true);
    // From now on no record: the plain history, no second notice.
    expect(context.view(conversation())).toEqual(conversation());
    expect(notices).toHaveLength(1);
  });

  it.skipIf(process.getuid?.() === 0)("an unreadable record is left as it is: the last good state (or the plain history), one notice, nothing written over it; used again once readable", async () => {
    // Set aside on a read error (EMFILE, EACCES), the record would be rebuilt from empty by a forced compaction.
    config.lcm.dailyFreshTail = 2;
    const { store, context, notices } = make("eacces");
    store.write("k", "ses_c", { blocks: [block()] });
    const path = store.path("k", "ses_c");
    // A store that has read nothing of it yet has no last good state.
    const freshNotices: BrokenRecord[] = [];
    const fresh = new OpencodeContext({ store: new OpencodeContextStore(store.dir), key: "k", sessionID: "ses_c", storedMessages: async () => [], onBroken: (b) => { freshNotices.push(b); } });
    chmodSync(store.dir, 0o000);
    try {
      expect(JSON.stringify(context.view(conversation()))).toContain("SUMMARY");
      expect(JSON.stringify(context.view(conversation()))).toContain("SUMMARY");
      expect(fresh.view(conversation())).toEqual(conversation());
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({ unreadable: true, movedTo: undefined, path });
      expect(notices[0]!.reason).toMatch(/^the record cannot be read \(EACCES\)$/);
      expect(freshNotices).toHaveLength(1);
      // Not an empty record: an operation on it fails rather than write over it, and no forced compaction runs.
      expect(() => context.prune()).toThrow(ContextStoreError);
      expect(await context.forceCompact(undefined)).toBeNull();
      expect(await fresh.forceCompact(undefined)).toBeNull();
    } finally {
      chmodSync(store.dir, 0o700);
    }
    // Left where it was, as it was: not set aside, not rewritten.
    expect(readdirSync(store.dir).filter((name) => name.includes(".broken-"))).toEqual([]);
    expect(new OpencodeContextStore(store.dir).read("k", "ses_c").blocks.map((b) => b.text)).toEqual([block().text]);
    expect(JSON.stringify(fresh.view(conversation()))).toContain("SUMMARY");
    // Readable again: the record is used again, with no restart.
    expect(JSON.stringify(context.view(conversation()))).toContain("SUMMARY");
    // Broken again (corrupt), and this time the owner deletes it before it could be moved.
    writeFileSync(store.path("k", "ses_c"), "{");
    chmodSync(store.dir, 0o500);
    try {
      expect(context.view(conversation())).toEqual(conversation());
      expect(notices).toHaveLength(2);
    } finally {
      chmodSync(store.dir, 0o700);
    }
    rmSync(store.path("k", "ses_c"));
    expect(context.view(conversation())).toEqual(conversation());
    expect((await context.rollup("daily", "2026-12-01", "AGAIN")).status).toBe("ok");
    expect(JSON.stringify(context.view(conversation()))).toContain("AGAIN");
    expect(notices).toHaveLength(2);
  });

  it("forced compaction: prunes, then summarizes the oldest stretch with the summary call", async () => {
    config.lcm.dailyFreshTail = 2;
    const seen: string[] = [];
    const { store, context } = make("force", async (stretch) => { seen.push(stretch.text); return "FORCED SUMMARY OF THE FIRST TURN, LONG ENOUGH TO BE TAKEN AS ONE"; });
    context.view(conversation());
    const outcome = await context.forceCompact(undefined);
    expect(outcome?.pruned?.results).toBe(1);
    expect(outcome?.summarized).toHaveLength(1);
    expect(seen[0]).toContain("first question");
    const state = store.read("k", "ses_c");
    expect(state.blocks[0]).toMatchObject({ firstId: "m1", lastId: "m3", forced: true, tag: "daily 2026-12-01" });
    expect(JSON.stringify(context.view(conversation()))).toContain("FORCED SUMMARY");
  });

  it("forced compaction: a failed summary call leaves a placeholder that says where to look", async () => {
    config.lcm.dailyFreshTail = 2;
    const { store, context } = make("force-fail", async () => { throw new Error("provider down"); });
    context.view(conversation());
    const outcome = await context.forceCompact(undefined);
    expect(outcome?.archived).toHaveLength(1);
    expect(outcome?.summarized).toHaveLength(0);
    expect(store.read("k", "ses_c").blocks[0]!.text).toMatch(/^\[force-archived 3 messages .* recall_conversation/);
  });

  it("forced compaction: a refused summary (too short) is archived too", async () => {
    config.lcm.dailyFreshTail = 2;
    const { context } = make("force-short", async () => "");
    context.view(conversation());
    expect((await context.forceCompact(undefined))?.archived).toHaveLength(1);
  });

  it("forced compaction: reaches the safe line over a stretch holding more instruction files than the view carries", async () => {
    config.lcm.dailyFreshTail = 2;
    const files = Array.from({ length: 20 }, (_, n) => ({ id: `i${n}`, role: "user", content: [{ type: "text", text: `FILE-${n} ${"a".repeat(8_000)}` }], metadata: { instruction: { paths: [`/w/d${n}/AGENTS.md`] } } }));
    const messages = [user("m1", "q"), ...files, said("m3", "first answer"), user("m4", "second question"), said("m5", "second answer")];
    const ids = messages.map((message) => (message as { id: string }).id);
    const context = new OpencodeContext({
      store: new OpencodeContextStore(join(dir, "force-instructions")), key: "k", sessionID: "ses_c",
      storedMessages: async () => ids.map((id, i) => ({ id, time: { created: DAY + i * 1000 } })),
      summarize: async () => "A SUMMARY THAT IS LONG ENOUGH TO PASS THE LENGTH CHECK",
    });
    context.view(messages);
    // About 40k tokens before; the window's safe line (70%) is under that, and above what the budget lets through.
    const window = 20_000;
    const outcome = await context.forceCompact(window);
    expect(outcome?.beforeTokens).toBeGreaterThan(window);
    expect(outcome?.reachedSafe).toBe(true);
    const view = context.view(messages);
    expect(JSON.stringify(view)).toContain("FILE-19 ");
    expect(JSON.stringify(view)).not.toContain("FILE-0 ");
  });

  it("forced compaction: on a window too small for the carried instruction files, leaves them out and still reaches the safe line", async () => {
    config.lcm.dailyFreshTail = 2;
    // Four files, together within the carry budget, about 7k tokens.
    const files = Array.from({ length: 4 }, (_, n) => ({ id: `i${n}`, role: "user", content: [{ type: "text", text: `FILE-${n} ${"a".repeat(7_000)}` }], metadata: { instruction: { paths: [`/w/d${n}/AGENTS.md`] } } }));
    expect(JSON.stringify(files).length).toBeLessThan(INSTRUCTION_CARRY_CHARS);
    const messages = [user("m1", "q"), ...files, said("m3", "first answer"), user("m4", "second question"), said("m5", "second answer")];
    const ids = messages.map((message) => (message as { id: string }).id);
    const context = new OpencodeContext({
      store: new OpencodeContextStore(join(dir, "force-small-window")), key: "k", sessionID: "ses_c",
      storedMessages: async () => ids.map((id, i) => ({ id, time: { created: DAY + i * 1000 } })),
      summarize: async () => "A SUMMARY THAT IS LONG ENOUGH TO PASS THE LENGTH CHECK",
    });
    context.view(messages);
    const warn = vi.spyOn(log, "warn");
    try {
      // The safe line (70% of 8k) is under what the carried files alone take.
      const outcome = await context.forceCompact(8_000);
      expect(outcome?.reachedSafe).toBe(true);
      expect(outcome?.summarized).toHaveLength(1);
      expect(warn.mock.calls.some((call) => String(call[1]).includes("instruction files under summary blocks are left out of the view from now on"))).toBe(true);
    } finally {
      warn.mockRestore();
    }
    // And from then on: the next model call is sent none of them.
    expect(JSON.stringify(context.view(messages))).not.toContain("FILE-");
  });

  it("forced compaction: stops at the safe line, at most FORCE_COMPACT_MAX_ROUNDS stretches", async () => {
    config.lcm.dailyFreshTail = 2;
    let summaries = 0;
    const { context } = make("force-rounds", async () => { summaries += 1; return "A SUMMARY THAT IS LONG ENOUGH TO PASS THE LENGTH CHECK"; });
    context.view(conversation());
    const outcome = await context.forceCompact(1);
    expect(outcome?.reachedSafe).toBe(false);
    expect(summaries).toBeLessThanOrEqual(FORCE_COMPACT_MAX_ROUNDS);
  });

  it("forced compaction: a broken record is set aside and the plain history compacted", async () => {
    config.lcm.dailyFreshTail = 2;
    const { store, context, notices } = make("force-broken", async () => "A SUMMARY THAT IS LONG ENOUGH TO PASS THE LENGTH CHECK");
    context.view(conversation());
    mkdirSync(store.dir, { recursive: true });
    writeFileSync(store.path("k", "ses_c"), "{");
    const outcome = await context.forceCompact(undefined);
    expect(notices).toHaveLength(1);
    expect(outcome?.summarized).toHaveLength(1);
    expect(store.read("k", "ses_c").blocks).toHaveLength(1);
  });

  it("never writes over a record it could neither use nor move aside, until it is readable or gone", async () => {
    config.lcm.dailyFreshTail = 2;
    let onDisk: "corrupt" | "unfit" | "gone" = "corrupt";
    const writes: ContextState[] = [];
    let summaries = 0;
    const store = {
      path: () => "/records/record.json",
      setAside: () => undefined,
      read: () => {
        if (onDisk === "corrupt") throw new ContextStoreError("unreadable", { reason: "the record cannot be read" });
        return onDisk === "unfit" ? { blocks: [block({ firstId: "elsewhere" })] } : EMPTY_CONTEXT;
      },
      write: (_k: string, _s: string, state: ContextState) => { writes.push(state); },
    } as unknown as OpencodeContextStore;
    const context = new OpencodeContext({
      store, key: "k", sessionID: "ses_c",
      storedMessages: async () => ["m1", "m2", "m3", "m4", "m5"].map((id, i) => ({ id, time: { created: DAY + i * 1000 } })),
      summarize: async () => { summaries += 1; return "A SUMMARY THAT IS LONG ENOUGH TO PASS THE LENGTH CHECK"; },
    });
    for (const state of ["corrupt", "unfit"] as const) {
      onDisk = state;
      expect(context.view(conversation())).toEqual(conversation());
      expect(await context.forceCompact(undefined), state).toBeNull();
      expect(() => context.prune(), state).toThrow();
      await expect(context.rollup("daily", "2026-12-01", "S"), state).rejects.toThrow();
    }
    expect(writes).toEqual([]);
    expect(summaries).toBe(0);
    // Gone: writes go ahead again.
    onDisk = "gone";
    expect(context.prune().results).toBe(1);
    expect(writes).toHaveLength(1);
  });

  it("forced compaction: never summarizes the turn in flight, however long it is", async () => {
    config.lcm.dailyFreshTail = 2;
    const inputs: string[] = [];
    const { context } = make("force-turn", async (stretch) => { inputs.push(stretch.text); return "A SUMMARY THAT IS LONG ENOUGH TO PASS THE LENGTH CHECK"; });
    // m3 is the turn in flight's request; the turn has said a lot since (more than the fresh tail counts).
    const turn = [
      user("m1", "OLD QUESTION"), said("m2", "old answer"),
      user("m3", "CURRENT REQUEST"), said("m4", "working 1"), said("m5", "working 2"), said("m6", "working 3"),
    ];
    context.view(turn);
    const outcome = await context.forceCompact(undefined);
    expect(outcome?.summarized).toHaveLength(1);
    expect(inputs[0]).toContain("OLD QUESTION");
    expect(inputs[0]).not.toContain("CURRENT REQUEST");
    expect(JSON.stringify(context.view(turn))).toContain("CURRENT REQUEST");
  });

  it("forced compaction: reports each stretch it writes, so the turn's clock can restart", async () => {
    config.lcm.dailyFreshTail = 2;
    const { context } = make("force-rounds-report", async () => "A SUMMARY THAT IS LONG ENOUGH TO PASS THE LENGTH CHECK");
    context.view(conversation());
    let rounds = 0;
    const outcome = await context.forceCompact(undefined, undefined, () => { rounds += 1; });
    expect(rounds).toBe(outcome!.summarized.length + outcome!.archived.length);
    expect(rounds).toBeGreaterThan(0);
  });

  it("forced compaction for a session that cannot recall (a task): a failed summary leaves the stretch raw, never archived", async () => {
    config.lcm.dailyFreshTail = 2;
    const store = new OpencodeContextStore(join(dir, "force-task"));
    let asked = 0;
    const context = new OpencodeContext({
      store, key: "task:s1", sessionID: "ses_c", archive: false,
      storedMessages: async () => ["m1", "m2", "m3", "m4", "m5"].map((id, i) => ({ id, time: { created: DAY + i * 1000 } })),
      summarize: async () => { asked += 1; throw new Error("provider down"); },
    });
    context.view(conversation());
    const outcome = await context.forceCompact(undefined);
    expect(asked).toBe(1);
    expect(outcome?.archived).toEqual([]);
    expect(store.read("task:s1", "ses_c").blocks).toEqual([]);
    expect(JSON.stringify(context.view(conversation()))).toContain("first question");
    // A rejected summary too.
    const short = new OpencodeContext({ store: new OpencodeContextStore(join(dir, "force-task-short")), key: "task:s1", sessionID: "ses_c", archive: false, storedMessages: async () => [], summarize: async () => "" });
    short.view(conversation());
    expect((await short.forceCompact(undefined))?.archived).toEqual([]);
  });

  it("forced compaction: the turn in flight starts at the prompt OpenCode stored, not at a later user message", async () => {
    const { store, context } = make("force-prompt-id", async () => { throw new Error("no summaries here"); });
    const messages = [
      user("m1", "old"), calls("m2", "c1"), result("c1", BIG), said("m3", "old answer"),
      user("m4", "THE PROMPT"), calls("m5", "c2"), result("c2", "N".repeat(4000)),
      user("m6", "stored after the prompt"), said("m7", "..."),
    ];
    context.view(messages);
    context.turnStarted("m4");
    await context.forceCompact(undefined);
    expect(store.read("k", "ses_c").pruned).toEqual([{ through: "m3", minChars: 500, images: true }]);
    expect(JSON.stringify(context.view(messages))).toContain("N".repeat(4000));
    // An id that is not among the messages: the boundary falls back to the last stored user message.
    const other = make("force-prompt-unknown", async () => { throw new Error("no"); });
    other.context.view(messages);
    other.context.turnStarted("msg_elsewhere");
    await other.context.forceCompact(undefined);
    expect(other.store.read("k", "ses_c").pruned).toEqual([{ through: "m5", minChars: 500, images: true }]);
  });

  it("forced compaction: a record that cannot be written means no compaction", async () => {
    const store = {
      path: () => "/nowhere/record.json",
      setAside: () => undefined,
      read: () => EMPTY_CONTEXT,
      write: () => { throw new ContextStoreError("read-only"); },
    } as unknown as OpencodeContextStore;
    const context = new OpencodeContext({ store, key: "k", sessionID: "ses_c", storedMessages: async () => [], summarize: async () => "S" });
    context.view(conversation());
    expect(await context.forceCompact(1000)).toBeNull();
  });

  it("forced compaction: the prune leaves the turn in flight alone", async () => {
    const { store, context } = make("force-inflight", async () => { throw new Error("no summaries here"); });
    // The turn in flight (m4) already called a tool and got a big result back.
    const inFlight = [...conversation().slice(0, 5), calls("m5", "c9"), result("c9", "N".repeat(4000))];
    context.view(inFlight);
    const outcome = await context.forceCompact(undefined);
    expect(outcome?.pruned?.results).toBe(1);
    expect(store.read("k", "ses_c").pruned).toEqual([{ through: "m3", minChars: 500, images: true }]);
    const view = JSON.stringify(context.view(inFlight));
    expect(view).not.toContain(BIG);
    expect(view).toContain("N".repeat(4000));
  });

  it("forced compaction: a Stop aborts the summary call and nothing more is written", async () => {
    config.lcm.dailyFreshTail = 2;
    const stop = new AbortController();
    const { store, context } = make("force-stop", (_stretch, signal) => new Promise((_, reject) => {
      signal!.addEventListener("abort", () => reject(new Error("stopped")));
      stop.abort();
    }));
    context.view(conversation());
    const outcome = await context.forceCompact(undefined, stop.signal);
    expect(outcome?.summarized).toEqual([]);
    expect(outcome?.archived).toEqual([]);
    expect(store.read("k", "ses_c").blocks).toEqual([]);
  });

  it("forced compaction: a failed summary over a stretch that absorbs the day's block keeps that block's text", async () => {
    config.lcm.dailyFreshTail = 2;
    const { store, context } = make("force-absorb", async () => { throw new Error("provider down"); });
    store.write("k", "ses_c", { blocks: [block({ firstId: "m1", lastId: "m1", messages: 1, tag: "daily 2026-12-01", level: "daily", period: "2026-12-01", text: "EARLIER DAY SUMMARY" })] });
    context.view(conversation());
    const outcome = await context.forceCompact(undefined);
    expect(outcome?.archived).toHaveLength(1);
    const blocks = store.read("k", "ses_c").blocks;
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ firstId: "m1", lastId: "m3", tag: "daily 2026-12-01" });
    expect(blocks[0]!.text).toContain("EARLIER DAY SUMMARY");
  });

  it("the registry answers the conversation opened last for a key", () => {
    const contexts = new OpencodeContexts(new OpencodeContextStore(join(dir, "registry")));
    const a = contexts.open({ key: "k", sessionID: "ses_a", storedMessages: async () => [] });
    const b = contexts.open({ key: "k", sessionID: "ses_b", storedMessages: async () => [] });
    contexts.close(a);
    expect(contexts.forKey("k")).toBe(b);
    contexts.close(b);
    expect(contexts.forKey("k")).toBeUndefined();
  });
});
