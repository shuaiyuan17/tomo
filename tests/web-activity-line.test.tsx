import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SubagentItem, ToolActivity, ToolOutcome } from "../src/web/protocol.js";
import { groupLabel, groupRows, groupSummary, viewRows, type ToolRow } from "../web/src/subagent.js";
import { activityLine } from "../web/src/activity.js";
import { ToolCall } from "../web/src/tool-calls.js";
import { i18n } from "../web/src/i18n/index.js";

const I = (tool: string) => `mcp__tomo-internal__${tool}`;
let n = 0;
const call = (activity: ToolActivity | undefined, result?: { outcome?: ToolOutcome; isError?: boolean; reason?: string; output?: string }): SubagentItem[] => {
  const id = `u${++n}`;
  const name = I(activity?.kind ?? "task_spawn");
  return [{ kind: "tool", id: `${n}:0`, toolUseId: id, name, summary: `${name}: {"raw":true}`, input: "{}", inputTruncated: false, ts: 1_000,
    ...(activity ? { activity } : {}) },
  ...(result ? [{ kind: "result" as const, id: `${n}:1`, toolUseId: id, output: result.output ?? "ok", truncated: false, isError: result.isError === true, ts: 1_200,
    ...(result.outcome ? { outcome: result.outcome } : {}), ...(result.reason ? { reason: result.reason } : {}) }] : [])];
};
const row = (items: SubagentItem[]) => viewRows(items)[0] as ToolRow;
const html = (r: ToolRow, running = false) => renderToStaticMarkup(createElement(ToolCall, { row: r, running }));
const spawn: ToolActivity = { kind: "task_spawn", title: "Activity cards", brief: "Build them" };

describe("an internal tool's row is a sentence", () => {
  it("success: the sentence with what came of it, never the raw call", () => {
    const shown = html(row(call(spawn, { outcome: { id: "s12", status: "active" } })));
    expect(shown).toContain("Started a task · Activity cards");
    expect(shown).not.toContain("mcp__tomo-internal__");
    expect(shown).toContain('data-activity="task_spawn"');
    expect(html(row(call({ kind: "todo_list", filter: "all" }, { outcome: { count: 12 } })))).toContain("12 open");
    expect(html(row(call({ kind: "task_status", id: "s3" }, { outcome: { status: "working" } })))).toMatch(/Checked on a task.*working/);
  });
  it("running: the sentence shimmers next to the running mark", () => {
    const shown = html(row(call(spawn)), true);
    expect(shown).toContain("Started a task · Activity cards");
    expect(shown).toContain('data-slot="running-mark"');
  });
  it("failed: the reason the server stripped of its prefix, in the error state", () => {
    const shown = html(row(call({ kind: "todo_add", title: "x", next: "y", waitingOn: "me" },
      { isError: true, reason: "\"2026-11-13\" is not in the future.", output: "todo_add failed: \"2026-11-13\" is not in the future." })));
    expect(shown).toContain("Added a to-do · x");
    expect(shown).toContain("is not in the future.");
    expect(shown).toContain("Failed");
  });
  it("returned normally but nothing happened: said in the warn colour", () => {
    const line = activityLine(row(call({ kind: "schedule_remove", id: "ab12" }, { outcome: { noop: "Job ab12 not found." } })));
    expect(line).toMatchObject({ held: true, detail: "Job ab12 not found." });
    expect(html(row(call({ kind: "task_message", id: "s3", text: "go" }, { outcome: { delivery: "held", noop: "s3 still waits" } })))).toMatch(/Held a note for a task.*text-warn/);
  });
  it("without an activity, or with one this page does not know, it keeps the plain line", () => {
    expect(html(row(call(undefined, {})))).toContain("mcp__tomo-internal__task_spawn: {&quot;raw&quot;:true}");
    const future = row(call({ kind: "memory_teleport" } as unknown as ToolActivity, { outcome: {} }));
    expect(activityLine(future)).toBeUndefined();
    expect(html(future)).toContain("{&quot;raw&quot;:true}");
  });
  it("finished with an outcome the server could not read (a new wording): the plain line, no claim of what happened", () => {
    const unread = row(call({ kind: "schedule_remove", id: "ab12" }, { output: "Could not remove ab12 right now." }));
    expect(activityLine(unread)).toBeUndefined();
    expect(html(unread)).not.toContain("Removed scheduled task");
    expect(groupSummary([unread, unread])).toBe("Used 2 tools");
  });
  it("speaks the reader's language", async () => {
    await i18n.changeLanguage("zh-Hans");
    try {
      expect(html(row(call(spawn, { outcome: { id: "s12" } })))).toContain("开了一个任务 · Activity cards");
      expect(groupSummary([row(call({ kind: "pet_feed" }, { outcome: {} })), row(call({ kind: "pet_play" }, { outcome: {} }))])).toBe("照顾了 2 次宠物");
    } finally { await i18n.changeLanguage("en"); }
  });
});

describe("a fold of calls counts internal tools by what they did", () => {
  it("in words, in order of first use", () => {
    const rows = [...call({ kind: "react_to_message", target: "dm:o", reaction: "love" }, { outcome: {} }), ...call({ kind: "pet_feed" }, { outcome: {} }),
      ...call({ kind: "task_status" }, { outcome: {} }), ...call({ kind: "pet_play" }, { outcome: {} })];
    const [block] = groupRows(viewRows(rows));
    expect(block.kind === "group" && groupSummary(block.tools)).toBe("Reacted to a message, looked after the pet 2 times, checked a task");
  });
  it("with a result the page cannot read it is a step that names what it was, never its key, and is not counted as sent", async () => {
    const unread = (output: string) => {
      const [tool, result] = call({ kind: "project_message", targetId: "p", text: "Kitchens only.", chars: 14 }, { output });
      return row([{ ...tool, name: "mcp__tomo-internal__send_message", summary: "space:c1" } as SubagentItem, result!]);
    };
    for (const output of ["", "Something new."]) {
      expect(activityLine(unread(output))).toEqual({ title: "Message to a project" });
      expect(html(unread(output))).toContain("Message to a project");
      expect(html(unread(output))).not.toMatch(/space:|send_message/);
      expect(groupSummary([unread(output)])).not.toMatch(/sent|space:/i);
      expect(groupLabel([unread(output)], false).lead).not.toMatch(/sent|space:/i);
    }
    expect(activityLine(row(call({ kind: "main_notify", text: "Free?", chars: 5 }, { output: "" })))).toEqual({ title: "Note to the main conversation" });
    await i18n.changeLanguage("zh-Hans");
    try {
      expect(activityLine(unread(""))).toEqual({ title: "给项目的消息" });
      expect(groupSummary([unread("")])).not.toMatch(/发|space:/);
    } finally { await i18n.changeLanguage("en"); }
  });
  it("its own line names what it was, and claims nothing", () => {
    const line = (activity: ToolActivity, result?: Parameters<typeof call>[1]) => activityLine(row(call(activity, result)))?.title;
    const note: ToolActivity = { kind: "main_notify", text: "Free?", chars: 5 }, toProject: ToolActivity = { kind: "project_message", targetId: "p", text: "Hi", chars: 2 };
    expect([line(note), line(note, { isError: true })]).toEqual(["Note to the main conversation", "Note to the main conversation"]);
    expect([line(toProject), line({ ...toProject, target: "Garden" }, { isError: true })]).toEqual(["Message to a project", "Message to Garden"]);
  });
  it("a running fold names the running call by its sentence", () => {
    const tools = viewRows([...call({ kind: "pet_feed" }, { outcome: {} }), ...call({ kind: "home_check" })]) as ToolRow[];
    expect(groupLabel(tools, true)).toEqual({ lead: "", running: "Checked the home…" });
  });
});
