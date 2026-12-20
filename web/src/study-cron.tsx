import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AlertCircle, CalendarClock, ChevronRight, Clock, Pause, Pencil, Play, Plus, Repeat, Trash2 } from "lucide-react";
import type { WebCronJob, WebSession } from "../../src/web/protocol.js";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { IconSwap } from "@/components/ui/icon-swap";
import { Collapsible, CollapsibleContent, CollapsibleTrigger, Reveal } from "@/components/ui/collapsible";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { ApiError, mutate } from "./api.js";
import { formatWhen, useResource } from "./study-data.js";
import { describeSchedule } from "./cron-schedule.js";
import { CronEditor } from "./cron-editor.js";
import { formatUntil } from "./scheduled.js";
import { useNow } from "./use-now.js";
import { listMotion, measureExit, useAppeared, useExiting } from "./motion.js";
import { card, Empty, meta, Status, type Mutator } from "./study-ui.js";
import { i18n, useTranslation } from "./i18n/index.js";
import "./i18n/ns-cron.js";

/** The Study's Cron tab: scheduled jobs, when they last ran, and pause / resume / delete behind a confirmation. */

export function cronStatus(job: WebCronJob): { label: string; tone: "ok" | "warn" | "muted" } {
  if (job.interruptedAt) return { label: i18n.t("cron:status.interrupted"), tone: "warn" };
  if (job.lastStatus === "error") return { label: i18n.t("cron:status.error"), tone: "warn" };
  if (job.lastStatus === "empty") return { label: i18n.t("cron:status.empty"), tone: "warn" };
  if (job.lastStatus === "ok") return { label: i18n.t("cron:status.ok"), tone: "ok" };
  return { label: i18n.t("cron:status.never"), tone: "muted" };
}

export function CronJobRow({ job, actions, highlighted, sessions, motion, editor }: { job: WebCronJob; actions?: ReactNode; highlighted?: boolean; sessions?: readonly WebSession[];
  /** A row coming in or going (`listMotion`). */ motion?: string;
  /** The job's form, open in its card in place of its run state and message. */ editor?: ReactNode }) {
  const { t } = useTranslation("cron");
  const status = cronStatus(job);
  const showsNext = job.enabled && !!job.nextRunAt;
  // The shared clock, so "in 12m" counts down while the page stays open (it ticks only while a next run is shown).
  const now = useNow(showsNext);
  // A one-shot not counting down to a next run (paused, which clears it) still says when it was set for.
  // A time with Z or an offset, or a date alone (which the scheduler, like any JS Date, reads as midnight UTC), is an
  // instant: shown in the reader's zone, with its time. A date-time with no offset is read by the scheduler in the
  // daemon's zone, not the browser's: it is shown as written, never shifted. A relative one ("1h", counted from when
  // it was set) says nothing about when: none is shown.
  const at = job.schedule.kind !== "at" || showsNext ? null : job.nextRunAt ? formatWhen(job.nextRunAt)
    : /(?:Z|[+-]\d{2}:?\d{2})$|^\d{4}-\d{2}-\d{2}$/i.test(job.schedule.at) && !Number.isNaN(Date.parse(job.schedule.at)) ? formatWhen(Date.parse(job.schedule.at))
    : /^\d{4}-\d{2}-\d{2}/.test(job.schedule.at) ? job.schedule.at.replace("T", " ") : null;
  const schedule = describeSchedule(job.schedule);
  const oneShot = job.schedule.kind === "at" || job.deleteAfterRun;
  const Icon = oneShot ? CalendarClock : Repeat;
  // The conversation by the name the rest of the app gives it; the raw key only when the catalog does not list it.
  const target = sessions?.find((session) => session.id === job.sessionId)?.title;
  // Only what is known: no "—" for a run that has not happened, nor a next run of a paused job.
  const cells = [
    showsNext ? { label: t("nextRun"), value: formatUntil(job.nextRunAt!, now), title: formatWhen(job.nextRunAt) } : null,
    job.lastRunAt ? { label: t("lastRun"), value: formatWhen(job.lastRunAt) } : null,
    job.lastStatus || job.interruptedAt ? { label: t("statusLabel"), value: status.label, warn: status.tone === "warn" } : null,
  ].filter((cell) => cell !== null);
  return <li id={cronRowId(job.id)} tabIndex={-1} aria-current={highlighted ? "true" : undefined} ref={motion?.includes("motion-exit") ? measureExit : undefined} inert={motion?.includes("motion-exit") || undefined}
    className={cn(card, "scroll-mt-4 px-5 py-4", !job.enabled && "opacity-75", motion,
      // Inset: the Study panel scrolls (overflow), which clips a ring drawn outside the card.
      highlighted && "flash-card ring-2 ring-inset ring-primary/50")}>
    <Collapsible>
      <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2"><h2 className="m-0 text-[15px] font-medium">{job.name}</h2>
            {/* Running on schedule is the default: only a paused job (or a recurring one that stops after its next run) says so. */}
            {!job.enabled && <Badge variant="outline" className="rounded-md text-[11px] font-normal tracking-[0.02em]">{t("paused")}</Badge>}
            {job.deleteAfterRun && job.schedule.kind !== "at" && <Badge variant="outline" className="rounded-md text-[11px] font-normal tracking-[0.02em]">{t("oneShot")}</Badge>}</div>
          <p data-cron-schedule className={cn(meta, "mt-1 mb-0 flex flex-wrap items-center gap-x-1.5")}>
            <Icon className="size-3 shrink-0" strokeWidth={1.75} aria-hidden="true" />
            <span title={schedule.title} className={cn(schedule.raw && "font-mono")}>{schedule.text}</span>
            {at ? <span data-cron-at>· {at}</span> : null}
            <span aria-hidden="true">·</span>
            {target ? <span data-cron-target title={job.sessionKey}>{target}</span> : <span data-cron-target className="font-mono">{job.sessionKey}</span>}
          </p>
        </div>
        {actions}
      </div>
      <Reveal open={!editor}>
        {cells.length > 0 && <dl className="mt-3 mb-0 flex flex-wrap gap-x-10 gap-y-2 text-[13px]">
          {cells.map((cell) => <div key={cell.label}><dt className={meta}>{cell.label}</dt>
            <dd className={cn("m-0", "warn" in cell && cell.warn && "text-destructive")} title={"title" in cell ? cell.title : undefined}>{cell.value}</dd></div>)}
        </dl>}
        <CollapsibleTrigger className="group mt-3 flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
          <ChevronRight className="size-3.5 transition-transform group-data-[state=open]:rotate-90" />{t("message")}</CollapsibleTrigger>
        <CollapsibleContent><p className="mt-2 mb-0 rounded-lg bg-muted px-4 py-3 text-[13px] whitespace-pre-wrap [overflow-wrap:anywhere]">{job.message}</p></CollapsibleContent>
      </Reveal>
      <Reveal open={!!editor}><div className="mt-4 border-t pt-4">{editor}</div></Reveal>
    </Collapsible>
  </li>;
}

const jobKey = (job: WebCronJob) => job.id;

/** DOM id of a job's row, the target of `#study/cron/<jobId>`. */
export function cronRowId(id: string): string { return `cron-job-${id}`; }

/** How long a linked job stays highlighted. */
const HIGHLIGHT_MS = 2500;

export function CronList({ jobs, actions, focus = null, sessions, editor }: { jobs: WebCronJob[]; actions?: (job: WebCronJob) => ReactNode; focus?: string | null; sessions?: readonly WebSession[];
  /** The form open in a job's card, if any. */ editor?: (job: WebCronJob) => ReactNode }) {
  const { t } = useTranslation("cron");
  const sorted = useMemo(() => [...jobs].sort((a, b) => Number(b.enabled) - Number(a.enabled) || (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity)), [jobs]);
  const [highlighted, setHighlighted] = useState<string | null>(null);
  // A job added while the list is open rises in; one deleted fades and the list closes up.
  const appeared = useAppeared(sorted.map(jobKey), "cron");
  const shown = useExiting(sorted, jobKey);
  const present = !!focus && jobs.some((job) => job.id === focus);
  // Scroll to and briefly highlight the linked job once it is listed.
  useEffect(() => {
    if (!focus || !present) return;
    const row = document.getElementById(cronRowId(focus));
    const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    row?.scrollIntoView?.({ block: "center", behavior: reduced ? "auto" : "smooth" });
    row?.focus({ preventScroll: true });
    setHighlighted(focus);
    const timer = setTimeout(() => setHighlighted(null), HIGHLIGHT_MS);
    return () => clearTimeout(timer);
  }, [focus, present]);
  if (!shown.length) return <Empty icon={<Clock strokeWidth={1.75} />}>{t("empty")}</Empty>;
  return <>
    {focus && !present && <p className={cn(meta, "mt-0 mb-3")} role="status">{t("gone")}</p>}
    <ul className="m-0 list-none space-y-3 p-0">{shown.map(({ item: job, exiting }) => <CronJobRow key={job.id} job={job} motion={listMotion(exiting, appeared.has(job.id))} actions={actions?.(job)} highlighted={highlighted === job.id} sessions={sessions} editor={editor?.(job)} />)}</ul>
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
  // The form closing takes the focus with it: back to the button that opened it, unless it went somewhere on purpose.
  const editButton = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);
  useEffect(() => {
    // (The form fades out still mounted: a field in it may hold the focus until it is gone.)
    const active = document.activeElement;
    if (wasEditing.current && !editing && (!active || active === document.body || !active.isConnected || !!active.closest("[data-testid=cron-editor]"))) editButton.current?.focus({ preventScroll: true });
    wasEditing.current = !!editing;
  }, [editing]);
  const shown = open ?? lastAction;
  const iconButton = "size-8 rounded-lg text-muted-foreground max-phone:size-10 hover:bg-foreground/[0.07] hover:text-foreground";
  return <>
    <div className="flex shrink-0 items-center gap-1">
      {onEdit && <Tip label={t("edit")}>
        <Button ref={editButton} type="button" variant="ghost" size="icon" className={cn(iconButton, editing && "bg-foreground/[0.07] text-foreground")} disabled={disabled} onClick={onEdit}
          aria-label={t("editLabel", { name: job.name })} aria-expanded={editing ?? false}><Pencil strokeWidth={1.75} /></Button>
      </Tip>}
      <Tip label={job.enabled ? t("pause") : t("resume")}>
        <Button type="button" variant="ghost" size="icon" className={iconButton} disabled={disabled} onClick={() => show(toggle)}
          aria-label={job.enabled ? t("pauseLabel", { name: job.name }) : t("resumeLabel", { name: job.name })}><IconSwap swap={job.enabled ? "pause" : "play"}>{job.enabled ? <Pause strokeWidth={1.75} /> : <Play strokeWidth={1.75} />}</IconSwap></Button>
      </Tip>
      <Tip label={t("delete")}>
        <Button type="button" variant="ghost" size="icon" className={cn(iconButton, "hover:text-destructive")} disabled={disabled} onClick={() => show("delete")}
          aria-label={t("deleteLabel", { name: job.name })}><Trash2 strokeWidth={1.75} /></Button>
      </Tip>
    </div>
    <AlertDialog open={open !== null} busy={busy} onOpenChange={(next) => { if (!next && !busy) { setOpen(null); setError(null); } }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{copy[shown].title}</AlertDialogTitle>
          <AlertDialogDescription>{copy[shown].body}</AlertDialogDescription>
        </AlertDialogHeader>
        <dl className="m-0 grid grid-cols-[88px_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1 rounded-xl bg-muted px-4 py-3 text-[13px]">
          <dt className={meta}>{t("schedule")}</dt><dd className="m-0 font-mono text-xs [overflow-wrap:anywhere]">{job.scheduleLabel}</dd>
          <dt className={meta}>{t("session")}</dt><dd className="m-0 font-mono text-xs [overflow-wrap:anywhere]">{job.sessionKey}</dd>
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
  return <Status resource={resource}>{resource.state === "ready" && <>
    {!mutator.live && <p className={cn(meta, "mt-0 mb-3")}>{t("offline")}</p>}
    {/* The button and the new job's form take each other's place. */}
    <Reveal open={editing !== "new"} className="pb-3"><Button variant="outline" size="sm" className="h-8 rounded-lg px-3 text-[12px] max-phone:h-10" disabled={!writable}
      onClick={() => setEditing("new")}><Plus className="size-3.5" />{t("add")}</Button></Reveal>
    <Reveal open={editing === "new"} className="pb-3"><section className={cn(card, "px-5 py-4")} aria-label={t("form.addTitle")}>
      <h2 className="m-0 mb-4 text-[15px] font-medium">{t("form.addTitle")}</h2>
      <CronEditor mutator={mutator} onSaved={done} onCancel={() => setEditing(null)} />
    </section></Reveal>
    <CronList jobs={resource.value.jobs} focus={focus} sessions={mutator.bootstrap?.sessions}
      editor={(job) => editing === job.id ? <CronEditor key={job.id} job={job} mutator={mutator} onSaved={done} onCancel={() => setEditing(null)} onStale={refetch} /> : null}
      actions={(job) => <CronActions job={job} mutator={mutator} onDone={refetch} editing={editing === job.id} onEdit={() => setEditing((open) => open === job.id ? null : job.id)} />} />
  </>}</Status>;
}
