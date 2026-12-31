// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebBootstrap } from "../web/src/api.js";
import { TasksPanel } from "../web/src/tasks-panel.js";
import { RowCard } from "../web/src/row-card.js";
import { PlaceTitlesContext, activeSubsessions, railSubsessionSplit, rowPlace, subsessionPlace } from "../web/src/subsessions.js";
import { SpacesSection } from "../web/src/spaces.js";
import { createWebStore } from "../web/src/use-web.js";
import { TooltipProvider } from "../web/src/components/ui/tooltip.js";
import { i18n } from "../web/src/i18n/index.js";
import type { WebSession, WebSubsession } from "../src/web/protocol.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// A project's tasks in the web UI: named by their project wherever they are
// listed, the owner's own work all the same, in the rail's one list.
let host: HTMLElement;
let root: Root;
beforeEach(async () => { await i18n.changeLanguage("en"); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { act(() => root.unmount()); host.remove(); document.body.innerHTML = ""; vi.unstubAllGlobals(); await i18n.changeLanguage("en"); });

const LAUNCH = { kind: "project" as const, sessionId: "p1", title: "Launch" };
const GARDEN = { kind: "project" as const, sessionId: "p2", title: "Garden" };
const task = (over: Partial<WebSubsession> = {}): WebSubsession => ({ id: "s1", title: "Draft the page", status: "active", working: true,
  createdAt: 1, lastActivityAt: Date.now() - 5_000, activeMs: 0, revision: 1, writable: true, ...over });
const tasks = [
  task({ id: "s1", title: "Mine" }),
  task({ id: "s2", title: "Draft the page", parent: LAUNCH }),
  task({ id: "s3", title: "Plant", parent: GARDEN }),
  task({ id: "s4", title: "Garden asks", parent: GARDEN, status: "finished", working: false, ownerAction: "Water it", reportSeq: 1 }),
  task({ id: "s5", title: "A group's", group: { sessionId: "g", title: "Book club" } }),
];
const ids = (list: WebSubsession[]) => list.map((t) => t.id);
const click = (el: Element) => act(async () => { el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });

describe("the rail's split", () => {
  it("is one list whoever's the task: the main conversation's, a project's, a group's", () => {
    const split = railSubsessionSplit(tasks, Date.now());
    expect(ids(split.working)).toEqual(["s1", "s2", "s3", "s5"]);
    expect(ids(split.asking)).toEqual(["s4"]);
    expect(split.done).toEqual([]);
    expect(split.earlier).toEqual([]);
    // The topbar's count is the list's: a project's and a group's too.
    expect(activeSubsessions(tasks)).toBe(4);
  });

  it("is by state: open ones, the oldest first, and those ended today, the latest first, whoever's they are", () => {
    const now = Date.now();
    const split = railSubsessionSplit([
      task({ id: "s1", status: "finished", working: false, endedAt: now - 2_000 }),
      task({ id: "s2", createdAt: 5 }),
      task({ id: "s3", parent: LAUNCH, status: "finished", working: false, endedAt: now - 1_000 }),
      task({ id: "s4", parent: LAUNCH, createdAt: 3 }),
      task({ id: "s5", group: { sessionId: "g" }, createdAt: 4 }),
    ], now);
    expect(ids(split.working)).toEqual(["s4", "s5", "s2"]);
    expect(ids(split.done)).toEqual(["s3", "s1"]);
  });

  it("names where a task belongs: its project, its group, or nothing for the main conversation's", () => {
    expect(subsessionPlace(tasks[0]!)).toBeUndefined();
    expect(subsessionPlace(tasks[1]!)).toEqual({ name: "Launch", label: "In Launch" });
    expect(subsessionPlace(task({ parent: { kind: "project", sessionId: "p9" } }))).toEqual({ name: "Project", label: "In Project" });
    expect(subsessionPlace(tasks[4]!)).toEqual({ name: "Book club", label: "In Book club" });
  });

  it("a row names its project as the sidebar does now, and never by a placeholder", () => {
    const none = new Map<string, string>();
    expect(rowPlace(tasks[0]!, none)).toBeUndefined();
    expect(rowPlace(tasks[1]!, none)).toBe("Launch");
    expect(rowPlace(tasks[1]!, new Map([["p1", "Launch day"]]))).toBe("Launch day");
    expect(rowPlace(task({ parent: { kind: "project", sessionId: "p9" } }), none)).toBeUndefined();
    expect(rowPlace(tasks[4]!, none)).toBe("Book club");
  });

  it("a group with no name known is named in the page's language, whatever the conversations' list calls it", async () => {
    const unnamed = task({ group: { sessionId: "g" } });
    // The list of conversations has the group under a name the server gave it, in English.
    const listed = new Map([["g", "Group conversation"]]);
    expect(rowPlace(unnamed, listed)).toBe("Group conversation");
    await i18n.changeLanguage("zh-Hans");
    expect(rowPlace(unnamed, listed)).toBe(i18n.t("tasks:subsession.groupUntitled"));
    expect(rowPlace(unnamed, listed)).not.toBe("Group conversation");
    act(() => root.render(<TasksPanel tasks={[]} sessions={[{ id: "g", kind: "group", title: "Group conversation" }] as unknown as WebSession[]} subsessions={{ tasks: [unnamed], revision: 1 }} />));
    expect(host.querySelector("[data-row-group]")!.textContent).toBe(i18n.t("tasks:subsession.groupUntitled"));
    expect(host.textContent).not.toContain("Group conversation");
  });
});

describe("the Tasks rail", () => {
  const space = (title: string) => [{ id: "p1", kind: "space", title, project: true }] as unknown as WebSession[];
  const rowsIn = (testId: string) => [...host.querySelectorAll(`[data-testid=${testId}] [data-subsession-row]`)].map((el) => (el as HTMLElement).dataset.subsessionRow);
  const place = (id: string) => host.querySelector(`[data-subsession-row=${id}] [data-row-group]`)?.textContent;
  const list = () => host.querySelector<HTMLElement>("[role=region], section")!.textContent;

  it("is one list, the same whichever conversation is open; a row ends with its project's or its group's name, the main conversation's with nothing, and none says its id", () => {
    act(() => root.render(<TasksPanel tasks={[]} sessions={space("Launch")} subsessions={{ tasks, revision: 1 }} />));
    expect(rowsIn("subsessions-asking")).toEqual(["s4"]);
    expect(rowsIn("subsessions-working")).toEqual(["s1", "s2", "s3", "s5"]);
    expect([...host.querySelectorAll("[data-rail-group]")].map((el) => el.textContent)).toEqual(["Needs you", "Working"]);
    // Nothing folds by whose it is.
    expect(host.querySelectorAll("[data-rail-fold]")).toHaveLength(0);
    expect(place("s1")).toBeUndefined();
    expect(place("s2")).toBe("Launch");
    expect(place("s3")).toBe("Garden");
    expect(place("s4")).toBe("Garden");
    expect(place("s5")).toBe("Book club");
    // The name ends the small line, where the id was.
    const name = host.querySelector("[data-subsession-row=s2] [data-row-group]")!;
    expect(name.parentElement!.lastElementChild).toBe(name);
    for (const row of host.querySelectorAll<HTMLElement>("[data-subsession-row] > button")) {
      expect(row.textContent).not.toMatch(/\bs\d\b/);
      expect(row.getAttribute("aria-label")).toBeNull();
    }
    const before = list();
    // Renamed in the sidebar: the row says the new name without the list being read again.
    act(() => root.render(<TasksPanel tasks={[]} sessions={space("Launch day")} subsessions={{ tasks, revision: 1 }} />));
    expect(place("s2")).toBe("Launch day");
    expect(list()!.replace("Launch day", "Launch")).toBe(before);
    // The row's card and the opened task say the new name too.
    expect(subsessionPlace(tasks[1]!, new Map([["p1", "Launch day"]]))).toEqual({ name: "Launch day", label: "In Launch day" });
    act(() => root.render(<PlaceTitlesContext.Provider value={new Map([["p1", "Launch day"]])}><RowCard task={tasks[1]!} tone="" /></PlaceTitlesContext.Provider>));
    expect(host.querySelector("[data-card-facts]")!.textContent).toContain("In Launch day");
    act(() => root.render(<RowCard task={tasks[1]!} tone="" />));
    expect(host.querySelector("[data-card-facts]")!.textContent).toContain("In Launch");
  });
});

describe("deleting a project that still has tasks", () => {
  it("says how many hold it, and what to do about them", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      asked.push(`${init.method ?? "GET"} ${String(url).replace(/^.*\/api\/v1/, "")}`);
      return new Response(JSON.stringify({ error: "space_has_tasks", open: "2", needsOwner: "1" }), { status: 409, headers: { "content-type": "application/json" } });
    });
    const store = createWebStore();
    const bootstrap = { csrfToken: "t", epoch: "e", ownerId: "owner" } as unknown as WebBootstrap;
    store.setState((old) => ({ ...old, connection: "live", bootstrap }));
    store.refreshBootstrap = async () => bootstrap;
    const space = { id: "p1", kind: "space", title: "Launch", project: true } as unknown as WebSession;
    await act(async () => { root.render(createElement(TooltipProvider, null, createElement(SpacesSection, { store, sessions: [space, { id: "c2", kind: "space", title: "Notes" } as unknown as WebSession], current: undefined, pill: "p", onOpen: () => undefined }))); });
    // In the sidebar its row looks like any space's; its name says it is a project to a screen reader.
    const icons = [...host.querySelectorAll("[data-press=row]")].map((el) => el.querySelectorAll("svg").length);
    expect(icons[0]).toBe(icons[1]);
    expect([...host.querySelectorAll("[data-press=row]")].map((el) => el.getAttribute("aria-label"))).toEqual(["Launch, project", null]);
    const more = host.querySelector<HTMLElement>("button[aria-label='Actions for Launch']") ?? host.querySelector<HTMLElement>("button[aria-haspopup=menu]")!;
    await act(async () => {
      more.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }));
      more.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }));
    });
    const item = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((el) => el.textContent?.includes("Delete"))!;
    await click(item);
    const confirm = [...document.querySelectorAll<HTMLElement>("[role=alertdialog] button")].find((el) => el.textContent === "Delete")!;
    await click(confirm);
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(asked.filter((line) => !line.startsWith("GET "))).toEqual(["DELETE /spaces/p1"]);
    expect(document.querySelector("[role=alertdialog] [role=alert]")!.textContent).toBe("It still has 3 sub-sessions that are open or need you. Cancel them, ask Tomo in your main chat to move them there, or do what they ask and mark them done, then delete.");
    // Still open: nothing was deleted.
    expect(document.querySelector("[role=alertdialog]")).not.toBeNull();
    // Asking again would only be refused again, until the tasks change.
    const again = () => [...document.querySelectorAll<HTMLButtonElement>("[role=alertdialog] button")].find((el) => el.textContent === "Delete")!;
    expect(again().disabled).toBe(true);
    act(() => store.setState((old) => ({ ...old, subsessionRevision: old.subsessionRevision + 1 })));
    expect(again().disabled).toBe(false);
  });
});
