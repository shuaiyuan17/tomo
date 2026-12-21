import { createContext, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Download, Pin, PinOff, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tip } from "@/components/ui/tooltip";
import { useTranslation } from "../i18n/index.js";
import { OPEN_OVERLAY } from "./shared.js";

/**
 * Choosing several files, as in Finder: ⌘ or Ctrl and a click adds or takes away one, Shift and a click
 * the run from the last one chosen, ⌘A (Ctrl+A) everything in the list, Escape none. On a touch screen
 * "Select" in an item's menu starts choosing: every row a checkbox, a tap chooses, Done ends it.
 * Paths are shelf paths; `order` is the rows shown: a folded batch's files are not in it, so ⌘A and
 * Shift never reach them, and folding a batch lets go of those chosen in it.
 */
export interface ShelfSelection {
  selected: ReadonlySet<string>;
  /** Choosing by taps (touch): every row is a checkbox. */
  selecting: boolean;
  /** A click on a row: true when it chose (a modifier, or while choosing) rather than open. */
  click: (path: string, e: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }) => boolean;
  start: (path: string) => void;
  clear: () => void;
}
export const ShelfSelectionContext = createContext<ShelfSelection>({ selected: new Set(), selecting: false, click: () => false, start: () => {}, clear: () => {} });

const NONE: ReadonlySet<string> = new Set();

/** The batches unfolded in one list (`list` names it: another folder or a search starts with all folded). */
export function useUnfolded(list: string): { open: ReadonlySet<string>; toggle: (batch: string) => void } {
  const [state, setState] = useState<{ list: string; open: ReadonlySet<string> }>({ list, open: NONE });
  const toggle = useCallback((batch: string) => setState((current) => {
    const next = new Set(current.list === list ? current.open : NONE);
    if (!next.delete(batch)) next.add(batch);
    return { list, open: next };
  }), [list]);
  return { open: state.list === list ? state.open : NONE, toggle };
}

export function useShelfSelection(order: readonly string[], active: boolean): ShelfSelection {
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [selecting, setSelecting] = useState(false);
  const anchor = useRef<string | null>(null);
  // What left the list (deleted, another folder, a search) is no longer chosen.
  useEffect(() => {
    setSelected((current) => { const kept = [...current].filter((path) => order.includes(path)); return kept.length === current.size ? current : new Set(kept); });
  }, [order]);
  const clear = useCallback(() => { setSelected(new Set()); setSelecting(false); anchor.current = null; }, []);
  const click = useCallback((path: string, e: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }) => {
    if (e.shiftKey && anchor.current && order.includes(anchor.current)) {
      const [from, to] = [order.indexOf(anchor.current), order.indexOf(path)].sort((a, b) => a - b) as [number, number];
      setSelected((current) => new Set([...current, ...order.slice(from, to + 1)]));
      return true;
    }
    if (selecting || e.metaKey || e.ctrlKey || e.shiftKey) {
      anchor.current = path;
      setSelected((current) => { const next = new Set(current); if (!next.delete(path)) next.add(path); return next; });
      return true;
    }
    if (selected.size) clear();
    return false;
  }, [order, selecting, selected, clear]);
  const start = useCallback((path: string) => { setSelecting(true); anchor.current = path; setSelected(new Set([path])); }, []);
  const any = selected.size > 0 || selecting;
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (e.defaultPrevented || target?.closest("input, textarea, [contenteditable]") || document.querySelector(OPEN_OVERLAY)) return;
      if (target && target !== document.body && !target.closest("#shelf")) return;
      if (e.key.toLowerCase() === "a" && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && order.length) { e.preventDefault(); setSelected(new Set(order)); return; }
      if (e.key === "Escape" && any) { e.preventDefault(); clear(); }
    };
    // Capturing, before the preview's own Escape (shelf-page.tsx): with files chosen, Escape lets them go first.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [active, order, any, clear]);
  return useMemo(() => ({ selected, selecting, click, start, clear }), [selected, selecting, click, start, clear]);
}

/** Above the list while anything is chosen: how many, then icons for what can be done to them all, then Done. */
export function ShelfSelectionBar({ count, selecting, allPinned, onDownload, onPin, onDelete, onDone }: {
  count: number; selecting: boolean; allPinned: boolean; onDownload: () => void; onPin?: () => void; onDelete?: () => void; onDone: () => void;
}) {
  const { t } = useTranslation("shelf");
  const icon = "size-8 rounded-lg text-muted-foreground hover:bg-foreground/[0.07] hover:text-foreground max-phone:size-9 pointer-coarse:size-9";
  const action = (label: string, onClick: () => void, children: React.ReactNode, extra?: Record<string, string>) =>
    <Tip label={label} side="bottom"><Button variant="ghost" size="icon" aria-label={label} onClick={onClick} className={icon} {...extra}>{children}</Button></Tip>;
  return <div role="toolbar" aria-label={t("select.bar")} data-shelf-selection="" className="motion-fade sticky top-0 z-10 -mx-2 mb-3 flex items-center gap-1 rounded-xl bg-muted/80 px-3 py-1.5 backdrop-blur">
    <span role="status" aria-live="polite" className="min-w-0 flex-1 truncate text-[13px] font-medium" data-shelf-selection-count="">{t("select.count", { count })}</span>
    {count > 0 && <>
      {action(t("select.download"), onDownload, <Download strokeWidth={1.75} />, { "data-shelf-selection-download": "" })}
      {onPin && action(allPinned ? t("select.unpin") : t("select.pin"), onPin, allPinned ? <PinOff strokeWidth={1.75} /> : <Pin strokeWidth={1.75} />, { "data-shelf-selection-pin": allPinned ? "off" : "on" })}
      {onDelete && action(t("select.delete"), onDelete, <Trash2 strokeWidth={1.75} />, { "data-shelf-selection-delete": "" })}
    </>}
    {selecting ? <Button variant="ghost" size="sm" onClick={onDone} data-shelf-selection-done="" className="h-8 rounded-lg px-2.5 text-[13px] font-semibold max-phone:h-9">{t("select.done")}</Button>
      : action(t("select.clear"), onDone, <X strokeWidth={1.75} />, { "data-shelf-selection-clear": "" })}
  </div>;
}
