import { useEffect, useState, useSyncExternalStore } from "react";
import type { WebSubsession, WebSubsessionDetail } from "../../src/web/protocol.js";
import { cn } from "@/lib/utils";
import { api, SUBSESSION_GROUPS } from "./api.js";
import { useTranslation } from "./i18n/index.js";
import { formatAge, formatDate } from "./i18n/format.js";
import { plainWords } from "./left-facts.js";
import { agentModelLabel } from "./model-badge.js";
import { PullRequestLines } from "./pull-requests.js";
import { isWorkingState, planStepLook, subsessionAsk, subsessionGroupName, subsessionState, subsessionStateLabel } from "./subsessions.js";
import { Step } from "./task-story-view.js";
import { modelLabel } from "./tasks.js";
import { useMinutesSince } from "./use-now.js";

/** The room a card needs beside its row: its own width (w-80), the gap to the row, and the window's edge kept clear. */
const CARD_ROOM = 320 + 14 + 12;
/** Whether the window has that room on either side of the row. Without it the card goes under the row, as a tooltip would. */
export function hasRoomBeside(row: Element): boolean {
  const box = row.getBoundingClientRect();
  return Math.max(box.left, window.innerWidth - box.right) >= CARD_ROOM;
}

/** Steps ahead a card lists before it only counts them. */
const AHEAD_SHOWN = 3;

const isOver = (task: WebSubsession) => task.status === "finished" || task.status === "cancelled" || task.status === "failed";

type Steps = Pick<WebSubsessionDetail, "plan" | "revision">;
/** The steps last read for a task, shown at once when its card opens again on the task as it was then. */
const read = new Map<string, Steps>();

/**
 * A task's plan steps: read when its card opens, and again when the task changes under it. Steps
 * read of the task as it was before are not shown (the row's own step is, until the new ones are
 * read, and for good if that fails). Only a task that is not over has them.
 */
function useSteps(task: WebSubsession): Steps | undefined {
  const has = !isOver(task);
  const [steps, setSteps] = useState(() => read.get(task.id));
  useEffect(() => {
    if (!has) return;
    const controller = new AbortController();
    void api<WebSubsessionDetail>(`/subsessions/${encodeURIComponent(task.id)}?${SUBSESSION_GROUPS}`, { signal: controller.signal })
      .then(({ plan, revision }) => { const next = { plan, revision }; read.set(task.id, next); setSteps(next); }, () => {});
    return () => controller.abort();
  }, [has, task.id, task.revision]);
  return has && steps && steps.revision >= task.revision ? steps : undefined;
}

/** One card at a time: the row whose card is open. A second row (the pointer on one, the keyboard on another) takes it over. */
let openRow: string | undefined;
const watchers = new Set<() => void>();
const setOpenRow = (id: string | undefined) => { if (openRow === id) return; openRow = id; for (const tell of watchers) tell(); };
const watch = (tell: () => void) => { watchers.add(tell); return () => { watchers.delete(tell); }; };
/** Whether this row's card is the open one, and the setter its hover card calls. A row that goes away takes its card with it. */
export function useCardOpen(id: string): [boolean, (open: boolean) => void] {
  const open = useSyncExternalStore(watch, () => openRow === id, () => false);
  useEffect(() => () => { if (openRow === id) setOpenRow(undefined); }, [id]);
  return [open, (next) => { if (next) setOpenRow(id); else if (openRow === id) setOpenRow(undefined); }];
}

/**
 * The plan of a task that is not over: how many steps are done, the one it is on (the list has it
 * before the steps are read), the next few. A task at work again before it has set a new plan still
 * has the last one's steps, not done: they are shown as that, and are not counted as ahead.
 */
function CardPlan({ task }: { task: WebSubsession }) {
  const { t } = useTranslation("tasks");
  const steps = useSteps(task);
  if (isOver(task)) return null;
  const now = steps?.plan?.find((step) => step.status === "in_progress")?.text ?? task.step;
  const rest = steps?.plan?.filter((step) => step.status !== "in_progress") ?? [];
  const ahead = rest.filter((step) => step.status === "pending").length;
  const shown = rest.slice(0, AHEAD_SHOWN);
  const running = isWorkingState(subsessionState(task));
  const done = task.progress?.done ?? 0;
  if (now === undefined && rest.length === 0) return null;
  return <div data-card-plan>
    {done > 0 ? <p className="m-0 mb-1.5 text-[11.5px] leading-snug text-muted-foreground">{t("subsession.plan.doneSteps", { count: done })}</p> : null}
    <ol className="m-0 list-none space-y-1.5 p-0">
      {now !== undefined ? <Step look={planStepLook("in_progress", running)} text={now} /> : null}
      {shown.map((step, i) => <Step key={i} look={planStepLook(step.status, running)} text={step.text} />)}</ol>
    {ahead > shown.filter((step) => step.status === "pending").length ? <p className="m-0 mt-1.5 pl-5 text-[11.5px] leading-snug text-muted-foreground">{t("subsession.card.more", { count: ahead - shown.filter((step) => step.status === "pending").length })}</p> : null}
  </div>;
}

/**
 * What a row's two lines cut short, beside it while the pointer or the keyboard is on it: its
 * title whole; its state, id, model, group and how long ago it was last active, on one line; what it asks, whole, or
 * what came of it; its plan; its pull requests, each a link with its title. `tone`: the colour of
 * the row's state word.
 */
export function RowCard({ task, tone }: { task: WebSubsession; tone: string }) {
  const { t } = useTranslation("tasks");
  const ask = subsessionAsk(task);
  const model = task.agent ? agentModelLabel(task.agent, task.model) : task.model ? modelLabel(task.model) : undefined;
  const minutes = useMinutesSince(task.lastActivityAt);
  const working = subsessionState(task) === "working";
  const DOT = <span aria-hidden="true"> · </span>;
  return <div data-testid="row-card" data-row-card={task.id} className="space-y-3">
    <div>
      <p data-card-title className="m-0 font-serif text-[15.5px] leading-snug font-medium [overflow-wrap:anywhere]">{task.title}</p>
      {/* One line: the group's name gives way first, then the model; state, id and time are whole. */}
      <p data-card-facts className="m-0 mt-1 flex items-baseline text-[11px] leading-normal whitespace-pre text-muted-foreground tabular-nums">
        <span className={cn("shrink-0 font-medium", tone)}>{subsessionStateLabel(task)}</span>{DOT}<span className="shrink-0 font-mono text-[10.5px]">{task.id}</span>
        {model ? <>{DOT}<span className="min-w-0 shrink truncate">{model}</span></> : null}
        {task.group ? <>{DOT}<span className="min-w-0 shrink-[4] truncate">{t("subsession.inGroup", { group: subsessionGroupName(task.group) })}</span></> : null}
        {DOT}<time className="shrink-0" {...(working ? {} : { dateTime: new Date(task.lastActivityAt).toISOString(), title: formatDate(task.lastActivityAt, { dateStyle: "medium", timeStyle: "short" }) })}>
          {working ? t("subsession.activeNowTitle") : minutes < 1 ? t("subsession.card.justNow") : t("subsession.card.ago", { age: formatAge(minutes) })}</time></p>
    </div>
    {ask !== undefined ? <div data-card-ask className="rounded-[12px] bg-warn/[0.1] px-3 py-2.5">
      <p className="m-0 text-[11px] leading-normal font-medium text-warn">{t("subsession.card.asks")}</p>
      <p className="m-0 mt-0.5 text-[13px] leading-relaxed whitespace-pre-line [overflow-wrap:anywhere]">{ask}</p></div>
      : isOver(task) && task.result ? <p data-card-result className="m-0 text-[13px] leading-relaxed text-foreground/85 [overflow-wrap:anywhere]">{plainWords(task.result)}</p> : null}
    <CardPlan task={task} />
    {task.pullRequests?.length ? <PullRequestLines list={task.pullRequests} /> : null}
  </div>;
}
