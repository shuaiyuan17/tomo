import { describe, expect, it } from "vitest";
import { summarizeToolInput, summarizeToolResult, toolTitle, isMemoryCheckTool, MEMORY_CHECK_RESULT_WITHHELD, MEMORY_CHECK_LIST_PREAMBLE } from "../src/agent/tool-summary.js";
import { pairOutputs, toolItemsFromLine, PRIVATE_HIDDEN } from "../src/web/session-tools.js";
import { itemsFromLine, MEMORY_CHECK_WITHHELD } from "../src/web/subagent-reader.js";

// The memory check's two tools (stage 3 of the memory loop) carry private
// memory both ways: memory_check_list's answer quotes findings, and a
// memory_check_resolve note says what was in one. Wherever tool calls are
// observed outside the model, they get no less than a memory_read under
// private/ gets, and here more: no finding text, file path or note, however
// short the call. Each surface is stated below; the live daemon (log, watch
// bus, activity log) is tests/memory-close-agent.test.ts.
const SECRET = ["PRIVATE-REASON", "PRIVATE-LINE", "PRIVATE-EVIDENCE", "private-file.md", "PRIVATE-NOTE"];
const LIST = "mcp__tomo-internal__memory_check_list";
const RESOLVE = "mcp__tomo-internal__memory_check_resolve";
// Short on purpose: no snippet limit hides any of it.
const LIST_ANSWER = `${MEMORY_CHECK_LIST_PREAMBLE}\nFinding #3: placement fail, file private-file.md\n~~~\nPRIVATE-LINE\n~~~\n~~~\nPRIVATE-REASON\n~~~\n~~~\nPRIVATE-EVIDENCE\n~~~`;
const RESOLVE_INPUT = { note: "PRIVATE-NOTE private-file.md", id: 3, outcome: "dismissed" };

function expectClean(text: string): void {
  for (const s of SECRET) expect(text).not.toContain(s);
}

const line = (type: string, content: unknown) => JSON.stringify({ type, timestamp: "2026-12-14T10:00:00.000Z", message: { role: type, content } });
const calls = [
  line("assistant", [{ type: "tool_use", id: "t1", name: LIST, input: {} }, { type: "tool_use", id: "t2", name: RESOLVE, input: RESOLVE_INPUT }]),
  line("user", [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: LIST_ANSWER }] }, { type: "tool_result", tool_use_id: "t2", content: "Finding #3 is dismissed." }]),
];

describe("the memory check's tools wherever tool calls are observed", () => {
  it("are recognised by name, with or without the MCP prefix; other memory tools are not", () => {
    expect([LIST, RESOLVE, "memory_check_list", "memory_check_resolve"].every(isMemoryCheckTool)).toBe(true);
    expect(["mcp__tomo-internal__memory_read", "memory_check_listing", "mcp__tomo-internal__memory_list"].some(isMemoryCheckTool)).toBe(false);
  });

  it("the daemon log and the watch bus (summarizeToolInput, summarizeToolResult): the tool, id and outcome; the result a fixed line", () => {
    expect(summarizeToolInput(LIST, {})).toBe(LIST);
    expect(summarizeToolInput(RESOLVE, RESOLVE_INPUT)).toBe(`${RESOLVE} #3 dismissed`);
    expect(summarizeToolInput(RESOLVE, { id: "PRIVATE-NOTE", outcome: "private-file.md" })).toBe(RESOLVE);
    expect(summarizeToolResult([{ type: "text", text: LIST_ANSWER }], LIST)).toBe(MEMORY_CHECK_RESULT_WITHHELD);
    expect(summarizeToolResult("Finding #3 is dismissed.", RESOLVE)).toBe(MEMORY_CHECK_RESULT_WITHHELD);
    expectClean([summarizeToolInput(RESOLVE, RESOLVE_INPUT), summarizeToolResult(LIST_ANSWER, LIST), toolTitle(RESOLVE, RESOLVE_INPUT)].join("\n"));
    // A private memory_read, for comparison: its result snippet does reach the log.
    expect(summarizeToolResult("- PRIVATE-LINE", "mcp__tomo-internal__memory_read")).toContain("PRIVATE-LINE");
  });

  for (const [label, scope] of [["the owner's own chat", { owner: true }], ["a group's chat", { workspaceDir: "/w" }]] as const) {
    it(`the web view of a conversation's tool calls, ${label}: the outcome only, the answer hidden`, () => {
      const items = pairOutputs(calls.flatMap((l, i) => toolItemsFromLine(l, i * 1000, scope)), new Map(), "owner" in scope);
      expectClean(JSON.stringify(items));
      const tools = items.filter((i) => i.kind === "tool");
      expect(tools.map((t) => (t as { input: string }).input)).toEqual(["{}", JSON.stringify({ outcome: "dismissed" }, null, 2)]);
      const results = items.filter((i) => i.kind === "result") as Array<{ output: string }>;
      expect(results.map((r) => r.output)).toEqual([PRIVATE_HIDDEN, PRIVATE_HIDDEN]);
    });
  }

  it("a subagent's page in the web UI (no pairing, no redaction): the outcome only, the list's answer hidden", () => {
    const items = calls.flatMap((l, i) => itemsFromLine(l, i * 1000));
    expectClean(JSON.stringify(items));
    expect((items.find((i) => i.kind === "result") as { output: string }).output).toBe(MEMORY_CHECK_WITHHELD);
  });
});
