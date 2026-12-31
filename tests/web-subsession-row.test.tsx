// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SubsessionCard, TasksPanel } from "../web/src/tasks-panel.js";
import { activeSubsessions, askingSubsessions, railSubsessionGroups, railSubsessionSplit, subsessionAsk } from "../web/src/subsessions.js";
import { tasksBadge } from "../web/src/app-header.js";
import { i18n } from "../web/src/i18n/index.js";
import { subsessionView } from "../src/web/subsessions-view.js";
import type { WebSubsession, WebTask } from "../src/web/protocol.js";
import type { SubsessionRecord } from "../src/agent/subsessions/types.js";
import { taskRecord } from "./helpers/subsession-record.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// A sub-session's row in the Tasks rail: two lines, its title and one small line; one that asks the owner something says it there and leads the rail.
let host: HTMLElement;
let root: Root;
beforeEach(async () => { await i18n.changeLanguage("en"); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); await i18n.changeLanguage("en"); });

const task = (over: Partial<WebSubsession> = {}): WebSubsession => ({ id: "s7", title: "Retry offline pack downloads", status: "active", working: true,
  model: "claude-opus-5-5", createdAt: 1, lastActivityAt: Date.now() - 5_000, activeMs: 0, revision: 1, writable: true, ...over });
const row = (over: Partial<WebSubsession> = {}, place?: string) => {
  act(() => root.render(<ul><SubsessionCard task={task(over)} place={place} onOpen={() => {}} /></ul>));
  const item = host.querySelector<HTMLElement>("[data-subsession-row]")!;
  const one = (selector: string) => item.querySelector<HTMLElement>(selector);
  return { item, one, button: one("button")! };
};
/** The text a sighted reader sees: without what is only for a screen reader. */
const drawn = (el: HTMLElement) => { const copy = el.cloneNode(true) as HTMLElement; for (const hidden of copy.querySelectorAll(".sr-only")) hidden.remove(); return copy.textContent ?? ""; };
/** What a screen reader has of it: without what is hidden from it, the white space as one space. */
const heard = (el: HTMLElement) => { const copy = el.cloneNode(true) as HTMLElement; for (const hidden of copy.querySelectorAll("[aria-hidden=true]")) hidden.remove(); return (copy.textContent ?? "").replace(/\s+/g, " ").trim(); };

describe("a sub-session's row", () => {
  it("is two lines: its title with the time at its end, then a small line that starts with its state; its id is not said", () => {
    const { one, button } = row({ step: "Run the whole suite, wait for CI" });
    const title = one("[data-row-title]")!;
    const time = one("[data-row-last-active]")!;
    const meta = one("[data-row-meta]")!;
    expect(title.textContent).toBe("Retry offline pack downloads");
    // The time ends the title's line, whole, whatever is cut beside it.
    expect(title.nextElementSibling).toBe(time);
    expect(time.className).toContain("shrink-0");
    // The main conversation's task: its words have the small line to themselves, and nothing says its id, to the eye or to a screen reader.
    expect(meta.parentElement!.children).toHaveLength(1);
    expect(button.textContent).not.toContain("s7");
    expect(button.getAttribute("aria-label")).toBeNull();
    expect(button.getAttribute("title")).toBeNull();
    expect(drawn(meta)).toBe("Working · Run the whole suite, wait for CI");
    expect(heard(meta)).toBe("Working Run the whole suite, wait for CI");
    // Each of the two is one line, and what does not fit fades out: no row is taller than another.
    for (const line of [title, meta]) { expect(line.className).toContain("fade-end"); expect(line.className).not.toMatch(/truncate|line-clamp/); }
    expect(meta.dataset.lines).toBeUndefined();
    expect(button.lastElementChild!.children).toHaveLength(2);
  });

  it("starts the small line with its state in a word, in its mark's colour where the mark has one", () => {
    const word = (over: Partial<WebSubsession>) => row(over).one("[data-row-state]")!;
    expect(word({}).className).toContain("text-primary");
    expect(word({ status: "failed", working: false }).className).toContain("text-failed");
    for (const quiet of [{ status: "queued" }, { status: "waiting", waitingOn: "external" }, { status: "finished" }, { status: "cancelled" }] as const)
      expect(word({ ...quiet, working: false }).className).not.toMatch(/text-(primary|failed|warn)/);
    expect(drawn(row().one("[data-row-meta]")!)).toBe("Working");
    expect(drawn(row({ status: "queued", working: false }).one("[data-row-meta]")!)).toBe("Queued");
    expect(drawn(row({ status: "waiting", waitingOn: "external", working: false, step: "Check back when the run ends" }).one("[data-row-meta]")!)).toBe("Waiting · Check back when the run ends");
    // The long name of a state is too long for a row: a word there, the whole of it to a screen reader.
    const background = row({ status: "waiting", waitingOn: "external", working: false, background: true, step: "Wait for CI" }).one("[data-row-meta]")!;
    expect(drawn(background)).toBe("Background · Wait for CI");
    expect(heard(background)).toBe("Waiting on background work Wait for CI");
  });

  it("an ended task says what came of it, not the step it was on", () => {
    expect(drawn(row({ status: "finished", working: false, step: "Left over" }).one("[data-row-meta]")!)).toBe("Done");
    expect(drawn(row({ status: "finished", working: false, step: "Left over", result: "Two fixes, both merged" }).one("[data-row-meta]")!)).toBe("Done · Two fixes, both merged");
    // An open one's result (an earlier round's) is not what it is doing.
    expect(drawn(row({ step: "Round two", result: "Round one" }).one("[data-row-meta]")!)).toBe("Working · Round two");
  });

  it("a result written in markdown reads as words", () => {
    const { one } = row({ status: "finished", working: false, result: "**#12: merge it.** The `retry` test is new; see [the notes](https://example.com)." });
    expect(one("[data-row-detail]")!.textContent).toBe("#12: merge it. The retry test is new; see the notes.");
  });

  it("leaves the model out of the list (the row's card has it), and has no hover text of the browser's to come up beside the card", () => {
    const { item, button } = row({ step: "Run the whole suite" });
    expect(item.textContent).not.toContain("Opus 5.5");
    expect(item.querySelectorAll("[title]")).toHaveLength(0);
    expect(button.getAttribute("data-slot")).toBe("hover-card-trigger");
    // Where it runs is not the model: a cloud task keeps its cloud, an agent CLI task its agent's name.
    expect(row({ backend: "managed", spentUsd: 0.37 }).one("[data-row-meta] [data-cloud]")).not.toBeNull();
    const codex = row({ backend: "acp", agent: "Codex", model: "gpt-6-luna" });
    expect(drawn(codex.one("[data-row-meta]")!)).toContain("Codex");
    expect(codex.item.textContent).not.toContain("gpt-6-luna");
  });

  it("under \"Needs you\" the small line does not say so again: it is what is asked, the one thing in the warn colour", () => {
    const ask = "PR #412 is green: look at the screenshots, then merge it";
    const { item, one } = row({ status: "finished", working: false, ownerAction: ask, reportSeq: 1 });
    expect(item.dataset.asks).toBe("true");
    const title = one("[data-row-title]")!;
    expect(title.textContent).toBe("Retry offline pack downloads");
    // Over or not, it is still the owner's to deal with: the title is not dimmed.
    expect(title.className).not.toContain("text-muted-foreground");
    const meta = one("[data-row-meta]")!;
    expect(drawn(meta)).toBe(ask);
    expect(drawn(item)).not.toContain("Needs you");
    expect(one("[data-row-detail]")!.className).toContain("text-warn");
    expect(meta.parentElement!.querySelectorAll(".text-warn")).toHaveLength(1);
    // To a screen reader: the state, then what it asks, said once, as one sentence of the catalog.
    expect(heard(meta)).toBe(`Needs you: ${ask}`);
    // One line like any row's; where nothing can hover for the rest, the stylesheet gives it a second (`data-lines`).
    expect(meta.className).toContain("fade-end");
    expect(meta.dataset.lines).toBe("2");
    expect(drawn(item)).not.toContain("s7");
    // No button of its own in the row: only the row itself, which opens it.
    expect(item.querySelectorAll("button")).toHaveLength(1);
  });

  it("whose it is ends the small line, asking or not: cut when long, whole beside what is cut", () => {
    const working = row({ step: "Ask who can drive" }, "Trail crew");
    const meta = working.one("[data-row-meta]")!, place = working.one("[data-row-group]")!;
    expect(drawn(meta)).toBe("Working · Ask who can drive");
    expect(place.textContent).toBe("Trail crew");
    expect(meta.parentElement!.lastElementChild).toBe(place);
    expect(place.className).toContain("shrink-0");
    expect(place.className).toContain("truncate");
    const asking = row({ status: "finished", working: false, ownerAction: "Pick a day", reportSeq: 1 }, "Trail crew");
    expect(drawn(asking.one("[data-row-meta]")!)).toBe("Pick a day");
    expect(heard(asking.button)).toContain("Needs you: Pick a day Trail crew");
  });

  it("a waiting task's row says its state; only a report's ask is shown as text", () => {
    const paused = { status: "waiting", waitingOn: "owner", working: false, step: "Compare the two decoders" } as const;
    expect(row(paused).one("[data-row-detail]")!.textContent).toBe("Waiting for you");
    expect(drawn(row(paused).one("[data-row-meta]")!)).toBe("Waiting for you");
    // A question from an older daemon's list is the main conversation's to answer: not shown.
    expect(row({ ...paused, ask: "Which one?" }).one("[data-row-detail]")!.textContent).toBe("Waiting for you");
    expect(subsessionAsk(task({ ...paused, ask: "Which one?" }))).toBeUndefined();
    // A task waiting on its question comes with no waitingOn: plain waiting, not asking the owner.
    const asked = row({ status: "waiting", working: false });
    expect(heard(asked.one("[data-row-meta]")!)).toBe("Waiting");
    expect(asked.item.dataset.asks).toBeUndefined();
    expect(row({ status: "waiting", waitingOn: "external", working: false }).item.dataset.asks).toBeUndefined();
    expect(subsessionAsk(task({ status: "finished", working: false, ownerAction: "Merge #4", reportSeq: 1 }))).toBe("Merge #4");
  });

  it("reads in Chinese too", async () => {
    await i18n.changeLanguage("zh-Hans");
    expect(drawn(row({ status: "queued", working: false }).one("[data-row-meta]")!)).toBe("排队中");
    expect(drawn(row({ status: "active", working: true, waitingForMemory: true }).one("[data-row-meta]")!)).toBe("等内存空一点");
    expect(drawn(row({ status: "waiting", waitingOn: "external", working: false, background: true }).one("[data-row-meta]")!)).toBe("后台");
    expect(row({ status: "finished", working: false, ownerAction: "合并 #3", reportSeq: 1 }).one("[data-row-detail]")!).toSatisfy((el: HTMLElement) => heard(el) === "等你处理：合并 #3" && drawn(el) === "合并 #3");
  });
});

describe("the rail's groups", () => {
  const asks = task({ id: "s2", title: "Ship 1.9", status: "finished", working: false, ownerAction: "Merge the release PR", reportSeq: 1 });
  const waits = task({ id: "s4", title: "Photo grid", status: "waiting", waitingOn: "owner", working: false });
  const works = task({ id: "s1", title: "Rename the stems" });
  const done = task({ id: "s3", title: "Old spike", status: "finished", working: false });
  const own: WebTask = { sessionId: "web-1", taskId: "a1", taskType: "local_agent", subagentType: "Explore", description: "Audit the rename paths", ambient: false, background: true, startedAt: Date.now() - 5_000, state: "running" };
  const sessions = [{ id: "web-1", kind: "dm" as const, title: "owner", channel: "web", readOnly: false, live: true }];

  it("puts those that ask the owner something first, in a group of their own, before the conversation's own tasks", () => {
    expect(railSubsessionGroups([works, asks, done, waits])).toEqual({ asking: [asks, waits], rest: [works, done] });
    act(() => root.render(<TasksPanel tasks={[own]} sessions={sessions as never} subsessions={{ tasks: [works, asks, done, waits], revision: 1 }} />));
    const groups = [...host.querySelectorAll<HTMLElement>("[data-rail-group]")].map((el) => el.textContent);
    expect(groups).toEqual(["Needs you", "Working", "Done"]);
    const asking = host.querySelector<HTMLElement>('[data-testid="subsessions-asking"]')!;
    expect([...asking.querySelectorAll<HTMLElement>("[data-subsession-row]")].map((el) => el.dataset.subsessionRow)).toEqual(["s2", "s4"]);
    // Each is listed once: not again under another group.
    expect(host.querySelectorAll("[data-subsession-row]")).toHaveLength(4);
    // First in the rail: before every other row.
    const first = host.querySelector<HTMLElement>("[data-subsession-row], [data-task-row]")!;
    expect(first.dataset.subsessionRow).toBe("s2");
    // Every group's label looks the same: the colour is for what is asked.
    expect(new Set([...host.querySelectorAll<HTMLElement>("[data-rail-group]")].map((el) => el.className)).size).toBe(1);
  });

  it("shows no group for nobody: none that asks, or all of them", () => {
    act(() => root.render(<TasksPanel tasks={[]} sessions={[]} subsessions={{ tasks: [works], revision: 1 }} />));
    expect(host.querySelector('[data-testid="subsessions-asking"]')).toBeNull();
    // A rail of its own (the one above would keep its last row for the moment it takes to close up).
    act(() => root.render(<TasksPanel key="all" tasks={[]} sessions={[]} subsessions={{ tasks: [asks], revision: 1 }} />));
    expect(host.querySelector('[data-testid="subsessions-working"]')).toBeNull();
    expect([...host.querySelectorAll<HTMLElement>("[data-rail-group]")].map((el) => el.textContent)).toEqual(["Needs you"]);
  });

  it("a task that starts to ask, or is answered, is one row at once: nothing of it is left where it was", () => {
    const rows = (id: string) => [...host.querySelectorAll<HTMLElement>(`[data-subsession-row="${id}"]`)].map((el) => el.closest("[data-testid]")!.getAttribute("data-testid"));
    act(() => root.render(<TasksPanel tasks={[]} sessions={[]} subsessions={{ tasks: [works, done], revision: 1 }} />));
    expect(rows("s1")).toEqual(["subsessions-working"]);
    act(() => root.render(<TasksPanel tasks={[]} sessions={[]} subsessions={{ tasks: [{ ...works, status: "waiting", waitingOn: "owner", working: false }, done], revision: 2 }} />));
    expect(rows("s1")).toEqual(["subsessions-asking"]);
    act(() => root.render(<TasksPanel tasks={[]} sessions={[]} subsessions={{ tasks: [works, done], revision: 3 }} />));
    expect(rows("s1")).toEqual(["subsessions-working"]);
    // Ended: under "Done" at once, the latest first, and not also closing up under "Working".
    act(() => root.render(<TasksPanel tasks={[]} sessions={[]} subsessions={{ tasks: [{ ...works, status: "finished", working: false, endedAt: Date.now() }, done], revision: 4 }} />));
    expect(rows("s1")).toEqual(["subsessions-done"]);
    expect(host.querySelector('[data-testid="subsessions-working"]')).toBeNull();
  });

  it("has three groups, by state, and no other: a conversation's own subagents and commands are under them too, after the tasks, a group's ending with its name", () => {
    const theirs: WebTask = { ...own, sessionId: "g1", taskId: "b1", description: "Count the stems", startedAt: own.startedAt + 1_000 };
    const ended: WebTask = { ...own, taskId: "a2", description: "Read the log", state: "failed", endedAt: Date.now() - 1_000 };
    const all = [...sessions, { id: "g1", kind: "group" as const, title: "Book club", channel: "telegram", readOnly: true, live: true }];
    const failed = task({ id: "s5", title: "Broke", status: "failed", working: false, endedAt: Date.now() - 2_000 });
    const cancelled = task({ id: "s6", title: "Dropped", status: "cancelled", working: false, endedAt: Date.now() - 3_000 });
    const queued = task({ id: "s8", title: "In line", status: "queued", working: false, createdAt: 9 });
    act(() => root.render(<TasksPanel tasks={[own, theirs, ended]} sessions={all as never} subsessions={{ tasks: [works, asks, done, failed, cancelled, queued], revision: 1 }} />));
    const rowsOf = (id: string) => [...host.querySelectorAll<HTMLElement>(`[data-testid="subsessions-${id}"] [data-rail-row]`)].map((el) => el.dataset.railRow!.split("/").at(-1));
    expect([...host.querySelectorAll<HTMLElement>("[data-rail-group]")].map((el) => el.textContent)).toEqual(["Needs you", "Working", "Done"]);
    expect(rowsOf("asking")).toEqual(["s2"]);
    expect(rowsOf("working")).toEqual(["s1", "s8", "a1", "b1"]);
    expect(rowsOf("done")).toEqual(["s5", "s6", "s3", "a2"]);
    // Each group is one a screen reader can name, by its label.
    for (const group of host.querySelectorAll<HTMLElement>("[role=group]")) expect(document.getElementById(group.getAttribute("aria-labelledby")!)!.textContent).toBe(group.querySelector("[data-rail-group]")!.textContent);
    // Whose a subagent is: nothing for the owner's own, the group's name for a group's.
    expect(host.querySelector('[data-task-row="a1"] [data-row-group]')).toBeNull();
    expect(host.querySelector('[data-task-row="b1"] [data-row-group]')!.textContent).toBe("Book club");
    // Under "Done" a row still says how it ended, in its word, and a failure in its colour.
    const word = (selector: string) => host.querySelector<HTMLElement>(`${selector} [data-row-state]`)!;
    expect(word('[data-subsession-row="s3"]').textContent).toBe("Done");
    expect(word('[data-subsession-row="s5"]').textContent).toBe("Failed");
    expect(word('[data-subsession-row="s5"]').className).toContain("text-failed");
    expect(word('[data-subsession-row="s6"]').textContent).toBe("Cancelled");
    expect(word('[data-task-row="a2"]').textContent).toBe("Failed");
    expect(word('[data-task-row="a2"]').className).toContain("text-failed");
    expect(word('[data-subsession-row="s8"]').textContent).toBe("Queued");
  });

  it("a subagent that ends goes under Done at once, with the keyboard that was on it, and is not also left closing up under Working", () => {
    const ended: WebTask = { ...own, state: "completed", endedAt: Date.now() };
    act(() => root.render(<TasksPanel tasks={[own]} sessions={sessions as never} subsessions={{ tasks: [works], revision: 1 }} />));
    const groupsOf = () => [...host.querySelectorAll<HTMLElement>('[data-task-row="a1"]')].map((el) => el.closest("[data-testid]")!.getAttribute("data-testid"));
    expect(groupsOf()).toEqual(["subsessions-working"]);
    host.querySelector<HTMLElement>('[data-task-row="a1"]')!.focus();
    act(() => root.render(<TasksPanel tasks={[ended]} sessions={sessions as never} subsessions={{ tasks: [works], revision: 1 }} />));
    expect(groupsOf()).toEqual(["subsessions-done"]);
    expect(document.activeElement).toBe(host.querySelector('[data-task-row="a1"]'));
    // A task that ends keeps the keyboard too.
    host.querySelector<HTMLElement>('[data-subsession-row="s1"] > button')!.focus();
    act(() => root.render(<TasksPanel tasks={[ended]} sessions={sessions as never} subsessions={{ tasks: [{ ...works, status: "finished", working: false, endedAt: Date.now() }], revision: 2 }} />));
    expect(host.querySelector('[data-testid="subsessions-working"]')).toBeNull();
    expect(document.activeElement).toBe(host.querySelector('[data-subsession-row="s1"] > button'));
    expect(document.activeElement!.closest("[data-testid]")!.getAttribute("data-testid")).toBe("subsessions-done");
  });

  it("is one level: what a subagent started has no row, no line and no indent; the subagent stays under Working while any of it runs, and one of them failing shows nowhere in the list", () => {
    const parent: WebTask = { ...own, state: "completed", endedAt: Date.now() - 2_000 };
    const child = (state: WebTask["state"]): WebTask => ({ ...own, taskId: "c1", taskType: "local_bash", description: "npm test", parentTaskId: "a1", state, ...(state === "running" ? {} : { endedAt: Date.now() }) });
    const drawn = () => [...host.querySelectorAll<HTMLElement>("[data-rail-row]")].map((el) => `${el.closest("[data-testid]")!.getAttribute("data-testid")!.replace("subsessions-", "")}:${el.dataset.railRow!.split("/").at(-1)}`);
    act(() => root.render(<TasksPanel tasks={[parent, child("running")]} sessions={sessions as never} />));
    expect(drawn()).toEqual(["working:a1"]);
    expect(host.querySelector('[data-task-row="a1"] [data-row-state]')!.textContent).toBe("Working");
    expect(host.querySelector('[data-testid="task-children-running"]')).not.toBeNull();
    // Nothing of a tree is left: no line, no indent, every row a direct item of its list.
    expect(host.querySelector("[data-tree-lines], [data-tree-line]")).toBeNull();
    for (const row of host.querySelectorAll<HTMLElement>("li")) { expect(row.style.marginLeft).toBe(""); expect(row.parentElement!.parentElement!.getAttribute("role")).toBe("group"); }
    act(() => root.render(<TasksPanel tasks={[parent, child("failed")]} sessions={sessions as never} />));
    expect(drawn()).toEqual(["done:a1"]);
    expect(host.querySelector('[data-task-row="a1"] [data-row-state]')!.textContent).toBe("Done");
    expect(host.textContent).not.toContain("Failed");
  });

  it("what a subagent started is in its own view, one level, each opened the same way", async () => {
    const child: WebTask = { ...own, taskId: "c1", description: "Read the tests", parentTaskId: "a1" };
    const grand: WebTask = { ...own, taskId: "c2", description: "Count the lines", parentTaskId: "c1" };
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 404, headers: { "content-type": "application/json" } }));
    await act(async () => root.render(<TasksPanel tasks={[own, child, grand]} sessions={sessions as never} />));
    const startedRows = () => [...host.querySelectorAll<HTMLElement>('[data-testid="task-started"] [data-task-row]')].map((el) => el.dataset.taskRow);
    await act(async () => host.querySelector<HTMLElement>('[data-task-row="a1"]')!.click());
    await vi.waitFor(() => expect(startedRows()).toEqual(["c1"]));
    expect(host.querySelector('[data-testid="task-started"]')!.getAttribute("aria-label")).toBe("Started by this task");
    await act(async () => host.querySelector<HTMLElement>('[data-task-row="c1"]')!.click());
    await vi.waitFor(() => expect(startedRows()).toEqual(["c2"]));
    expect(host.querySelector("#subagent-heading")!.textContent).toContain("Read the tests");
    // One that started nothing has no such part.
    await act(async () => host.querySelector<HTMLElement>('[data-task-row="c2"]')!.click());
    await vi.waitFor(() => expect(host.querySelector("#subagent-heading")!.textContent).toContain("Count the lines"));
    expect(host.querySelector('[data-testid="task-started"]')).toBeNull();
  });

  it("a group's folded commands say whose they are, on the fold and on each command once opened, to a screen reader too", () => {
    const sh = (taskId: string, at: number): WebTask => ({ sessionId: "g1", taskId, taskType: "local_bash", description: `echo ${taskId}`, ambient: false, background: true, startedAt: at, state: "completed", endedAt: at + 1 });
    const all = [...sessions, { id: "g1", kind: "group" as const, title: "Book club", channel: "telegram", readOnly: true, live: true }];
    act(() => root.render(<TasksPanel tasks={[sh("x1", 1), sh("x2", 2), { ...sh("y1", 3), sessionId: "web-1" }, { ...sh("y2", 4), sessionId: "web-1" }]} sessions={all as never} />));
    const folds = [...host.querySelectorAll<HTMLElement>('[data-testid="subsessions-done"] button[aria-expanded]')];
    // The owner's own fold names nobody; the group's ends with the group's name, in the button's own text.
    expect(folds.map((fold) => fold.querySelector("[data-row-group]")?.textContent ?? null).sort()).toEqual(["Book club", null]);
    const theirs = folds.find((fold) => fold.querySelector("[data-row-group]"))!;
    expect(theirs.textContent).toBe("2 shell commands done Book club");
    expect(theirs.querySelector("[aria-hidden=true] ~ [data-row-group]")).not.toBeNull();
    expect(theirs.querySelector("[data-row-group]")!.closest("[aria-hidden]")).toBeNull();
    act(() => theirs.click());
    expect(["x1", "x2"].map((id) => host.querySelector(`[data-task-row="${id}"] [data-row-group]`)?.textContent)).toEqual(["Book club", "Book club"]);
    expect(host.querySelector('[data-task-row="x1"]')!.closest("li")!.style.marginLeft).toBe("");
  });

  it("a task in a state this page does not know stays in sight, under Working, said as the daemon named it", () => {
    const odd = task({ id: "s9", title: "From a newer daemon", status: "paused" as never, working: false, lastActivityAt: 5, createdAt: 5 });
    expect(railSubsessionSplit([odd, done], Date.now())).toMatchObject({ asking: [], working: [odd], done: [done], earlier: [] });
    expect(activeSubsessions([odd])).toBe(0);
    act(() => root.render(<TasksPanel tasks={[]} sessions={[]} subsessions={{ tasks: [odd, done], revision: 1 }} />));
    const row = host.querySelector<HTMLElement>('[data-testid="subsessions-working"] [data-subsession-row="s9"]')!;
    expect(row.querySelector("[data-row-state]")!.textContent).toBe("paused");
    expect(row.querySelector("[data-status-mark]")!.getAttribute("data-status-mark")).toBe("waiting");
    expect(host.querySelector('[data-testid="subsessions-earlier"]')).toBeNull();
  });

  it("the Tasks button counts those that ask first, else what is running", () => {
    expect(askingSubsessions([works, asks, done, waits])).toBe(2);
    expect(tasksBadge({ asking: 2, running: 5 })).toEqual({ count: 2, kind: "asking" });
    expect(tasksBadge({ asking: 0, running: 5 })).toEqual({ count: 5, kind: "running" });
    expect(tasksBadge({ asking: 0, running: 0 })).toBeUndefined();
    expect(i18n.t("header.tasksAskingRunning", { count: 1, running: 5 })).toBe("Tasks, 1 needs you, 5 running");
    expect(i18n.t("header.tasksAsking", { count: 2 })).toBe("Tasks, 2 need you");
  });
});

describe("the list's waiting tasks", () => {
  const base = taskRecord({ id: "s4", sessionKey: "task:s4", parentKey: "dm:o", title: "t", brief: "b", status: "waiting", waitingOn: "owner" });

  it("the daemon sends a task waiting on its question as plain waiting: no waitingOn, no ask; a pause keeps waitingOn", () => {
    const view = (over: Partial<SubsessionRecord>) => subsessionView({ ...base, ...over }, "dm:o", 1, false)!;
    const asked = view({ waitingReason: "asked the main session: Decode in the…", askViaMain: { at: 1, text: "Decode in the background?", note: "n1" } });
    expect(asked.status).toBe("waiting");
    expect(asked).not.toHaveProperty("waitingOn");
    expect(asked).not.toHaveProperty("ask");
    expect(view({ waitingReason: "the weekly quota window is at 92%" })).toMatchObject({ waitingOn: "owner" });
    expect(view({ waitingReason: "the weekly quota window is at 92%" }).ask).toBeUndefined();
    expect(view({ waitingOn: "external", waitingReason: "its background work" })).toMatchObject({ waitingOn: "external" });
  });
});
