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
import { ScheduledSection } from "../web/src/scheduled-section.js";
import { CronActions, CronJobRow } from "../web/src/study-cron.js";
import { Machine } from "../web/src/study-machine.js";
import type { ToolRow } from "../web/src/subagent.js";
import { SubsessionView } from "../web/src/subsession-view.js";
import { SubsessionCard } from "../web/src/tasks-panel.js";
import { TakeoverCard } from "../web/src/takeover-card.js";
import { ToolCall } from "../web/src/tool-calls.js";
import { machineFixture } from "./helpers/machine-fixture.js";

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

// Where a page is told the id and no title: it has the word for a task, and the id nowhere.
it("a browser takeover's card, a process of the Machine page, a scheduled job in the rail and the question before one is deleted name a task they have no title for by the word", async () => {
  const words = async (page: ReactNode, has: RegExp) => { const said = await says(page); expect(said).toMatch(has); expect(said).not.toContain(ID); };
  await words(<TakeoverCard key="takeover" takeover={{ id: "t1", site: "example.com", space: "one", reason: "Sign in", state: "pending", expiresAt: Date.now() + 60_000, requester: { kind: "task", taskId: ID } }} refresh={async () => { throw new Error("no"); }} />, /task/i);
  const machine = machineFixture(Date.now());
  read.detail = { ...machine, processes: machine.processes!.map((each) => each.session?.kind === "task" ? { ...each, session: { kind: "task", id: ID } } : each) };
  await words(<Machine key="machine" reload={0} />, /Task/);
  const job = { id: "j1", name: "Check back", message: "Look again", enabled: true, sessionKey: `task:${ID}`, nextRunAt: Date.now() + 60_000, schedule: { kind: "every", everyMs: 60_000 }, scheduleLabel: "every 1m" } as unknown as WebCronJob;
  read.detail = { jobs: [job] };
  await words(<ScheduledSection key="scheduled" revision={1} />, /Check back[\s\S]*every 1m/);
  await words(<CronJobRow key="cron" job={job} actions={<CronActions job={job} mutator={{ bootstrap: {}, live: true, refresh: async () => ({}) } as never} onDone={() => {}} />} />, /Check back/);
  const more = host.querySelector<HTMLElement>("[data-cron-more=j1]")!;
  await act(async () => { more.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  await act(async () => { document.querySelector<HTMLElement>("[data-cron-delete]")!.click(); });
  const dialog = document.querySelector("[role=alertdialog]")!;
  expect(dialog.textContent).toContain("a task");
  expect(dialog.textContent).not.toContain(ID);
});

it("a sentence a task tool wrote for the model names the task as the page does; a command to type keeps its id", async () => {
  const failed = (reason: string) => { const row = call({ kind: "task_cancel", id: ID }); return <ToolCall key={reason} running={false} row={{ ...row, result: { ...row.result!, isError: true, reason, outcome: undefined } }} />; };
  const nothing = () => { const row = call({ kind: "task_cancel", id: ID }); return <ToolCall key="noop" running={false} row={{ ...row, result: { ...row.result!, outcome: { noop: `${ID} was already cancelled.` } } }} />; };
  expect(await says(nothing())).toContain("A task was already cancelled.");
  expect(await says(failed(`no task ${ID} in this conversation.`))).toContain("no task in this conversation.");
  await act(async () => { publishSubsessions([task]); });
  for (const [page, sentence] of [[nothing(), `“${TITLE}” was already cancelled.`], [failed(`no task ${ID} in this conversation.`), `no task “${TITLE}” in this conversation.`]] as const) {
    const said = await says(page);
    expect(said).toContain(sentence);
    expect(said).not.toContain(ID);
  }
  expect(await says(failed(`${ID} is paused: write /s ${ID} go.`))).toContain(`“${TITLE}” is paused: write /s ${ID} go.`);
});

it("no text of the page has room for an id but a grant's, a to-do's and a scheduled job's", () => {
  const withId = (node: unknown, path: string): string[] => typeof node === "string" ? (/\{\{(?:id|taskId)\}\}/.test(node) ? [path] : [])
    : Object.entries(node as object).flatMap(([key, value]) => withId(value, path ? `${path}.${key}` : key));
  for (const catalog of Object.values(resources)) expect(withId(catalog, "").filter((path) => !/^(chat\.permission\.grantedId|activity\.line\.(todo|schedule)\w+)$/.test(path))).toEqual([]);
});
