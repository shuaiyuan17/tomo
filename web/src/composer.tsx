import { memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type FormEvent, type Ref } from "react";
import { flushSync } from "react-dom";
import { COMPOSER_FIELD, COMPOSER_FORM, COMPOSER_SEND } from "./composer-frame.js";
import { ArrowUp, LoaderCircle, Plus, Reply, Square, X } from "lucide-react";
import { askIcon, askOf, onAsk, takeAsk, type Ask } from "./ask.js";
import type { MessageInput, WebReaction, WebRequest, WebSession } from "../../src/web/protocol.js";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Reveal } from "@/components/ui/collapsible";
import { IconSwap } from "@/components/ui/icon-swap";
import { Textarea } from "@/components/ui/textarea";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { api, ApiError, dismissRequest, sendMessage, stopTurn } from "./api.js";
import { AttachmentTray } from "./attachment-tray.js";
import { glideFrom, glideMs, glideSteps } from "./chat-glide.js";
import { reducedMotion } from "./motion.js";
import { createCompositionGuard } from "./compose-keys.js";
import { composerStatus, composerStatusIsProblem, composerStatusSpoken, requestMessage, requestStamp, stopNote, stopOutcomeOf, useCompletedSettle, type ComposerNote, type OwnSend } from "./composer-status.js";
import type { SentAttachments } from "./conversation-rows.js";
import { CredentialCard } from "./credential-card.js";
import { PermissionCard, PermissionGranted, type GrantedPermission } from "./permission-card.js";
import { TakeoverCard, TakeoverNotice } from "./takeover-card.js";
import { useTakeoverNotice } from "./takeover-open.js";
import { pendingKey } from "./inline-tools.js";
import { applyRestored, dismissAfterAcceptedSend, draftAfterSend, HELD_SEND_MS, missingAttachments, pressedContent, samePressed, type PressedContent, resendAfterDraftChange, resendAfterSend, streamOutcome, type Resend } from "./pending.js";
import { quoteFor } from "./reactions.js";
import { quoteWords } from "./quote-words.js";
import { ConversationWork } from "./conversation-work.js";
import { clearHandedDraft, handedDraft, keepDraft } from "./safe-reload.js";
import { keepSentPictures } from "./sent-pictures.js";
import { SuggestionChip } from "./suggestion-chip.js";
import { canSendWith, hasContent, captureSend, imageFiles, noteText, pastedFiles, picturesAtMost, trayOwner } from "./uploads.js";
import { useAttachments } from "./use-attachments.js";
import { useNow } from "./use-now.js";
import { useWebSelector, type WebStore } from "./use-web.js";
import { i18n, useTranslation } from "./i18n/index.js";
import { deferred, say, type Message } from "./i18n/message.js";

/** The composer and its send state machine. Its state is its own, so typing re-renders the composer, not the page. */
export interface ComposerHandle {
  startReply(message: { id: string; role: string; content: string }): void;
  /** A tapback on a message. `replaces`: an interrupted reaction this one resends. */
  react(quote: string, reaction: WebReaction, replaces?: string): void;
  resend(request: WebRequest): void;
  dismiss(requestId: string): void;
  attach(files: File[]): void;
  focus(options?: FocusOptions): void;
}

/** 503s that mean "not accepted, and why": the draft stays, nothing ran. */
type Refusal = "interrupted_backlog" | "journal_unavailable" | "persist_failed";
const REFUSALS: readonly string[] = ["interrupted_backlog", "journal_unavailable", "persist_failed"] satisfies Refusal[];
const refusal = (err: unknown): Refusal | undefined => err instanceof ApiError && err.status === 503 && REFUSALS.includes(err.code) ? err.code as Refusal : undefined;
function sendRefusal(code: Refusal): Message {
  switch (code) {
    case "interrupted_backlog": return deferred.t("chat:composer.refusal.interrupted_backlog");
    case "journal_unavailable": return deferred.t("chat:composer.refusal.journal_unavailable");
    case "persist_failed": return deferred.t("chat:composer.refusal.persist_failed");
  }
}
function reactRefusal(code: Refusal): Message {
  switch (code) {
    case "interrupted_backlog": return deferred.t("chat:composer.reactRefusal.interrupted_backlog");
    case "journal_unavailable": return deferred.t("chat:composer.reactRefusal.journal_unavailable");
    case "persist_failed": return deferred.t("chat:composer.reactRefusal.persist_failed");
  }
}

/** `definite`: nothing was accepted; otherwise it may have arrived and the owner checks before resending. */
export function sendFailure(err: unknown, unknownLabel: Message): { text: Message; warn: boolean; definite: boolean } {
  const refused = refusal(err);
  if (refused) return { text: sendRefusal(refused), warn: true, definite: true };
  if (err instanceof ApiError && [400, 401, 403, 409, 413, 415, 429, 507].includes(err.status)) {
    const text = err.status === 413 ? deferred.t("chat:composer.failure.tooLarge")
      : err.status === 401 ? deferred.t("chat:composer.failure.unauthorized")
      : err.code === "owner_dm_only" ? deferred.t("chat:composer.failure.groupReadOnly")
      : err.code === "upload_missing" ? deferred.t("chat:composer.failure.uploadMissing")
      : err.code === "todo_missing" ? deferred.t("chat:composer.failure.todoMissing")
      : err.code === "no_space" ? deferred.t("chat:composer.failure.noSpace")
      : err.code === "uploads_disabled" ? deferred.t("chat:composer.failure.uploadsDisabled")
      : deferred.t("chat:composer.failure.other");
    return { text, warn: err.code !== "owner_dm_only", definite: true };
  }
  return { text: unknownLabel, warn: true, definite: false };
}

export function reactFailure(err: unknown): Message {
  const refused = refusal(err);
  return refused ? reactRefusal(refused)
    : err instanceof ApiError ? deferred.t("chat:composer.reactFailed")
    : deferred.t("chat:composer.reactUncertain");
}

const selfMessage = deferred.t("chat:composerWho.self");
const agentMessage = (agent: string) => deferred.t("chat:composerWho.agent", { agent });

const missingNote = (missing: number) => deferred.t("chat:composer.missing", { count: missing });

/** sessionStorage: the uncertain send's request id, and its text. */
const PENDING_KEY = "tomo-pending-request", PENDING_TEXT_KEY = "tomo-pending-request-text";
/** `done`: accepted and finished, by whichever answer came first. `session`: the conversation it was written in (not known after a reload). */
interface Outgoing { requestId: string; session?: string; text: string; sentKeys: string[]; sentAs: Resend | null; replyTo: { id: string; who: Message; text: string } | null; asking?: Ask | null; done?: boolean }

/** What a send posts: its text, what it carries of the tray, and the reply or the ask it was written under. */
function messageInput(mine: Outgoing, targetId: string, sent: Required<Pick<MessageInput, "images" | "files" | "refiled">>): MessageInput {
  const { images, files, refiled } = sent;
  return { requestId: mine.requestId, targetId, text: mine.text, ...(images.length ? { images } : {}), ...(files.length ? { files } : {}), ...(refiled.length ? { refiled } : {}),
    ...(mine.replyTo ? { reply: { text: mine.replyTo.text } } : {}), ...(!mine.asking ? {} : "todo" in mine.asking ? { todo: { id: mine.asking.todo } } : { shelf: { path: mine.asking.path, ...(mine.asking.quote ? { quote: mine.asking.quote } : {}) } }) };
}

const COMPOSER_MAX_HEIGHT = 240;
function fitComposer(element: HTMLTextAreaElement | null) {
  if (!element) return;
  element.style.height = "auto";
  element.style.height = `${Math.min(element.scrollHeight, COMPOSER_MAX_HEIGHT)}px`;
}

const IMAGE_ACCEPT = "image/png,image/jpeg,image/gif,image/webp,image/heic,image/heif,.heic,.heif";

export const Composer = memo(function Composer({ handle, store, session, sessionId, agent, latest, turnActive, canAttach, uploadsOn, filesOn, claim, onSending, onAccepted, onSent, onDismiss, hidden, away = false }: {
  handle: Ref<ComposerHandle>;
  store: WebStore; session?: WebSession; sessionId: string; agent: string;
  /** The conversation's latest request, and whether a turn is running in it. */
  latest?: WebRequest; turnActive: boolean;
  canAttach: boolean; uploadsOn: boolean; filesOn: boolean;
  /** A send is going out: the chat takes the reader to its bubble. */ claim: (key: string) => void;
  /** The request being sent, until its answer (null): its bubble waits for the draft to leave the composer. */ onSending: (requestId: string | null) => void;
  /** A request was accepted: the history is read again. */ onAccepted: () => void;
  /** Previews of what a send carried, for its pending bubble. */ onSent: (requestId: string, sent: SentAttachments) => void;
  /** Not shown (the page is locked); kept mounted, so a draft survives. */ hidden?: boolean;
  /** A dismissal starts (any confirmation on a bubble closes). */ onDismiss: () => void;
  /** The conversation is not on screen (another page shows): a file asked about from the Shelf waits for it. */ away?: boolean;
}) {
  useTranslation("chat");
  const bootstrap = useWebSelector(store, (s) => s.bootstrap);
  const connection = useWebSelector(store, (s) => s.connection);
  const sessionSuggestion = useWebSelector(store, (s) => s.suggestions[sessionId]);
  const permissionRequests = useWebSelector(store, (s) => s.permissionRequests);
  const credentialRequest = useWebSelector(store, (s) => s.credentialRequest);
  const takeovers = useWebSelector(store, (s) => s.takeovers);
  const takeoverNotice = useTakeoverNotice();
  const live = connection === "live";
  const writable = !!session?.writable;
  // What was being written when the page had to reload itself (safe-reload.ts).
  const [draft, setDraft] = useState(handedDraft);
  useEffect(clearHandedDraft, []);
  /** The message the next send replies to (its quote, as the agent will read it). */
  const [replyingTo, setReplyingTo] = useState<{ id: string; who: Message; text: string } | null>(null);
  // Another conversation: the reply strip is gone with the one it was for (at once: nothing plays on a switch),
  // and each conversation keeps its own draft, so text written in a space is never sent to another.
  const [replySession, setReplySession] = useState(sessionId);
  /** What the next send asks about (a Shelf file or a passage in it, a todo). */
  const [asking, setAsking] = useState<Ask | null>(null);
  /** The last one handed over by its page, not one back with its conversation (which takes no focus). */
  const [asked, setAsked] = useState<Ask | null>(null);
  const drafts = useRef(new Map<string, string>());
  /** Its ask waits with the draft it was written under: a question sent without its file would be another question. */
  const asks = useRef(new Map<string, Ask>());
  if (replySession !== sessionId) {
    setReplySession(sessionId); setReplyingTo(null);
    // From no conversation yet (the catalog loading) is not a switch: a draft handed over by a reload stays.
    if (replySession) {
      drafts.current.set(replySession, draft);
      setDraft(drafts.current.get(sessionId) ?? "");
      drafts.current.delete(sessionId);
      if (asking) asks.current.set(replySession, asking);
      setAsking(asks.current.get(sessionId) ?? null);
      asks.current.delete(sessionId);
    }
  }
  useEffect(() => {
    if (!writable || away) return;
    const take = () => { const ask = takeAsk(sessionId); if (ask) { setAsking(ask); setAsked(ask); } };
    take();
    return onAsk(take);
  }, [writable, sessionId, away]);
  // The field takes focus once the conversation shows (the menu it was asked from has let go of it by then).
  useEffect(() => {
    if (!asked) return;
    const frame = requestAnimationFrame(() => input.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [asked]);
  const askingTodo = !!asking && "todo" in asking;
  const askingLabel = askingTodo ? i18n.t("chat:composer.askingTodo") : i18n.t("chat:composer.askingAbout");
  const AskingIcon = asking && askIcon(asking);
  /** The last Always allow answered on a card, so its grant ID stays on screen after the card goes. */
  const [granted, setGranted] = useState<GrantedPermission | null>(null);
  const attachments = useAttachments(bootstrap, store.refreshBootstrap, trayOwner(session), { images: uploadsOn, files: filesOn });
  const input = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  /** Pictures, but not while the config keeps none. */
  const picturesOff = picturesAtMost(session) && !!session?.writable && !uploadsOn;
  /** Files pasted or dropped: attached where attachments are taken. */
  const offer = (files: File[]): boolean => {
    if (canAttach) attachments.add(files);
    else if (picturesOff) setFeedback(deferred.t("chat:composer.imagesOffInSpace"));
    return canAttach;
  };
  /** The draft as the field holds it: an input method can commit text after the last change React saw. */
  const fieldValue = (state: string) => input.current?.value ?? state;
  const ime = useRef(createCompositionGuard());
  const [sending, setSending] = useState(false);
  /** Send was pressed before it could go: where, when, and on what. It goes by itself once it can, as long as that is still the message. */
  const [held, setHeld] = useState<{ session: string; at: number; content: PressedContent } | null>(null);
  /** Why a send that was asked for did not happen, until the next one (or the message is gone). */
  const [unsent, setUnsent] = useState<Message | null>(null);
  /** Counts what was sent: the tray and the reply strip go with it at once (they are in the bubble now), as the list glides. */
  const [sends, setSends] = useState(0);
  /** The send on its way, or the uncertain one, with what it took from the composer: whichever answer comes first finishes it, once. */
  const outgoing = useRef<Outgoing | null>(null);
  // A send whose answer never came: kept (across a reload) until the owner checks it or keeps the draft.
  // Its text is kept beside it: once settled, the daemon no longer has it, and it is what leaves the draft.
  const [uncertain, setUncertain] = useState<string | null>(() => {
    try { return sessionStorage.getItem(PENDING_KEY); } catch { return null; }
  });
  const remember = (id: string | null, text = "") => {
    setUncertain(id);
    // No longer uncertain (answered, kept as a draft, refused): nothing is on its way.
    if (!id) outgoing.current = null;
    try {
      if (id) { sessionStorage.setItem(PENDING_KEY, id); sessionStorage.setItem(PENDING_TEXT_KEY, text); }
      else { sessionStorage.removeItem(PENDING_KEY); sessionStorage.removeItem(PENDING_TEXT_KEY); }
    } catch { /* Optional recovery hint. */ }
  };
  /** An input method is composing: changing the field's value now would break its composition. */
  const composing = useRef(false);
  /** Sent text to take out of the draft once the composition in progress ends. */
  const trimAfterComposition = useRef<string[]>([]);
  // One-off notes for the status line, stamped with where the latest request
  // stood; composerStatus drops a note as soon as the request moves on.
  const [note, setNote] = useState<ComposerNote>({ text: null, at: "" });
  const stamp = useRef("");
  useEffect(() => { stamp.current = requestStamp(latest); });
  const setFeedback = (text: Message | null, warn = false) => setNote({ text, at: stamp.current, warn });
  /** The request last checked on with "Check message status". */
  const [checked, setChecked] = useState<string | null>(null);
  // Another conversation: the reply and a one-off note belonged to the last one.
  useEffect(() => { setReplyingTo(null); setNote({ text: null, at: "" }); endResend(); setHeld(null); setUnsent(null); }, [sessionId]);
  /** Interrupted request being resent from the composer (dismissed once the resend is accepted). */
  const [resending, setResending] = useState<Resend | null>(null);
  /** The current restore; bumped whenever the resend is replaced or ends, so a late result is dropped. */
  const restoreToken = useRef(0);
  const endResend = () => { restoreToken.current++; setResending(null); };
  /** A resend's images are still being read back into the tray. */
  const restoring = resending?.restoring === true;
  const [stopping, setStopping] = useState(false);
  // A group's turn has no request for the Stop note to lapse with: the note goes when the turn ends.
  const noRequests = session?.kind === "group";
  useEffect(() => {
    if (turnActive) return;
    setStopping(false);
    if (noRequests) setNote((old) => (old.text ? { text: null, at: "" } : old));
  }, [turnActive, noRequests]);

  // The composer grows with its text, up to a cap (then it scrolls). Text
  // changes and width changes (window, rail, rotation) both re-measure.
  const form = useRef<HTMLFormElement>(null), frame = useRef<HTMLSpanElement>(null);
  /** The form's height when a draft was sent: the bar draws in from it (useLayoutEffect below), as the list glides. */
  const sentFrom = useRef<number | null>(null);
  useLayoutEffect(() => {
    fitComposer(input.current);
    const from = sentFrom.current, bar = form.current, edge = frame.current;
    sentFrom.current = null;
    if (from === null || !bar || !edge || typeof edge.animate !== "function" || reducedMotion()) return;
    const by = from - bar.offsetHeight;
    if (by < 1) return;
    // The bar has its new height already; only a frame behind it is drawn taller, and comes down.
    const steps = glideSteps(glideFrom(by, 0));
    edge.animate(steps.map((y) => ({ top: `${-1 - y}px`, visibility: "visible" })), { duration: glideMs(steps) });
  }, [draft]);
  useEffect(() => {
    const element = input.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    let width = element.clientWidth;
    const observer = new ResizeObserver(() => {
      if (element.clientWidth === width) return; // its own height change
      width = element.clientWidth;
      fitComposer(element);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // What a reload would lose (the draft itself is handed over, finished uploads are kept by their ids;
  // after a reload those come back as tray items still "uploading", and canSendWith waits for them).
  // A reload hands over the owner conversation's draft only (the page opens there): one kept for a space holds it back.
  const unsafe = sending || !!held || !!resending || !!replyingTo || (session?.kind === "space" && draft !== "") || [...drafts.current.values()].some(Boolean);
  const { survivesReload } = attachments;
  const space = session?.kind === "space";
  const reloadState = useRef({ unsafe, draft, space });
  useEffect(() => { reloadState.current = { unsafe, draft, space }; });
  useEffect(() => keepDraft({ busy: () => reloadState.current.unsafe || !survivesReload(), draft: () => reloadState.current.space ? "" : reloadState.current.draft }), [survivesReload]);
  const canSend = writable && canSendWith(draft, attachments.items) && !sending && !restoring && !uncertain && live;
  /** What keeps a message from going right now and passes by itself. */
  const waitsFor = !live || !session || !bootstrap ? deferred.t("chat:composer.waits.connection")
    : restoring || attachments.items.some((item) => item.status === "uploading") ? deferred.t("chat:composer.waits.attachments")
    : sending ? deferred.t("chat:composer.waits.previous") : null;
  const waiting = held?.session === sessionId ? waitsFor : null;
  const cancelHeld = useCallback((why: Message) => { setHeld(null); setUnsent(why); }, []);

  /** Takes the sent text out of the draft, keeping whatever was typed since; never mid-composition. */
  const trimDraft = (text: string) => {
    if (composing.current) { trimAfterComposition.current.push(text); return; }
    setDraft((old) => {
      const next = draftAfterSend(fieldValue(old), text);
      // The state may already hold `next` while the field does not (it was ahead): React would not touch it.
      if (next === old && input.current && input.current.value !== next) input.current.value = next;
      return next;
    });
  };

  /**
   * A send was accepted: by its POST's answer (`request`), by the request stream, or by
   * "Check message status". Its text, attachments, reply and resend leave the composer, once
   * (a later answer for the same send finds it done).
   */
  const finishSend = (sent: Outgoing, request?: WebRequest) => {
    if (sent.done) return;
    sent.done = true;
    if (outgoing.current === sent) outgoing.current = null;
    const { requestId, session: writtenIn, text, sentKeys, sentAs, replyTo, asking: about } = sent;
    sentFrom.current = text && input.current?.value.trim() === text ? form.current?.offsetHeight ?? null : null;
    onSending(null); setSends((n) => n + 1);
    if (sentKeys.length) {
      const taken = attachments.take(sentKeys);
      const pictures = taken.filter((item) => item.kind !== "file"), others = taken.filter((item) => item.kind === "file");
      // Their size, from the tray's own thumbnails (loaded already).
      const thumbs = [...(form.current?.parentElement?.querySelectorAll<HTMLImageElement>("li img") ?? [])];
      if (pictures.length) keepSentPictures(requestId, pictures.map(({ preview }) => {
        const img = thumbs.find((el) => el.src === preview);
        return { preview, ...(img ? { natural: { width: img.naturalWidth, height: img.naturalHeight } } : {}) };
      }));
      if (pictures.length || others.length) onSent(requestId, {
        ...(pictures.length ? { images: pictures.map((item) => item.preview) } : {}),
        ...(others.length ? { files: others.map((item) => ({ name: item.file.name, size: item.file.size })) } : {}) });
    }
    if (request) store.acceptRequest({ ...request, text, timestamp: Date.now() });
    // Accepted, and it really was that message (or the owner's edit of it):
    // only now does the interrupted one go.
    const replaced = dismissAfterAcceptedSend(sentAs, text, sentKeys);
    if (replaced) void dismiss(replaced, true);
    // Only the resend this was sent as ends; one the owner started while it was sending stays.
    setResending((old) => resendAfterSend(old, sentAs));
    // What was sent leaves; anything typed since (an input method's late commit too) stays.
    // `drafts` holds every conversation but the one showing: written in one of those, the text leaves the draft kept for it.
    const kept = writtenIn === undefined ? undefined : drafts.current.get(writtenIn);
    if (kept === undefined) trimDraft(text);
    else drafts.current.set(writtenIn!, draftAfterSend(kept, text));
    setReplyingTo((old) => old && old === replyTo ? null : old);
    setAsking((old) => old && old === about ? null : old);
    if (about && writtenIn !== undefined && asks.current.get(writtenIn) === about) asks.current.delete(writtenIn);
    setFeedback(null); remember(null); setSending(false);
  };
  /** The send `requestId` was, as far as this page still knows it (after a reload: only its text). */
  const outgoingFor = (requestId: string, fallbackText?: string): Outgoing => outgoing.current?.requestId === requestId ? outgoing.current
    : { requestId, text: (() => { try { return sessionStorage.getItem(PENDING_TEXT_KEY) ?? ""; } catch { return ""; } })() || fallbackText || "", sentKeys: [], sentAs: null, replyTo: null };

  const send = async (event: FormEvent) => {
    event.preventDefault();
    // The field's own value: an input method can commit text the draft has not seen yet (it may even look empty).
    const typed = fieldValue(draft), text = typed.trim();
    if (!writable || !hasContent(typed, attachments.items)) return;
    // One send at a time, even for two submits before a render (`sending` would still read false).
    const before = outgoing.current && !outgoing.current.done && (sending || !uncertain) ? outgoing.current : null;
    // The same message pressed again: it is on its way.
    if (before && text === before.text && attachments.items.every((item) => before.sentKeys.includes(item.key))) return;
    if (attachments.items.some((item) => item.status === "failed")) { cancelHeld(deferred.t("chat:composer.attachmentFailed")); return; }
    setUnsent(null);
    if (uncertain && !before) { setHeld(null); setFeedback(deferred.t("chat:composer.checkFirst"), true); return; }
    if (before || waitsFor || !session || !bootstrap) {
      if (typed !== draft) setDraft(typed);
      setHeld({ session: sessionId, at: Date.now(), content: pressedContent({ text: typed, keys: attachments.items.map((item) => item.key), replyTo: replyingTo, asking, resending }, before) });
      return;
    }
    setHeld(null);
    // The draft catches up with the field, or the next render would put the stale one back.
    if (typed !== draft) setDraft(typed);
    // Captured now: images added while this sends stay in the tray.
    const { keys: sentKeys, ids: images, files, refiled } = captureSend(attachments.items);
    const requestId = crypto.randomUUID();
    // The resend this send is and the reply it carries (captured now: the owner may start another while it is in flight).
    const mine: Outgoing = { requestId, session: sessionId, text, sentKeys, sentAs: resending, replyTo: replyingTo, asking };
    outgoing.current = mine;
    setSending(true); setFeedback(null); remember(requestId, text);
    // Sending is the reader's own move: it takes them to the end, wherever they were reading.
    // Claimed before the request goes out: the live stream can show its bubble before the POST returns.
    claim(pendingKey({ requestId }));
    onSending(requestId);
    try {
      const request = await sendMessage(messageInput(mine, session.id, { images, files, refiled }), bootstrap, store.refreshBootstrap);
      if (mine.done) { store.acceptRequest({ ...request, text, timestamp: Date.now() }); return; }
      // One commit, so one frame: the draft leaves the composer as its bubble comes, not a frame or two after
      // (the list would jump up for the one and back down for the other).
      flushSync(() => finishSend(mine, request));
      onAccepted();
    } catch (err) {
      // The stream already showed it arrived: the error was only the answer lost.
      if (mine.done) return;
      onSending(null);
      const failure = sendFailure(err, deferred.t("chat:request.unknown", { agent }));
      // Kept as uncertain (with what it took), for the stream or "Check message status" to finish.
      if (failure.definite) remember(null);
      setFeedback(failure.text, failure.warn);
      setHeld(null); setSending(false);
    }
  };

  // A held send goes as soon as nothing keeps it, if it is still the message Send was pressed on and not too long ago.
  // A failed attachment says so instead (send's to tell).
  const attachmentFailed = attachments.items.some((item) => item.status === "failed");
  const blocked = !!waitsFor && !attachmentFailed;
  useEffect(() => {
    if (!held || held.session !== sessionId) return;
    const before = outgoing.current && !outgoing.current.done && (sending || !uncertain) ? outgoing.current : null;
    const now = pressedContent({ text: input.current?.value ?? draft, keys: attachments.items.map((item) => item.key), replyTo: replyingTo, asking, resending }, before);
    if (!samePressed(now, held.content)) cancelHeld(deferred.t("chat:composer.unsent.changed"));
    // (A computer that slept wakes past the time, its timer still to run.)
    else if (Date.now() - held.at >= HELD_SEND_MS) cancelHeld(deferred.t("chat:composer.unsent.expired"));
    else if (!writable) setHeld(null);
    else if (!blocked) form.current?.requestSubmit();
  }, [held, sessionId, blocked, writable, sending, uncertain, draft, attachments.items, replyingTo, asking, resending, cancelHeld]);
  useEffect(() => {
    if (!held) return;
    const timer = setTimeout(() => cancelHeld(deferred.t("chat:composer.unsent.expired")), held.at + HELD_SEND_MS - Date.now());
    return () => clearTimeout(timer);
  }, [held, cancelHeld]);

  // The request stream shows the daemon has the send on its way or the uncertain one: it was
  // received, even if the POST has not answered (or never will). It is finished as its answer
  // would finish it; refused or interrupted, it is only no longer uncertain (the draft stays).
  const uncertainRequest = useWebSelector(store, (s) => uncertain ? s.requests.find((r) => r.requestId === uncertain) : undefined);
  const onStreamed = useRef<(request: WebRequest) => void>(() => {});
  useEffect(() => {
    onStreamed.current = (request) => {
      const outcome = streamOutcome(request);
      if (outcome.cleared) { finishSend(outgoingFor(request.requestId, request.text)); onAccepted(); return; }
      // While its POST is still out, that answer says the rest.
      if (sending || !outcome.resolved) return;
      remember(null); setNote({ text: null, at: "" });
    };
  });
  useEffect(() => { if (uncertainRequest) onStreamed.current(uncertainRequest); }, [sending, uncertainRequest]);

  const dismiss = async (requestId: string, quiet = false) => {
    if (!bootstrap) return;
    onDismiss();
    try { store.applyRequest(await dismissRequest(requestId, bootstrap, store.refreshBootstrap)); }
    catch { if (!quiet) setFeedback(deferred.t("chat:composer.dismissFailed"), true); }
  };

  /**
   * A tapback on a message: its own request (no text), worded to the agent as
   * an iMessage tapback. It never touches the draft, and the reader stays
   * where they are.
   */
  const react = async (quote: string, reaction: WebReaction, replaces?: string) => {
    if (!writable || !session || !bootstrap || !live) return;
    const requestId = crypto.randomUUID();
    try {
      const request = await sendMessage({ requestId, targetId: session.id, text: "", reply: { text: quote, reaction } }, bootstrap, store.refreshBootstrap);
      store.acceptRequest({ ...request, text: "", timestamp: Date.now() });
      if (replaces) void dismiss(replaces, true);
      onAccepted();
    } catch (err) { setFeedback(reactFailure(err), true); }
  };

  const reattach = async (paths: string[], restored: { fileKeys: string[]; expected: number; token: number }) => {
    // Every read settles (allSettled-style: each one catches) before the tray or the resend changes.
    const files = await Promise.all(paths.map(async (path, i) => {
      try {
        const response = await fetch(`/api/v1/sessions/${sessionId}/media?path=${encodeURIComponent(path)}`, { credentials: "same-origin" });
        if (!response.ok) return null;
        const blob = await response.blob();
        return new File([blob], path.split("/").at(-1) || `image-${i + 1}`, { type: blob.type });
      } catch { return null; }
    }));
    // Another resend, a cancel or a send since: this result is stale; nothing goes in the tray, nothing changes.
    if (restoreToken.current !== restored.token) return;
    const found = files.filter((file): file is File => !!file);
    const keys = attachments.add(found);
    // Restored: only now may it be sent (and only now can it count as the resend).
    setResending((old) => applyRestored(old, restored.token, keys));
    // A failed read or a full tray: the original stays queued (missingAttachments), and the owner is told.
    const missing = missingAttachments({ requestId: "", original: "", imageKeys: keys, fileKeys: restored.fileKeys, expected: restored.expected });
    if (missing) setFeedback(missingNote(missing), true);
  };

  const resend = (request: WebRequest) => {
    // A tapback is sent again as it was: there is nothing to review.
    if (request.reply?.reaction) { void react(request.reply.text, request.reply.reaction, request.requestId); return; }
    // A new restore: any earlier one still reading is void, and what it put back in the tray goes (as its draft does).
    const token = ++restoreToken.current;
    // Its files come back as they are: already filed, the resend names them by path (nothing is uploaded again).
    // One atomic tray change: the previous resend's items out, this one's files in.
    const fileKeys = attachments.replaceAll([...(resending?.imageKeys ?? []), ...(resending?.fileKeys ?? [])], request.files ?? []);
    const restoringImages = !!request.images?.length;
    const expected = (request.images?.length ?? 0) + (request.files?.length ?? 0);
    setResending({ requestId: request.requestId, original: request.text ?? "", ...(fileKeys.length ? { fileKeys } : {}), ...(restoringImages ? { restoring: true } : {}), ...(expected ? { expected } : {}), token });
    setDraft(request.text ?? ""); input.current?.focus();
    setReplyingTo(request.reply ? { id: "", who: deferred.t("chat:composerWho.earlier"), text: request.reply.text } : null);
    setAsking(askOf(request) ?? null);
    // Its images come back too: read from where they were filed, attached (uploaded) again.
    // Until every one is back, Send stays off: a send now would leave them behind.
    if (restoringImages) void reattach(request.images!, { fileKeys, expected, token });
    setFeedback(deferred.t("chat:composer.resendReview"));
  };

  const checkOutcome = async () => {
    if (!uncertain) return;
    try {
      const request = await api<WebRequest>(`/messages/${uncertain}`);
      // Answered as the stream would answer it: taken, what was sent leaves (typing since stays);
      // unknown stays unresolved; refused and interrupted were not answered, so the draft is kept.
      // The answer also goes into the request stream, so the status line follows it live (to
      // Completed) instead of showing a frozen copy. A plain completion shows nothing on its own;
      // marking it checked makes the line answer "Completed" (an outcome like Stopped still wins,
      // and it settles like any other end).
      const outcome = streamOutcome(request);
      if (outcome.cleared) finishSend(outgoingFor(request.requestId, request.text));
      else if (outcome.resolved) remember(null);
      if (request.sessionId) { setChecked(request.requestId); store.acceptRequest(request); setFeedback(null); }
      else setFeedback(requestMessage(request.state, agent), request.state !== "completed" && request.state !== "running" && request.state !== "queued");
      onAccepted();
    } catch { setFeedback(deferred.t("chat:composer.checkFailed"), true); }
  };

  const stop = async () => {
    if (!bootstrap || stopping) return;
    setStopping(true); setFeedback(deferred.t("chat:composer.stopping"));
    try {
      const note = stopNote(stopOutcomeOf(await stopTurn(bootstrap, store.refreshBootstrap, session && session.id !== bootstrap.ownerId ? session.id : undefined)));
      if (note) { setStopping(false); setFeedback(note.text, note.warn); }
    } catch { setStopping(false); setFeedback(deferred.t("chat:composer.stopFailed"), true); }
  };

  useImperativeHandle(handle, () => ({
    startReply: (message) => {
      setReplyingTo({ id: message.id, who: message.role === "assistant" ? agentMessage(agent) : selfMessage, text: quoteFor(message) });
      input.current?.focus();
    },
    react: (quote, reaction, replaces) => void react(quote, reaction, replaces),
    resend,
    dismiss: (requestId) => void dismiss(requestId),
    attach: (files) => { offer(files); input.current?.focus(); },
    focus: (options) => input.current?.focus(options),
  }));

  // Stop: offered in place of Send while a turn runs and there is nothing to send; in a group too, read-only as it is (Stop is the owner's control).
  const showStop = (writable || session?.kind === "group") && turnActive && live && !hasContent(draft, attachments.items) && !sending && !uncertain;
  // The SDK's predicted next message: offered only while the composer is empty and idle.
  const suggestion = writable && !turnActive && !draft && !attachments.items.length && !resending && !uncertain ? sessionSuggestion : undefined;
  const pick = useCallback((text: string) => { setDraft(text); input.current?.focus(); }, []);
  return <div data-intro="shell" className="mx-auto w-full max-w-[740px]" hidden={hidden}>
    <StatusLine store={store} sessionId={sessionId} own={waiting ? { text: waiting } : unsent ? { text: unsent, warn: true } : sending ? { text: deferred.t("chat:composer.sending") } : null} note={note} latest={latest} agent={agent} turnActive={turnActive} checked={checked} suggestion={suggestion} onPick={pick} />
    {resending && <div className="mb-2 flex items-center gap-2 text-micro text-muted-foreground">
      <Badge variant="label">{i18n.t("chat:composer.resending")}</Badge>
      <span role="status" className={cn(missingAttachments(resending) > 0 && "text-destructive")}>{restoring ? i18n.t("chat:composer.restoring")
        : missingAttachments(resending) > 0 ? say(missingNote(missingAttachments(resending))) : i18n.t("chat:composer.resendNote")}</span>
      <Button variant="ghost" size="sm" className="h-6 rounded-md px-2 text-micro" onClick={endResend}>{i18n.t("chat:composer.notResend")}</Button></div>}
    <AttachmentTray key={sessionId} scope={`${sessionId}:${sends}`} items={attachments.items} filesOn={filesOn} onRetry={(key) => { setUnsent(null); attachments.retry(key); }} onRemove={(key) => { setUnsent(null); attachments.remove(key); }} />
    {attachments.note.length > 0 && <p className="m-0 mb-2 text-meta text-muted-foreground" role="status">{noteText(attachments.note)}</p>}
    {granted && <PermissionGranted granted={granted} onClose={() => setGranted(null)} />}
    {permissionRequests.map((request) => <PermissionCard key={request.id} request={request} bootstrap={bootstrap} refresh={store.refreshBootstrap} onAlways={setGranted} />)}
    {credentialRequest && <CredentialCard key={credentialRequest.id} request={credentialRequest} bootstrap={bootstrap} refresh={store.refreshBootstrap} />}
    {sessionId === bootstrap?.ownerId && takeovers.map((takeover) => <TakeoverCard key={takeover.id} takeover={takeover} bootstrap={bootstrap} refresh={store.refreshBootstrap} />)}
    {sessionId === bootstrap?.ownerId && !takeovers.length && takeoverNotice && <TakeoverNotice />}
    <Reveal open={!!replyingTo && writable} scope={`${sessionId}:${sends}`} className="pb-2" data-testid="reply-strip">{replyingTo && <div className="flex items-center gap-2.5 rounded-2xl border bg-card/70 py-1.5 pr-1.5 pl-3" role="group" aria-label={i18n.t("chat:composer.replying")}>
      <Reply className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
      <div className="min-w-0 flex-1 border-l-2 border-muted-foreground/40 pl-2.5">
        <span className="block text-micro font-medium text-muted-foreground">{i18n.t("chat:composer.replyingTo", { who: say(replyingTo.who) })}</span>
        <span className="block truncate text-meta leading-snug text-foreground/80">{replyingTo.text ? quoteWords(replyingTo.text) : i18n.t("chat:reaction.earlier")}</span></div>
      <Tip label={i18n.t("chat:composer.cancelReplyTitle")}>
        <Button type="button" variant="quiet" size="icon-xs" aria-label={i18n.t("chat:composer.cancelReply")} onClick={() => { setReplyingTo(null); input.current?.focus(); }}
          className="rounded-full"><X className="size-3.5" strokeWidth={2} /></Button>
      </Tip></div>}</Reveal>
    <Reveal open={!!asking && writable} scope={`${sessionId}:${sends}`} className="pb-2" data-testid="ask-strip">{asking && <div className="flex items-center gap-2.5 rounded-2xl border bg-card/70 py-1.5 pr-1.5 pl-3" role="group" aria-label={askingLabel}>
      {AskingIcon && <AskingIcon className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />}
      <div className="min-w-0 flex-1">
        <span className="block text-micro font-medium text-muted-foreground">{askingLabel}</span>
        {!askingTodo && asking.quote && <span data-ask-quote="" className="mt-0.5 mb-1 line-clamp-2 text-meta leading-snug text-foreground [overflow-wrap:anywhere]">{asking.quote}</span>}
        <span className={cn("block truncate text-meta leading-snug", !askingTodo && asking.quote ? "text-muted-foreground" : "text-foreground/80")}>{asking.title}</span></div>
      <Button type="button" variant="quiet" size="icon-xs" aria-label={askingTodo ? i18n.t("chat:composer.cancelTodo") : i18n.t("chat:composer.cancelAsk")} onClick={() => { setAsking(null); input.current?.focus(); }}
        className="rounded-full"><X className="size-3.5" strokeWidth={2} /></Button></div>}</Reveal>
    <form ref={form} onSubmit={(e) => void send(e)} className={cn("composer relative isolate", COMPOSER_FORM)}>
      <span ref={frame} aria-hidden="true" data-slot="composer-frame" className="pointer-events-none invisible absolute -inset-px -z-10 rounded-2xl border border-inherit bg-card" />
      <input ref={fileInput} type="file" {...(filesOn ? {} : { accept: IMAGE_ACCEPT })} multiple hidden
        onChange={(e) => { attachments.add(Array.from(e.target.files ?? [])); e.target.value = ""; input.current?.focus(); }} />
      <Tip label={filesOn ? i18n.t("chat:composer.attachFilesTitle") : uploadsOn ? i18n.t("chat:composer.attachImagesTitle") : picturesOff ? i18n.t("chat:composer.imagesOffInSpace") : i18n.t("chat:composer.uploadsOff")}>
        <Button type="button" variant="quiet" size="icon" aria-label={filesOn ? i18n.t("chat:composer.attachFiles") : i18n.t("chat:composer.attachImages")}
          disabled={!canAttach}
          onClick={() => fileInput.current?.click()} className="size-9 rounded-[10px] [&_svg:not([class*='size-'])]:size-[20px]"><Plus strokeWidth={2} /></Button>
      </Tip>
      <label className="sr-only" htmlFor="message">{i18n.t("chat:composer.label", { agent })}</label>
      <Textarea ref={input} id="message" placeholder={session?.kind === "group" ? i18n.t("chat:composer.groupPlaceholder") : session?.kind === "space" ? i18n.t("chat:composer.spacePlaceholder", { title: session.title }) : i18n.t("chat:composer.placeholder")} value={draft} maxLength={16_000} rows={1} disabled={!writable}
        className={cn(COMPOSER_FIELD, "max-h-60 pr-3 text-prose disabled:opacity-80 md:text-prose")}
        onChange={(e) => { setDraft(e.target.value);
          if (!draft.trim() || !e.target.value.trim()) setUnsent(null);
          // Cleared: the resend ends, and so does any restore it still had running.
          if (resending && !resendAfterDraftChange(resending, e.target.value)) endResend(); }} onPaste={(e) => {
          // In a space that is no project a file that is no picture is refused aloud.
          const files = filesOn || picturesAtMost(session) ? pastedFiles(e.clipboardData?.items) : imageFiles(e.clipboardData?.items);
          if (!files.length || !offer(files)) return;
          // A file on the clipboard is attached; text that came with it still pastes.
          if (!Array.from(e.clipboardData.types).includes("text/plain")) e.preventDefault();
        }} onCompositionStart={() => { composing.current = true; if (held) cancelHeld(deferred.t("chat:composer.unsent.changed")); ime.current.start(); }}
        onCompositionEnd={() => {
          composing.current = false; ime.current.end();
          // A send was accepted mid-composition: its text leaves now, after the commit's own input event.
          const held = trimAfterComposition.current.splice(0);
          if (held.length) setTimeout(() => { if (!composing.current) held.forEach(trimDraft); else trimAfterComposition.current.unshift(...held); }, 0);
        }}
        onKeyUp={() => ime.current.keyUp()}
        onKeyDown={(e) => {
          if (e.key === "Escape" && waiting && !e.nativeEvent.isComposing) { e.preventDefault(); e.stopPropagation(); cancelHeld(deferred.t("chat:composer.unsent.cancelled")); return; }
          if (e.key === "Escape" && replyingTo && !e.nativeEvent.isComposing) { e.preventDefault(); e.stopPropagation(); setReplyingTo(null); return; }
          if (e.key === "Escape" && asking && !e.nativeEvent.isComposing) { e.preventDefault(); e.stopPropagation(); setAsking(null); return; }
          if (ime.current.shouldSubmit({ key: e.key, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing, keyCode: e.keyCode })) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }} />
      <IconSwap swap={showStop ? "stop" : "send"}>{showStop ? <Tip label={i18n.t("chat:composer.stop")}><Button type="button" variant="inverse" size="icon" aria-label={i18n.t("chat:composer.stopLabel", { agent })} aria-busy={stopping} disabled={stopping} onClick={() => void stop()}
        className="size-9 rounded-[10px] transition-[background-color,scale] disabled:opacity-60 [&_svg:not([class*='size-'])]:size-3.5">
        <Square fill="currentColor" strokeWidth={0} /></Button></Tip> :
      <Tip label={waiting ? say(waiting) : i18n.t("chat:composer.send")}><Button type="submit" size="icon" aria-label={i18n.t("chat:composer.send")} aria-busy={sending || !!waiting}
        className={cn(COMPOSER_SEND, "[&_svg:not([class*='size-'])]:size-[18px]")}
        disabled={!canSend && !(waitsFor && writable && (sending || !uncertain) && !attachmentFailed && hasContent(draft, attachments.items))}>
        {waiting ? <LoaderCircle strokeWidth={2.2} className="animate-spin motion-reduce:animate-none" /> : <ArrowUp strokeWidth={2.2} />}</Button></Tip>}</IconSwap>
    </form>
    {uncertain && !sending && <div className="mt-2 flex flex-wrap gap-2"><Button variant="outline" size="sm" className="text-meta" onClick={() => void checkOutcome()}>{i18n.t("chat:composer.check")}</Button><Button variant="outline" size="sm" className="text-meta" onClick={() => { remember(null); setFeedback(deferred.t("chat:composer.keptNote")); }}>{i18n.t("chat:composer.keep")}</Button></div>}
  </div>;
});

/**
 * The status line above the composer. It subscribes to `activity` and `turns`
 * directly and uses the shared 1s clock while a tool runs, so progress updates
 * and ticks re-render only this line, not the composer or conversation.
 */
const StatusLine = memo(function StatusLine({ store, sessionId, own, note, latest, agent, turnActive, checked, suggestion, onPick }: {
  store: WebStore; sessionId: string; own: OwnSend | null; note: ComposerNote; latest?: WebRequest; agent: string; turnActive: boolean; checked: string | null;
  suggestion?: string; onPick: (text: string) => void;
}) {
  useTranslation("chat");
  const activity = useWebSelector(store, (s) => s.activity[sessionId]);
  const turn = useWebSelector(store, (s) => s.turns[sessionId]);
  const settle = useCompletedSettle(latest, checked);
  const ticking = turnActive && turn?.status.kind === "tool";
  const now = useNow(ticking);
  const input = { own, activity, note, latest, settled: settle.settled, agent, turn, now, checked };
  const spoken = composerStatusSpoken(input);
  const text = composerStatus(input);
  // The line is always there, as a rule with nothing to say: a suggestion is offered in that empty room.
  return <div className="@container/work relative flex min-h-7 items-baseline gap-3 pb-2">
    <div className="relative flex min-w-0 flex-1 self-stretch"><div className={cn("feedback min-w-0 flex-1 text-meta text-muted-foreground tabular-nums transition-opacity duration-(--motion-move) [overflow-wrap:anywhere]", settle.fading && "opacity-0", composerStatusIsProblem(input) && "text-destructive")} role="status" aria-live="polite">{spoken && <span className="sr-only">{spoken} </span>}{text}</div>
    <SuggestionChip text={text ? undefined : suggestion} scope={sessionId} onPick={onPick} /></div>
    <ConversationWork key={sessionId} store={store} sessionId={sessionId} />
  </div>;
});
