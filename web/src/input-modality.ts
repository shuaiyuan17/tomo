/**
 * How the page was last driven: by keys, or by a pointer (mouse, pen, touch).
 * Kept as `data-input` on `<html>` ("keyboard" | "pointer").
 *
 * Browsers decide `:focus-visible` for focus a script moves (an overlay that
 * closes hands focus back to what opened it) by their own rules, and they
 * differ: Safari can show the ring after a click or a tap. With this, a focus
 * ring (styles.css) and a tooltip that opens on focus (`Tip`) show only while
 * the keyboard is in use: a click or a tap that closes something never leaves
 * a ring or a tooltip on the control that gets focus back.
 *
 * A modifier key pressed alone (Shift, ⌘ held for a system screenshot) does
 * not count as using the keyboard.
 */
export type InputModality = "keyboard" | "pointer";

const MODIFIERS = new Set(["Shift", "Meta", "Control", "Alt", "AltGraph", "CapsLock", "Fn", "FnLock", "Hyper", "Super", "OS"]);

/** The modality in use, or undefined before the first key or pointer press. */
export function inputModality(root: Element = document.documentElement): InputModality | undefined {
  const value = root.getAttribute("data-input");
  return value === "keyboard" || value === "pointer" ? value : undefined;
}

/** Whether focus on `el` is keyboard focus: `:focus-visible`, and no pointer press since the last key. */
export function isKeyboardFocus(el: Element): boolean {
  let visible: boolean;
  try { visible = el.matches(":focus-visible"); } catch { visible = true; }
  return visible && inputModality(el.ownerDocument.documentElement) !== "pointer";
}

const noop = () => {};

/** Follows the modality on `doc` (capture phase, so a handler that stops propagation cannot hide a press). */
export function trackInputModality(doc: Document = document): () => void {
  const root = doc.documentElement;
  const set = (value: InputModality) => { if (root.getAttribute("data-input") !== value) root.setAttribute("data-input", value); };
  const onKey = (e: KeyboardEvent) => { if (!MODIFIERS.has(e.key)) set("keyboard"); };
  const onPointer = () => set("pointer");
  doc.addEventListener("keydown", onKey, true);
  doc.addEventListener("pointerdown", onPointer, true);
  // iOS Safari applies `:active` (the press styles in styles.css) only on a page that listens for
  // `touchstart`; a pointer listener does not count. React happens to listen at its roots today; this
  // passive no-op says it outright, so a control answers a tap wherever it is rendered. Passive: it
  // never delays scrolling.
  doc.addEventListener("touchstart", noop, { passive: true, capture: true });
  return () => {
    doc.removeEventListener("keydown", onKey, true); doc.removeEventListener("pointerdown", onPointer, true);
    doc.removeEventListener("touchstart", noop, { capture: true });
  };
}
