import { memo, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, Circle, CircleDot, Paperclip } from "lucide-react";
import type { WebSubsessionAttachment, WebSubsessionCompaction, WebSubsessionDetail, WebSubsessionDoneStep, WebSubsessionUpdate } from "../../src/web/protocol.js";
import { cn } from "@/lib/utils";
import { Reveal } from "@/components/ui/collapsible";
import { Text } from "./markdown.js";
import { FileCard, Lightbox, Thumbnail } from "./message-body.js";
import { SUBSESSION_GROUPS } from "./api.js";
import { formatSize } from "./uploads.js";
import { differentDay, messageDateTime, messageTime } from "./message-meta.js";
import { compactionText, contextReading, planStepLook, showableTime, updateText } from "./subsessions.js";
import { reportKey, type Plan, type StoryLine, type StoryReport } from "./task-story.js";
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

// i18n-dynamic: tasks:subsession.plan.*
type StepLook = "done" | ReturnType<typeof planStepLook>;
const STEP_WORDS = { done: "tasks:subsession.plan.done", running: "tasks:subsession.plan.inProgress", paused: "tasks:subsession.plan.inProgress", pending: "tasks:subsession.plan.pending", left: "tasks:subsession.plan.left" } as const satisfies Record<StepLook, string>;
const MARK = "mt-[2.5px] size-3 shrink-0";
/** A step ahead, whole. */
export function Step({ look, text }: { look: ReturnType<typeof planStepLook>; text: string }) {
  return <li data-line="" data-look={look} className="flex items-start gap-2 text-meta leading-snug">
    {look === "running" || look === "paused" ? <CircleDot aria-hidden="true" className={cn(MARK, look === "running" ? "text-primary" : "text-muted-foreground")} />
      : <Circle aria-hidden="true" className={cn(MARK, "text-muted-foreground/60")} />}
    <span className="sr-only">{i18n.t(STEP_WORDS[look])}: </span>
    <span className={cn("min-w-0 [overflow-wrap:anywhere]", look === "running" ? "font-medium text-foreground" : look === "paused" ? "font-medium text-foreground/70" : "text-muted-foreground")}>{text}</span></li>;
}
/** A step behind it, in one line. It opens to its whole words and what came of it, when there is either to see. */
function PastStep({ look, text, result }: { look: "done" | "left"; text: string; result?: string | undefined }) {
  const [open, setOpen] = useState(false);
  const words = useRef<HTMLSpanElement>(null);
  const [cut, setCut] = useState(false);
  const opens = open || cut || !!result;
  useLayoutEffect(() => {
    const el = words.current;
    if (!el || open) return;
    const measure = () => setCut(el.scrollWidth > el.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text, open, opens]);
  const row = "flex w-full items-start gap-2 text-left";
  const line = <>{look === "done" ? <Check aria-hidden="true" className={cn(MARK, "text-foreground/60")} /> : <Circle aria-hidden="true" className={cn(MARK, "text-muted-foreground/60")} />}
    <span className="sr-only">{i18n.t(STEP_WORDS[look])}: </span>
    <span ref={words} data-words="" className={cn("min-w-0 flex-1", open ? "[overflow-wrap:anywhere]" : "truncate", look === "done" ? "text-foreground/80" : "text-muted-foreground")}>{text}</span></>;
  return <li data-look={look} className="text-meta leading-snug">
    {opens ? <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className={cn(row, "group cursor-pointer rounded")}>
      {line}<ChevronDown aria-hidden="true" className={cn(chevron, "mt-px opacity-60", !open && "-rotate-90")} /></button>
      : <div data-line="" className={row}>{line}</div>}
    {result ? <Reveal open={open}><p className="m-0 pt-0.5 pr-5.5 pl-5 text-muted-foreground [overflow-wrap:anywhere]">{result}</p></Reveal> : null}</li>;
}
const PastSteps = ({ done, left }: { done: readonly WebSubsessionDoneStep[]; left: readonly string[] }) => <ol className={list}>
  {done.map((step) => <PastStep key={`${step.at}\n${step.text}`} look="done" text={step.text} result={step.result} />)}
  {left.map((text, i) => <PastStep key={`left ${i}`} look="left" text={text} />)}</ol>;

/** The plan: the steps behind it in one line that opens, those of earlier rounds first; then the current one and those ahead. An ended task's is that line alone. */
export const PlanCard = memo(function PlanCard({ plan, running }: { plan: Plan; running: boolean }) {
  const { t } = useTranslation("tasks");
  const [open, setOpen] = useState(false);
  const { live, done, doneCount, ahead, left, earlier } = plan;
  const count = { done: doneCount ?? done.length, total: (doneCount ?? done.length) + ahead.length + left.length };
  const now = done.length + left.length > 0, before = earlier.done.length + earlier.left.length > 0;
  const latest = t("subsession.plan.latest", { count: done.length });
  const steps = doneCount === undefined ? latest : left.length > 0 ? t("subsession.plan.count", count) : t("subsession.plan.doneSteps", { count: count.done });
  const says = !before ? now ? steps : undefined : now ? t("subsession.plan.andEarlier", { steps }) : t("subsession.plan.earlier");
  const caption = "m-0 mb-1 pl-5 text-micro text-muted-foreground";
  return <section aria-label={t("subsession.plan.heading")} data-testid="subsession-plan" className={cn(CARD, "px-3 py-2.5")}>
    {live && <div data-line="" className="mb-2 flex justify-between gap-2"><p className={heading}>{t("subsession.plan.heading")}</p>
      <span className="text-micro tabular-nums text-muted-foreground"><span aria-hidden="true">{count.done}/{count.total}</span><span className="sr-only">{t("subsession.plan.count", count)}</span></span></div>}
    {says && <><button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}
      className="group flex w-full cursor-pointer items-center gap-2 rounded text-left text-meta leading-snug text-muted-foreground transition-colors hover:text-foreground">
      <Check aria-hidden="true" className="size-3 shrink-0" /><span className="min-w-0 flex-1">{says}</span>
      <ChevronDown aria-hidden="true" className={cn(chevron, !open && "-rotate-90")} /></button>
      <Reveal open={open} className="pt-1.5">
        {before && <div data-round="earlier">{now && <p className={caption}>{t("subsession.plan.earlier")}</p>}<PastSteps {...earlier} /></div>}
        {now && <div data-round="this" className={cn(before && "pt-3")}>{before ? <p className={caption}>{t("subsession.plan.thisRound")}</p> : doneCount !== undefined && doneCount > done.length ? <p className={caption}>{latest}</p> : null}<PastSteps done={done} left={left} /></div>}
      </Reveal></>}
    {ahead.length > 0 && <ol className={cn(list, says && "mt-1.5")}>{ahead.map((step, i) => <Step key={`${step.text}\n${ahead.slice(0, i).filter((other) => other.text === step.text).length}`} look={planStepLook(step.status, running)} text={step.text} />)}</ol>}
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

/** A report that is not the one on top, in one line that opens in place. */
function EarlierReport({ id, report, open, onToggle }: { id: string; report: StoryReport; open: boolean; onToggle: () => void }) {
  return <div data-report={reportKey(report)} data-testid="subsession-earlier-report">
    <button type="button" data-press="row" aria-expanded={open} onClick={onToggle}
      className="group flex w-full cursor-pointer items-center gap-2 rounded py-0.5 text-left text-meta leading-snug transition-colors focus-visible:outline-offset-[-2px]">
      <span className="shrink-0 font-medium text-foreground/90">{numbered(report)}</span>
      <span className="min-w-0 flex-1 truncate tabular-nums text-muted-foreground">{report.at !== undefined && showableTime(report.at) ? shortTime(report.at) : null}</span>
      <ChevronDown aria-hidden="true" className={cn(chevron, !open && "-rotate-90")} /></button>
    <Reveal open={open} className="pt-1.5"><Report id={id} report={report} /></Reveal>
  </div>;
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

export function Entry({ entry }: { entry: Extract<StoryLine, { kind: "entry" }>["entry"] }) {
  const { t } = useTranslation("tasks");
  if (entry.from === "owner") return <div data-from="owner" className="flex flex-col items-end">
    <div className={meta}><span className="font-medium text-foreground/80">{t("subsession.you")}</span><Time at={entry.at} /></div>
    <div className={OWNER_BUBBLE}><Text breaks>{entry.text}</Text></div>
    {entry.files ? <p className="m-0 mt-1 flex items-center gap-1 text-micro text-muted-foreground"><Paperclip className="size-3" aria-hidden="true" />{t("subsession.files", { count: entry.files })}</p> : null}
  </div>;
  return <div data-from="task">
    <div className={meta}><span className="font-medium text-foreground/80">{t("subsession.task")}</span>{entry.kind === "ask" ? <span className="rounded-[5px] bg-primary/10 px-1 text-primary">{t("subsession.tag.ask")}</span>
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
  return <section aria-label={t("subsession.updates.heading")} data-testid="subsession-updates"><p className={cn(heading, "mb-1.5")}>{t("subsession.updates.heading")}</p>
    <ol className={list}>{lines.slice(0, keep).map(row)}</ol>
    <Reveal open={open && lines.length > keep}><ol className={cn(list, "mt-1.5")}>{lines.slice(keep).map(row)}</ol></Reveal>
    {lines.length > keep ? <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className={cn(foldButton, "mt-1")}>
      {open ? t("subsession.updates.fewer") : t("subsession.updates.more", { count: lines.length })}</button> : null}
  </section>;
}

/** Which of the foot's two is open. */
export type FootPanel = "brief" | "reports";
/**
 * The page's foot, one small line: what the task was asked to do and its earlier reports, each opening under it
 * (one at a time, so what opens is next to what was pressed), and how full its context is. `led`: changes when
 * a report was led to from elsewhere: what it opens is simply there, to be scrolled to.
 */
export function Foot({ id, detail, reports, panel, opened, led, onPanel, onReport }: { id: string; detail: WebSubsessionDetail; reports: readonly StoryReport[]; panel: FootPanel | undefined; opened: string | undefined; led: number; onPanel: (panel: FootPanel) => void; onReport: (report: StoryReport) => void }) {
  const { t } = useTranslation("tasks");
  const context = contextReading(detail.context);
  const toggle = (name: FootPanel, label: string) => <button type="button" aria-expanded={panel === name} onClick={() => onPanel(name)}
    className="group flex cursor-pointer items-center gap-1 rounded py-1 transition-colors hover:text-foreground">{label}<ChevronDown aria-hidden="true" className={cn(chevron, "size-3", panel !== name && "-rotate-90")} /></button>;
  return <div data-testid="subsession-foot">
    <div className="flex flex-wrap items-center justify-between gap-x-3 text-micro text-muted-foreground">
      <div className="flex flex-wrap gap-x-3">{toggle("brief", t("brief.heading"))}
      {reports.length > 0 ? toggle("reports", t("subsession.split.earlierReports", { count: reports.length })) : null}</div>
      {context && <span data-line="" className="py-1 tabular-nums">{t("subsession.context.reading", { reading: context.text })}</span>}</div>
    <Reveal open={panel === "brief"} className="pt-1.5 text-meta leading-relaxed"><section aria-label={t("brief.heading")} data-testid="subsession-brief">
      {detail.quote && <blockquote className="m-0 mb-2 text-muted-foreground"><Text breaks>{`“${detail.quote.join("\n")}”`}</Text></blockquote>}
      <div className="markdown text-meta! leading-relaxed!"><Text>{detail.briefTruncated ? t("brief.truncated", { text: detail.brief }) : detail.brief}</Text></div></section></Reveal>
    <Reveal open={panel === "reports" && reports.length > 0} scope={`${led}`} className="pt-1.5"><div data-testid="subsession-reports" className="flex flex-col gap-1">
      {reports.map((each) => <EarlierReport key={reportKey(each)} id={id} report={each} open={reportKey(each) === opened} onToggle={() => onReport(each)} />)}</div></Reveal>
  </div>;
}
