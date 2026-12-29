import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { History } from "../web/src/task-story-view.js";
import { readStory } from "../web/src/task-story.js";
import { SubsessionCard } from "../web/src/tasks-panel.js";
import { RowCard } from "../web/src/row-card.js";
import { i18n } from "../web/src/i18n/index.js";
import { subsessionView } from "../src/web/subsessions-view.js";
import type { WebSubsession } from "../src/web/protocol.js";
import type { SubsessionRecord } from "../src/agent/subsessions/types.js";
import { taskRecord } from "./helpers/subsession-record.js";

// A cloud task (Claude Managed Agents) shows a cloud next to its model name, in the rail and in its opened view.
/** "So far" of a task nothing has been said to: it is open. */
function OpenedHistory({ task }: { task: WebSubsession }) {
  const detail = { ...task, brief: "Do it.", conversation: [] };
  return <History id={task.id} task={task} detail={detail} story={readStory(undefined, detail)} />;
}

describe("cloud tasks in the web UI", () => {
  const task = (over: Partial<WebSubsession> = {}): WebSubsession => ({ id: "s3", title: "Read a README", status: "active", working: true,
    model: "claude-opus-5-5", createdAt: 1, lastActivityAt: 1, activeMs: 0, revision: 1, writable: true, ...over });
  const cloud = task({ backend: "managed", spentUsd: 0.37, budgetUsd: 5 });

  it("marks a cloud task's model with a cloud in the rail, with where it runs and its spend on hover", async () => {
    await i18n.changeLanguage("en");
    const row = renderToStaticMarkup(<SubsessionCard task={cloud} onOpen={() => {}} />);
    expect(row).toContain("data-cloud");
    expect(row).toContain("Runs in the cloud (Claude Managed Agents) · $0.37 of $5.00 spent");
    expect(renderToStaticMarkup(<RowCard task={cloud} tone="" />)).toContain("Opus 5.5");
    expect(renderToStaticMarkup(<SubsessionCard task={task()} onOpen={() => {}} />)).not.toContain("data-cloud");
    // A cap that isn't known still leaves the spend said.
    const noCap = renderToStaticMarkup(<SubsessionCard task={task({ backend: "managed", spentUsd: 0.37 })} onOpen={() => {}} />);
    expect(noCap).toContain("Runs in the cloud (Claude Managed Agents) · $0.37 spent");
  });

  it("marks it under the opened task's So far too", async () => {
    await i18n.changeLanguage("zh-Hans");
    const view = renderToStaticMarkup(<OpenedHistory task={cloud} />);
    expect(view).toContain("data-cloud");
    expect(view).toContain("在云端运行");
    expect(renderToStaticMarkup(<OpenedHistory task={task()} />)).not.toContain("data-cloud");
    await i18n.changeLanguage("en");
  });

  it("the daemon sends backend and spend for a cloud task, and nothing extra for a local one", () => {
    const base = taskRecord({ id: "s3", sessionKey: "task:s3", parentKey: "dm:o", title: "t", brief: "b" });
    const managed = { ...base, backend: "managed", remote: { budgetCents: 500, spentCents: 37 } } as SubsessionRecord;
    expect(subsessionView(managed, "dm:o", 1, false)).toMatchObject({ backend: "managed", spentUsd: 0.37, budgetUsd: 5 });
    const local = subsessionView(base, "dm:o", 1, false)!;
    expect(local.backend).toBeUndefined();
    expect(local.spentUsd).toBeUndefined();
    // A spend not reported yet is not shown as $0.00.
    expect(subsessionView({ ...managed, remote: { budgetCents: 500 } } as SubsessionRecord, "dm:o", 1, false)!.spentUsd).toBeUndefined();
  });
});
