import { useEffect, useRef } from "react";

export interface HoldPoint { x: number; y: number; target: Element }

/**
 * Touch and hold (a finger, half a second, not moving) or a right click opens
 * the item's menu, as a long press does on iOS; the tap that ends the hold
 * opens nothing. A finger that only stops a list still gliding is not a hold.
 *
 * `leave`: what keeps the browser's own menu (by default a link: copy the address, open in a tab).
 * `mouse: false`: a right click is the browser's too, where the item is text to select and copy.
 * `onHold`: a finger is down and may become a hold, or no longer.
 */
export function useLongPress(onLong: (at: HoldPoint) => void, { leave = onLink, mouse = true, onHold }: {
  leave?: (target: Element) => boolean; mouse?: boolean; onHold?: (holding: boolean) => void } = {}) {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const start = useRef<{ x: number; y: number } | null>(null);
  const fired = useRef(false);
  const touch = useRef(false);
  const alone = useRef<AbortController | undefined>(undefined);
  const cancel = () => { clearTimeout(timer.current); alone.current?.abort(); if (start.current) onHold?.(false); start.current = null; };
  useEffect(() => { watchGlides(); return () => { clearTimeout(timer.current); alone.current?.abort(); }; }, []);
  return {
    onPointerDown: (e: React.PointerEvent) => {
      if (!inThisRow(e)) return;
      fired.current = false;
      touch.current = e.pointerType === "touch";
      if (!e.isPrimary || spent.has(e.nativeEvent)) return;
      if (!touch.current || leave(e.target) || stoppedAGlide()) return;
      const at = { x: e.clientX, y: e.clientY, target: e.target };
      start.current = at;
      onHold?.(true);
      // A second finger is a pinch, wherever on the page it lands.
      alone.current = new AbortController();
      document.addEventListener("pointerdown", cancel, { capture: true, signal: alone.current.signal });
      timer.current = setTimeout(() => { fired.current = true; cancel(); onLong(at); }, LONG_PRESS_MS);
    },
    onPointerMove: (e: React.PointerEvent) => { if (start.current && Math.hypot(e.clientX - start.current.x, e.clientY - start.current.y) > 8) cancel(); },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onClickCapture: (e: React.MouseEvent) => { if (fired.current && inThisRow(e)) { fired.current = false; e.preventDefault(); e.stopPropagation(); } },
    onContextMenu: (e: React.MouseEvent) => {
      if (!inThisRow(e) || leave(e.target) || (!mouse && !touch.current)) return;
      e.preventDefault();
      // Android and Windows send this for the hold itself, before or after our own timer.
      const already = fired.current, holding = start.current !== null;
      cancel();
      if (already || (touch.current && !holding)) return;
      fired.current = touch.current;
      onLong({ x: e.clientX, y: e.clientY, target: e.target });
    },
  };
}

/**
 * React passes events from a portal (the file overlay, the picture viewer, a menu) up through the row that
 * rendered it: only an event from the row's own DOM is the row's.
 */
const inThisRow = <E extends React.SyntheticEvent>(e: E): e is E & { target: Element } => e.target instanceof Element && e.currentTarget.contains(e.target);
const onLink = (target: Element) => !!target.closest("a[href]");
const LONG_PRESS_MS = 450;

const spent = new WeakSet<Event>();
/** This press has done its work (it closed a menu): held on, it opens nothing. */
export const spendPress = (press: Event): void => { spent.add(press); };

/** Scroll events this close together are one glide. */
const GLIDE_GAP_MS = 120;
let gliding = false, lastScroll = 0, watching = false;
/** A finger that let go of a list leaves it gliding: scroll events on and on after the browser took the touch. */
function watchGlides(): void {
  if (watching) return;
  watching = true;
  document.addEventListener("pointercancel", (e) => { if (e.pointerType === "touch") { gliding = true; lastScroll = performance.now(); } }, { capture: true, passive: true });
  document.addEventListener("scroll", () => { const now = performance.now(); if (now - lastScroll > GLIDE_GAP_MS) gliding = false; lastScroll = now; }, { capture: true, passive: true });
}
function stoppedAGlide(): boolean {
  const stopped = gliding && performance.now() - lastScroll <= GLIDE_GAP_MS;
  gliding = false;
  return stopped;
}
