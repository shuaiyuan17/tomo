import { flushSync } from "react-dom";
import { useOpeningRows } from "./use-opening-rows.js";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { answerDecision } from "./api.js";
import { ArrowLeftRight, ImagePlus, KeyRound, X } from "lucide-react";
import type { HistoryMessage, WebRequest, WebSession } from "../../src/web/protocol.js";
import { Button } from "@/components/ui/button";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useIntro } from "./intro.js";
import { Mark } from "./app-header.js";
import { ChatRow, ChatScroller, type ChatScrollerHandle } from "./chat-scroller.js";
import { awaitingOutput, chatRows, rowId, rowStamps, runningStep } from "./chat-rows.js";
import { Composer, type ComposerHandle } from "./composer.js";
import { ConversationSwitch } from "./conversation-switch.js";
import { LinkCardsEnabled } from "./link-cards.js";
import { DayDivider, HistorySkeleton, LiveReply, parseHistory, PendingMessage, RecordedMessage, rowHidden, Step, ThinkingDots, type RowActions, type SentAttachments } from "./conversation-rows.js";
import { asSaid, blockKey, interleave, keepSame, messageKey, NO_TOOLS, pendingKey, saidFrom, type Timeline, type TurnOutput } from "./inline-tools.js";
import { trapTab } from "./layers.js";
import { callKey, LeftBehind } from "./left-behind.js";
import { dayDividers, metaShown, previousShown, type MetaStamp } from "./message-meta.js";

import { useAppeared, useWaitShown } from "./motion.js";
import { awaitingOwner, latestRequest, pendingUserMessages, recordedReplyIds } from "./pending.js";
import { agentReactCalls, reactionState, sameReactCalls, type AgentReactCall, type ShownReaction } from "./reactions.js";
import { dropSentPreviews } from "./sent-pictures.js";
import { useSettledHistory } from "./settled-history.js";
import { ToolsUnreadableNote } from "./tool-calls.js";
import { attachmentKinds, dragHasFiles, imageFiles, picturesAtMost, trayOwner } from "./uploads.js";
import type { useHistory } from "./use-history.js";
import { LinkedFileViewer, LinkedProject } from "./shelf-link.js";
import { useQuietWhileHidden } from "./video-player.js";
import { useSessionTools } from "./use-session-tools.js";
import { useToday } from "./subsessions.js";
import { useWebSelector, type WebStore } from "./use-web.js";
import { i18n, Trans, useTranslation } from "./i18n/index.js";

const NO_REACTIONS: readonly ShownReaction[] = [];
const notice = "rounded-xl border bg-muted/60 px-4 py-3 text-ui [&_code]:whitespace-nowrap";

/** Two booleans, so the memoized row re-renders only when one flips. */
function metaProps(previous: MetaStamp | undefined, current: MetaStamp): { showTime: boolean; showChannel: boolean } {
  const shown = metaShown(previous, current);
  return { showTime: shown.time, showChannel: shown.channel };
}

function revokeSentImages(requestId: string, entry?: SentAttachments) {
  if (!entry?.images) return;
  dropSentPreviews(requestId);
  for (const url of entry.images) URL.revokeObjectURL(url);
}
const PREVIEW_GRACE_MS = 10_000;
const HOLD_MS = 400;
/** After what came is laid out and the view is at its end again (a frame or two): not in the same frame. */
const LET_GO_AFTER_MS = 100;

/** `panel`: open beside Home's room or the Shelf, pinned when wide, modal when narrow. */
export const Conversation = memo(function Conversation({ store, agent, session, sessionId, ownerConversation, history: loaded, hidden, inert, panel }: {
  store: WebStore; agent: string; session?: WebSession; sessionId: string;
  ownerConversation: boolean;
  history: ReturnType<typeof useHistory>;
  hidden: boolean;
  inert: boolean;
  panel?: { open: boolean; modal: boolean; shown: boolean; /** Opened or closed since the page loaded: it slides in when shown. */ slide?: boolean; onClose: () => void;
    /** Show another conversation here; the page beside it stays. */ onSelect: (id: string) => void;
    /** Wide only. `main`: the conversation is the middle column. */
    swap?: { main: boolean; /** What trades places with it. */ page: "home" | "shelf"; onToggle: () => void } };
}) {
  const { i18n: activeI18n } = useTranslation(["chat", "common", "home"]);
  const bootstrap = useWebSelector(store, (s) => s.bootstrap);
  const linkCards = useMemo(() => session?.linkPreviews ? { sessionId } : null, [session?.linkPreviews, sessionId]);
  const connection = useWebSelector(store, (s) => s.connection);
  const allBlocks = useWebSelector(store, (s) => s.blocks);
  const requests = useWebSelector(store, (s) => s.requests);
  const decisions = useWebSelector(store, (s) => s.decisions);
  const webReactions = useWebSelector(store, (s) => s.reactions);
  const sessionActivity = useWebSelector(store, (s) => s.activity[sessionId] ?? "");
  const revision = useWebSelector(store, (s) => s.revision);
  const catchUp = useWebSelector(store, (s) => s.catchUp);

  const { status: historyStatus, reload, loadOlder, cut, letGo: letGoOfOld, gone } = loaded;
  const history = useSettledHistory(loaded.history, allBlocks, loaded.caughtUp);
  const intro = useIntro(!!sessionId && historyStatus !== "loading");
  // Only a wait on screen counts: one behind another view showed no skeleton.
  const waited = useWaitShown(!!sessionId && historyStatus === "loading" && !hidden);
  const arrival = waited ? { ...intro, className: cn(intro.className, "motion-fade") } : intro;
  const main = useRef<HTMLElement>(null);
  useQuietWhileHidden(main, hidden);
  const scroller = useRef<ChatScrollerHandle>(null);
  const composer = useRef<ComposerHandle>(null);
  const group = session?.kind === "group";
  const writable = !!session?.writable;
  const live = connection === "live";
  const locked = connection === "locked";
  const { images: uploadsOn, files: filesOn } = attachmentKinds(session, bootstrap?.capabilities);
  // A space that is no project gets the whole drop, so a file left out is said and not lost in silence.
  const wholeDrop = filesOn || picturesAtMost(session);
  const canAttach = !!trayOwner(session) && live && (uploadsOn || filesOn);

  // Gated on `panel.open`, not mount, so closing never refocuses the composer.
  const panelOpen = !!panel?.open, panelModal = !!panel?.modal;
  const closePanel = useRef(panel?.onClose);
  closePanel.current = panel?.onClose;
  useEffect(() => {
    if (!panelOpen) return;
    // Narrow: the close button, so a phone's keyboard does not jump up over the room.
    if (panelModal) main.current?.querySelector<HTMLElement>("[data-chat-close]")?.focus();
    else if (!main.current?.contains(document.activeElement)) composer.current?.focus({ preventScroll: true });
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || inert) return;
      // A menu or the picture viewer over the panel has these keys to itself (the panel is a dialog too, when modal).
      const layer = (event.target as Element | null)?.closest?.("[role=menu], [role=listbox], [role=dialog]");
      if (layer && layer !== main.current) return;
      if (event.key === "Escape") {
        event.preventDefault(); closePanel.current?.(); return;
      }
      if (panelModal && event.key === "Tab" && main.current) trapTab(main.current, event);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [panelOpen, panelModal, inert]);

  const [sent, setSent] = useState<Record<string, SentAttachments>>({});
  const sentRef = useRef(sent);
  sentRef.current = sent;
  useEffect(() => () => {
    for (const [id, entry] of Object.entries(sentRef.current)) revokeSentImages(id, entry);
  }, []);
  // Its bubble waits (HOLD_MS at most) to come in the frame the draft leaves. A ref: holding changes nothing on screen.
  const held = useRef<{ id: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  const [letGo, setLetGo] = useState(0);
  const onSending = useCallback((requestId: string | null) => {
    if (held.current) { clearTimeout(held.current.timer); held.current = null; setLetGo((n) => n + 1); }
    if (requestId) held.current = { id: requestId, timer: setTimeout(() => { held.current = null; setLetGo((n) => n + 1); }, HOLD_MS) };
  }, []);
  useEffect(() => () => clearTimeout(held.current?.timer), []);

  const [confirmDismiss, setConfirmDismiss] = useState<string | null>(null);
  const [flashId, setFlashId] = useState<string>();
  const said = useMemo(() => asSaid(history.messages), [history.messages]);
  const messages = useRef(said);
  messages.current = said;
  const flashTimers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => { const timers = flashTimers.current; return () => { for (const timer of timers) clearTimeout(timer); timers.clear(); }; }, []);
  // One object for the rows' whole life: memoized rows never re-render for a new handler.
  const actions = useMemo<RowActions>(() => ({
    startReply: (message) => composer.current?.startReply(message),
    react: (quote, reaction) => composer.current?.react(quote, reaction),
    resend: (request) => composer.current?.resend(request),
    dismiss: (requestId) => composer.current?.dismiss(requestId),
    confirmDismiss: setConfirmDismiss,
    choose: async (decision, option) => {
      const { bootstrap: now } = store.getState();
      if (!now) throw new Error("not connected");
      store.applyDecision(await answerDecision(decision.id, option, undefined, now, () => store.refreshBootstrap()));
    },
    showMessage: (id) => {
      const message = messages.current.find((m) => m.id === id);
      if (message && !scroller.current?.scrollToRow(rowId(message))) {
        flushSync(() => setFlashId(id));
        scroller.current?.scrollToRow(rowId(message));
      } else setFlashId(id);
      const timer = setTimeout(() => { flashTimers.current.delete(timer); setFlashId((current) => (current === id ? undefined : current)); }, 1_600);
      flashTimers.current.add(timer);
    },
  }), [store]);

  const [dragging, setDragging] = useState(false);
  const dragProps = useMemo(() => ({
    // The page keeps a dragged file from the browser (keepDroppedFilesFromBrowser); here it is shown where it lands, and taken.
    onDragEnter: (e: React.DragEvent) => { if (canAttach && dragHasFiles(e.dataTransfer.types)) setDragging(true); },
    onDragOver: (e: React.DragEvent) => { if (canAttach && dragHasFiles(e.dataTransfer.types)) e.dataTransfer.dropEffect = "copy"; },
    onDragLeave: (e: React.DragEvent) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); },
    onDrop: (e: React.DragEvent) => {
      if (!dragHasFiles(e.dataTransfer.types)) return;
      setDragging(false);
      const images = imageFiles(e.dataTransfer.items);
      composer.current?.attach(wholeDrop ? Array.from(e.dataTransfer.files) : images.length ? images : Array.from(e.dataTransfer.files));
    },
  }), [canAttach, wholeDrop]);

  const durable = useMemo(() => recordedReplyIds(history, gone), [history, gone]);
  useEffect(() => { store.discardRecordedBlocks(durable); }, [durable, store]);
  const blocks = useMemo(() => allBlocks.filter((b) => b.sessionId === sessionId && !durable.has(b.turnId ?? b.requestId)), [allBlocks, sessionId, durable]);
  const sentIds = useMemo(() => new Set(Object.keys(sent)), [sent]);
  const pendingUsers = useMemo(() => pendingUserMessages(requests, history, sessionId, sentIds, gone), [requests, history, sessionId, sentIds, gone]);
  const pendingWithoutSent = useMemo(() => pendingUserMessages(requests, history, sessionId, undefined, gone), [requests, history, sessionId, gone]);
  const requestById = useMemo(() => new Map(requests.map((r) => [r.requestId, r])), [requests]);

  // Once a sent request is recorded in canonical history (or refused), release its preview ObjectURLs.
  useEffect(() => {
    const keys = Object.keys(sent);
    if (!keys.length) return;
    const recordedUsers = new Set<string>();
    for (const m of history.messages) if (m.role === "user" && m.requestId) recordedUsers.add(m.requestId);
    const stale = keys.filter((id) => recordedUsers.has(id) || requestById.get(id)?.state === "refused");
    if (!stale.length) return;
    setSent((old) => {
      let next: Record<string, SentAttachments> | null = null;
      for (const id of stale) {
        if (!(id in old)) continue;
        if (!next) next = { ...old };
        const entry = next[id];
        if (entry?.images) setTimeout(() => revokeSentImages(id, entry), PREVIEW_GRACE_MS);
        delete next[id];
      }
      return next ?? old;
    });
  }, [history.messages, requestById, sent]);

  const newestRequest = useMemo(() => latestRequest(requests, history, sessionId), [requests, history, sessionId]);
  // Until the history is read, nothing says whether an interrupted one still stands.
  const latest = newestRequest?.state === "interrupted" && historyStatus === "loading" ? undefined : newestRequest;
  const turnActive = latest?.state === "running" || latest?.state === "queued" || !!sessionActivity;
  const toolsSince = historyStatus === "ready" || historyStatus === "loading-older"
    // From the message before: the oldest loaded reply has all of its turn's calls, and does not grow once earlier ones load.
    ? (history.nextCursor && said[0] ? history.previous?.at ?? saidFrom(said[0]) : 0) : null;
  const tools = useSessionTools(sessionId, toolsSince, revision, turnActive, store.onToolEvent);
  const toolsCutoff = history.nextCursor ? toolsSince ?? 0 : 0;
  // What a call did not touch stays the same object, so the memoized history does not render for it.
  const lastTimeline = useRef<Timeline>(undefined);
  const timeline = useMemo(() => {
    const next = interleave(said, tools.items, toolsCutoff, { live: blocks, pending: pendingUsers, here: { sessionId, ownerConversation }, turns: tools.turns, previous: history.previous });
    return lastTimeline.current = lastTimeline.current ? keepSame(lastTimeline.current, next) : next;
  }, [said, tools.items, tools.turns, toolsCutoff, blocks, pendingUsers, sessionId, ownerConversation, history.previous]);
  const parsed = useMemo(() => parseHistory(said), [said]);
  const messageIndex = useMemo(() => new Map(said.map((m, i) => [m.id, i])), [said]);
  // Short quotes match for sure only once the whole history is loaded (an older "OK" may be the one).
  const complete = !history.nextCursor;
  // The same react calls keep the same list, so a poll with other tool calls recomputes no reactions.
  const lastReactCalls = useRef<AgentReactCall[]>([]);
  const reactCalls = useMemo(() => {
    const next = agentReactCalls(tools.items);
    if (!sameReactCalls(lastReactCalls.current, next)) lastReactCalls.current = next;
    return lastReactCalls.current;
  }, [tools.items]);
  const { pilled, reactions } = useMemo(() => reactionState(said, pendingWithoutSent, webReactions, group, complete, reactCalls),
    [said, pendingWithoutSent, webReactions, group, complete, reactCalls]);
  // A pick shows on its question; it has a bubble only where the question is not on the page.
  const asked = useMemo(() => new Set(said.flatMap((m) => m.decision?.id ?? [])), [said]);
  const onItsQuestion = useCallback((message: HistoryMessage) => !!message.picked && asked.has(message.picked.id), [asked]);
  const hiddenRows = useMemo(() => parsed.map(({ message, parsed: own }) => {
    const request = message.requestId ? requestById.get(message.requestId) : undefined;
    return rowHidden(message.role, own, pilled.has(message.id) || onItsQuestion(message), !!request && awaitingOwner(request));
  }), [parsed, pilled, onItsQuestion, requestById]);
  // What a row's meta line is compared with: the last row above it that shows.
  const shownBefore = useMemo(() => previousShown(said, (i) => hiddenRows[i] === true), [said, hiddenRows]);
  // The running turn's calls and reply ride in the last row.
  const hasLiveTail = timeline.trailing.length > 0 || timeline.beforePending.some((output) => output.length > 0);
  const rows = useMemo(() => chatRows(timeline.entries, pendingUsers, hasLiveTail, timeline.beforePending)
    .filter((row) => !held.current || hasLiveTail || row.id !== pendingKey({ requestId: held.current.id })), [timeline, pendingUsers, hasLiveTail, letGo]); // eslint-disable-line react-hooks/exhaustive-deps -- `letGo` stands in for the ref `held`
  // The dots ride in the last row and never make one: an empty conversation keeps its greeting.
  // The step still running, when the owner wrote after it began: above their message, not among the trailing ones.
  const stepAbove = turnActive && !timeline.trailing.length ? runningStep(rows) : undefined;
  const thinking = historyStatus !== "loading" && !stepAbove && awaitingOutput(turnActive, timeline.trailing.length, blocks.length);
  // The entrance is the row's: a sent message keeps its row from pending to recorded, so recording it
  // mid-rise swaps the bubble, not the animation. A later failed read keeps it settled.
  const settled = historyStatus !== "loading" && (historyStatus !== "error" || history.revision !== undefined || history.messages.length > 0);
  const scope = `${sessionId}:${history.revision ?? ""}`; // A rewritten history is a fresh transcript (as for the scroller below).
  const rowIds = useMemo(() => rows.map((row) => row.id), [rows]);
  const blockIds = useMemo(() => blocks.map((block) => block.id), [blocks]);
  // Back from a suspension (iOS freezes a page in the background, `document.hidden` is false again before anything is
  // read) or the bfcache, or with the stream down: what came meanwhile was not seen coming. Nothing enters until the
  // read that brings it is shown, and that render is first sight (a scope of its own); what comes after it enters.
  const catchingUp = loaded.caughtUp < catchUp;
  const appearScope = `${scope}#${catchUp}`;
  const appearedRows = useAppeared(rowIds, appearScope, settled && !catchingUp);
  const appearedBlocks = useAppeared(blockIds, appearScope, settled && !catchingUp);
  // The running turn's steps rise in as they come too (the first often takes over from the dots).
  const trailingIds = useMemo(() => timeline.trailing.flatMap((entry) => entry.kind === "live" ? [] : entry.kind === "left" ? entry.calls.map(callKey) : [entry.key]), [timeline.trailing]);
  const appearedSteps = useAppeared(trailingIds, appearScope, settled && !catchingUp && tools !== NO_TOOLS); // (They are read after the messages.)
  // A reply that was shown streaming in does not rise a second time when it is recorded (its blocks have
  // finished coming in by then: settled-history.ts). One recorded before any block of it was shown rises
  // as any new message does.
  const streamed = useRef({ scope, keys: new Set<string>() });
  if (streamed.current.scope !== scope) streamed.current = { scope, keys: new Set() };
  const liveKeys = useMemo(() => blocks.map(blockKey).join("\n"), [blocks]);
  useEffect(() => { for (const key of liveKeys ? liveKeys.split("\n") : []) streamed.current.keys.add(key); }, [liveKeys, scope]); // `scope`: a rewritten history starts the record afresh while a block may still be showing.
  const enters = (row: (typeof rows)[number]) => appearedRows.has(row.id)
    && !(row.kind === "message" && row.message.role === "assistant" && streamed.current.keys.has(row.key));
  const skip = useOpeningRows(scope, historyStatus === "ready", rows, !!flashId || historyStatus === "loading-older");
  const mounted = useMemo(() => skip ? rows.slice(skip) : rows, [rows, skip]);
  const today = useToday();
  const dividers = useMemo(
    () => dayDividers(rowStamps(mounted, (message) => !!hiddenRows[messageIndex.get(message.id) ?? -1])),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- day labels ("Today", "Yesterday", weekday) depend on the active language and on what day it is
    [mounted, hiddenRows, messageIndex, activeI18n.language, today],
  );
  // A silence is no message: it never counts as a new one below the view ("1 new message" over nothing).
  const scrollerKeys = useMemo(
    () => [...said.filter((m, i) => !((m.role === "assistant" || onItsQuestion(m)) && hiddenRows[i])).map(messageKey), ...pendingUsers.map(pendingKey), ...blocks.map(blockKey)],
    [said, hiddenRows, onItsQuestion, pendingUsers, blocks],
  );

  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  const onChoice = useCallback((key: string, value: boolean) => setOpenGroups((old) => old[key] === value ? old : { ...old, [key]: value }), []);
  const steps = useMemo(() => ({ choices: openGroups, onChoice }), [openGroups, onChoice]);
  // Before the last words, or what an earlier turn left behind, nothing is running any more.
  const lastSettled = timeline.trailing.map((entry, i) => entry.kind === "live" || (entry.kind === "left" && i < timeline.trailing.length - 1)).lastIndexOf(true);
  /** What a turn put out, in its order. A later block of a reply goes on without a header, straight under the one before it or after a step. */
  const output = (entries: readonly TurnOutput[], running: (entry: TurnOutput, i: number) => boolean, { enter = false, above = "none" }: { enter?: boolean; above?: "words" | "step" | "none" } = {}) => entries.map((entry, i) => entry.kind === "live"
    ? <LiveReply key={entry.key} block={entry.block} enter={enter && appearedBlocks.has(entry.key)} agent={agent} sessionId={sessionId}
      continued={entries.slice(0, i).some((earlier) => earlier.kind === "live" && blockKey(earlier.block) === blockKey(entry.block))} afterStep={entries[i - 1]?.kind !== "live"} />
    : entry.kind === "left" ? <LeftBehind key={entry.key} block={entry} running={running(entry, i)} entering={enter ? appearedSteps : undefined} {...steps}
      under={!entries[i - 1] ? above : entries[i - 1]!.kind === "live" ? "words" : "step"} />
    : <Step key={entry.key} block={entry} running={running(entry, i)} enter={enter && appearedSteps.has(entry.key)} {...steps} />);
  const rowProps = useMemo(() => ({ agent, group, writable, live, sessionId, actions, receipts: ownerConversation }), [agent, group, writable, live, sessionId, actions, ownerConversation]);
  const pending = (request: WebRequest) => <PendingMessage key={request.requestId} request={request} sent={sent[request.requestId]} reactions={reactions.get(request.requestId) ?? NO_REACTIONS}
    confirming={confirmDismiss === request.requestId} {...rowProps} />;

  /**
   * The dots sit in the gap under the last row, which is a tapback line's (narrower) for a tapback, or
   * for Tomo's silence after one (shown as nothing: the tapback line is the last thing on screen).
   */
  const lastIsTapback = (row: (typeof rows)[number]) => {
    if (row.kind === "pending") return !!row.request.reply?.reaction;
    if (row.kind !== "message") return false;
    const index = messageIndex.get(row.message.id)!;
    const { parsed: own } = parsed[index] ?? {};
    // A tapback said by its pill has no line: the gap is the row's before it.
    if (own?.tapback) return !pilled.has(row.message.id);
    const before = parsed[index - 1];
    return row.message.role === "assistant" && own?.body.trim() === "NO_REPLY" && !!before?.parsed.tapback && !pilled.has(before.message.id);
  };
  // Hours in one tab: what is far above the end goes back to "Load earlier", but only as something new comes and with
  // nobody up there. A message waiting for its owner's say (resend, dismiss) stays.
  const waiting = requests.some((request) => request.sessionId === sessionId && awaitingOwner(request));
  const newest = history.messages.at(-1)?.id, newestSeen = useRef(newest);
  useEffect(() => {
    if (newestSeen.current === newest) return; // An earlier page was read, by a reader who wants it.
    if (!cut || waiting) { newestSeen.current = newest; return; }
    const timer = setTimeout(() => { newestSeen.current = newest; if (scroller.current?.idleAbove(rowId(cut))) letGoOfOld(); }, LET_GO_AFTER_MS);
    return () => clearTimeout(timer);
  }, [cut, waiting, newest, letGoOfOld]);
  const claim = useCallback((key: string) => scroller.current?.claim(key), []);
  const onSent = useCallback((requestId: string, value: SentAttachments) => setSent((old) => ({ ...old, [requestId]: value })), []);
  const onDismiss = useCallback(() => setConfirmDismiss(null), []);

  return <LinkedProject value={session?.kind === "space" && session.project ? session.id : undefined}><LinkedFileViewer page={hidden ? undefined : sessionId}><main ref={main} id="conversation" hidden={hidden} {...dragProps} tabIndex={-1} inert={inert}
    data-state={panel ? (panel.shown ? "open" : "closed") : undefined} data-slide={panel?.slide || undefined}
    {...(panel ? { "aria-label": i18n.t("common:nav.conversation"), ...(panel.modal ? { role: "dialog", "aria-modal": true } : {}) } : {})}
    // Beside the room: a column on the right that slides in and out at its full width (a negative margin), the
    // canvas re-fitting to what is left each frame by its own ResizeObserver;
    // narrow, a sheet over the room from the right, and on a phone a drawer up from the bottom.
    className={panel?.swap?.main
      // Traded places with the room: the middle column, laid out as on the Conversation page. It fades in and out
      // where it stands (a slide from the window's edge would cross the room), and the room beside it re-fits once.
      ? "relative mx-auto flex min-h-0 min-w-0 max-w-[980px] flex-1 flex-col px-10 pt-2 pb-4 transition-opacity duration-(--motion-move) ease-(--ease-soft) data-[slide]:starting:opacity-0 data-[state=closed]:opacity-0 max-wide:px-6"
      : panel
      ? "relative flex min-h-0 w-[400px] shrink-0 flex-col overscroll-contain border-l px-4 pt-2 pb-4 min-overlay:transition-[margin-right] min-overlay:duration-(--motion-move) min-overlay:ease-(--ease-soft) min-overlay:data-[slide]:starting:-mr-[400px] min-overlay:data-[state=closed]:-mr-[400px] max-overlay:fixed max-overlay:top-(--app-header) max-overlay:right-0 max-overlay:bottom-0 max-overlay:z-30 max-overlay:w-[min(440px,92vw)] max-overlay:bg-background max-overlay:shadow-2xl max-overlay:transition-transform max-overlay:duration-(--motion-move) max-overlay:data-[state=closed]:translate-x-full max-phone:top-auto max-phone:left-0 max-phone:h-[min(85dvh,calc(var(--app-height,100dvh)-3rem-env(safe-area-inset-top)-1rem))] max-phone:w-full max-phone:rounded-t-2xl max-phone:border-t max-phone:border-l-0 max-phone:px-3.5 max-phone:pb-[max(0.625rem,env(safe-area-inset-bottom))] max-phone:data-[state=closed]:translate-x-0 max-phone:data-[state=closed]:translate-y-full"
      : "relative mx-auto flex min-w-0 max-w-[980px] flex-1 flex-col px-10 pt-0 pb-4 max-overlay:px-6 max-compact:px-5 max-phone:min-h-0 max-phone:w-full max-phone:px-3.5 max-phone:pt-0 max-phone:pb-[max(0.625rem,env(safe-area-inset-bottom))]"}>
    {panel && <div className="flex shrink-0 items-center justify-between gap-2 pb-2">
      <ConversationSwitch store={store} session={session} sessionId={sessionId} onSelect={panel.onSelect} />
      <div className="flex shrink-0 items-center gap-0.5">
      {panel.swap && <Tip label={!panel.swap.main ? i18n.t("chat:panel.chatMiddle") : panel.swap.page === "shelf" ? i18n.t("chat:panel.shelfMiddle") : i18n.t("chat:panel.roomMiddle")} side="bottom">
        <Button variant="quiet" size="icon-sm" data-chat-swap aria-pressed={panel.swap.main} aria-label={i18n.t("chat:panel.swap")} onClick={panel.swap.onToggle}><ArrowLeftRight className="size-4" strokeWidth={1.75} /></Button></Tip>}
      <Button variant="quiet" size="icon-sm" data-chat-close aria-label={i18n.t("chat:panel.close")} title={i18n.t("chat:panel.closeTitle")} onClick={panel.onClose}><X strokeWidth={1.75} /></Button></div></div>}
    {dragging && <div aria-hidden="true" className="pointer-events-none absolute inset-3 z-20 flex items-center justify-center rounded-2xl border-2 border-dashed border-primary/60 bg-background/80 text-prose font-medium text-foreground motion-enter">
      <span className="flex items-center gap-2"><ImagePlus className="size-5" strokeWidth={1.75} />{i18n.t("chat:composer.drop")}</span></div>}
    {bootstrap?.setupRequired && <div className={cn(notice, "mx-auto mb-4 w-full max-w-[740px]")} role="alert">{bootstrap.setupRequired === "ambiguous"
      ? <Trans ns="chat" i18nKey="notice.ambiguous" components={{ code: <code /> }} />
      : <Trans ns="chat" i18nKey="notice.setup" components={{ code: <code /> }} />}</div>}
    {/* A conversation (and a rewritten history) opens afresh, at its end. */}
    <LinkCardsEnabled.Provider value={linkCards}>
    <ChatScroller key={scope} handle={scroller} busy={turnActive} lastRowId={rows.at(-1)?.id} intro={arrival}
      keys={scrollerKeys} firstCall={tools.items[0]?.id} top={<>
      {skip === 0 && history.nextCursor && <Button variant="outline" size="sm" className="mx-auto mb-6 flex rounded-full text-meta" onClick={() => void loadOlder()} disabled={historyStatus === "loading-older"}>{historyStatus === "loading-older" ? i18n.t("common:state.loading") : i18n.t("chat:history.earlier")}</Button>}
      {!tools.complete && <p className="mx-auto mb-4 max-w-[740px] text-center text-meta text-muted-foreground" role="note">{i18n.t("chat:history.olderTools")}</p>}
      {tools.unreadable && <ToolsUnreadableNote />}
      {historyStatus === "error" && <div className={cn(notice, "mx-auto mb-4 flex max-w-[740px] items-center gap-3")} role="alert">{i18n.t("chat:history.unavailable")} <Button variant="outline" size="sm" onClick={reload}>{i18n.t("home:retry")}</Button></div>}
      {historyStatus === "loading" && sessionId && <HistorySkeleton label={i18n.t("chat:history.opening")} />}
      {/* Without the access link nothing here can work: a page of its own, at the level of the empty chat, and no composer. */}
      {locked && <div data-testid="locked-state" role="alert" className="m-auto flex h-full min-h-56 max-w-md flex-col items-center justify-center pb-12 text-center">
        <KeyRound aria-hidden="true" className="mb-4 size-12 text-muted-foreground" strokeWidth={1.25} />
        <h2 className="mt-2 mb-3 font-serif text-heading font-normal">{i18n.t("common:connection.locked")}</h2>
        <p className="m-0 text-body leading-relaxed text-muted-foreground [&_code]:font-mono [&_code]:text-[0.92em] [&_code]:whitespace-nowrap [&_code]:text-foreground"><Trans ns="chat" i18nKey="notice.locked" components={{ code: <code /> }} /></p></div>}
      {!locked && historyStatus === "ready" && history.messages.length === 0 && blocks.length === 0 && rows.length === 0 && <div className="m-auto flex h-full min-h-56 max-w-md flex-col items-center justify-center pb-12 text-center"><Mark className="mb-4 size-16 stroke-[1.3]" /><h2 className="mt-2 mb-3 font-serif text-heading font-normal">{i18n.t("chat:empty.heading")}</h2><p className="m-0 max-w-80 text-body text-muted-foreground">{group ? i18n.t("chat:empty.group") : i18n.t("chat:empty.body")}</p></div>}
      {/* The first shown row's day, outside the rows: on "Load earlier" only its text changes. */}
      {dividers.first && <DayDivider label={dividers.first} />}
      </>}>
      {mounted.map((row, rowIndex) => <ChatRow key={row.id} row={row}>
        {row.kind !== "live" && output(row.before, (entry) => entry.key === stepAbove)}
        {/* One element from pending bubble to recorded message: the entrance plays once, through the swap. */}
        {row.kind !== "live" && <div data-slot="message-entrance" className={enters(row) ? "motion-enter" : undefined}>
          {row.kind === "pending" ? pending(row.request) : (() => {
            const { message } = row;
            const index = messageIndex.get(message.id)!;
            const entry = parsed[index];
            if (!entry) return null;
            const request = message.requestId ? requestById.get(message.requestId) : undefined;
            return <RecordedMessage message={message} parsed={entry.parsed} parts={row.parts} steps={row.parts && steps} quotedId={entry.quotedId} request={request}
              reactions={reactions.get(message.id) ?? NO_REACTIONS} pilled={pilled.has(message.id) || onItsQuestion(message)}
              decision={message.decision && (decisions[message.decision.id] ?? message.decision)}
              {...metaProps(shownBefore[index], message)}
              flash={flashId === message.id}
              confirming={!!message.requestId && confirmDismiss === message.requestId} {...rowProps} />;
          })()}</div>}
        {row.kind === "message" && output(row.after, () => false, { above: !hiddenRows[messageIndex.get(row.message.id) ?? -1] ? "words" : row.before.length ? "step" : "none" })}
        {rowIndex === mounted.length - 1 && <>
          {output(timeline.trailing, (entry, i) => turnActive && (entry.kind === "todos" || i > lastSettled), { enter: true })}
          {thinking && <ThinkingDots afterTapback={lastIsTapback(row)} />}
        </>}
        {/* A change of day: at the end of the earlier row, so no row ever changes at its top (chat-rows.ts). */}
        {dividers.after[rowIndex] && <DayDivider label={dividers.after[rowIndex]!} />}</ChatRow>)}
    </ChatScroller>
    </LinkCardsEnabled.Provider>
    <Composer handle={composer} store={store} session={session} sessionId={sessionId} agent={agent} latest={latest} turnActive={turnActive}
      canAttach={canAttach} uploadsOn={uploadsOn} filesOn={filesOn} claim={claim} onSending={onSending} onAccepted={reload}
      onSent={onSent} onDismiss={onDismiss} hidden={locked} away={hidden} />
  </main></LinkedFileViewer></LinkedProject>;
});
