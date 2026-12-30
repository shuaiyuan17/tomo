import { createContext, memo, useCallback, useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, type CSSProperties, type ReactNode, type Ref, type RefObject } from "react";
import { cn } from "@/lib/utils";
import { ArrowDown } from "lucide-react";
import {
  MessageScroller, MessageScrollerContent, MessageScrollerItem, MessageScrollerProvider, MessageScrollerViewport,
  useMessageScroller, useMessageScrollerScrollable, useMessageScrollerVisibility,
} from "@/components/ui/message-scroller";
import { openingAnchors, type ChatRow as Row } from "./chat-rows.js";
import { jumpLabel, jumpVisible, unseenKeys } from "./inline-tools.js";
import { useChatGlide } from "./chat-glide.js";
import { reducedMotion, useMountedFor } from "./motion.js";
import { endOf, pastEnd, useRubberBand } from "./rubber-band.js";
import { i18n, useTranslation } from "./i18n/index.js";

/**
 * shadcn's Message Scroller plus Tomo's "N new messages" pill and quoted-message jump. A new turn is not
 * anchored near the top (chat-rows.ts); the view follows the end while the reader is there. Motion:
 * chat-glide.ts. Key it per conversation: the opening position is applied once.
 */
export interface ChatScrollerHandle {
  /** Brings a row (`rowId`) into view, centred; false when it is not mounted. */
  scrollToRow(id: string): boolean;
  /** A message this tab is sending: never "new", and it takes the reader to the end. */
  claim(key: string): void;
  /** The view is at its end, and nobody is busy with anything above row `id`: what is up there can go. */
  idleAbove(id: string): boolean;
}

const NONE: ReadonlySet<string> = new Set();
/** The rows that may be scroll anchors: those the conversation opened with. */
const Anchors = createContext<ReadonlySet<string>>(NONE);
const DOWN_KEYS: ReadonlySet<string> = new Set(["End", "PageDown", "ArrowDown", " "]);
const RELEASE = ["pointerup", "pointercancel", "blur"] as const;

/** Whether the Message Scroller keeps the end in view (it then reports nothing further down). */
const followsEnd = (view: HTMLElement) => !view.dataset.scrollable?.split(" ").includes("end");

/** Something the reader is busy with sits above `row`: text selected, focus, an open file (an overlay in its message), a recording playing. */
function inUseAbove(view: HTMLElement, row: Element): boolean {
  const above = (node: Node | null) => !!node && view.contains(node) && !!(row.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_PRECEDING) && !node.contains(row);
  const selection = getSelection();
  return above(document.activeElement) || (!!selection && !selection.isCollapsed && (above(selection.anchorNode) || above(selection.focusNode)))
    || [...view.querySelectorAll("[role=dialog]")].some(above) || [...view.querySelectorAll<HTMLMediaElement>("video, audio")].some((media) => !media.paused && above(media));
}

/** `keys`: messageKey / pendingKey / blockKey, so a streamed reply and its recorded copy count once. `top`: not rows. `firstCall`: the oldest tool call kept. */
export function ChatScroller(props: { keys: readonly string[]; firstCall?: string; lastRowId?: string; busy: boolean; top: ReactNode; handle: Ref<ChatScrollerHandle>; children: ReactNode;
  /** The entrance (intro.ts) for the rows and what is above them, as one. */ intro?: { className?: string; style?: CSSProperties } }) {
  return <MessageScrollerProvider autoScroll defaultScrollPosition="last-anchor"><Frame {...props} /></MessageScrollerProvider>;
}

function Frame({ keys, firstCall, lastRowId, busy, top, handle, children, intro }: Parameters<typeof ChatScroller>[0]) {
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
    idleAbove: (id) => {
      const el = viewport.current;
      if (!el || (el.clientHeight ? !followsEnd(el) || pastEnd(el) > 0.5 || endOf(el) - el.scrollTop > 2 : !leftAtEnd.current)) return false;
      const row = el.querySelector(`[data-message-id="${CSS.escape(id)}"]`);
      return !!row && !inUseAbove(el, row);
    },
    claim: (key) => { baseline.current?.add(key); claimed.current.add(key); scrollToEnd({ behavior: "auto" }); },
  }), [scrollToMessage, scrollToEnd]);
  // Behind another view it has no size to tell the end by: how it was left counts.
  const leftAtEnd = useRef(false);
  useEffect(() => {
    const el = viewport.current!;
    const note = () => { if (el.clientHeight) leftAtEnd.current = followsEnd(el); };
    const watch = new MutationObserver(note);
    watch.observe(el, { attributeFilter: ["data-scrollable"] });
    note();
    return () => watch.disconnect();
  }, []);
  // Shorter at the top (use-history.ts, `letGo`; the oldest tool calls, inline-tools.ts): the browser moves the list up
  // by as much, which the scroller would take for the reader leaving the end if something new comes in the same frame.
  const count = useRef(keys.length), first = useRef(firstCall);
  useLayoutEffect(() => {
    const shorter = keys.length < count.current || (!!first.current && first.current !== firstCall);
    count.current = keys.length; first.current = firstCall;
    const el = viewport.current;
    if (shorter && el?.clientHeight && followsEnd(el) && pastEnd(el) <= 0.5) scrollToEnd({ behavior: "auto" });
  }, [keys.length, firstCall, scrollToEnd]);
  const jump = useCallback(() => {
    scrollToEnd({ behavior: reducedMotion() ? "auto" : "smooth" });
    // The pill goes away under the pointer; keyboard focus stays in the conversation.
    viewport.current?.focus({ preventScroll: true });
  }, [scrollToEnd]);
  // The scroller only hears wheel, touch and keys: a scrollbar drag sends a synthetic wheel event, or a view
  // anchored to a turn would snap back at the next layout change.
  const dragging = useRef(false);
  const release = useRef<() => void>(() => {});
  useEffect(() => () => release.current(), []);
  // At the end already, a move further down scrolls nothing, yet the scroller lets go of the end: take it
  // back by a synthetic scroll event, never by scrolling (a write would end Safari's bounce: rubber-band.ts).
  const refollow = (el: HTMLElement) => { if (endOf(el) - el.scrollTop <= 2) el.dispatchEvent(new Event("scroll")); };
  const touchY = useRef<number | null>(null);
  return <MessageScroller style={intro?.style} className={cn("-mr-4 min-h-0 w-auto flex-1 self-stretch max-phone:-mr-2", intro?.className)}>
    <MessageScrollerViewport ref={viewport} aria-label={i18n.t("chat:scroll.history")} className="pt-6 pr-4 max-phone:pt-4 max-phone:pr-2"
      onPointerDown={(e) => {
        release.current();
        dragging.current = e.target === e.currentTarget;
        // Wherever the pointer is: a flag left set would take the view's own next scroll for the reader's.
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
      {/* The gap under the last row is the stage's, so what comes up from below is clipped at the view's edge. */}
      <div ref={stage} data-slot="chat-stage" className="-mt-1 overflow-y-clip pt-1 pb-6"><MessageScrollerContent aria-busy={busy} className="min-h-0 gap-0"><Anchors.Provider value={opening.current ?? NONE}>{children}</Anchors.Provider></MessageScrollerContent></div>
    </MessageScrollerViewport>
    {/* An overlay, never a mask: an ancestor's mask clips fixed descendants such as the Lightbox. */}
    <div aria-hidden="true" data-slot="chat-fade-top" className="pointer-events-none absolute top-0 right-4 left-0 h-5 bg-linear-to-t from-transparent to-background max-phone:right-2" />
    <div aria-hidden="true" data-slot="chat-fade" className="pointer-events-none absolute right-4 bottom-0 left-0 h-8 bg-linear-to-b from-transparent to-background max-phone:right-2" />
    <JumpOverlay keys={keys} lastRowId={lastRowId} baseline={baseline} onJump={jump} />
  </MessageScroller>;
}

/** Isolated so scroll-driven `visibleMessageIds` updates do not re-render the list. */
function JumpOverlay({ keys, lastRowId, baseline, onJump }: {
  keys: readonly string[]; lastRowId?: string; baseline: RefObject<Set<string> | null>; onJump: () => void;
}) {
  const { end } = useMessageScrollerScrollable();
  const { visibleMessageIds } = useMessageScrollerVisibility();
  // At the end (or following it) the scroller reports nothing to scroll toward.
  const atEnd = !end;
  const joined = keys.join("\n");
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `joined` stands in for `keys`, a fresh array every render
  const unseen = useMemo(() => atEnd ? NONE : unseenKeys(baseline.current!, keys), [atEnd, joined]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `joined` stands in for `keys`, a fresh array every render
  useEffect(() => { if (atEnd) baseline.current = new Set(keys); }, [atEnd, joined, baseline]);
  const count = unseen.size;
  return <JumpToLatest visible={jumpVisible({ canScrollEnd: end, lastRowVisible: !lastRowId || visibleMessageIds.includes(lastRowId), unseen: count })} unseen={count} onJump={onJump} />;
}

/** The box inside it is what glides (chat-glide.ts). */
export const ChatRow = memo(function ChatRow({ row, children }: { row: Row; children: ReactNode }) {
  const anchors = useContext(Anchors);
  return <MessageScrollerItem messageId={row.id} scrollAnchor={row.anchor && anchors.has(row.key)}><div data-slot="chat-row-box">{children}</div></MessageScrollerItem>;
});

/** At the column's right edge, not its middle, where it would cover the line being read. */
function JumpToLatest({ visible, unseen, onJump }: { visible: boolean; unseen: number; onJump: () => void }) {
  useTranslation("chat");
  const motion = useMountedFor(visible, 180);
  // The count clears as the view heads for the end; the fading pill keeps its words rather than shrink.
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
    className="absolute right-[max(1rem,calc((100%-1rem-740px)/2+1rem))] bottom-5 z-10 max-phone:right-2 flex h-8 items-center gap-1.5 rounded-full border bg-card/85 px-3 text-meta text-foreground shadow-md backdrop-blur-md transition-[opacity,translate,scale] duration-(--motion-enter) ease-[var(--ease-soft)] hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none data-[state=closed]:pointer-events-none data-[state=closed]:translate-y-1 data-[state=closed]:opacity-0">
    {label && <span aria-hidden="true">{label}</span>}<ArrowDown className="size-3.5" strokeWidth={2} aria-hidden="true" /></button>;
}
