import { lazy, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronRight, ListChecks, X } from "lucide-react";
import type { WebSession, WebSubsession, WebTask } from "../../src/web/protocol.js";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia } from "@/components/ui/empty";
import { Switch } from "@/components/ui/switch";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { measureExit, useAppeared, useExiting } from "./motion.js";
import type { TaskControl } from "./subagent-view.js";
import { isProseDescription, isShellTask, shellLabel } from "./shell.js";
import { chunk } from "./chunk.js";
import { ChunkBoundary } from "./chunk-boundary.js";
import { type TaskRow, type TreeGuide, buildTaskView, subsessionWork, formatElapsed, lastStep, modelLabel, railSections, rowElapsed, stateLabel, taskKind, treeGuides } from "./tasks.js";
import { i18n, useTranslation } from "./i18n/index.js";
import { formatAge, formatDate, formatNumber } from "./i18n/format.js";
import { asksOwner, isOpenSubsession, isWorkingState, railSubsessionGroups, subsessionAsk, subsessionState, subsessionStateLabel, todaysSubsessions, useToday } from "./subsessions.js";
import { SubsessionView, type SubsessionDone, type SubsessionSend } from "./subsession-view.js";
import { StatusMark, subsessionMark, taskMark, type MarkStatus } from "./status-mark.js";
import { PullRequestChips } from "./pull-requests.js";
import { AgentMark, CloudMark, agentModelLabel } from "./model-badge.js";
import { RAIL_SCROLL, useScrollbarInPadding } from "./rail-scroll.js";
import { useMinutesSince, useNow } from "./use-now.js";

/** A task's transcript view: its own chunk, fetched when a task is opened. */
const loadSubagentView = chunk(() => import("./subagent-view.js"));
const SubagentView = lazy(() => loadSubagentView().then((m) => ({ default: m.SubagentView })));

/** The owner's sub-sessions as the rail shows them: the list, its revision (an open chat re-reads on it), how to write to one and to mark its report's ask done. */
export interface RailSubsessions { tasks: WebSubsession[]; revision: number; send?: SubsessionSend; done?: SubsessionDone }

/**
 * Shows what is running. The list itself offers nothing to act on; an opened task of the owner
 * conversation can be stopped or moved to the background (`control`, see TaskControls). The
 * owner conversation's own tasks come first, then the owner's sub-sessions in their own group
 * (one opens as a chat in the rail), then other conversations. Ended sub-sessions from before
 * today stay folded under "N earlier" until asked for.
 */
export function TasksPanel({ tasks, sessions, onClose, footer, control, subsessions, openedSub: openedFromOutside, openSubRequest, onOpenSub }: { tasks: WebTask[]; sessions: WebSession[]; onClose?: () => void; footer?: ReactNode; control?: TaskControl; subsessions?: RailSubsessions;
  /** The sub-session open in the rail, when the page keeps it (an activity card's "Open task" sets it); otherwise the rail keeps its own. */
  openedSub?: string; onOpenSub?: (id: string | undefined) => void;
  /** Counts the page's own requests to open `openedSub`: asking again for the one already open still brings it to the front. */
  openSubRequest?: number }) {
  const { t, i18n: { language } } = useTranslation("tasks");
  const [showAmbient, setShowAmbient] = useState(false);
  const listGutter = useScrollbarInPadding<HTMLDivElement>();
  /** Open "N shell commands done" rows, per session and parent. */
  const [openFolds, setOpenFolds] = useState<Record<string, boolean>>({});
  const [opened, setOpened] = useState<{ sessionId: string; taskId: string }>();
  const [cameBack, setCameBack] = useState(false);
  /** The sub-session come back to from one of its own tasks: its view (kept, hidden) slides back in. */
  const [backToSub, setBackToSub] = useState<string>();
  const [ownOpenedSub, setOwnOpenedSub] = useState<string>();
  const openedSub = onOpenSub ? openedFromOutside : ownOpenedSub;
  const setOpenedSub = onOpenSub ?? setOwnOpenedSub;
  // A sub-session opened from outside (a card's "Open task") replaces a subagent view left open, so Back leads to the list.
  // Also when it is the one already open with one of its own tasks in front (the id is the same; the request count is not).
  useEffect(() => { if (openedFromOutside !== undefined) setOpened(undefined); }, [openedFromOutside, openSubRequest]);
  /** Ended sub-sessions from before today are listed too. Not kept: the rail opens tidy again. */
  const [showEarlier, setShowEarlier] = useState(false);
  const today = useToday();
  // As for a task: a sub-session that leaves the list (archived) keeps its last copy while open.
  const lastSub = useRef<WebSubsession | undefined>(undefined);
  const openSub = openedSub !== undefined ? subsessions?.tasks.find((task) => task.id === openedSub) ?? (lastSub.current?.id === openedSub ? lastSub.current : undefined) : undefined;
  lastSub.current = openSub;
  // The board drops a task a minute after it ends; an open view keeps the
  // last copy it saw (as ended) rather than vanishing under the reader.
  const lastOpened = useRef<WebTask | undefined>(undefined);
  const openTask = opened && (tasks.find((t) => t.sessionId === opened.sessionId && t.taskId === opened.taskId)
    ?? (lastOpened.current && { ...lastOpened.current, state: lastOpened.current.state === "running" ? "ended" as const : lastOpened.current.state }));
  lastOpened.current = openTask;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- a conversation without a title is named in the active language
  const view = useMemo(() => buildTaskView(tasks, sessions, showAmbient), [tasks, sessions, showAmbient, language]);
  const ambient = useMemo(() => tasks.some((task) => task.ambient), [tasks]);
  const subs = useMemo(() => todaysSubsessions(subsessions?.tasks ?? [], today), [subsessions?.tasks, today]);
  const sections = useMemo(() => railSections(view.groups, !!subsessions?.tasks.length), [view.groups, subsessions?.tasks.length]);
  // Those that ask the owner something lead the rail, in a group of their own; the rest stay under "Sub-sessions".
  const { asking, rest } = useMemo(() => railSubsessionGroups(subs.shown), [subs.shown]);
  const askingIds = useMemo(() => asking.map((task) => task.id), [asking]);
  // One that starts to ask drops in at the top while its old row closes up below (and the other way when answered).
  // Not the list as it first comes: only a row that moves while the rail is looked at.
  const listed = (subsessions?.tasks.length ?? 0) > 0;
  const arrived = useAppeared(askingIds, "asking", listed, { anywhere: true });
  const settled = useAppeared(useMemo(() => rest.map((task) => task.id), [rest]), "subsessions", listed, { anywhere: true });
  // A row that only changed group is not also left behind to close up where it was: it is one row, listed once.
  const restIds = useMemo(() => new Set(rest.map((task) => task.id)), [rest]);
  const leaving = useExiting(rest, subsessionKey).filter(({ item, exiting }) => !(exiting && askingIds.includes(item.id)));
  const answered = useExiting(asking, subsessionKey).filter(({ item, exiting }) => !(exiting && restIds.has(item.id)));
  useRowFocusKept(askingIds.join(" "));
  const subMotion = (id: string, exiting: boolean, fresh: Set<string>) => exiting ? "motion-exit pointer-events-none" : fresh.has(id) ? "motion-drop" : undefined;
  const overNow = useRef<string | undefined>(undefined);
  const handleBackFromTask = useCallback(() => { setCameBack(true); setBackToSub(overNow.current); setOpened(undefined); }, []);
  const handleBackFromSub = useCallback(() => { setCameBack(true); setBackToSub(undefined); setOpenedSub(undefined); }, [setOpenedSub]);
  const handleOpenTask = useCallback((task: WebTask) => setOpened({ sessionId: task.sessionId, taskId: task.taskId }), []);
  const close = onClose && <Tip label={t("closeTitle")} side="bottom"><Button data-tasks-close variant="ghost" size="icon" aria-label={t("close")} onClick={onClose}
    className="size-8 rounded-lg max-phone:size-10 hover:bg-foreground/[0.07] active:bg-foreground/[0.11] [&_svg:not([class*='size-'])]:size-5"><X strokeWidth={1.75} /></Button></Tip>;
  // Task list ↔ task view slide: in from the right when opening, from the left when going back.
  // Above the view: its slide-in leaves it a layer of its own, which would cover the button.
  // Before the sub-session's view: one of its own tasks opens over it, and Back returns to it.
  // Its tasks are read-only here (Stop and "to background" are the owner conversation's).
  const taskView = openTask && <div className="motion-from-right relative flex min-h-0 flex-1 flex-col">
    <div className="absolute top-0 right-1 z-10">{close}</div>
    <ChunkBoundary what={t("view")} className="min-h-0 flex-1"><SubagentView key={`${openTask.sessionId}/${openTask.taskId}`} task={openTask} control={openTask.subsessionId === undefined ? control : undefined} onBack={handleBackFromTask} /></ChunkBoundary>
  </div>;
  const openSubId = openSub?.id;
  const work = useMemo(() => (openSubId ? subsessionWork(tasks, openSubId) : undefined), [tasks, openSubId]);
  // Under one of its own tasks the sub-session's view stays mounted, hidden: what is being written to it is still there on Back.
  const over = !!openTask && openTask.subsessionId !== undefined && openTask.subsessionId === openSub?.id;
  overNow.current = over ? openSub?.id : undefined;
  if (openSub && subsessions && (!openTask || over)) return <>
    {over && taskView}
    <div className={cn("relative flex min-h-0 flex-1 flex-col", over ? "hidden" : backToSub === openSub.id && "motion-from-left")}>
      <div className="absolute top-0 right-1 z-10">{close}</div>
      <SubsessionView key={openSub.id} summary={openSub} revision={subsessions.revision} send={subsessions.send} done={subsessions.done}
        work={work && work.rows.length > 0 ? <SubsessionWork id={openSub.id} rows={work.rows} running={work.running} openFolds={openFolds} setOpenFolds={setOpenFolds}
          onOpen={handleOpenTask} /> : undefined}
        onBack={handleBackFromSub} />
    </div>
  </>;
  if (taskView) return taskView;
  return <section className={cn("flex min-h-0 flex-1 flex-col", cameBack && "motion-from-left")} aria-labelledby="tasks-heading">
    <div className="mb-1.5 flex items-center justify-between gap-3 pr-1 pl-2.5">
      <h2 id="tasks-heading" className="m-0 text-base font-semibold tracking-[-0.1px]">{t("heading")}</h2>
      {close}
    </div>
    {ambient && <label className="mb-2.5 flex cursor-pointer items-center justify-between gap-2 px-2.5 text-[11.5px] text-muted-foreground">
      <span>{view.hiddenAmbient ? t("watchersCount", { count: view.hiddenAmbient }) : t("watchers")}</span>
      <Switch size="sm" checked={showAmbient} onCheckedChange={setShowAmbient} /></label>}
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={listGutter} className={cn("min-h-0 flex-1 overflow-y-auto pt-1 focus-visible:outline-offset-0", RAIL_SCROLL)} tabIndex={0} aria-label={t("list")}>
        {sections.length === 0 ? <Empty className="mx-1 my-2 border-dashed bg-transparent px-4 py-6 shadow-none">
          <EmptyHeader>
            <EmptyMedia variant="icon" className="size-8 rounded-lg [&_svg:not([class*='size-'])]:size-4"><ListChecks strokeWidth={1.75} /></EmptyMedia>
            <EmptyDescription className="text-[12.5px]">{t("empty")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
          : <>
            {answered.length > 0 && <div className="mb-4" data-testid="subsessions-asking">
              <GroupHeading tone="text-warn">{t("subsession.asking")}</GroupHeading>
              <ul className="m-0 list-none space-y-0.5 p-0">
                {answered.map(({ item: task, exiting }) => <SubsessionCard key={task.id} task={task} motion={subMotion(task.id, exiting, arrived)} onOpen={() => setOpenedSub(task.id)} />)}
              </ul>
            </div>}
            {sections.map((group) => group === "subsessions" ? (leaving.length > 0 || subs.earlier.length > 0) && <div className="[&+&]:mt-4" key="subsessions" data-testid="subsessions">
            <GroupHeading>{t("subsession.group")}</GroupHeading>
            <ul className="m-0 list-none space-y-0.5 p-0">
              {leaving.map(({ item: task, exiting }) => <SubsessionCard key={task.id} task={task} motion={subMotion(task.id, exiting, settled)} onOpen={() => setOpenedSub(task.id)} />)}
              {subs.earlier.length > 0 && <li><button type="button" data-press="row" data-testid="subsessions-earlier" aria-expanded={showEarlier} onClick={() => setShowEarlier((old) => !old)}
                className={FOLD_ROW}>
                <ChevronRight aria-hidden="true" className={cn("size-3.5 shrink-0 transition-transform", showEarlier && "rotate-90")} />{t("subsession.earlier", { count: subs.earlier.length, n: formatNumber(subs.earlier.length) })}</button>
                <Collapsible open={showEarlier}><CollapsibleContent>
                  <ul className="m-0 mt-0.5 list-none space-y-0.5 p-0">
                    {subs.earlier.map((task) => <SubsessionCard key={task.id} task={task} onOpen={() => setOpenedSub(task.id)} />)}
                  </ul>
                </CollapsibleContent></Collapsible></li>}
            </ul>
          </div> : <div className="[&+&]:mt-4" key={group.sessionId}>
            <GroupHeading tag={group.kind === "group" ? t("groupTag") : undefined}>{group.title}</GroupHeading>
            <GroupRows sessionId={group.sessionId} rows={group.rows} openFolds={openFolds} setOpenFolds={setOpenFolds}
              onOpen={handleOpenTask} />
          </div>)}
          </>}
        {footer}
      </div>
      <div aria-hidden="true" className="pointer-events-none absolute top-0 right-2 left-0 h-3 bg-linear-to-t from-transparent to-background" />
    </div>
  </section>;
}

/**
 * What a sub-session has going by itself, in its opened view: its subagents
 * and background commands as the rail's own rows (kind, model, state, time),
 * each opening the same view a conversation's task does.
 */
function SubsessionWork({ id, rows, running, openFolds, setOpenFolds, onOpen }: { id: string; rows: TaskRow[]; running: number;
  openFolds: Record<string, boolean>; setOpenFolds: (update: (old: Record<string, boolean>) => Record<string, boolean>) => void; onOpen: (task: WebTask) => void }) {
  const { t } = useTranslation("tasks");
  return <section aria-label={t("subsession.work.heading")} data-testid="subsession-work" className="mt-2.5 -mx-2.5">
    <p className="eyebrow mt-1 mb-1 flex min-w-0 justify-between gap-2 px-2.5"><span>{t("subsession.work.heading")}</span>
      {running > 0 ? <span className="tabular-nums normal-case tracking-normal">{t("subsession.work.running", { count: running })}</span> : null}</p>
    <div className="max-h-[32vh] overflow-y-auto">
      <GroupRows sessionId={`sub/${id}`} rows={rows} openFolds={openFolds} setOpenFolds={setOpenFolds} onOpen={onOpen} />
    </div>
  </section>;
}

/** Each level of nesting steps in this far. */
const INDENT = 16;
/** Where the line of `level` runs, measured from the left edge of a row at `depth`: under the middle of its parent's mark. */
const lineX = (level: number, depth: number) => (level - depth) * INDENT + 1;

/** A section's label: the conversation its tasks belong to, or "Sub-sessions". One line; a long group name is cut (its `tag` never is), and whole in its tooltip. */
function GroupHeading({ children, tag, tone }: { children: ReactNode; tag?: string; /** A colour of its own (the group that asks the owner). */ tone?: string }) {
  const text = useRef<HTMLSpanElement>(null);
  return <p data-rail-group className={cn("eyebrow mt-1 mb-1 flex min-w-0 px-2.5", tone)}>
    <span ref={text} className="truncate" onMouseEnter={() => { const el = text.current; if (el) el.title = el.scrollWidth > el.clientWidth ? el.textContent ?? "" : ""; }}>{children}</span>
    {tag && <span className="shrink-0 whitespace-pre">{tag}</span>}</p>;
}

/** A row that opens or closes a fold ("N earlier", "N shell commands done"): its chevron sits in the marks' column. */
const FOLD_ROW = "flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-offset-0";
const ROW = "flex w-full cursor-pointer gap-2 rounded-xl px-2.5 py-2 text-left transition-[background-color,opacity] duration-200 hover:bg-foreground/[0.06] focus-visible:outline-offset-0";

/**
 * A subagent's or a command's row: its state's mark, its title on a line of its own (two at most,
 * then cut), under it one small line of what it is (`meta`: kind, model, state in words, time, each
 * a part), and, when there is one, the step it is on (`detail`, two lines at most).
 *
 * The small line is one line wherever its parts fit. Where they do not (the narrowest rail, a row
 * nested as deep as rows go) it goes on to a second rather than cut a part: only a kind and a
 * model's name are ever cut (NAME, MODEL_NAME), each to a length of its own.
 */
function RowText({ mark, title, dim, meta, detail }: { mark: MarkStatus; title: ReactNode; dim: boolean; meta: ReactNode[]; detail?: ReactNode }) {
  const parts = meta.filter((part) => part !== null && part !== undefined && part !== false);
  return <><StatusMark status={mark} />
    <span className="block min-w-0 flex-1">
      <span data-row-title className={cn("line-clamp-2 min-w-0 text-[13px] leading-normal font-medium [overflow-wrap:anywhere]", dim && "text-muted-foreground")}>{title}</span>
      {/* Each part carries its "·" before it, and the line is drawn one separator's width to the left of its
          box, which clips: the first part of every line (the first of all, and one that wrapped) has its
          separator cut off, so a line never ends on a "·" and never starts with one. */}
      <span data-row-meta className="mt-px block min-w-0 overflow-hidden text-[11px] leading-normal text-muted-foreground tabular-nums">
        <span className="-ml-[1em] flex min-w-0 flex-wrap">
          {parts.map((part, i) => <span key={i} data-row-part className={META_PART}>{part}</span>)}</span></span>
      {detail ? <span data-row-detail className="line-clamp-2 text-[11px] leading-normal text-muted-foreground [overflow-wrap:anywhere]">{detail}</span> : null}
    </span></>;
}
/** A part of a row's small line, after its separator (a fixed-width "·", see RowText). */
const META_PART = "flex max-w-full min-w-0 whitespace-pre before:w-[1em] before:shrink-0 before:text-center before:content-['·']";
const NAME = "max-w-[10em] truncate";
const MODEL_NAME = "max-w-[6em] truncate";

/**
 * A nested row's tree lines, drawn in CSS: the line of each shallower level that passes it on the
 * way to a later sibling (`through`), its own line going on to its next sibling (`stem`), and the
 * rounded elbow into it, at the height of its mark (`elbowY`). The last child's line stops at its
 * elbow. Lines reach up over the 2px gap between rows, and the first child's into its parent's
 * bottom padding, so they join up.
 */
function TreeLines({ depth, guide, elbowY }: { depth: number; guide: TreeGuide; elbowY: number }) {
  if (depth === 0) return null;
  const x = lineX(depth, depth);
  return <span aria-hidden="true" data-tree-lines className="pointer-events-none absolute inset-y-0 left-0 text-[color-mix(in_oklab,var(--border)_70%,var(--muted-foreground))]">
    {guide.through.map((level) => <span key={level} data-tree-line="through" className="absolute -top-0.5 bottom-0 w-px bg-current" style={{ left: lineX(level, depth) }} />)}
    {!guide.last && <span data-tree-line="stem" className="absolute -top-2 bottom-0 w-px bg-current" style={{ left: x }} />}
    <span data-tree-line="elbow" className="absolute -top-2 w-2.5 rounded-bl-[6px] border-b border-l border-current" style={{ left: x, height: elbowY + 8 }} />
  </span>;
}

/** Only the elapsed clock ticks at 1 Hz (and only while the task or its children are running). */
function TaskElapsed({ task, childrenRunning, settledAt, running }: { task: WebTask; childrenRunning?: boolean; settledAt?: number; running: boolean }) {
  const now = useNow(running);
  return <span data-row-time>{formatElapsed(rowElapsed({ task, ...(childrenRunning ? { childrenRunning: true as const } : {}), ...(settledAt !== undefined ? { settledAt } : {}) }, now))}</span>;
}

/**
 * How long ago a sub-session last did something ("now", "11m", "2w"), at the end of its small line, the moment itself on hover and for a
 * screen reader. One at work is active now: its record is only written when its state changes, so the time there
 * can be as old as the turn. Only sub-sessions have it: a subagent's or a command's time is how long it ran, in its small line.
 */
function LastActive({ at, working }: { at: number; working: boolean }) {
  const { t } = useTranslation("tasks");
  const minutes = useMinutesSince(at);
  const full = working ? t("subsession.activeNowTitle") : t("subsession.lastActive", { when: formatDate(at, { dateStyle: "medium", timeStyle: "short" }) });
  return <time data-row-last-active dateTime={working ? undefined : new Date(at).toISOString()} title={full} aria-label={full} className="shrink-0 text-[11px] leading-normal whitespace-nowrap text-muted-foreground tabular-nums">
    {working || minutes < 1 ? t("subsession.activeNow") : formatAge(minutes)}</time>;
}

const TaskCard = memo(function TaskCard({ task, depth, guide, onOpen, motion, childrenRunning, settledAt }: { task: WebTask; depth: number; guide?: TreeGuide; onOpen: (task: WebTask) => void; motion?: string;
  childrenRunning?: boolean; settledAt?: number }) {
  const { t } = useTranslation("tasks");
  const step = lastStep(task);
  // A task that ended while work it started still runs reads as working, its time running until the last of that ends.
  const running = task.state === "running" || !!childrenRunning;
  const shell = isShellTask(task.taskType);
  // A command line is named by its short form, in mono; one described in words reads as any other title.
  const title = !shell ? task.description || t("untitled")
    : <span data-shell-label className={isProseDescription(task.description) ? undefined : "font-mono text-[12px] font-normal"}>{shellLabel(task.description)}</span>;
  return <li ref={motion?.includes("motion-exit") ? measureExit : undefined} style={{ marginLeft: depth * INDENT }} className={cn("relative", motion)}>
    <button type="button" data-press="row" data-task-row={task.taskId} title={shell ? t("shellTitle", { label: shellLabel(task.description), command: task.description }) : [task.description, taskKind(task)].filter(Boolean).join("\n\n")} onClick={() => onOpen(task)} className={ROW}>
      <RowText mark={taskMark(task.state, childrenRunning)} title={title} dim={!running}
        meta={[<span data-task-kind className={NAME}>{taskKind(task)}</span>,
          task.model && <span data-row-model title={task.model} className={MODEL_NAME}>{modelLabel(task.model)}</span>,
          <span data-row-state className={cn(running && "shimmer")}>{running ? t("working") : stateLabel(task.state)}</span>, <TaskElapsed task={task} childrenRunning={childrenRunning} settledAt={settledAt} running={running} />,
          running && task.background && <span data-testid="task-background" title={t("backgroundTitle")}>{t("backgroundTag")}</span>]}
        detail={childrenRunning && task.state !== "running" ? <span data-testid="task-children-running">{t("childrenRunning")}</span> : running ? step : undefined} />
    </button>
    {guide && <TreeLines depth={depth} guide={guide} elbowY={18} />}
  </li>;
});

/** A separator of a sub-session's small line: a fixed-width "·", as between a command's parts. */
/** Between the parts of a row's small line. The dot is decoration; the spaces around it are what a screen reader has between the parts. */
const DOT = <> <span aria-hidden="true">·</span> </>;

/**
 * A sub-session's row is drawn in another list once it asks the owner something (and back once
 * answered), so the row the keyboard was on is taken away and focus would fall to the page. This
 * puts it on the row's new place. `groups`: changes whenever a row changes group.
 */
function useRowFocusKept(groups: string) {
  // The row the keyboard is on as this render begins, before its element is taken away: read anew each
  // time, so a row that had focus once and lost it since (to the page, or anywhere else) is never called back.
  const focused = useRef<string | undefined>(undefined);
  const active = typeof document === "undefined" ? undefined : document.activeElement as HTMLElement | null;
  focused.current = active?.matches?.("[data-subsession-row] > button") ? active.parentElement?.dataset.subsessionRow : undefined;
  useLayoutEffect(() => {
    const id = focused.current;
    if (id === undefined || (document.activeElement && document.activeElement !== document.body)) return;
    document.querySelector<HTMLElement>(`[data-subsession-row="${CSS.escape(id)}"] > button`)?.focus();
  }, [groups]);
}

/**
 * A sub-session's row, two lines: its title (two lines at most, then cut), and under it one small
 * line, cut where it does not fit: its id, where it runs when that is not here (a cloud, an agent
 * CLI's name), and the one thing to know, which is the plan step it is on, with its state in words
 * before it unless the mark alone says it (at work on a step); how long ago it was last active
 * stands at the end of that line, whole. The model is not in the list: the row's hover text and the
 * opened task have it. The state is always in the row's text, for a screen reader even where it is
 * not drawn.
 *
 * One that asks the owner something (waiting for them, or its report needs them) turns around:
 * what it asks is the body, at the title's size (three lines at most), and its id and title are
 * the small line above. Opens as a chat.
 */
export const SubsessionCard = memo(function SubsessionCard({ task, onOpen, motion }: { task: WebSubsession; onOpen: () => void;
  /** The entrance or exit it plays (the rail's lists set it). */ motion?: string }) {
  const { t } = useTranslation("tasks");
  const state = subsessionState(task);
  const open = isOpenSubsession(task);
  const asks = asksOwner(state);
  const label = subsessionStateLabel(task);
  // With chips under its button, the row's tint is the whole item's.
  const chips = !!task.pullRequests?.length;
  const model = task.agent ? agentModelLabel(task.agent, task.model) : task.model ? modelLabel(task.model) : undefined;
  const where = task.backend === "managed" ? <CloudMark {...cloudSpend(task)} />
    : task.agent ? <span data-row-agent className="inline-flex max-w-[8em] items-center gap-0.5 align-bottom"><AgentMark agent={task.agent} /><span className="truncate">{task.agent}</span></span> : null;
  const time = <LastActive at={task.lastActivityAt} working={state === "working"} />;
  const id = <span data-subsession-id className="font-mono text-[10.5px]">{task.id}</span>;
  const step = open ? task.step : undefined;
  // At work on a step, the mark and the step say it; any other state is said in words.
  const quiet = (state === "working" || state === "active") && step !== undefined;
  const ask = subsessionAsk(task);
  return <li ref={motion?.includes("motion-exit") ? measureExit : undefined} data-subsession-row={task.id} data-asks={asks || undefined}
    className={cn(chips && "rounded-xl transition-[background-color] duration-200 hover:bg-foreground/[0.06]", motion)}>
    <button type="button" data-press="row" onClick={onOpen} title={[task.title, model, t("subsession.openTitle", { id: task.id })].filter(Boolean).join("\n\n")} className={cn(ROW, chips && "pb-0 hover:bg-transparent")}>
      <StatusMark status={subsessionMark(state)} progress={task.progress} />
      {asks ? <span className="block min-w-0 flex-1">
        <span className="flex min-h-[19.5px] items-center gap-2 text-[11px] leading-normal text-muted-foreground">
          <span data-row-title className="min-w-0 flex-1 truncate">{id}{DOT}{task.title}</span>{time}</span>
        <span data-row-detail className="mt-px line-clamp-3 text-[13px] leading-normal text-foreground [overflow-wrap:anywhere]">
          {ask === undefined ? <span data-row-state>{label}</span>
            : <><span data-row-state className="sr-only">{t("subsession.asks", { state: label, ask })}</span><span aria-hidden="true">{ask}</span></>}</span>
      </span> : <span className="block min-w-0 flex-1">
        <span data-row-title className={cn("line-clamp-2 min-w-0 text-[13px] leading-normal font-medium [overflow-wrap:anywhere]", !open && "text-muted-foreground")}>{task.title}</span>
        <span className="mt-px flex min-w-0 items-baseline gap-2 text-[11px] leading-normal text-muted-foreground tabular-nums">
          <span data-row-meta className="block min-w-0 flex-1 truncate">
            {id}{where ? <>{DOT}{where}</> : null}
            {quiet ? <span data-row-state className="sr-only"> {label}</span> : <>{DOT}<span data-row-state className={cn(isWorkingState(state) && "shimmer")}>{label}</span></>}
            {step !== undefined ? <>{DOT}<span data-row-detail>{step}</span></> : null}</span>
          {time}</span>
      </span>}
    </button>
    {chips ? <PullRequestChips list={task.pullRequests!} onOpenRow={onOpen} /> : null}
  </li>;
});

/** A cloud task's spend, for its cloud's hover text. */
function cloudSpend(task: WebSubsession): { spentUsd?: number; budgetUsd?: number } {
  return { ...(task.spentUsd !== undefined ? { spentUsd: task.spentUsd } : {}), ...(task.budgetUsd !== undefined ? { budgetUsd: task.budgetUsd } : {}) };
}

/** Two or more finished shell commands under one parent, folded into one row. */
function FoldedShells({ count, depth, guide, open, onToggle, motion }:
  { count: number; depth: number; guide?: TreeGuide; open: boolean; onToggle: () => void; motion?: string }) {
  return <li ref={motion?.includes("motion-exit") ? measureExit : undefined} style={{ marginLeft: depth * INDENT }} className={cn("relative", motion)}>
    <button type="button" data-press="row" aria-expanded={open} onClick={onToggle} className={FOLD_ROW}>
      <ChevronRight aria-hidden="true" className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")} />{i18n.t("tasks:foldedShells", { count })}</button>
    {guide && <TreeLines depth={depth} guide={guide} elbowY={15} />}
  </li>;
}

/** A row as laid out on screen: a task card, or a fold of finished commands. */
interface Line { key: string; depth: number; motion?: string; task?: WebTask; fold?: { count: number; open: boolean; id: string };
  childrenRunning?: boolean; settledAt?: number }

const subsessionKey = (task: WebSubsession) => task.id;
const rowKey = (row: TaskRow) => (row.folded ? `folded:${row.foldKey}` : row.task.taskId);

/** One session's rows: new cards drop in, leaving ones fade and collapse. */
function GroupRows({ sessionId, rows, openFolds, setOpenFolds, onOpen }: {
  sessionId: string; rows: TaskRow[]; openFolds: Record<string, boolean>;
  setOpenFolds: (update: (old: Record<string, boolean>) => Record<string, boolean>) => void; onOpen: (task: WebTask) => void }) {
  const appeared = useAppeared(rows.map(rowKey), sessionId);
  const shown = useExiting(rows, rowKey);
  // Lines are drawn per row, so first lay out every row on screen (an open fold's commands
  // included, one level in) and work out which lines pass each one.
  const lines = shown.flatMap(({ item: row, exiting }): Line[] => {
    const motion = exiting ? "motion-exit pointer-events-none" : appeared.has(rowKey(row)) ? "motion-drop" : undefined;
    if (!row.folded) return [{ key: rowKey(row), depth: row.depth, task: row.task, motion, childrenRunning: row.childrenRunning, settledAt: row.settledAt }];
    const foldId = `${sessionId}/${row.foldKey}`;
    const open = !!openFolds[foldId];
    return [{ key: rowKey(row), depth: row.depth, fold: { count: row.folded.length, open, id: foldId }, motion },
      ...(open ? row.folded.map((task) => ({ key: task.taskId, depth: row.depth + 1, task })) : [])];
  });
  const guides = treeGuides(lines.map((line) => line.depth));
  return <ul className="m-0 list-none space-y-0.5 p-0">{lines.map((line, i) => line.fold
    ? <FoldedShells key={line.key} motion={line.motion} count={line.fold.count} depth={line.depth} guide={guides[i]} open={line.fold.open}
        onToggle={() => { const id = line.fold!.id; setOpenFolds((old) => ({ ...old, [id]: !old[id] })); }} />
    : <TaskCard key={line.key} motion={line.motion} task={line.task!} depth={line.depth} guide={guides[i]} childrenRunning={line.childrenRunning} settledAt={line.settledAt} onOpen={onOpen} />)}</ul>;
}
