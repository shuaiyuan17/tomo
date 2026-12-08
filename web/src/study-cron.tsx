import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChevronRight, Pause, Play, Trash2 } from "lucide-react";
import type { WebCronJob } from "../../src/web/protocol.js";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import { ApiError, mutate } from "./api.js";
import { trapTab } from "./layers.js";
import { useMountedFor } from "./motion.js";
import { formatWhen, useResource } from "./study-data.js";
import { card, Empty, meta, Status, type Mutator } from "./study-ui.js";
import { i18n, useTranslation } from "./i18n/index.js";

/** The Study's Cron tab: scheduled jobs, when they last ran, and pause / resume / delete behind a confirmation. */

export function cronStatus(job: WebCronJob): { label: string; tone: "ok" | "warn" | "muted" } {
  if (job.interruptedAt) return { label: i18n.t("cron:status.interrupted"), tone: "warn" };
  if (job.lastStatus === "error") return { label: i18n.t("cron:status.error"), tone: "warn" };
  if (job.lastStatus === "empty") return { label: i18n.t("cron:status.empty"), tone: "warn" };
  if (job.lastStatus === "ok") return { label: i18n.t("cron:status.ok"), tone: "ok" };
  return { label: i18n.t("cron:status.never"), tone: "muted" };
}

export function CronJobRow({ job, actions, highlighted }: { job: WebCronJob; actions?: ReactNode; highlighted?: boolean }) {
  const { t } = useTranslation("cron");
  const status = cronStatus(job);
  return <li id={cronRowId(job.id)} tabIndex={-1} aria-current={highlighted ? "true" : undefined}
    className={cn(card, "scroll-mt-4 px-5 py-4", !job.enabled && "opacity-75",
      // Inset: the Study panel scrolls (overflow), which clips a ring drawn outside the card.
      highlighted && "flash-card ring-2 ring-inset ring-primary/50")}>
    <Collapsible>
      <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2"><h2 className="m-0 text-[15px] font-medium">{job.name}</h2>
            <Badge variant={job.enabled ? "secondary" : "outline"} className="rounded-md text-[10px] font-normal tracking-[0.02em]">{job.enabled ? t("enabled") : t("paused")}</Badge>
            {job.deleteAfterRun && <Badge variant="outline" className="rounded-md text-[10px] font-normal tracking-[0.02em]">{t("oneShot")}</Badge>}</div>
          <p className={cn(meta, "mt-1 mb-0")}>{job.scheduleLabel} · {job.sessionKey}</p>
        </div>
        {actions}
      </div>
      <dl className="mt-3 mb-0 grid grid-cols-3 gap-3 text-[13px] max-phone:grid-cols-1">
        <div><dt className={meta}>{t("nextRun")}</dt><dd className="m-0">{job.enabled ? formatWhen(job.nextRunAt) : "—"}</dd></div>
        <div><dt className={meta}>{t("lastRun")}</dt><dd className="m-0">{formatWhen(job.lastRunAt)}</dd></div>
        <div><dt className={meta}>{t("statusLabel")}</dt><dd className={cn("m-0", status.tone === "warn" && "text-destructive")}>{status.label}</dd></div>
      </dl>
      <CollapsibleTrigger className="group mt-3 flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
        <ChevronRight className="size-3.5 transition-transform group-data-[state=open]:rotate-90" />{t("message")}</CollapsibleTrigger>
      <CollapsibleContent><p className="mt-2 mb-0 rounded-lg bg-muted px-4 py-3 text-[13px] whitespace-pre-wrap [overflow-wrap:anywhere]">{job.message}</p></CollapsibleContent>
    </Collapsible>
  </li>;
}

/** DOM id of a job's row, the target of `#study/cron/<jobId>`. */
export function cronRowId(id: string): string { return `cron-job-${id}`; }

/** How long a linked job stays highlighted. */
const HIGHLIGHT_MS = 2500;

export function CronList({ jobs, actions, focus = null }: { jobs: WebCronJob[]; actions?: (job: WebCronJob) => ReactNode; focus?: string | null }) {
  const { t } = useTranslation("cron");
  const sorted = useMemo(() => [...jobs].sort((a, b) => Number(b.enabled) - Number(a.enabled) || (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity)), [jobs]);
  const [highlighted, setHighlighted] = useState<string | null>(null);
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
  if (!jobs.length) return <Empty>{t("empty")}</Empty>;
  return <>
    {focus && !present && <p className={cn(meta, "mt-0 mb-3")} role="status">{t("gone")}</p>}
    <ul className="m-0 list-none space-y-3 p-0">{sorted.map((job) => <CronJobRow key={job.id} job={job} actions={actions?.(job)} highlighted={highlighted === job.id} />)}</ul>
  </>;
}

// i18n-dynamic: cron:error.*
const CRON_ERRORS: Record<string, `cron:error.${string}`> = {
  cron_changed: "cron:error.cron_changed",
  job_not_found: "cron:error.job_not_found",
  unschedulable: "cron:error.unschedulable",
  epoch_changed: "cron:error.epoch_changed",
  cron_unavailable: "cron:error.cron_unavailable",
};

type CronAction = "pause" | "resume" | "delete";

/** Pause / resume / delete, each behind a confirmation naming the job. */
export function CronActions({ job, mutator, onDone }: { job: WebCronJob; mutator: Mutator; onDone: () => void }) {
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
  const shown = open ?? lastAction;
  const closeDialog = () => { if (!busy) { setOpen(null); setError(null); } };
  const motion = useMountedFor(open !== null, 180);
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const descId = useId();
  // CSP-safe modal confirm (no Radix AlertDialog / react-remove-scroll inline <style>): the page behind is inert,
  // Escape closes, Tab stays inside, and closing hands focus back. The portal mounts a render after `open` (useMountedFor).
  const closeRef = useRef(closeDialog);
  closeRef.current = closeDialog;
  const active = open !== null && motion.mounted;
  useEffect(() => {
    if (!active) return;
    const previous = document.activeElement as HTMLElement | null;
    const page = document.getElementById("root");
    page?.setAttribute("inert", "");
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); closeRef.current(); return; }
      if (event.key === "Tab" && dialogRef.current) trapTab(dialogRef.current, event);
    };
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("keydown", onKey); page?.removeAttribute("inert"); previous?.focus(); };
  }, [active]);
  // While the request runs both buttons are disabled, so the dialog itself holds the focus.
  useEffect(() => { if (active) (busy ? dialogRef : cancelRef).current?.focus(); }, [active, busy]);
  const iconButton = "size-8 rounded-lg text-muted-foreground max-phone:size-10 hover:bg-foreground/[0.07] hover:text-foreground";
  const dialog = motion.mounted && typeof document !== "undefined" ? createPortal(
    <div data-state={motion.shown ? "open" : "closed"} onClick={closeDialog}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 transition-opacity duration-[180ms] ease-[var(--ease-soft)] data-[state=closed]:pointer-events-none data-[state=closed]:opacity-0">
      <div ref={dialogRef} tabIndex={-1} role="alertdialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={descId}
        data-state={motion.shown ? "open" : "closed"} onClick={(e) => e.stopPropagation()}
        className="grid w-full max-w-[calc(100%-2rem)] gap-4 rounded-2xl border bg-card p-6 shadow-lg outline-none transition-[opacity,scale] duration-[180ms] ease-[var(--ease-soft)] data-[state=closed]:scale-95 data-[state=closed]:opacity-0 sm:max-w-md">
        <div className="flex flex-col gap-2 text-center sm:text-left">
          <h2 id={titleId} className="m-0 font-serif text-[22px] leading-snug font-normal">{copy[shown].title}</h2>
          <p id={descId} className="m-0 text-[13px] leading-relaxed text-muted-foreground">{copy[shown].body}</p>
        </div>
        <dl className="m-0 grid grid-cols-[88px_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1 rounded-xl bg-muted px-4 py-3 text-[13px]">
          <dt className={meta}>{t("schedule")}</dt><dd className="m-0 font-mono text-xs [overflow-wrap:anywhere]">{job.scheduleLabel}</dd>
          <dt className={meta}>{t("session")}</dt><dd className="m-0 font-mono text-xs [overflow-wrap:anywhere]">{job.sessionKey}</dd>
          <dt className={meta}>{t("message")}</dt><dd className="m-0 line-clamp-3 [overflow-wrap:anywhere]">{job.message}</dd>
        </dl>
        {error !== null && <p className="m-0 text-[13px] text-destructive" role="alert">{t((CRON_ERRORS[error] ?? "cron:error.other") as "cron:error.other")}</p>}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button ref={cancelRef} type="button" variant="outline" disabled={busy} className="rounded-xl" onClick={closeDialog}>{t("common:action.cancel")}</Button>
          <Button type="button" disabled={busy || error !== null} onClick={() => void confirm()}
            className={cn("rounded-xl", shown === "delete" && "bg-destructive text-primary-foreground hover:bg-destructive/90")}>{busy ? t("working") : copy[shown].action}</Button>
        </div>
      </div>
    </div>, document.body) : null;
  return <>
    <div className="flex shrink-0 items-center gap-1">
      <Button type="button" variant="ghost" size="icon" className={iconButton} disabled={disabled} onClick={() => show(toggle)}
        aria-label={job.enabled ? t("pauseLabel", { name: job.name }) : t("resumeLabel", { name: job.name })} title={job.enabled ? t("pause") : t("resume")}>{job.enabled ? <Pause strokeWidth={1.75} /> : <Play strokeWidth={1.75} />}</Button>
      <Button type="button" variant="ghost" size="icon" className={cn(iconButton, "hover:text-destructive")} disabled={disabled} onClick={() => show("delete")}
        aria-label={t("deleteLabel", { name: job.name })} title={t("delete")}><Trash2 strokeWidth={1.75} /></Button>
    </div>
    {dialog}
  </>;
}

export function Cron({ reload, mutator, focus }: { reload: number; mutator: Mutator; focus: string | null }) {
  const { t } = useTranslation("cron");
  const [resource, refetch] = useResource<{ jobs: WebCronJob[] }>("/cron", reload);
  return <Status resource={resource}>{resource.state === "ready" && <>
    {!mutator.live && <p className={cn(meta, "mt-0 mb-3")}>{t("offline")}</p>}
    <CronList jobs={resource.value.jobs} focus={focus} actions={(job) => <CronActions job={job} mutator={mutator} onDone={refetch} />} />
  </>}</Status>;
}
