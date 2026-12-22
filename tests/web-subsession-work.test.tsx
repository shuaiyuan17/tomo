import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { TasksPanel } from "../web/src/tasks-panel.js";
import { i18n } from "../web/src/i18n/index.js";
import type { WebSubsession, WebTask } from "../src/web/protocol.js";

// An opened sub-session says what it has going by itself, its subagents and background commands, in one line that opens.
describe("a sub-session's own background work in its opened view", () => {
  const sub: WebSubsession = { id: "s12", title: "Bump the SDK", status: "waiting", waitingOn: "external", background: true, working: false,
    model: "claude-opus-5-5", createdAt: 1, lastActivityAt: 1, activeMs: 0, revision: 1, writable: true };
  const own = (taskId: string, extra: Partial<WebTask> = {}): WebTask => ({ sessionId: "sub-12", subsessionId: "s12", taskId, taskType: "local_agent",
    description: taskId, ambient: false, background: true, startedAt: Date.now() - 65_000, state: "running", ...extra });
  const tasks = [
    own("agent", { subagentType: "Explore", description: "Read the changelog for breaking changes", model: "claude-fable-5-2" }),
    own("sh", { taskType: "local_bash", description: "npm test" }),
    own("old", { description: "Check the call sites", state: "completed", endedAt: Date.now() - 5_000 }),
  ];
  const rail = { tasks: [sub], revision: 1 };

  it("is one line over the composer: how many run, and the newest subagent's title", async () => {
    await i18n.changeLanguage("en");
    const view = renderToStaticMarkup(<TasksPanel tasks={tasks} sessions={[]} subsessions={rail} openedSub="s12" onOpenSub={() => {}} />);
    expect(view).toContain('data-testid="subsession-work"');
    expect(view).toContain("2 running in the background");
    expect(view).toContain("Read the changelog for breaking changes");
    expect(view).not.toContain("npm test");
    await i18n.changeLanguage("zh-Hans");
    expect(renderToStaticMarkup(<TasksPanel tasks={tasks} sessions={[]} subsessions={rail} openedSub="s12" onOpenSub={() => {}} />)).toContain("后台 2 个在跑");
    await i18n.changeLanguage("en");
  });

  it("is gone once none of them runs", () => {
    const over = tasks.map((task) => ({ ...task, state: "completed" as const, endedAt: Date.now() }));
    expect(renderToStaticMarkup(<TasksPanel tasks={over} sessions={[]} subsessions={rail} openedSub="s12" onOpenSub={() => {}} />)).not.toContain("subsession-work");
  });

  it("shows no such section for a task with nothing of its own running, nor another sub-session's work", () => {
    expect(renderToStaticMarkup(<TasksPanel tasks={[]} sessions={[]} subsessions={rail} openedSub="s12" onOpenSub={() => {}} />)).not.toContain("subsession-work");
    const others = [own("x", { subsessionId: "s13", sessionId: "sub-13", description: "Another task's work" })];
    const view = renderToStaticMarkup(<TasksPanel tasks={others} sessions={[]} subsessions={rail} openedSub="s12" onOpenSub={() => {}} />);
    expect(view).not.toContain("subsession-work");
    expect(view).not.toContain("Another task's work");
  });

  it("keeps them out of the rail's own list: they are no conversation's tasks", () => {
    const list = renderToStaticMarkup(<TasksPanel tasks={tasks} sessions={[]} subsessions={rail} />);
    expect(list).toContain("Bump the SDK");
    expect(list).not.toContain("Read the changelog for breaking changes");
    expect(list).not.toContain("npm test");
  });
});
