import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronRight, ListChecks, X } from "lucide-react";
import type { WebSession, WebSubsession, WebTask } from "../../src/web/protocol.js";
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
import { type TaskRow, type TreeGuide, buildTaskView, subsessionWork, formatElapsed, lastStep, modelLabel, railSections, rowElapsed, stateLabel, taskKind, treeGuides } from "./tasks.js";
import { i18n, useTranslation } from "./i18n/index.js";
import { formatAge, formatDate, formatNumber } from "./i18n/format.js";
import { asksOwner, isOpenSubsession, railSubsessionSplit, subsessionAsk, subsessionPlace, subsessionState, subsessionStateLabel, useToday } from "./subsessions.js";
import { SubsessionView, type SubsessionDone, type SubsessionSend } from "./subsession-view.js";
import { StatusMark, subsessionMark, taskMark, type MarkStatus } from "./status-mark.js";
import { PullRequestSummary } from "./pull-requests.js";
import { plainWords } from "./left-facts.js";
import { RowCard, hasRoomBeside, useCardOpen } from "./row-card.js";
import { AgentMark, CloudMark } from "./model-badge.js";
import { RAIL_HEADING, RAIL_SCROLL, useScrollbarInPadding } from "./rail-scroll.js";
import { useMinutesSince, useNow } from "./use-now.js";

const loadSubagentView = chunk(() => import("./subagent-view.js"));
const SubagentView = lazyView(loadSubagentView, (m) => m.SubagentView);

/** `revision`: an open chat re-reads on it. */
export interface RailSubsessions { tasks: WebSubsession[]; revision: number; send?: SubsessionSend; done?: SubsessionDone }

/** The list offers nothing to act on; an opened task of the owner conversation can be stopped or backgrounded (`control`). */
export function TasksPanel({ tasks, sessions, onClose, footer, control, subsessions, openedSub: openedFromOutside, openSubRequest, onOpenSub, project }: { tasks: WebTask[]; sessions: WebSession[]; onClose?: () => void; footer?: ReactNode; control?: TaskControl; subsessions?: RailSubsessions;
  /** The project whose conversation is open (its session id): the sub-sessions listed are its own, the owner's others folded under them. */
  project?: string;
  /** When the page keeps it (a card's "Open task"); otherwise the rail keeps its own. */
  openedSub?: string; onOpenSub?: (id: string | undefined) => void;
  /** Asking again for the one already open still brings it to the front. */
  openSubRequest?: number }) {
  const { t, i18n: { language } } = useTranslation("tasks");
  const [showAmbient, setShowAmbient] = useState(false);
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
  /** The groups' own tasks start folded each time the rail opens: they are the groups' work, not the owner's. */
  const [showGroups, setShowGroups] = useState(false);
  const [showElsewhere, setShowElsewhere] = useState(false);
  const projectTitle = project !== undefined ? sessions.find((s) => s.id === project)?.title : undefined;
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
  const { own: subs, asking, rest, elsewhere, inGroups } = useMemo(() => railSubsessionSplit(subsessions?.tasks ?? [], today, project), [subsessions?.tasks, today, project]);
  const sections = useMemo(() => railSections(view.groups, !!subsessions?.tasks.length), [view.groups, subsessions?.tasks.length]);
  const askingIds = useMemo(() => asking.map((task) => task.id), [asking]);
  // Only a row that moves while the rail is looked at animates, not the list as it first comes.
  const listed = (subsessions?.tasks.length ?? 0) > 0;
  const arrived = useAppeared(askingIds, "asking", listed, { anywhere: true });
  const settled = useAppeared(useMemo(() => rest.map((task) => task.id), [rest]), "subsessions", listed, { anywhere: true });
  // A row that changed group is not also left behind to close up where it was.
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
  // Above the view: its slide-in leaves it a layer of its own, which would cover the button.
  // A sub-session's own tasks are read-only here (Stop and "to background" are the owner conversation's).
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
        work={work && work.running > 0 ? { running: work.running, latest: work.latest, rows: <GroupRows sessionId={`sub/${openSub.id}`} rows={work.rows} openFolds={openFolds} setOpenFolds={setOpenFolds} onOpen={handleOpenTask} /> } : undefined}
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
        {sections.length === 0 ? <Empty className="mx-1 my-2 border-0 bg-transparent px-4 py-6 shadow-none">
          <EmptyHeader>
            <EmptyMedia variant="icon" className="size-8 rounded-lg [&_svg:not([class*='size-'])]:size-4"><ListChecks strokeWidth={1.75} /></EmptyMedia>
            <EmptyDescription className="text-[12.5px]">{t("empty")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
          : <>
            {answered.length > 0 && <div className="mb-4" data-testid="subsessions-asking">
              <GroupHeading>{t("subsession.asking")}</GroupHeading>
              <ul className="m-0 list-none space-y-0.5 p-0">
                {answered.map(({ item: task, exiting }) => <SubsessionCard key={task.id} task={task} here={project} motion={subMotion(task.id, exiting, arrived)} onOpen={() => setOpenedSub(task.id)} />)}
              </ul>
            </div>}
            {sections.map((group) => group === "subsessions" ? <Fragment key="subsessions">{(leaving.length > 0 || subs.earlier.length > 0) && <div className="[&+&]:mt-4" data-testid="subsessions">
            <GroupHeading>{projectTitle !== undefined ? t("subsession.groupOf", { project: projectTitle }) : t("subsession.group")}</GroupHeading>
            <ul className="m-0 list-none space-y-0.5 p-0">
              {leaving.map(({ item: task, exiting }) => <SubsessionCard key={task.id} task={task} here={project} motion={subMotion(task.id, exiting, settled)} onOpen={() => setOpenedSub(task.id)} />)}
              {subs.earlier.length > 0 && <li><button type="button" data-press="row" data-testid="subsessions-earlier" aria-expanded={showEarlier} onClick={() => setShowEarlier((old) => !old)}
                className={FOLD_ROW}>
                <ChevronRight aria-hidden="true" className={cn("size-3.5 shrink-0 transition-transform", showEarlier && "rotate-90")} />{t("subsession.earlier", { count: subs.earlier.length, n: formatNumber(subs.earlier.length) })}</button>
                <Collapsible open={showEarlier}><CollapsibleContent>
                  <ul className="m-0 mt-0.5 list-none space-y-0.5 p-0">
                    {subs.earlier.map((task) => <SubsessionCard key={task.id} task={task} here={project} onOpen={() => setOpenedSub(task.id)} />)}
                  </ul>
                </CollapsibleContent></Collapsible></li>}
            </ul>
          </div>}
          {elsewhere.length > 0 && <div className="[&+&]:mt-4" data-testid="subsessions-elsewhere">
            <button type="button" data-press="row" data-testid="subsessions-elsewhere-toggle" aria-expanded={showElsewhere} onClick={() => setShowElsewhere((old) => !old)}
              className={cn(RAIL_HEADING, "flex w-full cursor-pointer items-center gap-1 rounded-md px-2.5 text-left transition-colors hover:text-foreground focus-visible:outline-offset-0")}>
              <ChevronRight aria-hidden="true" className={cn("-ml-0.5 size-3 shrink-0 transition-transform", showElsewhere && "rotate-90")} />{t("subsession.elsewhere", { count: elsewhere.length, n: formatNumber(elsewhere.length) })}</button>
            <Collapsible open={showElsewhere}><CollapsibleContent>
              <ul className="m-0 list-none space-y-0.5 p-0">
                {elsewhere.map((task) => <SubsessionCard key={task.id} task={task} here={project} onOpen={() => setOpenedSub(task.id)} />)}
              </ul>
            </CollapsibleContent></Collapsible>
          </div>}
          {inGroups.length > 0 && <div className="[&+&]:mt-4" data-testid="subsessions-groups">
            <button type="button" data-press="row" data-testid="subsessions-groups-toggle" aria-expanded={showGroups} onClick={() => setShowGroups((old) => !old)}
              className={cn(RAIL_HEADING, "flex w-full cursor-pointer items-center gap-1 rounded-md px-2.5 text-left transition-colors hover:text-foreground focus-visible:outline-offset-0")}>
              <ChevronRight aria-hidden="true" className={cn("-ml-0.5 size-3 shrink-0 transition-transform", showGroups && "rotate-90")} />{t("subsession.inGroups", { count: inGroups.length, n: formatNumber(inGroups.length) })}</button>
            <Collapsible open={showGroups}><CollapsibleContent>
              <ul className="m-0 list-none space-y-0.5 p-0">
                {inGroups.map((task) => <SubsessionCard key={task.id} task={task} here={project} onOpen={() => setOpenedSub(task.id)} />)}
              </ul>
            </CollapsibleContent></Collapsible>
          </div>}</Fragment> : <div className="[&+&]:mt-4" key={group.sessionId}>
            <GroupHeading tag={group.kind === "group" ? t("groupTag") : undefined}>{group.title}</GroupHeading>
            <GroupRows sessionId={group.sessionId} rows={group.rows} openFolds={openFolds} setOpenFolds={setOpenFolds}
              onOpen={handleOpenTask} />
          </div>)}
          </>}
        {footer}
      </div>
      <div aria-hidden="true" className="pointer-events-none absolute top-0 right-2 left-0 h-3 bg-linear-to-t from-transparent to-(--surface)" />
    </div>
  </section>;
}

/** Each level of nesting steps in this far. */
const INDENT = 16;
/** Where the line of `level` runs, measured from the left edge of a row at `depth`: under the middle of its parent's mark. */
const lineX = (level: number, depth: number) => (level - depth) * INDENT + 1;

/** A section's label: the conversation its tasks belong to, or "Sub-sessions". One line; a long group name is cut (its `tag` never is), and whole in its tooltip. */
function GroupHeading({ children, tag }: { children: ReactNode; tag?: string }) {
  const text = useRef<HTMLSpanElement>(null);
  return <p data-rail-group className={cn(RAIL_HEADING, "flex min-w-0 px-2.5")}>
    <span ref={text} className="truncate" onMouseEnter={() => { const el = text.current; if (el) el.title = el.scrollWidth > el.clientWidth ? el.textContent ?? "" : ""; }}>{children}</span>
    {tag && <span className="shrink-0 whitespace-pre">{tag}</span>}</p>;
}

/** A row that opens or closes a fold ("N earlier", "N shell commands done"): its chevron sits in the marks' column. */
const FOLD_ROW = "flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-offset-0";
const ROW = "flex w-full cursor-pointer gap-2 rounded-md px-2.5 py-2 text-left transition-[background-color,opacity] duration-200 hover:bg-foreground/[0.06] focus-visible:outline-offset-0";

/**
 * Every row of the rail is two lines, each one line: a title with a time at its end, and under it a
 * small line that starts with the state in a word. What does not fit a line fades out at its end
 * (`fade-end`, styles.css), so rows are one height and their times one column.
 */
const TITLE = "fade-end min-w-0 flex-1 text-[13px] leading-normal font-medium";
const SMALL = "text-[11px] leading-normal text-muted-foreground tabular-nums";
/** The state's word has its mark's colour where the mark has one: at work, failed. */
const WORD: Record<MarkStatus, string> = { running: "text-primary", active: "text-primary", queued: "", waiting: "", needsYou: "text-warn", done: "", failed: "text-failed", stopped: "" };
/** Between the parts of a row's small line. The dot is decoration; the spaces around it are what a screen reader has between the parts. */
const DOT = <> <span aria-hidden="true">·</span> </>;

/**
 * A subagent's or a command's row: its state's mark, its title with how long it ran at the end of
 * the line, and the small line: its state, what it is (`meta`: kind, model), and the step it is on
 * (`detail`). A kind and a model's name are cut to a length of their own (NAME, MODEL_NAME).
 */
function RowText({ mark, title, dim, state, time, meta, detail }: { mark: MarkStatus; title: ReactNode; dim: boolean; state: ReactNode; time: ReactNode; meta: ReactNode[]; detail?: ReactNode }) {
  const parts = meta.filter((part) => part !== null && part !== undefined && part !== false);
  return <><StatusMark status={mark} />
    <span className="block min-w-0 flex-1">
      <span className="flex min-w-0 items-baseline gap-2">
        <span data-row-title className={cn(TITLE, dim && "text-muted-foreground")}>{title}</span>
        {time}</span>
      <span data-row-meta className={cn(SMALL, "fade-end mt-px block min-w-0")}>
        <span data-row-state className={cn("font-medium", WORD[mark])}>{state}</span>
        {parts.map((part, i) => <Fragment key={i}>{DOT}{part}</Fragment>)}
        {detail ? <>{DOT}<span data-row-detail>{detail}</span></> : null}</span>
    </span></>;
}
const NAME = "inline-block max-w-[10em] truncate align-bottom";
const MODEL_NAME = "inline-block max-w-[6em] truncate align-bottom";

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
  return <time data-row-last-active dateTime={working ? undefined : new Date(at).toISOString()} aria-label={full} className="shrink-0 text-[11px] leading-normal whitespace-nowrap text-muted-foreground tabular-nums">
    {working || minutes < 1 ? t("subsession.activeNow") : formatAge(minutes)}</time>;
}

const TaskCard = memo(function TaskCard({ task, depth, guide, onOpen, motion, childrenRunning, settledAt }: { task: WebTask; depth: number; guide?: TreeGuide; onOpen: (task: WebTask) => void; motion?: string;
  childrenRunning?: boolean; settledAt?: number }) {
  const { t } = useTranslation("tasks");
  const step = lastStep(task);
  const running = task.state === "running" || !!childrenRunning;
  const shell = isShellTask(task.taskType);
  // A command line is named by its short form, in mono; one described in words reads as any other title.
  const title = !shell ? task.description || t("untitled")
    : <span data-shell-label className={isProseDescription(task.description) ? undefined : "font-mono text-[12px] font-normal"}>{shellLabel(task.description)}</span>;
  return <li ref={motion?.includes("motion-exit") ? measureExit : undefined} style={{ marginLeft: depth * INDENT }} className={cn("relative", motion)}>
    <button type="button" data-press="row" data-task-row={task.taskId} title={shell ? t("shellTitle", { label: shellLabel(task.description), command: task.description }) : [task.description, taskKind(task)].filter(Boolean).join("\n\n")} onClick={() => onOpen(task)} className={ROW}>
      <RowText mark={taskMark(task.state, childrenRunning)} title={title} dim={!running}
        state={running ? t("working") : stateLabel(task.state)} time={<TaskElapsed task={task} childrenRunning={childrenRunning} settledAt={settledAt} running={running} />}
        meta={[<span data-task-kind className={NAME}>{taskKind(task)}</span>,
          task.model && <span data-row-model title={task.model} className={MODEL_NAME}>{modelLabel(task.model)}</span>,
          running && task.background && <span data-testid="task-background" title={t("backgroundTitle")}>{t("backgroundTag")}</span>]}
        detail={childrenRunning && task.state !== "running" ? <span data-testid="task-children-running">{t("childrenRunning")}</span> : running ? step : undefined} />
    </button>
    {guide && <TreeLines depth={depth} guide={guide} elbowY={18} />}
  </li>;
});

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

/** The place a row names: none for a task of the project whose page this is. */
function placeNamed(task: WebSubsession, here: string | undefined): string | undefined {
  return here !== undefined && task.parent?.sessionId === here ? undefined : subsessionPlace(task)?.name;
}

/**
 * A sub-session's row: its title with how long ago it was last active at the end of the line, and
 * the small line: its state in a word, where it runs when that is not here (a cloud, an agent CLI's
 * name), and the one thing to know (the plan step it is on; once it has ended, what came of it);
 * at the line's end its pull requests, in a few characters, and its id. The model is not in the
 * list: the row's card and the opened task have it.
 *
 * One that asks the owner something (waiting for them, or its report needs them) stands under
 * "Needs you", so its small line does not say that again: it is what is asked, in the warn colour
 * (nothing else in the rail's text has it), and to a screen reader the state and the ask as one
 * sentence. Where no pointer can hover for the rest (a touch screen) the ask has two lines.
 * A group's task names its group before all else. Opens as a chat.
 */
export const SubsessionCard = memo(function SubsessionCard({ task, onOpen, motion, here }: { task: WebSubsession; onOpen: () => void;
  /** The project whose page the rail is on (its session id): its own tasks do not name it again under its heading. */ here?: string;
  /** The entrance or exit it plays (the rail's lists set it). */ motion?: string }) {
  const { t } = useTranslation("tasks");
  const state = subsessionState(task);
  const open = isOpenSubsession(task);
  const asks = asksOwner(state);
  const label = subsessionStateLabel(task);
  const where = task.backend === "managed" ? <CloudMark {...cloudSpend(task)} />
    : task.agent ? <span data-row-agent className="inline-flex max-w-[8em] items-center gap-0.5 align-bottom"><AgentMark agent={task.agent} /><span className="truncate">{task.agent}</span></span> : null;
  // A group's task names its group (its chat's name), a project's its project, cut short, and shorter before an ask, which needs the room; whole in the row's card.
  const groupName = placeNamed(task, here);
  const group = groupName !== undefined ? <span data-row-group className={cn("inline-block truncate align-bottom font-medium", asks ? "max-w-[5em]" : "max-w-[9em]")}>{groupName}</span> : null;
  // The long name of a state is the opened task's; the row has a word.
  const word = <span data-row-state className={cn("font-medium", WORD[subsessionMark(state)])}>
    {state === "background" ? <><span aria-hidden="true">{t("subsession.short.background")}</span><span className="sr-only">{label}</span></> : label}</span>;
  const about = rowDetail(task);
  // The card stands beside the row, its links there to press; in a window too narrow for that it is under the row and lets the pointer through to the rows it covers (so what does not fit the window is cut, not scrolled).
  const button = useRef<HTMLButtonElement>(null);
  const [beside, setBeside] = useState(true);
  const [shown, setShown] = useCardOpen(task.id);
  return <li ref={motion?.includes("motion-exit") ? measureExit : undefined} data-subsession-row={task.id} data-asks={asks || undefined} className={motion}>
    <HoverCard open={shown} onOpenChange={(next) => { if (next && button.current) setBeside(hasRoomBeside(button.current)); setShown(next); }}><HoverCardTrigger asChild><button ref={button} type="button" data-press="row" onClick={onOpen} className={ROW}>
      <StatusMark status={subsessionMark(state)} progress={task.progress} />
      <span className="block min-w-0 flex-1">
        <span className="flex min-w-0 items-baseline gap-2">
          <span data-row-title className={cn(TITLE, !open && !asks && "text-muted-foreground")}>{task.title}</span>
          <LastActive at={task.lastActivityAt} working={state === "working"} /></span>
        <span className={cn(SMALL, "mt-px flex min-w-0 items-baseline gap-2")}>
          <span data-row-meta data-lines={asks ? 2 : undefined} className="fade-end min-w-0 flex-1">
            {asks ? <>{group}{group ? DOT : null}<Asked task={task} /></>
              : <>{word}{group ? <>{DOT}{group}</> : null}{where ? <>{DOT}{where}</> : null}{about !== undefined ? <>{DOT}<span data-row-detail>{about}</span></> : null}</>}</span>
          {task.pullRequests?.length ? <PullRequestSummary list={task.pullRequests} /> : null}
          <span data-subsession-id className="shrink-0 font-mono text-[10.5px] leading-none">{task.id}</span></span>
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
