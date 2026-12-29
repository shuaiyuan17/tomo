import { useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";

/** The shell's layers: breakpoints, remembered panel flags, and a modal layer's keyboard contract. */

/** The page's widths (px), as `--breakpoint-*` in styles.css: script and stylesheet switch at the same pixel (tests/web-breakpoints.test.ts). */
export const BREAKPOINTS = { phone: 600, compact: 800, overlay: 1024, wide: 1180, "beside-room": 1440 } as const;
/** The query Tailwind writes for `max-<name>:`. */
const below = (name: keyof typeof BREAKPOINTS) => `not all and (min-width: ${BREAKPOINTS[name]}px)`;
/** Below 1024 px the Tasks rail and the Home conversation slide over the page: pinned beside a 232 px sidebar they would leave under ~500 px. */
export const OVERLAY_QUERY = below("overlay");
/** Below 1440 px the Home conversation and Tasks rail cannot both be pinned beside the room: the one opened last shows. */
export const BESIDE_ROOM_QUERY = `(min-width: ${BREAKPOINTS["beside-room"]}px)`;
/** Below 600 px (phone width) the sidebar becomes a drawer behind the menu button. */
export const PHONE_QUERY = below("phone");

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const list = window.matchMedia(query);
    const update = () => setMatches(list.matches);
    update();
    list.addEventListener("change", update);
    return () => list.removeEventListener("change", update);
  }, [query]);
  return matches;
}

export function useStoredFlag(key: string): [boolean, Dispatch<SetStateAction<boolean>>] {
  const [value, setValue] = useState(() => {
    try { return localStorage.getItem(key) === "1"; } catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem(key, value ? "1" : "0"); } catch { /* Storage can be unavailable. */ }
  }, [key, value]);
  return [value, setValue];
}

/** Keeps Tab / Shift+Tab inside `container`. `also`: more focusable selectors (an iframe, say). */
export function trapTab(container: HTMLElement, event: KeyboardEvent, also?: string) {
  const items = [...container.querySelectorAll<HTMLElement>(`button, input, select, textarea, a[href], [tabindex]:not([tabindex='-1'])${also ? `, ${also}` : ""}`)]
    .filter((element) => !element.hasAttribute("disabled"));
  const first = items[0], last = items.at(-1);
  if (!first || !last) { event.preventDefault(); return; } // Still loading: nowhere to go inside.
  const inside = container !== document.activeElement && container.contains(document.activeElement);
  if (event.shiftKey && (document.activeElement === first || !inside)) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && (document.activeElement === last || !inside)) { event.preventDefault(); first.focus(); }
}

/** `initial`: a selector inside (the container while it is absent). `onClose` hands focus back to the opener. */
export function useModalLayer(active: boolean, container: RefObject<HTMLElement | null>, initial: string, onClose: () => void) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    if (!active) return;
    (container.current?.querySelector<HTMLElement>(initial) ?? container.current)?.focus();
    const onKey = (event: KeyboardEvent) => {
      // Pressed in a popover or menu open over the layer, which took it: Escape closes that one alone, Tab stays in it.
      // By where it was pressed: a tooltip takes Escape too, from wherever the focus is.
      if (event.defaultPrevented && event.target instanceof Element && event.target.closest("[data-radix-popper-content-wrapper]")) return;
      // Pressed in another modal opened from this layer (the picture viewer, a file's preview): its keys are its own.
      const modal = event.target instanceof Element ? event.target.closest('[aria-modal="true"]') : null;
      if (modal && container.current && modal !== container.current && !modal.contains(container.current)) return;
      if (event.key === "Escape") { event.preventDefault(); close.current(); return; }
      if (event.key === "Tab" && container.current) trapTab(container.current, event);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [active, container, initial]);
}
