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

/** What a click focuses in Chromium: Safari focuses none of these on a click but a field. */
const CLICK_FOCUSABLE = "button, a[href], summary, [tabindex]";
/** The control a pointer last pressed, until anything takes focus. */
const pressed = new WeakMap<Document, WeakRef<HTMLElement>>();

/**
 * Where focus is, to give it back to later (an overlay closing): the focused element, or the control a
 * pointer last pressed while nothing else took focus since. Safari does not focus a button it clicks: after
 * a click `document.activeElement` is the body there, or the nearest focusable box round the button (a
 * `tabindex="-1"` region), where Chromium has the button.
 */
export function focusOrigin(doc: Document = document): HTMLElement | null {
  const active = doc.activeElement;
  const control = pressed.get(doc)?.deref();
  if (control?.isConnected && (!active || active === doc.body || active.contains(control))) return control;
  return active && active !== doc.body && "focus" in active ? active as HTMLElement : null;
}

/** Follows the modality on `doc` (capture phase, so a handler that stops propagation cannot hide a press). */
export function trackInputModality(doc: Document = document): () => void {
  const root = doc.documentElement;
  const set = (value: InputModality) => { if (root.getAttribute("data-input") !== value) root.setAttribute("data-input", value); };
  const onKey = (e: KeyboardEvent) => { if (!MODIFIERS.has(e.key)) set("keyboard"); };
  const onOver = (e: PointerEvent) => { if (e.pointerType && root.getAttribute("data-pointer") !== e.pointerType) root.setAttribute("data-pointer", e.pointerType); };
  const onPointer = (e: PointerEvent) => {
    set("pointer"); onOver(e);
    const control = e.target instanceof Element ? e.target.closest<HTMLElement>(CLICK_FOCUSABLE) : null;
    if (control && !control.matches(":disabled")) pressed.set(doc, new WeakRef(control)); else pressed.delete(doc);
  };
  // Not focus that goes to a box round the control (Safari's click): that leaves the control where focus belongs.
  const onFocus = (e: FocusEvent) => { const control = pressed.get(doc)?.deref(); if (!(control && e.target instanceof Node && e.target.contains(control))) pressed.delete(doc); };
  doc.addEventListener("keydown", onKey, true);
  doc.addEventListener("pointerdown", onPointer, true);
  doc.addEventListener("focusin", onFocus, true);
  doc.addEventListener("pointerover", onOver, { passive: true, capture: true });
  // iOS Safari applies `:active` (the press styles in styles.css) only on a page that listens for
  // `touchstart`; a pointer listener does not count. React happens to listen at its roots today; this
  // passive no-op says it outright, so a control answers a tap wherever it is rendered. Passive: it
  // never delays scrolling.
  doc.addEventListener("touchstart", noop, { passive: true, capture: true });
  return () => {
    doc.removeEventListener("keydown", onKey, true); doc.removeEventListener("pointerdown", onPointer, true);
    doc.removeEventListener("focusin", onFocus, true); pressed.delete(doc);
    doc.removeEventListener("pointerover", onOver, { capture: true });
    doc.removeEventListener("touchstart", noop, { capture: true });
  };
}
