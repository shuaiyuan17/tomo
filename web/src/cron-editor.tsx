import { useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { AlertCircle } from "lucide-react";
import type { TFunction } from "i18next";
import type { WebCronJob, WebCronScheduleInput, WebCronWriteResult } from "../../src/web/protocol.js";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SelectionPill, selectionContent, thumb } from "@/components/ui/selection-pill";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { cn } from "@/lib/utils";
import { ApiError, mutate } from "./api.js";
import { describeSchedule } from "./cron-schedule.js";
import { draftOf, EVERY_UNITS, SCHEDULE_MODES, scheduleOfDraft, WEEK, type ScheduleDraft, type ScheduleProblem } from "./cron-form.js";
import { formatDate } from "./i18n/format.js";
import { useTranslation } from "./i18n/index.js";
import { meta, type Mutator } from "./study-ui.js";
import "./i18n/ns-cron.js";

// i18n-dynamic: cron:form.mode.*
// i18n-dynamic: cron:form.unit.*
// i18n-dynamic: cron:form.problem.*
// i18n-dynamic: cron:form.error.*
// i18n-dynamic: cron:error.*

const SERVER_ERRORS: Record<string, `cron:${string}`> = {
  invalid_schedule: "cron:form.error.invalid_schedule", unschedulable: "cron:form.error.unschedulable", cron_running: "cron:form.error.cron_running", invalid_cron_change: "cron:form.error.invalid_cron_change",
  cron_changed: "cron:error.cron_changed", job_not_found: "cron:error.job_not_found", epoch_changed: "cron:error.epoch_changed",
  owner_setup_required: "cron:error.owner_setup_required", cron_unavailable: "cron:error.cron_unavailable",
};
/** A refusal after which the list on the page is no longer what the form was opened from. */
const REFRESHES = new Set(["cron_changed", "job_not_found", "epoch_changed"]);

type Problem = ScheduleProblem | "name" | "message";

/** What the fields come to, in the words the list uses (a one-off by its time as typed); none while they are not a schedule. */
function previewOf(parsed: { schedule: WebCronScheduleInput } | { problem: ScheduleProblem }): string | undefined {
  if (!("schedule" in parsed)) return undefined;
  return describeSchedule(parsed.schedule.kind === "at" ? { kind: "at", at: parsed.schedule.local } : parsed.schedule).text;
}

/** The form's note: what is wrong with a field, else why the server refused (a refusal without words of its own as "other"). */
function noteOf(problem: Problem | null, error: string | null, t: TFunction<["cron", "common"]>): string | null {
  if (problem) return t(`form.problem.${problem}` as "form.problem.name");
  return error ? t((SERVER_ERRORS[error] ?? "cron:error.other") as "cron:error.other") : null;
}

/**
 * A job's name, schedule and message, in place: inside its card to edit it
 * (`job`), or at the top of the list for a new one (for the owner's own
 * conversation). Saved as one request; the list is read again after it.
 * Enter in a one-line field or ⌘/Ctrl+Enter anywhere saves; Esc cancels.
 * A schedule left as it was is not sent, so a job's own form of it (a zone,
 * an expression said another way) is kept.
 */
export function CronEditor({ job, mutator, onSaved, onCancel, onStale }: { job?: WebCronJob; mutator: Mutator; onSaved: (job: WebCronJob) => void; onCancel: () => void;
  /** The list is no longer what the form was opened from: read it again, the form staying open with what was typed. */ onStale?: () => void }) {
  const { t } = useTranslation(["cron", "common"]);
  const id = useId();
  const initial = useMemo(() => draftOf(job?.schedule), [job?.schedule]);
  const [name, setName] = useState(job?.name ?? "");
  const [message, setMessage] = useState(job?.message ?? "");
  const [draft, setDraft] = useState<ScheduleDraft>(initial);
  const [problem, setProblem] = useState<Problem | null>(null);
  /** A refusal code from the server, worded at render. */
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const modePill = useId();
  const unitPill = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const writable = !!mutator.bootstrap && mutator.live;
  const set = (change: Partial<ScheduleDraft>) => { setDraft((d) => ({ ...d, ...change })); setProblem(null); setError(null); };
  const scheduleChanged = !job || JSON.stringify(draft) !== JSON.stringify(initial);
  const parsed = scheduleOfDraft(draft);
  const preview = previewOf(parsed);

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (busy || !mutator.bootstrap) return;
    const trimmed = name.trim();
    if (!trimmed) { setProblem("name"); nameRef.current?.focus(); return; }
    if (!message.trim()) { setProblem("message"); return; }
    if (scheduleChanged && "problem" in parsed) { setProblem(parsed.problem); return; }
    const schedule = scheduleChanged && "schedule" in parsed ? parsed.schedule : undefined;
    setBusy(true); setError(null); setProblem(null);
    try {
      const body = job
        ? { revision: job.revision, confirm: true, ...(trimmed !== job.name ? { name: trimmed } : {}), ...(message !== job.message ? { message } : {}), ...(schedule ? { schedule } : {}) }
        : { confirm: true, name: trimmed, message, schedule };
      // Nothing changed: nothing to send.
      if (job && Object.keys(body).length === 2) { onCancel(); return; }
      const result = await mutate<WebCronWriteResult>(job ? `/cron/${encodeURIComponent(job.id)}` : "/cron", job ? "PATCH" : "POST", body, mutator.bootstrap, mutator.refresh);
      onSaved(result.job);
    } catch (err) {
      const code = err instanceof ApiError ? err.code : "other";
      setError(code);
      if (REFRESHES.has(code)) onStale?.();
    } finally { setBusy(false); }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key === "Escape" && !busy) { event.preventDefault(); event.stopPropagation(); onCancel(); }
    else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void submit(); }
  };
  const field = "h-9 rounded-lg text-[13px] md:text-[13px] max-phone:h-10";
  const label = cn(meta, "block pb-1.5");
  const note = noteOf(problem, error, t);
  const segmented = "isolate rounded-xl bg-foreground/[0.05] p-0.5";
  const segment = "relative h-8 flex-1 rounded-[10px]! px-3 text-[13px] font-normal text-muted-foreground focus:z-auto focus-visible:z-auto hover:bg-transparent hover:text-foreground data-[state=on]:bg-transparent data-[state=on]:font-medium data-[state=on]:text-foreground max-phone:h-9";

  return <form data-testid="cron-editor" aria-label={job ? t("form.editTitle", { name: job.name }) : t("form.addTitle")} onSubmit={(event) => void submit(event)} onKeyDown={onKeyDown} noValidate
    className="grid gap-4">
    <div>
      <label htmlFor={`${id}-name`} className={label}>{t("form.name")}</label>
      <Input ref={nameRef} id={`${id}-name`} value={name} maxLength={80} autoComplete="off" autoFocus
        aria-invalid={problem === "name" || undefined} onChange={(event) => { setName(event.target.value); setProblem(null); setError(null); }} className={cn(field, "max-w-80")} />
    </div>
    <fieldset className="m-0 min-w-0 border-0 p-0">
      <legend className={label}>{t("form.when")}</legend>
      <ToggleGroup type="single" value={draft.mode} onValueChange={(value) => { if (value) set({ mode: value as ScheduleDraft["mode"] }); }} aria-label={t("form.when")}
        className={cn(segmented, "w-full max-w-[420px]")}>
        {SCHEDULE_MODES.map((mode) => <ToggleGroupItem key={mode} value={mode} className={segment}>
          {mode === draft.mode && <SelectionPill layoutId={modePill} selected={mode} radius={10} className={thumb} />}<span className={selectionContent}>{t(`form.mode.${mode}`)}</span></ToggleGroupItem>)}
      </ToggleGroup>
      <div className="mt-3 flex flex-wrap items-end gap-x-4 gap-y-3">
        {draft.mode === "once" && <div>
          <label htmlFor={`${id}-at`} className={label}>{t("form.at")}</label>
          <Input id={`${id}-at`} type="datetime-local" value={draft.at} onChange={(event) => set({ at: event.target.value })}
            aria-invalid={problem === "at" || problem === "past" || undefined} className={cn(field, "w-auto")} />
        </div>}
        {draft.mode === "days" && <>
          <div>
            <label htmlFor={`${id}-time`} className={label}>{t("form.time")}</label>
            <Input id={`${id}-time`} type="time" value={draft.time} onChange={(event) => set({ time: event.target.value })}
              aria-invalid={problem === "time" || undefined} className={cn(field, "w-auto")} />
          </div>
          <div>
            <span id={`${id}-days`} className={label}>{t("form.days")}</span>
            <ToggleGroup type="multiple" value={draft.days.map(String)} onValueChange={(values) => set({ days: values.map(Number) })} aria-labelledby={`${id}-days`}
              className="flex flex-wrap gap-1">
              {WEEK.map((day) => <ToggleGroupItem key={day} value={String(day)} aria-label={formatDate(new Date(2026, 0, 4 + day), { weekday: "long" })}
                className="size-9 min-w-9 rounded-full! border border-border px-0 text-[12px] font-normal text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground data-[state=on]:border-foreground data-[state=on]:bg-foreground data-[state=on]:text-background max-phone:size-10">
                {formatDate(new Date(2026, 0, 4 + day), { weekday: "narrow" })}</ToggleGroupItem>)}
            </ToggleGroup>
          </div>
        </>}
        {draft.mode === "every" && <>
          <div>
            <label htmlFor={`${id}-every`} className={label}>{t("form.every")}</label>
            <Input id={`${id}-every`} inputMode="numeric" value={draft.every} onChange={(event) => set({ every: event.target.value })}
              aria-invalid={problem === "every" || undefined} className={cn(field, "w-20 tabular-nums")} />
          </div>
          <ToggleGroup type="single" value={draft.unit} onValueChange={(value) => { if (value) set({ unit: value as ScheduleDraft["unit"] }); }} aria-label={t("form.unitLabel")}
            className={cn(segmented, "w-64 max-w-full")}>
            {EVERY_UNITS.map((unit) => <ToggleGroupItem key={unit} value={unit} className={segment}>
              {unit === draft.unit && <SelectionPill layoutId={unitPill} selected={unit} radius={10} className={thumb} />}<span className={selectionContent}>{t(`form.unit.${unit}`)}</span></ToggleGroupItem>)}
          </ToggleGroup>
        </>}
        {draft.mode === "custom" && <div className="min-w-0 flex-1">
          <label htmlFor={`${id}-expr`} className={label}>{t("form.expr")}</label>
          <Input id={`${id}-expr`} value={draft.expr} spellCheck={false} autoComplete="off" placeholder="0 9 * * 1-5" onChange={(event) => set({ expr: event.target.value })}
            aria-invalid={problem === "expr" || undefined} aria-describedby={`${id}-expr-hint`} className={cn(field, "max-w-80 font-mono")} />
          <p id={`${id}-expr-hint`} className={cn(meta, "m-0 mt-1.5 font-mono")}>{t("form.exprHint")}</p>
        </div>}
      </div>
      {/* What the fields come to, in the words the list uses. */}
      <p data-testid="cron-preview" className="m-0 mt-2.5 min-h-5 text-[13px] text-muted-foreground" aria-live="polite">{preview}</p>
    </fieldset>
    <div>
      <label htmlFor={`${id}-message`} className={label}>{t("form.message")}</label>
      <Textarea id={`${id}-message`} value={message} maxLength={4000} rows={3} placeholder={t("form.messagePlaceholder")}
        aria-invalid={problem === "message" || undefined} onChange={(event) => { setMessage(event.target.value); setProblem(null); setError(null); }}
        className="max-h-72 min-h-20 rounded-lg text-[13px] md:text-[13px]" />
    </div>
    <div className="flex flex-wrap items-center gap-2">
      <Button type="submit" size="sm" className="h-8 rounded-lg px-4 text-[13px] max-phone:h-10" disabled={busy || !writable}>
        {job ? (busy ? t("form.saving") : t("form.save")) : busy ? t("form.creating") : t("form.create")}</Button>
      <Button type="button" variant="ghost" size="sm" className="h-8 rounded-lg px-3 text-[13px] font-normal max-phone:h-10" disabled={busy} onClick={onCancel}>{t("common:action.cancel")}</Button>
      {note && <p role="alert" className="m-0 flex min-w-0 items-start gap-1.5 text-[13px] text-destructive"><AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
        <span className="[overflow-wrap:anywhere]">{note}</span></p>}
    </div>
  </form>;
}
