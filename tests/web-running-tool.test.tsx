// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const live = vi.hoisted(() => ({ config: { locale: null as "en" | "zh-Hans" | null } }));
vi.mock("../src/config.js", () => ({ config: live.config }));

import { ownerToolTitle, toolItemsFromLine } from "../src/web/session-tools.js";
import { groupLabel, viewRows, type ToolRow } from "../web/src/subagent.js";
import { ToolCall } from "../web/src/tool-calls.js";
import { i18n } from "../web/src/i18n/index.js";

const I = (tool: string) => `mcp__tomo-internal__${tool}`;
/** The row the owner's chat makes of the same call, read back from the transcript. */
const chatRow = (name: string, input: object) => viewRows(toolItemsFromLine(JSON.stringify({
  type: "assistant", timestamp: "2026-01-02T03:04:05.000Z", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name, input }] },
}), 0, { owner: true }))[0] as ToolRow;
const shownTitle = (row: ToolRow) => {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(createElement(ToolCall, { row, running: true }));
  return host.querySelector('[data-slot="trace-title"]')?.textContent;
};

afterEach(async () => { live.config.locale = null; await i18n.changeLanguage("en"); });

describe("a running call's title", () => {
  const calls: Array<[string, Record<string, unknown>, string]> = [
    ["Bash", { command: "ls -la /Users/owner/pictures", description: "Look in on the cat" }, "Look in on the cat"],
    ["Bash", { command: "cat /Users/owner/notes.md" }, "Bash: cat ~/notes.md"],
    ["Read", { file_path: "/Users/owner/code/app/store.ts" }, "Read ~/code/app/store.ts"],
    ["Agent", { description: "Check the links", prompt: "…" }, "Subagent · Check the links"],
    ["mcp__weather__forecast", { city: "Kyoto" }, 'weather · forecast "Kyoto"'],
    [I("memory_read"), { path: "travel.md" }, "Read travel.md"],
    [I("task_spawn"), { title: "Cards", brief: "Build them" }, "Started a task · Cards"],
  ];
  it.each(calls)("%s %j is the line the web chat shows for it", (name, input, title) => {
    expect(ownerToolTitle(name, input)).toBe(title);
    const row = chatRow(name, input);
    expect(shownTitle(row)).toBe(title);
    expect(groupLabel([row], true).running).toBe(`${title}…`);
  });

  it("is in the configured language", async () => {
    live.config.locale = "zh-Hans";
    await i18n.changeLanguage("zh-Hans");
    expect(ownerToolTitle(I("memory_read"), { path: "travel.md" })).toBe("读了 travel.md");
    expect(shownTitle(chatRow(I("memory_read"), { path: "travel.md" }))).toBe("读了 travel.md");
  });

  it("is absent where the chat has no such line: a to-do list", () => {
    expect(ownerToolTitle("TodoWrite", { todos: [{ content: "Pack", status: "pending" }] })).toBeUndefined();
  });

  it("masks what the chat masks, and is one short line", () => {
    expect(ownerToolTitle("Bash", { command: "GH_TOKEN=supersecret gh pr list" })).not.toContain("supersecret");
    expect(ownerToolTitle("Bash", { command: "cat memory/private/health.md", description: "Read memory/private/health.md" })).toBe("Read <private>");
    expect(ownerToolTitle(I("memory_check_resolve"), { id: 3, outcome: "fixed", note: "what it found" })).not.toContain("what it found");
    const leak = { command: "curl --token abc123 https://example.com", description: "Run curl --token abc123 and check the re-auth flow" };
    expect(ownerToolTitle("Bash", leak)).toBe("Run curl --token ••• and check the re-auth flow");
    expect(shownTitle(chatRow("Bash", leak))).toBe("Run curl --token ••• and check the re-auth flow");
    expect(ownerToolTitle("Bash", { command: "x", description: "Run curl --tok\u0000en abc123" })).not.toContain("abc123");
    expect(ownerToolTitle("Bash", { command: "x", description: "\u001b[31mCheck\u001b[0m the\u0000 file\u202e\n[a list]" })).toBe("Check the file [a list]");
    expect(ownerToolTitle(I("task_spawn"), { title: "t".repeat(200), brief: "b" })).toHaveLength(200);
    expect(ownerToolTitle("Bash", { command: "one\n  two" })).toBe("Bash: one two");
    expect(ownerToolTitle("Bash", { command: "x", description: "long ".repeat(200) })!.length).toBeLessThanOrEqual(200);
  });
});
