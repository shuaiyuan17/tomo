import { memo, type ReactNode } from "react";
import type { HistoryMessage, WebDecision, WebReaction, WebRequest } from "../../src/web/protocol.js";
import { CopyAction, MessageActions, ReactAction, ReactionPills, ReplyAction, TapbackLine } from "@/components/ai/message-actions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { askOf } from "./ask.js";
import type { LiveBlock, ReplyPart, ToolBlock } from "./inline-tools.js";
import { isLeft, projectLeft } from "./left-by.js";
import { Letter } from "./letter.js";
import { MessageBody } from "./message-body.js";
import { HoldableMessage } from "./message-menu.js";
import { channelLabel, messageDateTime, messageTime } from "./message-meta.js";
import { awaitingOwner, historyBadge, pendingLabel, readReceipt } from "./pending.js";
import { parseTapback, quoteFor, reactionKind, type ShownReaction } from "./reactions.js";
import { ReadReceiptMark } from "./read-receipt.js";
import { Question, type ChooseOption } from "./question.js";
import { TurnBlock } from "./tool-calls.js";
import { sentPictures } from "./sent-pictures.js";
import { findQuoted, messageText, parseReply, type ReplyContext } from "./reply.js";
import { parseSendMarker, sendMarkerLabel, type SendMarker } from "./send-marker.js";
import { UserMessage } from "./user-message.js";
import { i18n, useTranslation } from "./i18n/index.js";

/** The chat's rows. A recorded message is memoized on its own props, so a streamed block re-renders only the rows it touches. */

/** What the rows can ask of the page. One stable object: rows never re-render because a handler changed. */
export interface RowActions {
  startReply(message: { id: string; role: string; content: string }): void;
  react(quote: string, reaction: WebReaction): void;
  resend(request: WebRequest): void;
  dismiss(requestId: string): void;
  /** Asks to confirm a dismiss (null: back to the plain buttons). */
  confirmDismiss(requestId: string | null): void;
  showMessage(id: string): void;
  choose: ChooseOption;
}

export interface ParsedMessage { sent?: SendMarker; reply?: ReplyContext; body: string; tapback?: ReturnType<typeof parseTapback> }
const parsedCache = new WeakMap<HistoryMessage, ParsedMessage>();
function parseMessage(message: HistoryMessage): ParsedMessage {
  let parsed = parsedCache.get(message);
  if (!parsed) {
    // A summoned group's line: its words, without the head naming group and sender (shown apart).
    // The owner's pick of an option: what they chose, not the line Tomo reads about it.
    const words = message.picked?.labels.join(", ") ?? message.group?.text ?? message.content;
    const { sent, body: content } = parseSendMarker(message.role, words);
    const { reply, body } = parseReply(content);
    const tapback = message.role === "user" ? parseTapback(words) : undefined;
    parsed = { sent, reply, body, tapback };
    parsedCache.set(message, parsed);
  }
  return parsed;
}

/** Cached per message object, which the history keeps while it is unchanged. */
export function parseHistory(messages: readonly HistoryMessage[]): Array<{ message: HistoryMessage; parsed: ParsedMessage; quotedId?: string }> {
  return messages.map((message, index) => {
    const parsed = parseMessage(message);
    const target = parsed.tapback ? parsed.tapback.reply : parsed.reply;
    return { message, parsed, quotedId: target && findQuoted(messages, index, target)?.id };
  });
}

/** A pilled tapback (unless awaiting Resend / Dismiss), a pick its question shows, or `NO_REPLY`. A failed turn records its error text, so it still shows. */
export function rowHidden(role: HistoryMessage["role"], parsed: ParsedMessage, pilled: boolean, interrupted: boolean): boolean {
  if (role === "user" && pilled) return !interrupted;
  return role === "assistant" && parsed.body.trim() === "NO_REPLY";
}

/** A day opens with its name, as a title. Smaller on a phone, where it takes no more height than a line of a reply. */
export const DayDivider = memo(function DayDivider({ label }: { label: string }) {
  return <div role="separator" data-slot="day-divider" aria-label={label} className="mx-auto mt-10 mb-5 max-w-[740px] font-day text-heading text-foreground max-phone:mt-7 max-phone:mb-3 max-phone:text-heading">
    <span aria-hidden="true">{label}</span></div>;
});

/** Cut short rather than widen the row: a summoned message's names a whole session key. */
const metaBadge = "min-w-0 shrink self-center";
/** Over the agent's words: what has no bubble and stands on the left is the agent's, so its name is only for a screen reader. Live and recorded alike. */
const AGENT_HEADER = "mb-1";

function InterruptedActions({ request, agent, writable, confirming, actions }: { request?: WebRequest; agent: string; writable: boolean; confirming: boolean; actions: RowActions }) {
  if (!request) return null;
  return <div className="mt-2 flex flex-wrap items-center gap-2 text-meta text-muted-foreground">
    <span className="min-w-0 wrap-anywhere">{i18n.t("chat:interrupted.note", { agent })}</span>
    <Button variant="outline" size="xs" onClick={() => actions.resend(request)} disabled={!writable}>{i18n.t("chat:interrupted.resend")}</Button>
    {confirming
      ? <><Button variant="outline" size="xs" onClick={() => actions.dismiss(request.requestId)}>{i18n.t("chat:interrupted.dismissConfirm")}</Button>
        <Button variant="ghost" size="xs" onClick={() => actions.confirmDismiss(null)}>{i18n.t("chat:interrupted.keep")}</Button></>
      : <Button variant="ghost" size="xs" onClick={() => actions.confirmDismiss(request.requestId)}>{i18n.t("chat:interrupted.dismiss")}</Button>}
  </div>;
}

/** The message's last piece (its words, or what it carries when it has none), its reactions on that piece's lower edge. */
function LastPiece({ piece, reactions, agent, side }: { piece: ReactNode; reactions: readonly ShownReaction[]; agent: string; side: "left" | "right" }) {
  return <div data-slot="owner-bubble" className={cn("flex min-w-0 max-w-full flex-col", side === "right" ? "items-end" : "items-start")}>
    <div className="own-bubble relative flex w-fit min-w-0 max-w-full flex-col">{piece}</div>
    {/* As wide as the piece, so a pill stays on its lower edge however wide the meta line is. */}
    <ReactionPills reactions={reactions} agent={agent} className="relative z-[1] -mt-2.5 ml-3 max-w-[calc(100%-0.75rem)] self-start" /></div>;
}

/** Pending and recorded copies both use it, so the bubble does not move when one replaces the other. */
function OwnerColumn({ above, bubble, meta, after }: { above: ReactNode; bubble: ReactNode; meta: ReactNode; after?: ReactNode }) {
  return <div data-slot="owner-column" className="ml-auto flex w-fit min-w-0 max-w-[70%] flex-col items-end max-phone:max-w-[85%]">
    {/* No header on the owner's side: the sender is still said to a screen reader. */}
    <span className="sr-only">{i18n.t("chat:reaction.who.you")}</span>
    {above}
    {bubble}
    <div data-slot="owner-meta" className="mt-1 flex min-h-4 items-center justify-end gap-2 text-micro text-muted-foreground [&>[data-slot=badge]]:-my-[3px]">{meta}</div>
    {after}</div>;
}

function OwnerTapback({ children }: { children: ReactNode }) {
  return <div data-slot="owner-column" className="flex justify-end">{children}</div>;
}

/** The reader's own open and closed steps, by block key. */
export interface StepChoices { choices: Readonly<Record<string, boolean>>; onChoice: (key: string, open: boolean) => void }

/** A turn's step rows (calls, its todo list, its sources) sit close together; the last one keeps the gap before what follows. */
export function Step({ block, running, enter = false, choices, onChoice }: StepChoices & { block: ToolBlock; running: boolean; enter?: boolean }) {
  return <div data-slot="turn-block" className={cn("mx-auto mb-4 max-w-[740px] has-[+[data-slot=turn-block]]:mb-0.5", enter && "motion-enter")}>
    <TurnBlock block={block} running={running} choices={choices} onChoice={onChoice} /></div>;
}

export interface RecordedMessageProps {
  message: HistoryMessage; parsed: ParsedMessage; quotedId?: string;
  /** Its words and the steps between them, when it has any (inline-tools.ts). */ parts?: ReplyPart[]; steps?: StepChoices;
  request?: WebRequest;
  /** Shown reactions; compared by content, not identity. */
  reactions: readonly ShownReaction[];
  /** reactions.ts reactionState's `pilled`, or a pick its question shows: no line of its own. */
  pilled: boolean;
  /** The question it puts to the owner, as it stands now. */
  decision?: WebDecision;
  /** message-meta.ts metaShown; otherwise on hover or focus only. */
  showTime: boolean; showChannel: boolean;
  /** Highlighted: its quote was just clicked. */ flash: boolean;
  /** Its interrupted request's Dismiss is being confirmed. */ confirming: boolean;
  /** The owner conversation: the owner's bubbles carry a read receipt. */ receipts: boolean;
  agent: string; group: boolean; writable: boolean; live: boolean; sessionId: string; actions: RowActions;
}

export const RecordedMessage = memo(function RecordedMessage(props: RecordedMessageProps) {
  const { message, parsed, parts, steps, quotedId, request, reactions, pilled, decision, showTime, showChannel, flash, confirming, receipts, agent, group, writable, live, sessionId, actions } = props;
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
  const quiet = "fade-0 transition-[--fade] group-hover/message:fade-100 group-focus-within/message:fade-100";
  const time = <time key="time" dateTime={new Date(message.timestamp).toISOString()} title={messageDateTime(message.timestamp)} data-quiet={showTime ? undefined : ""}
    className={cn("tabular-nums", !showTime && quiet)}>{messageTime(message.timestamp)}</time>;
  const channel = <span key="channel" data-quiet={showChannel ? undefined : ""} className={cn(!showChannel && quiet)}>{channelLabel(message.channel)}</span>;
  const when = <>{!showTime && showChannel ? [channel, time] : [time, channel]}</>;
  const interruptedActions = <InterruptedActions request={interrupted} agent={agent} writable={writable} confirming={confirming} actions={actions} />;
  // A tapback its pill says, or a silence (rowHidden).
  if (rowHidden(message.role, parsed, pilled, !!interrupted)) return null;
  if (isLeft(message)) return <article id={`msg-${message.id}`} tabIndex={-1} className={articleClass("mb-7")}>
    <Letter from={projectLeft(message) ?? "main"} to="here" text={message.content} at={message.timestamp} /></article>;
  // Said in a group summoned into this conversation: the owner's own words there stay on the owner's
  // side, anyone else's (another agent's too) are theirs; both say which group.
  const groupLine = message.role === "user" && !group ? message.group : undefined;
  const fromOther = !!groupLine && !groupLine.owner;
  const groupBadge = groupLine && <Badge variant="soft" className={metaBadge} title={groupWhere(groupLine)}><span className="truncate">{groupWhere(groupLine)}</span></Badge>;
  if (tapback) {
    const line = <TapbackLine who={group ? i18n.t("chat:reaction.who.participant") : fromOther ? groupLine.sender : i18n.t("chat:reaction.who.you")} reaction={tapback.reaction} quote={tapback.reply?.excerpt}
      meta={<span className="flex shrink-0 items-baseline gap-3 text-micro">{when}{groupBadge}</span>} onQuote={onQuote} />;
    return <article id={`msg-${message.id}`} tabIndex={-1} className={articleClass("mb-5")}>
      {message.role === "user" && !group && !fromOther ? <OwnerTapback>{line}</OwnerTapback> : line}
      {interruptedActions}</article>;
  }
  const user = message.role === "user";
  const ofAgent = message.role === "assistant";
  const mine = reactions.find((r) => r.from !== "agent")?.reaction.kind;
  const actionable = message.role !== "tool_summary";
  // The request alone decides the badge and receipt (helpers take the request list).
  const own = request ? [request] : [];
  const badge = user ? historyBadge(message.requestId, own) : undefined;
  // The owner's own message in their conversation sits on the right; a group's participants (the owner
  // among them, but not told apart) stay on the left under their header, as does someone else's line
  // from a summoned group.
  // Its meta line is right-aligned, so a quiet part goes first (to the left), keeping what shows flush right.
  const ownerSide = user && !group && !fromOther;
  const badges = <>
    {/* A message Tomo sent on its own needs no label (it reads like any other); one relayed from another conversation says where from. */}
    {sent?.kind === "summoned" && <Badge variant="soft" className={metaBadge} title={sendMarkerLabel(sent)}><span className="truncate">{sendMarkerLabel(sent)}</span></Badge>}
    {groupBadge}
    {badge && <Badge variant="soft" className={metaBadge}>{badge}</Badge>}</>;
  const text = messageText(message.role, message.picked ? body : groupLine?.text ?? message.content);
  const canAnswer = actionable && writable && live;
  const startReply = () => actions.startReply(message), react = (kind: WebReaction) => actions.react(quoteFor(message), kind);
  const offer = { text: actionable ? text : "", current: mine, ...(canAnswer ? { reply: startReply, react } : {}) };
  const messageActions = actionable && <MessageActions aria-label={i18n.t("chat:message.actions")} className={ownerSide ? "-my-1.5" : "-my-1.5 ml-auto self-center"}>
    {canAnswer && <><ReplyAction onReply={startReply} /><ReactAction current={mine} onReact={react} /></>}
    <CopyAction text={text} /></MessageActions>;
  const userProps = { body, reply, sessionId, onQuote, sent: sentPictures(message.requestId), sizes: message.pictureSizes };
  if (ownerSide) return <HoldableMessage offer={offer} id={`msg-${message.id}`} className={articleClass("mb-4")}>
    <UserMessage side="right" {...userProps}>{(above, last) => <OwnerColumn above={above} bubble={<LastPiece piece={last} reactions={reactions} agent={agent} side="right" />}
      meta={<>{messageActions}{badges}{receipts && <ReadReceiptMark receipt={readReceipt(message.requestId, own)} agent={agent} resting={showTime || showChannel} />}{!showChannel ? [channel, time] : [time, channel]}</>} after={interruptedActions} />}</UserMessage></HoldableMessage>;
  return <HoldableMessage offer={offer} id={`msg-${message.id}`} className={articleClass("mb-7")}>
    <div className={cn("relative flex items-baseline gap-3 text-micro text-muted-foreground", ofAgent ? AGENT_HEADER : "mb-2")}>
      <span className={ofAgent ? "sr-only" : cn("min-w-0 truncate font-sans text-ui font-semibold text-foreground", fromOther && "max-w-[50%] shrink-0")}>{message.role === "assistant" ? agent : fromOther ? groupLine.sender : user ? i18n.t("chat:message.participant") : i18n.t("chat:message.system")}</span>{when}
      {badges}
      {messageActions}</div>
    {user ? <UserMessage side="left" {...userProps}>{(above, last) => <div className="flex max-w-[85%] flex-col items-start">{above}<LastPiece piece={last} reactions={reactions} agent={agent} side="left" /></div>}</UserMessage>
      : decision ? <><Question decision={decision} onChoose={actions.choose} />
        <ReactionPills reactions={reactions} agent={agent} className="mt-1" /></>
      : parts && steps ? <>{parts.map((part, i) => part.kind === "words"
          // The gap a reply still being written leaves under its words (LiveReply), so nothing moves as it is recorded.
          ? <div key={part.key} className={cn("markdown reading", i < parts.length - 1 && "mb-7")}><MessageBody body={part.text} sessionId={sessionId} thinking="joined" /></div>
          : <Step key={part.key} block={part} running={false} {...steps} />)}
        <ReactionPills reactions={reactions} agent={agent} className="mt-1" /></>
      : <><div className={cn("markdown", message.role === "assistant" && "reading")}><MessageBody body={body} reply={reply} sessionId={sessionId} onQuote={onQuote} thinking={message.role === "assistant" ? "joined" : undefined} /></div>
        <ReactionPills reactions={reactions} agent={agent} className="mt-1" /></>}
    {user && interruptedActions}</HoldableMessage>;
}, (before, after) => {
  for (const key of Object.keys(after) as Array<keyof RecordedMessageProps>) {
    if (key === "reactions") { if (!sameReactions(before.reactions, after.reactions)) return false; }
    else if (before[key] !== after[key]) return false;
  }
  return true;
});

function groupWhere(line: NonNullable<HistoryMessage["group"]>): string {
  return line.title ? i18n.t("chat:message.inGroup", { title: line.title }) : i18n.t("chat:message.inAGroup");
}

function sameReactions(a: readonly ShownReaction[], b: readonly ShownReaction[]): boolean {
  return a === b || (a.length === b.length && a.every((r, i) => {
    const s = b[i];
    return s !== undefined && r.from === s.from && r.pending === s.pending && r.reaction.emoji === s.reaction.emoji && r.reaction.kind === s.reaction.kind && r.at === s.at && r.channel === s.channel;
  }));
}

/** Previews this tab kept of what it sent with a request (its pending bubble shows them until the transcript has the message). */
export interface SentAttachments { images?: string[]; files?: Array<{ name: string; size: number }> }

/** A message this tab sent that the transcript does not show yet: a tapback line, or a bubble with its attachments. */
export const PendingMessage = memo(function PendingMessage({ request, sent, reactions, receipts, confirming, agent, writable, sessionId, actions }: {
  request: WebRequest; sent?: SentAttachments; reactions: readonly ShownReaction[]; receipts: boolean; confirming: boolean;
  agent: string; writable: boolean; sessionId: string; actions: RowActions;
}) {
  useTranslation("chat");
  const interruptedActions = <InterruptedActions request={awaitingOwner(request) ? request : undefined} agent={agent} writable={writable} confirming={confirming} actions={actions} />;
  const quote = request.reply?.text.replace(/\s+/g, " ").trim() || null;
  if (request.reply?.reaction) return <article className="message user tapback mx-auto mb-5 max-w-[740px]" data-request-id={request.requestId}>
    <OwnerTapback><TapbackLine who={i18n.t("chat:reaction.who.you")} reaction={reactionKind(request.reply.reaction)} quote={quote}
      meta={<Badge variant="soft" className={cn(metaBadge, "shrink-0")}>{pendingLabel(request)}</Badge>} /></OwnerTapback>
    {interruptedActions}</article>;
  const files = sent?.files ?? (request.files ?? []).map((file): { name: string; size?: number } => ({ name: file.name, size: file.size }));
  // Another tab's send (or a reload): the images by where they were filed.
  const filed = sent?.images ? [] : request.images ?? [];
  // This tab's sends are the owner's, in their own conversation (groups are read-only): on the right, laid
  // out as the recorded message will be, so nothing moves when the transcript takes over.
  return <article className="message user group/message mx-auto mb-4 max-w-[740px]" data-request-id={request.requestId}>
    <UserMessage side="right" body={`${filed.length ? `[Sent ${filed.length === 1 ? "an image" : `${filed.length} images`}, saved to: ${filed.join(", ")}]\n` : ""}${request.text ?? ""}`} sessionId={sessionId} sent={sentPictures(request.requestId)}
      reply={request.reply && { verb: "replying", excerpt: quote, truncated: false }}
      local={{ images: sent?.images, files, ask: askOf(request) }}>
      {(above, last) => <OwnerColumn above={above} bubble={last && <LastPiece piece={last} reactions={reactions} agent={agent} side="right" />}
        meta={<><ReadReceiptMark receipt={receipts ? readReceipt(request.requestId, [request]) : undefined} agent={agent} resting /><Badge variant="soft" className={metaBadge}>{pendingLabel(request)}</Badge><span>{channelLabel("web")}</span></>}
        after={interruptedActions} />}</UserMessage></article>;
});

/** A block of the reply streaming in, until the transcript records the turn. */
export const LiveReply = memo(function LiveReply({ block, enter, continued = false, afterStep = false, agent, sessionId }: {
  block: LiveBlock; /** Rises in: it came while the page was open (not with a reload mid-reply). */ enter: boolean;
  /** A later block of the same reply: no header of its own and no gap above, as the recorded message joins them. */ continued?: boolean;
  /** Continued after a step, which leaves its own gap. */ afterStep?: boolean;
  agent: string; sessionId: string;
}) {
  const { t } = useTranslation("chat");
  return <article className={cn("message assistant mx-auto mb-7 max-w-[740px]", continued && !afterStep && "-mt-7", enter && "motion-enter")}>
    {!continued && <div className={cn("relative flex items-baseline gap-3 text-micro text-muted-foreground", AGENT_HEADER)}><span className="sr-only">{agent}</span><span>{t("message.inProgress")}</span></div>}
    <div className="markdown reading"><MessageBody body={[block.text, ...(block.images ?? []).map((id) => `MEDIA:web:${id}`),
      ...(block.files ?? []).map((file) => `MEDIA:web:file:${file.id}:${file.size}:${file.name}`)].filter(Boolean).join("\n")} sessionId={sessionId} thinking="block" /></div></article>;
});

/**
 * Under the last message while a turn has shown nothing yet: three dots,
 * where the reply will start. They sit in the gap a message leaves under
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
  const bar = "h-3 rounded-full bg-fill";
  const lines = (widths: string[]) => <div className="mb-8">
    {widths.map((width, i) => <div key={i} className={cn(bar, "mb-3", width)} />)}</div>;
  return <div role="status" data-slot="history-skeleton" className="motion-wait mx-auto w-full max-w-[740px] pt-1">
    <span className="sr-only">{label}</span>
    <div aria-hidden="true" className="animate-pulse">
      {lines(["w-[92%]", "w-[84%]", "w-[58%]"])}
      <div className="mb-8"><div className="ml-auto h-12 w-[46%] rounded-2xl rounded-br-md bg-fill" /></div>
      {lines(["w-[88%]", "w-[66%]"])}
    </div></div>;
}
