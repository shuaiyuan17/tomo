import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronRight, ListChecks, X } from "lucide-react";
import type { WebDecision, WebSession, WebSubsession, WebTask } from "../../src/web/protocol.js";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia } from "@/components/ui/empty";
import { Switch } from "@/components/ui/switch";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { measureExit, useAppeared, useExiting } from "./motion.js";
import type { TaskControl } from "./subagent-view.js";
import { isProseDescription, isShellTask, shellLabel } from "./shell.js";
import { chunk } from "./chunk.js";
import { lazyView } from "./lazy-view.js";
import { ChunkBoundary } from "./chunk-boundary.js";
import { type PlacedRow, type TaskRow, buildTaskView, subsessionWork, formatElapsed, lastStep, modelLabel, railTaskRows, rowElapsed, rowKey, startedRows, stateLabel, taskKind } from "./tasks.js";
import { i18n, useTranslation } from "./i18n/index.js";
import { formatAge, formatDate, formatNumber } from "./i18n/format.js";
import { asksOwner, isOpenSubsession, PlaceTitlesContext, railSubsessionSplit, rowPlace, subsessionAsk, subsessionState, subsessionStateLabel, useToday } from "./subsessions.js";
import { SubsessionView, type SubsessionDone, type SubsessionSend } from "./subsession-view.js";
import type { ChooseOption } from "./question.js";
import { StatusMark, subsessionMark, taskMark, type MarkStatus } from "./status-mark.js";
import { PullRequestSummary } from "./pull-requests.js";
import { plainWords } from "./left-facts.js";
import { RowCard, hasRoomBeside, useCardOpen } from "./row-card.js";
import { AgentMark, CloudMark } from "./model-badge.js";
import { FoldingGroup, useGroupClosed, type GroupFold } from "./rail-group.js";
import { RAIL_SCROLL, useScrollbarInPadding } from "./rail-scroll.js";
import { useMinutesSince, useNow } from "./use-now.js";

const loadSubagentView = chunk(() => import("./subagent-view.js"));
const SubagentView = lazyView(loadSubagentView, (m) => m.SubagentView);

/** `revision`: an open chat re-reads on it. */
export interface RailSubsessions { tasks: WebSubsession[]; revision: number; send?: SubsessionSend; done?: SubsessionDone; /** What the page was last told of each question with options, and the pick of one on a task's page. */ decisions?: Record<number, WebDecision>; choose?: ChooseOption }

/** The list offers nothing to act on; an opened task of the owner conversation can be stopped or backgrounded (`control`). */
export function TasksPanel({ tasks, sessions, onClose, footer, control, subsessions, openedSub: openedFromOutside, openSubRequest, onOpenSub, onShowAmbient }: { tasks: WebTask[]; sessions: WebSession[]; onClose?: () => void; footer?: ReactNode; control?: TaskControl; subsessions?: RailSubsessions;
  /** When the page keeps it (a card's "Open task"); otherwise the rail keeps its own. */
  openedSub?: string; onOpenSub?: (id: string | undefined) => void;
  /** Asking again for the one already open still brings it to the front. */
  openSubRequest?: number;
  /** Told whether watchers are listed, for the topbar's count; false again once the rail closes. */
  onShowAmbient?: (shown: boolean) => void }) {
  const { t, i18n: { language } } = useTranslation("tasks");
  const [showAmbient, setShowAmbient] = useState(false);
  useEffect(() => { onShowAmbient?.(showAmbient); return () => onShowAmbient?.(false); }, [showAmbient, onShowAmbient]);
  const listGutter = useScrollbarInPadding<HTMLDivElement>();
  const [openFolds, setOpenFolds] = useState<Record<string, boolean>>({});
  const [opened, setOpened] = useState<{ sessionId: string; taskId: string }>();
  const [cameBack, setCameBack] = useState(false);
  /** Back from one of its own tasks, its kept view slides back in. */
  const [backToSub, setBackToSub] = useState<string>();
  const [ownOpenedSub, setOwnOpenedSub] = useState<string>();
  const openedSub = onOpenSub ? openedFromOutside : ownOpenedSub;
  const setOpenedSub = onOpenSub ?? setOwnOpenedSub;
  // Opened from outside, it replaces a subagent view left open, so Back leads to the list (keyed on the request count: the id may be the same).
  useEffect(() => { if (openedFromOutside !== undefined) setOpened(undefined); }, [openedFromOutside, openSubRequest]);
  /** Not kept: the rail opens tidy again. */
  const [showEarlier, setShowEarlier] = useState(false);
  const [askingClosed, closeAsking] = useGroupClosed("asking");
  const [workingClosed, closeWorking] = useGroupClosed("working");
  const [doneClosed, closeDone] = useGroupClosed("done");
  const today = useToday();
  // As for a task: a sub-session that leaves the list (archived) keeps its last copy while open.
  const lastSub = useRef<WebSubsession | undefined>(undefined);
  const openSub = openedSub !== undefined ? subsessions?.tasks.find((task) => task.id === openedSub) ?? (lastSub.current?.id === openedSub ? lastSub.current : undefined) : undefined;
  lastSub.current = openSub;
  // The board drops a task a minute after it ends; an open view keeps its last copy.
  const lastOpened = useRef<WebTask | undefined>(undefined);
  const openTask = opened && (tasks.find((t) => t.sessionId === opened.sessionId && t.taskId === opened.taskId)
    ?? (lastOpened.current && { ...lastOpened.current, state: lastOpened.current.state === "running" ? "ended" as const : lastOpened.current.state }));
  lastOpened.current = openTask;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- a conversation without a title is named in the active language
  const view = useMemo(() => buildTaskView(tasks, sessions, showAmbient), [tasks, sessions, showAmbient, language]);
  const ambient = useMemo(() => tasks.some((task) => task.ambient), [tasks]);
  const { asking, working, done, earlier } = useMemo(() => railSubsessionSplit(subsessions?.tasks ?? [], today), [subsessions?.tasks, today]);
  const titles = useMemo(() => new Map(sessions.map((session) => [session.id, session.title])), [sessions]);
  const card = (task: WebSubsession, motion?: string) => <SubsessionCard key={task.id} task={task} place={rowPlace(task, titles)} motion={motion} onOpen={() => setOpenedSub(task.id)} />;
  // Only a row that moves while the rail is looked at animates, not the list as it first comes.
  const listed = (subsessions?.tasks.length ?? 0) > 0;
  const askingIds = useMemo(() => asking.map(subsessionKey), [asking]);
  const workingIds = useMemo(() => working.map(subsessionKey), [working]);
  const doneIds = useMemo(() => done.map(subsessionKey), [done]);
  const membership = [askingIds, workingIds, doneIds].map((ids) => ids.join(" ")).join("|");
  const fresh = { asking: useAppeared(askingIds, "asking", listed, { anywhere: true }), working: useAppeared(workingIds, "working", listed, { anywhere: true }), done: useAppeared(doneIds, "done", listed, { anywhere: true }) };
  // A row that changed group is not also left behind to close up where it was, but where its new group is closed: then that is all there is to see of it.
  const drawnElsewhere = useMemo(() => new Set([...(askingClosed ? [] : askingIds), ...(workingClosed ? [] : workingIds), ...(doneClosed ? [] : [...doneIds, ...(showEarlier ? earlier.map(subsessionKey) : [])])]),
    [askingIds, workingIds, doneIds, earlier, showEarlier, askingClosed, workingClosed, doneClosed]);
  const kept = (rows: Array<{ item: WebSubsession; exiting: boolean }>) => rows.filter(({ item, exiting }) => !(exiting && drawnElsewhere.has(item.id)));
  const shown = { asking: kept(useExiting(asking, subsessionKey)), working: kept(useExiting(working, subsessionKey)), done: kept(useExiting(done, subsessionKey)) };
  const { working: workingRows, done: doneRows } = useMemo(() => railTaskRows(view.groups), [view.groups]);
  const workingLines = useShownRows(workingRows, "rail-working", doneClosed ? [] : doneRows);
  const doneLines = useShownRows(doneRows, "rail-done", workingClosed ? [] : workingRows);
  const folds = {
    asking: { closed: askingClosed, onClosed: closeAsking, count: asking.length },
    working: { closed: workingClosed, onClosed: closeWorking, count: working.length + workingRows.length },
    done: { closed: doneClosed, onClosed: closeDone, count: done.length + earlier.length + doneRows.reduce((sum, row) => sum + (row.folded?.length ?? 1), 0) },
  } satisfies Record<string, GroupFold>;
  /** Where a row is drawn now: its own button, or the fold it is in ("N earlier" too), or the heading of its group while that is closed. */
  const findRow = (id: string) => {
    const has = (subs: WebSubsession[], rows: PlacedRow[]) => subs.some((task) => subRailKey(task) === id) || rows.some((row) => (row.folded ?? [row.task]).some((task) => railKey(task) === id));
    const group = has(asking, []) ? "asking" : has(working, workingRows) ? "working" : has([...done, ...earlier], doneRows) ? "done" : undefined;
    if (group && folds[group].closed) return document.querySelector<HTMLElement>(`[data-rail-toggle="${group}"]`);
    const button = (attribute: string, value: string) => document.querySelector<HTMLElement>(`:not(.motion-exit) > button[${attribute}="${CSS.escape(value)}"]`);
    const commands = doneRows.find((row) => row.folded?.some((task) => railKey(task) === id));
    const fold = commands ? foldIdOf(commands) : earlier.some((task) => subRailKey(task) === id) ? EARLIER : undefined;
    return button("data-rail-row", id) ?? (fold === undefined ? null : button("data-rail-fold", fold));
  };
  useRowFocusKept(`${membership}|${workingRows.map((row) => row.key).join(" ")}|${doneRows.map((row) => row.key).join(" ")}`, findRow);
  const subMotion = (id: string, exiting: boolean, fresh: Set<string>) => exiting ? "motion-exit pointer-events-none" : fresh.has(id) ? "motion-drop" : undefined;
  const cards = (rows: Array<{ item: WebSubsession; exiting: boolean }>, appeared: Set<string>) => rows.map(({ item: task, exiting }) => card(task, subMotion(task.id, exiting, appeared)));
  const nothing = shown.asking.length + shown.working.length + shown.done.length + workingLines.length + doneLines.length + earlier.length === 0;
  const overNow = useRef<string | undefined>(undefined);
  /** The row whose view Back closes: the keyboard was on Back, which goes away with it. */
  const backTo = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (backTo.current === undefined) return;
    // Back on a sub-session's page there is no list: the page's own Back, its first button.
    const row = findRow(backTo.current) ?? document.querySelector<HTMLElement>("[data-rail-list], [data-subsession] button");
    backTo.current = undefined;
    // Not from anywhere else it is: only from the page, or a box round the list (Safari focuses no button it clicks).
    if (row && (!document.activeElement || document.activeElement.contains(row))) row.focus();
  });
  const handleBackFromTask = useCallback(() => { backTo.current = lastOpened.current && railKey(lastOpened.current); setCameBack(true); setBackToSub(overNow.current); setOpened(undefined); }, []);
  const handleBackFromSub = useCallback(() => { backTo.current = lastSub.current && subRailKey(lastSub.current); setCameBack(true); setBackToSub(undefined); setOpenedSub(undefined); }, [setOpenedSub]);
  const handleOpenTask = useCallback((task: WebTask) => setOpened({ sessionId: task.sessionId, taskId: task.taskId }), []);
  const close = onClose && <Tip label={t("closeTitle")} side="bottom"><Button data-tasks-close variant="ghost" size="icon-sm" aria-label={t("close")} onClick={onClose}
    className="max-phone:size-10 active:bg-pressed [&_svg:not([class*='size-'])]:size-5"><X strokeWidth={1.75} /></Button></Tip>;
  // Above the view: its slide-in leaves it a layer of its own, which would cover the button.
  // A sub-session's own tasks are read-only here (Stop and "to background" are the owner conversation's).
  // What the opened task started is not in the list: it is here, one level, each of them opened the same way.
  const started = openTask ? startedRows(tasks, openTask, showAmbient) : [];
  const taskView = openTask && <div className="motion-from-right relative flex min-h-0 flex-1 flex-col">
    <div className="absolute top-0 right-1 z-10">{close}</div>
    <ChunkBoundary what={t("view")} className="min-h-0 flex-1"><SubagentView key={`${openTask.sessionId}/${openTask.taskId}`} task={openTask} control={openTask.subsessionId === undefined ? control : undefined} onBack={handleBackFromTask}
      started={started.length > 0 ? <GroupRows scope={`started/${openTask.sessionId}/${openTask.taskId}`} rows={started} openFolds={openFolds} setOpenFolds={setOpenFolds} onOpen={handleOpenTask} /> : undefined} /></ChunkBoundary>
  </div>;
  const openSubId = openSub?.id;
  const work = useMemo(() => (openSubId ? subsessionWork(tasks, openSubId) : undefined), [tasks, openSubId]);
  // Under one of its own tasks the sub-session's view stays mounted, hidden: what is being written to it is still there on Back.
  const over = !!openTask && openTask.subsessionId !== undefined && openTask.subsessionId === openSub?.id;
  overNow.current = over ? openSub?.id : undefined;
  if (openSub && subsessions && (!openTask || over)) return <PlaceTitlesContext.Provider value={titles}>
    {over && taskView}
    <div className={cn("relative flex min-h-0 flex-1 flex-col", over ? "hidden" : backToSub === openSub.id && "motion-from-left")}>
      <div className="absolute top-0 right-1 z-10">{close}</div>
      <SubsessionView key={openSub.id} summary={openSub} revision={subsessions.revision} send={subsessions.send} done={subsessions.done} decisions={subsessions.decisions} choose={subsessions.choose}
        work={work && work.running > 0 ? { running: work.running, latest: work.latest, rows: <GroupRows scope={`sub/${openSub.id}`} rows={work.rows} openFolds={openFolds} setOpenFolds={setOpenFolds} onOpen={handleOpenTask} /> } : undefined}
        onBack={handleBackFromSub} />
    </div>
  </PlaceTitlesContext.Provider>;
  if (taskView) return taskView;
  return <PlaceTitlesContext.Provider value={titles}><section className={cn("flex min-h-0 flex-1 flex-col", cameBack && "motion-from-left")} aria-labelledby="tasks-heading">
    <div className="mb-1.5 flex items-center justify-between gap-3 pr-1 pl-2.5">
      <h2 id="tasks-heading" className="m-0 text-title font-semibold">{t("heading")}</h2>
      {close}
    </div>
    {ambient && <label className="mb-2.5 flex cursor-pointer items-center justify-between gap-2 px-2.5 text-meta text-muted-foreground">
      <span>{view.hiddenAmbient ? t("watchersCount", { count: view.hiddenAmbient }) : t("watchers")}</span>
      <Switch size="sm" checked={showAmbient} onCheckedChange={setShowAmbient} /></label>}
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={listGutter} data-rail-list className={cn("min-h-0 flex-1 overflow-y-auto pt-1 focus-visible:outline-offset-0", RAIL_SCROLL)} tabIndex={0} aria-label={t("list")}>
        {nothing ? <Empty className="mx-1 my-2 border-0 bg-transparent px-4 py-6 shadow-none">
          <EmptyHeader>
            <EmptyMedia variant="icon" className="size-8 rounded-lg [&_svg:not([class*='size-'])]:size-4"><ListChecks strokeWidth={1.75} /></EmptyMedia>
            <EmptyDescription className="text-meta">{t("empty")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
          : <>
            <RailGroup id="asking" label={t("subsession.asking")} fold={folds.asking} asks shown={shown.asking.length > 0}>{cards(shown.asking, fresh.asking)}</RailGroup>
            <RailGroup id="working" label={t("subsession.working")} fold={folds.working} shown={shown.working.length + workingLines.length > 0}
              after={<TaskRows lines={workingLines} openFolds={openFolds} setOpenFolds={setOpenFolds} onOpen={handleOpenTask} />}>{cards(shown.working, fresh.working)}</RailGroup>
            <RailGroup id="done" label={t("subsession.done")} fold={folds.done} shown={shown.done.length + doneLines.length + earlier.length > 0}
              after={<><TaskRows lines={doneLines} openFolds={openFolds} setOpenFolds={setOpenFolds} onOpen={handleOpenTask} />
                {earlier.length > 0 && <div className="mt-0.5"><button type="button" data-press="row" data-rail-fold={EARLIER} data-testid="subsessions-earlier" aria-expanded={showEarlier} onClick={() => setShowEarlier((old) => !old)}
                  className={FOLD_ROW}>
                  <ChevronRight aria-hidden="true" className={cn("size-3.5 shrink-0 transition-transform", showEarlier && "rotate-90")} />{t("subsession.earlier", { count: earlier.length, n: formatNumber(earlier.length) })}</button>
                  <Collapsible open={showEarlier}><CollapsibleContent>
                    <ul className="m-0 mt-0.5 list-none space-y-0.5 p-0">{earlier.map((task) => card(task))}</ul>
                  </CollapsibleContent></Collapsible></div>}</>}>{cards(shown.done, fresh.done)}</RailGroup>
          </>}
        {footer}
      </div>
      <div aria-hidden="true" className="pointer-events-none absolute top-0 right-2 left-0 h-3 bg-linear-to-t from-transparent to-(--surface)" />
    </div>
  </section></PlaceTitlesContext.Provider>;
}

/**
 * One of the rail's three groups, by state: "Needs you", "Working", "Done". Under its label the tasks in it,
 * then (`after`) the subagents and commands in that state and, under "Done", the fold of earlier days. A group
 * with nothing in it is not drawn, label and all; a closed one goes with its last row, not once that has closed up.
 */
function RailGroup({ id, label, fold, asks, shown, children, after }: { id: "asking" | "working" | "done"; label: string; fold: GroupFold; asks?: boolean; shown: boolean; children: ReactNode[]; after?: ReactNode }) {
  if (fold.closed ? fold.count === 0 : !shown) return null;
  return <div role="group" aria-labelledby={`rail-group-${id}`} className="[&+&]:mt-4" data-testid={`subsessions-${id}`}>
    <FoldingGroup id={id} label={label} fold={fold} asks={asks}>
      {children.length > 0 && <ul className="m-0 list-none space-y-0.5 p-0">{children}</ul>}
      {after}
    </FoldingGroup>
  </div>;
}

/** A row that opens or closes a fold ("N earlier", "N shell commands done"): its chevron sits in the marks' column. */
const FOLD_ROW = "flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-meta text-muted-foreground transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-offset-0";
const ROW = "flex w-full cursor-pointer gap-2 rounded-md px-2.5 py-2 text-left transition-[background-color,opacity] duration-(--motion-move) hover:bg-hover focus-visible:outline-offset-0";

/**
 * Every row of the rail is two lines, each one line: a title with a time at its end, and under it a
 * small line that starts with the state in a word. What does not fit a line fades out at its end
 * (`fade-end`, styles.css), so rows are one height and their times one column.
 */
const TITLE = "fade-end min-w-0 flex-1 text-ui font-medium";
const SMALL = "text-micro text-muted-foreground tabular-nums";
/** The state's word has its mark's colour where the mark has one: at work, failed. */
const WORD: Record<MarkStatus, string> = { running: "text-primary", active: "text-primary", queued: "", waiting: "", needsYou: "text-warn", done: "", failed: "text-failed", stopped: "" };
/** Between the parts of a row's small line. The dot is decoration; the spaces around it are what a screen reader has between the parts. */
const DOT = <> <span aria-hidden="true">·</span> </>;

/**
 * A subagent's or a command's row: its state's mark, its title with how long it ran at the end of
 * the line, and the small line: its state, what it is (`meta`: kind, model), and the step it is on
 * (`detail`). A kind and a model's name are cut to a length of their own (NAME, MODEL_NAME).
 */
function RowText({ mark, title, dim, state, time, meta, detail, place }: { mark: MarkStatus; title: ReactNode; dim: boolean; state: ReactNode; time: ReactNode; meta: ReactNode[]; detail?: ReactNode; place?: string }) {
  const parts = meta.filter((part) => part !== null && part !== undefined && part !== false);
  return <><StatusMark status={mark} />
    <span className="block min-w-0 flex-1">
      <span className="flex min-w-0 items-baseline gap-2">
        <span data-row-title className={cn(TITLE, dim && "text-muted-foreground")}>{title}</span>
        {time}</span>
      <span className={cn(SMALL, "mt-px flex min-w-0 items-baseline gap-2")}>
        <span data-row-meta className="fade-end min-w-0 flex-1">
          <span data-row-state className={cn("font-medium", WORD[mark])}>{state}</span>
          {parts.map((part, i) => <Fragment key={i}>{DOT}{part}</Fragment>)}
          {detail ? <>{DOT}<span data-row-detail>{detail}</span></> : null}</span>
        {place !== undefined ? <>{" "}<span data-row-group className={PLACE}>{place}</span></> : null}</span>
    </span></>;
}
/** Whose a row is, at the end of its small line: a project's name or a group's, cut short. */
const PLACE = "max-w-[min(9em,40%)] shrink-0 truncate";
const NAME = "inline-block max-w-[10em] truncate align-bottom";
const MODEL_NAME = "inline-block max-w-[6em] truncate align-bottom";

/** Only the elapsed clock ticks at 1 Hz (and only while the task or its children are running). */
function TaskElapsed({ task, childrenRunning, settledAt, running }: { task: WebTask; childrenRunning?: boolean; settledAt?: number; running: boolean }) {
  const now = useNow(running);
  return <span data-row-time className={cn(SMALL, "shrink-0 whitespace-nowrap")}>{formatElapsed(rowElapsed({ task, ...(childrenRunning ? { childrenRunning: true as const } : {}), ...(settledAt !== undefined ? { settledAt } : {}) }, now))}</span>;
}

/**
 * How long ago a sub-session last did something ("now", "11m", "2w"), at the end of its title's line; the moment
 * itself for a screen reader and in the row's card. One at work is active now: its record is only written when its state
 * changes, so the time there can be as old as the turn. A subagent's or a command's time is instead how long it ran.
 */
function LastActive({ at, working }: { at: number; working: boolean }) {
  const { t } = useTranslation("tasks");
  const minutes = useMinutesSince(at);
  const full = working ? t("subsession.activeNowTitle") : t("subsession.lastActive", { when: formatDate(at, { dateStyle: "medium", timeStyle: "short" }) });
  return <time data-row-last-active dateTime={working ? undefined : new Date(at).toISOString()} aria-label={full} className="shrink-0 text-micro whitespace-nowrap text-muted-foreground tabular-nums">
    {working || minutes < 1 ? t("subsession.activeNow") : formatAge(minutes)}</time>;
}

const TaskCard = memo(function TaskCard({ task, onOpen, motion, childrenRunning, settledAt, place }: { task: WebTask; onOpen: (task: WebTask) => void; motion?: string;
  /** The conversation it belongs to, by name; none for the owner's own. */ place?: string;
  childrenRunning?: boolean; settledAt?: number }) {
  const { t } = useTranslation("tasks");
  const step = lastStep(task);
  const running = task.state === "running" || !!childrenRunning;
  const shell = isShellTask(task.taskType);
  // A command line is named by its short form, in mono; one described in words reads as any other title.
  const title = !shell ? task.description || t("untitled")
    : <span data-shell-label className={isProseDescription(task.description) ? undefined : "font-mono text-meta font-normal"}>{shellLabel(task.description)}</span>;
  return <li ref={motion?.includes("motion-exit") ? measureExit : undefined} className={motion}>
    <button type="button" data-press="row" data-rail-row={railKey(task)} data-task-row={task.taskId} title={shell ? t("shellTitle", { label: shellLabel(task.description), command: task.description }) : [task.description, taskKind(task)].filter(Boolean).join("\n\n")} onClick={() => onOpen(task)} className={ROW}>
      <RowText mark={taskMark(task.state, childrenRunning)} title={title} dim={!running}
        state={running ? t("working") : stateLabel(task.state)} time={<TaskElapsed task={task} childrenRunning={childrenRunning} settledAt={settledAt} running={running} />}
        meta={[<span data-task-kind className={NAME}>{taskKind(task)}</span>,
          task.model && <span data-row-model title={task.model} className={MODEL_NAME}>{modelLabel(task.model)}</span>,
          running && task.background && <span data-testid="task-background" title={t("backgroundTitle")}>{t("backgroundTag")}</span>]}
        detail={childrenRunning && task.state !== "running" ? <span data-testid="task-children-running">{t("childrenRunning")}</span> : running ? step : undefined} place={place} />
    </button>
  </li>;
});

/**
 * A row is drawn in another list once it changes group (a task asks the owner something, is answered,
 * ends; a subagent ends), so the row the keyboard was on is taken away and focus would fall to the page.
 * This puts it on the row's new place (`find`). `groups`: changes whenever a row changes group.
 */
function useRowFocusKept(groups: string, find: (id: string) => HTMLElement | null) {
  // The row the keyboard is on as this render begins, before its element is taken away: read anew each
  // time, so a row that had focus once and lost it since (to the page, or anywhere else) is never called back.
  const focused = useRef<string | undefined>(undefined);
  const findNow = useRef(find); findNow.current = find;
  const active = typeof document === "undefined" ? undefined : document.activeElement as HTMLElement | null;
  focused.current = active?.dataset?.railRow;
  useLayoutEffect(() => {
    const id = focused.current;
    const now = document.activeElement;
    // A row that is closing up still has it, for the moment that takes.
    if (id === undefined || (now && now !== document.body && !now.closest(".motion-exit"))) return;
    findNow.current(id)?.focus();
  }, [groups]);
}

/**
 * A sub-session's row: its title with how long ago it was last active at the end of the line, and
 * the small line: its state in a word, where it runs when that is not here (a cloud, an agent CLI's
 * name), and the one thing to know (the plan step it is on; once it has ended, what came of it);
 * at the line's end its pull requests, in a few characters, and whose it is when not the main
 * conversation's: its project's name or its group's, cut short (`place`). Neither its id nor its model is
 * in the list: the row's card and the opened task have them.
 *
 * One that asks the owner something (waiting for them, or its report needs them) stands under
 * "Needs you", so its small line does not say that again: it is what is asked, in the warn colour
 * (nothing else in the rail's text has it), and to a screen reader the state and the ask as one
 * sentence. Where no pointer can hover for the rest (a touch screen) the ask has two lines.
 * Opens as a chat.
 */
export const SubsessionCard = memo(function SubsessionCard({ task, onOpen, motion, place }: { task: WebSubsession; onOpen: () => void;
  /** Its project or its group, by name; none for the main conversation's. */ place?: string;
  /** The entrance or exit it plays (the rail's lists set it). */ motion?: string }) {
  const { t } = useTranslation("tasks");
  const state = subsessionState(task);
  const open = isOpenSubsession(task);
  const asks = asksOwner(state);
  const label = subsessionStateLabel(task);
  const where = task.backend === "managed" ? <CloudMark {...cloudSpend(task)} />
    : task.agent ? <span data-row-agent className="inline-flex max-w-[8em] items-center gap-0.5 align-bottom"><AgentMark agent={task.agent} /><span className="truncate">{task.agent}</span></span> : null;
  // The long name of a state is the opened task's; the row has a word.
  const word = <span data-row-state className={cn("font-medium", WORD[subsessionMark(state)])}>
    {state === "background" ? <><span aria-hidden="true">{t("subsession.short.background")}</span><span className="sr-only">{label}</span></> : label}</span>;
  const about = rowDetail(task);
  // The card stands beside the row, its links there to press; in a window too narrow for that it is under the row and lets the pointer through to the rows it covers (so what does not fit the window is cut, not scrolled).
  const button = useRef<HTMLButtonElement>(null);
  const [beside, setBeside] = useState(true);
  const [shown, setShown] = useCardOpen(task.id);
  return <li ref={motion?.includes("motion-exit") ? measureExit : undefined} data-subsession-row={task.id} data-asks={asks || undefined} className={motion}>
    <HoverCard open={shown} onOpenChange={(next) => { if (next && button.current) setBeside(hasRoomBeside(button.current)); setShown(next); }}><HoverCardTrigger asChild><button ref={button} type="button" data-press="row" data-rail-row={subRailKey(task)} onClick={onOpen} className={ROW}>
      <StatusMark status={subsessionMark(state)} progress={task.progress} />
      <span className="block min-w-0 flex-1">
        <span className="flex min-w-0 items-baseline gap-2">
          <span data-row-title className={cn(TITLE, !open && !asks && "text-muted-foreground")}>{task.title}</span>
          <LastActive at={task.lastActivityAt} working={state === "working"} /></span>
        <span className={cn(SMALL, "mt-px flex min-w-0 items-baseline gap-2")}>
          <span data-row-meta data-lines={asks ? 2 : undefined} className="fade-end min-w-0 flex-1">
            {asks ? <Asked task={task} />
              : <>{word}{where ? <>{DOT}{where}</> : null}{about !== undefined ? <>{DOT}<span data-row-detail>{about}</span></> : null}</>}</span>
          {task.pullRequests?.length ? <PullRequestSummary list={task.pullRequests} /> : null}
          {place !== undefined ? <>{" "}<span data-row-group className={PLACE}>{place}</span></> : null}</span>
      </span>
    </button></HoverCardTrigger>
      <HoverCardContent side={beside ? "left" : "bottom"} sideOffset={beside ? 14 : 4} align="start" collisionPadding={12} hideWhenDetached data-beside={beside}
        className={beside ? undefined : "pointer-events-none w-(--radix-hover-card-trigger-width) max-w-80 overflow-y-hidden"}><RowCard task={task} tone={WORD[subsessionMark(state)]} /></HoverCardContent></HoverCard>
  </li>;
});

/** What a row says after its state: the step an open task is on, else what came of it, a report's first words without their markdown marks. */
const rowDetail = (task: WebSubsession): string | undefined => isOpenSubsession(task) ? task.step : task.result && plainWords(task.result);

/** What a row asks, in the warn colour; to a screen reader the state and the ask are one sentence. A task that only waits for the owner has its state to say. */
function Asked({ task }: { task: WebSubsession }) {
  const { t } = useTranslation("tasks");
  const label = subsessionStateLabel(task);
  const ask = subsessionAsk(task);
  return <span data-row-detail className="text-warn">
    {ask === undefined ? <span data-row-state>{label}</span>
      : <><span data-row-state className="sr-only">{t("subsession.asks", { state: label, ask })}</span><span aria-hidden="true">{ask}</span></>}</span>;
}

/** A cloud task's spend, for its cloud's hover text. */
function cloudSpend(task: WebSubsession): { spentUsd?: number; budgetUsd?: number } {
  return { ...(task.spentUsd !== undefined ? { spentUsd: task.spentUsd } : {}), ...(task.budgetUsd !== undefined ? { budgetUsd: task.budgetUsd } : {}) };
}

/** Two or more finished shell commands one task started, folded into one row; its end says whose they are when not the owner's own. Opened, the commands follow it. */
function FoldedShells({ id, count, open, onToggle, motion, place }: { id: string; count: number; open: boolean; onToggle: () => void; motion?: string; place?: string }) {
  return <li ref={motion?.includes("motion-exit") ? measureExit : undefined} className={motion}>
    <button type="button" data-press="row" data-rail-fold={id} aria-expanded={open} onClick={onToggle} className={FOLD_ROW}>
      <ChevronRight aria-hidden="true" className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")} /><span className="min-w-0 flex-1 truncate">{i18n.t("tasks:foldedShells", { count })}</span>
      {place !== undefined ? <>{" "}<span data-row-group className={cn(PLACE, "text-micro")}>{place}</span></> : null}</button>
  </li>;
}

/** A row as laid out on screen: a task's, or a fold of finished commands. */
interface Line { key: string; motion?: string; task?: WebTask; place?: string; fold?: { count: number; open: boolean; id: string };
  childrenRunning?: boolean; settledAt?: number }

const subsessionKey = (task: WebSubsession) => task.id;
/** A subagent or a command among every conversation's: ids are only unique within one. */
const railKey = (task: WebTask) => `${task.sessionId}/${task.subsessionId ?? ""}/${task.taskId}`;
const subRailKey = (task: WebSubsession) => `task/${task.id}`;
/** The fold of earlier days, among the folds (`foldIdOf`, which always has a "/"). */
const EARLIER = "earlier";
/** A fold among every conversation's. */
const foldIdOf = (row: TaskRow) => `${row.task.sessionId}/${row.task.subsessionId ?? ""}/${row.foldKey}`;
const lineKey = (row: TaskRow) => `${row.task.sessionId}/${rowKey(row)}`;
type ListedRow = TaskRow & { place?: string };
type ShownRow = { item: ListedRow; exiting: boolean; motion?: string };

/**
 * A list's rows as drawn: new ones drop in, leaving ones stay to fade and collapse. Not those that
 * went to `elsewhere` (the rail's other group): they are drawn there.
 */
function useShownRows(rows: ListedRow[], scope: string, elsewhere?: PlacedRow[]): ShownRow[] {
  const appeared = useAppeared(rows.map(lineKey), scope, true, { anywhere: elsewhere !== undefined });
  const shown = useExiting(rows, lineKey);
  const moved = new Set(elsewhere?.map(lineKey));
  return shown.filter(({ item, exiting }) => !(exiting && moved.has(lineKey(item))))
    .map((row) => ({ ...row, motion: row.exiting ? "motion-exit pointer-events-none" : appeared.has(lineKey(row.item)) ? "motion-drop" : undefined }));
}

/** The rows of one list that is not the rail's: a sub-session's own work, what an opened task started. */
function GroupRows({ scope, rows, ...rest }: { scope: string; rows: TaskRow[] } & Omit<Parameters<typeof TaskRows>[0], "lines">) {
  return <TaskRows lines={useShownRows(rows, scope)} {...rest} />;
}

/** Rows of subagents and commands, one level. A row of another conversation than the owner's ends with that conversation's name (`place`), a fold and the commands in it too. */
function TaskRows({ lines: shown, openFolds, setOpenFolds, onOpen }: {
  lines: ShownRow[]; openFolds: Record<string, boolean>;
  setOpenFolds: (update: (old: Record<string, boolean>) => Record<string, boolean>) => void; onOpen: (task: WebTask) => void }) {
  const lines = shown.flatMap(({ item: row, motion }): Line[] => {
    const key = lineKey(row);
    if (!row.folded) return [{ key, task: row.task, motion, childrenRunning: row.childrenRunning, settledAt: row.settledAt, place: row.place }];
    const foldId = foldIdOf(row);
    const open = !!openFolds[foldId];
    return [{ key, fold: { count: row.folded.length, open, id: foldId }, motion, place: row.place },
      ...(open ? row.folded.map((task) => ({ key: railKey(task), task, place: row.place })) : [])];
  });
  if (!lines.length) return null;
  return <ul className="m-0 list-none space-y-0.5 p-0 [ul+&]:mt-0.5">{lines.map((line) => line.fold
    ? <FoldedShells key={line.key} id={line.fold.id} motion={line.motion} count={line.fold.count} open={line.fold.open} place={line.place}
        onToggle={() => { const id = line.fold!.id; setOpenFolds((old) => ({ ...old, [id]: !old[id] })); }} />
    : <TaskCard key={line.key} motion={line.motion} task={line.task!} childrenRunning={line.childrenRunning} settledAt={line.settledAt} place={line.place} onOpen={onOpen} />)}</ul>;
}
