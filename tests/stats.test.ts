import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { computeContextStats, computeContextStatsFromEvents, estimateTokens, resolveTimeRange } from "../src/lcm/stats.js";
import { getSdkSessionPath } from "../src/sessions/index.js";
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";

function mkEvent(type: "user" | "assistant", localDate: Date, text: string) {
  return {
    type,
    uuid: randomUUID(),
    timestamp: localDate.toISOString(),
    message: { role: type, content: [{ type: "text", text }] },
  };
}

describe("estimateTokens", () => {
  it("estimates pure ASCII at roughly four chars per token", () => {
    expect(estimateTokens("a".repeat(400))).toBe(100);
  });

  it("estimates pure Chinese much higher than chars over four", () => {
    const text = "\u6c49".repeat(400);
    const tokens = estimateTokens(text);
    const oldEstimate = Math.ceil(text.length / 4);

    expect(tokens).toBeGreaterThanOrEqual(250);
    expect(tokens).toBeGreaterThan(oldEstimate * 3);
  });

  it("estimates mixed text between pure ASCII and pure Chinese", () => {
    const ascii = estimateTokens("a".repeat(400));
    const chinese = estimateTokens("\u6c49".repeat(400));
    const mixed = estimateTokens("a".repeat(200) + "\u6c49".repeat(200));

    expect(mixed).toBeGreaterThan(ascii);
    expect(mixed).toBeLessThan(chinese);
  });

  it("returns zero for empty text", () => {
    expect(estimateTokens("")).toBe(0);
  });
});

describe("resolveTimeRange", () => {
  let sessionId: string;
  let sdkSessionsDir: string;
  let path: string;

  beforeEach(() => {
    sessionId = `test-stats-${randomUUID()}`;
    sdkSessionsDir = join(tmpdir(), `tomo-test-stats-${randomUUID()}`);
    path = getSdkSessionPath(sessionId, sdkSessionsDir);
    mkdirSync(dirname(path), { recursive: true });
  });

  afterEach(() => {
    rmSync(sdkSessionsDir, { recursive: true, force: true });
  });

  function writeEvents(events: object[]) {
    writeFileSync(path, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  }

  it("treats date-only boundaries as the full LOCAL day", () => {
    // Events straddle the local-day boundary. `new Date(y, m, d, h)` builds
    // local-time instants, so this test is timezone-independent: a UTC parse
    // of "YYYY-MM-DD" would shift the range by the UTC offset (and put the
    // `to` boundary at the START of the day, excluding it).
    const events = [
      mkEvent("user", new Date(2026, 3, 29, 23, 30), "prev day"),        // conv 0
      mkEvent("user", new Date(2026, 3, 30, 0, 30), "early target"),     // conv 1
      mkEvent("assistant", new Date(2026, 3, 30, 23, 30), "late target"),// conv 2
      mkEvent("user", new Date(2026, 4, 1, 0, 30), "next day"),          // conv 3
    ];
    writeEvents(events);

    const r = resolveTimeRange(sessionId, "2026-04-30", "2026-04-30", sdkSessionsDir);
    expect(r).toEqual({
      fromIdx: 1,
      toIdx: 2,
      firstUuid: events[1].uuid,
      lastUuid: events[2].uuid,
    });
  });

  it("still parses timezone-less datetimes as local time", () => {
    const events = [
      mkEvent("user", new Date(2026, 3, 30, 8, 0), "before"),   // conv 0
      mkEvent("user", new Date(2026, 3, 30, 10, 0), "inside"),  // conv 1
      mkEvent("user", new Date(2026, 3, 30, 12, 0), "after"),   // conv 2
    ];
    writeEvents(events);

    const r = resolveTimeRange(sessionId, "2026-04-30T09:00", "2026-04-30T11:00", sdkSessionsDir);
    expect(r).toEqual({
      fromIdx: 1,
      toIdx: 1,
      firstUuid: events[1].uuid,
      lastUuid: events[1].uuid,
    });
  });

  it("returns null for unparseable boundaries", () => {
    writeEvents([mkEvent("user", new Date(2026, 3, 30, 10, 0), "hi")]);
    expect(resolveTimeRange(sessionId, "not-a-date", "2026-04-30", sdkSessionsDir)).toBeNull();
  });

  it("returns null when no events fall inside the range", () => {
    writeEvents([mkEvent("user", new Date(2026, 3, 30, 10, 0), "hi")]);
    expect(resolveTimeRange(sessionId, "2026-05-02", "2026-05-03", sdkSessionsDir)).toBeNull();
  });
});

describe("computeContextStats", () => {
  let sessionId: string;
  let sdkSessionsDir: string;
  let path: string;

  beforeEach(() => {
    sessionId = `test-ctxstats-${randomUUID()}`;
    sdkSessionsDir = join(tmpdir(), `tomo-test-ctxstats-${randomUUID()}`);
    path = getSdkSessionPath(sessionId, sdkSessionsDir);
    mkdirSync(dirname(path), { recursive: true });
  });

  afterEach(() => {
    rmSync(sdkSessionsDir, { recursive: true, force: true });
  });

  const write = (events: object[]) =>
    writeFileSync(path, events.map((e) => JSON.stringify(e)).join("\n") + "\n");

  it("counts a parallel-tool message once, not once per tool call", () => {
    // One assistant message that fires three tools at once — the shape of any
    // parallel Read/Grep fan-out. It is ONE message holding ~300 tokens of
    // tool input; counting it once per tool_use would triple it, and `tomo
    // lcm stats` would report tool-heavy ranges as far bigger than they are.
    const ts = new Date(2026, 3, 30, 12, 0, 0).toISOString();
    const input = { pattern: "x".repeat(380) }; // ~100 tokens of JSON per call
    write([
      {
        type: "assistant",
        uuid: randomUUID(),
        timestamp: ts,
        message: {
          role: "assistant",
          content: [
            { type: "tool_use", id: "t1", name: "Read", input },
            { type: "tool_use", id: "t2", name: "Grep", input },
            { type: "tool_use", id: "t3", name: "Read", input },
          ],
        },
      },
    ]);

    const stats = computeContextStats(sessionId, sdkSessionsDir)!;
    expect(stats).not.toBeNull();

    const oneMessage = estimateTokens(JSON.stringify(input)) * 3;
    expect(stats.totalMessages).toBe(1);
    expect(stats.totalTokens).toBe(oneMessage);
    expect(stats.sections).toHaveLength(1);
    expect(stats.sections[0].tokens).toBe(oneMessage);
    expect(stats.sections[0].messageCount).toBe(1);
    // The per-tool detail is still there — it just isn't a token multiplier.
    expect(stats.sections[0].toolCallCount).toBe(3);
    expect(stats.sections[0].toolsUsed.sort()).toEqual(["Grep:1", "Read:2"]);
  });

  it("counts a thinking-only assistant message instead of dropping it", () => {
    // Extended thinking with no text and no tool call: real tokens sitting in
    // the window, which a section total must not omit.
    const ts = new Date(2026, 3, 30, 12, 0, 0).toISOString();
    const thinking = "reasoning ".repeat(100);
    write([
      {
        type: "assistant",
        uuid: randomUUID(),
        timestamp: ts,
        message: { role: "assistant", content: [{ type: "thinking", thinking }] },
      },
    ]);

    const stats = computeContextStats(sessionId, sdkSessionsDir)!;
    expect(stats.totalMessages).toBe(1);
    expect(stats.totalTokens).toBe(estimateTokens(thinking));
    expect(stats.sections[0].type).toBe("conversation");
  });

  describe("sections", () => {
    let clock = 0;
    const at = () => new Date(Date.UTC(2026, 3, 30, 12, 0, clock++)).toISOString();
    const says = (type: "user" | "assistant", tokens = 1) => ({ type, timestamp: at(), message: { content: [{ type: "text", text: "x".repeat(tokens * 4) }] } });
    const uses = (...names: string[]) => ({ type: "assistant", timestamp: at(), message: { content: names.map((name) => ({ type: "tool_use", name, input: {} })) } });
    const result = (tokens = 1) => ({ type: "user", timestamp: at(), message: { content: [{ type: "tool_result", content: "x".repeat(tokens * 4) }] } });
    const sections = (events: object[]) => {
      write(events);
      return computeContextStats(sessionId, sdkSessionsDir)!.sections.map(({ id, fromIdx, toIdx, type, toolsUsed }) => ({ id, fromIdx, toIdx, type, toolsUsed }));
    };
    const BIG = 3_000; // tokens: past the 2,000 below which a section is small

    it("cuts where tools start and where the user writes again, not at the assistant's own text in between", () => {
      expect(sections([
        says("user", BIG), says("assistant"),
        uses("Read"), result(BIG), says("assistant"), uses("Grep"), result(),
        says("user", BIG),
      ])).toEqual([
        { id: 1, fromIdx: 0, toIdx: 1, type: "conversation", toolsUsed: [] },
        { id: 2, fromIdx: 2, toIdx: 6, type: "tool_ops", toolsUsed: ["Read:1", "Grep:1"] },
        { id: 3, fromIdx: 7, toIdx: 7, type: "conversation", toolsUsed: [] },
      ]);
    });

    it("takes a small section of another type into the one before it, which is mixed from then on, and adds its tools up", () => {
      expect(sections([
        uses("Read", "Grep"), result(BIG),
        says("user"),
        uses("Grep", "Grep", "Bash"), result(),
        says("user", BIG),
      ])).toEqual([
        { id: 1, fromIdx: 0, toIdx: 4, type: "mixed", toolsUsed: ["Grep:3", "Read:1", "Bash:1"] },
        { id: 2, fromIdx: 5, toIdx: 5, type: "conversation", toolsUsed: [] },
      ]);
    });

    it("adds up everything a merged section holds", () => {
      const events = [uses("Read"), result(BIG), says("user", 100), uses("Grep", "Bash"), result(50)];
      write(events);
      const stats = computeContextStats(sessionId, sdkSessionsDir)!;
      expect(stats.sections).toHaveLength(1);
      expect(stats.sections[0]).toMatchObject({
        tokens: stats.totalTokens, messageCount: 5, toolCallCount: 3,
        earliestAt: events[0].timestamp, latestAt: events[4].timestamp,
      });
      expect(stats.totalTokens).toBeGreaterThan(BIG + 150);
    });

    it("calls a section small under ten messages and under 2,000 tokens, both", () => {
      const tools = [uses("Read"), result(BIG)];
      const count = (tail: object[]) => sections([...tools, ...tail]).length;
      expect(count([says("user", 1_999)])).toBe(1);
      expect(count([says("user", 2_000)])).toBe(2);
      expect(count(Array.from({ length: 9 }, () => says("user")))).toBe(1);
      expect(count(Array.from({ length: 10 }, () => says("user")))).toBe(2);
    });

    it("is a conversation with under a fifth of it tools, and leaves out an assistant message that says nothing", () => {
      const talk = (n: number) => Array.from({ length: n }, () => says("assistant"));
      // One tool message at the head of a section: 1 in 5 is mixed, 1 in 6 is not.
      expect(sections([uses("Read"), ...talk(4)])[0].type).toBe("mixed");
      expect(sections([uses("Read"), ...talk(5)])[0].type).toBe("conversation");
      // A small one of the same type joins a big one, which keeps its type.
      expect(sections([uses("Read"), ...talk(5), says("assistant", BIG), says("user")])).toMatchObject([{ type: "conversation", toIdx: 7 }]);
      const blank = { type: "assistant", timestamp: at(), message: { content: [{ type: "text", text: "  " }] } };
      expect(sections([says("user"), blank, says("assistant")])).toMatchObject([{ fromIdx: 0, toIdx: 1 }]);
    });

    it("merges a big section into a small one before it only when both are of one type", () => {
      const smallMixed = [says("user"), uses("Read"), result(), says("user")];
      // Two tool messages in five: mixed as it stands.
      const bigMixed = [uses("Read"), result(), says("assistant"), says("assistant"), says("assistant", BIG)];
      expect(sections([...smallMixed, ...bigMixed]).map((s) => s.type)).toEqual(["mixed"]);
      expect(sections([...smallMixed, uses("Read"), result(BIG)]).map((s) => s.type)).toEqual(["mixed", "tool_ops"]);
    });
  });
});

describe("computeContextStatsFromEvents — what one record counts", () => {
  const a = "a".repeat(40);
  const records: Record<string, unknown> = {
    "null": null,
    "an array": [1],
    "a system record": { type: "system", message: { content: "x" } },
    "no message": { type: "user", timestamp: "t" },
    "user string, no timestamp": { type: "user", message: { content: a } },
    "assistant string": { type: "assistant", timestamp: "t", message: { content: a } },
    "content an object": { type: "user", timestamp: "t", message: { content: { a } } },
    "assistant text, thinking and two tools": { type: "assistant", timestamp: "t", message: { content: [
      { type: "text", text: a }, { type: "thinking", thinking: a }, { type: "tool_use", name: "Bash", input: { command: a } }, { type: "tool_use", input: null }, "stray", { type: "image" },
    ] } },
    "assistant thinking only": { type: "assistant", timestamp: "t", message: { content: [{ type: "thinking", thinking: a }] } },
    "assistant blank text": { type: "assistant", timestamp: "t", message: { content: [{ type: "text", text: "  " }, { type: "thinking", thinking: 7 }] } },
    "assistant text not a string": { type: "assistant", timestamp: "t", message: { content: [{ type: "text", text: 3 }, { type: "text", text: a }] } },
    "user tool results": { type: "user", timestamp: "t", message: { content: [
      { type: "tool_result", content: a }, { type: "tool_result", content: [{ type: "text", text: a }, { type: "image" }, "x", { type: "text", text: 9 }] }, { type: "tool_result", content: 5 }, { type: "text", text: a },
    ] } },
    "user text blocks": { type: "user", timestamp: "t", message: { content: [{ type: "text", text: a }, { type: "image" }, { type: "text" }] } },
  };

  // [messages, tokens, section type, tools used, tool calls, earliest at]; null: no section.
  it.each<[string, number, number, [string, string[], number, string] | null]>([
    ["null", 0, 0, null],
    ["an array", 0, 0, null],
    ["a system record", 0, 0, null],
    ["no message", 0, 0, null],
    ["user string, no timestamp", 1, 10, ["conversation", [], 0, ""]],
    ["assistant string", 0, 0, null],
    ["content an object", 0, 0, null],
    ["assistant text, thinking and two tools", 1, 35, ["tool_ops", ["Bash:1", "unknown:1"], 2, "t"]],
    ["assistant thinking only", 1, 10, ["conversation", [], 0, "t"]],
    ["assistant blank text", 0, 0, null],
    ["assistant text not a string", 1, 10, ["conversation", [], 0, "t"]],
    // The text beside the results is not counted.
    ["user tool results", 1, 20, ["tool_ops", [], 0, "t"]],
    ["user text blocks", 1, 10, ["conversation", [], 0, "t"]],
  ])("%s", (name, messages, tokens, section) => {
    const r = computeContextStatsFromEvents([records[name]] as never);
    const s = r.sections[0];
    expect([r.totalMessages, r.totalTokens, s ? [s.type, s.toolsUsed, s.toolCallCount, s.earliestAt] : null]).toEqual([messages, tokens, section]);
  });
});
