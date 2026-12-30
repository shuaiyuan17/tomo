import { useRef, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { MOTION_MS, pointerVelocity } from "./motion.js";

/**
 * Drag down to close, as the system's photo viewer and sheets do: the
 * picture or the panel follows the finger down (the backdrop fades with it);
 * let go far enough, or fast enough, it closes from there; otherwise it
 * springs back. Upward and sideways drags are not this.
 */

/** Let go this far down (CSS px) it closes; a flick (DISMISS_FLICK_PX_S) needs only DISMISS_FLICK_MIN_PX. */
const DISMISS_PX = 110;
const DISMISS_FLICK_PX_S = 700;
const DISMISS_FLICK_MIN_PX = 24;
/** A press becomes a drag down once it has moved this far, more down than sideways. */
const START_PX = 6;

/** Whether a drag let go `dy` px down (`dx` sideways), at `velocity` px/s downward, closes. */
export function dragDismisses(dx: number, dy: number, velocity: number): boolean {
  if (dy <= 0 || Math.abs(dy) < Math.abs(dx)) return false;
  return dy >= DISMISS_PX || (dy >= DISMISS_FLICK_MIN_PX && velocity >= DISMISS_FLICK_PX_S);
}

/** How much the backdrop shows at `dy` px down: fades out over a third of the screen. */
export function dragFade(dy: number): number {
  const reach = Math.max(240, (typeof window === "undefined" ? 800 : window.innerHeight) / 3);
  return Math.max(0.25, 1 - Math.max(0, dy) / reach);
}

/** Moves `panel` down by `dy` (0: back where it was, springing unless `instant`) and fades `backdrop` with it. */
export function placeDrag(panel: HTMLElement | null, backdrop: HTMLElement | null, dy: number, instant = true): void {
  const settle = !instant && dy === 0 && !matchMedia("(prefers-reduced-motion: reduce)").matches;
  // Back at rest at once: its own (CSS) transitions again, for the closing fade.
  const transition = settle ? `translate ${MOTION_MS.move}ms cubic-bezier(0.2, 0.9, 0.3, 1), opacity ${MOTION_MS.move}ms ease-out` : dy === 0 ? "" : "none";
  for (const el of [panel, backdrop]) if (el) el.style.transition = transition;
  if (panel) panel.style.translate = dy ? `0 ${dy}px` : "";
  if (backdrop) backdrop.style.opacity = dy ? String(dragFade(dy)) : "";
}

/** Let go to close: the panel stays where the finger left it while the overlay's own closing fade plays. */
export function releaseDrag(panel: HTMLElement | null, backdrop: HTMLElement | null): void {
  if (panel) panel.style.transition = "";
  if (backdrop) { backdrop.style.transition = ""; backdrop.style.opacity = ""; }
}

/**
 * Handlers for the part of an overlay a drag down starts on (a header, the
 * picture): `panel` follows, `backdrop` fades, and `onDismiss` closes it.
 * The handle needs `touch-action: none` (Tailwind `touch-none`), or a
 * finger's drag down scrolls the page instead. The pointer is held from the
 * press, so the click a drag ends in lands on the handle, never on the
 * backdrop it was let go over (which would close it).
 */
export function useDragDismiss(onDismiss: () => void, panel: RefObject<HTMLElement | null>, backdrop: RefObject<HTMLElement | null>) {
  const down = useRef<{ id: number; x: number; y: number; moved: boolean; speed: ReturnType<typeof pointerVelocity> } | null>(null);
  return {
    onPointerDown: (e: ReactPointerEvent) => {
      if (e.button !== 0 || (e.target as Element).closest("button, a, input, textarea, select")) { down.current = null; return; }
      down.current = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false, speed: pointerVelocity() };
      down.current.speed.add(e.clientX, e.clientY, e.timeStamp);
      // Held from the press: a quick drag leaves the handle before its first move arrives.
      try { (e.currentTarget as Element).setPointerCapture(e.pointerId); } catch { /* Not every pointer can be captured. */ }
    },
    onPointerMove: (e: ReactPointerEvent) => {
      const from = down.current;
      if (!from || from.id !== e.pointerId) return;
      const dx = e.clientX - from.x, dy = e.clientY - from.y;
      from.speed.add(e.clientX, e.clientY, e.timeStamp);
      if (!from.moved) {
        if (dy < START_PX || Math.abs(dy) <= Math.abs(dx)) return;
        from.moved = true;
      }
      placeDrag(panel.current, backdrop.current, Math.max(0, dy));
    },
    onPointerUp: (e: ReactPointerEvent) => {
      const from = down.current;
      down.current = null;
      if (!from?.moved) return;
      if (dragDismisses(e.clientX - from.x, e.clientY - from.y, from.speed.at(e.timeStamp).y)) { releaseDrag(panel.current, backdrop.current); onDismiss(); }
      else placeDrag(panel.current, backdrop.current, 0, false);
    },
    onPointerCancel: () => { if (down.current?.moved) placeDrag(panel.current, backdrop.current, 0, false); down.current = null; },
  };
}
