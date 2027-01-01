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
const read = (html: string) => (html.match(/<li data-left=[\s\S]*?<\/(?:button|div)>/g) ?? []).map((row) => row.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
const task = (id: string, over: Partial<WebSubsession> = {}) => ({ id, title: "x", status: "active", working: true, createdAt: 0, lastActivityAt: 0, ...over }) as WebSubsession;
afterEach(async () => { publishSubsessions([], false); await i18n.changeLanguage("en"); });

describe("LeftBehind: what was written to another conversation of the owner's", () => {
  const note = (id: string, text: string, result?: Result | null) => call(id, { kind: "main_notify", text, chars: text.length }, result);
  const toProject = (id: string, over: { targetId?: string; target?: string }, result?: Result | null) => call(id, { kind: "project_message", ...over, text: "Only places with a kitchen.", chars: 27 }, result);
  const toTask = (id: string, result?: Result | null) => call(id, { kind: "task_message", id: "s1", text: "Only places with a kitchen." }, result);
  const env = { sessions: [{ id: "p", title: "Launch party", kind: "space", project: true } as ActivityEnv["sessions"][number]] };
  const WORDS = "Only places with a kitchen.";
  it("to a task, the main conversation or a project: one and the same row, but for the name", () => {
    publishSubsessions([task("s1", { title: "Compare two desks" })]);
    const rows = [toTask("a"), note("b", WORDS), toProject("c", { targetId: "p" })];
    expect(read(show(rows, { env }))).toEqual([`Note to Compare two desks ${WORDS}`, `Note to Main conversation ${WORDS}`, `Note to Launch party ${WORDS}`]);
    const row = (html: string, name: string) => html.replaceAll(name, "NAME").replace(/left:?\w*"/g, "");
    const each = (result?: Result | null, over = {}) => [row(show([toTask("a", result)], { env, ...over }), "Compare two desks"), row(show([note("a", WORDS, result)], { env, ...over }), "Main conversation"), row(show([toProject("a", { targetId: "p" }, result)], { env, ...over }), "Launch party")];
    for (const [first, ...rest] of [each(), each(null), each(null, { running: true }), each(lost)]) for (const other of rest) expect(other).toBe(first);
  });
  it("on screen the arrow and the name alone; the words before the name are for a screen reader", async () => {
    const seen = (html: string) => /data-slot="left-name"[^>]*>(.*?)<\/span><span data-slot="left-words"/.exec(html)![1]!.replace(/<span class="sr-only">[^<]*<\/span>/g, "");
    publishSubsessions([task("s1", { title: "Compare two desks" })]);
    const names = () => [toTask("a"), note("b", WORDS), toProject("c", { targetId: "p" })].map((row) => seen(show([row], { env })));
    expect(names()).toEqual(["Compare two desks", "Main conversation", "Launch party"]);
    expect(show([note("b", WORDS)])).toContain("lucide-corner-down-right");
    await i18n.changeLanguage("zh-Hans");
    expect(names()).toEqual(["Compare two desks", "主会话", "Launch party"]);
    expect(read(show([note("b", WORDS)]))).toEqual([`带话给 主会话 ${WORDS}`]);
  });
  it("a project by where the result says it went, by its title now, by the one the call gave, or as a project", () => {
    const name = (row: ToolRow) => read(show([row], { env }))[0]!.replace(` ${WORDS}`, "");
    expect(name(toProject("m", { target: "Garden" }, { outcome: { to: { title: "Old name", sessionId: "p" } } }))).toBe("Note to Launch party");
    expect(name(toProject("m", {}, { outcome: { to: { title: "Garden", sessionId: "g" } } }))).toBe("Note to Garden");
    expect(name(toProject("m", { target: "Garden" }))).toBe("Note to Garden");
    expect(name(toProject("m", { targetId: "gone" }))).toBe("Note to A project");
  });
  it("one that did not go says so by name, with the reason, first and in red; a name alone would read as that task's own failure", () => {
    const html = show([add("a"), toProject("m", { targetId: "p" }, lost), toProject("n", {}, lost)], { env });
    expect(read(html).slice(0, 2)).toEqual(["Note (failed): Not sent to Launch party chat not found", "Note (failed): Not sent to a project chat not found"]);
    expect(html.match(/data-failed/g)).toHaveLength(2);
    expect(read(show([toTask("a", lost)]))).toEqual(["Note (failed): Not sent to a task chat not found"]);
  });
  it("opens when it has more lines than one, however short, whoever it is to", () => {
    for (const result of [undefined, { outcome: { delivery: "passed" } } as Result]) {
      expect(opens(note("n", "| A |\n| - |\n| 1 |", result))).toBe(true);
      expect(opens(call("t", { kind: "task_message", id: "s1", text: "a\nb" }, result))).toBe(true);
      expect(opens(note("n", WORDS, result))).toBe(false);
    }
  });
  it("opens to the whole of it, as a note to a task does, and shares a row with those in a turn that did much", () => {
    const LONG = `Is **Saturday** free? See [the list](https://example.com/list).`;
    const { line, body, html } = opened(note("n", LONG));
    expect([line, body]).toEqual(["Note to Main conversation", "Is Saturday free? See the list ."]);
    expect(html).toContain("<strong>Saturday</strong>");
    expect(shape([toTask("a"), add("b"), note("c", WORDS), spawn("d"), toProject("e", { targetId: "p" })])).toEqual(["note:a+c+e", "todo:b", "task:d"]);
    expect(show([toTask("a"), add("b"), note("c", WORDS), spawn("d"), toProject("e", { targetId: "p" })])).toMatch(/Notes<span[^>]*>3</);
  });
});

describe("LeftBehind: a row a thing", () => {
  it("each kind: what was done (to a screen reader), its name, one sentence", () => {
    expect(read(show([spawn("a"), send("m"), add("b"), close("c")]))).toEqual([
      "Started a task: Task a", "To telegram:-m Words m", "Added a to-do: Todo b next: ask · waiting on you", "Closed a to-do: Todo c Closed · sent it"]);
    expect(read(show([memory("a"), call("b", { kind: "memory_str_replace", path: "x/home.md", old: "chicken", new: "salmon" }),
      call("c", { kind: "task_message", id: "s13", text: "use the cheap one" }), call("d", { kind: "schedule_create", name: "Water", schedule: "0 9 * * *", message: "m" }, { outcome: { lifecycle: "once" } })])))
      .toEqual(["Added to memory: a.md +1 line", "Edited memory: home.md chicken → salmon", "Note to A task use the cheap one", "Scheduled a task · once: Water 0 9 * * * · once"]);
  });
  it("a call about a task names it by its title once the list has it, never by its id; cancelled, the row has nothing more to open to", () => {
    const cancel = call("b", { kind: "task_cancel", id: "s13", reason: "moot" });
    expect(read(show([cancel]))).toEqual(["Cancel a task moot"]);
    publishSubsessions([task("s13", { title: "Compare two desks" })]);
    expect(read(show([call("a", { kind: "task_message", id: "s13", text: "go on" }), cancel]))).toEqual(["Note to Compare two desks go on", "Cancel Compare two desks moot"]);
    expect(show([cancel])).not.toContain("aria-expanded");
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
    expect(read(html)).toEqual(["Task (in progress): Task a"]);
    expect(show([spawn("a")], { running: true })).not.toContain("shimmer");
  });
  it("a task's row leads to the Tasks rail, with where it has got to; not listed any more, or with no rail, it opens like the rest", () => {
    publishSubsessions([task("s1", { step: "Read the lease" })]);
    const env: ActivityEnv = { sessions: [], openTask: () => undefined }, row = spawn("a", { outcome: { id: "s1" } });
    const leads = show([row], { env });
    expect(leads).toContain("Open task");
    expect(leads).not.toContain("aria-expanded");
    expect(leads).toContain("Working · Read the lease");
    expect(show([row])).toContain('aria-expanded="false"');
    publishSubsessions([]);
    expect(show([row], { env })).toContain('aria-expanded="false"');
  });
});

/** The rows with the first of them open: what it opens to, as a screen reader has it, and the markup. */
const opened = (row: ToolRow, env?: ActivityEnv) => {
  const html = show([row], { choices: { [`left:${row.toolUseId}`]: true }, env });
  return { html, line: read(html)[0], body: (/data-slot="left-detail"[^>]*>([\s\S]*)<\/section>/.exec(html)?.[1] ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() };
};
const opens = (row: ToolRow) => show([row]).includes("aria-expanded");

describe("opened: what the row does not say, and nothing it does", () => {
  const LONG = "Use the cheap one.\n\n- one\n- two, see [the list](https://example.com/list)";
  const note = call("n", { kind: "task_message", id: "s13", text: LONG });
  it("the row is the heading: no second one, the sentence gone from it, the whole text once, rendered, on the row's own colour", () => {
    expect(read(show([note]))).toEqual(["Note to A task Use the cheap one. one two, see the list"]);
    const { html, line, body } = opened(note);
    expect(line).toBe("Note to A task");
    expect(body).toBe("Use the cheap one. one two, see the list");
    expect(html).toContain('href="https://example.com/list"');
    expect(html).not.toMatch(/Passed a note|\]\(https/);
    // One icon and one surface: nothing inside has a fill of its own.
    expect(html.match(/<svg/g)).toHaveLength(2);
    expect(/data-slot="left-detail"[\s\S]*/.exec(html)![0]).not.toMatch(/ bg-foreground/);
    // What it opened to is named by the row.
    const id = /<span id="([^"]+)" data-slot="left-name"/.exec(html)![1];
    expect(html).toContain(`role="group" aria-labelledby="${id}"`);
  });
  it("the raw data button is at the end of the row, only while it is open, and opens the calls' data under the rest", () => {
    expect(show([note])).not.toContain('aria-label="Raw data"');
    const { html } = opened(note);
    expect(html.indexOf('aria-label="Raw data"')).toBeGreaterThan(html.indexOf('data-slot="left-row"'));
    expect(html.indexOf('aria-label="Raw data"')).toBeLessThan(html.indexOf('data-slot="left-body"'));
    expect(html).not.toContain('data-slot="activity-raw"');
    const raw = show([note], { choices: { "left:n": true, "raw:n": true } });
    expect(raw.indexOf('data-slot="activity-raw"')).toBeGreaterThan(raw.indexOf('data-slot="left-detail"'));
  });
  it("a row that has said it all is no button", () => {
    for (const row of [call("a", { kind: "task_message", id: "s1", text: "go **on**" }), send("m"), close("c"), call("b", { kind: "task_cancel", id: "s1", reason: "moot" }), add("d"), add("e", lost), memory("f", lost),
      memory("g"), call("h", { kind: "memory_write", path: "a.md" }), call("i", { kind: "memory_delete", path: "a.md" }), call("j", { kind: "memory_move", from: "a.md", to: "b.md" })]) {
      expect(opens(row), row.name).toBe(false);
      expect(show([row]), row.name).not.toContain("<button");
    }
    expect(opens(add("x", { outcome: { review: "Nov 17" } }))).toBe(true);
    expect(opens(call("y", { kind: "task_message", id: "s1", text: "go on" }, { outcome: { delivery: "queued" } }))).toBe(true);
    expect(opens(call("z", { kind: "task_message", id: "s1", text: "word ".repeat(100) }))).toBe(true);
  });
  it("a memory edit: the lines taken out and put in, told apart by sign and strike and said in words; its path once, a link", () => {
    const edit = call("e", { kind: "memory_str_replace", path: "home/pets.md", old: "- food: chicken", new: "- food: salmon - two bags", removed: "- food: chicken", added: "- food: salmon\n- two bags" });
    expect(read(show([edit]))).toEqual(["Edited memory: pets.md food: chicken → food: salmon two bags"]);
    const { html, line, body } = opened(edit);
    expect(line).toBe("Edited memory: pets.md");
    expect(body).toBe("memory/home/pets.md Removed: − - food: chicken Added: + - food: salmon + - two bags");
    expect(html.match(/home\/pets\.md<\/a>/g)).toHaveLength(1);
    expect(html).toContain('href="#study/memory/home%2Fpets.md"');
    expect(html).toMatch(/<del [^>]*data-lines="removed"[\s\S]*line-through[\s\S]*<\/del><ins [^>]*data-lines="added"/);
  });
  it("lines added, a new file, a file rewritten whole; private or altered paths are no link; more than fits says so", () => {
    expect(opened(call("a", { kind: "memory_append", path: "private/j.md", lines: 2, added: "one\ntwo" })).body).toBe("memory/private/j.md Added: + one + two");
    expect(opened(call("a", { kind: "memory_append", path: "private/j.md", lines: 2, added: "one\ntwo" })).html).not.toContain("href=");
    expect(opened(call("a", { kind: "memory_append", path: "my notes.md", pathAltered: true, lines: 1, added: "one", linesTruncated: true })).html).not.toContain("href=");
    expect(opened(call("a", { kind: "memory_append", path: "a.md", lines: 1, added: "one", linesTruncated: true })).body).toContain("Longer than shown here");
    expect(opened(call("a", { kind: "memory_write", path: "a.md", created: true, added: "one" })).body).toBe("memory/a.md Added: + one");
    // Which of its lines are new is not known: none is marked.
    expect(opened(call("a", { kind: "memory_write", path: "a.md", added: "one" })).body).toBe("memory/a.md one Whole file replaced; the old version is kept 30 days");
  });
  it("without a result, or refused, no line is claimed to have changed", () => {
    for (const result of [null, lost]) {
      const row = call("a", { kind: "memory_append", path: "a.md", lines: 1, added: "one" }, result);
      expect(opens(row)).toBe(false);
      expect(opened(row).html).not.toContain("data-lines");
    }
  });
  it("a message: its links, what it carried, the channel, and what went wrong in warn", () => {
    const sent = call("m", { kind: "send_message", target: "telegram:-2", mode: "direct", text: "Map below", chars: 9, media: ["map.png"], replyTo: "where?", stickers: 2 }, { outcome: { note: "map.png could not be sent" } });
    expect(read(show([sent]))).toEqual(["To telegram:-2 with a warning · Map below"]);
    const { html, line, body } = opened(sent);
    expect(line).toBe("To telegram:-2 with a warning");
    expect(body).toBe("Map below map.png 2 stickers Reply to “where?” Telegram map.png could not be sent");
    expect(html).toMatch(/text-warn[^>]*>map\.png could not be sent/);
    expect(opened(call("d", { kind: "send_message", target: "telegram:-2", mode: "delegate", text: "Say hi", chars: 6 })).body).toContain("this is what it was asked");
  });
  it("failed: the reason in full, then what did not go through", () => {
    const { line, body, html } = opened(send("m", lost));
    expect(line).toBe("Message (failed): Not sent to telegram:-m");
    expect(body).toBe("chat not found Words m Telegram");
    expect(html).toMatch(/text-destructive[^>]*>chat not found/);
  });
  it("a schedule keeps when it runs on the row and adds what it will do; an interval and a cron in words", () => {
    const job = (outcome: ToolOutcome) => call("j", { kind: "schedule_create", name: "Water", schedule: "every 2h", message: "Drink", session: "telegram:-2", sessionId: "w1" }, { outcome });
    const { html, line, body } = opened(job({ id: "c7", everyMs: 7_200_000 }), { sessions: [{ id: "w1", title: "Club" } as ActivityEnv["sessions"][number]] });
    expect(line).toBe("Scheduled a task · recurring: Water every 2 hours");
    expect(body).toBe("Drink To Club Open in Cron");
    expect(html).toContain('href="#study/cron/c7"');
    expect(read(show([job({ id: "c7", cron: "0 9 * * *", tz: "Europe/Paris" })]))[0]).toContain("0 9 * * * (Europe/Paris)");
    // 20:00 local, so it is Nov 15 on the row in any zone the suite runs in.
    expect(read(show([job({ id: "c7", firesOnce: true, nextRunAt: new Date(2026, 10, 15, 20).getTime() })]))[0]).toMatch(/· once: Water Nov 15, .* · once$/);
  });
  it("a to-do adds its date, or how often it was put off", () => {
    expect(opened(add("a", { outcome: { review: "Nov 17" } })).body).toBe("next: ask · waiting on you · review Nov 17");
    expect(opened(add("a", { outcome: { review: "Nov 1", due: true } })).body).toContain("due Nov 1");
    expect(opened(call("s", { kind: "todo_resolve", id: "t-1", action: "snooze", until: "1w", reason: "CI" }, { outcome: { title: "x", review: "Dec 4", snoozes: 2, maxSnoozes: 3 } })).body).toBe("Snoozed · until Dec 4 · CI · snoozed 2 of 3");
    // An action from a newer daemon is not put into words.
    expect(() => opened(call("s", { kind: "todo_resolve", id: "t-1", action: "archive" } as never))).not.toThrow();
  });
  it("a row of several: a name and the whole of each, one raw data button for all", () => {
    const rows = [add("a"), close("b"), add("c"), add("d"), add("e")], html = show(rows, { choices: { "left:a": true, "raw:a": true } });
    expect(html.match(/data-left-part=/g)).toHaveLength(5);
    expect(html.match(/aria-label="Raw data"/g)).toHaveLength(1);
    expect(read(html)).toEqual(["To-dos 5"]);
    expect(html).toContain("Closed a to-do:");
    expect(html).toContain("Closed · sent it");
    // Each call's data is in it.
    for (const row of rows) expect(html).toContain(`>${row.toolUseId}</span>`);
    const files = ["a", "b", "c", "d", "e"].map((id) => call(id, { kind: "memory_append", path: `notes/${id}.md`, lines: 1, added: `line ${id}` }));
    const memories = show(files, { choices: { "left:a": true } });
    // A path stands for the name.
    for (const id of ["a", "b"]) expect(memories.match(new RegExp(`${id}\\.md<`, "g"))).toHaveLength(1);
    expect(memories.match(/data-lines="added"/g)).toHaveLength(5);
  });
  it("several tasks: where each has got to, and the way to it", () => {
    publishSubsessions([task("s1", { step: "Read the lease" })]);
    const env: ActivityEnv = { sessions: [], openTask: () => undefined };
    const html = show([spawn("a", { outcome: { id: "s1" } }), spawn("b", { outcome: { id: "s2" } }), send("m"), send("n"), send("o")], { choices: { "left:a": true }, env });
    expect(html).toContain("Working · Read the lease");
    expect(html.match(/data-press="control"/g)).toHaveLength(1);
    expect(html).toContain("No longer in the task list");
    expect(html).toContain("then more");
  });
});

describe("a task's row says where it has got to", () => {
  const env: ActivityEnv = { sessions: [], openTask: () => undefined }, row = spawn("a", { outcome: { id: "s1" } });
  const says = (over: Partial<WebSubsession>) => { publishSubsessions([task("s1", over)]); return read(show([row], { env }))[0]; };
  it("the step it is on, what came of it, or only its state; never its brief, nor what it asks", () => {
    expect(says({ step: "Write `tests`" })).toBe("Started a task: Task a Working · Write tests Open task");
    expect(says({})).toBe("Started a task: Task a Working Open task");
    expect(says({ status: "finished", working: false, result: "**All three** answered", ownerAction: "Pick one", reportSeq: 1 })).toBe("Started a task: Task a Done · All three answered Open task");
    expect(says({ status: "waiting", working: false, waitingOn: "owner" })).toBe("Started a task: Task a Waiting Open task");
    expect(says({ status: "cancelled", working: false, step: "x" })).toBe("Started a task: Task a Cancelled Open task");
  });
});
