import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { COMPOSER_FIELD, COMPOSER_FORM, COMPOSER_SEND } from "./composer-frame.js";
import { ArrowLeft, ArrowUp, Check, ChevronUp } from "lucide-react";
import type { WebDecision, WebSubsession, WebSubsessionDetail, WebTask } from "../../src/web/protocol.js";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Reveal } from "@/components/ui/collapsible";
import { api, ApiError, SUBSESSION_GROUPS } from "./api.js";
import { Text } from "./markdown.js";
import { LinkedProject, ShelfLinksInline } from "./shelf-link.js";
import { PullRequestRow } from "./pull-requests.js";
import { ModelBadge } from "./model-badge.js";
import { isShellTask, shellLabel } from "./shell.js";
import { StatusMark, subsessionMark } from "./status-mark.js";
import { SplitPage } from "./subsession-split.js";
import type { ChooseOption } from "./question.js";
import { endsWithQuestion, ownerWroteLast } from "./task-story.js";
import { OWNER_BUBBLE, When } from "./task-story-view.js";
import { createCompositionGuard } from "./compose-keys.js";
import { answered, askOf, sameAsk, canRetrySend, contextIsHigh, shownContext, contextReading, SUBSESSIONS_RETRY_MS, updatePending, usePending, subsessionState, subsessionStateLabel, isWorkingState, asksOwner, subsessionAsk, withListBackground, showableTime, subsessionGroupName, subsessionPlace, PlaceTitlesContext, type AskOf, type PendingSubsessionMessage } from "./subsessions.js";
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

/** One sub-session in the Tasks rail; writing to it is `/s <id> …` in the DM. Re-read on `revision`. What is shown, and where: task-story.ts, subsession-split.tsx. */
export function SubsessionView({ summary, revision, onBack, send, done, decisions, choose, work }: { summary: WebSubsession; revision: number; onBack: () => void; send?: SubsessionSend; done?: SubsessionDone; decisions?: Record<number, WebDecision> | undefined; choose?: ChooseOption | undefined;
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
  /** A Done on its way, or why it failed. */
  const [marking, setMarking] = useState<{ answers: AskOf | undefined; error?: keyof typeof DONE_ERRORS }>();
  // An answer on its way counts at once; one that fails brings back what was asked.
  const asked = askOf(current);
  const answer = (!marking?.error && sameAsk(marking?.answers, asked)) || pending.some((m) => m.state === "sending" && sameAsk(m.answers, asked));
  const shown = withListBackground(detail, answer ? answered(current) : current);
  const state = subsessionState(shown);
  const place = subsessionPlace(shown, useContext(PlaceTitlesContext));
  // Not before the conversation has been read: a message must have somewhere to show.
  const writable = !!send && shown.writable && status !== "gone" && !!detail;
  const running = isWorkingState(state);

  const deliver = (message: PendingSubsessionMessage) => {
    if (!send) return;
    const answers = askOf(summary);
    setMarking(undefined);
    setPending((old) => [...old.filter((m) => m.requestId !== message.requestId), { ...message, state: "sending", error: undefined, answers }]);
    void send(id, message.requestId, message.text).then((task) => {
      if (answers && task.ownerAction === undefined) setMarked({ task, report: answers.report });
      // Kept (as sent) until a read of the conversation has it, so it never blinks out in between.
      setPending((old) => old.map((m) => m.requestId === message.requestId ? { ...m, state: "sent", revision: task.revision } : m));
      setReload((n) => n + 1);
    }, (error: unknown) => {
      setPending((old) => old.map((m) => m.requestId === message.requestId ? { ...m, state: "failed", error: errorKey(error) } : m));
    });
  };
  const asks = subsessionAsk(shown);
  const onChoose = useCallback<ChooseOption>(async (question, option) => { await choose?.(question, option); setReload((n) => n + 1); }, [choose]);
  const markDone = done && ((report: number) => {
    setMarking({ answers: asked });
    void done(id, report).then((task) => { setMarking(undefined); setMarked({ task, report }); setReload((n) => n + 1); },
      (error: unknown) => { setMarking({ answers: asked, error: doneErrorKey(error) }); });
  });
  const context = contextReading(shownContext(detail, current));
  // As this reading has it, unless the page heard since how it stands.
  const decision = choose && detail?.decision && (decisions?.[detail.decision.id] ?? detail.decision);
  // What it waits for, unless that is the question the page ends on; of a failed task, why it failed.
  const reason = state === "waitingOwner" || state === "waiting" ? (decision || (detail && endsWithQuestion(detail)) ? undefined : detail?.waitingReason)
    : state === "failed" ? detail?.updates?.flatMap((update) => update.kind === "milestone" && update.milestone === "failed" ? [update.reason] : [])[0] : undefined;
  // Sent ones the conversation now has are done with.
  useEffect(() => {
    if (!detail || !pending.length) return;
    updatePending(id, (old) => old.some((m) => m.state === "sent" && m.revision !== undefined && detail.revision >= m.revision)
      ? old.filter((m) => !(m.state === "sent" && m.revision !== undefined && detail.revision >= m.revision)) : old);
  }, [detail, id, pending.length]);
  // A bubble whose message this reading already has is not drawn twice.
  const onTheirWay = useMemo(() => pending.filter((m) => !(m.state === "sent" && (!detail || (m.revision !== undefined && detail.revision >= m.revision)))), [pending, detail]);
  const sending = useMemo(() => onTheirWay.map((m) => m.requestId), [onTheirWay]);
  const waits = !!detail && detail.status === "finished" && ownerWroteLast(detail) && onTheirWay.length === 0;
  // The report the Done answers. Kept once it is answered: the greyed ask keeps its button's room.
  const [answers, setAnswers] = useState(shown.reportSeq);
  if (shown.reportSeq !== undefined && shown.reportSeq !== answers) setAnswers(shown.reportSeq);
  const report = shown.reportSeq ?? answers;
  return <LinkedProject value={shown.parent?.kind === "project" ? shown.parent.sessionId : undefined}><ShelfLinksInline value={true}><section className="motion-from-right flex min-h-0 flex-1 flex-col" aria-labelledby="subsession-heading" data-subsession={id}>
    <SplitPage id={id} task={current} detail={detail} decision={decision} onChoose={onChoose} asks={asks} running={running} sending={sending} unsent={pending.some((m) => m.state === "failed")} pending={pending}
      note={!detail && <p className="m-0 text-ui text-muted-foreground" role="status">{status === "loading" ? t("note.loading") : status === "gone" ? t("subsession.gone") : t("note.error")}</p>}
      button={markDone && report !== undefined && <MarkDone onClick={() => markDone(report)} />}
      tail={<>{onTheirWay.map((message) => <li key={message.requestId} className="min-w-0"><PendingBubble message={message} onRetry={() => deliver(message)} onDiscard={() => setPending((old) => old.filter((m) => m.requestId !== message.requestId))} /></li>)}
        {waits && <li role="status" data-testid="subsession-answering" className="flex items-center gap-1.5 text-meta text-muted-foreground">{current.answering === true ? <><StatusMark status="running" />{t("subsession.looking")}</> : t("subsession.sent")}</li>}</>}>
      {(toggle) => <>
      {/* The rail's close button stands over this row's end (tasks-panel.tsx). */}
      <div className="mb-2 flex min-h-8 items-center justify-between pr-9.5 max-phone:mb-0 max-phone:min-h-10 max-phone:pr-11.5">
        <Button variant="quiet" size="sm" onClick={onBack} aria-label={t("back")}
          className="gap-1 px-2">
          <ArrowLeft className="size-4" strokeWidth={1.75} />{t("heading")}</Button>
        {toggle}
      </div>
      <div className="mb-3 px-2.5">
        <h2 id="subsession-heading" className="m-0 text-prose leading-snug font-semibold text-wrap [overflow-wrap:anywhere] short:truncate">{shown.title}</h2>
        {/* In a short window the state and the pull requests share a line: the state keeps its word, and the pull requests scroll sideways in what is left. */}
        <div className="short:flex short:items-center short:gap-2"><div className="mt-1 flex min-w-0 items-start gap-1.5 short:max-w-[65%] short:shrink-0">
          <StatusMark status={subsessionMark(state)} {...(running && shown.progress ? { progress: shown.progress } : {})} />
          {/* The state comes first: a long model name gives way to it, and only a state that fills the line leaves the name a little room (4.5rem, after the mark and the gaps). */}
          <p className="m-0 min-w-0 text-meta text-muted-foreground [overflow-wrap:anywhere] not-last:max-w-[calc(100%-6.125rem)] not-last:shrink-0 short:truncate" data-testid="subsession-state">
            <span className={cn("font-medium", asksOwner(state) ? "text-warn" : running && "text-primary")}>{subsessionStateLabel(shown)}</span>
            {/* A group's task: which group started it (its words and report go back there). */}
            {place ? <> · <span data-testid="subsession-group">{place.label}</span></> : null}
            {reason ? <> · <span data-testid="subsession-reason">{reason}</span></> : null}
            {showableTime(shown.lastActivityAt) ? <> · <When at={shown.lastActivityAt} className="text-meta" /></> : null}
            {/* Only when it is filling up: the foot of what the task is now has it always. */}
            {context && contextIsHigh(context) ? <> · <span data-testid="subsession-context" className="font-medium tabular-nums text-warn">{t("subsession.context.reading", { reading: context.text })}</span></> : null}</p>
          {(shown.model || shown.agent || shown.backend === "managed") && <span data-testid="subsession-model" className="ml-auto flex min-w-0 pl-1"><ModelBadge model={shown.model} className="ml-0 min-w-0 shrink"
            {...(shown.backend === "managed" ? { cloud: { ...(shown.spentUsd !== undefined ? { spentUsd: shown.spentUsd } : {}), ...(shown.budgetUsd !== undefined ? { budgetUsd: shown.budgetUsd } : {}) } } : {})}
            {...(shown.agent ? { agent: shown.agent } : {})} /></span>}
        </div>
        <PullRequestRow list={(detail ?? current).pullRequests} className="short:mt-1 short:ml-auto short:min-w-0 short:flex-nowrap short:overflow-x-auto short:[scrollbar-width:none]" /></div>
      </div></>}
    </SplitPage>
    {work && <WorkDock {...work} />}
    {status === "gone" && detail && <p role="status" className="m-0 mx-2.5 mb-2 text-meta text-muted-foreground">{t("subsession.gone")}</p>}
    {marking?.error && asks !== undefined && sameAsk(marking.answers, asked) && <p role="status" data-testid="subsession-done-error" className="m-0 mx-2.5 mb-1.5 text-meta text-muted-foreground">{i18n.t(DONE_ERRORS[marking.error])}</p>}
    {send && <SubsessionComposer id={id} title={shown.title} writable={writable} ended={!shown.writable} group={shown.group ? subsessionGroupName(shown.group) : undefined} onSend={(text) => deliver({ requestId: crypto.randomUUID(), text, state: "sending" })} />}
  </section></ShelfLinksInline></LinkedProject>;
}

/** What it runs in the background, in one line on the composer: always in sight, and the page is not pushed down by it. Opens upwards. */
function WorkDock({ running, latest, rows }: SubsessionWork) {
  const { t } = useTranslation("tasks");
  const [open, setOpen] = useState(false);
  return <section aria-label={t("subsession.work.heading")} data-testid="subsession-work" className="mx-2.5 mb-0.5 border-t">
    <Reveal open={open}><div className="-mx-2.5 max-h-[32vh] overflow-y-auto pt-1">{rows}</div></Reveal>
    <button type="button" data-press="row" aria-expanded={open} onClick={() => setOpen((v) => !v)}
      className="group flex w-full cursor-pointer items-center gap-2 rounded-lg px-1 py-1.5 text-left text-meta text-muted-foreground transition-colors hover:text-foreground">
      <StatusMark status="running" /><span className="shrink-0">{t("subsession.work.running", { count: running })}</span>
      <span className="min-w-0 flex-1 truncate opacity-80">{!open && latest ? isShellTask(latest.taskType) ? shellLabel(latest.description) : latest.description : null}</span>
      <ChevronUp aria-hidden="true" className={cn("size-3.5 shrink-0 transition-transform duration-(--motion-move)", open && "rotate-180")} /></button>
  </section>;
}

const LINK = "underline underline-offset-2 hover:text-foreground";
function PendingBubble({ message, onRetry, onDiscard }: { message: PendingSubsessionMessage; onRetry: () => void; onDiscard: () => void }) {
  const { t } = useTranslation("tasks");
  const failed = message.state === "failed";
  const retry = failed && canRetrySend(message.error);
  return <div data-from="owner" data-pending={message.state} className="flex flex-col items-end">
    <div className={cn(OWNER_BUBBLE, "opacity-70")}><Text breaks>{message.text}</Text></div>
    <p role="status" className="m-0 mt-1 text-right text-micro text-muted-foreground">
      {message.state === "sent" ? t("subsession.sent") : failed ? <>{i18n.t(ERRORS[(message.error ?? "network") as keyof typeof ERRORS])}{retry && <> · <button type="button" onClick={onRetry} className={LINK}>{t("subsession.retry")}</button></>} · <button type="button" className={LINK}
        onClick={(event) => { event.currentTarget.closest<HTMLElement>("[tabindex]")?.focus({ preventScroll: true }); onDiscard(); }}>{t("subsession.discard")}</button></> : t("subsession.sending")}</p>
  </div>;
}

const SUBSESSION_COMPOSER_MAX_HEIGHT = 160;
function fitSubsessionComposer(element: HTMLTextAreaElement | null) {
  if (!element) return;
  element.style.height = "auto";
  element.style.height = `${Math.min(element.scrollHeight, SUBSESSION_COMPOSER_MAX_HEIGHT)}px`;
}

/** A small composer, the DM's in miniature: Enter sends (IME-safe), Shift+Enter breaks the line. */
function SubsessionComposer({ id, title, writable, ended, group, onSend }: { id: string; title: string; writable: boolean; ended: boolean;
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
    {ended && <p role="status" className="m-0 mb-1.5 text-micro text-muted-foreground">{t("subsession.ended")}</p>}
    {!ended && group !== undefined && <p id={`subsession-group-note-${id}`} data-testid="subsession-group-note" className="m-0 mb-1.5 text-micro text-muted-foreground [overflow-wrap:anywhere]">{t("subsession.groupSees", { group })}</p>}
    <form onSubmit={submit} className={COMPOSER_FORM}>
      <label className="sr-only" htmlFor={`subsession-message-${id}`}>{t("subsession.label", { title })}</label>
      <Textarea ref={input} id={`subsession-message-${id}`} data-testid="subsession-input" aria-describedby={!ended && group !== undefined ? `subsession-group-note-${id}` : undefined} value={draft} maxLength={16_000} rows={1} disabled={!writable}
        placeholder={t("subsession.placeholder")}
        className={cn(COMPOSER_FIELD, "max-h-40 pr-2 py-[7px] text-ui leading-[22px] disabled:opacity-70 md:text-ui")}
        onChange={(e) => setDraft(e.target.value)} onCompositionStart={() => ime.current.start()} onCompositionEnd={() => ime.current.end()} onKeyUp={() => ime.current.keyUp()}
        onKeyDown={(e) => { if (ime.current.shouldSubmit({ key: e.key, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing, keyCode: e.keyCode })) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }} />
      <Button type="submit" size="icon" aria-label={t("subsession.send", { title })} disabled={!canSend}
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
  return <Button type="button" size="xs" data-testid="subsession-done" onClick={onClick} title={t("subsession.markDone.title")}
    className="px-2"><Check className="size-3.5" aria-hidden="true" />{t("subsession.markDone.label")}</Button>;
}
