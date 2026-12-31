// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TasksPanel } from "../web/src/tasks-panel.js";
import { railTaskRows, buildTaskView, runningCount } from "../web/src/tasks.js";
import { i18n } from "../web/src/i18n/index.js";
import type { WebSession, WebSubsession, WebTask } from "../src/web/protocol.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// What the Tasks rail does as a row goes away: where the keyboard goes, and that nothing is drawn or counted twice.
let host: HTMLElement;
let root: Root;
beforeEach(async () => {
  await i18n.changeLanguage("en");
  vi.stubGlobal("fetch", async () => new Response("{}", { status: 404, headers: { "content-type": "application/json" } }));
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { act(() => root.unmount()); document.body.innerHTML = ""; vi.useRealTimers(); vi.unstubAllGlobals(); await i18n.changeLanguage("en"); });

const sessions = [{ id: "web-1", kind: "dm", title: "owner", channel: "web", readOnly: false, live: true }] as unknown as WebSession[];
const agentTask = (taskId: string, over: Partial<WebTask> = {}): WebTask => ({ sessionId: "web-1", taskId, taskType: "local_agent", description: `Agent ${taskId}`, ambient: false, background: true, startedAt: Date.now() - 5_000, state: "running", ...over });
const command = (taskId: string, over: Partial<WebTask> = {}) => agentTask(taskId, { taskType: "local_bash", description: `echo ${taskId}`, ...over });
const over = { state: "completed" as const, endedAt: Date.now() };
const sub = (id: string, more: Partial<WebSubsession> = {}): WebSubsession => ({ id, title: `Task ${id}`, status: "active", working: true, createdAt: 1, lastActivityAt: Date.now() - 5_000, activeMs: 0, revision: 1, writable: true, ...more });

const draw = (tasks: WebTask[], subs: WebSubsession[] = []) => act(async () => root.render(<TasksPanel tasks={tasks} sessions={sessions} subsessions={{ tasks: subs, revision: 1 }} />));
const taskRow = (id: string) => host.querySelector<HTMLElement>(`[data-task-row="${id}"]`);
const subRow = (id: string) => host.querySelector<HTMLElement>(`[data-subsession-row="${id}"] > button`);
const list = () => host.querySelector<HTMLElement>('[aria-label="Task list"]');
const fold = () => host.querySelector<HTMLElement>('[data-testid="subsessions-done"] button[data-rail-fold]');
const backButton = () => [...host.querySelectorAll<HTMLElement>("button")].find((button) => button.getAttribute("aria-label") === "Back to tasks" && !button.closest(".hidden"));
/** Opens a row as the keyboard does, and waits for its view (a lazy chunk). */
const open = async (row: HTMLElement) => {
  row.focus();
  await act(async () => row.click());
  await vi.waitFor(async () => { await act(async () => {}); expect(backButton()).toBeDefined(); });
};
const back = () => act(async () => { backButton()!.focus(); backButton()!.click(); });

describe("Back to the list", () => {
  it("puts the keyboard on the row that was opened: a sub-session's, a subagent's, one in an open fold", async () => {
    const commands = [command("x1", over), command("x2", over)];
    await draw([agentTask("a1"), ...commands], [sub("s1"), sub("s2")]);
    await open(subRow("s2")!);
    await back();
    expect(document.activeElement).toBe(subRow("s2"));
    await open(taskRow("a1")!);
    await back();
    expect(document.activeElement).toBe(taskRow("a1"));
    await act(async () => fold()!.click());
    await open(taskRow("x2")!);
    await back();
    expect(document.activeElement).toBe(taskRow("x2"));
  });

  it("puts it on the list when that row is gone, on the fold when the row went into one", async () => {
    await draw([command("x1", over), command("x2"), agentTask("a1")], [sub("s1"), sub("s2")]);
    await open(subRow("s2")!);
    await draw([command("x1", over), command("x2"), agentTask("a1")], [sub("s1")]);
    await back();
    expect(list()).not.toBeNull();
    expect(document.activeElement).toBe(list());
    await open(taskRow("x2")!);
    await draw([command("x1", over), command("x2", over), agentTask("a1")], [sub("s1")]);
    await back();
    expect(document.activeElement).toBe(fold());
  });

  it("from a sub-session's own task leads to that task's row in the sub-session's view", async () => {
    await draw([agentTask("o1", { sessionId: "sub-1", subsessionId: "s1" })], [sub("s1")]);
    await open(subRow("s1")!);
    await act(async () => host.querySelector<HTMLElement>('[data-testid="subsession-work"] button[aria-expanded="false"]')!.click());
    await act(async () => { taskRow("o1")!.focus(); taskRow("o1")!.click(); });
    await vi.waitFor(async () => { await act(async () => {}); expect(host.querySelector("#subagent-heading")).not.toBeNull(); });
    await back();
    expect(host.querySelector("#subagent-heading")).toBeNull();
    expect(document.activeElement).toBe(taskRow("o1"));
  });

  it("from a sub-session's own task that is no longer a row of that view leads to the view's own Back: its line is gone, or it went into a fold", async () => {
    const own = (id: string, more: Partial<WebTask> = {}) => command(id, { sessionId: "sub-1", subsessionId: "s1", ...more });
    for (const after of [[], [own("o1", over), own("o2", over), own("o3")]]) {
      await draw([own("o1", over), own("o2"), own("o3")], [sub("s1")]);
      await open(subRow("s1")!);
      await act(async () => host.querySelector<HTMLElement>('[data-testid="subsession-work"] button[aria-expanded="false"]')!.click());
      await act(async () => { taskRow("o2")!.focus(); taskRow("o2")!.click(); });
      await vi.waitFor(async () => { await act(async () => {}); expect(host.querySelector("#subagent-heading")).not.toBeNull(); });
      await draw(after, [sub("s1")]);
      await back();
      expect(host.querySelector("#subagent-heading")).toBeNull();
      expect(backButton()!.closest("[data-subsession]")).not.toBeNull();
      expect(document.activeElement).toBe(backButton());
      await act(async () => root.render(null));
    }
  });

  it("from a task of an earlier day, opened from a card, leads to the closed \"N earlier\"", async () => {
    const old = sub("s1", { status: "finished", working: false, lastActivityAt: 1, endedAt: 1 });
    const page = (openedSub?: string) => act(async () => root.render(<TasksPanel tasks={[]} sessions={sessions} subsessions={{ tasks: [old, sub("s2")], revision: 1 }} openedSub={openedSub} onOpenSub={(id) => void page(id)} />));
    await page("s1");
    await back();
    expect(subRow("s1")).toBeNull();
    expect(document.activeElement).toBe(host.querySelector('[data-testid="subsessions-earlier"]'));
  });

  it("leaves a keyboard that is somewhere else where it is", async () => {
    const elsewhere = document.createElement("input");
    document.body.append(elsewhere);
    await draw([], [sub("s1")]);
    await open(subRow("s1")!);
    elsewhere.focus();
    await act(async () => backButton()!.click());
    expect(subRow("s1")).not.toBeNull();
    expect(document.activeElement).toBe(elsewhere);
  });
});

describe("a command that joins the fold", () => {
  it("gives the keyboard to the fold: the one that just ended, and the one that had ended before", async () => {
    for (const id of ["x2", "x1"]) {
      await draw([command("x1", over), command("x2")]);
      taskRow(id)!.focus();
      await draw([command("x1", over), command("x2", over)]);
      expect(fold()!.textContent).toContain("2 shell commands done");
      expect(document.activeElement).toBe(fold());
      await act(async () => root.render(null));
    }
  });

  it("takes no keyboard that is not on it", async () => {
    await draw([command("x1", over), command("x2"), agentTask("a1")]);
    taskRow("a1")!.focus();
    await draw([command("x1", over), command("x2", over), agentTask("a1")]);
    expect(document.activeElement).toBe(taskRow("a1"));
    act(() => taskRow("a1")!.blur());
    await draw([command("x1", over), command("x2", over), command("x3", over), agentTask("a1")]);
    expect(document.activeElement).toBe(document.body);
  });
});

it("at midnight the keyboard on a task that folds into a closed \"N earlier\" goes to that fold", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 4, 5, 23, 59) });
  const at = new Date(2026, 4, 5, 20).getTime();
  await draw([], [sub("s1", { status: "finished", working: false, lastActivityAt: at, endedAt: at })]);
  subRow("s1")!.focus();
  vi.setSystemTime(new Date(2026, 4, 6, 0, 1));
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(document.activeElement).toBe(host.querySelector('[data-testid="subsessions-earlier"]'));
});

it("at midnight a task that folds into an open \"N earlier\" is one row, with the keyboard that was on it", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 4, 5, 23, 59) });
  const ended = (id: string, at: Date) => sub(id, { status: "finished", working: false, lastActivityAt: at.getTime(), endedAt: at.getTime() });
  await draw([], [ended("s1", new Date(2026, 4, 5, 20)), ended("s0", new Date(2026, 4, 4, 20))]);
  await act(async () => host.querySelector<HTMLElement>('[data-testid="subsessions-earlier"]')!.click());
  subRow("s1")!.focus();
  vi.setSystemTime(new Date(2026, 4, 6, 0, 1));
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(host.querySelector('[data-testid="subsessions-earlier"]')!.textContent).toBe("2 earlier");
  expect([...host.querySelectorAll<HTMLElement>("[data-subsession-row]")].map((el) => el.dataset.subsessionRow)).toEqual(["s1", "s0"]);
  expect(document.activeElement).toBe(subRow("s1"));
});

it("an opened subagent that has left the board still lists what it started", async () => {
  const child = agentTask("c1", { parentTaskId: "a1" });
  const started = () => [...host.querySelectorAll<HTMLElement>('[data-testid="task-started"] [data-task-row]')].map((el) => el.dataset.taskRow);
  await draw([agentTask("a1", over), child, agentTask("b1")]);
  await open(taskRow("a1")!);
  await vi.waitFor(() => expect(started()).toEqual(["c1"]));
  await draw([child, agentTask("b1")]);
  expect(host.querySelector("#subagent-heading")!.textContent).toContain("Agent a1");
  expect(started()).toEqual(["c1"]);
});

describe("the topbar's number", () => {
  const tasks = [agentTask("w", { ambient: true }), agentTask("c1", { parentTaskId: "w" }), agentTask("c2", { parentTaskId: "w" }), agentTask("c3", { parentTaskId: "w" }), agentTask("w2", { ambient: true }), agentTask("a1")];

  it("is the rows at work in the list, with watchers shown and without", () => {
    for (const watchers of [false, true]) expect(runningCount(tasks, watchers)).toBe(railTaskRows(buildTaskView(tasks, sessions, watchers).groups).working.length);
    expect([runningCount(tasks, false), runningCount(tasks, true)]).toEqual([4, 3]);
  });

  it("follows the rail's switch, and is back without watchers once the rail closes", async () => {
    let number = 0;
    let setRail: (open: boolean) => void = () => {};
    function Page() {
      const [watchers, setWatchers] = useState(false);
      const [rail, set] = useState(true);
      setRail = set;
      number = runningCount(tasks, watchers);
      return rail ? <TasksPanel tasks={tasks} sessions={sessions} onShowAmbient={setWatchers} /> : null;
    }
    const rows = () => host.querySelectorAll('[data-testid="subsessions-working"] li:not(.motion-exit)').length;
    await act(async () => root.render(<Page />));
    expect([number, rows()]).toEqual([4, 4]);
    await act(async () => host.querySelector<HTMLElement>("[role=switch]")!.click());
    expect([number, rows()]).toEqual([3, 3]);
    expect(taskRow("w")).not.toBeNull();
    await act(async () => setRail(false));
    expect(number).toBe(4);
  });
});

describe("a group's heading", () => {
  beforeEach(() => localStorage.clear());
  const heading = (id: string) => host.querySelector<HTMLElement>(`[data-rail-toggle="${id}"]`);
  const toggle = (id: string) => act(async () => heading(id)!.click());
  const asks = (id: string) => sub(id, { status: "waiting", waitingOn: "owner", working: false });
  const ended = (id: string) => sub(id, { status: "finished", working: false, endedAt: Date.now() });
  /** A box that is closing is still drawn, but out of reach. */
  const inReach = (el: HTMLElement | null) => !!el && !el.closest("[inert]");
  const counted = (id: string) => heading(id)!.querySelector("[data-rail-count]")?.textContent;

  it("opens and closes what is under it; closed, it says how many are in it, those in folds too", async () => {
    await draw([command("c1", over), command("c2", over)], [sub("s1"), ended("s2"), sub("s3", { status: "finished", working: false, endedAt: 1, lastActivityAt: 1 })]);
    for (const id of ["working", "done"]) { expect(heading(id)!.getAttribute("aria-expanded")).toBe("true"); expect(counted(id)).toBeUndefined(); }
    await toggle("done");
    expect(heading("done")!.getAttribute("aria-expanded")).toBe("false");
    expect(counted("done")).toBe("4");
    expect(heading("done")!.textContent).toContain("4 items");
    await vi.waitFor(() => expect(inReach(subRow("s2"))).toBe(false));
    // The other group is as it was.
    expect(heading("working")!.getAttribute("aria-expanded")).toBe("true");
    expect(inReach(subRow("s1"))).toBe(true);
    await toggle("done");
    expect(inReach(subRow("s2"))).toBe(true);
  });

  it("stays closed in this browser, in a rail opened again", async () => {
    await draw([], [sub("s1"), ended("s2")]);
    await toggle("done");
    act(() => root.unmount()); root = createRoot(host);
    await draw([], [sub("s1"), ended("s2")]);
    expect(subRow("s2")).toBeNull();
    expect(subRow("s1")).not.toBeNull();
    expect(counted("done")).toBe("1");
  });

  it("closed over tasks that ask, keeps their mark and counts a new one, without opening", async () => {
    await draw([], [asks("s1"), sub("s2")]);
    await toggle("asking");
    await draw([], [asks("s1"), asks("s2")]);
    expect(heading("asking")!.getAttribute("aria-expanded")).toBe("false");
    expect(counted("asking")).toBe("2");
    expect(heading("asking")!.querySelector('[data-status-mark="needsYou"]')).not.toBeNull();
    expect(heading("asking")!.querySelector("[data-rail-count]")!.className).toContain("text-warn");
    // Nobody left to ask: its heading goes at once, not once rows nobody sees have closed up.
    await draw([], [sub("s1"), sub("s2")]);
    expect(heading("asking")).toBeNull();
    // The same where a row leaves the list for good (nothing draws it anywhere else).
    await toggle("working");
    await draw([], []);
    expect(heading("working")).toBeNull();
  });

  it("has the keyboard when the row it was on goes into a closed group", async () => {
    await draw([agentTask("a1")], [sub("s1"), sub("s2"), ended("s9")]);
    await toggle("done");
    subRow("s1")!.focus();
    await draw([agentTask("a1")], [ended("s1"), sub("s2"), ended("s9")]);
    expect(document.activeElement).toBe(heading("done"));
    // It closes up where it was: its new place shows nothing of it.
    expect(subRow("s1")!.closest(".motion-exit")).not.toBeNull();
    taskRow("a1")!.focus();
    await draw([agentTask("a1", over)], [ended("s1"), sub("s2"), ended("s9")]);
    expect(document.activeElement).toBe(heading("done"));
    expect(heading("done")!.getAttribute("aria-expanded")).toBe("false");
  });

  it("has the keyboard on Back from a task whose row it hides", async () => {
    localStorage.setItem("tomo-tasks-closed-done", "1");
    let openSub: (id: string | undefined) => void = () => {};
    function Page() {
      const [opened, setOpened] = useState<string | undefined>("s1");
      openSub = setOpened;
      return <TasksPanel tasks={[]} sessions={sessions} subsessions={{ tasks: [ended("s1")], revision: 1 }} openedSub={opened} onOpenSub={openSub} />;
    }
    await act(async () => root.render(<Page />));
    await vi.waitFor(() => expect(backButton()).toBeDefined());
    await back();
    expect(document.activeElement).toBe(heading("done"));
    expect(subRow("s1")).toBeNull();
  });
});
