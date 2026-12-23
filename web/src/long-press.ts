import { useEffect, useRef } from "react";

/**
 * Touch and hold (a finger, half a second, not moving) or a right click opens
 * the item's menu, as a long press does on iOS; the tap that ends the hold
 * opens nothing.
 */
export function useLongPress(onLong: () => void) {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const start = useRef<{ x: number; y: number } | null>(null);
  const fired = useRef(false);
  const cancel = () => { clearTimeout(timer.current); start.current = null; };
  useEffect(() => () => clearTimeout(timer.current), []);
  return {
    onPointerDown: (e: React.PointerEvent) => {
      fired.current = false;
      if (!inThisRow(e) || onLink(e) || e.pointerType !== "touch") return;
      start.current = { x: e.clientX, y: e.clientY };
      timer.current = setTimeout(() => { fired.current = true; start.current = null; onLong(); }, LONG_PRESS_MS);
    },
    onPointerMove: (e: React.PointerEvent) => { if (start.current && Math.hypot(e.clientX - start.current.x, e.clientY - start.current.y) > 8) cancel(); },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onClickCapture: (e: React.MouseEvent) => { if (fired.current && inThisRow(e)) { fired.current = false; e.preventDefault(); e.stopPropagation(); } },
    onContextMenu: (e: React.MouseEvent) => { if (!inThisRow(e) || onLink(e)) return; e.preventDefault(); cancel(); onLong(); },
  };
}

/**
 * React passes events from a portal (the file overlay, the picture viewer, a menu) up through the row that
 * rendered it: only an event from the row's own DOM is the row's.
 */
const inThisRow = (e: React.SyntheticEvent) => e.target instanceof Node && e.currentTarget.contains(e.target);
/** A link keeps the browser's own menu (copy the address, open in a tab). */
const onLink = (e: React.SyntheticEvent) => e.target instanceof Element && !!e.target.closest("a[href]");
const LONG_PRESS_MS = 450;
