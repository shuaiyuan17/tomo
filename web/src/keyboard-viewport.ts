/**
 * Keeps the app the height of the visual viewport (`--app-height`): iOS Safari shrinks only that when
 * the keyboard opens, and scrolls the document, which is put back so the top bar stays.
 * While the keyboard is up the shell carries a transform (`--app-shift`) that follows Safari's pan and
 * contains the fixed layers inside it, so they end at the keyboard too. Only then: a transformed ancestor
 * clips fixed layers under an overflow (a file preview); opening one moves focus off the field, which
 * drops the keyboard and the transform. Nothing here touches focus. While an IME composes, the scroll
 * reset waits for `compositionend` so the candidate window does not move.
 */
export interface KeyboardViewportDeps {
  viewport: Pick<VisualViewport, "height" | "offsetTop" | "scale" | "addEventListener" | "removeEventListener"> | null | undefined;
  root: { style: Pick<CSSStyleDeclaration, "setProperty" | "removeProperty"> };
  doc: Pick<Document, "addEventListener" | "removeEventListener">;
  win: { scrollX: number; scrollY: number; scrollTo(x: number, y: number): void };
  frame: (callback: () => void) => number;
  cancelFrame: (handle: number) => void;
  /** The layout viewport's height, which the keyboard does not change. */
  layoutHeight: () => number;
}

export const APP_HEIGHT_VAR = "--app-height";
export const APP_SHIFT_VAR = "--app-shift";

export function trackKeyboardViewport(deps: Partial<KeyboardViewportDeps> = {}): () => void {
  const viewport = deps.viewport === undefined ? (typeof window === "undefined" ? undefined : window.visualViewport) : deps.viewport;
  if (!viewport) return () => {};
  const root = deps.root ?? document.documentElement;
  const doc = deps.doc ?? document;
  const win = deps.win ?? window;
  const frame = deps.frame ?? ((callback) => requestAnimationFrame(callback));
  const cancelFrame = deps.cancelFrame ?? ((handle) => cancelAnimationFrame(handle));
  const layoutHeight = deps.layoutHeight ?? (() => document.documentElement.clientHeight);

  let composing = false;
  const clear = () => { root.style.removeProperty(APP_HEIGHT_VAR); root.style.removeProperty(APP_SHIFT_VAR); };
  let pending: number | undefined;
  const settle = () => {
    pending = undefined;
    // Pinch-zoomed: smaller because magnified, not covered.
    if (Math.abs(viewport.scale - 1) > 0.01) { clear(); return; }
    // Read layout metrics before writing styles so the browser does not force a synchronous layout.
    const covered = layoutHeight() - viewport.height > 1;
    const heightPx = `${Math.round(viewport.height)}px`;
    if (!composing && (win.scrollX || win.scrollY)) win.scrollTo(0, 0);
    // Whatever pan is left (Safari's own, or a scroll kept during composition)
    // the shell follows, so the top bar stays at the top of what is visible.
    const top = Math.max(0, Math.round(viewport.offsetTop + win.scrollY));
    root.style.setProperty(APP_HEIGHT_VAR, heightPx);
    if (top || covered) root.style.setProperty(APP_SHIFT_VAR, `translate(0, ${top}px)`);
    else root.style.removeProperty(APP_SHIFT_VAR);
  };
  const schedule = () => { if (pending === undefined) pending = frame(settle); };
  const start = () => { composing = true; };
  const end = () => { composing = false; schedule(); };

  viewport.addEventListener("resize", schedule);
  viewport.addEventListener("scroll", schedule);
  doc.addEventListener("compositionstart", start);
  doc.addEventListener("compositionend", end);
  settle();
  return () => {
    viewport.removeEventListener("resize", schedule);
    viewport.removeEventListener("scroll", schedule);
    doc.removeEventListener("compositionstart", start);
    doc.removeEventListener("compositionend", end);
    if (pending !== undefined) cancelFrame(pending);
    clear();
  };
}
