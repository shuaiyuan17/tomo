// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebBootstrap } from "../web/src/api.js";
import { TasksPanel } from "../web/src/tasks-panel.js";
import { RowCard } from "../web/src/row-card.js";
import { activeSubsessions, railSubsessionSplit, subsessionPlace } from "../web/src/subsessions.js";
import { SpacesSection } from "../web/src/spaces.js";
import { createWebStore } from "../web/src/use-web.js";
import { TooltipProvider } from "../web/src/components/ui/tooltip.js";
import { i18n } from "../web/src/i18n/index.js";
import type { WebSession, WebSubsession } from "../src/web/protocol.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// A project's tasks in the web UI: named by their project wherever they are
// listed, the owner's own work all the same; with a project's conversation
// open the rail lists that project's, and folds the owner's others under it.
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
  it("counts a project's tasks as the owner's own, beside the main conversation's", () => {
    const split = railSubsessionSplit(tasks, Date.now());
    expect(ids(split.rest)).toEqual(["s1", "s2", "s3"]);
    expect(ids(split.asking)).toEqual(["s4"]);
    expect(split.elsewhere).toEqual([]);
    expect(ids(split.inGroups)).toEqual(["s5"]);
    // The topbar's count of the owner's work: a project's too, never a group's.
    expect(activeSubsessions(tasks)).toBe(3);
  });

  it("with a project open, lists that project's and folds the owner's others; what asks the owner stays in sight", () => {
    const split = railSubsessionSplit(tasks, Date.now(), "p1");
    expect(ids(split.rest)).toEqual(["s2"]);
    expect(ids(split.elsewhere)).toEqual(["s1", "s3"]);
    expect(ids(split.asking)).toEqual(["s4"]);
    expect(ids(split.inGroups)).toEqual(["s5"]);
  });

  it("names where a task belongs: its project, its group, or nothing for the main conversation's", () => {
    expect(subsessionPlace(tasks[0]!)).toBeUndefined();
    expect(subsessionPlace(tasks[1]!)).toEqual({ name: "Launch", label: "In Launch" });
    expect(subsessionPlace(task({ parent: { kind: "project", sessionId: "p9" } }))).toEqual({ name: "Project", label: "In Project" });
    expect(subsessionPlace(tasks[4]!)).toEqual({ name: "Book club", label: "In Book club" });
  });
});

describe("the Tasks rail", () => {
  const sessions = [{ id: "p1", kind: "space", title: "Launch", project: true }] as unknown as WebSession[];
  const rowsIn = (testId: string) => [...host.querySelectorAll(`[data-testid=${testId}] [data-subsession-row]`)].map((el) => (el as HTMLElement).dataset.subsessionRow);

  it("names a project's task by its project on its row and in its card", () => {
    act(() => root.render(<TasksPanel tasks={[]} sessions={sessions} subsessions={{ tasks, revision: 1 }} />));
    expect(rowsIn("subsessions")).toEqual(["s1", "s2", "s3"]);
    expect(host.querySelector("[data-testid=subsessions-elsewhere]")).toBeNull();
    const place = (id: string) => host.querySelector(`[data-subsession-row=${id}] [data-row-group]`)?.textContent;
    expect(place("s2")).toBe("Launch");
    expect(place("s4")).toBe("Garden");
    expect(place("s1")).toBeUndefined();
    expect(host.querySelector("[data-testid=subsessions] [data-rail-group]")!.textContent).toBe("Sub-sessions");
    act(() => root.render(<RowCard task={tasks[1]!} tone="" />));
    expect(host.querySelector("[data-card-facts]")!.textContent).toContain("In Launch");
  });

  it("with a project's conversation open, lists its tasks under its name and the others in a fold", async () => {
    act(() => root.render(<TasksPanel tasks={[]} sessions={sessions} subsessions={{ tasks, revision: 1 }} project="p1" />));
    expect(rowsIn("subsessions")).toEqual(["s2"]);
    expect(host.querySelector("[data-testid=subsessions] [data-rail-group]")!.textContent).toBe("Sub-sessions of Launch");
    // The heading names the project already; a row names only another place.
    expect(host.querySelector("[data-subsession-row=s2] [data-row-group]")).toBeNull();
    expect(host.querySelector("[data-subsession-row=s4] [data-row-group]")!.textContent).toBe("Garden");
    expect(rowsIn("subsessions-asking")).toEqual(["s4"]);
    const toggle = host.querySelector<HTMLElement>("[data-testid=subsessions-elsewhere-toggle]")!;
    expect(toggle.textContent).toBe("In other conversations · 2");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(rowsIn("subsessions-elsewhere")).toEqual(["s1", "s3"]);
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
    // Told apart from a space in the sidebar, for the eye and for a screen reader.
    expect(host.querySelector("[data-project-mark]")!.getAttribute("title")).toBe("Project");
    expect([...host.querySelectorAll("[data-press=row]")].map((el) => el.getAttribute("aria-label"))).toEqual(["Launch, project", null]);
    expect(host.querySelectorAll("[data-project-mark]").length).toBe(1);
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
