import { i18n } from "./i18n/index.js";
import { BREAKPOINTS } from "./layers.js";
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type RefObject } from "react";

export const RAIL_WIDTH_KEY = "tomo.tasksRailWidth";
export const RAIL_MIN = 280;
export const RAIL_MAX = 720;
/** The conversation never gets narrower than this because of the rail. */
export const CHAT_MIN = 480;
const RAIL_KEY_STEP = 16;
const RAIL_KEY_STEP_LARGE = 64;

export interface RailBounds { min: number; max: number }

/** The stylesheet's pinned width (main.tsx, from OVERLAY_QUERY up; below it the rail is an overlay and 280 is a floor). */
export function railDefaultWidth(viewport: number): number {
  return viewport < BREAKPOINTS.overlay ? 280 : 300;
}

/** Null when even RAIL_MIN would squeeze the chat: no resizing there. */
export function railBounds(viewport: number, sidebar: number): RailBounds | null {
  const max = Math.floor(Math.min(RAIL_MAX, viewport / 2, viewport - sidebar - CHAT_MIN));
  return max >= RAIL_MIN ? { min: RAIL_MIN, max } : null;
}

export function clampRailWidth(width: number, bounds: RailBounds): number {
  return Math.round(Math.min(bounds.max, Math.max(bounds.min, width)));
}

/** Reading `localStorage` itself can throw (SecurityError when blocked), not just getItem/setItem. */
export function safeLocalStorage(): Storage | undefined {
  try { return typeof window === "undefined" ? undefined : window.localStorage; } catch { return undefined; }
}

/** Bounds are applied at use. */
export function readRailWidth(storage: Pick<Storage, "getItem"> | undefined): number | null {
  try {
    const value = Number(storage?.getItem(RAIL_WIDTH_KEY));
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch { return null; }
}

export function writeRailWidth(storage: Pick<Storage, "setItem" | "removeItem"> | undefined, width: number | null): void {
  try {
    if (width === null) storage?.removeItem(RAIL_WIDTH_KEY);
    else storage?.setItem(RAIL_WIDTH_KEY, String(Math.round(width)));
  } catch { /* private mode: the width just does not persist */ }
}

/** The rail is on the right, so ArrowLeft widens it. */
export function railWidthForKey(key: string, shift: boolean, width: number, bounds: RailBounds): number | undefined {
  const step = shift ? RAIL_KEY_STEP_LARGE : RAIL_KEY_STEP;
  if (key === "ArrowLeft") return clampRailWidth(width + step, bounds);
  if (key === "ArrowRight") return clampRailWidth(width - step, bounds);
  if (key === "Home") return bounds.min;
  if (key === "End") return bounds.max;
  return undefined;
}

/** Dragging never reflows the chat per frame: only a guide line follows the pointer (a transform, no React state); the width is written once, on release. */
export function useRailWidth(options: { enabled: boolean; sidebarRef?: RefObject<HTMLElement | null>; sidebar?: () => number;
  /** Another column to leave room for (Home's room beside a centred conversation). */
  reserve?: (viewport: number) => number }) {
  const [storage] = useState(safeLocalStorage);
  const [stored, setStored] = useState<number | null>(() => readRailWidth(storage));
  const [viewport, setViewport] = useState(() => (typeof window === "undefined" ? 1440 : window.innerWidth));
  const [sidebarWidth, setSidebarWidth] = useState(272);
  const guide = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);
  const frame = useRef(0);
  const sidebarGetter = useRef(options.sidebar);
  sidebarGetter.current = options.sidebar;
  useEffect(() => {
    if (!options.enabled) return;
    let resizeFrame = 0;
    const sync = () => {
      setViewport(window.innerWidth);
      const nextSidebar = options.sidebarRef?.current?.offsetWidth ?? sidebarGetter.current?.() ?? 272;
      setSidebarWidth(nextSidebar);
    };
    const onResize = () => {
      if (resizeFrame) return;
      resizeFrame = requestAnimationFrame(() => { resizeFrame = 0; sync(); });
    };
    sync();
    const line = guide.current;
    window.addEventListener("resize", onResize);
    let observer: ResizeObserver | undefined;
    const el = options.sidebarRef?.current;
    if (el && typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => setSidebarWidth(el.offsetWidth || 272));
      observer.observe(el);
    }
    return () => {
      window.removeEventListener("resize", onResize);
      if (resizeFrame) cancelAnimationFrame(resizeFrame);
      observer?.disconnect();
      // Closed mid-drag: its handle took the pointer capture with it, so no pointerup will end the drag.
      if (dragging.current) {
        dragging.current = false;
        cancelAnimationFrame(frame.current);
        document.body.classList.remove("rail-resizing");
        if (line) line.hidden = true;
      }
    };
  }, [options.enabled, options.sidebarRef]);
  useEffect(() => () => {
    if (dragging.current) document.body.classList.remove("rail-resizing");
    cancelAnimationFrame(frame.current);
  }, []);
  const bounds = options.enabled ? railBounds(viewport, sidebarWidth + (options.reserve?.(viewport) ?? 0)) : null;
  /** The width to apply inline, or null to keep the stylesheet default. */
  const width = bounds && stored !== null ? clampRailWidth(stored, bounds) : null;
  const current = width ?? railDefaultWidth(viewport);

  const commit = useCallback((next: number | null) => {
    setStored(next);
    writeRailWidth(storage, next);
  }, [storage]);

  const placeGuide = (x: number | null) => {
    const line = guide.current;
    if (!line) return;
    line.hidden = x === null;
    if (x !== null) line.style.transform = `translateX(${x}px)`;
  };
  const widthAt = (clientX: number) => (bounds ? clampRailWidth(viewport - clientX, bounds) : current);
  /** Where the pointer last was in this drag; null until it moves. */
  const last = useRef<number | null>(null);
  const onPointerDown = (event: PointerEvent<HTMLElement>) => {
    if (!bounds || event.button !== 0) return;
    // Not while the rail slides in or out: the handle is not yet where the width puts it, and a width
    // read off the pointer from there would jump. (The grab comes a moment later, once it is in place.)
    if (Math.abs(event.currentTarget.getBoundingClientRect().left - (viewport - current)) > 2) return;
    // No preventDefault: it would cancel the compatibility mouse events and
    // with them the double-click that resets the width. Text selection is
    // held off by the body class instead.
    last.current = null;
    dragging.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
    document.body.classList.add("rail-resizing");
    placeGuide(viewport - current);
  };
  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    if (!dragging.current || !bounds) return;
    // The button came up where the page was not told (a system shortcut, another app in front): the drag is over.
    if (event.buttons === 0) { finish(true); return; }
    last.current = event.clientX;
    const x = viewport - widthAt(event.clientX);
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => placeGuide(x));
  };
  const finish = (keep: boolean) => {
    if (!dragging.current) return;
    dragging.current = false;
    cancelAnimationFrame(frame.current);
    document.body.classList.remove("rail-resizing");
    placeGuide(null);
    // A press without a move (a click, half of a double-click) changes nothing.
    if (keep && bounds && last.current !== null) commit(widthAt(last.current));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!bounds) return;
    const next = railWidthForKey(event.key, event.shiftKey, current, bounds);
    if (next === undefined) return;
    event.preventDefault();
    commit(next);
  };
  const separator = bounds ? {
    role: "separator" as const,
    tabIndex: 0,
    "aria-label": i18n.t("common:tasksRail.resize"),
    "aria-orientation": "vertical" as const,
    "aria-valuenow": current,
    "aria-valuemin": bounds.min,
    "aria-valuemax": bounds.max,
    onPointerDown, onPointerMove,
    onPointerUp: (event: PointerEvent<HTMLElement>) => { if (dragging.current && last.current !== null) last.current = event.clientX; finish(true); },
    onPointerCancel: () => finish(false),
    // After a release or a cancel this finds the drag already ended. Without either, no pointerup would reach the
    // handle any more, and the guide line and the drag cursor would stay on the page.
    onLostPointerCapture: () => finish(true),
    onKeyDown,
    // Double-click resets. Read off the second press's click count: pointer
    // capture keeps the browser from synthesising a dblclick on the handle.
    onMouseDown: (event: MouseEvent<HTMLElement>) => { if (event.detail === 2) commit(null); },
  } : null;
  return { width, separator, guide };
}
