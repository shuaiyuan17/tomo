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
import { type Plan, type StoryLine, type StoryReport } from "./task-story.js";
import { i18n, useTranslation } from "./i18n/index.js";

/** The parts of an opened task's page (subsession-split.tsx puts them together). */

const CARD = "rounded-lg bg-card/70";
const heading = "m-0 text-micro font-medium tracking-caps text-muted-foreground uppercase";
const chevron = "size-3.5 shrink-0 text-muted-foreground transition-transform duration-(--motion-move) group-hover:text-foreground";
const prose = "markdown text-ui! leading-relaxed!";
const list = "m-0 flex list-none flex-col gap-1.5 p-0";

/** Older than today: the date says when, as the time alone would not. */
function shortTime(at: number): string { return differentDay(at, Date.now()) ? messageDateTime(at) : messageTime(at); }
export function When({ at, className }: { at: number; className?: string }) {
  if (!showableTime(at)) return null;
  return <time dateTime={new Date(at).toISOString()} title={messageDateTime(at)} className={cn("shrink-0 text-micro tabular-nums text-muted-foreground", className)}>{shortTime(at)}</time>;
}

// i18n-dynamic: tasks:subsession.plan.*
type StepLook = "done" | "skipped" | ReturnType<typeof planStepLook>;
const STEP_WORDS = { skipped: "tasks:subsession.plan.skipped", done: "tasks:subsession.plan.done", running: "tasks:subsession.plan.inProgress", paused: "tasks:subsession.plan.inProgress", pending: "tasks:subsession.plan.pending", left: "tasks:subsession.plan.left" } as const satisfies Record<StepLook, string>;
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
function PastStep({ look, text, result }: { look: "done" | "left" | "skipped"; text: string; result?: string | undefined }) {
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
    <span className={look === "skipped" ? "text-muted-foreground" : "sr-only"}>{i18n.t(STEP_WORDS[look])}: </span>
    <span ref={words} data-words="" className={cn("min-w-0 flex-1", open ? "[overflow-wrap:anywhere]" : "truncate", look === "done" ? "text-foreground/80" : "text-muted-foreground")}>{text}</span></>;
  return <li data-look={look} className="text-meta leading-snug">
    {opens ? <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className={cn(row, "group cursor-pointer rounded")}>
      {line}<ChevronDown aria-hidden="true" className={cn(chevron, "mt-px opacity-60", !open && "-rotate-90")} /></button>
      : <div data-line="" className={row}>{line}</div>}
    {result ? <Reveal open={open}><p className="m-0 pt-0.5 pr-5.5 pl-5 text-muted-foreground [overflow-wrap:anywhere]">{result}</p></Reveal> : null}</li>;
}
const PastSteps = ({ done, left, skipped = [] }: { skipped?: string[]; done: readonly WebSubsessionDoneStep[]; left: readonly string[] }) => <ol className={list}>
  {done.map((step, i) => <PastStep key={`${step.at}\n${step.text}\n${done.slice(0, i).filter(other => other.at === step.at && other.text === step.text).length}`} look="done" text={step.text} result={step.result} />)}
  {skipped.map((text, i) => <PastStep key={`skipped ${i}`} look="skipped" text={text} />)}
  {left.map((text, i) => <PastStep key={`left ${i}`} look="left" text={text} />)}</ol>;

/** The plan: the steps behind it in one line that opens, those of earlier rounds first; then the current one and those ahead. An ended task's is that line alone. */
export const PlanCard = memo(function PlanCard({ plan, running }: { plan: Plan; running: boolean }) {
  const { t } = useTranslation("tasks");
  const [open, setOpen] = useState(false);
  const { live, done, doneCount, ahead, left, earlier, skipped = [] } = plan;
  const count = { done: doneCount ?? done.length, total: (doneCount ?? done.length) + ahead.length + left.length + skipped.length };
  const now = done.length + left.length + skipped.length > 0, before = earlier.done.length + earlier.left.length > 0;
  const latest = t("subsession.plan.latest", { count: done.length });
  const steps = doneCount === undefined ? latest : left.length + skipped.length > 0 ? t("subsession.plan.count", count) : t("subsession.plan.doneSteps", { count: count.done });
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
        {now && <div data-round="this" className={cn(before && "pt-3")}>{before ? <p className={caption}>{t("subsession.plan.thisRound")}</p> : doneCount !== undefined && doneCount > done.length ? <p className={caption}>{latest}</p> : null}<PastSteps done={done} skipped={skipped} left={left} /></div>}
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
export function ResultMessage({ id, report }: { id: string; report: StoryReport }) {
  const { t } = useTranslation("tasks");
  return <div data-from="task" data-testid="subsession-result" data-round={report.round}>
    <div className={meta}><span className="font-medium text-foreground/80">{t("subsession.task")}</span>
      {report.at !== undefined && <When at={report.at} />}</div>
    <Report id={id} report={report} />
  </div>;
}

/** The owner action stays in place after it is answered. */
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

export function Updates({ updates, compactions }: { updates?: WebSubsessionUpdate[] | undefined; compactions?: WebSubsessionCompaction[] | undefined }) {
  const { t } = useTranslation("tasks");
  const [open, setOpen] = useState(false);
  const lines = updateLines(updates, compactions);
  if (lines.length === 0) return null;
  const row = ({ key, kind, at: when, text }: UpdateLine) => { const quiet = kind === "milestone" || kind === "compaction"; return <li key={key} data-line="" data-kind={kind} className="flex flex-wrap items-start gap-x-2 text-meta leading-snug">
    <span aria-hidden="true" className={cn("mx-[4px] mt-[6px] size-1 shrink-0 rounded-full", quiet ? "bg-muted-foreground/50" : "bg-primary/70")} />
    <span className={cn("min-w-[min(11em,100%)] flex-1 [overflow-wrap:anywhere]", quiet ? "text-muted-foreground" : "text-foreground/85", kind === "compaction" && "tabular-nums")}>{text}</span>
    {/* A long date (another day's) that leaves the text no room goes under it, at the line's end. */}
    <When at={when} className="ml-auto" />
  </li>; };
  return <div data-testid="subsession-updates" className="mt-2">
    <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}
      className="group flex w-full items-center gap-2 rounded py-1 text-meta text-muted-foreground hover:text-foreground">
      <ChevronDown aria-hidden="true" className={cn(chevron, !open && "-rotate-90")} />
      {t("subsession.updates.heading")} <span className="tabular-nums">{lines.length}</span>
    </button>
    <Reveal open={open}><ol className={cn(list, "pt-1.5")}>{lines.map(row)}</ol></Reveal>
  </div>;
}

export function Foot({ detail }: { detail: WebSubsessionDetail }) {
  const [open, setOpen] = useState(false);
  const { t } = useTranslation("tasks");
  const context = contextReading(detail.context);
  return <div data-testid="subsession-foot">
    <div className="flex flex-wrap items-center justify-between gap-x-3 text-micro text-muted-foreground">
      <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}
        className="group flex cursor-pointer items-center gap-1 rounded py-1 transition-colors hover:text-foreground">{t("brief.heading")}<ChevronDown aria-hidden="true" className={cn(chevron, "size-3", !open && "-rotate-90")} /></button>
      {context && <span data-line="" className="py-1 tabular-nums">{t("subsession.context.reading", { reading: context.text })}</span>}</div>
    <Reveal open={open} className="pt-1.5 text-meta leading-relaxed"><section aria-label={t("brief.heading")} data-testid="subsession-brief">
      {detail.quote && <blockquote className="m-0 mb-2 text-muted-foreground"><Text breaks>{`“${detail.quote.join("\n")}”`}</Text></blockquote>}
      <div className="markdown text-meta! leading-relaxed!"><Text>{detail.briefTruncated ? t("brief.truncated", { text: detail.brief }) : detail.brief}</Text></div></section></Reveal>
  </div>;
}
