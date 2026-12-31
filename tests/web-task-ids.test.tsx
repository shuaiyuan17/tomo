// @vitest-environment happy-dom
/** A task's id (`s4242`) is for the model, `/s` and the address bar: no page says it, to the eye or to a screen reader. */
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ToolActivity, WebCronJob, WebSubsession, WebSubsessionDetail } from "../src/web/protocol.js";

const read = vi.hoisted(() => ({ detail: undefined as unknown }));
vi.mock("../web/src/api.js", async (original) => ({ ...await original<typeof import("../web/src/api.js")>(), api: async () => read.detail }));
import { publishSubsessions } from "../web/src/activity-env.js";
import { i18n } from "../web/src/i18n/index.js";
import { resources } from "../web/src/i18n/resources.js";
import { RowCard } from "../web/src/row-card.js";
import { CronJobRow } from "../web/src/study-cron.js";
import type { ToolRow } from "../web/src/subagent.js";
import { SubsessionView } from "../web/src/subsession-view.js";
import { SubsessionCard } from "../web/src/tasks-panel.js";
import { ToolCall } from "../web/src/tool-calls.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ID = "s4242", TITLE = "Compare two desks";
const task: WebSubsession = { id: ID, title: TITLE, status: "finished", working: false, ownerAction: "Pick one", reportSeq: 1, model: "claude-opus-5-5", createdAt: 1, lastActivityAt: 1, activeMs: 0, revision: 1, writable: true };
let host: HTMLElement;
let root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { act(() => root.unmount()); host.remove(); publishSubsessions([], false); await i18n.changeLanguage("en"); });
const SAID = ["title", "placeholder", "alt", "aria-label", "aria-description", "aria-valuetext"];
/** All a page says: its text, and the attributes that are shown or read out. */
async function says(page: ReactNode): Promise<string> {
  await act(async () => { root.render(page); });
  await act(async () => {});
  return [document.body.textContent, ...[...document.body.querySelectorAll("*")].flatMap((el) => SAID.map((name) => el.getAttribute(name) ?? ""))].join("\n");
}
const call = (activity: ToolActivity): ToolRow => ({ kind: "tool", id: "a", toolUseId: "a", name: `mcp__tomo-internal__${activity.kind}`, summary: "", input: "", inputTruncated: false, ts: 1, activity,
  result: { output: "", truncated: false, isError: false, ts: 2, outcome: { id: ID } } });

for (const language of ["en", "zh-Hans"]) it(`names a task by its title, or by the word, and never by its id (${language})`, async () => {
  await i18n.changeLanguage(language);
  read.detail = { ...task, brief: "Compare them.", report: "The low one.", reportRound: 1, conversation: [{ seq: 1, at: 1, from: "owner", kind: "message", text: "Go on" }, { seq: 2, at: 2, from: "task", kind: "reply", text: "On it" }] } satisfies WebSubsessionDetail;
  const job = { id: "j1", name: "Check back", message: "Look again", enabled: true, sessionKey: `task:${ID}`, schedule: { kind: "every", everyMs: 60_000 }, scheduleLabel: "every 1m" } as unknown as WebCronJob;
  const pages: Record<string, ReactNode> = {
    page: <SubsessionView key="page" summary={task} revision={1} onBack={() => {}} send={async () => task} done={async () => task} />,
    row: <SubsessionCard key="row" task={task} onOpen={() => {}} />, card: <RowCard key="card" task={task} tone="" />, cron: <CronJobRow key="cron" job={job} />,
    ...Object.fromEntries((["task_message", "task_cancel", "task_done", "task_needs_owner", "task_status", "task_spawn"] as const).map((kind) =>
      [kind, <ToolCall key={kind} row={call({ kind, id: ID, title: TITLE, text: "x", brief: "x" } as unknown as ToolActivity)} running={false} />])),
  };
  const word = i18n.t("activity:line.aTask");
  for (const [name, page] of Object.entries(pages)) {
    const said = await says(page);
    expect(said, name).not.toContain(ID);
    if (name.startsWith("task_") && name !== "task_spawn") expect(said, name).toContain(word);
  }
  await act(async () => { publishSubsessions([task]); });
  for (const name of ["cron", "task_message", "task_status"]) {
    const said = await says(pages[name]);
    expect(said, name).toContain(TITLE);
    expect(said, name).not.toContain(ID);
  }
});

it("no text of the page has room for an id but a grant's, a to-do's and a scheduled job's", () => {
  const withId = (node: unknown, path: string): string[] => typeof node === "string" ? (/\{\{(?:id|taskId)\}\}/.test(node) ? [path] : [])
    : Object.entries(node as object).flatMap(([key, value]) => withId(value, path ? `${path}.${key}` : key));
  for (const catalog of Object.values(resources)) expect(withId(catalog, "").filter((path) => !/^(chat\.permission\.grantedId|activity\.line\.(todo|schedule)\w+)$/.test(path))).toEqual([]);
});
