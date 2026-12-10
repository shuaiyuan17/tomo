// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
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
  const send = async () => sub;
  const panel = (openSubRequest: number) => createElement(TasksPanel, { tasks, sessions: [], subsessions: { tasks: [sub], revision: 1, send }, openedSub: "s12", openSubRequest, onOpenSub: () => {} });
  // The sub-session's own view, when it is the one in front (under one of its tasks it stays mounted, hidden).
  const work = () => { const found = host.querySelector('[data-testid="subsession-work"]'); return found && !found.closest(".hidden") ? found : null; };
  const input = () => host.querySelector<HTMLTextAreaElement>('[data-testid="subsession-input"]');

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

  it("Back from one of its tasks slides the sub-session's view back in (not merely shown again)", async () => {
    // The task's view reads its transcript: no server here, so the read just waits.
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    onTestFinished(() => { vi.unstubAllGlobals(); });
    await act(async () => root.render(panel(1)));
    const view = () => host.querySelector('[data-testid="subsession-work"]')!.closest<HTMLElement>(".relative.flex.min-h-0.flex-1.flex-col:not(.hidden)");
    expect(view()?.classList.contains("motion-from-left")).toBe(false);
    const row = [...host.querySelectorAll<HTMLElement>('[data-testid="subsession-work"] button')].find((button) => button.textContent?.includes("Read the changelog"));
    await act(async () => row!.click());
    // The task's view (a lazy chunk) comes in; its Back returns to the sub-session.
    let back: HTMLElement | undefined;
    for (let i = 0; i < 20 && !back; i++) {
      await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
      // The sub-session's own Back (to the list) stays in the page, hidden, under the task's view.
      back = [...host.querySelectorAll<HTMLElement>("button")].find((button) => button.getAttribute("aria-label") === "Back to tasks" && !button.closest(".hidden"));
    }
    expect(back).toBeDefined();
    await act(async () => back!.click());
    expect(work()).not.toBeNull();
    expect(view()?.classList.contains("motion-from-left")).toBe(true);
  });

  it("keeps what was being written to the sub-session while one of its tasks is looked at", async () => {
    await act(async () => root.render(panel(1)));
    const field = input()!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "use plan B");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(input()!.value).toBe("use plan B");
    const row = [...host.querySelectorAll<HTMLElement>('[data-testid="subsession-work"] button')].find((button) => button.textContent?.includes("Read the changelog"));
    await act(async () => row!.click());
    expect(work()).toBeNull();
    await act(async () => root.render(panel(2)));
    expect(work()).not.toBeNull();
    expect(input()!.value).toBe("use plan B");
  });
});
