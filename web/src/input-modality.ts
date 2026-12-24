/**
 * How the page was last driven, as `data-input` on `<html>`. Browsers differ on `:focus-visible` for
 * focus a script moves (Safari can show the ring after a tap), so the focus ring and `Tip` key off this
 * instead. A modifier pressed alone (⌘ for a screenshot) does not count as keyboard.
 *
 * `data-pointer` is the kind of pointer last over the page (its `pointerType`): a tablet with a mouse
 * answers `(hover: none)` for good, and is used with either.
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
  const onOver = (e: PointerEvent) => { if (e.pointerType && root.getAttribute("data-pointer") !== e.pointerType) root.setAttribute("data-pointer", e.pointerType); };
  const onPointer = (e: PointerEvent) => { set("pointer"); onOver(e); };
  doc.addEventListener("keydown", onKey, true);
  doc.addEventListener("pointerdown", onPointer, true);
  doc.addEventListener("pointerover", onOver, { passive: true, capture: true });
  // iOS Safari applies `:active` (the press styles in styles.css) only on a page that listens for
  // `touchstart`; a pointer listener does not count. React happens to listen at its roots today; this
  // passive no-op says it outright, so a control answers a tap wherever it is rendered. Passive: it
  // never delays scrolling.
  doc.addEventListener("touchstart", noop, { passive: true, capture: true });
  return () => {
    doc.removeEventListener("keydown", onKey, true); doc.removeEventListener("pointerdown", onPointer, true);
    doc.removeEventListener("pointerover", onOver, { capture: true });
    doc.removeEventListener("touchstart", noop, { capture: true });
  };
}
