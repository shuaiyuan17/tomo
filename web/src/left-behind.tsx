import { Fragment, memo, useRef, type ReactNode } from "react";
import type { TFunction } from "i18next";
import { ArrowUpRightIcon, BanIcon, CalendarClockIcon, CircleCheckIcon, CornerDownRightIcon, ListChecksIcon, NotebookPenIcon, PlusIcon, SendIcon, type LucideIcon } from "lucide-react";
import type { ToolActivity, ToolOutcome } from "../../src/web/protocol.js";
import { cn } from "@/lib/utils";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { ActivityCard, quietState, runsOnce, scheduleBadge, sendName, stateOf, when, type CardState } from "./activity-card.js";
import { knownActivity, type LeftFamily } from "./activity.js";
import { useActivityEnv, useSubsessionById, type ActivityEnv } from "./activity-env.js";
import type { LeftBlock } from "./inline-tools.js";
import { useGiveWay } from "./left-glide.js";
import { leftItems, type LeftItem } from "./left-items.js";
import type { ToolRow } from "./subagent.js";
import { stateLabel, subsessionState } from "./subsessions.js";
import { useTranslation } from "./i18n/index.js";

/** What a turn left behind, under its reply: a row a thing, its name and then the one sentence worth keeping (docs/web-ui.md). */

// i18n-dynamic: activity:row.kind.*
// i18n-dynamic: activity:row.many.*
// i18n-dynamic: activity:row.todo.*
// i18n-dynamic: activity:card.lineState.*
// i18n-dynamic: activity:card.todoWaiting.*

type T = TFunction<["activity", "common"]>;

const ICONS: Record<LeftFamily, LucideIcon> = { task: ListChecksIcon, note: CornerDownRightIcon, cancel: BanIcon, todo: CircleCheckIcon, schedule: CalendarClockIcon,
  memory: NotebookPenIcon, send: SendIcon };
const KIND = { task: "activity:row.kind.task", note: "activity:row.kind.note", cancel: "activity:row.kind.cancel", todo: "activity:row.kind.todo",
  schedule: "activity:row.kind.schedule", memory: "activity:row.kind.memory", send: "activity:row.kind.send" } as const;
const MANY = { task: "activity:row.many.task", note: "activity:row.many.note", cancel: "activity:row.many.cancel", todo: "activity:row.many.todo",
  schedule: "activity:row.many.schedule", memory: "activity:row.many.memory", send: "activity:row.many.send" } as const;
const STATE = { running: "activity:card.lineState.running", unknown: "activity:card.lineState.unknown", error: "activity:card.lineState.error" } as const;
const WAITING = { me: "activity:card.todoWaiting.me", owner: "activity:card.todoWaiting.owner", external: "activity:card.todoWaiting.external" } as const;
const RESOLVED = { done: "activity:row.todo.done", drop: "activity:row.todo.drop", snooze: "activity:row.todo.snooze", handoff: "activity:row.todo.handoff" } as const;

const fileName = (path: string) => path.split("/").at(-1) || path;
const Mono = ({ children }: { children: string }) => <span className="font-mono text-[12px]">{children}</span>;
const firstLine = (text: string) => text.trim().split("\n")[0] ?? "";

/** What was done, for a screen reader: on screen the icon and the words' own marks say it. None where the name says it. */
function done(activity: ToolActivity, once: boolean, t: T): string | undefined {
  switch (activity.kind) {
    case "task_spawn": return t("activity:card.spawn");
    case "todo_add": return t("activity:card.todoAdd");
    case "todo_resolve": switch (activity.action) {
      case "done": return t("activity:card.todoDone");
      case "drop": return t("activity:card.todoDrop");
      case "snooze": return t("activity:card.todoSnooze");
      case "handoff": return t("activity:card.todoHandoff");
      default: return undefined;
    }
    case "schedule_create": return once ? t("activity:card.scheduledOnce") : t("activity:card.scheduledRecurring");
    case "memory_write": return activity.created ? t("activity:card.memoryCreated") : t("activity:card.memoryRewrote");
    case "memory_str_replace": return t("activity:card.memoryEdited");
    case "memory_append": return t("activity:card.memoryAppended");
    case "memory_move": return t("activity:card.memoryMoved");
    case "memory_delete": return t("activity:card.memoryDeleted");
    default: return undefined;
  }
}

/** The thing itself. A to-do that is closed or dropped is struck through, once the call says so. */
function thing(row: ToolRow, env: ActivityEnv, t: T): ReactNode {
  const activity = knownActivity(row);
  switch (activity?.kind) {
    case "task_spawn": case "todo_add": return activity.title;
    case "todo_resolve": {
      const title = row.result?.outcome?.title ?? activity.id;
      return !!row.result && !row.result.isError && (activity.action === "done" || activity.action === "drop") ? <s className="decoration-muted-foreground/60">{title}</s> : title;
    }
    case "schedule_create": return activity.name;
    case "task_message": return t("activity:row.noteTo", { id: activity.id });
    case "task_cancel": return t("activity:row.cancelled", { id: activity.id });
    case "send_message": {
      if (activity.mode === "delegate") return activity.toOwner ? t("activity:card.delegateYou") : t("activity:row.delegate", { name: sendName(activity, env) });
      return activity.toOwner ? t("activity:row.toYou") : t("activity:row.to", { name: sendName(activity, env) });
    }
    case "memory_move": return <Mono>{fileName(activity.from)}</Mono>;
    case "memory_write": case "memory_str_replace": case "memory_append": case "memory_delete": return <Mono>{fileName(activity.path)}</Mono>;
    default: return row.name;
  }
}
function failedName(row: ToolRow, env: ActivityEnv, t: T): ReactNode {
  const activity = knownActivity(row);
  if (activity?.kind === "send_message") return activity.toOwner ? t("activity:row.notToYou") : t("activity:row.notTo", { name: sendName(activity, env) });
  return <>{t("activity:row.failed")}{thing(row, env, t)}</>;
}

/** Where the task has got to now, in a word: no step and no shimmer, so nothing in a finished turn keeps moving. */
function TaskState({ id }: { id: string }) {
  const { t } = useTranslation(["activity", "common"]);
  const task = useSubsessionById(id);
  return task ? <>{stateLabel(quietState(subsessionState(task)))}{t("common:format.separator")}</> : null;
}

const joined = (t: T, ...list: Array<string | false | undefined>) => list.filter(Boolean).join(t("common:format.separator"));

/** What became of a to-do: it was done, dropped or put off, and why. */
function resolution(activity: Extract<ToolActivity, { kind: "todo_resolve" }>, outcome: ToolOutcome | undefined, t: T): string {
  const until = activity.action === "snooze" ? outcome?.review ?? activity.until : undefined;
  return joined(t, Object.hasOwn(RESOLVED, activity.action) && t(RESOLVED[activity.action]), until && t("activity:card.todoUntil", { date: until }),
    activity.evidence ?? activity.reason ?? activity.next);
}
function timing(activity: Extract<ToolActivity, { kind: "schedule_create" }>, outcome: ToolOutcome | undefined, t: T): string {
  const once = runsOnce(activity, outcome);
  return joined(t, scheduleBadge(activity, outcome, once) ?? activity.schedule,
    once ? t("activity:row.once") : outcome?.nextRunAt !== undefined && t("activity:card.nextRun", { when: when(outcome.nextRunAt) }));
}
/** What a call that went through did to a memory file. */
function memoryChange(activity: ToolActivity, t: T): ReactNode {
  switch (activity.kind) {
    case "memory_str_replace": return <><s className="decoration-muted-foreground/60">{activity.old}</s> → {activity.new}</>;
    case "memory_append": return t("activity:row.lines", { count: activity.lines });
    case "memory_write": return activity.created ? t("activity:row.newFile") : t("activity:row.rewritten");
    case "memory_move": return <>→ {activity.to}</>;
    case "memory_delete": return t("activity:row.deleted");
    default: return undefined;
  }
}
/** The sentence after a thing's name. Only what is known: a call without a result claims no change. */
function sentence(row: ToolRow, state: CardState, t: T): ReactNode {
  const activity = knownActivity(row), outcome = row.result?.outcome;
  switch (activity?.kind) {
    case "task_spawn": return <>{outcome?.id && <TaskState id={outcome.id} />}{firstLine(activity.brief)}</>;
    case "task_message": return activity.text;
    case "task_cancel": return activity.reason;
    case "todo_add": return joined(t, t("activity:card.todoNext", { next: activity.next }), t(WAITING[activity.waitingOn]));
    case "todo_resolve": return state === "done" ? resolution(activity, outcome, t) : undefined;
    case "schedule_create": return timing(activity, outcome, t);
    case "send_message": return activity.text || joined(t, ...(activity.media ?? []), !!activity.stickers && t("activity:card.stickers", { count: activity.stickers }));
    default: return activity && state === "done" ? memoryChange(activity, t) : undefined;
  }
}
/** What to know first: no result, or it returned without doing what its name says. The words after it stay in view, so it is short; the whole of it is inside. */
function caveat(row: ToolRow, state: CardState, t: T): ReactNode {
  const outcome = row.result?.outcome;
  if (state === "unknown") return t("activity:row.noResult");
  if (outcome?.delivery === "held") return <span className="text-warn">{t("activity:row.held")}</span>;
  if (outcome?.noop) return <span className="text-warn">{t("activity:row.noop")}</span>;
  if (outcome?.note) return <span className="text-warn">{t("activity:row.warned")}</span>;
  return undefined;
}

/** One name after another on one line; how many show is the column's width's to say (names past the second go in a narrow one). */
const NAMES = { narrow: 2, wide: 3 } as const;
function Names({ item, running }: { item: LeftItem; running: boolean }) {
  const { t } = useTranslation(["activity", "common"]);
  const env = useActivityEnv();
  const { rows } = item, unknown = rows.filter((row) => stateOf(row, running) === "unknown").length;
  const more = (shown: number, className: string) => rows.length > shown && <span className={cn("shrink-0", className)}>{t("activity:card.moreLines", { count: rows.length - shown })}</span>;
  return <>
    <span className="min-w-0 truncate">{rows.slice(0, NAMES.wide).map((row, i) => <span key={row.id} className={i >= NAMES.narrow ? "@max-[520px]:hidden" : undefined}>
      {i > 0 && t("common:format.listSeparator")}{thing(row, env, t)}</span>)}</span>
    {more(NAMES.narrow, "@min-[520px]:hidden")}{more(NAMES.wide, "@max-[520px]:hidden")}
    {unknown > 0 && <span className="shrink-0">{t("activity:card.todoParts.unknown", { count: unknown })}</span>}
  </>;
}

interface RowProps { item: LeftItem; running: boolean; open: boolean; onOpen: () => void }

/** The row's button: its name, then what follows it, on the same line; narrow, under the name unless both fit on its line. */
function Shell({ icon: Icon, failed = false, working, open, onPress, name, children, end }: {
  icon: LucideIcon; failed?: boolean; working: boolean; /** Absent: it leads elsewhere. */ open?: boolean; onPress: () => void; name: ReactNode; children?: ReactNode; end?: ReactNode;
}) {
  return <button type="button" data-press="row" aria-expanded={open} onClick={onPress}
    className="flex w-full min-w-0 cursor-pointer items-start gap-2 rounded-[10px] px-2.5 py-1.5 text-left text-[13px] leading-5 outline-none focus-visible:ring-2 focus-visible:ring-ring/60 @max-[520px]:py-[7px]">
    <Icon aria-hidden="true" className={cn("mt-[3px] size-3.5 shrink-0", failed ? "text-destructive" : "text-muted-foreground")} />
    <span className="flex min-w-0 flex-auto items-baseline gap-x-2.5 @max-[520px]:flex-wrap">
      <span data-slot="left-name" className={cn("max-w-[60cqw] flex-none truncate @max-[520px]:max-w-full", failed ? "text-destructive" : "text-foreground", working && "shimmer")}>{name}</span>
      {children}
    </span>
    {end}
  </button>;
}

function MergedRow({ item, running, open, onOpen }: RowProps) {
  const { t } = useTranslation(["activity", "common"]);
  const working = item.rows.some((row) => stateOf(row, running) === "running");
  return <Shell icon={ICONS[item.family]} working={working} open={open} onPress={onOpen}
    name={<>{t(MANY[item.family])}<span className="ml-1.5 text-muted-foreground tabular-nums">{item.rows.length}</span></>}>
    {working && <span className="sr-only">{t(STATE.running)}</span>}
    <span data-slot="left-words" className="flex min-w-0 gap-x-2 text-[12.5px] text-muted-foreground"><Names item={item} running={running} /></span>
  </Shell>;
}

/** What a row's icon says on screen, in words: its kind, and where the call has got to when that is not "done". */
function saidOf(row: ToolRow, family: LeftFamily, state: CardState, t: T): string | undefined {
  const activity = knownActivity(row);
  if (state !== "done") return t("activity:row.sr", { kind: t(KIND[family]), state: t(STATE[state]) });
  return activity && done(activity, activity.kind === "schedule_create" && runsOnce(activity, row.result?.outcome), t);
}

/** Words sent to somebody always show, two lines of them. */
const wordsClass = (family: LeftFamily, failed: boolean) => cn("min-w-0 text-[12.5px] @max-[520px]:leading-[18px]", failed ? "text-destructive" : "text-muted-foreground",
  family === "send" && !failed ? "line-clamp-2 [overflow-wrap:anywhere]" : "truncate");

function SingleRow({ item: { family, failed, rows: [row] }, running, open, onOpen }: RowProps) {
  const { t } = useTranslation(["activity", "common"]);
  const env = useActivityEnv();
  const activity = knownActivity(row), state = stateOf(row, running);
  // A task lives in the Tasks rail: its row goes there. One that is not listed (any more, or yet) has nowhere to go, and opens as the rest do.
  const taskId = !failed && activity?.kind === "task_spawn" ? row.result?.outcome?.id : undefined;
  const listed = !!useSubsessionById(taskId);
  const goes = taskId && listed && env.openTask;
  const said = saidOf(row, family, state, t);
  const first = failed ? undefined : caveat(row, state, t), words = failed ? row.result?.reason : sentence(row, state, t);
  return <Shell icon={activity?.kind === "todo_add" ? PlusIcon : ICONS[family]} failed={failed} working={state === "running"} open={goes ? undefined : open}
    onPress={goes ? () => goes(taskId) : onOpen}
    name={<>{said && <span className="sr-only">{t("activity:row.said", { what: said })}</span>}{failed ? failedName(row, env, t) : thing(row, env, t)}</>}
    end={goes && <><span className="sr-only">{t("activity:card.openTask")}</span><ArrowUpRightIcon aria-hidden="true" className="mt-[3px] size-3.5 shrink-0 text-muted-foreground" /></>}>
    {(first || words) && <span data-slot="left-words" className={wordsClass(family, failed)}>{first}{first && words ? t("common:format.separator") : null}{words}</span>}
  </Shell>;
}

/** One surface a row, a step of the page's own colour: named, for the shimmer that runs over it. */
const FILL = "bg-(--surface) [--surface:color-mix(in_srgb,var(--foreground)_5%,var(--background))] hover:[--surface:color-mix(in_srgb,var(--foreground)_8%,var(--background))]";
const FILL_OPEN = "bg-(--surface) [--surface:color-mix(in_srgb,var(--foreground)_8%,var(--background))]";
const FILL_FAILED = "bg-(--surface) [--surface:color-mix(in_srgb,var(--destructive)_7%,var(--background))]";

export interface LeftBehindProps {
  block: LeftBlock; running: boolean;
  /** What stands right above: a reply's words, a step, or nothing of this turn. */ under: "words" | "step" | "none";
  /** The calls that came while the page was looked at (`callKey`): their rows fade in. */ entering?: ReadonlySet<string>;
  choices: Readonly<Record<string, boolean>>; onChoice: (key: string, open: boolean) => void;
}
export const callKey = (row: Pick<ToolRow, "toolUseId">) => `left-call:${row.toolUseId}`;

export const LeftBehind = memo(function LeftBehind({ block, running, under, entering, choices, onChoice }: LeftBehindProps) {
  const { t } = useTranslation("activity");
  const box = useRef<HTMLDivElement>(null);
  useGiveWay(box, block.key);
  // Each opens by its first call, and so does its raw data: paging, live updates and the reply being recorded close nothing.
  const raw = (row: ToolRow) => { const key = `raw:${row.toolUseId}`; return { rawOpen: choices[key] ?? false, onRawOpen: (value: boolean) => onChoice(key, value) }; };
  return <div ref={box} data-slot="left-behind" className={cn("@container mx-auto mb-[22px] max-w-[740px] font-sans", under === "words" ? "-mt-2.5" : under === "step" && "-mt-2")}>
    <ul aria-label={t("row.list")} className="m-0 flex list-none flex-col items-start gap-[3px] p-0 @max-[520px]:items-stretch">
      {leftItems(block.calls).map((item) => {
        const key = `left:${item.key}`, open = choices[key] ?? false, [first] = item.rows, Row = item.rows.length > 1 ? MergedRow : SingleRow;
        const together = item.family === "todo" || item.family === "memory";
        // As wide as its words; open, as wide as the reply, until what it opened to has closed.
        return <li key={item.key} data-left={item.family} data-failed={item.failed || undefined} data-open={open || undefined}
          className={cn("max-w-full min-w-0 rounded-[10px] transition-[background-color] duration-(--motion-quick) has-[.motion-reveal]:self-stretch", item.failed ? FILL_FAILED : open ? FILL_OPEN : FILL,
            entering?.has(callKey(first)) && "motion-enter")}>
          <Row item={item} running={running} open={open} onOpen={() => onChoice(key, !open)} />
          <Collapsible open={open}><CollapsibleContent className="space-y-3 pt-0.5 pr-3 pb-2.5 pl-8">
            {together ? <ActivityCard rows={item.rows} running={running} {...raw(first)} />
              : item.rows.map((row) => <Fragment key={row.id}><ActivityCard rows={[row]} running={running} {...raw(row)} /></Fragment>)}
          </CollapsibleContent></Collapsible>
        </li>;
      })}
    </ul>
  </div>;
});
