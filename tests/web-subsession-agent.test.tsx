import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { History } from "../web/src/task-story-view.js";
import { readStory } from "../web/src/task-story.js";
import { SubsessionCard } from "../web/src/tasks-panel.js";
import { RowCard } from "../web/src/row-card.js";
import { i18n } from "../web/src/i18n/index.js";
import { subsessionView } from "../src/web/subsessions-view.js";
import type { WebSubsession } from "../src/web/protocol.js";
import { taskRecord } from "./helpers/subsession-record.js";

// An agent CLI task (backend acp) shows its agent's label with a terminal, and that its quota is unknown, in the rail and in its opened view.
/** "So far" of a task nothing has been said to: it is open. */
function OpenedHistory({ task }: { task: WebSubsession }) {
  const detail = { ...task, brief: "Do it.", conversation: [] };
  return <History id={task.id} task={task} detail={detail} story={readStory(undefined, detail)} />;
}

describe("agent CLI tasks in the web UI", () => {
  const task = (over: Partial<WebSubsession> = {}): WebSubsession => ({ id: "s4", title: "Port the parser", status: "active", working: true,
    createdAt: 1, lastActivityAt: 1, activeMs: 0, revision: 1, writable: true, ...over });
  const codex = task({ backend: "acp", agent: "Codex" });

  it("names the agent in the rail, with where it runs and its unknown quota on hover", async () => {
    await i18n.changeLanguage("en");
    const row = renderToStaticMarkup(<SubsessionCard task={codex} onOpen={() => {}} />);
    expect(row).toContain("data-agent-cli");
    expect(row).toContain("Codex");
    expect(row).toContain("Runs in Codex on this machine · quota unknown (counts against your Codex subscription)");
    expect(row).not.toContain("data-cloud");
    // The model it was given follows the agent's name, in the row's card.
    expect(renderToStaticMarkup(<RowCard task={task({ backend: "acp", agent: "Codex", model: "gpt-6-luna" })} tone="" />)).toContain("Codex gpt-6-luna");
    expect(renderToStaticMarkup(<SubsessionCard task={task({ model: "claude-opus-5-5" })} onOpen={() => {}} />)).not.toContain("data-agent-cli");
  });

  it("marks it under the opened task's So far too", async () => {
    await i18n.changeLanguage("zh-Hans");
    const view = renderToStaticMarkup(<OpenedHistory task={codex} />);
    expect(view).toContain("data-agent-cli");
    expect(view).toContain("额度未知（计在你的 Codex 订阅里）");
    expect(renderToStaticMarkup(<OpenedHistory task={task()} />)).not.toContain("data-agent-cli");
    await i18n.changeLanguage("en");
  });

  it("the daemon sends backend and the agent's label for an acp task, falling back to the agent's name", () => {
    const base = taskRecord({ id: "s4", sessionKey: "task:s4", parentKey: "dm:o", title: "t", brief: "b" });
    const acp = taskRecord({ ...base, backend: "acp", acp: { agent: "codex", cwd: "/w" } });
    expect(subsessionView(acp, "dm:o", 1, false, { agent: "Codex" })).toMatchObject({ backend: "acp", agent: "Codex" });
    expect(subsessionView(acp, "dm:o", 1, false)).toMatchObject({ backend: "acp", agent: "codex" });
    const local = subsessionView(base, "dm:o", 1, false)!;
    expect(local.backend).toBeUndefined();
    expect(local.agent).toBeUndefined();
  });
});
