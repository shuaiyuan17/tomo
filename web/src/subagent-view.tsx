import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ArrowDownToLine, Square } from "lucide-react";
import type { SubagentBrief, SubagentPage, TaskAction, TaskOutput, WebTask } from "../../src/web/protocol.js";
import { cn } from "@/lib/utils";
import { api, ApiError } from "./api.js";
import { Text } from "./markdown.js";
import { ModelBadge } from "./model-badge.js";
import { CommandBrief, ShellPill } from "./shell-pill.js";
import { isOutputTask, isShellTask } from "./shell.js";
import { Button } from "@/components/ui/button";
import { Terminal } from "@/components/ai/terminal";
import { TurnBlock, UnreadableNote } from "./tool-calls.js";
import { followStep, groupRows, INITIAL_TRANSCRIPT, POLL_MS, transcriptReducer, viewRows,
  type TranscriptAction } from "./subagent.js";
import { stateLabel, taskKind } from "./tasks.js";
import { useToggleHeight } from "./motion.js";
import { i18n, useTranslation } from "./i18n/index.js";
import { useAgentName } from "./agent-name.js";
import { RAIL_HEADING, RAIL_SCROLL, useScrollbarInPadding } from "./rail-scroll.js";

// i18n-dynamic: tasks:control.*

/**
 * While the task runs, poll for new lines every POLL_MS (`after=<end>` reads
 * only the bytes appended since; see followStep in subagent.ts). Polling, not
 * task_progress: progress events are sparse (only some task types, summaries
 * are opt-in), while a byte-offset tail costs one small read, works across SSE
 * reconnects, and stops itself when the task ends.
 */

type Status = "loading" | "ready" | "missing" | "error" | "gone";

/** How the task view acts on a task: the owner conversation's id, and the call that does it. */
export interface TaskControl { ownerId: string | undefined; act: (task: WebTask, action: TaskAction) => Promise<boolean> }

const ACTION_FAILED = {
  stop: "tasks:control.stopFailed",
  background: "tasks:control.backgroundFailed",
} as const satisfies Record<TaskAction, string>;

/**
 * Stop, and (for a task the turn is waiting on) Move to background. Shown only for a running task
 * of the owner conversation; the row itself changes when the daemon reports the new state, so a
 * success needs no message here.
 */
function TaskControls({ task, control }: { task: WebTask; control: TaskControl }) {
  const { t } = useTranslation("tasks");
  const [busy, setBusy] = useState<TaskAction>();
  const [failed, setFailed] = useState<TaskAction>();
  const run = (action: TaskAction) => {
    setBusy(action); setFailed(undefined);
    void control.act(task, action).then((done) => { if (!done) setFailed(action); }, () => setFailed(action)).finally(() => setBusy(undefined));
  };
  return <div className="mb-2 px-1">
    <div className="flex flex-wrap items-center gap-1">
      {!task.background && <Button variant="quiet" size="xs" disabled={!!busy} onClick={() => run("background")}
        title={t("control.backgroundTitle")}>
        <ArrowDownToLine className="size-3.5" strokeWidth={1.75} />{t("control.background")}</Button>}
      <Button variant="quiet" size="xs" disabled={!!busy} onClick={() => run("stop")}>
        <Square className="size-3 fill-current" strokeWidth={1.75} />{t("control.stop")}</Button>
    </div>
    {failed && <p role="status" className="m-0 mt-1 px-1.5 text-micro leading-snug text-muted-foreground">{i18n.t(ACTION_FAILED[failed])}</p>}
  </div>;
}

/** One task: a subagent's transcript, or a shell's output tail; a running owner task can be stopped or moved to the background. */
export const SubagentView = memo(function SubagentView({ task, onBack, backLabel, control, started }: { task: WebTask; onBack: () => void; control?: TaskControl;
  /** Where Back leads, when not to the Tasks rail. */ backLabel?: string;
  /** The rows of what it started (the list has none of them), when it started anything. */ started?: ReactNode }) {
  const base = `/sessions/${task.sessionId}/tasks/${encodeURIComponent(task.taskId)}`;
  const running = task.state === "running";
  const { t } = useTranslation("tasks");
  return <section className="flex min-h-0 flex-1 flex-col" aria-labelledby="subagent-heading">
    <div className="mb-2 flex items-start gap-1.5 pr-2.5">
      <Button variant="quiet" size="sm" onClick={onBack} aria-label={backLabel ?? t("back")}
        className="gap-1 px-2">
        <ArrowLeft className="size-4" strokeWidth={1.75} />{backLabel ?? t("heading")}</Button>
    </div>
    <div className="mb-3 px-2.5">
      <h2 id="subagent-heading" className="m-0 text-prose leading-snug font-semibold text-wrap [overflow-wrap:anywhere]">{isShellTask(task.taskType) ? <ShellPill command={task.description} className="text-meta" />
        // A space, not a margin, before the badge, and plain wrapping (not the headings' "pretty", which pulls a
        // word down to keep the badge company): where the line is full the badge goes to the next one alone.
        : <>{task.description || t("untitled")}{task.model ? " " : null}<ModelBadge model={task.model} className="ml-0 align-[2px]" /></>}</h2>
      <p className="m-0 mt-0.5 text-micro text-muted-foreground">{taskKind(task)} · {running ? <><span className="shimmer">{t("working")}</span>{task.background && t("backgroundSuffix")}</> : stateLabel(task.state)}</p>
    </div>
    {running && control && task.sessionId === control.ownerId && <TaskControls task={task} control={control} />}
    {started && <section aria-label={t("started")} data-testid="task-started" className="mb-2 max-h-[32vh] shrink-0 overflow-y-auto">
      <p className={cn(RAIL_HEADING, "px-2.5")}>{t("started")}</p>{started}</section>}
    {isShellTask(task.taskType) && <CommandBrief base={base} fallback={task.description} />}
    {!isOutputTask(task.taskType) && <Brief base={base} />}
    {task.summary && running && <p className="m-0 mx-2.5 mb-2 text-meta leading-snug text-muted-foreground [overflow-wrap:anywhere]"><span className="font-medium text-foreground/80">{t("now")}</span> {task.summary}</p>}
    {isOutputTask(task.taskType) ? <OutputTail base={base} running={running} /> : <Transcript base={base} running={running} />}
  </section>;
});

function OutputTail({ base, running }: { base: string; running: boolean }) {
  const [value, setValue] = useState<TaskOutput>();
  const [status, setStatus] = useState<Status>("loading");
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const load = async () => {
      try {
        const next = await api<TaskOutput>(`${base}/output`, { signal: controller.signal });
        if (!stopped) {
          setValue((old) => (old && old.size === next.size && old.output === next.output ? old : next));
          setStatus("ready");
        }
      }
      catch (error) {
        if (stopped) return;
        if (error instanceof ApiError && error.code === "task_not_found") { setStatus("gone"); return; }
        setStatus(error instanceof ApiError && error.status === 404 ? "missing" : "error");
      }
      if (!stopped && running) timer = setTimeout(() => void load(), POLL_MS);
    };
    void load();
    return () => { stopped = true; controller.abort(); clearTimeout(timer); };
  }, [base, running]);
  // Inset like the Command card above it (mx-2.5), edge for edge and with its corners.
  return <div className="min-h-0 flex-1 overflow-y-auto px-2.5">
    {status === "gone" && <Note status="gone" />}
    {value ? <Terminal output={value.output} size={value.size} className="rounded-lg" /> : status !== "gone" && <Note status={status} />}
  </div>;
}

function Transcript({ base, running }: { base: string; running: boolean }) {
  const [state, dispatch] = useReducer(transcriptReducer, INITIAL_TRANSCRIPT);
  const stateRef = useRef(state);
  stateRef.current = state;
  const [loadingOlder, setLoadingOlder] = useState(false);
  /** The reader's open/closed choice per tool-call group (key: first tool_use id). */
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  const scroll = useRef<HTMLDivElement | null>(null);
  const gutter = useScrollbarInPadding<HTMLDivElement>();
  const scrollRef = useCallback((el: HTMLDivElement | null) => { scroll.current = el; gutter(el); }, [gutter]);
  const pinned = useRef(true);
  const restore = useRef<number | null>(null);
  const fetchPage = useCallback((query: string, signal?: AbortSignal) => api<SubagentPage>(`${base}/transcript${query}`, { signal }), [base]);
  // Updates the ref at once too, as followStep requires.
  const apply = useCallback((action: TranscriptAction) => {
    stateRef.current = transcriptReducer(stateRef.current, action);
    dispatch(action);
  }, []);
  const classify = useCallback((error: unknown) =>
    // The daemon refuses a task that left the panel (expired, crowded out,
    // hidden): "gone", so stop and keep what was read.
    error instanceof ApiError && error.code === "task_not_found" ? "gone" as const
      : error instanceof ApiError && error.status === 409 ? "reset" as const
      : error instanceof ApiError && error.status === 404 ? "missing" as const : "error" as const, []);

  const { mode, gen, status } = state;
  const isGone = status === "gone";
  useEffect(() => {
    if (mode !== "follow" || isGone) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const loop = async () => {
      const delay = await followStep({ gen, running, get: () => stateRef.current,
        apply: (action) => { if (!stopped) apply(action); },
        fetchPage: (query) => fetchPage(query, controller.signal), classify });
      if (!stopped && delay !== null) timer = setTimeout(() => void loop(), delay);
    };
    void loop();
    return () => { stopped = true; controller.abort(); clearTimeout(timer); };
  }, [fetchPage, apply, classify, running, mode, gen, isGone]);

  useLayoutEffect(() => {
    const element = scroll.current;
    if (!element) return;
    if (restore.current !== null) { element.scrollTop = element.scrollHeight - restore.current; restore.current = null; }
    else if (pinned.current && state.mode === "follow") element.scrollTop = element.scrollHeight;
  }, [state]);

  const olderAbort = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => { olderAbort.current?.abort(); }, []);
  const older = async () => {
    if (loadingOlder || !state.hasEarlier || state.status === "gone") return;
    if (stateRef.current.mode === "follow") apply({ type: "browse" });
    const { gen: browseGen, start } = stateRef.current;
    olderAbort.current?.abort();
    const controller = olderAbort.current = new AbortController();
    setLoadingOlder(true);
    try {
      const page = await fetchPage(`?before=${start}`, controller.signal);
      if (controller.signal.aborted) return;
      const element = scroll.current;
      if (element) restore.current = element.scrollHeight - element.scrollTop;
      apply({ type: "older", gen: browseGen, page });
    } catch (error) {
      if (controller.signal.aborted) return;
      const kind = classify(error);
      apply({ type: "failed", gen: browseGen, kind: kind === "reset" ? "error" : kind });
    }
    finally { if (!controller.signal.aborted) setLoadingOlder(false); }
  };
  // The aborted read does not clear "loading" itself (a newer one may be running).
  const jump = () => { olderAbort.current?.abort(); setLoadingOlder(false); pinned.current = true; apply({ type: "jump" }); };

  const agent = useAgentName();
  const { t } = useTranslation(["tasks", "common"]);
  const { rows, blocks, lastTurn } = useMemo(() => {
    const r = viewRows(state.items);
    const b = groupRows(r);
    return { rows: r, blocks: b, lastTurn: b.map((block) => block.kind).lastIndexOf("message") };
  }, [state.items]);
  const onChoice = useCallback((key: string, value: boolean) => setOpenGroups((old) => ({ ...old, [key]: value })), []);
  const gone = state.status === "gone";
  return <div ref={scrollRef} tabIndex={0} aria-label={t("transcript.label")} onScroll={() => { const e = scroll.current!; pinned.current = e.scrollHeight - e.scrollTop - e.clientHeight < 40; }}
    className={cn("min-h-0 flex-1 space-y-1 overflow-y-auto pr-2.5 pl-1", RAIL_SCROLL)}>
    {gone && <p role="status" className="m-0 mb-2 ml-1.5 rounded-lg bg-muted/70 px-2.5 py-2 text-meta text-muted-foreground">{t("transcript.goneKept")}</p>}
    {!gone && state.hasEarlier && <Button variant="outline" size="sm" className="mx-auto mb-2 flex h-7 rounded-full text-micro" disabled={loadingOlder} onClick={() => void older()}>{loadingOlder ? t("common:state.loading") : t("transcript.earlier")}</Button>}
    {state.unreadable && <UnreadableNote className="mb-2 px-1.5" />}
    {(state.status === "loading" || state.status === "missing" || state.status === "error") && !state.items.length && <Note status={state.status} />}
    {state.status === "ready" && rows.length === 0 && <p className="m-0 px-1.5 text-ui text-muted-foreground">{running ? t("transcript.nothingYet") : t("transcript.noSteps")}</p>}
    {blocks.map((block, index) => {
      const last = index === blocks.length - 1;
      if (block.kind === "text") return <div key={block.row.id} className="markdown px-1.5 py-1 text-ui! leading-relaxed"><Text>{block.row.text + (block.row.truncated ? "\n\n…" : "")}</Text></div>;
      if (block.kind === "message") return <div key={block.row.id} className="my-1.5 ml-1.5 rounded-xl bg-muted px-3 py-2">
        <p className="m-0 mb-0.5 text-micro font-medium text-muted-foreground">{t("transcript.messageFrom", { agent })}</p>
        <div className="markdown text-ui! leading-relaxed"><Text>{block.row.text + (block.row.truncated ? "\n\n…" : "")}</Text></div></div>;
      // A group is running only while it is the last block; a todo list for as long as its turn is the last one.
      const live = running && (block.kind === "todos" ? index > lastTurn : block.kind === "group" ? last : true);
      return <TurnBlock key={block.kind === "tool" || block.kind === "thinking" ? block.row.id : block.key} block={block} running={live}
        choices={openGroups} onChoice={onChoice} />;
    })}
    {!gone && state.mode === "browse" && <Button variant="secondary" size="sm" onClick={jump}
      className="sticky bottom-1 mx-auto mt-2 flex h-7 rounded-full text-micro shadow-sm">{t("transcript.jump")}</Button>}
  </div>;
}

/**
 * The prompt the subagent was given, fixed above its transcript: a few lines
 * folded, the whole text (scrollable, up to ~40% of the screen) when opened.
 */
function Brief({ base }: { base: string }) {
  const [brief, setBrief] = useState<SubagentBrief>();
  const [open, setOpen] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  useToggleHeight(body, open, { clamp: true });
  useEffect(() => {
    const controller = new AbortController();
    void api<SubagentBrief>(`${base}/brief`, { signal: controller.signal }).then(setBrief, () => {});
    return () => controller.abort();
  }, [base]);
  const { t } = useTranslation("tasks");
  if (!brief) return null;
  return <section aria-label={t("brief.heading")} className="mx-2.5 mb-2.5 rounded-lg bg-card/70 px-2.5 py-2">
    <div className="mb-1 flex items-center justify-between gap-2">
      <p className="m-0 text-micro font-medium tracking-caps text-muted-foreground uppercase">{t("brief.heading")}</p>
      <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}
        className="rounded px-1 text-micro text-muted-foreground transition-colors hover:text-foreground">{open ? t("brief.less") : t("brief.more")}</button>
    </div>
    <div ref={body} className={cn("markdown text-meta! leading-relaxed", open ? "max-h-[40vh] overflow-y-auto pr-1" : "line-clamp-3")}>
      <Text>{brief.truncated ? t("brief.truncated", { text: brief.text }) : brief.text}</Text></div>
  </section>;
}

function Note({ status }: { status: Status }) {
  const { t } = useTranslation("tasks");
  const text = status === "loading" ? t("note.loading") : status === "missing" ? t("note.missing")
    : status === "gone" ? t("note.gone") : t("note.error");
  return <p className="m-0 px-1.5 text-ui text-muted-foreground" role="status">{text}</p>;
}
