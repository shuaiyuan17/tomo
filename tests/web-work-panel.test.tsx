// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { conversationWork } from "../web/src/tasks.js";
import { WorkLine } from "../web/src/work-line.js";
import { WorkPanel } from "../web/src/work-panel.js";
import type { WebStore } from "../web/src/use-web.js";
import { i18n } from "../web/src/i18n/index.js";
import type { WebTask } from "../src/web/protocol.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The list a conversation's line opens: its rows, and what an opened one started.
let host: HTMLElement;
let root: Root;
beforeEach(async () => {
  await i18n.changeLanguage("en");
  vi.stubGlobal("fetch", async () => new Response("{}", { status: 404, headers: { "content-type": "application/json" } }));
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const task = (taskId: string, over: Partial<WebTask> = {}): WebTask => ({ sessionId: "web-1", taskId, taskType: "local_agent", description: `Agent ${taskId}`, ambient: false, background: true, startedAt: Date.now() - 5_000, state: "running", ...over });
const over = { state: "completed" as const, endedAt: Date.now() };
const draw = (tasks: WebTask[]) => {
  const store = { subscribe: () => () => {}, getState: () => ({ tasks, bootstrap: null }) } as unknown as WebStore;
  return act(async () => root.render(<WorkPanel store={store} work={conversationWork(tasks, "web-1")} onEmpty={() => {}} />));
};
const row = (id: string) => host.querySelector<HTMLElement>(`[data-task-row="${id}"]`)!;
const drawn = () => [...host.querySelectorAll<HTMLElement>("[data-task-row]")].map((el) => el.dataset.taskRow);
const started = () => [...host.querySelectorAll<HTMLElement>('[data-testid="task-started"] [data-task-row]')].map((el) => el.dataset.taskRow);

it("is one level: what a subagent started has no row; the subagent reads as working while any of it runs, and one of them failing shows nowhere in the list", async () => {
  const child = (state: WebTask["state"]) => task("c1", { taskType: "local_bash", description: "npm test", parentTaskId: "a1", state, ...(state === "running" ? {} : { endedAt: Date.now() }) });
  await draw([task("a1", over), child("running")]);
  expect(drawn()).toEqual(["a1"]);
  expect(row("a1").querySelector("[data-row-state]")!.textContent).toBe("Working");
  expect(host.querySelector('[data-testid="task-children-running"]')).not.toBeNull();
  await draw([task("a1", over), child("failed")]);
  expect(drawn()).toEqual(["a1"]);
  expect(row("a1").querySelector("[data-row-state]")!.textContent).toBe("Done");
  expect(host.textContent).not.toContain("Failed");
});

it("what a subagent started is in its own view, one level, each opened the same way", async () => {
  await draw([task("a1"), task("c1", { parentTaskId: "a1" }), task("c2", { parentTaskId: "c1" })]);
  await act(async () => row("a1").click());
  expect(started()).toEqual(["c1"]);
  expect(host.querySelector('[data-testid="task-started"]')!.getAttribute("aria-label")).toBe("Started by this task");
  await act(async () => row("c1").click());
  expect(started()).toEqual(["c2"]);
  expect(host.querySelector("#subagent-heading")!.textContent).toContain("Agent c1");
  // One that started nothing has no such part.
  await act(async () => row("c2").click());
  expect(host.querySelector("#subagent-heading")!.textContent).toContain("Agent c2");
  expect(host.querySelector('[data-testid="task-started"]')).toBeNull();
});

it("an opened subagent that has left the board still lists what it started", async () => {
  const child = task("c1", { parentTaskId: "a1" });
  await draw([task("a1", over), child]);
  await act(async () => row("a1").click());
  expect(started()).toEqual(["c1"]);
  await draw([child]);
  expect(host.querySelector("#subagent-heading")!.textContent).toContain("Agent a1");
  expect(started()).toEqual(["c1"]);
});

it("a line held open past the last one's end says how that one ended, wherever it is in the list", async () => {
  const now = Date.now();
  const failedLast = task("a1", { startedAt: now - 9_000, state: "failed", endedAt: now });
  const doneBefore = task("a2", { startedAt: now - 5_000, state: "completed", endedAt: now - 1_000 });
  for (const tasks of [[failedLast, doneBefore], [doneBefore, failedLast]]) {
    await act(async () => root.render(<WorkLine work={conversationWork(tasks, "web-1")} open />));
    expect(host.querySelector("button")!.textContent).toContain("Failed");
  }
});
