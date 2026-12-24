import { describe, expect, it } from "vitest";
import { itemsFromLine } from "../src/web/subagent-reader.js";
import { MEMORY_CHECK_LIST_PREAMBLE } from "../src/agent/tool-summary.js";

// Each kind of block a transcript line can hold, as the view items it becomes,
// with and without a timestamp and a tool id. The rules behind each:
// tests/web-turn-items.test.ts and tests/web-subagent-reader.test.ts.

const line = (role: string, content: unknown, timestamp?: string) =>
  JSON.stringify({ type: role, ...(timestamp ? { timestamp } : {}), isSidechain: false, message: { role, content } });
const TS = "2026-11-15T10:00:00.000Z";

describe("a line's blocks as view items", () => {
  const assistant = [
    { type: "text", text: "Looking." },
    { type: "thinking", thinking: "hmm" },
    { type: "text", text: "  " },
    { type: "tool_use", name: "TodoWrite", input: { todos: [{ content: "a", status: "pending" }] } },
    { type: "tool_use", name: "Bash", input: { command: "ls", description: "List" } },
    { type: "tool_use", id: "w1", name: "WebFetch", input: { url: "https://example.test/a", prompt: "read" } },
  ];
  const user = [
    { type: "tool_result", tool_use_id: "t1", content: "done" },
    { type: "tool_result", tool_use_id: "t2", content: "failed", is_error: true },
    { type: "tool_result", tool_use_id: "t3", content: `${MEMORY_CHECK_LIST_PREAMBLE} the findings` },
    { type: "text", text: "not a result" },
  ];

  it("without a timestamp or a tool id", () => {
    expect(JSON.stringify(itemsFromLine(line("assistant", assistant), 3), null, 1)).toMatchSnapshot();
    expect(JSON.stringify(itemsFromLine(line("user", user), 0), null, 1)).toMatchSnapshot();
  });

  it("with a timestamp", () => {
    expect(JSON.stringify(itemsFromLine(line("assistant", assistant, TS), 3), null, 1)).toMatchSnapshot();
    expect(JSON.stringify(itemsFromLine(line("user", user, TS), 0), null, 1)).toMatchSnapshot();
  });

  it("through a redaction that withholds a call reaching memory/private", () => {
    const redact = { input: (raw: Record<string, unknown>) => ({ ...raw, hidden: true }), output: (t: string) => t.replaceAll("a", "*"),
      reachesPrivate: (name: string) => name === "Read", activities: true };
    const blocks = [{ type: "tool_use", id: "r1", name: "Read", input: { file_path: "/x/memory/private/a.md" } }, { type: "tool_use", id: "g1", name: "Grep", input: { pattern: "a" } }];
    expect(JSON.stringify(itemsFromLine(line("assistant", blocks, TS), 1, redact), null, 1)).toMatchSnapshot();
  });
});
