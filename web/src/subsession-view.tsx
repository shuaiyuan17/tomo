import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { COMPOSER_FIELD, COMPOSER_FORM, COMPOSER_SEND } from "./composer-frame.js";
import { ArrowDown, ArrowLeft, ArrowUp, Check, ChevronUp } from "lucide-react";
import type { WebSubsession, WebSubsessionDetail, WebTask } from "../../src/web/protocol.js";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Reveal } from "@/components/ui/collapsible";
import { api, ApiError, SUBSESSION_GROUPS } from "./api.js";
import { Text } from "./markdown.js";
import { ShelfLinksInline } from "./shelf-link.js";
import { PullRequestRow } from "./pull-requests.js";
import { IdPill } from "./id-pill.js";
import { isShellTask, shellLabel } from "./shell.js";
import { StatusMark, subsessionMark } from "./status-mark.js";
import { showItem, StoryScroll } from "./story-scroll.js";
import { endsWithQuestion, ownerWroteLast, readStory, type TaskStory } from "./task-story.js";
import { Ask, History, OWNER_BUBBLE, StoryRow, When } from "./task-story-view.js";
import { RAIL_SCROLL, useScrollbarInPadding } from "./rail-scroll.js";
import { createCompositionGuard } from "./compose-keys.js";
import { answered, canRetrySend, contextIsHigh, shownContext, contextReading, SUBSESSIONS_RETRY_MS, updatePending, usePending, subsessionState, subsessionStateLabel, isWorkingState, asksOwner, subsessionAsk, withListBackground, showableTime, subsessionGroupName, type PendingSubsessionMessage } from "./subsessions.js";
import { i18n, useTranslation } from "./i18n/index.js";

// i18n-dynamic: tasks:subsession.error.*
// i18n-dynamic: tasks:subsession.markDone.error.*

/** How the view sends the owner's words: resolves when the task has them, rejects with the refusal. */
export type SubsessionSend = (id: string, requestId: string, text: string) => Promise<WebSubsession>;
/** How the view marks a finished task's report done (by the report number it showed): resolves with the task, rejects with the refusal. */
export type SubsessionDone = (id: string, report: number) => Promise<WebSubsession>;

const ERRORS = {
  subsession_ended: "tasks:subsession.error.ended", subsession_inbox_full: "tasks:subsession.error.full",
  subsession_not_found: "tasks:subsession.error.gone", subsessions_unavailable: "tasks:subsession.error.unavailable",
  subsession_secret: "tasks:subsession.error.secret", network: "tasks:subsession.error.network",
} as const;
/** Which message a failed send shows, by the refusal's code; anything unknown counts as the network. */
const errorKey = (error: unknown): keyof typeof ERRORS =>
  error instanceof ApiError && error.code in ERRORS ? error.code as keyof typeof ERRORS : "network";

const DONE_ERRORS = {
  subsession_nothing_to_do: "tasks:subsession.markDone.error.nothing", subsession_newer_report: "tasks:subsession.markDone.error.newer",
  subsession_not_found: "tasks:subsession.markDone.error.gone", subsessions_unavailable: "tasks:subsession.markDone.error.unavailable",
  network: "tasks:subsession.markDone.error.network",
} as const;
const doneErrorKey = (error: unknown): keyof typeof DONE_ERRORS =>
  error instanceof ApiError && error.code in DONE_ERRORS ? error.code as keyof typeof DONE_ERRORS : "network";

type Status = "loading" | "ready" | "gone" | "error";

/** `latest`: the newest of those running. */
export interface SubsessionWork { running: number; latest: WebTask | undefined; rows: ReactNode }

/** One sub-session in the Tasks rail; writing to it is `/s <id> …` in the DM. Re-read on `revision`. What is shown, and in what order: task-story.ts. */
export function SubsessionView({ summary, revision, onBack, send, done, work }: { summary: WebSubsession; revision: number; onBack: () => void; send?: SubsessionSend; done?: SubsessionDone;
  /** What it runs in the background, as rows the rail draws; absent when nothing runs. */
  work?: SubsessionWork | undefined }) {
  const { t } = useTranslation("tasks");
  const [detail, setDetail] = useState<WebSubsessionDetail>();
  const [status, setStatus] = useState<Status>("loading");
  const pending = usePending(summary.id);
  const setPending = (update: (old: PendingSubsessionMessage[]) => PendingSubsessionMessage[]) => updatePending(summary.id, update);
  const [reload, setReload] = useState(0);
  const id = summary.id;
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    void api<WebSubsessionDetail>(`/subsessions/${encodeURIComponent(id)}?${SUBSESSION_GROUPS}`, { signal: controller.signal }).then((value) => { setDetail(value); setStatus("ready"); },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        // Only a 404 means the task is gone; anything else (the table unreadable for a moment, the network) is read again.
        if (error instanceof ApiError && error.status === 404) { setStatus("gone"); return; }
        setStatus("error");
        timer = setTimeout(() => setReload((n) => n + 1), SUBSESSIONS_RETRY_MS);
      });
    return () => { controller.abort(); clearTimeout(timer); };
  }, [id, revision, reload]);
  // The task as Done (or a message to it, which answers the ask too) returned it, while the list still shows
  // the ask it cleared: the list can lag (coalesced), or no longer carry the task (an old one leaves it once it
  // no longer needs the owner) so the rail keeps the summary it was opened with. A list showing anything else
  // wins: a newer report, or the same one asking again (the main conversation put it back, newer activity).
  const [marked, setMarked] = useState<{ task: WebSubsession; report: number }>();
  const current = marked && summary.ownerAction !== undefined && summary.reportSeq === marked.report && summary.lastActivityAt <= marked.task.lastActivityAt ? marked.task : summary;
  /** A Done on its way, by its report's number, or why it failed. */
  const [marking, setMarking] = useState<{ report: number; error?: keyof typeof DONE_ERRORS }>();
  // An answer on its way counts at once; one that fails brings back what was asked.
  const answer = current.reportSeq !== undefined && ((marking?.report === current.reportSeq && !marking.error) || pending.some((m) => m.state === "sending" && m.answers === current.reportSeq));
  const shown = withListBackground(detail, answer ? answered(current) : current);
  const state = subsessionState(shown);
  // Not before the conversation has been read: a message must have somewhere to show.
  const writable = !!send && shown.writable && status !== "gone" && !!detail;
  const running = isWorkingState(state);

  const deliver = (message: PendingSubsessionMessage) => {
    if (!send) return;
    const asked = summary.ownerAction !== undefined ? summary.reportSeq : undefined;
    setMarking(undefined);
    setPending((old) => [...old.filter((m) => m.requestId !== message.requestId), { ...message, state: "sending", error: undefined, answers: asked }]);
    void send(id, message.requestId, message.text).then((task) => {
      if (asked !== undefined && task.ownerAction === undefined) setMarked({ task, report: asked });
      // Kept (as sent) until a read of the conversation has it, so it never blinks out in between.
      setPending((old) => old.map((m) => m.requestId === message.requestId ? { ...m, state: "sent", revision: task.revision } : m));
      setReload((n) => n + 1);
    }, (error: unknown) => {
      setPending((old) => old.map((m) => m.requestId === message.requestId ? { ...m, state: "failed", error: errorKey(error) } : m));
    });
  };
  const asks = subsessionAsk(shown);
  const [read, setRead] = useState<{ detail: WebSubsessionDetail; asks: string | undefined; story: TaskStory }>();
  if (detail && (read?.detail !== detail || read.asks !== asks))
    setRead({ detail, asks, story: readStory(read?.story, detail, asks === undefined ? undefined : { text: asks, ...(shown.reportSeq !== undefined ? { round: shown.reportSeq } : {}) }) });
  const story = read?.story;
  const markDone = done && ((report: number) => {
    setMarking({ report });
    void done(id, report).then((task) => { setMarking(undefined); setMarked({ task, report }); setReload((n) => n + 1); },
      (error: unknown) => { setMarking({ report, error: doneErrorKey(error) }); });
  });
  const context = contextReading(shownContext(detail, current));
  // What it waits for, unless that is the question the page ends on; of a failed task, why it failed.
  const reason = state === "waitingOwner" || state === "waiting" ? (detail && story && endsWithQuestion(detail, story) ? undefined : detail?.waitingReason)
    : state === "failed" ? detail?.updates?.flatMap((update) => update.kind === "milestone" && update.milestone === "failed" ? [update.reason] : [])[0] : undefined;
  // Sent ones the conversation now has are done with.
  useEffect(() => {
    if (!detail || !pending.length) return;
    updatePending(id, (old) => old.some((m) => m.state === "sent" && m.revision !== undefined && detail.revision >= m.revision)
      ? old.filter((m) => !(m.state === "sent" && m.revision !== undefined && detail.revision >= m.revision)) : old);
  }, [detail, id, pending.length]);
  return <ShelfLinksInline value={true}><section className="motion-from-right flex min-h-0 flex-1 flex-col" aria-labelledby="subsession-heading" data-subsession={id}>
    <div className="mb-2 flex items-start gap-1.5 pr-2.5">
      <Button variant="ghost" size="sm" onClick={onBack} aria-label={t("back")}
        className="h-8 shrink-0 gap-1 rounded-lg px-2 text-[13px] text-muted-foreground hover:bg-foreground/[0.07] hover:text-foreground">
        <ArrowLeft className="size-4" strokeWidth={1.75} />{t("heading")}</Button>
    </div>
    <StoryPage id={id} task={current} detail={detail} story={story} status={detail ? "ready" : status} pending={pending} onRetry={deliver} running={running}
      asks={asks} answering={current.answering === true} report={shown.reportSeq} markDone={markDone}>
      <div className="mb-3 px-2.5">
        <h2 id="subsession-heading" className="m-0 text-[15px] leading-snug font-semibold text-wrap [overflow-wrap:anywhere]"><IdPill id={id} className="mr-1.5 align-[1.5px]" />{shown.title}</h2>
        <div className="mt-1 flex items-start gap-1.5">
          <StatusMark status={subsessionMark(state)} {...(running && shown.progress ? { progress: shown.progress } : {})} />
          <p className="m-0 min-w-0 text-[12px] leading-[19.5px] text-muted-foreground [overflow-wrap:anywhere]" data-testid="subsession-state">
            <span className={cn("font-medium", asksOwner(state) ? "text-warn" : running && "text-primary")}>{subsessionStateLabel(shown)}</span>
            {/* A group's task: which group started it (its words and report go back there). */}
            {shown.group ? <> · <span data-testid="subsession-group">{t("subsession.inGroup", { group: subsessionGroupName(shown.group) })}</span></> : null}
            {reason ? <> · <span data-testid="subsession-reason">{reason}</span></> : null}
            {showableTime(shown.lastActivityAt) ? <> · <When at={shown.lastActivityAt} className="text-[12px]" /></> : null}
            {/* Only when it is filling up: "So far" has it always. */}
            {context && contextIsHigh(context) ? <> · <span data-testid="subsession-context" className="font-medium tabular-nums text-warn">{t("subsession.context.reading", { reading: context.text })}</span></> : null}</p>
        </div>
        <PullRequestRow list={(detail ?? current).pullRequests} />
      </div>
    </StoryPage>
    {work && <WorkDock {...work} />}
    {status === "gone" && detail && <p role="status" className="m-0 mx-2.5 mb-2 text-[11.5px] text-muted-foreground">{t("subsession.gone")}</p>}
    {marking?.error && asks !== undefined && marking.report === shown.reportSeq && <p role="status" data-testid="subsession-done-error" className="m-0 mx-2.5 mb-1.5 text-[11.5px] text-muted-foreground">{i18n.t(DONE_ERRORS[marking.error])}</p>}
    {send && <SubsessionComposer id={id} writable={writable} ended={!shown.writable} group={shown.group ? subsessionGroupName(shown.group) : undefined} onSend={(text) => deliver({ requestId: crypto.randomUUID(), text, state: "sending" })} />}
  </section></ShelfLinksInline>;
}

/**
 * The page itself: `children` (its header, which stays), then what scrolls. Its order and what is
 * folded are the story's; where it is scrolled to is StoryScroll's.
 */
function StoryPage({ id, task, detail, story, status, pending, onRetry, running, asks, answering, report, markDone, children }: { id: string; task: WebSubsession; detail: WebSubsessionDetail | undefined; story: TaskStory | undefined; status: Status;
  pending: readonly PendingSubsessionMessage[]; onRetry: (message: PendingSubsessionMessage) => void; running: boolean; asks: string | undefined; answering: boolean; report: number | undefined; markDone: ((report: number) => void) | undefined; children: ReactNode }) {
  const { t } = useTranslation("tasks");
  const scroller = useRef<HTMLDivElement | null>(null);
  const gutter = useScrollbarInPadding<HTMLDivElement>();
  const scrollRef = useCallback((el: HTMLDivElement | null) => { scroller.current = el; gutter(el); }, [gutter]);
  /** The report that came while its reader was elsewhere, until it has been on screen. */
  const [missed, setMissed] = useState<string>();
  const latest = story?.latestReport;
  useEffect(() => {
    const item = missed === undefined ? undefined : [...scroller.current?.querySelectorAll<HTMLElement>("[data-story-item]") ?? []].find((el) => el.dataset.storyItem === missed);
    if (!item || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) setMissed(undefined); }, { root: scroller.current });
    observer.observe(item);
    return () => observer.disconnect();
  }, [missed]);
  // A bubble whose message this reading already has is not drawn twice.
  const onTheirWay = pending.filter((m) => !(m.state === "sent" && (!detail || (m.revision !== undefined && detail.revision >= m.revision))));
  /** What was there when the page was opened does not fade in. */
  const [first, setFirst] = useState<ReadonlySet<string>>();
  if (story && !first) setFirst(new Set(story.items.map((item) => item.key)));
  const waits = !!detail && detail.status === "finished" && !!story && ownerWroteLast(story) && onTheirWay.length === 0;
  const items = story?.items ?? [];
  /** An ask with no report on the page to stand over; it stays, greyed, like one that has. */
  const [alone, setAlone] = useState<{ text: string; report: number | undefined }>();
  if (asks !== undefined && latest === undefined && (detail || status !== "loading") && (alone?.text !== asks || alone.report !== report)) setAlone({ text: asks, report });
  // `markDone` is a new function on every reading of the list; the rows are not drawn again for it.
  const mark = useRef(markDone);
  useLayoutEffect(() => { mark.current = markDone; });
  const canMark = !!markDone;
  const button = useCallback((of: number) => canMark && <MarkDone onClick={() => mark.current?.(of)} />, [canMark]);
  return <StoryScroll scroller={scroller} drawn={[task, detail, story, pending]} story={story} sending={onTheirWay.map((m) => m.requestId)}
    opensAtEnd={onTheirWay.length > 0 || (!!detail && !!story && endsWithQuestion(detail, story))} onReportMissed={() => setMissed(latest)}>
    {children}
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={scrollRef} className={cn("min-h-0 flex-1 overflow-y-auto px-2.5 pb-3 [overflow-anchor:none]", RAIL_SCROLL)} data-testid="subsession-scroll" tabIndex={0} aria-label={t("subsession.conversation", { id })}>
        {status !== "ready" && <p className="m-0 px-1.5 text-[13px] text-muted-foreground" role="status">{status === "loading" ? t("note.loading") : status === "gone" ? t("subsession.gone") : t("note.error")}</p>}
        <ol className="m-0 flex list-none flex-col gap-3 p-0">
          {detail && story && <li className="min-w-0"><History id={id} story={story} detail={detail} task={task} /></li>}
          {alone && latest === undefined && <li className="min-w-0"><Ask text={alone.text} asks={asks !== undefined} button={alone.report !== undefined && button(alone.report)} /></li>}
          {items.map((item) => <li key={item.key} data-story-item={item.key} className={cn("min-w-0", item.kind === "report" && item.folded && "-mt-1", !first?.has(item.key) && !(item.kind === "entry" && item.entry.from === "owner") && "motion-fade")}>
            <StoryRow id={id} item={item} running={item.kind === "plan" && running} button={button}
              asks={asks !== undefined && item.kind === "report" && item.key === latest && item.asked === report} /></li>)}
          {onTheirWay.map((message) => <li key={message.requestId} className="min-w-0"><PendingBubble message={message} onRetry={() => onRetry(message)} /></li>)}
          {waits && <li role="status" data-testid="subsession-answering" className="flex items-center gap-1.5 text-[12px] leading-[19.5px] text-muted-foreground">{answering ? <><StatusMark status="running" />{t("subsession.looking")}</> : t("subsession.sent")}</li>}
        </ol>
      </div>
      {missed !== undefined && missed === latest && <Button size="sm" data-testid="subsession-new-report" className="motion-fade absolute bottom-2 left-1/2 h-8 -translate-x-1/2 gap-1 rounded-full px-3 text-[12.5px] shadow-(--shadow-float)"
        onClick={() => { if (scroller.current) showItem(scroller.current, missed); setMissed(undefined); scroller.current?.focus({ preventScroll: true }); }}><ArrowDown className="size-3.5" aria-hidden="true" />{t("subsession.newReport")}</Button>}
    </div>
  </StoryScroll>;
}

/** What it runs in the background, in one line on the composer: always in sight, and the page is not pushed down by it. Opens upwards. */
function WorkDock({ running, latest, rows }: SubsessionWork) {
  const { t } = useTranslation("tasks");
  const [open, setOpen] = useState(false);
  return <section aria-label={t("subsession.work.heading")} data-testid="subsession-work" className="mx-2.5 mb-0.5 border-t">
    <Reveal open={open}><div className="-mx-2.5 max-h-[32vh] overflow-y-auto pt-1">{rows}</div></Reveal>
    <button type="button" data-press="row" aria-expanded={open} onClick={() => setOpen((v) => !v)}
      className="group flex w-full cursor-pointer items-center gap-2 rounded-lg px-1 py-1.5 text-left text-[12px] text-muted-foreground transition-colors hover:text-foreground">
      <StatusMark status="running" /><span className="shrink-0">{t("subsession.work.running", { count: running })}</span>
      <span className="min-w-0 flex-1 truncate opacity-80">{!open && latest ? isShellTask(latest.taskType) ? shellLabel(latest.description) : latest.description : null}</span>
      <ChevronUp aria-hidden="true" className={cn("size-3.5 shrink-0 transition-transform duration-200", open && "rotate-180")} /></button>
  </section>;
}

function PendingBubble({ message, onRetry }: { message: PendingSubsessionMessage; onRetry: () => void }) {
  const { t } = useTranslation("tasks");
  const failed = message.state === "failed";
  const retry = failed && canRetrySend(message.error);
  return <div data-from="owner" data-pending={message.state} className="flex flex-col items-end">
    <div className={cn(OWNER_BUBBLE, "opacity-70")}><Text breaks>{message.text}</Text></div>
    <p role="status" className="m-0 mt-1 text-right text-[10.5px] text-muted-foreground">
      {message.state === "sent" ? t("subsession.sent") : failed ? <>{i18n.t(ERRORS[(message.error ?? "network") as keyof typeof ERRORS])}{retry && <> · <button type="button" onClick={onRetry} className="underline underline-offset-2 hover:text-foreground">{t("subsession.retry")}</button></>}</> : t("subsession.sending")}</p>
  </div>;
}

const SUBSESSION_COMPOSER_MAX_HEIGHT = 160;
function fitSubsessionComposer(element: HTMLTextAreaElement | null) {
  if (!element) return;
  element.style.height = "auto";
  element.style.height = `${Math.min(element.scrollHeight, SUBSESSION_COMPOSER_MAX_HEIGHT)}px`;
}

/** A small composer, the DM's in miniature: Enter sends (IME-safe), Shift+Enter breaks the line. */
function SubsessionComposer({ id, writable, ended, group, onSend }: { id: string; writable: boolean; ended: boolean;
  /** A group's task: that group's name. What the owner writes reaches the group's conversation too (the task's conversation is shown there). */
  group?: string; onSend: (text: string) => void }) {
  const { t } = useTranslation("tasks");
  const [draft, setDraft] = useState("");
  const ime = useRef(createCompositionGuard());
  const input = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => { fitSubsessionComposer(input.current); }, [draft]);
  // A width change (the rail dragged, the view hidden under a task and shown again) re-wraps the
  // text: measure again, as the chat's composer does. Its own height change is not one.
  useEffect(() => {
    const element = input.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    let width = element.clientWidth;
    const observer = new ResizeObserver(() => {
      if (element.clientWidth === width) return;
      width = element.clientWidth;
      fitSubsessionComposer(element);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const canSend = writable && draft.trim().length > 0;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!canSend) return;
    onSend(draft.trim());
    setDraft("");
    input.current?.focus();
  };
  return <div className="px-2.5 pt-1">
    {ended && <p role="status" className="m-0 mb-1.5 text-[11px] text-muted-foreground">{t("subsession.ended")}</p>}
    {!ended && group !== undefined && <p id={`subsession-group-note-${id}`} data-testid="subsession-group-note" className="m-0 mb-1.5 text-[11px] text-muted-foreground [overflow-wrap:anywhere]">{t("subsession.groupSees", { group })}</p>}
    <form onSubmit={submit} className={COMPOSER_FORM}>
      <label className="sr-only" htmlFor={`subsession-message-${id}`}>{t("subsession.label", { id })}</label>
      <Textarea ref={input} id={`subsession-message-${id}`} data-testid="subsession-input" aria-describedby={!ended && group !== undefined ? `subsession-group-note-${id}` : undefined} value={draft} maxLength={16_000} rows={1} disabled={!writable}
        placeholder={t("subsession.placeholder", { id })}
        className={cn(COMPOSER_FIELD, "max-h-40 pr-2 py-[7px] text-[13.5px] leading-[22px] disabled:opacity-70 md:text-[13.5px]")}
        onChange={(e) => setDraft(e.target.value)} onCompositionStart={() => ime.current.start()} onCompositionEnd={() => ime.current.end()}
        onKeyDown={(e) => { if (ime.current.shouldSubmit({ key: e.key, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing, keyCode: e.keyCode })) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }} />
      <Button type="submit" size="icon" aria-label={t("subsession.send", { id })} disabled={!canSend}
        className={cn(COMPOSER_SEND, "[&_svg:not([class*='size-'])]:size-4")}><ArrowUp strokeWidth={2.2} /></Button>
    </form>
  </div>;
}

/**
 * "Done" on a task whose report asks the owner to do something: the same as
 * `/s <id> done <report>`. It names the report it was shown with, so a newer
 * report's ask is never cleared by it.
 */
function MarkDone({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation("tasks");
  return <Button type="button" size="sm" data-testid="subsession-done" onClick={onClick} title={t("subsession.markDone.title")}
    className="h-7 gap-1 rounded-lg px-2 text-[12px]"><Check className="size-3.5" aria-hidden="true" />{t("subsession.markDone.label")}</Button>;
}
