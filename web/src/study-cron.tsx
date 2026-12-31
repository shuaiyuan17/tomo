import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AlertCircle, CalendarClock, ChevronDown, Clock, Pause, Pencil, Play, Plus, Repeat, Trash2 } from "lucide-react";
import type { WebCronJob, WebSession } from "../../src/web/protocol.js";
import { isTaskSessionKey } from "../../src/sessions/keys.js";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { IconSwap } from "@/components/ui/icon-swap";
import { Reveal } from "@/components/ui/collapsible";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { ApiError, mutate } from "./api.js";
import { formatWhen, useResource } from "./study-data.js";
import { describeSchedule } from "./cron-schedule.js";
import { CronEditor } from "./cron-editor.js";
import { useFocusBack } from "./focus-back.js";
import { formatUntil } from "./scheduled.js";
import { StatusMark, type MarkStatus } from "./status-mark.js";
import { useConversationName } from "./task-name.js";
import { useNow } from "./use-now.js";
import { listMotion, measureExit, reducedMotion, useAppeared, useExiting, useToggleHeight } from "./motion.js";
import { Empty, gutter, HeaderActions, iconButton, menuRow, meta, panel, row, RowMenu, Status, type Mutator } from "./study-ui.js";
import { i18n, useTranslation } from "./i18n/index.js";
import "./i18n/ns-cron.js";

/** The Study's Cron page: scheduled jobs as rows, when each runs next and how its last run went, and pause / resume / delete behind a confirmation. */

/** How a job's last run went, when there is something to say: nothing for a job that has not run. */
function lastRun(job: WebCronJob): { label: string; tone: "ok" | "warn" | "error" } | null {
  if (job.interruptedAt) return { label: i18n.t("cron:status.interrupted"), tone: "warn" };
  if (job.lastStatus === "error") return { label: i18n.t("cron:status.error"), tone: "error" };
  if (job.lastStatus === "empty") return { label: i18n.t("cron:status.empty"), tone: "warn" };
  if (job.lastStatus === "ok") return { label: i18n.t("cron:status.ok"), tone: "ok" };
  return job.lastRunAt ? { label: i18n.t("cron:lastRun"), tone: "ok" } : null;
}

/**
 * The mark a row starts with, each state a shape of its own (status-mark.tsx): a last run that failed (a cross)
 * or was interrupted or said nothing (the "!" badge) comes before the schedule's own state, which is a dot for
 * a job with a run ahead, two bars for a paused one, the dashed ring for one with none.
 */
function jobMark(job: WebCronJob, last: ReturnType<typeof lastRun>): MarkStatus {
  if (last?.tone === "error") return "failed";
  if (last?.tone === "warn") return "needsYou";
  if (!job.enabled) return "waiting";
  return job.nextRunAt ? "active" : "queued";
}

/**
 * When a one-shot not counting down to a next run (paused, which clears it) was set for; null for any other job.
 * A time with Z or an offset, or a date alone (which the scheduler, like any JS Date, reads as midnight UTC), is an
 * instant: shown in the reader's zone, with its time. A date-time with no offset is read by the scheduler in the
 * daemon's zone, not the browser's: it is shown as written, never shifted. A relative one ("1h", counted from when
 * it was set) says nothing about when: none is shown.
 */
function setFor(job: WebCronJob): string | null {
  if (job.schedule.kind !== "at") return null;
  if (job.nextRunAt) return formatWhen(job.nextRunAt);
  const at = job.schedule.at;
  if (/(?:Z|[+-]\d{2}:?\d{2})$|^\d{4}-\d{2}-\d{2}$/i.test(at) && !Number.isNaN(Date.parse(at))) return formatWhen(Date.parse(at));
  return /^\d{4}-\d{2}-\d{2}/.test(at) ? at.replace("T", " ") : null;
}

/** A chip beside a job's name: what is not the default (paused, stops after its next run). */
const chip = "shrink-0 rounded-md bg-fill px-1.5 text-meta leading-5 whitespace-nowrap text-muted-foreground";
const LAST_TONE = { ok: undefined, warn: "text-warn", error: "text-destructive" } as const;

/** What the job asks: its first line, and the whole of it on demand (only when the line cut it). */
function Message({ text, muted }: { text: string; muted: boolean }) {
  const { t } = useTranslation("cron");
  const [open, setOpen] = useState(false);
  // More than one line is always more than the first; one line, only once laid out and found cut.
  const lines = text.trim().includes("\n");
  const [cut, setCut] = useState(false);
  const long = lines || cut;
  const ref = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || open) return;
    const measure = () => setCut(el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text, open]);
  useToggleHeight(ref, open, { clamp: true });
  return <div className="mt-0.5 flex min-w-0 items-start gap-1">
    <p ref={ref} data-cron-message className={cn("m-0 min-w-0 text-ui whitespace-pre-wrap [overflow-wrap:anywhere]", muted ? "text-muted-foreground" : "text-foreground/85", !open && "line-clamp-1")}>{text}</p>
    {long && <button type="button" data-press="icon" data-cron-more aria-expanded={open} aria-label={open ? t("messageLess") : t("messageMore")} onClick={() => setOpen((v) => !v)}
      className="relative -my-px grid size-[21px] shrink-0 place-items-center rounded-md text-muted-foreground outline-none transition-[background-color,color,scale] hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 pointer-coarse:after:absolute pointer-coarse:after:-inset-2">
      <ChevronDown className={cn("size-3.5 transition-transform", open && "rotate-180")} strokeWidth={1.75} aria-hidden="true" /></button>}
  </div>;
}

export function CronJobRow({ job, actions, highlighted, sessions, motion, editor }: { job: WebCronJob; actions?: ReactNode; highlighted?: boolean; sessions?: readonly WebSession[];
  /** A row coming in or going (`listMotion`). */ motion?: string;
  /** The job's form, open under its row. */ editor?: ReactNode }) {
  const { t } = useTranslation("cron");
  const last = lastRun(job);
  const showsNext = job.enabled && !!job.nextRunAt;
  // The shared clock, so "in 12m" counts down while the page stays open (it ticks only while a next run is shown).
  const now = useNow(showsNext);
  const at = showsNext ? null : setFor(job);
  const schedule = describeSchedule(job.schedule);
  const oneShot = job.schedule.kind === "at" || job.deleteAfterRun;
  const Icon = oneShot ? CalendarClock : Repeat;
  // The conversation by the name the rest of the app gives it; the raw key only when the catalog does not list it.
  const target = useConversationName(job.sessionKey, sessions?.find((session) => session.id === job.sessionId)?.title);
  const exiting = motion?.includes("motion-exit");
  return <li id={cronRowId(job.id)} tabIndex={-1} aria-current={highlighted ? "true" : undefined} ref={exiting ? measureExit : undefined} inert={exiting || undefined}
    className={cn("scroll-mt-4 rounded-[10px] outline-none", motion)}>
    {/* The linked job's highlight is a tint of the row that fades: a fill inside the scrolling panel, which would clip anything drawn around it. */}
    <div className={cn(row, "grid grid-cols-[14px_minmax(0,1fr)_auto_auto] items-start gap-x-3 pr-2 transition-colors hover:bg-hover @max-[640px]/study:grid-cols-[14px_minmax(0,1fr)_auto]", highlighted && "flash-row")}>
      <StatusMark status={jobMark(job, last)} />
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <h2 className={cn("m-0 min-w-0 text-body font-medium [overflow-wrap:anywhere]", !job.enabled && "text-muted-foreground")}>{job.name}</h2>
        {/* Running on schedule is the default: only a paused job (or a recurring one that stops after its next run) says so. */}
        {!job.enabled && <span className={chip}>{t("paused")}</span>}
        {job.deleteAfterRun && job.schedule.kind !== "at" && <span className={chip}>{t("oneShot")}</span>}
      </div>
      {/* Only what is known: no "—" for a next run a paused job does not have. */}
      {showsNext && <p data-cron-next className={cn(meta, "col-start-3 m-0 leading-5 whitespace-nowrap @max-[640px]/study:col-start-2 @max-[640px]/study:row-start-2 @max-[640px]/study:mt-0.5")}>
        <span className="sr-only @max-[640px]/study:not-sr-only">{t("nextRun")} </span>
        <time dateTime={new Date(job.nextRunAt!).toISOString()} title={formatWhen(job.nextRunAt)} className="text-foreground/85 tabular-nums">{formatUntil(job.nextRunAt!, now)}</time></p>}
      {actions}
      <div className="col-start-2 row-start-2 min-w-0 @max-[640px]/study:col-end-4 @max-[640px]/study:row-start-3">
        <Message text={job.message} muted={!job.enabled} />
        <div className={cn(meta, "mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5")}>
          <p data-cron-schedule className="m-0 flex min-w-0 flex-wrap items-center gap-x-1.5">
            <Icon className="size-3 shrink-0" strokeWidth={1.75} aria-hidden="true" />
            <span title={schedule.title} className={cn(schedule.raw && "font-mono")}>{schedule.text}</span>
            {at ? <span data-cron-at>· {at}</span> : null}
            {/* A dot stays with what is before it, so no line starts with one. */}
            <span aria-hidden="true">·</span>
            <span className="inline-flex min-w-0 items-baseline gap-x-1.5">
              <span data-cron-target title={target.raw || isTaskSessionKey(job.sessionKey) ? undefined : job.sessionKey} className={cn(target.raw && "font-mono", "[overflow-wrap:anywhere]")}>{target.name}</span>
              {last && <span aria-hidden="true">·</span>}</span>
          </p>
          {/* The last run only when there was one; one that went wrong in its colour. */}
          {last && <p data-cron-last={last.tone} className="m-0 flex min-w-0 items-center gap-x-1.5">
            <span className={LAST_TONE[last.tone]}>{job.lastRunAt ? t("lastAt", { status: last.label, when: formatWhen(job.lastRunAt) }) : last.label}</span></p>}
        </div>
      </div>
    </div>
    <Reveal open={!!editor}><div className={cn(panel, "mt-1 mb-3 px-3 pt-3 pb-3.5")}>{editor}</div></Reveal>
  </li>;
}

const jobKey = (job: WebCronJob) => job.id;

/** DOM id of a job's row, the target of `#study/cron/<jobId>`. */
export function cronRowId(id: string): string { return `cron-job-${id}`; }

/** How long a linked job stays highlighted. */
const HIGHLIGHT_MS = 2500;

export function CronList({ jobs, actions, focus = null, sessions, editor }: { jobs: WebCronJob[]; actions?: (job: WebCronJob) => ReactNode; focus?: string | null; sessions?: readonly WebSession[];
  /** The form open under a job's row, if any. */ editor?: (job: WebCronJob) => ReactNode }) {
  const { t } = useTranslation("cron");
  const sorted = useMemo(() => [...jobs].sort((a, b) => Number(b.enabled) - Number(a.enabled) || (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity)), [jobs]);
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const appeared = useAppeared(sorted.map(jobKey), "cron");
  const shown = useExiting(sorted, jobKey);
  const present = !!focus && jobs.some((job) => job.id === focus);
  useEffect(() => {
    if (!focus || !present) return;
    const row = document.getElementById(cronRowId(focus));
    row?.scrollIntoView?.({ block: "center", behavior: reducedMotion() ? "auto" : "smooth" });
    row?.focus({ preventScroll: true });
    setHighlighted(focus);
    const timer = setTimeout(() => setHighlighted(null), HIGHLIGHT_MS);
    return () => clearTimeout(timer);
  }, [focus, present]);
  if (!shown.length) return <Empty icon={<Clock strokeWidth={1.75} />}>{t("empty")}</Empty>;
  const paused = jobs.filter((job) => !job.enabled).length;
  return <>
    {focus && !present && <p className={cn(meta, gutter, "mt-0 mb-2")} role="status">{t("gone")}</p>}
    <p data-cron-summary className={cn(gutter, "mt-0 mb-2.5 flex flex-wrap items-baseline gap-x-1.5 text-ui text-muted-foreground tabular-nums")}>
      <span className="text-foreground">{t("summary.scheduled", { count: jobs.length - paused })}</span>
      {paused > 0 && <><span aria-hidden="true">·</span><span>{t("summary.paused", { count: paused })}</span></>}
    </p>
    <ul className="m-0 list-none p-0">{shown.map(({ item: job, exiting }) => <CronJobRow key={job.id} job={job} motion={listMotion(exiting, appeared.has(job.id))} actions={actions?.(job)} highlighted={highlighted === job.id} sessions={sessions} editor={editor?.(job)} />)}</ul>
  </>;
}

// i18n-dynamic: cron:error.*
const CRON_ERRORS: Record<string, `cron:error.${string}`> = {
  cron_changed: "cron:error.cron_changed",
  job_not_found: "cron:error.job_not_found",
  unschedulable: "cron:error.unschedulable",
  epoch_changed: "cron:error.epoch_changed",
  owner_setup_required: "cron:error.owner_setup_required",
  cron_unavailable: "cron:error.cron_unavailable",
};

type CronAction = "pause" | "resume" | "delete";
/** The job form, as `useFocusBack` finds it. */
const EDITOR = "[data-testid=cron-editor]";

/** Pause / resume / delete, each behind a confirmation naming the job. */
export function CronActions({ job, mutator, onDone, onEdit, editing }: { job: WebCronJob; mutator: Mutator; onDone: () => void;
  /** Open the job's form; absent: no Edit button. */ onEdit?: () => void; editing?: boolean }) {
  const { t } = useTranslation(["cron", "common"]);
  const [open, setOpen] = useState<CronAction | null>(null);
  // Keep the last action's copy while Radix plays its closing animation.
  const [lastAction, setLastAction] = useState<CronAction>("pause");
  const show = (action: CronAction) => { setLastAction(action); setOpen(action); };
  const [busy, setBusy] = useState(false);
  /** The refusal code (worded at render); null: none. */
  const [error, setError] = useState<string | null>(null);
  const overdueOneShot = job.schedule.kind === "at" && Date.parse(job.schedule.at) <= Date.now();
  const disabled = !mutator.bootstrap || !mutator.live;
  const confirm = async () => {
    if (!open || !mutator.bootstrap) return;
    setBusy(true); setError(null);
    try {
      await mutate(`/cron/${encodeURIComponent(job.id)}`, open === "delete" ? "DELETE" : "PATCH",
        { revision: job.revision, confirm: true, ...(open === "delete" ? {} : { enabled: open === "resume" }) }, mutator.bootstrap, mutator.refresh);
      setOpen(null); onDone();
    } catch (err) {
      const code = err instanceof ApiError ? err.code : "unavailable";
      setError(code);
      if (code === "cron_changed" || code === "epoch_changed" || code === "job_not_found") onDone();
    } finally { setBusy(false); }
  };
  const copy: Record<CronAction, { title: string; body: string; action: string }> = {
    pause: { title: t("confirm.pauseTitle", { name: job.name }), action: t("confirm.pause"), body: t("confirm.pauseBody") },
    resume: { title: t("confirm.resumeTitle", { name: job.name }), action: t("confirm.resume"),
      body: overdueOneShot ? t("confirm.resumeOverdue") : t("confirm.resumeBody") },
    delete: { title: t("confirm.deleteTitle", { name: job.name }), action: t("confirm.delete"), body: t("confirm.deleteBody") },
  };
  const toggle: CronAction = job.enabled ? "pause" : "resume";
  // The row's "…" is what opened the form and the Delete question: the focus goes back to it when either closes.
  const moreButton = useRef<HTMLButtonElement>(null);
  useFocusBack(moreButton, !!editing, EDITOR);
  useFocusBack(moreButton, open === "delete", "[role=alertdialog]");
  const shown = open ?? lastAction;
  const target = useConversationName(job.sessionKey, undefined);
  const action = cn(iconButton, "disabled:pointer-events-none disabled:opacity-50");
  return <>
    {/* The job's own control (pause, resume) stays on the row; Edit and Delete are in its menu, as on every Study list. */}
    <div className="col-start-4 row-span-2 row-start-1 -my-1 flex shrink-0 items-center gap-0.5 self-start @max-[640px]/study:col-start-3 @max-[640px]/study:row-span-1 pointer-coarse:-my-2">
      <Tip label={job.enabled ? t("pause") : t("resume")}>
        <button type="button" data-press="icon" className={action} disabled={disabled} onClick={() => show(toggle)}
          aria-label={job.enabled ? t("pauseLabel", { name: job.name }) : t("resumeLabel", { name: job.name })}><IconSwap swap={job.enabled ? "pause" : "play"}>{job.enabled ? <Pause className="size-4" strokeWidth={1.75} aria-hidden="true" /> : <Play className="size-4" strokeWidth={1.75} aria-hidden="true" />}</IconSwap></button>
      </Tip>
      <RowMenu button={moreButton} label={t("moreLabel", { name: job.name })} disabled={disabled} data-cron-more={job.id}>
        {/* Off while the form is open: its own Cancel closes it. */}
        {onEdit && <DropdownMenuItem className={menuRow} data-cron-edit="" disabled={editing} onSelect={onEdit}><Pencil strokeWidth={1.75} />{t("edit")}</DropdownMenuItem>}
        <DropdownMenuItem className={menuRow} variant="destructive" data-cron-delete="" onSelect={() => show("delete")}><Trash2 strokeWidth={1.75} />{t("delete")}</DropdownMenuItem>
      </RowMenu>
    </div>
    <AlertDialog open={open !== null} busy={busy} onOpenChange={(next) => { if (!next && !busy) { setOpen(null); setError(null); } }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{copy[shown].title}</AlertDialogTitle>
          <AlertDialogDescription>{copy[shown].body}</AlertDialogDescription>
        </AlertDialogHeader>
        <dl className={cn(panel, "m-0 grid grid-cols-[88px_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1 px-4 py-3 text-ui")}>
          <dt className={meta}>{t("schedule")}</dt><dd className="m-0 font-mono text-meta [overflow-wrap:anywhere]">{job.scheduleLabel}</dd>
          <dt className={meta}>{t("session")}</dt><dd className={cn("m-0 text-meta [overflow-wrap:anywhere]", target.raw && "font-mono")}>{target.name}</dd>
          <dt className={meta}>{t("message")}</dt><dd className="m-0 line-clamp-3 [overflow-wrap:anywhere]">{job.message}</dd>
        </dl>
        {error !== null && <Alert variant="destructive"><AlertCircle aria-hidden="true" /><AlertDescription>{t((CRON_ERRORS[error] ?? "cron:error.other") as "cron:error.other")}</AlertDescription></Alert>}
        <AlertDialogFooter>
          <AlertDialogCancel>{t("common:action.cancel")}</AlertDialogCancel>
          <AlertDialogAction disabled={busy || error !== null} onClick={() => void confirm()}
            className={cn(shown === "delete" && "bg-destructive text-primary-foreground hover:bg-destructive/90")}>{busy ? t("working") : copy[shown].action}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </>;
}

export function Cron({ reload, mutator, focus }: { reload: number; mutator: Mutator; focus: string | null }) {
  const { t } = useTranslation("cron");
  const [resource, refetch] = useResource<{ jobs: WebCronJob[] }>("/cron", reload);
  /** The job whose form is open, or "new"; one at a time. */
  const [editing, setEditing] = useState<string | null>(null);
  const writable = !!mutator.bootstrap && mutator.live;
  const done = () => { setEditing(null); refetch(); };
  const addButton = useRef<HTMLButtonElement>(null);
  useFocusBack(addButton, editing === "new", EDITOR);
  return <>
    {/* In the Study's header, beside Refresh: it opens the new job's form at the top of the list. Off while that is open: only the form's own Cancel drops what is typed. */}
    {resource.state === "ready" && <HeaderActions>
      <Button ref={addButton} variant="soft" size="sm" className="px-2.5 max-phone:h-9 pointer-coarse:h-9" disabled={!writable || editing === "new"}
        aria-expanded={editing === "new"} onClick={() => setEditing("new")}><Plus className="size-3.5" strokeWidth={2} />{t("add")}</Button>
    </HeaderActions>}
    <Status resource={resource}>{resource.state === "ready" && <>
      {!mutator.live && <p className={cn(meta, gutter, "mt-0 mb-3")}>{t("offline")}</p>}
      <Reveal open={editing === "new"} className="pb-4"><section className={cn(panel, "px-3 pt-3 pb-3.5")} aria-label={t("form.addTitle")}>
        <h2 className="m-0 mb-3.5 text-body font-medium">{t("form.addTitle")}</h2>
        <CronEditor mutator={mutator} onSaved={done} onCancel={() => setEditing(null)} />
      </section></Reveal>
      <CronList jobs={resource.value.jobs} focus={focus} sessions={mutator.bootstrap?.sessions}
        editor={(job) => editing === job.id ? <CronEditor key={job.id} job={job} mutator={mutator} onSaved={done} onCancel={() => setEditing(null)} onStale={refetch} /> : null}
        actions={(job) => <CronActions job={job} mutator={mutator} onDone={refetch} editing={editing === job.id} onEdit={() => setEditing((open) => open === job.id ? null : job.id)} />} />
    </>}</Status>
  </>;
}
