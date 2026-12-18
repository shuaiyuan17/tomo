import { memo, type ReactNode } from "react";
import type { HistoryMessage, WebReaction, WebRequest, WebSnapshot } from "../../src/web/protocol.js";
import { CopyAction, MessageActions, ReactAction, ReactionPills, ReplyAction, TapbackLine } from "@/components/ai/message-actions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Text } from "./markdown.js";
import { FileCard, MessageBody, ReplyQuote } from "./message-body.js";
import { LinkCards, useHiddenLinks } from "./link-cards.js";
import { channelLabel, messageDateTime, messageTime } from "./message-meta.js";
import { awaitingOwner, historyBadge, pendingLabel, readReceipt, type ReadReceipt } from "./pending.js";
import { parseTapback, quoteFor, reactionKind, type ShownReaction } from "./reactions.js";
import { ReadReceiptMark } from "./read-receipt.js";
import { sentPictures } from "./sent-pictures.js";
import { findQuoted, messageText, parseReply, type ReplyContext } from "./reply.js";
import { parseSendMarker, sendMarkerLabel, type SendMarker } from "./send-marker.js";
import { formatSize } from "./uploads.js";
import { i18n, useTranslation } from "./i18n/index.js";

/**
 * The chat's rows: recorded messages, this tab's pending ones, and the reply
 * streaming in. A recorded message is memoized on props that are its own
 * (its message object, request, reactions, flags), so a streamed block, a
 * tool event or another request's change re-renders only the rows it touches.
 */

/** What the rows can ask of the page. One stable object: rows never re-render because a handler changed. */
export interface RowActions {
  startReply(message: { id: string; role: string; content: string }): void;
  react(quote: string, reaction: WebReaction): void;
  resend(request: WebRequest): void;
  dismiss(requestId: string): void;
  /** Asks to confirm a dismiss (null: back to the plain buttons). */
  confirmDismiss(requestId: string | null): void;
  /** Scrolls to a quoted message and briefly highlights it. */
  showMessage(id: string): void;
}

/** A message's send marker, reply quote, body and tapback, as written. */
export interface ParsedMessage { sent?: SendMarker; reply?: ReplyContext; body: string; tapback?: ReturnType<typeof parseTapback> }
const parsedCache = new WeakMap<HistoryMessage, ParsedMessage>();
function parseMessage(message: HistoryMessage): ParsedMessage {
  let parsed = parsedCache.get(message);
  if (!parsed) {
    const { sent, body: content } = parseSendMarker(message.role, message.content);
    const { reply, body } = parseReply(content);
    // A tapback (the owner's, from any channel) shows as one quiet line, not a bubble.
    const tapback = message.role === "user" ? parseTapback(message.content) : undefined;
    parsed = { sent, reply, body, tapback };
    parsedCache.set(message, parsed);
  }
  return parsed;
}

/**
 * Each message parsed (cached per message object, which the history keeps
 * while it is unchanged) and the id of the message it quotes (indexed by findQuoted). Indexed like `messages`.
 */
export function parseHistory(messages: readonly HistoryMessage[]): Array<{ parsed: ParsedMessage; quotedId?: string }> {
  return messages.map((message, index) => {
    const parsed = parseMessage(message);
    const target = parsed.tapback ? parsed.tapback.reply : parsed.reply;
    return { parsed, quotedId: target && findQuoted(messages, index, target)?.id };
  });
}

/**
 * A recorded message that shows nothing: a tapback its pill already says (unless its request waits
 * on the owner's Resend / Dismiss), or Tomo's silence after a tapback (the expected answer to one) or
 * in a turn that reacted (`reacted`: the emoji on the bubble is its answer; reactions.ts reactedReplies).
 */
export function rowHidden(role: HistoryMessage["role"], parsed: ParsedMessage, afterTapback: boolean, pilled: boolean, interrupted: boolean, reacted = false): boolean {
  if (parsed.tapback) return pilled && !interrupted;
  return role === "assistant" && parsed.body.trim() === "NO_REPLY" && (afterTapback || reacted);
}

/** A centred day label at the top of the first row of a day ("Yesterday", "Sat, Nov 8"). */
export const DayDivider = memo(function DayDivider({ label }: { label: string }) {
  return <div role="separator" aria-label={label} className="mx-auto mb-6 flex max-w-[740px] items-center gap-3 text-[11px] font-medium tracking-[0.02em] text-muted-foreground">
    <span aria-hidden="true" className="h-px flex-1 bg-border" /><span aria-hidden="true">{label}</span><span aria-hidden="true" className="h-px flex-1 bg-border" /></div>;
});

/** A header's badge: it gives way (cut short) rather than widen the row, since a summoned message's names a whole session key. */
const metaBadge = "min-w-0 shrink self-center rounded-md tracking-[0.02em] text-[11px] font-normal text-muted-foreground";
const smallButton = "h-7 rounded-lg text-xs";

/** Resend / Dismiss for an interrupted request awaiting the owner, on its bubble (history or pending). */
function InterruptedActions({ request, agent, writable, confirming, actions }: { request?: WebRequest; agent: string; writable: boolean; confirming: boolean; actions: RowActions }) {
  if (!request) return null;
  return <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
    <span className="min-w-0 wrap-anywhere">{i18n.t("chat:interrupted.note", { agent })}</span>
    <Button variant="outline" size="sm" className={smallButton} onClick={() => actions.resend(request)} disabled={!writable}>{i18n.t("chat:interrupted.resend")}</Button>
    {confirming
      ? <><Button variant="outline" size="sm" className={smallButton} onClick={() => actions.dismiss(request.requestId)}>{i18n.t("chat:interrupted.dismissConfirm")}</Button>
        <Button variant="ghost" size="sm" className={smallButton} onClick={() => actions.confirmDismiss(null)}>{i18n.t("chat:interrupted.keep")}</Button></>
      : <Button variant="ghost" size="sm" className={smallButton} onClick={() => actions.confirmDismiss(request.requestId)}>{i18n.t("chat:interrupted.dismiss")}</Button>}
  </div>;
}

/**
 * The owner's own bubble: as wide as its content (up to 85% of the column, or all of its right-hand
 * column), and — in the owner conversation — the read receipt in its bottom-right corner.
 */
function OwnBubble({ receipts, receipt, agent, className, children }: { receipts: boolean; receipt?: ReadReceipt; agent: string; className?: string; children?: ReactNode }) {
  return <div className={cn("own-bubble group relative flex w-fit min-w-0 max-w-[85%] flex-col", className)}>{children}
    {receipts && <ReadReceiptMark receipt={receipt} agent={agent} />}</div>;
}

const bubblePadding = "min-w-0 rounded-2xl bg-secondary py-3.5 pr-7 pl-5 ring-1 ring-foreground/[0.045] ring-inset max-phone:py-3 max-phone:pr-6 max-phone:pl-4";
/** A participant's bubble in a group: under its header, on the left. */
const userBubble = cn(bubblePadding, "rounded-tl-md");
/** The owner's bubble on the right, its small corner at the bottom right (toward the meta line under it). */
const ownerBubble = cn(bubblePadding, "rounded-br-md");

/**
 * The owner's message in their own conversation, on the right like a message app's: no header, a
 * right-hand column as wide as the content (up to 70% of the column; 85% on a phone), the bubble, its
 * reaction pills, then its meta as a small line under it. A pending bubble and its recorded copy both use
 * it, so the bubble does not move when one replaces the other.
 */
function OwnerColumn({ bubble, pills, meta, after }: { bubble: ReactNode; pills: ReactNode; meta: ReactNode; after?: ReactNode }) {
  return <div data-slot="owner-column" className="ml-auto flex w-fit min-w-0 max-w-[70%] flex-col items-end max-phone:max-w-[85%]">
    {/* No header on the owner's side: the sender is still said to a screen reader. */}
    <span className="sr-only">{i18n.t("chat:reaction.who.you")}</span>
    {/* The bubble and its pills share a box as wide as the bubble, so a pill stays on its lower edge
        however wide the meta line under it is. */}
    <div data-slot="owner-bubble" className="flex min-w-0 max-w-full flex-col items-end">
      {bubble}
      {pills}</div>
    <div data-slot="owner-meta" className="mt-1 flex min-h-4 items-center justify-end gap-2 tracking-[0.02em] text-[11px] text-muted-foreground [&>[data-slot=badge]]:-my-[3px]">{meta}</div>
    {after}</div>;
}

/** The owner's tapback line in their own conversation: on the right, with their bubbles. */
function OwnerTapback({ children }: { children: ReactNode }) {
  return <div data-slot="owner-column" className="flex justify-end">{children}</div>;
}

export interface RecordedMessageProps {
  message: HistoryMessage; parsed: ParsedMessage; quotedId?: string;
  /** The web request this message was sent as (its state badges the bubble). */
  request?: WebRequest;
  /** Shown reactions; compared by content, not identity. */
  reactions: readonly ShownReaction[];
  /** The message before it is a tapback (Tomo's silence after one is the expected answer). */
  afterTapback: boolean;
  /** Its turn reacted to a message (reactions.ts reactedReplies): a silence shows nothing. */
  reacted?: boolean;
  /** A tapback whose reaction shows as a pill on the message it reacted to (reactions.ts pilledTapbacks): no line of its own. */
  pilled: boolean;
  /** Its meta line shows the time / the channel outright (message-meta.ts metaShown); otherwise on hover or focus only. */
  showTime: boolean; showChannel: boolean;
  /** Highlighted: its quote was just clicked. */ flash: boolean;
  /** Its interrupted request's Dismiss is being confirmed. */ confirming: boolean;
  /** The owner conversation: the owner's bubbles carry a read receipt. */ receipts: boolean;
  agent: string; group: boolean; writable: boolean; live: boolean; sessionId: string; actions: RowActions;
}

/** A recorded message: a tapback line, "No reply", or a message with its header, actions and reactions. */
export const RecordedMessage = memo(function RecordedMessage(props: RecordedMessageProps) {
  const { message, parsed, quotedId, request, reactions, afterTapback, reacted, pilled, showTime, showChannel, flash, confirming, receipts, agent, group, writable, live, sessionId, actions } = props;
  // Memoized: subscribe, so a language switch re-renders the row.
  useTranslation();
  const { sent, reply, body, tapback } = parsed;
  const interrupted = request && awaitingOwner(request) ? request : undefined;
  const onQuote = quotedId ? () => actions.showMessage(quotedId) : undefined;
  const articleClass = (gap: string) => cn(`message ${message.role} group/message mx-auto ${gap} max-w-[740px] rounded-2xl outline-none`,
    flash && "flash-message");
  // Repeated meta (the same minute, the same channel as just before) is invisible until a hover or focus.
  // A touch screen has no hover: a tap on the message focuses it (tabIndex -1: not a Tab stop), which shows it.
  // It keeps its room (nothing in the row changes size when the page above loads), and a quiet time goes
  // after a shown channel, so no gap opens between the name and the channel.
  const quiet = "opacity-0 transition-opacity group-hover/message:opacity-100 group-focus-within/message:opacity-100";
  const time = <time key="time" dateTime={new Date(message.timestamp).toISOString()} title={messageDateTime(message.timestamp)} data-quiet={showTime ? undefined : ""}
    className={cn("tabular-nums", !showTime && quiet)}>{messageTime(message.timestamp)}</time>;
  const channel = <span key="channel" data-quiet={showChannel ? undefined : ""} className={cn(!showChannel && quiet)}>{channelLabel(message.channel)}</span>;
  const when = <>{!showTime && showChannel ? [channel, time] : [time, channel]}</>;
  const interruptedActions = <InterruptedActions request={interrupted} agent={agent} writable={writable} confirming={confirming} actions={actions} />;
  // Said once: the pill on the message already shows it (unless its request waits on the owner's Resend / Dismiss).
  if (rowHidden(message.role, parsed, afterTapback, pilled, !!interrupted, reacted)) return null;
  if (tapback) {
    const line = <TapbackLine who={group ? i18n.t("chat:reaction.who.participant") : i18n.t("chat:reaction.who.you")} reaction={tapback.reaction} quote={tapback.reply?.excerpt}
      meta={<span className="flex shrink-0 items-baseline gap-3 text-[11px] tracking-[0.02em]">{when}</span>} onQuote={onQuote} />;
    return <article id={`msg-${message.id}`} tabIndex={-1} className={articleClass("mb-5")}>
      {message.role === "user" && !group ? <OwnerTapback>{line}</OwnerTapback> : line}
      {interruptedActions}</article>;
  }
  const silent = message.role === "assistant" && body.trim() === "NO_REPLY";
  const user = message.role === "user";
  const mine = reactions.find((r) => r.from !== "agent")?.reaction.kind;
  const actionable = !silent && message.role !== "tool_summary";
  // The request alone decides the badge and receipt (helpers take the request list).
  const own = request ? [request] : [];
  const badge = user ? historyBadge(message.requestId, own) : undefined;
  // The owner's own message in their conversation sits on the right; a group's participants (the owner
  // among them, but not told apart) stay on the left under their header.
  // Its meta line is right-aligned, so a quiet part goes first (to the left), keeping what shows flush right.
  const ownerSide = user && !group;
  const content = <div className={cn("markdown", user && (ownerSide ? ownerBubble : userBubble), message.role === "assistant" && "reading")}>
    {silent
      // A turn that ended without a reply (silent by choice, or stopped): said plainly, not as the agent's words.
      ? <p className="m-0 font-sans text-[12.5px] text-muted-foreground">{i18n.t("chat:message.noReply")}</p>
      : <MessageBody body={body} reply={reply} sessionId={sessionId} onQuote={onQuote} sent={user ? sentPictures(message.requestId) : undefined} thinking={message.role === "assistant" ? "joined" : undefined} />}</div>;
  const badges = <>
    {/* A message Tomo sent on its own needs no label (it reads like any other); one relayed from another conversation says where from. */}
    {sent?.kind === "summoned" && <Badge variant="outline" className={metaBadge} title={sendMarkerLabel(sent)}><span className="truncate">{sendMarkerLabel(sent)}</span></Badge>}
    {badge && <Badge variant="outline" className={metaBadge}>{badge}</Badge>}</>;
  const messageActions = actionable && <MessageActions aria-label={i18n.t("chat:message.actions")} className={ownerSide ? "-my-1.5" : "-my-1.5 ml-auto self-center"}>
    {writable && live && <>
      <ReplyAction onReply={() => actions.startReply(message)} />
      <ReactAction current={mine} onReact={(kind) => actions.react(quoteFor(message), kind)} /></>}
    <CopyAction text={messageText(message.role, message.content)} /></MessageActions>;
  const bubble = user && <OwnBubble receipts={receipts} receipt={readReceipt(message.requestId, own)} agent={agent} className={ownerSide ? "max-w-full" : undefined}>{content}</OwnBubble>;
  if (ownerSide) return <article id={`msg-${message.id}`} tabIndex={-1} className={articleClass("mb-4")}>
    <OwnerColumn bubble={bubble} pills={<ReactionPills reactions={reactions} agent={agent} className="relative z-[1] -mt-2.5 ml-3 max-w-[calc(100%-0.75rem)] self-start" />}
      meta={<>{messageActions}{badges}{!showChannel ? [channel, time] : [time, channel]}</>} after={interruptedActions} /></article>;
  return <article id={`msg-${message.id}`} tabIndex={-1} className={articleClass("mb-7")}>
    <div className="mb-2 flex items-baseline gap-3 tracking-[0.02em] text-[11px] text-muted-foreground"><span className="min-w-0 truncate font-sans text-[13px] font-semibold text-foreground">{message.role === "assistant" ? agent : user ? i18n.t("chat:message.participant") : i18n.t("chat:message.system")}</span>{when}
      {badges}
      {messageActions}</div>
    {user ? bubble : content}
    <ReactionPills reactions={reactions} agent={agent} className={user ? "relative z-[1] -mt-2.5 ml-3" : "mt-1"} />
    {user && interruptedActions}</article>;
}, (before, after) => {
  for (const key of Object.keys(after) as Array<keyof RecordedMessageProps>) {
    if (key === "reactions") { if (!sameReactions(before.reactions, after.reactions)) return false; }
    else if (before[key] !== after[key]) return false;
  }
  return true;
});

function sameReactions(a: readonly ShownReaction[], b: readonly ShownReaction[]): boolean {
  return a === b || (a.length === b.length && a.every((r, i) => r.from === b[i].from && r.pending === b[i].pending && r.reaction.emoji === b[i].reaction.emoji && r.reaction.kind === b[i].reaction.kind && r.at === b[i].at && r.channel === b[i].channel));
}

/** Previews this tab kept of what it sent with a request (its pending bubble shows them until the transcript has the message). */
export interface SentAttachments { images?: string[]; files?: Array<{ name: string; size: number }> }

/** A message this tab sent that the transcript does not show yet: a tapback line, or a bubble with its attachments. */
export const PendingMessage = memo(function PendingMessage({ request, sent, reactions, receipts, confirming, agent, writable, sessionId, actions }: {
  request: WebRequest; sent?: SentAttachments; reactions: readonly ShownReaction[]; receipts: boolean; confirming: boolean;
  agent: string; writable: boolean; sessionId: string; actions: RowActions;
}) {
  useTranslation("chat");
  const hide = useHiddenLinks(request.text ?? "");
  const interruptedActions = <InterruptedActions request={awaitingOwner(request) ? request : undefined} agent={agent} writable={writable} confirming={confirming} actions={actions} />;
  const quote = request.reply?.text.replace(/\s+/g, " ").trim() || null;
  if (request.reply?.reaction) return <article className="message user tapback mx-auto mb-5 max-w-[740px]" data-request-id={request.requestId}>
    <OwnerTapback><TapbackLine who={i18n.t("chat:reaction.who.you")} reaction={reactionKind(request.reply.reaction)} quote={quote}
      meta={<Badge variant="outline" className={cn(metaBadge, "shrink-0")}>{pendingLabel(request)}</Badge>} /></OwnerTapback>
    {interruptedActions}</article>;
  const files = sent?.files ?? (request.files ?? []).map((file): { name: string; size?: number } => ({ name: file.name, size: file.size }));
  const sizes = sentPictures(request.requestId);
  // Laid out as the recorded message will be (MessageBody in the bubble: the quote, the pictures, the
  // files, then the text), so nothing moves when the transcript takes over.
  const media = <>
    {/* Another tab's send (or a reload): the images by where they were filed. */}
    {!sent?.images && request.images?.length ? <MessageBody sessionId={sessionId}
      body={`[Sent ${request.images.length === 1 ? "an image" : `${request.images.length} images`}, saved to: ${request.images.join(", ")}]`} /> : null}
    {sent?.images && <div className="my-1.5 flex flex-wrap gap-2">{sent.images.map((src, i) =>
      <span key={i} className="max-w-full overflow-hidden rounded-xl border bg-muted/40"><img src={src} alt={i18n.t("chat:image.alt")} width={sizes?.[i]?.width} height={sizes?.[i]?.height} className="block max-h-[280px] max-w-[min(280px,100%)] object-contain" /></span>)}</div>}
    {files.length > 0 && <div className="my-1.5 flex flex-wrap gap-2">
      {files.map((file, i) => <FileCard key={i} name={file.name} size={file.size === undefined ? undefined : formatSize(file.size)} />)}</div>}
  </>;
  const hasMedia = !!(sent?.images?.length || request.images?.length || files.length);
  // This tab's sends are the owner's, in their own conversation (groups are read-only): on the right.
  return <article className="message user mx-auto mb-4 max-w-[740px]" data-request-id={request.requestId}>
    <OwnerColumn bubble={<OwnBubble receipts={receipts} receipt={readReceipt(request.requestId, [request])} agent={agent} className="max-w-full">{request.text || hasMedia ? <div className={cn("markdown", ownerBubble)}>
      {request.reply && <ReplyQuote reply={{ verb: "replying", excerpt: quote, truncated: false }} />}
      {media}
      {request.text && <><Text breaks hide={hide}>{request.text}</Text><LinkCards text={request.text} /></>}</div> : null}</OwnBubble>}
      pills={<ReactionPills reactions={reactions} agent={agent} className="relative z-[1] -mt-2.5 ml-3 max-w-[calc(100%-0.75rem)] self-start" />}
      meta={<><Badge variant="outline" className={metaBadge}>{pendingLabel(request)}</Badge><span>{channelLabel("web")}</span></>}
      after={interruptedActions} /></article>;
});

/** A block of the reply streaming in, until the transcript records the turn. */
export const LiveReply = memo(function LiveReply({ block, enter, continued = false, agent, sessionId }: {
  block: WebSnapshot["blocks"][number]; /** Rises in: it came while the page was open (not with a reload mid-reply). */ enter: boolean;
  /** A later block of the same reply: no header of its own and no gap above, as the recorded message joins them. */ continued?: boolean;
  agent: string; sessionId: string;
}) {
  const { t } = useTranslation("chat");
  return <article className={cn("message assistant mx-auto mb-7 max-w-[740px]", continued && "-mt-7", enter && "motion-enter")}>
    {!continued && <div className="mb-2 flex items-baseline gap-3 tracking-[0.02em] text-[11px] text-muted-foreground"><span className="min-w-0 truncate font-sans text-[13px] font-semibold text-foreground">{agent}</span><span>{t("message.inProgress")}</span></div>}
    <div className="markdown reading"><MessageBody body={[block.text, ...(block.images ?? []).map((id) => `MEDIA:web:${id}`),
      ...(block.files ?? []).map((file) => `MEDIA:web:file:${file.id}:${file.size}:${file.name}`)].filter(Boolean).join("\n")} sessionId={sessionId} thinking="block" /></div></article>;
});

/**
 * Under the last message while a turn has shown nothing yet: three dots,
 * where the reply will start. They sit IN the gap a message leaves under
 * itself (-24 + 20 + 4 px under a message's 28; -20 + 20 under a tapback
 * line's 20: no height of their own), so the transcript is exactly as tall
 * with them as without and nothing moves when they come or go. For the eye
 * only: the composer's status line is what says "working" to a screen reader.
 */
export function ThinkingDots({ afterTapback = false }: { afterTapback?: boolean }) {
  return <div aria-hidden="true" data-slot="thinking-dots" className={cn("motion-wait mx-auto max-w-[740px]", afterTapback ? "-mt-5 mb-0" : "-mt-6 mb-1")}><div className="thinking-dots"><i /><i /><i /></div></div>;
}

/**
 * A conversation while its first page loads: the outline of an exchange,
 * pulsing. It holds back a moment (`motion-wait`), so a history that loads
 * at once shows no placeholder at all.
 */
export function HistorySkeleton({ label }: { label: string }) {
  const bar = "h-3 rounded-full bg-foreground/[0.07]";
  const lines = (widths: string[]) => <div className="mb-8"><div className={cn(bar, "mb-4 w-14")} />
    {widths.map((width, i) => <div key={i} className={cn(bar, "mb-3", width)} />)}</div>;
  return <div role="status" data-slot="history-skeleton" className="motion-wait mx-auto w-full max-w-[740px] pt-1">
    <span className="sr-only">{label}</span>
    <div aria-hidden="true" className="animate-pulse">
      {lines(["w-[92%]", "w-[84%]", "w-[58%]"])}
      <div className="mb-8"><div className="ml-auto h-12 w-[46%] rounded-2xl rounded-br-md bg-foreground/[0.07]" /></div>
      {lines(["w-[88%]", "w-[66%]"])}
    </div></div>;
}
