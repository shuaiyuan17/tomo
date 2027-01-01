import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { MessageCircleQuestion } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { cutQuote } from "../../src/shelf/quote.js";
import { frameSelection, type Selected } from "./frame-selection.js";

/** The button a selection brings up, and what it does with the passage. */
export interface SelectionAction { label: string; act: (text: string) => void }

/** A selection still being made by touch keeps changing: its button waits for it to rest. */
const SETTLE_MS = 180;
/** From the selection to the button, and the least room the button needs. */
const GAP = 8, ROOM = 44;

/**
 * Something to read in which a selected passage brings up one button: text of
 * the app's own (`scroller`: the look of the box it scrolls in), or a Shelf
 * page's frame, which tells of its selection by message (frame-selection.ts).
 * The button is the app's, over the text or outside the frame, and only a
 * press on it does anything.
 *
 * With a pointer it stands by the selection. On touch it stands at the foot
 * of the box: the system's own menu and handles are at the selection.
 * It comes after the text in the document, so Tab from the text reaches it.
 */
export function SelectionArea({ label, act, className, scroller, children }: Partial<SelectionAction> & { className?: string; scroller?: string; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const text = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<Selected | null>(null);
  const on = !!act;
  useEffect(() => {
    if (!on || !box.current) return;
    return scroller === undefined ? watchFrame(box.current, setSelected) : watchText(box.current, text.current!, setSelected);
  }, [on, scroller]);
  const selectAll = (event: ReactKeyboardEvent) => {
    if (event.key.toLowerCase() !== "a" || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || !text.current) return;
    event.preventDefault();
    window.getSelection()?.selectAllChildren(text.current);
  };
  return <div ref={box} className={cn("relative flex size-full min-h-0 flex-1 flex-col", className)}>
    {scroller === undefined ? children : <div ref={text} tabIndex={on ? 0 : undefined} onKeyDown={on ? selectAll : undefined} data-selection-text=""
      className={cn("min-h-0 flex-1 select-text outline-none focus-visible:ring-2 focus-visible:ring-ring/60", scroller)}>{children}</div>}
    {act && label && selected && <SelectionButton label={label} selected={selected} box={box.current} onPress={() => act(cutQuote(selected.text))} />}
  </div>;
}

const byTouch = () => document.documentElement.dataset.pointer === "touch" || window.matchMedia("(pointer: coarse)").matches;

function SelectionButton({ label, selected: { rect }, box, onPress }: { label: string; selected: Selected; box: HTMLElement | null; onPress: () => void }) {
  const button = useRef<HTMLButtonElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    if (!button.current || !box) return;
    const width = box.clientWidth, height = box.clientHeight, own = button.current.offsetWidth, tall = button.current.offsetHeight;
    const within = (value: number, most: number) => Math.max(GAP, Math.min(value, most - GAP));
    if (byTouch()) { setPlace({ left: (width - own) / 2, top: height - tall - 2 * GAP }); return; }
    // Scrolled away with its passage.
    if (rect.bottom < 0 || rect.top > height) { setPlace(null); return; }
    const top = rect.top >= ROOM ? rect.top - tall - GAP : rect.bottom + tall + GAP <= height ? rect.bottom + GAP : height - tall - GAP;
    setPlace({ left: within((rect.left + rect.right - own) / 2, width - own), top: within(top, height - tall) });
  }, [rect, box]);
  return <Button ref={button} type="button" variant="inverse" size="sm" data-selection-ask="" onClick={onPress}
    // A press takes neither the focus nor the selection from the text.
    onPointerDown={(event) => event.preventDefault()} onMouseDown={(event) => event.preventDefault()}
    style={{ left: place?.left ?? 0, top: place?.top ?? 0, visibility: place ? "visible" : "hidden" }}
    className="motion-fade absolute z-10 shadow-md select-none pointer-coarse:h-11 pointer-coarse:px-4 [-webkit-touch-callout:none]">
    <MessageCircleQuestion strokeWidth={1.75} aria-hidden="true" />{label}</Button>;
}

/** What is selected inside `text`, by the corner of `box`; nothing when the selection reaches outside it. */
function selectedIn(box: HTMLElement, text: HTMLElement): Selected | null {
  const selection = window.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0), words = selection.toString();
  if (!text.contains(range.commonAncestorContainer) || !words.trim()) return null;
  const at = range.getBoundingClientRect(), from = box.getBoundingClientRect();
  return { text: words, rect: { left: at.left - from.left, top: at.top - from.top, right: at.right - from.left, bottom: at.bottom - from.top } };
}

/** Lets go of a selection made inside `root`: whether there was one. */
export function clearSelectionIn(root: HTMLElement | null): boolean {
  const selection = window.getSelection();
  if (!root || !selection?.rangeCount || selection.isCollapsed || !root.contains(selection.getRangeAt(0).commonAncestorContainer)) return false;
  selection.removeAllRanges();
  return true;
}

function watchText(box: HTMLElement, text: HTMLElement, tell: (selected: Selected | null) => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined, held = false;
  const read = () => tell(selectedIn(box, text));
  const soon = (wait: number) => { clearTimeout(timer); timer = setTimeout(read, wait); };
  const changed = () => {
    // Gone, it takes its button with it at once; one still being dragged out waits for the button to be let go.
    if (window.getSelection()?.isCollapsed) { clearTimeout(timer); tell(null); } else if (!held) soon(byTouch() ? SETTLE_MS : 0);
  };
  const down = (event: PointerEvent) => { held = event.pointerType === "mouse"; };
  const up = () => { held = false; soon(0); };
  const moved = () => { if (!held) read(); };
  const resized = new ResizeObserver(moved);
  resized.observe(box);
  document.addEventListener("selectionchange", changed);
  text.addEventListener("pointerdown", down);
  text.addEventListener("scroll", moved, { passive: true });
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", up);
  return () => {
    clearTimeout(timer);
    resized.disconnect();
    document.removeEventListener("selectionchange", changed);
    text.removeEventListener("pointerdown", down);
    text.removeEventListener("scroll", moved);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", up);
  };
}

/** Only this frame's own window is heard; how often it speaks costs one render a frame at most. */
function watchFrame(box: HTMLElement, tell: (selected: Selected | null) => void): () => void {
  let waiting = 0, latest: Selected | null = null;
  const onMessage = (event: MessageEvent) => {
    const frame = box.querySelector("iframe");
    if (!frame?.contentWindow || event.source !== frame.contentWindow) return;
    const said = frameSelection(event.data);
    if (said === undefined) return;
    latest = said;
    waiting ||= requestAnimationFrame(() => { waiting = 0; tell(latest); });
  };
  window.addEventListener("message", onMessage);
  return () => { cancelAnimationFrame(waiting); window.removeEventListener("message", onMessage); };
}
