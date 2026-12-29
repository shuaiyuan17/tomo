import { useEffect, useState } from "react";
import type { WebSubsession, WebSubsessionDetail } from "../../src/web/protocol.js";
import { cn } from "@/lib/utils";
import { api, SUBSESSION_GROUPS } from "./api.js";
import { useTranslation } from "./i18n/index.js";
import { formatDate } from "./i18n/format.js";
import { agentModelLabel } from "./model-badge.js";
import { PullRequestLines } from "./pull-requests.js";
import { isWorkingState, planStepLook, subsessionAsk, subsessionGroupName, subsessionState, subsessionStateLabel } from "./subsessions.js";
import { Step } from "./task-story-view.js";
import { modelLabel } from "./tasks.js";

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

type Steps = Pick<WebSubsessionDetail, "plan">;
/** The steps last read for a task, shown at once when its card opens again. */
const read = new Map<string, Steps>();

/** A task's plan steps: read when its card opens, and again when the task changes under it. Only a task that is not over has them. */
function useSteps(task: WebSubsession): Steps | undefined {
  const has = !isOver(task);
  const [steps, setSteps] = useState(() => read.get(task.id));
  useEffect(() => {
    if (!has) return;
    const controller = new AbortController();
    void api<WebSubsessionDetail>(`/subsessions/${encodeURIComponent(task.id)}?${SUBSESSION_GROUPS}`, { signal: controller.signal })
      .then(({ plan }) => { const next = { plan }; read.set(task.id, next); setSteps(next); }, () => {});
    return () => controller.abort();
  }, [has, task.id, task.revision]);
  return has ? steps : undefined;
}

/** The plan of a task that is not over: how many steps are done, the one it is on (the list has it before the steps are read), the next few. */
function CardPlan({ task }: { task: WebSubsession }) {
  const { t } = useTranslation("tasks");
  const steps = useSteps(task);
  if (isOver(task)) return null;
  const now = steps?.plan?.find((step) => step.status === "in_progress")?.text ?? task.step;
  const ahead = steps?.plan?.filter((step) => step.status !== "in_progress") ?? [];
  const done = task.progress?.done ?? 0;
  if (now === undefined && ahead.length === 0) return null;
  return <div data-card-plan>
    {done > 0 ? <p className="m-0 mb-1.5 text-[11.5px] leading-snug text-muted-foreground">{t("subsession.plan.doneSteps", { count: done })}</p> : null}
    <ol className="m-0 list-none space-y-1.5 p-0">
      {now !== undefined ? <Step look={planStepLook("in_progress", isWorkingState(subsessionState(task)))} text={now} /> : null}
      {ahead.slice(0, AHEAD_SHOWN).map((step, i) => <Step key={i} look="pending" text={step.text} />)}</ol>
    {ahead.length > AHEAD_SHOWN ? <p className="m-0 mt-1.5 pl-5 text-[11.5px] leading-snug text-muted-foreground">{t("subsession.card.more", { count: ahead.length - AHEAD_SHOWN })}</p> : null}
  </div>;
}

/**
 * What a row's two lines cut short, beside it while the pointer or the keyboard is on it: its
 * title whole; its state, id, model, group and when it was last active; what it asks, whole, or
 * what came of it; its plan; its pull requests, each a link with its title. `tone`: the colour of
 * the row's state word.
 */
export function RowCard({ task, tone }: { task: WebSubsession; tone: string }) {
  const { t } = useTranslation("tasks");
  const ask = subsessionAsk(task);
  const model = task.agent ? agentModelLabel(task.agent, task.model) : task.model ? modelLabel(task.model) : undefined;
  const facts = [task.id, model, task.group ? t("subsession.inGroup", { group: subsessionGroupName(task.group) }) : undefined,
    subsessionState(task) === "working" ? t("subsession.activeNowTitle") : t("subsession.lastActive", { when: formatDate(task.lastActivityAt, { dateStyle: "medium", timeStyle: "short" }) })].filter((fact) => fact !== undefined);
  return <div data-testid="row-card" data-row-card={task.id} className="space-y-3">
    <div>
      <p data-card-title className="m-0 font-serif text-[15.5px] leading-snug font-medium [overflow-wrap:anywhere]">{task.title}</p>
      <p className="m-0 mt-1 text-[11px] leading-normal text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
        <span className={cn("font-medium", tone)}>{subsessionStateLabel(task)}</span>
        {facts.map((fact, i) => <span key={i}><span aria-hidden="true"> · </span><span className={i === 0 ? "font-mono text-[10.5px]" : undefined}>{fact}</span></span>)}</p>
    </div>
    {ask !== undefined ? <div data-card-ask className="rounded-[12px] bg-warn/[0.1] px-3 py-2.5">
      <p className="m-0 text-[11px] leading-normal font-medium text-warn">{t("subsession.card.asks")}</p>
      <p className="m-0 mt-0.5 text-[13px] leading-relaxed whitespace-pre-line [overflow-wrap:anywhere]">{ask}</p></div>
      : isOver(task) && task.result ? <p data-card-result className="m-0 text-[13px] leading-relaxed text-foreground/85 [overflow-wrap:anywhere]">{task.result}</p> : null}
    <CardPlan task={task} />
    {task.pullRequests?.length ? <PullRequestLines list={task.pullRequests} /> : null}
  </div>;
}
