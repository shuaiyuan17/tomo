// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { TasksPanel } from "../web/src/tasks-panel.js";
import type { WebSubsession, WebTask } from "../src/web/protocol.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

// One of a sub-session's own tasks opens over the sub-session's view. The page asking for that
// same sub-session again (a card's "Open task") must bring the sub-session back to the front:
// the id it sets has not changed, so only the request count tells the rail it was asked.
describe("opening a sub-session again while one of its own tasks is in front", () => {
  const sub: WebSubsession = { id: "s12", title: "Bump the SDK", status: "waiting", waitingOn: "external", background: true, working: false,
    model: "claude-opus-5-5", createdAt: 1, lastActivityAt: 1, activeMs: 0, revision: 1, writable: true };
  const tasks: WebTask[] = [{ sessionId: "sub-12", subsessionId: "s12", taskId: "agent", taskType: "local_agent", description: "Read the changelog",
    ambient: false, background: true, startedAt: Date.now() - 65_000, state: "running" }];
  const panel = (openSubRequest: number) => createElement(TasksPanel, { tasks, sessions: [], subsessions: { tasks: [sub], revision: 1 }, openedSub: "s12", openSubRequest, onOpenSub: () => {} });
  const work = () => host.querySelector('[data-testid="subsession-work"]');

  it("returns to the sub-session's view", async () => {
    await act(async () => root.render(panel(1)));
    expect(work()).not.toBeNull();
    const row = [...host.querySelectorAll<HTMLElement>('[data-testid="subsession-work"] button')].find((button) => button.textContent?.includes("Read the changelog"));
    expect(row).toBeDefined();
    await act(async () => row!.click());
    expect(work()).toBeNull();
    // The same props again change nothing: the task stays in front.
    await act(async () => root.render(panel(1)));
    expect(work()).toBeNull();
    await act(async () => root.render(panel(2)));
    expect(work()).not.toBeNull();
  });
});
