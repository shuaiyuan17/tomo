// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SubsessionCard, TasksPanel } from "../web/src/tasks-panel.js";
import { askingSubsessions, railSubsessionGroups, subsessionAsk } from "../web/src/subsessions.js";
import { tasksBadge } from "../web/src/app-header.js";
import { i18n } from "../web/src/i18n/index.js";
import { subsessionView } from "../src/web/subsessions-view.js";
import type { WebSubsession, WebTask } from "../src/web/protocol.js";
import type { SubsessionRecord } from "../src/agent/subsessions/types.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// A sub-session's row in the Tasks rail: two lines, and one that asks the owner something leads the rail with what it asks.
let host: HTMLElement;
let root: Root;
beforeEach(async () => { await i18n.changeLanguage("en"); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { act(() => root.unmount()); host.remove(); await i18n.changeLanguage("en"); });

const task = (over: Partial<WebSubsession> = {}): WebSubsession => ({ id: "s7", title: "Retry offline pack downloads", status: "active", working: true,
  model: "claude-opus-5-5", createdAt: 1, lastActivityAt: Date.now() - 5_000, activeMs: 0, revision: 1, writable: true, ...over });
const row = (over: Partial<WebSubsession> = {}) => {
  act(() => root.render(<ul><SubsessionCard task={task(over)} onOpen={() => {}} /></ul>));
  const item = host.querySelector<HTMLElement>("[data-subsession-row]")!;
  const one = (selector: string) => item.querySelector<HTMLElement>(selector);
  return { item, one, button: one("button")! };
};
/** The text a sighted reader sees: without what is only for a screen reader. */
const drawn = (el: HTMLElement) => { const copy = el.cloneNode(true) as HTMLElement; for (const hidden of copy.querySelectorAll(".sr-only")) hidden.remove(); return copy.textContent ?? ""; };
/** What a screen reader has of it: without what is hidden from it, the white space as one space. */
const heard = (el: HTMLElement) => { const copy = el.cloneNode(true) as HTMLElement; for (const hidden of copy.querySelectorAll("[aria-hidden=true]")) hidden.remove(); return (copy.textContent ?? "").replace(/\s+/g, " ").trim(); };

describe("a sub-session's row", () => {
  it("is its title on a line of its own, then one small line: its id and the step it is on, the time at the end", () => {
    const { one } = row({ step: "Run the whole suite, wait for CI" });
    const title = one("[data-row-title]")!;
    const time = one("[data-row-last-active]")!;
    const meta = one("[data-row-meta]")!;
    expect(title.textContent).toBe("Retry offline pack downloads");
    // The time is no longer beside the title: it ends the small line.
    expect(time.parentElement).not.toBe(title.parentElement);
    expect(time.parentElement).toBe(meta.parentElement);
    expect(time.previousElementSibling).toBe(meta);
    expect(drawn(meta)).toBe("s7 · Run the whole suite, wait for CI");
    expect(heard(meta)).toBe("s7 Working Run the whole suite, wait for CI");
    // One line, cut where it does not fit; the time beside it is never cut.
    expect(meta.className).toContain("truncate");
    expect(time.className).toContain("shrink-0");
  });

  it("says a state in words unless the mark and the step already do, and always to a screen reader", () => {
    const working = row({ step: "Run the whole suite" });
    expect(working.one("[data-row-state]")!.className).toContain("sr-only");
    expect(working.one("[data-row-state]")!.textContent).toContain("Working");
    // No step to show: the state is what the line says.
    expect(drawn(row().one("[data-row-meta]")!)).toBe("s7 · Working");
    expect(drawn(row({ status: "queued", working: false }).one("[data-row-meta]")!)).toBe("s7 · Queued");
    expect(drawn(row({ status: "waiting", waitingOn: "external", working: false, step: "Check back when the run ends" }).one("[data-row-meta]")!)).toBe("s7 · Waiting · Check back when the run ends");
    // An ended task shows no step.
    expect(drawn(row({ status: "finished", working: false, step: "Left over" }).one("[data-row-meta]")!)).toBe("s7 · Done");
  });

  it("leaves the model out of the list: it is in the row's hover text", () => {
    const { item, button } = row({ step: "Run the whole suite" });
    expect(item.textContent).not.toContain("Opus 5.5");
    expect(button.title).toBe("Retry offline pack downloads\n\nOpus 5.5\n\nOpen s7 to talk to it");
    // Where it runs is not the model: a cloud task keeps its cloud, an agent CLI task its agent's name.
    expect(row({ backend: "managed", spentUsd: 0.37 }).one("[data-row-meta] [data-cloud]")).not.toBeNull();
    const codex = row({ backend: "acp", agent: "Codex", model: "gpt-6-luna" });
    expect(drawn(codex.one("[data-row-meta]")!)).toContain("Codex");
    expect(codex.item.textContent).not.toContain("gpt-6-luna");
    expect(codex.button.title).toContain("Codex gpt-6-luna");
  });

  it("turns around when it asks the owner something: what it asks is the body, its id and title the small line above", () => {
    const ask = "PR #412 is green: look at the screenshots, then merge it";
    const { item, one } = row({ status: "finished", working: false, ownerAction: ask, reportSeq: 1 });
    expect(item.dataset.asks).toBe("true");
    const body = one("[data-row-detail]")!;
    expect(drawn(body)).toBe(ask);
    // At the title's size, three lines at most; the state is said to a screen reader before it.
    expect(body.className).toContain("text-[13px]");
    expect(body.className).toContain("line-clamp-3");
    expect(body.className).toContain("text-foreground");
    expect(drawn(body)).toBe(ask);
    // To a screen reader: the state, then what it asks, said once, as one sentence of the catalog.
    expect(heard(body)).toBe(`Needs you: ${ask}`);
    const small = one("[data-row-title]")!;
    expect(small.textContent).toBe("s7 · Retry offline pack downloads");
    // The dot between the parts is decoration; a screen reader has a space there, not the two run together.
    expect(heard(small)).toBe("s7 Retry offline pack downloads");
    expect(small.className).toContain("truncate");
    expect(small.parentElement!.className).toContain("text-[11px]");
    expect(small.nextElementSibling).toBe(one("[data-row-last-active]"));
    // No button of its own in the row: only the row itself, which opens it.
    expect(item.querySelectorAll("button")).toHaveLength(1);
  });

  it("shows the question a task waits on, when the list carries it", () => {
    const waiting = { status: "waiting", waitingOn: "owner", working: false, step: "Compare the two decoders" } as const;
    expect(drawn(row({ ...waiting, ask: "Decode in the background, or prefetch only?" }).one("[data-row-detail]")!)).toBe("Decode in the background, or prefetch only?");
    // An older daemon sends no question: the row says its state.
    expect(row(waiting).one("[data-row-detail]")!.textContent).toBe("Waiting for you");
    expect(heard(row({ ...waiting, ask: "Which one?" }).one("[data-row-detail]")!)).toBe("Waiting for you: Which one?");
    expect(subsessionAsk(task({ ...waiting, ask: "Which one?" }))).toBe("Which one?");
    // Why a task waits on something else is not a question to the owner.
    expect(subsessionAsk(task({ status: "waiting", waitingOn: "external", working: false, ask: "stale" }))).toBeUndefined();
    expect(row({ status: "waiting", waitingOn: "external", working: false }).item.dataset.asks).toBeUndefined();
  });

  it("reads in Chinese too", async () => {
    await i18n.changeLanguage("zh-Hans");
    expect(drawn(row({ status: "queued", working: false }).one("[data-row-meta]")!)).toBe("s7 · 排队中");
    expect(row({ status: "finished", working: false, ownerAction: "合并 #3", reportSeq: 1 }).one("[data-row-detail]")!).toSatisfy((el: HTMLElement) => heard(el) === "等你处理：合并 #3" && drawn(el) === "合并 #3");
  });
});

describe("the rail's groups", () => {
  const asks = task({ id: "s2", title: "Ship 1.9", status: "finished", working: false, ownerAction: "Merge the release PR", reportSeq: 1 });
  const waits = task({ id: "s4", title: "Photo grid", status: "waiting", waitingOn: "owner", working: false, ask: "Decode in the background?" });
  const works = task({ id: "s1", title: "Rename the stems" });
  const done = task({ id: "s3", title: "Old spike", status: "finished", working: false });
  const own: WebTask = { sessionId: "web-1", taskId: "a1", taskType: "local_agent", subagentType: "Explore", description: "Audit the rename paths", ambient: false, background: true, startedAt: Date.now() - 5_000, state: "running" };
  const sessions = [{ id: "web-1", kind: "dm" as const, title: "owner", channel: "web", readOnly: false, live: true }];

  it("puts those that ask the owner something first, in a group of their own, before the conversation's own tasks", () => {
    expect(railSubsessionGroups([works, asks, done, waits])).toEqual({ asking: [asks, waits], rest: [works, done] });
    act(() => root.render(<TasksPanel tasks={[own]} sessions={sessions as never} subsessions={{ tasks: [works, asks, done, waits], revision: 1 }} />));
    const groups = [...host.querySelectorAll<HTMLElement>("[data-rail-group]")].map((el) => el.textContent);
    expect(groups[0]).toBe("Needs you");
    expect(groups).toContain("Sub-sessions");
    const asking = host.querySelector<HTMLElement>('[data-testid="subsessions-asking"]')!;
    expect([...asking.querySelectorAll<HTMLElement>("[data-subsession-row]")].map((el) => el.dataset.subsessionRow)).toEqual(["s2", "s4"]);
    // Each is listed once: not again under "Sub-sessions".
    const rest = host.querySelector<HTMLElement>('[data-testid="subsessions"]')!;
    expect([...rest.querySelectorAll<HTMLElement>("[data-subsession-row]")].map((el) => el.dataset.subsessionRow)).toEqual(["s1", "s3"]);
    // First in the rail: before every other row.
    const first = host.querySelector<HTMLElement>("[data-subsession-row], [data-task-row]")!;
    expect(first.dataset.subsessionRow).toBe("s2");
    // The group's label is in the warn colour, as the marks of its rows.
    expect(asking.querySelector("[data-rail-group]")!.className).toContain("text-warn");
  });

  it("shows no group for nobody: none that asks, or all of them", () => {
    act(() => root.render(<TasksPanel tasks={[]} sessions={[]} subsessions={{ tasks: [works], revision: 1 }} />));
    expect(host.querySelector('[data-testid="subsessions-asking"]')).toBeNull();
    // A rail of its own (the one above would keep its last row for the moment it takes to close up).
    act(() => root.render(<TasksPanel key="all" tasks={[]} sessions={[]} subsessions={{ tasks: [asks], revision: 1 }} />));
    expect(host.querySelector('[data-testid="subsessions"]')).toBeNull();
    expect([...host.querySelectorAll<HTMLElement>("[data-rail-group]")].map((el) => el.textContent)).toEqual(["Needs you"]);
  });

  it("a task that starts to ask, or is answered, is one row at once: nothing of it is left where it was", () => {
    const rows = (id: string) => [...host.querySelectorAll<HTMLElement>(`[data-subsession-row="${id}"]`)].map((el) => el.closest("[data-testid]")!.getAttribute("data-testid"));
    act(() => root.render(<TasksPanel tasks={[]} sessions={[]} subsessions={{ tasks: [works, done], revision: 1 }} />));
    expect(rows("s1")).toEqual(["subsessions"]);
    act(() => root.render(<TasksPanel tasks={[]} sessions={[]} subsessions={{ tasks: [{ ...works, status: "waiting", waitingOn: "owner", working: false }, done], revision: 2 }} />));
    expect(rows("s1")).toEqual(["subsessions-asking"]);
    act(() => root.render(<TasksPanel tasks={[]} sessions={[]} subsessions={{ tasks: [works, done], revision: 3 }} />));
    expect(rows("s1")).toEqual(["subsessions"]);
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

describe("the list's question", () => {
  const base = { id: "s4", sessionKey: "task:s4", parentKey: "dm:o", title: "t", brief: "b", status: "waiting", waitingOn: "owner", createdAt: 1, lastActivityAt: 1, activeMs: 0,
    conversationSeq: 0, transitions: [], pendingInput: [] } as unknown as SubsessionRecord;

  it("the daemon sends what a task waiting on the owner asked, on one line and clipped; not why another waits", () => {
    const view = (over: object) => subsessionView({ ...base, ...over } as SubsessionRecord, "dm:o", 1, false)!;
    // The question itself, not the wait's reason, which only names it in the harness's words.
    const asked = { waitingReason: "asked the owner (through the main session): Decode in the…", askViaMain: { at: 1, text: "Decode in the background?\n\n- A: yes\n- B: prefetch only", note: "n1" } };
    expect(view(asked).ask).toBe("Decode in the background? - A: yes - B: prefetch only");
    expect(view({ askViaMain: { at: 1, text: "x".repeat(400) } }).ask).toBe(`${"x".repeat(300)}…`);
    // Paused instead of asking: why.
    // Paused, it asked nothing: why it waits is the harness's wording, not something to put to the owner as the task's.
    expect(view({ waitingReason: "the weekly quota window is at 92%" }).ask).toBeUndefined();
    expect(view({}).ask).toBeUndefined();
    expect(view({ waitingOn: "external", waitingReason: "its background work" }).ask).toBeUndefined();
    expect(view({ status: "active", waitingOn: undefined, waitingReason: "stale" }).ask).toBeUndefined();
  });
});
