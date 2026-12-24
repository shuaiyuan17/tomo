import { afterEach, describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SubagentItem, ToolActivity, ToolOutcome, WebSubsession } from "../src/web/protocol.js";
import { ActivityEnvProvider, publishSubsessions, type ActivityEnv } from "../web/src/activity-env.js";
import { LeftBehind } from "../web/src/left-behind.js";
import { leftItems } from "../web/src/left-items.js";
import { viewRows, type ToolRow } from "../web/src/subagent.js";
import { i18n } from "../web/src/i18n/index.js";

type Result = { outcome?: ToolOutcome; isError?: boolean; reason?: string };
const call = (id: string, activity: ToolActivity, result: Result | null = {}): ToolRow => viewRows([
  { kind: "tool", id: `${id}:0`, toolUseId: id, name: `mcp__tomo-internal__${activity.kind}`, summary: "", input: "{}", inputTruncated: false, ts: 1_000, activity },
  ...(result ? [{ kind: "result", id: `${id}:1`, toolUseId: id, output: "ok", truncated: false, isError: result.isError === true, ts: 2_000,
    outcome: result.outcome ?? {}, ...(result.reason ? { reason: result.reason } : {}) }] : []),
] as SubagentItem[])[0] as ToolRow;

const spawn = (id: string, result?: Result | null) => call(id, { kind: "task_spawn", title: `Task ${id}`, brief: "Find it\nthen more" }, result);
const send = (id: string, result?: Result | null) => call(id, { kind: "send_message", target: `telegram:-${id}`, mode: "direct", text: `Words ${id}`, chars: 8 }, result);
const add = (id: string, result?: Result | null) => call(id, { kind: "todo_add", title: `Todo ${id}`, next: "ask", waitingOn: "owner" }, result);
const close = (id: string, result?: Result | null) => call(id, { kind: "todo_resolve", id: "t-1", action: "done", evidence: "sent it" }, result ?? { outcome: { title: `Todo ${id}` } });
const memory = (id: string, result?: Result | null) => call(id, { kind: "memory_append", path: `private/notes/${id}.md`, lines: 1 }, result);
const lost: Result = { isError: true, reason: "chat not found" };

const shape = (rows: ToolRow[]) => leftItems(rows).map((item) => `${item.failed ? "!" : ""}${item.family}:${item.rows.map((row) => row.toolUseId).join("+")}`);

describe("leftItems: which rows a turn's work makes", () => {
  it("four or fewer: one each, in the order they were done", () => {
    expect(shape([add("a"), add("b"), spawn("c"), memory("d")])).toEqual(["todo:a", "todo:b", "task:c", "memory:d"]);
    expect(leftItems([])).toEqual([]);
  });
  it("more than four: those of a kind share a row, where the first of them is; words sent to somebody never do", () => {
    expect(shape([add("a"), send("m"), spawn("b"), close("c"), send("n"), spawn("d"), memory("e")])).toEqual(["todo:a+c", "send:m", "task:b+d", "send:n", "memory:e"]);
  });
  it("what failed comes first, each its own row, and still counts as a thing done", () => {
    expect(shape([add("a"), send("m"), add("b", lost), add("c"), send("n", lost)])).toEqual(["!todo:b", "!send:n", "todo:a+c", "send:m"]);
    expect(shape([add("a"), add("b", lost), add("c")])).toEqual(["!todo:b", "todo:a", "todo:c"]);
  });
  it("what was held, or changed nothing, keeps its own row, not a failed one: the shared row would say it was done", () => {
    const held = call("h", { kind: "task_message", id: "s1", text: "go on" }, { outcome: { delivery: "held", noop: "waits" } }), nothing = close("n", { outcome: { noop: "already closed" } });
    const rows = [add("a"), held, call("b", { kind: "task_message", id: "s2", text: "and you" }), nothing, close("c"), call("d", { kind: "task_message", id: "s3", text: "you too" })];
    expect(shape(rows)).toEqual(["todo:a+c", "note:h", "note:b+d", "todo:n"]);
    const html = read(show(rows));
    expect(html[1]).toContain("held for now");
    expect(html[3]).toContain(i18n.t("activity:row.noop"));
    expect(show(rows)).not.toContain("data-failed");
  });
  it("a row keeps its key as more of its kind come in", () => {
    const first = [add("a"), spawn("b"), add("c"), spawn("d")];
    const key = leftItems(first)[0]!.key;
    expect(leftItems([...first, add("e")])[0]).toMatchObject({ key, rows: [{ toolUseId: "a" }, { toolUseId: "c" }, { toolUseId: "e" }] });
  });
  it("a call that is no such thing makes no row", () => {
    expect(shape([call("r", { kind: "memory_read", path: "a.md" }), call("p", { kind: "request_credential", name: "x", purpose: "y" })])).toEqual([]);
  });
});

const show = (rows: ToolRow[], { running = false, choices = {}, env }: { running?: boolean; choices?: Record<string, boolean>; env?: ActivityEnv } = {}) => {
  const [first, ...rest] = rows;
  const el = createElement(LeftBehind, { block: { kind: "left", key: `left:${first!.toolUseId}`, calls: [first!, ...rest] }, running, under: "words", choices, onChoice: () => undefined });
  return renderToStaticMarkup(createElement(ActivityEnvProvider, { value: env ?? { sessions: [] } }, el));
};
/** As a screen reader has it, a row each. */
const read = (html: string) => (html.match(/<li [\s\S]*?<\/button>/g) ?? []).map((row) => row.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
const task = (id: string, over: Partial<WebSubsession> = {}) => ({ id, title: "x", status: "active", working: true, createdAt: 0, lastActivityAt: 0, ...over }) as WebSubsession;
afterEach(async () => { publishSubsessions([], false); await i18n.changeLanguage("en"); });

describe("LeftBehind: a row a thing", () => {
  it("each kind: what was done (to a screen reader), its name, one sentence", () => {
    expect(read(show([spawn("a"), send("m"), add("b"), close("c")]))).toEqual([
      "Started a task: Task a Find it", "To telegram:-m Words m", "Added a to-do: Todo b next: ask · waiting on you", "Closed a to-do: Todo c Closed · sent it"]);
    expect(read(show([memory("a"), call("b", { kind: "memory_str_replace", path: "x/home.md", old: "chicken", new: "salmon" }),
      call("c", { kind: "task_message", id: "s13", text: "use the cheap one" }), call("d", { kind: "schedule_create", name: "Water", schedule: "0 9 * * *", message: "m" }, { outcome: { lifecycle: "once" } })])))
      .toEqual(["Added to memory: a.md +1 line", "Edited memory: home.md chicken → salmon", "Note to s13 use the cheap one", "Scheduled a task · once: Water 0 9 * * * · once"]);
  });
  it("in Chinese, with its own words", async () => {
    await i18n.changeLanguage("zh-Hans");
    expect(read(show([send("m"), add("b"), memory("a"), send("n", lost)]))).toEqual([
      "消息（失败）： 没发给 telegram:-n chat not found", "发给 telegram:-m Words m", "加了一条待办： Todo b 下一步：ask · 等你", "往记忆里加了内容： a.md 加了 1 行"]);
  });
  it("a shared row: its kind, how many, the first names and how many more, for either width", () => {
    const html = show([add("a"), add("b"), add("c"), add("d"), add("e")]);
    expect(html.match(/<li /g)).toHaveLength(1);
    expect(html).toContain("To-dos");
    for (const name of ["Todo a", "Todo b", "Todo c"]) expect(html).toContain(name);
    expect(html).not.toContain("Todo d");
    expect(html).toMatch(/@min-\[520px\]:hidden">3 more/);
    expect(html).toMatch(/@max-\[520px\]:hidden">2 more/);
  });
  it("a closed to-do is struck through; one whose call has no result is not, and says so", () => {
    expect(show([close("a")])).toMatch(/<s [^>]*>Todo a<\/s>/);
    const unknown = show([call("a", { kind: "todo_resolve", id: "t-9", action: "done", evidence: "sent it" }, null)]);
    expect(unknown).not.toContain("<s ");
    expect(read(unknown)).toEqual(["To-do (no result): t-9 no result recorded"]);
    // In a shared row, the ones nobody knows about are counted.
    expect(show([add("a", null), add("b"), add("c"), add("d"), add("e")])).toContain("1 without a result");
  });
  it("words sent to somebody have two lines, everything else one; a failure says why, in red", () => {
    expect(show([send("m")])).toMatch(/data-slot="left-words" class="[^"]*line-clamp-2/);
    expect(show([add("a")])).toMatch(/data-slot="left-words" class="[^"]*truncate/);
    const failed = show([send("m", lost)]);
    expect(failed).toContain('data-failed="true"');
    expect(read(failed)).toEqual(["Message (failed): Not sent to telegram:-m chat not found"]);
    expect(failed).toMatch(/data-slot="left-words" class="[^"]*text-destructive/);
  });
  it("a call that returned without doing what its name says warns first", () => {
    expect(show([call("a", { kind: "task_message", id: "s1", text: "go on" }, { outcome: { delivery: "held", noop: "waits" } })])).toMatch(/text-warn">held for now<\/span> · go on/);
    expect(show([send("m", { outcome: { note: "chart.png could not be attached" } })])).toMatch(/text-warn">with a warning<\/span> · Words m/);
  });
  it("running: the name shimmers, and it is said", () => {
    const html = show([spawn("a", null)], { running: true });
    expect(html).toMatch(/data-slot="left-name" class="[^"]*shimmer/);
    expect(read(html)).toEqual(["Task (in progress): Task a Find it"]);
    expect(show([spawn("a")], { running: true })).not.toContain("shimmer");
  });
  it("a task's row leads to the Tasks rail, with where it has got to; not listed any more, or with no rail, it opens like the rest", () => {
    publishSubsessions([task("s1")]);
    const env: ActivityEnv = { sessions: [], openTask: () => undefined }, row = spawn("a", { outcome: { id: "s1" } });
    const leads = show([row], { env });
    expect(leads).toContain("Open task");
    expect(leads).not.toContain("aria-expanded");
    expect(leads).toContain("Working · Find it");
    expect(show([row])).toContain('aria-expanded="false"');
    publishSubsessions([]);
    expect(show([row], { env })).toContain('aria-expanded="false"');
  });
  it("open: all of it, with the raw data one more press away", () => {
    const rows = [add("a"), add("b"), add("c"), add("d"), add("e")];
    const html = show(rows, { choices: { "left:a": true } });
    expect(html).toContain('aria-expanded="true"');
    expect(html.match(/data-todo-line=/g)).toHaveLength(5);
    expect(html).toContain('aria-label="Raw data"');
    expect(html).not.toContain('data-slot="activity-raw"');
    expect(show(rows, { choices: { "left:a": true, "raw:a": true } })).toContain('data-slot="activity-raw"');
    expect(show(rows)).not.toContain('aria-label="Raw data"');
  });
});
