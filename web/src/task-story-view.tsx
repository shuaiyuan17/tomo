import { memo, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, Circle, CircleDot, Paperclip } from "lucide-react";
import type { WebSubsession, WebSubsessionAttachment, WebSubsessionCompaction, WebSubsessionDetail, WebSubsessionDoneStep, WebSubsessionUpdate } from "../../src/web/protocol.js";
import { cn } from "@/lib/utils";
import { Reveal } from "@/components/ui/collapsible";
import { Text } from "./markdown.js";
import { ModelBadge } from "./model-badge.js";
import { FileCard, Lightbox, Thumbnail } from "./message-body.js";
import { SUBSESSION_GROUPS } from "./api.js";
import { formatSize } from "./uploads.js";
import { useToggleHeight } from "./motion.js";
import { differentDay, messageDateTime, messageTime } from "./message-meta.js";
import { compactionText, contextReading, planStepLook, showableTime, updateText } from "./subsessions.js";
import { pastSteps, type Plan, type StoryLine, type StoryReport } from "./task-story.js";
import { i18n, useTranslation } from "./i18n/index.js";

/** The parts of an opened task's page (subsession-split.tsx puts them together). */

const CARD = "rounded-lg bg-card/70";
const heading = "m-0 text-micro font-medium tracking-caps text-muted-foreground uppercase";
const chevron = "size-3.5 shrink-0 text-muted-foreground transition-transform duration-(--motion-move) group-hover:text-foreground";
const foldButton = "rounded px-0 text-micro text-muted-foreground transition-colors hover:text-foreground";
const prose = "markdown text-ui! leading-relaxed!";
const list = "m-0 flex list-none flex-col gap-1.5 p-0";

/** Older than today: the date says when, as the time alone would not. */
function shortTime(at: number): string { return differentDay(at, Date.now()) ? messageDateTime(at) : messageTime(at); }
export function When({ at, className }: { at: number; className?: string }) {
  if (!showableTime(at)) return null;
  return <time dateTime={new Date(at).toISOString()} title={messageDateTime(at)} className={cn("shrink-0 text-micro tabular-nums text-muted-foreground", className)}>{shortTime(at)}</time>;
}

/** One line that opens in place. `summary`: what is in it. `plain`: inside a card already, so not one of its own. */
function FoldRow({ title, summary, open, onToggle, testId, plain = false, children }: { title: string; summary?: string; open: boolean; onToggle: () => void; testId: string; plain?: boolean; children: ReactNode }) {
  return <div className={cn(!plain && CARD, "overflow-hidden")} data-testid={testId}>
    <button type="button" data-press="row" aria-expanded={open} onClick={onToggle}
      className={cn("group flex w-full cursor-pointer items-center gap-2 text-left text-meta leading-snug transition-colors focus-visible:outline-offset-[-2px]", plain ? "rounded py-0.5" : "px-3 py-2 hover:bg-hover")}>
      <span className="shrink-0 font-medium text-foreground/90">{title}</span>
      <span className="min-w-0 flex-1 truncate tabular-nums text-muted-foreground">{summary}</span>
      <ChevronDown aria-hidden="true" className={cn(chevron, !open && "-rotate-90")} /></button>
    <Reveal open={open} className={cn("flex flex-col gap-4 pt-1.5", !plain && "px-3 pb-3")}>{children}</Reveal>
  </div>;
}

export function Section({ title, testId, children }: { title: string; testId?: string; children: ReactNode }) {
  return <section aria-label={title} data-testid={testId}><p className={cn(heading, "mb-1.5")}>{title}</p>{children}</section>;
}

// i18n-dynamic: tasks:subsession.plan.*
type StepLook = "done" | ReturnType<typeof planStepLook>;
const STEP_WORDS = { done: "tasks:subsession.plan.done", running: "tasks:subsession.plan.inProgress", paused: "tasks:subsession.plan.inProgress", pending: "tasks:subsession.plan.pending", left: "tasks:subsession.plan.left" } as const satisfies Record<StepLook, string>;
export function Step({ look, text, result }: { look: StepLook; text: string; result?: string | undefined }) {
  const mark = "mt-[2.5px] size-3 shrink-0";
  return <li data-line="" data-look={look} className="flex items-start gap-2 text-meta leading-snug">
    {look === "done" ? <Check aria-hidden="true" className={cn(mark, "text-foreground/60")} />
      : look === "running" || look === "paused" ? <CircleDot aria-hidden="true" className={cn(mark, look === "running" ? "text-primary" : "text-muted-foreground")} />
      : <Circle aria-hidden="true" className={cn(mark, "text-muted-foreground/60")} />}
    <span className="sr-only">{i18n.t(STEP_WORDS[look])}: </span>
    <span className={cn("min-w-0 [overflow-wrap:anywhere]", look === "running" ? "font-medium text-foreground" : look === "paused" ? "font-medium text-foreground/70" : look === "done" ? "text-foreground/80" : "text-muted-foreground")}>
      {text}{result ? <span className="text-muted-foreground"> · {result}</span> : null}</span></li>;
}
const DoneSteps = ({ steps }: { steps: readonly WebSubsessionDoneStep[] }) => <>{steps.map((step) => <Step key={`${step.at}\n${step.text}`} look="done" text={step.text} result={step.result} />)}</>;

/** The plan of the round under way: the steps done in one line, the current one, those ahead. */
export const PlanCard = memo(function PlanCard({ plan, running }: { plan: Plan; running: boolean }) {
  const { t } = useTranslation("tasks");
  const [open, setOpen] = useState(false);
  const count = { done: plan.doneCount, total: plan.doneCount + plan.ahead.length };
  return <section aria-label={t("subsession.plan.heading")} data-testid="subsession-plan" className={cn(CARD, "px-3 py-2.5")}>
    <div data-line="" className="mb-2 flex justify-between gap-2"><p className={heading}>{t("subsession.plan.heading")}</p>
      <span className="text-micro tabular-nums text-muted-foreground"><span aria-hidden="true">{count.done}/{count.total}</span><span className="sr-only">{t("subsession.plan.count", count)}</span></span></div>
    {plan.done.length > 0 && <><button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}
      className="group mb-1.5 flex w-full cursor-pointer items-center gap-2 rounded text-left text-meta leading-snug text-muted-foreground transition-colors last:mb-0 hover:text-foreground">
      <Check aria-hidden="true" className="size-3 shrink-0" /><span className="min-w-0 flex-1">{t("subsession.plan.doneSteps", { count: plan.doneCount })}</span>
      <ChevronDown aria-hidden="true" className={cn(chevron, !open && "-rotate-90")} /></button>
      <Reveal open={open}>{plan.doneCount > plan.done.length && <p className="mb-1 pl-5 text-micro text-muted-foreground">{t("subsession.plan.latest", { count: plan.done.length })}</p>}<ol className={cn(list, "mb-1.5")}><DoneSteps steps={plan.done} /></ol></Reveal></>}
    {plan.ahead.length > 0 && <ol className={list}>{plan.ahead.map((step, i) => <Step key={`${step.text}\n${plan.ahead.slice(0, i).filter((other) => other.text === step.text).length}`} look={planStepLook(step.status, running)} text={step.text} />)}</ol>}
  </section>;
});

const Report = ({ id, report }: { id: string; report: StoryReport }) => <>
  <div className={prose}><Text>{report.truncated ? i18n.t("tasks:brief.truncated", { text: report.text }) : report.text}</Text></div>
  {report.attachments?.length ? <ReportFiles id={id} files={report.attachments} /> : null}</>;

const attachmentUrl = (id: string, fileId: string, route = "") => `/api/v1/subsessions/${encodeURIComponent(id)}/attachments/${fileId}${route}?${SUBSESSION_GROUPS}`;
/** The files a report carries: a picture as one (opened in the viewer), anything else as a file card, as is a picture the server no longer has. */
function ReportFiles({ id, files }: { id: string; files: readonly WebSubsessionAttachment[] }) {
  const [viewing, setViewing] = useState<string>();
  const pictures = files.filter((file) => file.image && !file.gone).map((file) => attachmentUrl(id, file.id));
  return <div data-testid="subsession-attachments" className="mt-2.5 flex flex-wrap items-start gap-2">
    {files.map((file) => file.gone ? <FileCard key={file.id} name={file.name} title={file.title} expired />
      : file.image
      ? <Thumbnail key={file.id} src={attachmentUrl(id, file.id)} sticker={false} onOpen={() => setViewing(attachmentUrl(id, file.id))} />
      : <FileCard key={file.id} name={file.name} title={file.title} size={formatSize(file.size)} url={attachmentUrl(id, file.id)} pdfUrl={attachmentUrl(id, file.id, "/pdf")} />)}
    {pictures.length > 0 && <Lightbox src={viewing} pictures={pictures} onShow={setViewing} onClose={() => setViewing(undefined)} />}
  </div>;
}
export const numbered = (report: StoryReport) => report.round === undefined ? i18n.t("tasks:subsession.report") : i18n.t("tasks:subsession.numberedReport", { round: report.round });

export function ReportCard({ id, report, title }: { id: string; report: StoryReport; title: string }) {
  return <section aria-label={title} tabIndex={-1} className={cn(CARD, "px-3 py-2.5")}>
    <div data-line="" className="mb-1.5 flex justify-between gap-2"><p className={heading}>{title}</p>{report.at !== undefined && <When at={report.at} />}</div>
    <Report id={id} report={report} /></section>;
}

export function EarlierReport({ id, report, open, onToggle, plain = false }: { id: string; report: StoryReport; open: boolean; onToggle: () => void; plain?: boolean }) {
  return <FoldRow title={numbered(report)} {...(report.at !== undefined && showableTime(report.at) ? { summary: shortTime(report.at) } : {})} open={open} onToggle={onToggle} testId="subsession-earlier-report" plain={plain}><Report id={id} report={report} /></FoldRow>;
}

/** What a report asks of the owner. Once it no longer does, it greys at the height it had: its button only stops showing, and a keyboard that was on it goes to what follows, the report. */
export function Ask({ text, asks, button }: { text: string; asks: boolean; button?: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  /** Where the focus was put, and what it was taken from. */
  const moved = useRef<{ from: HTMLElement; to: HTMLElement } | undefined>(undefined);
  useLayoutEffect(() => {
    const at = document.activeElement;
    if (asks) {
      if (moved.current && at === moved.current.to) moved.current.from.focus({ preventScroll: true });
      moved.current = undefined;
    } else if (at instanceof HTMLElement && box.current?.contains(at) && at.matches(":focus-visible")) {
      const next = box.current.nextElementSibling;
      const to = (next?.matches("[tabindex]") ? next : next?.querySelector("[tabindex]")) ?? box.current.closest("[tabindex]");
      if (!(to instanceof HTMLElement)) return;
      moved.current = { from: at, to };
      to.focus({ preventScroll: true });
    }
  }, [asks]);
  return <div ref={box} data-testid="subsession-ask" data-line="" className={cn("flex min-h-11 items-center gap-3 rounded-lg px-3 py-2 transition-colors", asks ? "bg-warn/[0.1]" : "bg-fill")}>
    <p className={cn("m-0 min-w-0 flex-1 text-ui leading-snug [overflow-wrap:anywhere]", asks ? "text-foreground" : "text-muted-foreground")}>{text}</p>
    {button && <div className={cn("shrink-0", !asks && "invisible")} inert={!asks}>{button}</div>}</div>;
}

const meta = "mb-1 flex items-baseline gap-1.5 text-micro text-muted-foreground";
export const OWNER_BUBBLE = "markdown ml-auto w-fit max-w-[92%] rounded-2xl rounded-tr-md bg-secondary px-3 py-2 text-ui! leading-relaxed!";
const Time = ({ at }: { at: number }) => !showableTime(at) ? null : <time dateTime={new Date(at).toISOString()} title={messageDateTime(at)} className="tabular-nums">{messageTime(at)}</time>;

export function Entry({ id, entry }: { id: string; entry: Extract<StoryLine, { kind: "entry" }>["entry"] }) {
  const { t } = useTranslation("tasks");
  if (entry.from === "owner") return <div data-from="owner" className="flex flex-col items-end">
    <div className={meta}><span className="font-medium text-foreground/80">{t("subsession.you")}</span><Time at={entry.at} /></div>
    <div className={OWNER_BUBBLE}><Text breaks>{entry.text}</Text></div>
    {entry.files ? <p className="m-0 mt-1 flex items-center gap-1 text-micro text-muted-foreground"><Paperclip className="size-3" aria-hidden="true" />{t("subsession.files", { count: entry.files })}</p> : null}
  </div>;
  return <div data-from="task">
    <div className={meta}><span className="font-medium text-foreground/80">{id}</span>{entry.kind === "ask" ? <span className="rounded-[5px] bg-primary/10 px-1 text-primary">{t("subsession.tag.ask")}</span>
      : entry.kind === "notify" ? <span>{t("subsession.tag.notify")}</span> : null}<Time at={entry.at} /></div>
    <div className={prose}><Text>{entry.text}</Text></div>
  </div>;
}

/** Updates shown before "show all". */
const UPDATES_SHOWN = 3;
type UpdateLine = { key: string; kind: WebSubsessionUpdate["kind"] | "compaction"; at: number; text: string };
function updateLines(updates: readonly WebSubsessionUpdate[] = [], compactions: readonly WebSubsessionCompaction[] = []): UpdateLine[] {
  const lines: Omit<UpdateLine, "key">[] = updates.flatMap((entry) => { const text = updateText(entry); return text ? [{ kind: entry.kind, at: entry.at, text }] : []; });
  // Each compaction goes before the first line that is not newer than it (the list is newest first).
  for (const compaction of compactions) {
    const at = lines.findIndex((line) => line.at <= compaction.at);
    lines.splice(at < 0 ? lines.length : at, 0, { kind: "compaction", at: compaction.at, text: compactionText(compaction) });
  }
  // By what a line says, never its place: a new one comes in at the top.
  const seen = new Map<string, number>();
  return lines.reverse().map((line) => {
    const key = `${line.kind} ${line.at} ${line.text}`, n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    return { ...line, key: `${key} ${n}` };
  }).reverse();
}

/**
 * "Decisions and updates", newest first: what the task decided or what changed, with its milestones among them,
 * and each time its conversation was compacted ("Compacted: 222k → 42k") where it happened.
 */
export function Updates({ updates, compactions }: { updates?: WebSubsessionUpdate[] | undefined; compactions?: WebSubsessionCompaction[] | undefined }) {
  const { t } = useTranslation("tasks");
  const [open, setOpen] = useState(false);
  const lines = updateLines(updates, compactions);
  // A line that is shown is not folded away by a newer one: the last shown stays so.
  const [last] = useState(() => lines[Math.min(lines.length, UPDATES_SHOWN) - 1]?.key);
  if (lines.length === 0) return null;
  const at = lines.findIndex((line) => line.key === last);
  const keep = at < 0 ? UPDATES_SHOWN : Math.max(UPDATES_SHOWN, at + 1);
  const row = ({ key, kind, at: when, text }: UpdateLine) => { const quiet = kind === "milestone" || kind === "compaction"; return <li key={key} data-line="" data-kind={kind} className="flex flex-wrap items-start gap-x-2 text-meta leading-snug">
    <span aria-hidden="true" className={cn("mx-[4px] mt-[6px] size-1 shrink-0 rounded-full", quiet ? "bg-muted-foreground/50" : "bg-primary/70")} />
    <span className={cn("min-w-[min(11em,100%)] flex-1 [overflow-wrap:anywhere]", quiet ? "text-muted-foreground" : "text-foreground/85", kind === "compaction" && "tabular-nums")}>{text}</span>
    {/* A long date (another day's) that leaves the text no room goes under it, at the line's end. */}
    <When at={when} className="ml-auto" />
  </li>; };
  return <Section title={t("subsession.updates.heading")} testId="subsession-updates">
    <ol className={list}>{lines.slice(0, keep).map(row)}</ol>
    <Reveal open={open && lines.length > keep}><ol className={cn(list, "mt-1.5")}>{lines.slice(keep).map(row)}</ol></Reveal>
    {lines.length > keep ? <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className={cn(foldButton, "mt-1")}>
      {open ? t("subsession.updates.fewer") : t("subsession.updates.more", { count: lines.length })}</button> : null}
  </Section>;
}

/** A long text's first lines, the rest on Show more. */
function Clamped({ title, testId, clamp, text, children }: { title: string; testId?: string; clamp: string; text: string; children: ReactNode }) {
  const { t } = useTranslation("tasks");
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(() => text.split("\n").length > 8 || text.length > 400);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || open) return;
    const measure = () => setLong(el.scrollHeight > el.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text, open]);
  useToggleHeight(ref, open, { clamp: true });
  return <Section title={title} {...(testId ? { testId } : {})}>
    <div ref={ref} className={cn("text-meta leading-relaxed", !open && clamp)}>{children}</div>
    {(long || open) && <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className={cn(foldButton, "mt-1")}>{open ? t("brief.less") : t("brief.more")}</button>}
  </Section>;
}

/** The steps behind it (earlier rounds', all of an ended task's, with those left undone), in one line that opens in place. */
export function PastSteps({ detail }: { detail: WebSubsessionDetail }) {
  const { t } = useTranslation("tasks");
  const [open, setOpen] = useState(false);
  const steps = pastSteps(detail), total = steps.done.length + steps.left.length;
  if (total === 0) return null;
  return <FoldRow title={t("subsession.split.pastSteps")} summary={steps.left.length > 0 ? t("subsession.history.someDone", { done: steps.done.length, total }) : t("subsession.plan.doneSteps", { count: total })}
    open={open} onToggle={() => setOpen((v) => !v)} testId="subsession-steps" plain>
    <ol className={list}><DoneSteps steps={steps.done} />{steps.left.map((text, i) => <Step key={`left ${i}`} look="left" text={text} />)}</ol></FoldRow>;
}

/** What the task was asked to do, with the owner's words it came from: its first lines, the rest on Show more. */
export function Brief({ detail }: { detail: WebSubsessionDetail }) {
  const { t } = useTranslation("tasks");
  return <Clamped title={t("brief.heading")} testId="subsession-brief" clamp="line-clamp-3" text={`${detail.quote?.join("\n") ?? ""}${detail.brief}`}>
    {detail.quote && <blockquote className="m-0 mb-2 text-muted-foreground"><Text breaks>{`“${detail.quote.join("\n")}”`}</Text></blockquote>}
    <div className="markdown text-meta! leading-relaxed!"><Text>{detail.briefTruncated ? t("brief.truncated", { text: detail.brief }) : detail.brief}</Text></div></Clamped>;
}

export function Checkpoint({ detail }: { detail: WebSubsessionDetail }) {
  const { t } = useTranslation("tasks");
  return detail.checkpoint ? <Clamped title={t("subsession.checkpoint.heading")} testId="subsession-checkpoint" clamp="line-clamp-3" text={detail.checkpoint}><Text breaks>{detail.checkpoint}</Text></Clamped> : null;
}

/** What it runs on: its model, where (a cloud, another agent), and how full its context is. */
export function RunsOn({ task, detail }: { task: WebSubsession; detail: WebSubsessionDetail }) {
  const { t } = useTranslation("tasks");
  const context = contextReading(detail.context);
  if (!task.model && !task.backend && !context) return null;
  return <p className="m-0 flex flex-wrap items-center gap-2 text-micro text-muted-foreground" data-testid="subsession-runs-on"><ModelBadge model={task.model} className="ml-0"
    {...(task.backend === "managed" ? { cloud: { ...(task.spentUsd !== undefined ? { spentUsd: task.spentUsd } : {}), ...(task.budgetUsd !== undefined ? { budgetUsd: task.budgetUsd } : {}) } } : {})}
    {...(task.agent ? { agent: task.agent } : {})} />{context && <span className="tabular-nums">{t("subsession.context.reading", { reading: context.text })}</span>}</p>;
}
