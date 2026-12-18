import { createContext, memo, useCallback, useContext, useEffect, useImperativeHandle, useMemo, useRef, type CSSProperties, type ReactNode, type Ref, type RefObject } from "react";
import { cn } from "@/lib/utils";
import { ArrowDown } from "lucide-react";
import {
  MessageScroller, MessageScrollerContent, MessageScrollerItem, MessageScrollerProvider, MessageScrollerViewport,
  useMessageScroller, useMessageScrollerScrollable, useMessageScrollerVisibility,
} from "@/components/ui/message-scroller";
import { openingAnchors, type ChatRow as Row } from "./chat-rows.js";
import { jumpLabel, jumpVisible, unseenKeys } from "./inline-tools.js";
import { useChatGlide } from "./chat-glide.js";
import { useMountedFor } from "./motion.js";
import { endOf, useRubberBand } from "./rubber-band.js";
import { i18n, useTranslation } from "./i18n/index.js";

/**
 * The main chat's scroll behaviour: shadcn's Message Scroller (follow the
 * live edge only while the reader is there, keep the reader's place when
 * history is prepended or a row changes size, reopen at the last turn), plus
 * what Tomo adds on its hooks: the "N new messages" pill and a quoted-message
 * jump.
 *
 * A new turn is not anchored near the top: the scroller would hold a spacer
 * of nearly a screen under it for the reply, mostly empty while the reply is
 * short or not there yet. Only the rows the conversation opened with may be
 * scroll anchors (that is all "last-anchor" needs); after that a message goes
 * in at the end and, while the reader is there, the view follows the end, so
 * a sent message (and its picture, once loaded) is just fully shown, then the
 * reply as it grows.
 *
 * How the rows travel when something changes (a glide, after a layout done at
 * once) is chat-glide.ts.
 *
 * Mount one per conversation (key it): the opening position is applied once.
 */
export interface ChatScrollerHandle {
  /** Brings a row (`rowId`) into view, centred; false when it is not mounted. */
  scrollToRow(id: string): boolean;
  /** A message this tab is sending: never "new" to this reader, and it takes the reader to the end, to follow its turn. */
  claim(key: string): void;
}

const NONE: ReadonlySet<string> = new Set();
/** The rows that may be scroll anchors: those the conversation opened with. */
const Anchors = createContext<ReadonlySet<string>>(NONE);
/** Keys that scroll a viewport down. */
const DOWN_KEYS: ReadonlySet<string> = new Set(["End", "PageDown", "ArrowDown", " "]);
/** What ends a press, wherever the pointer is by then. */
const RELEASE = ["pointerup", "pointercancel", "blur"] as const;
const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * `keys`: the conversation's messages in order (messageKey / pendingKey /
 * blockKey), so a streamed reply and its recorded copy count once.
 * `top`: what sits above the transcript (Load earlier, notes); not rows.
 */
export function ChatScroller(props: { keys: readonly string[]; lastRowId?: string; busy: boolean; top: ReactNode; handle: Ref<ChatScrollerHandle>; children: ReactNode;
  /** The history's part in the page's entrance (intro.ts): the rows, what is above them (the empty conversation's welcome) and its edges, as one. */ intro?: { className?: string; style?: CSSProperties } }) {
  return <MessageScrollerProvider autoScroll defaultScrollPosition="last-anchor"><Frame {...props} /></MessageScrollerProvider>;
}

function Frame({ keys, lastRowId, busy, top, handle, children, intro }: Parameters<typeof ChatScroller>[0]) {
  useTranslation("chat");
  const { scrollToEnd, scrollToMessage } = useMessageScroller();
  const viewport = useRef<HTMLDivElement>(null), stage = useRef<HTMLDivElement>(null);
  useRubberBand(viewport);
  useChatGlide(viewport, stage);
  // What was there when the reader was last at the end; only what came after it counts.
  const baseline = useRef<Set<string> | null>(null);
  if (!baseline.current) baseline.current = new Set(keys);
  const claimed = useRef(new Set<string>());
  const opening = useRef<ReadonlySet<string> | null>(null);
  if (!opening.current && keys.length) opening.current = openingAnchors(keys, claimed.current);
  useImperativeHandle(handle, () => ({
    scrollToRow: (id) => scrollToMessage(id, { align: "center", behavior: reducedMotion() ? "auto" : "smooth" }),
    claim: (key) => { baseline.current?.add(key); claimed.current.add(key); scrollToEnd({ behavior: "auto" }); },
  }), [scrollToMessage, scrollToEnd]);
  const jump = useCallback(() => {
    scrollToEnd({ behavior: reducedMotion() ? "auto" : "smooth" });
    // The pill goes away under the pointer; keyboard focus stays in the conversation.
    viewport.current?.focus({ preventScroll: true });
  }, [scrollToEnd]);
  // Dragging the scrollbar is a scroll by the reader too, but the scroller
  // only hears wheel, touch and keys: without this, a view anchored to a turn
  // would snap back to it at the next layout change. A synthetic wheel event
  // reaches its handler (and scrolls nothing).
  const dragging = useRef(false);
  /** Removes the window listeners waiting for a press on the background to end (also on unmount). */
  const release = useRef<() => void>(() => {});
  useEffect(() => () => release.current(), []);
  // The scroller lets go of the end on any wheel, touch or scroll key, and
  // only takes it back on a scroll that lands there. At the end already, a
  // move further down scrolls nothing, so the view would stop following the
  // reply under a reader who never left: take the end back for it. By telling the
  // scroller to look where it is, never by scrolling: this is heard at every
  // event of a flick that goes on past the end, and a write would end Safari's
  // bounce (rubber-band.ts).
  const refollow = (el: HTMLElement) => { if (endOf(el) - el.scrollTop <= 2) el.dispatchEvent(new Event("scroll")); };
  const touchY = useRef<number | null>(null);
  return <MessageScroller style={intro?.style} className={cn("-mr-4 min-h-0 w-auto flex-1 self-stretch max-phone:-mr-2", intro?.className)}>
    <MessageScrollerViewport ref={viewport} aria-label={i18n.t("chat:scroll.history")} className="pt-6 pr-4 max-phone:pt-4 max-phone:pr-2"
      onPointerDown={(e) => {
        release.current();
        dragging.current = e.target === e.currentTarget;
        // Let go wherever the pointer is (outside the chat, outside the window): a flag left set would
        // take the next scroll the view makes itself, following a reply, for the reader's own.
        if (dragging.current) {
          const done = () => { dragging.current = false; release.current(); };
          for (const type of RELEASE) window.addEventListener(type, done, true);
          release.current = () => { for (const type of RELEASE) window.removeEventListener(type, done, true); release.current = () => {}; };
        }
      }}
      onWheel={(e) => { if (e.deltaY > 0) refollow(e.currentTarget); }}
      onKeyDown={(e) => { if (DOWN_KEYS.has(e.key) && !(e.key === " " && e.shiftKey)) refollow(e.currentTarget); }}
      onTouchStart={(e) => { touchY.current = e.touches[0]?.clientY ?? null; }}
      onTouchMove={(e) => { const y = e.touches[0]?.clientY; if (touchY.current !== null && y !== undefined && y < touchY.current) refollow(e.currentTarget); }}
      onScroll={(e) => { if (dragging.current) { dragging.current = false; e.currentTarget.dispatchEvent(new WheelEvent("wheel", { bubbles: true })); } }}>
      {top}
      {/* The gap under the last row is the stage's: what comes up from below the end is clipped at the view's own edge. */}
      <div ref={stage} data-slot="chat-stage" className="-mt-1 overflow-y-clip pt-1 pb-6"><MessageScrollerContent aria-busy={busy} className="min-h-0 gap-0"><Anchors.Provider value={opening.current ?? NONE}>{children}</Anchors.Provider></MessageScrollerContent></div>
    </MessageScrollerViewport>
    {/* The history softens into the composer: an overlay beside the viewport, never a mask on it (an
        ancestor's mask clips fixed descendants such as the image Lightbox). It leaves the scrollbar gutter alone. */}
    <div aria-hidden="true" data-slot="chat-fade-top" className="pointer-events-none absolute top-0 right-4 left-0 h-5 bg-linear-to-t from-transparent to-background max-phone:right-2" />
    <div aria-hidden="true" data-slot="chat-fade" className="pointer-events-none absolute right-4 bottom-0 left-0 h-8 bg-linear-to-b from-transparent to-background max-phone:right-2" />
    <JumpOverlay keys={keys} lastRowId={lastRowId} baseline={baseline} onJump={jump} />
  </MessageScroller>;
}

/**
 * Isolated subscriber for scrollability and visibility: keeps scroll-driven
 * `visibleMessageIds` updates from re-rendering the scroller frame and list.
 */
function JumpOverlay({ keys, lastRowId, baseline, onJump }: {
  keys: readonly string[]; lastRowId?: string; baseline: RefObject<Set<string> | null>; onJump: () => void;
}) {
  const { end } = useMessageScrollerScrollable();
  const { visibleMessageIds } = useMessageScrollerVisibility();
  // At the end (or following it) the scroller reports nothing to scroll toward.
  const atEnd = !end;
  const joined = keys.join("\n");
  // `joined` stands in for `keys`, a fresh array every render.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `joined` stands in for `keys`, a fresh array every render
  const unseen = useMemo(() => atEnd ? NONE : unseenKeys(baseline.current!, keys), [atEnd, joined]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `joined` stands in for `keys`, a fresh array every render
  useEffect(() => { if (atEnd) baseline.current = new Set(keys); }, [atEnd, joined, baseline]);
  const count = unseen.size;
  return <JumpToLatest visible={jumpVisible({ canScrollEnd: end, lastRowVisible: !lastRowId || visibleMessageIds.includes(lastRowId), unseen: count })} unseen={count} onJump={onJump} />;
}

/** One transcript row (the box inside it is what glides: chat-glide.ts): a scroll anchor only when it is the latest turn of the conversation as it opened. */
export const ChatRow = memo(function ChatRow({ row, children }: { row: Row; children: ReactNode }) {
  const anchors = useContext(Anchors);
  return <MessageScrollerItem messageId={row.id} scrollAnchor={row.anchor && anchors.has(row.key)}><div data-slot="chat-row-box">{children}</div></MessageScrollerItem>;
});

/**
 * Floats above the composer when the reader is up in the history; fades out at the end. It sits at the
 * right edge of the reading column (in line with the composer's send button), not in its middle, where it
 * covered the line being read.
 */
function JumpToLatest({ visible, unseen, onJump }: { visible: boolean; unseen: number; onJump: () => void }) {
  useTranslation("chat");
  const motion = useMountedFor(visible, 180);
  // The count clears the moment the view heads for the end (a jump, or the reader scrolling there),
  // while the pill is still on screen and then fading: it keeps the words it had until it is gone,
  // rather than shrinking to its arrow.
  const kept = useRef("");
  const wasVisible = useRef(false);
  const counted = jumpLabel(unseen);
  // Shown again (even mid-fade): it says what is new now.
  if (counted || (visible && !wasVisible.current)) kept.current = counted;
  wasVisible.current = visible;
  if (!motion.mounted) { kept.current = ""; return null; }
  const label = kept.current;
  return <button type="button" data-slot="jump-to-latest" data-press="control" onClick={onJump} data-state={motion.shown ? "open" : "closed"} tabIndex={visible ? 0 : -1}
    aria-label={label ? i18n.t("chat:scroll.jumpWith", { label }) : i18n.t("chat:scroll.jump")}
    className="absolute right-[max(1rem,calc((100%-1rem-740px)/2+1rem))] bottom-5 z-10 max-phone:right-2 flex h-8 items-center gap-1.5 rounded-full border bg-card/85 px-3 text-[12px] text-foreground shadow-md backdrop-blur-md transition-[opacity,translate,scale] duration-[180ms] ease-[var(--ease-soft)] hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none data-[state=closed]:pointer-events-none data-[state=closed]:translate-y-1 data-[state=closed]:opacity-0">
    {label && <span aria-hidden="true">{label}</span>}<ArrowDown className="size-3.5" strokeWidth={2} aria-hidden="true" /></button>;
}
