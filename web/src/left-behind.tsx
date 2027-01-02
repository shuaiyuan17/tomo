import { memo, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { TFunction } from "i18next";
import { ArrowUpRightIcon, BanIcon, BracesIcon, CalendarClockIcon, CircleCheckIcon, CornerDownLeftIcon, CornerDownRightIcon, ListChecksIcon, NotebookPenIcon, PlusIcon, SendIcon, type LucideIcon } from "lucide-react";
import type { ToolActivity } from "../../src/web/protocol.js";
import type { WebProjectRef } from "../../src/web/space-protocol.js";
import { cn } from "@/lib/utils";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { knownActivity, type LeftFamily } from "./activity.js";
import { useActivityEnv, useSubsessionById, type ActivityEnv } from "./activity-env.js";
import type { LeftBlock } from "./inline-tools.js";
import { isMemory, LeftDetail, MemoryPath, OpenTask, Prose } from "./left-detail.js";
import { addsMore, editSides, isNote, joined, noteFuller, plainWords, projectName, quietState, runsOnce, sendName, stateOf, taskLatest, timing, todoSays, type CallState, type NoteActivity } from "./left-facts.js";
import { useGiveWay } from "./left-glide.js";
import { leftItems, type LeftItem } from "./left-items.js";
import { useToggleHeight } from "./motion.js";
import { RawPanel } from "./raw-call.js";
import { ShelfLinksInline } from "./shelf-link.js";
import type { ToolRow } from "./subagent.js";
import { stateLabel, subsessionState } from "./subsessions.js";
import { taskName, useTaskSentence } from "./task-name.js";
import { useTranslation } from "./i18n/index.js";

/** What a turn left behind, under its reply: a row a thing, its name and then the one sentence worth keeping (docs/web-ui.md). */

// i18n-dynamic: activity:row.kind.*
// i18n-dynamic: activity:row.many.*
// i18n-dynamic: activity:card.lineState.*

type T = TFunction<["activity", "common"]>;

const ICONS: Record<LeftFamily, LucideIcon> = { task: ListChecksIcon, note: CornerDownRightIcon, cancel: BanIcon, todo: CircleCheckIcon, schedule: CalendarClockIcon,
  memory: NotebookPenIcon, send: SendIcon };
const KIND = { task: "activity:row.kind.task", note: "activity:row.kind.note", cancel: "activity:row.kind.cancel", todo: "activity:row.kind.todo",
  schedule: "activity:row.kind.schedule", memory: "activity:row.kind.memory", send: "activity:row.kind.send" } as const;
const MANY = { task: "activity:row.many.task", note: "activity:row.many.note", cancel: "activity:row.many.cancel", todo: "activity:row.many.todo",
  schedule: "activity:row.many.schedule", memory: "activity:row.many.memory", send: "activity:row.many.send" } as const;
const STATE = { running: "activity:card.lineState.running", unknown: "activity:card.lineState.unknown", error: "activity:card.lineState.error" } as const;

const fileName = (path: string) => path.split("/").at(-1) || path;
const Mono = ({ children }: { children: string }) => <span className="font-mono text-meta">{children}</span>;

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

function CancelledTask({ id, row }: { id: string; row: ToolRow }) {
  const { t } = useTranslation("activity");
  return t("row.cancelled", { task: taskName(useSubsessionById(id)?.title ?? row.result?.outcome?.title) });
}
const upperFirst = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
/** Whom a note went to, by name: the row's arrow says that it did. */
function NoteTo({ row, activity, failed }: { row: ToolRow; activity: NoteActivity; failed: boolean }) {
  const { t } = useTranslation("activity");
  const env = useActivityEnv(), task = useSubsessionById(activity.kind === "task_message" ? activity.id : undefined);
  const name = activity.kind === "main_notify" ? t("row.main") : activity.kind === "task_message" ? task?.title ?? row.result?.outcome?.title
    : projectName(row.result?.outcome?.to ?? { sessionId: activity.targetId, title: activity.target }, env);
  const unnamed = activity.kind === "task_message" ? taskName(undefined) : t("row.project");
  if (failed) return t("row.notTo", { name: name || unnamed });
  return <><span className="sr-only">{t("row.noteTo")} </span>{name || upperFirst(unnamed)}</>;
}

/** The thing itself. A to-do that is closed or dropped is struck through, once the call says so. */
function thing(row: ToolRow, env: ActivityEnv, t: T): ReactNode {
  const activity = knownActivity(row);
  if (isNote(activity)) return <NoteTo row={row} activity={activity} failed={row.result?.isError === true} />;
  switch (activity?.kind) {
    case "task_spawn": case "todo_add": return activity.title;
    case "todo_resolve": {
      const title = row.result?.outcome?.title ?? activity.id;
      return !!row.result && !row.result.isError && (activity.action === "done" || activity.action === "drop") ? <s className="decoration-muted-foreground/60">{title}</s> : title;
    }
    case "schedule_create": return activity.name;
    case "task_cancel": return <CancelledTask id={activity.id} row={row} />;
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
  if (isNote(activity)) return thing(row, env, t);
  return <>{t("activity:row.failed")}{thing(row, env, t)}</>;
}

/** Where a task has got to: its state, and the step it is on or what came of it. No shimmer, so nothing in a finished turn keeps moving. */
function TaskNow({ id }: { id: string }) {
  const { t } = useTranslation(["activity", "common"]);
  const task = useSubsessionById(id);
  if (!task) return task === null ? <>{t("activity:card.taskGone")}</> : null;
  const latest = taskLatest(task);
  return <>{joined(t, stateLabel(quietState(subsessionState(task))), latest && plainWords(latest))}</>;
}

/** What a call that went through did to a memory file. */
function memoryChange(activity: ToolActivity, t: T): ReactNode {
  switch (activity.kind) {
    case "memory_str_replace": {
      const { removed, added } = editSides(activity);
      return <>{removed && <s className="decoration-muted-foreground/60">{removed}</s>}{removed && added && " → "}{added && (removed ? added : `+ ${added}`)}</>;
    }
    case "memory_append": return t("activity:row.lines", { count: activity.lines });
    case "memory_write": return activity.created ? t("activity:row.newFile") : t("activity:row.rewritten");
    case "memory_move": return <>→ {activity.to}</>;
    case "memory_delete": return t("activity:row.deleted");
    default: return undefined;
  }
}
/** The sentence after a thing's name. Only what is known: a call without a result claims no change. */
function sentence(row: ToolRow, state: CallState, t: T): ReactNode {
  const activity = knownActivity(row), outcome = row.result?.outcome;
  switch (activity?.kind) {
    case "task_spawn": return outcome?.id ? <TaskNow id={outcome.id} /> : undefined;
    case "task_message": case "main_notify": case "project_message": return plainWords(activity.text);
    case "task_cancel": return activity.reason && plainWords(activity.reason);
    case "todo_add": case "todo_resolve": return joined(t, ...todoSays(activity, outcome, state, t).map(plainWords));
    case "schedule_create": return timing(activity, outcome, t);
    case "send_message": return activity.text ? plainWords(activity.text) : joined(t, ...(activity.media ?? []), !!activity.stickers && t("activity:card.stickers", { count: activity.stickers }));
    default: return activity && state === "done" ? memoryChange(activity, t) : undefined;
  }
}
/** The sentence says a thing of its own, which opening the row does not give again in full: it stays, whole. */
const stays = (row: ToolRow, failed: boolean) => {
  const activity = knownActivity(row);
  return !failed && (activity?.kind === "task_spawn" || activity?.kind === "schedule_create" || (isMemory(activity) && activity.kind !== "memory_str_replace" && activity.kind !== "memory_move"));
};
/** What to know first: no result, or it returned without doing what its name says. The words after it stay in view, so it is short; the whole of it is inside. */
function caveat(row: ToolRow, state: CallState, t: T): ReactNode {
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

/** Whether the column cut the row's name or its sentence. Only asked (`watch`) of a closed row that opens for nothing else, and remembered while it is open. */
function useCut(row: RefObject<HTMLElement | null>, watch: boolean): boolean {
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const parts = watch ? [...row.current?.querySelectorAll("[data-slot=left-name], [data-slot=left-words]") ?? []] : [];
    if (!parts.length) return;
    const measure = () => setCut(parts.some((el) => el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight + 1));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    for (const part of parts) observer.observe(part);
    return () => observer.disconnect();
  });
  return cut;
}

interface Heading {
  icon: LucideIcon; failed?: boolean; working: boolean; name: ReactNode;
  /** What follows the name; open, only what the whole of it below does not say. */ words?: ReactNode; wordsClass: string; hidden?: ReactNode;
  /** It leads elsewhere instead of opening. */ goes?: () => void;
  /** Opening it adds something, whatever the column's width. */ more: boolean;
}

/** A row of several: its kind, how many, their names. Opened, each has its own line. */
function useMerged(item: LeftItem, running: boolean, open: boolean): Heading {
  const { t } = useTranslation(["activity", "common"]);
  const working = item.rows.some((row) => stateOf(row, running) === "running");
  return { icon: ICONS[item.family], working, more: true,
    name: <>{t(MANY[item.family])}<span className="ml-1.5 text-muted-foreground tabular-nums">{item.rows.length}</span></>,
    hidden: working && <span className="sr-only">{t(STATE.running)}</span>, words: !open && <Names item={item} running={running} />, wordsClass: "flex gap-x-2 text-muted-foreground" };
}

/** What a row's icon says on screen, in words: its kind, and where the call has got to when that is not "done". */
function saidOf(row: ToolRow, family: LeftFamily, state: CallState, t: T): string | undefined {
  const activity = knownActivity(row);
  if (state !== "done") return t("activity:row.sr", { kind: t(KIND[family]), state: t(STATE[state]) });
  return activity && done(activity, activity.kind === "schedule_create" && runsOnce(activity, row.result?.outcome), t);
}
const Said = ({ what, t }: { what: string | undefined; t: T }) => what ? <span className="sr-only">{t("activity:row.said", { what })}</span> : null;

/** Leads to the task a call started, in the Tasks rail, while that is listed. One not listed (any more, or yet) has nowhere to go, and opens as the rest do. */
function useStarted(row: ToolRow, failed: boolean): (() => void) | undefined {
  const { openTask } = useActivityEnv();
  const id = knownActivity(row)?.kind === "task_spawn" && !failed ? row.result?.outcome?.id : undefined;
  const listed = !!useSubsessionById(id);
  return id && listed && openTask ? () => openTask(id) : undefined;
}
/** Words sent to somebody always show, two lines of them; everything else has one, until it is opened. */
const wordsClass = (family: LeftFamily, failed: boolean, whole: boolean) => cn(failed ? "text-destructive" : "text-muted-foreground",
  !whole && (family === "send" && !failed ? "line-clamp-2 [overflow-wrap:anywhere]" : "truncate"), whole && "[overflow-wrap:anywhere]");

function useSingle({ family, failed, rows: [row] }: LeftItem, running: boolean, open: boolean): Heading {
  const { t } = useTranslation(["activity", "common"]);
  const env = useActivityEnv();
  const goes = useStarted(row, failed);
  const state = stateOf(row, running), opened = open && !goes;
  // What to know first stays when it opens: it is the row's state, not a part of the text.
  const first = failed ? undefined : caveat(row, state, t);
  const why = useTaskSentence(row, row.result?.reason);
  const says = failed ? why : sentence(row, state, t), rest = opened && !stays(row, failed) ? undefined : says;
  return { icon: knownActivity(row)?.kind === "todo_add" ? PlusIcon : ICONS[family], failed, working: state === "running", goes, more: addsMore(row, state, t),
    name: <><Said what={saidOf(row, family, state, t)} t={t} />{failed ? failedName(row, env, t) : thing(row, env, t)}</>,
    words: (first || rest) && <>{first}{first && rest ? t("common:format.separator") : null}{rest}</>, wordsClass: wordsClass(family, failed, opened) };
}

/** One of several, opened: its name, what stays in sight of it, and the whole of it. */
function Part({ row, family, running }: { row: ToolRow; family: LeftFamily; running: boolean }) {
  const { t } = useTranslation(["activity", "common"]);
  const env = useActivityEnv(), activity = knownActivity(row), state = stateOf(row, running);
  const id = activity?.kind === "task_spawn" ? row.result?.outcome?.id : undefined, listed = !!useSubsessionById(id) && !!env.openTask;
  const memory = isMemory(activity) ? activity : undefined;
  const first = caveat(row, state, t), words = stays(row, false) && sentence(row, state, t);
  return <li data-left-part={activity?.kind} className="flex flex-col gap-1">
    <p className="m-0 text-ui text-foreground [overflow-wrap:anywhere]">
      <Said what={saidOf(row, family, state, t)} t={t} />{memory ? <MemoryPath activity={memory} state={state} /> : thing(row, env, t)}
      {(first || words) && <span className="ml-2.5 text-meta text-muted-foreground">{first}{first && words ? t("common:format.separator") : null}{words}</span>}</p>
    {id && listed ? <OpenTask id={id} /> : <LeftDetail row={row} state={state} path={false} />}
  </li>;
}

/** One surface a row, a step of the page's own colour: named, for the shimmer that runs over it. */
const FILL = "bg-(--surface) [--surface:color-mix(in_srgb,var(--foreground)_5%,var(--background))]";
const FILL_LEADS = "hover:[--surface:color-mix(in_srgb,var(--foreground)_8%,var(--background))]";
const FILL_OPEN = "bg-(--surface) [--surface:color-mix(in_srgb,var(--foreground)_8%,var(--background))]";
const FILL_FAILED = "bg-(--surface) [--surface:color-mix(in_srgb,var(--destructive)_7%,var(--background))]";

interface RowProps { item: LeftItem; running: boolean; entering: boolean; open: boolean; rawOpen: boolean; onOpen: (open: boolean) => void; onRawOpen: (open: boolean) => void }

/** The raw data of what a row stands for, at the end of the row while it is open. */
function RawButton({ open, onOpen }: { open: boolean; onOpen: (open: boolean) => void }) {
  const { t } = useTranslation("activity");
  return <button type="button" data-press="icon" aria-label={t("card.raw")} title={open ? t("card.rawHide") : t("card.raw")} aria-expanded={open} onClick={() => onOpen(!open)}
    className={cn("mt-1 mr-1.5 grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground transition-[--fade,scale] hover:bg-hover hover:text-foreground",
      "focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none pointer-coarse:-mt-px pointer-coarse:mr-0.5 pointer-coarse:size-9", open && "bg-fill")}>
    <BracesIcon className="size-3.5" aria-hidden="true" /></button>;
}

/** The row's own line: its name, then what follows it, on the same line; narrow, under the name unless both fit on its line. A button when it opens or leads somewhere. */
function RowLine({ heading: { icon: Icon, failed, working, name, words, hidden, wordsClass, goes }, nameId, opens, open, onOpen }: {
  heading: Heading; nameId: string; opens: boolean; open: boolean; onOpen: (open: boolean) => void;
}) {
  const { t } = useTranslation("activity");
  const line = <>
    <Icon aria-hidden="true" className={cn("mt-[3px] size-3.5 shrink-0", failed ? "text-destructive" : "text-muted-foreground")} />
    <span className={cn("flex min-w-0 flex-auto items-baseline gap-x-2.5", open ? "flex-wrap" : "@max-[520px]:flex-wrap")}>
      <span id={nameId} data-slot="left-name" className={cn(open ? "max-w-full [overflow-wrap:anywhere]" : "max-w-[60cqw] flex-none truncate @max-[520px]:max-w-full",
        failed ? "text-destructive" : "text-foreground", working && "shimmer")}>{name}</span>
      {hidden}
      {words && <span data-slot="left-words" className={cn("min-w-0 text-meta @max-[520px]:leading-[18px]", wordsClass)}>{words}</span>}
    </span>
    {goes && <><span className="sr-only">{t("card.openTask")}</span><ArrowUpRightIcon aria-hidden="true" className="mt-[3px] size-3.5 shrink-0 text-muted-foreground" /></>}
  </>;
  const box = "flex w-full min-w-0 items-start gap-2 rounded-[10px] px-2.5 py-1.5 text-left text-ui @max-[520px]:py-[7px]";
  if (!goes && !opens) return <div data-slot="left-row" className={box}>{line}</div>;
  return <button type="button" data-press="row" data-slot="left-row" aria-expanded={goes ? undefined : open} onClick={goes ?? (() => onOpen(!open))}
    className={cn(box, "cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/60")}>{line}</button>;
}

/** The rows, one under the other. A Shelf link in them is a chip in its line: a card would be a block of its own inside the row. */
const Rows = ({ label, children }: { label?: string; children: ReactNode }) => <ShelfLinksInline value={true}>
  <ul aria-label={label} className="m-0 flex list-none flex-col items-start gap-[3px] p-0 @max-[520px]:items-stretch">{children}</ul></ShelfLinksInline>;

/**
 * A row, and under it what it opens to (`children`). The row is the heading of that: opened, it keeps the thing's name, the
 * raw data of its calls is at its end, and the sentence goes where the whole text says it. One that has nothing to add does not open.
 */
function Row({ family, heading, entering = false, open: chosen, onOpen, raw, children }: Pick<RowProps, "open" | "onOpen"> & {
  family: LeftFamily; heading: Heading; entering?: boolean; raw?: { open: boolean; onOpen: (open: boolean) => void; rows: ToolRow[] }; children: ReactNode;
}) {
  const { failed, goes, more } = heading;
  const top = useRef<HTMLDivElement>(null), nameId = useId();
  const open = chosen && !goes, cut = useCut(top, !open && !more && !goes), opens = more || cut || open;
  useToggleHeight(top, open);
  // As wide as its words; open, as wide as the reply, until what it opened to has closed.
  return <li data-left={family} data-failed={failed || undefined} data-open={open || undefined}
    className={cn("max-w-full min-w-0 rounded-[10px] transition-[background-color] duration-(--motion-quick) has-[.motion-reveal]:self-stretch",
      failed ? FILL_FAILED : open ? FILL_OPEN : cn(FILL, (goes || opens) && FILL_LEADS), entering && "motion-enter")}>
    <div ref={top} className="flex min-w-0 items-start">
      <RowLine heading={heading} nameId={nameId} opens={opens} open={open} onOpen={onOpen} />
      {open && raw && <RawButton open={raw.open} onOpen={raw.onOpen} />}
    </div>
    <Collapsible open={open}><CollapsibleContent className="pr-3 pb-2.5 pl-8">
      <section role="group" aria-labelledby={nameId} data-slot="left-body">
        {children}
        {raw && <Collapsible open={raw.open}><CollapsibleContent><RawPanel rows={raw.rows} /></CollapsibleContent></Collapsible>}
      </section>
    </CollapsibleContent></Collapsible>
  </li>;
}
const rowOf = ({ item, entering, open, onOpen, rawOpen, onRawOpen }: RowProps) => ({ family: item.family, entering, open, onOpen, raw: { open: rawOpen, onOpen: onRawOpen, rows: item.rows } });
const MergedRow = (props: RowProps) => <Row {...rowOf(props)} heading={useMerged(props.item, props.running, props.open)}>
  <ul className="m-0 list-none space-y-2.5 p-0 pt-0.5">{props.item.rows.map((row) => <Part key={row.id} row={row} family={props.item.family} running={props.running} />)}</ul></Row>;
const SingleRow = (props: RowProps) => <Row {...rowOf(props)} heading={useSingle(props.item, props.running, props.open)}>
  <LeftDetail row={props.item.rows[0]} state={stateOf(props.item.rows[0], props.running)} /></Row>;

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
  // Rows sit close under what they belong to.
  return <div ref={box} data-slot="left-behind" className={cn("@container mx-auto mb-[22px] max-w-[740px] font-sans", under === "words" ? "-mt-2.5" : under === "step" && "-mt-2")}>
    <Rows label={t("row.list")}>
      {leftItems(block.calls).map((item) => {
        // Each opens by its first call, and so does its raw data: paging, live updates and the reply being recorded close nothing.
        const key = `left:${item.key}`, raw = `raw:${item.key}`, Item = item.rows.length > 1 ? MergedRow : SingleRow;
        return <Item key={item.key} item={item} running={running} entering={entering?.has(callKey(item.rows[0])) ?? false} open={choices[key] ?? false} rawOpen={choices[raw] ?? false}
          onOpen={(open) => onChoice(key, open)} onRawOpen={(open) => onChoice(raw, open)} />;
      })}
    </Rows>
  </div>;
});

/** A note the main conversation or another project left on this page: the row of one sent, its arrow turned round. It is no call, so it has no raw data. */
export function ReceivedNote({ from, text }: { from: "main" | WebProjectRef; text: string }) {
  const { t } = useTranslation("activity");
  const env = useActivityEnv(), [open, setOpen] = useState(false);
  const name = from === "main" ? t("row.main") : projectName(from, env) ?? upperFirst(t("row.project"));
  return <div className="@container font-sans"><Rows>
    <Row family="note" open={open} onOpen={setOpen} heading={{ icon: CornerDownLeftIcon, working: false, more: noteFuller(text), name: <><span className="sr-only">{t("row.noteFrom")} </span>{name}</>,
      words: !open && plainWords(text), wordsClass: wordsClass("note", false, open) }}><Prose>{text}</Prose></Row>
  </Rows></div>;
}
