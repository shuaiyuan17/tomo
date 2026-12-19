import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeftRight, ImagePlus, KeyRound, X } from "lucide-react";
import type { WebRequest, WebSession } from "../../src/web/protocol.js";
import { Button } from "@/components/ui/button";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useIntro } from "./intro.js";
import { Mark } from "./app-header.js";
import { ChatRow, ChatScroller, type ChatScrollerHandle } from "./chat-scroller.js";
import { awaitingOutput, chatRows, rowId } from "./chat-rows.js";
import { Composer, type ComposerHandle } from "./composer.js";
import { LinkCardsEnabled } from "./link-cards.js";
import { DayDivider, HistorySkeleton, LiveReply, parseHistory, PendingMessage, RecordedMessage, rowHidden, ThinkingDots, type RowActions, type SentAttachments } from "./conversation-rows.js";
import { blockKey, interleave, messageKey, NO_TOOLS, pendingKey, type ToolBlock } from "./inline-tools.js";
import { trapTab } from "./layers.js";
import { dayDividers, metaShown, previousShown, type MetaStamp } from "./message-meta.js";

import { useAppeared, useWaitShown } from "./motion.js";
import { awaitingOwner, pendingUserMessages, recordedReplyIds } from "./pending.js";
import { agentReactCalls, reactionState, sameReactCalls, type AgentReactCall, type ShownReaction } from "./reactions.js";
import { dropSentPreviews } from "./sent-pictures.js";
import { useSettledHistory } from "./settled-history.js";
import { ToolsUnreadableNote, TurnBlock } from "./tool-calls.js";
import { dragHasFiles, imageFiles } from "./uploads.js";
import type { useHistory } from "./use-history.js";
import { useSessionTools } from "./use-session-tools.js";
import { useToday } from "./subsessions.js";
import { useWebSelector, type WebStore } from "./use-web.js";
import { i18n, Trans, useTranslation } from "./i18n/index.js";

const NO_REACTIONS: readonly ShownReaction[] = [];
const notice = "rounded-xl border bg-muted/60 px-4 py-3 text-[13px] [&_code]:whitespace-nowrap";

/** A recorded row's meta props: two booleans, so the memoized row re-renders only when one flips. */
function metaProps(previous: MetaStamp | undefined, current: MetaStamp): { showTime: boolean; showChannel: boolean } {
  const shown = metaShown(previous, current);
  return { showTime: shown.time, showChannel: shown.channel };
}

function revokeSentImages(requestId: string, entry?: SentAttachments) {
  if (!entry?.images) return;
  dropSentPreviews(requestId);
  for (const url of entry.images) URL.revokeObjectURL(url);
}
/** How long the recorded bubble may still show the local copy of its picture (the server's loads over it). */
const PREVIEW_GRACE_MS = 10_000;
/** The longest a bubble waits for its send to be answered; then it shows, the draft still in the composer. */
const HOLD_MS = 400;

/**
 * The selected conversation: its recorded history with the tool calls
 * between, this tab's pending messages, the reply streaming in, and the
 * composer. On Home it can open beside the room (`panel`): a pinned column
 * on wide screens, a modal layer on narrow ones.
 */
export const Conversation = memo(function Conversation({ store, agent, session, sessionId, ownerConversation, history: loaded, hidden, inert, panel }: {
  store: WebStore; agent: string; session?: WebSession; sessionId: string;
  /** The owner's own conversation: their bubbles carry read receipts. */ ownerConversation: boolean;
  history: ReturnType<typeof useHistory>;
  hidden: boolean;
  /** Another modal layer (Tasks overlay, phone drawer) is over it. */ inert: boolean;
  panel?: { open: boolean; modal: boolean; shown: boolean; /** Opened or closed since the page loaded: it slides in when shown. */ slide?: boolean; onClose: () => void;
    /** Wide screens only: the conversation can trade places with the room (`main`: it is the middle column, the room a side one). */
    swap?: { main: boolean; onToggle: () => void } };
}) {
  const { i18n: activeI18n } = useTranslation(["chat", "common", "home"]);
  const bootstrap = useWebSelector(store, (s) => s.bootstrap);
  const linkCards = useMemo(() => session?.linkPreviews ? { sessionId } : null, [session?.linkPreviews, sessionId]);
  const connection = useWebSelector(store, (s) => s.connection);
  const allBlocks = useWebSelector(store, (s) => s.blocks);
  const requests = useWebSelector(store, (s) => s.requests);
  const webReactions = useWebSelector(store, (s) => s.reactions);
  const sessionActivity = useWebSelector(store, (s) => s.activity[sessionId] ?? "");
  const revision = useWebSelector(store, (s) => s.revision);

  const { status: historyStatus, reload, loadOlder } = loaded;
  const history = useSettledHistory(loaded.history, allBlocks);
  // The rows rise in with the page's entrance when they are there in its first moment.
  const intro = useIntro(!!sessionId && historyStatus !== "loading");
  // A history that kept its skeleton on screen fades in once it is there (a quick one is simply there).
  // Only a wait on screen counts: one behind another view showed no skeleton.
  const waited = useWaitShown(!!sessionId && historyStatus === "loading" && !hidden);
  const arrival = waited ? { ...intro, className: cn(intro.className, "motion-fade") } : intro;
  const main = useRef<HTMLElement>(null);
  const scroller = useRef<ChatScrollerHandle>(null);
  const composer = useRef<ComposerHandle>(null);
  const group = session?.kind === "group";
  const writable = !!session?.writable;
  const live = connection === "live";
  const locked = connection === "locked";
  const uploadsOn = bootstrap?.capabilities?.uploads !== false; // Off with saveInboundImages: no durable copy to keep with the message.
  const filesOn = bootstrap?.capabilities?.files === true; // Any other file: on with saveInboundFiles (filed by path, as iMessage's are).
  const canAttach = writable && live && (uploadsOn || filesOn);

  // Beside the room: Escape closes it. Narrow, it is modal like the Tasks overlay
  // (focus moves in and stays); wide, it is pinned and only takes the composer's focus on opening.
  // Gated on `panel.open` (logical open state), not mount, so closing never refocuses the composer.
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
      if (event.key === "Escape") {
        if (!panelModal && (event.target as Element | null)?.closest?.("[role=menu], [role=listbox], [role=dialog]")) return;
        event.preventDefault(); closePanel.current?.(); return;
      }
      if (panelModal && event.key === "Tab" && main.current) trapTab(main.current, event);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [panelOpen, panelModal, inert]);

  // Previews of what this tab sent, per request, for its pending bubble.
  const [sent, setSent] = useState<Record<string, SentAttachments>>({});
  const sentRef = useRef(sent);
  sentRef.current = sent;
  // Revoke any remaining preview ObjectURLs when the conversation unmounts.
  useEffect(() => () => {
    for (const [id, entry] of Object.entries(sentRef.current)) revokeSentImages(id, entry);
  }, []);
  // The request this tab is sending: the stream can show it before the send is answered, and its bubble
  // waits (a moment at most) so that it comes in the same frame as the draft leaves the composer.
  // A ref: holding one changes nothing on screen (the whole conversation would render again for it); letting go does.
  const held = useRef<{ id: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  const [letGo, setLetGo] = useState(0);
  const onSending = useCallback((requestId: string | null) => {
    if (held.current) { clearTimeout(held.current.timer); held.current = null; setLetGo((n) => n + 1); }
    if (requestId) held.current = { id: requestId, timer: setTimeout(() => { held.current = null; setLetGo((n) => n + 1); }, HOLD_MS) };
  }, []);
  useEffect(() => () => clearTimeout(held.current?.timer), []);

  const [confirmDismiss, setConfirmDismiss] = useState<string | null>(null);
  // A quoted message briefly highlights when its reply's quote is clicked.
  const [flashId, setFlashId] = useState<string>();
  const messages = useRef(history.messages);
  messages.current = history.messages;
  // The flash timers still pending, cleared if the conversation goes first.
  const flashTimers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => { const timers = flashTimers.current; return () => { for (const timer of timers) clearTimeout(timer); timers.clear(); }; }, []);
  // One object for the rows' whole life: memoized rows never re-render for a new handler.
  const actions = useMemo<RowActions>(() => ({
    startReply: (message) => composer.current?.startReply(message),
    react: (quote, reaction) => composer.current?.react(quote, reaction),
    resend: (request) => composer.current?.resend(request),
    dismiss: (requestId) => composer.current?.dismiss(requestId),
    confirmDismiss: setConfirmDismiss,
    showMessage: (id) => {
      const message = messages.current.find((m) => m.id === id);
      if (message) scroller.current?.scrollToRow(rowId(message));
      setFlashId(id);
      const timer = setTimeout(() => { flashTimers.current.delete(timer); setFlashId((current) => (current === id ? undefined : current)); }, 1_600);
      flashTimers.current.add(timer);
    },
  }), []);

  /** Files dragged over the chat: "Drop to attach" (only files, only where sending is possible). */
  const [dragging, setDragging] = useState(false);
  const dragProps = useMemo(() => ({
    onDragEnter: (e: React.DragEvent) => { if (canAttach && dragHasFiles(e.dataTransfer.types)) { e.preventDefault(); setDragging(true); } },
    onDragOver: (e: React.DragEvent) => { if (canAttach && dragHasFiles(e.dataTransfer.types)) { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; } },
    onDragLeave: (e: React.DragEvent) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); },
    onDrop: (e: React.DragEvent) => {
      if (!canAttach || !dragHasFiles(e.dataTransfer.types)) return;
      e.preventDefault(); setDragging(false);
      const images = imageFiles(e.dataTransfer.items);
      composer.current?.attach(filesOn ? Array.from(e.dataTransfer.files) : images.length ? images : Array.from(e.dataTransfer.files));
    },
  }), [canAttach, filesOn]);

  const durable = useMemo(() => recordedReplyIds(history), [history]);
  useEffect(() => { store.discardRecordedBlocks(durable); }, [durable, store]);
  const blocks = useMemo(() => allBlocks.filter((b) => b.sessionId === sessionId && !durable.has(b.turnId ?? b.requestId)), [allBlocks, sessionId, durable]);
  const sentIds = useMemo(() => new Set(Object.keys(sent)), [sent]);
  const pendingUsers = useMemo(() => pendingUserMessages(requests, history, sessionId, sentIds), [requests, history, sessionId, sentIds]);
  const pendingWithoutSent = useMemo(() => pendingUserMessages(requests, history, sessionId), [requests, history, sessionId]);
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

  const latest = useMemo(() => {
    for (let i = requests.length - 1; i >= 0; i--) if (requests[i].sessionId === sessionId) return requests[i];
    return undefined;
  }, [requests, sessionId]);
  const turnActive = latest?.state === "running" || latest?.state === "queued" || !!sessionActivity;
  // Tool calls, inline: read from the session's transcript back to the oldest
  // loaded message (everything, once the whole history is loaded).
  const toolsSince = historyStatus === "ready" || historyStatus === "loading-older"
    ? (history.nextCursor ? history.messages[0]?.timestamp ?? 0 : 0) : null;
  const tools = useSessionTools(sessionId, toolsSince, revision, turnActive, store.onToolEvent);
  const toolsCutoff = history.nextCursor ? toolsSince ?? 0 : 0;
  const timeline = useMemo(() => interleave(history.messages, tools.items, toolsCutoff), [history.messages, tools.items, toolsCutoff]);
  const parsed = useMemo(() => parseHistory(history.messages), [history.messages]);
  const messageIndex = useMemo(() => new Map(history.messages.map((m, i) => [m.id, i])), [history.messages]);
  // Who reacted to what: recorded tapbacks, this page's pending ones, and Tomo's (kept by the daemon).
  // Short quotes are matched for sure only once the whole history is loaded (an older "OK" may be the one).
  const complete = !history.nextCursor;
  // Tomo's reactions on other channels' messages are read from its react_to_message calls here. The same calls
  // keep the same list, so a poll that brings other tool calls recomputes none of the reactions.
  const lastReactCalls = useRef<AgentReactCall[]>([]);
  const reactCalls = useMemo(() => {
    const next = agentReactCalls(tools.items);
    if (!sameReactCalls(lastReactCalls.current, next)) lastReactCalls.current = next;
    return lastReactCalls.current;
  }, [tools.items]);
  const { pilled, reactions } = useMemo(() => reactionState(history.messages, pendingWithoutSent, webReactions, group, complete, reactCalls),
    [history.messages, pendingWithoutSent, webReactions, group, complete, reactCalls]);
  // The recorded messages that show nothing (a tapback its pill says, a silence), by index.
  const hiddenRows = useMemo(() => history.messages.map((message, i) => {
    const request = message.requestId ? requestById.get(message.requestId) : undefined;
    return rowHidden(message.role, parsed[i].parsed, pilled.has(message.id), !!request && awaitingOwner(request));
  }), [history.messages, parsed, pilled, requestById]);
  // What a row's meta line is compared with: the last row above it that shows.
  const shownBefore = useMemo(() => previousShown(history.messages, (i) => hiddenRows[i]), [history.messages, hiddenRows]);
  // Rows of the scroller (see chat-rows.ts); the running turn's calls and reply ride in the last one.
  const hasLiveTail = timeline.trailing.length > 0 || blocks.length > 0;
  const rows = useMemo(() => chatRows(timeline.entries, pendingUsers, hasLiveTail)
    .filter((row) => !held.current || hasLiveTail || row.id !== pendingKey({ requestId: held.current.id })), [timeline.entries, pendingUsers, hasLiveTail, letGo]); // eslint-disable-line react-hooks/exhaustive-deps -- `letGo` stands in for the ref `held`
  // Until the running turn shows a step or a word, dots hold its place under the last message
  // (they ride in its row and never make one: an empty conversation keeps its greeting).
  const thinking = historyStatus !== "loading" && awaitingOutput(turnActive, timeline.trailing.length, blocks.length);
  // A day divider rides at the top of the row it introduces (rows only grow at their ends; see chat-rows.ts).
  // New rows and new reply blocks rise in as they arrive; what the conversation opened with (a load, a
  // reload, "Load earlier") never does. The entrance is the ROW's: a sent message keeps its row from
  // pending bubble to recorded message, so recording it mid-rise swaps the bubble inside, not the animation.
  // Once its first page is there, also while a later read of it fails: what comes then is as new.
  const settled = historyStatus !== "loading" && (historyStatus !== "error" || history.revision !== undefined || history.messages.length > 0);
  const scope = `${sessionId}:${history.revision ?? ""}`; // A rewritten history is a fresh transcript (as for the scroller below).
  const rowIds = useMemo(() => rows.map((row) => row.id), [rows]);
  const blockIds = useMemo(() => blocks.map((block) => block.id), [blocks]);
  const appearedRows = useAppeared(rowIds, scope, settled);
  const appearedBlocks = useAppeared(blockIds, scope, settled);
  // The running turn's steps rise in as they come too (the first often takes over from the dots).
  const trailingIds = useMemo(() => timeline.trailing.map((block) => block.key), [timeline.trailing]);
  const appearedSteps = useAppeared(trailingIds, scope, settled && tools !== NO_TOOLS); // (They are read after the messages.)
  // A reply that was shown streaming in does not rise a second time when it is recorded (its blocks have
  // finished coming in by then: settled-history.ts). One recorded before any block of it was shown rises
  // as any new message does.
  const streamed = useRef({ scope, keys: new Set<string>() });
  if (streamed.current.scope !== scope) streamed.current = { scope, keys: new Set() };
  const liveKeys = useMemo(() => blocks.map(blockKey).join("\n"), [blocks]);
  useEffect(() => { for (const key of liveKeys ? liveKeys.split("\n") : []) streamed.current.keys.add(key); }, [liveKeys, scope]); // `scope`: a rewritten history starts the record afresh while a block may still be showing.
  const enters = (row: (typeof rows)[number]) => appearedRows.has(row.id)
    && !(row.kind === "message" && row.message.role === "assistant" && streamed.current.keys.has(row.key));
  const today = useToday();
  const dividers = useMemo(
    () => dayDividers(rows.map((row) => row.kind === "message"
      ? { at: row.message.timestamp, empty: !row.tools.length && hiddenRows[messageIndex.get(row.message.id)!] }
      : { at: row.kind === "pending" ? row.request.timestamp : undefined, late: true })),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- day labels ("Today", "Yesterday", weekday) depend on the active language and on what day it is
    [rows, hiddenRows, messageIndex, activeI18n.language, today],
  );
  // A silence is no message: it never counts as a new one below the view ("1 new message" over nothing).
  const scrollerKeys = useMemo(
    () => [...history.messages.filter((m, i) => !(m.role === "assistant" && hiddenRows[i])).map(messageKey), ...pendingUsers.map(pendingKey), ...blocks.map(blockKey)],
    [history.messages, hiddenRows, pendingUsers, blocks],
  );

  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  const onChoice = useCallback((key: string, value: boolean) => setOpenGroups((old) => old[key] === value ? old : { ...old, [key]: value }), []);
  // A turn's step rows (calls, its todo list, its sources) sit close together; the last one keeps the gap before the next message.
  const toolBlock = (block: ToolBlock, running: boolean, enter = false) => <div key={block.key} data-slot="turn-block" className={cn("mx-auto mb-4 max-w-[740px] has-[+[data-slot=turn-block]]:mb-0.5", enter && "motion-enter")}>
    <TurnBlock block={block} running={running} choices={openGroups} onChoice={onChoice} /></div>;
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
    return row.message.role === "assistant" && own?.body.trim() === "NO_REPLY" && !!parsed[index - 1]?.parsed.tapback && !pilled.has(history.messages[index - 1].id);
  };
  const claim = useCallback((key: string) => scroller.current?.claim(key), []);
  const onSent = useCallback((requestId: string, value: SentAttachments) => setSent((old) => ({ ...old, [requestId]: value })), []);
  const onDismiss = useCallback(() => setConfirmDismiss(null), []);

  return <main ref={main} id="conversation" hidden={hidden} {...dragProps} tabIndex={-1} inert={inert}
    data-state={panel ? (panel.shown ? "open" : "closed") : undefined} data-slide={panel?.slide || undefined}
    {...(panel ? { "aria-label": i18n.t("common:nav.conversation"), ...(panel.modal ? { role: "dialog", "aria-modal": true } : {}) } : {})}
    // Beside the room: a column on the right that slides in and out at its full width (a negative margin), the
    // canvas re-fitting to what is left each frame by its own ResizeObserver;
    // narrow, a sheet over the room from the right, and on a phone a drawer up from the bottom.
    className={panel?.swap?.main
      // Traded places with the room: the middle column, laid out as on the Conversation page. It fades in and out
      // where it stands (a slide from the window's edge would cross the room), and the room beside it re-fits once.
      ? "relative mx-auto flex min-h-0 min-w-0 max-w-[980px] flex-1 flex-col px-10 pt-2 pb-4 transition-opacity duration-(--motion-move) ease-(--ease-soft) data-[slide]:starting:opacity-0 data-[state=closed]:opacity-0 max-[1180px]:px-6"
      : panel
      ? "relative flex min-h-0 w-[400px] shrink-0 flex-col overscroll-contain border-l px-4 pt-2 pb-4 min-overlay:transition-[margin-right] min-overlay:duration-(--motion-move) min-overlay:ease-(--ease-soft) min-overlay:data-[slide]:starting:-mr-[400px] min-overlay:data-[state=closed]:-mr-[400px] max-overlay:fixed max-overlay:top-(--app-header) max-overlay:right-0 max-overlay:bottom-0 max-overlay:z-30 max-overlay:w-[min(440px,92vw)] max-overlay:bg-background max-overlay:shadow-2xl max-overlay:transition-transform max-overlay:duration-[220ms] max-overlay:data-[state=closed]:translate-x-full max-phone:top-auto max-phone:left-0 max-phone:h-[min(85dvh,calc(var(--app-height,100dvh)-3rem-env(safe-area-inset-top)-1rem))] max-phone:w-full max-phone:rounded-t-2xl max-phone:border-t max-phone:border-l-0 max-phone:px-3.5 max-phone:pb-[max(0.625rem,env(safe-area-inset-bottom))] max-phone:data-[state=closed]:translate-x-0 max-phone:data-[state=closed]:translate-y-full"
      : "relative mx-auto flex min-w-0 max-w-[980px] flex-1 flex-col px-10 pt-0 pb-4 max-overlay:px-6 max-[800px]:px-5 max-phone:min-h-0 max-phone:w-full max-phone:px-3.5 max-phone:pt-0 max-phone:pb-[max(0.625rem,env(safe-area-inset-bottom))]"}>
    {panel && <div className="flex shrink-0 items-center justify-between pb-2">
      <h2 className="m-0 text-[13px] font-medium text-muted-foreground">{group ? session!.title : i18n.t("common:nav.conversation")}</h2>
      <div className="flex items-center gap-0.5">
      {panel.swap && <Tip label={panel.swap.main ? i18n.t("chat:panel.roomMiddle") : i18n.t("chat:panel.chatMiddle")} side="bottom">
        <Button variant="ghost" size="icon" data-chat-swap aria-pressed={panel.swap.main} aria-label={i18n.t("chat:panel.swap")} onClick={panel.swap.onToggle}
          className="size-8 rounded-lg text-muted-foreground hover:text-foreground aria-pressed:text-foreground"><ArrowLeftRight className="size-4" strokeWidth={1.75} /></Button></Tip>}
      <Button variant="ghost" size="icon" data-chat-close aria-label={i18n.t("chat:panel.close")} title={i18n.t("chat:panel.closeTitle")} onClick={panel.onClose}
        className="size-8 rounded-lg text-muted-foreground hover:text-foreground"><X strokeWidth={1.75} /></Button></div></div>}
    {dragging && <div aria-hidden="true" className="pointer-events-none absolute inset-3 z-20 flex items-center justify-center rounded-2xl border-2 border-dashed border-primary/60 bg-background/80 text-[15px] font-medium text-foreground motion-enter">
      <span className="flex items-center gap-2"><ImagePlus className="size-5" strokeWidth={1.75} />{i18n.t("chat:composer.drop")}</span></div>}
    {bootstrap?.setupRequired && <div className={cn(notice, "mx-auto mb-4 w-full max-w-[740px]")} role="alert">{bootstrap.setupRequired === "ambiguous"
      ? <Trans ns="chat" i18nKey="notice.ambiguous" components={{ code: <code /> }} />
      : <Trans ns="chat" i18nKey="notice.setup" components={{ code: <code /> }} />}</div>}
    {/* A conversation (and a rewritten history) opens afresh: at its last turn. */}
    <LinkCardsEnabled.Provider value={linkCards}>
    <ChatScroller key={scope} handle={scroller} busy={turnActive} lastRowId={rows.at(-1)?.id} intro={arrival}
      keys={scrollerKeys} top={<>
      {history.nextCursor && <Button variant="outline" size="sm" className="mx-auto mb-6 flex rounded-full text-xs" onClick={() => void loadOlder()} disabled={historyStatus === "loading-older"}>{historyStatus === "loading-older" ? i18n.t("common:state.loading") : i18n.t("chat:history.earlier")}</Button>}
      {!tools.complete && <p className="mx-auto mb-4 max-w-[740px] text-center text-[11.5px] text-muted-foreground" role="note">{i18n.t("chat:history.olderTools")}</p>}
      {tools.unreadable && <ToolsUnreadableNote />}
      {historyStatus === "error" && <div className={cn(notice, "mx-auto mb-4 flex max-w-[740px] items-center gap-3")} role="alert">{i18n.t("chat:history.unavailable")} <Button variant="outline" size="sm" className="rounded-lg" onClick={reload}>{i18n.t("home:retry")}</Button></div>}
      {historyStatus === "loading" && sessionId && <HistorySkeleton label={i18n.t("chat:history.opening")} />}
      {/* Without the access link nothing here can work: a page of its own, at the level of the empty chat, and no composer. */}
      {locked && <div data-testid="locked-state" role="alert" className="m-auto flex h-full min-h-56 max-w-md flex-col items-center justify-center pb-12 text-center">
        <KeyRound aria-hidden="true" className="mb-4 size-12 text-muted-foreground" strokeWidth={1.25} />
        <h2 className="mt-2 mb-3 font-serif text-[28px] font-normal">{i18n.t("common:connection.locked")}</h2>
        <p className="m-0 text-sm leading-relaxed text-muted-foreground [&_code]:font-mono [&_code]:text-[0.92em] [&_code]:whitespace-nowrap [&_code]:text-foreground"><Trans ns="chat" i18nKey="notice.locked" components={{ code: <code /> }} /></p></div>}
      {!locked && historyStatus === "ready" && history.messages.length === 0 && blocks.length === 0 && rows.length === 0 && <div className="m-auto flex h-full min-h-56 max-w-md flex-col items-center justify-center pb-12 text-center"><Mark className="mb-4 size-16 stroke-[1.3]" /><h2 className="mt-2 mb-3 font-serif text-[28px] font-normal">{i18n.t("chat:empty.heading")}</h2><p className="m-0 max-w-80 text-sm text-muted-foreground">{group ? i18n.t("chat:empty.group") : i18n.t("chat:empty.body")}</p></div>}
      {/* The first shown row's day, outside the rows: on "Load earlier" only its text changes. */}
      {dividers.first && <DayDivider label={dividers.first} />}
      </>}>
      {rows.map((row, rowIndex) => <ChatRow key={row.id} row={row}>
        {row.kind === "message" && row.tools.map((block) => toolBlock(block, false))}
        {/* One element from pending bubble to recorded message: the entrance plays once, through the swap. */}
        {row.kind !== "live" && <div data-slot="message-entrance" className={enters(row) ? "motion-enter" : undefined}>
          {row.kind === "pending" ? pending(row.request) : (() => {
            const { message } = row;
            const index = messageIndex.get(message.id)!;
            const request = message.requestId ? requestById.get(message.requestId) : undefined;
            return <RecordedMessage message={message} parsed={parsed[index].parsed} quotedId={parsed[index].quotedId} request={request}
              reactions={reactions.get(message.id) ?? NO_REACTIONS} pilled={pilled.has(message.id)}
              {...metaProps(shownBefore[index], message)}
              flash={flashId === message.id}
              confirming={!!message.requestId && confirmDismiss === message.requestId} {...rowProps} />;
          })()}</div>}
        {rowIndex === rows.length - 1 && <>
          {timeline.trailing.map((block) => toolBlock(block, turnActive, appearedSteps.has(block.key)))}
          {blocks.map((block, i) => <LiveReply key={block.id} block={block} enter={appearedBlocks.has(block.id)} agent={agent} sessionId={sessionId}
            continued={i > 0 && blockKey(blocks[i - 1]) === blockKey(block)} />)}
          {thinking && <ThinkingDots afterTapback={lastIsTapback(row)} />}
        </>}
        {/* A change of day: at the END of the earlier row, so no row ever changes at its top. */}
        {dividers.after[rowIndex] && <DayDivider label={dividers.after[rowIndex]!} />}</ChatRow>)}
    </ChatScroller>
    </LinkCardsEnabled.Provider>
    <Composer handle={composer} store={store} session={session} sessionId={sessionId} agent={agent} latest={latest} turnActive={turnActive}
      canAttach={canAttach} uploadsOn={uploadsOn} filesOn={filesOn} claim={claim} onSending={onSending} onAccepted={reload}
      onSent={onSent} onDismiss={onDismiss} hidden={locked} />
  </main>;
});
