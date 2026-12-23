import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";
import { useTranslation } from "./i18n/index.js";

/**
 * A short notice at the bottom (deleted, put back, copied), with Undo when it
 * can be undone. Gone after six seconds, unless the pointer or focus is on it.
 */
/** A notice; `undo` is its button. */
export interface Notice { key: number; text: string; undo?: () => void }
/** Kept until dismissed (or, with `retry`, until that works): an Undo that failed, a file quarantined. One per `id`. */
export interface StuckNotice { key: number; id: string; text: string; retry?: () => void; undo?: () => void }

const pill = "pointer-events-auto flex max-w-full min-w-0 items-center gap-2 rounded-full bg-foreground py-1 pr-1 pl-4 text-[13px] text-background shadow-lg";
const pillButton = "min-h-11 min-w-11 shrink-0 rounded-full px-3 font-semibold text-background transition-[background-color,scale] outline-none hover:bg-background/15 focus-visible:ring-2 focus-visible:ring-background/60";

export function Toast({ toast, onDone, stuck, onDismissStuck }: { toast: Notice | null; onDone: () => void; stuck: readonly StuckNotice[]; onDismissStuck: (id: string) => void }) {
  const { t } = useTranslation("common");
  // Held for one notice only (by its key): one that leaves while held (its Undo pressed) holds no other.
  const [pointerOn, setPointerOn] = useState<number | null>(null);
  const [focusOn, setFocusOn] = useState<number | null>(null);
  const held = !!toast && (pointerOn === toast.key || focusOn === toast.key);
  useEffect(() => {
    if (!toast || held) return;
    const timer = setTimeout(onDone, TOAST_MS);
    return () => clearTimeout(timer);
  }, [toast, held, onDone]);
  const undo = () => { const run = toast?.undo; onDone(); run?.(); };
  // ⌘Z (Ctrl+Z) undoes while the notice offers it, outside a text field.
  useEffect(() => {
    if (!toast?.undo) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== "z" || !(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.defaultPrevented) return;
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
      e.preventDefault();
      undo();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  return createPortal(<div role="status" aria-live="polite" className="pointer-events-none fixed inset-x-0 bottom-[calc(1.5rem+env(safe-area-inset-bottom))] z-50 flex flex-col items-center gap-2 px-4 max-phone:bottom-[calc(1rem+env(safe-area-inset-bottom))]">
    {stuck.map((notice) => <div key={notice.id} data-toast-stuck={notice.id} className={cn(pill, "motion-enter max-w-[min(100%,32rem)] rounded-2xl")}>
      <span className="min-w-0 flex-1 py-1.5 leading-snug break-words">{notice.text}</span>
      {notice.retry && <button type="button" data-press="control" onClick={notice.retry} className={pillButton}>{t("action.retry")}</button>}
      {notice.undo && <button type="button" data-press="control" onClick={() => { onDismissStuck(notice.id); notice.undo!(); }} className={pillButton}>{t("action.undo")}</button>}
      <button type="button" data-press="icon" aria-label={t("action.dismiss")} onClick={() => onDismissStuck(notice.id)} className={cn(pillButton, "grid place-items-center px-0")}>
        <X className="size-4" strokeWidth={2} aria-hidden="true" /></button>
    </div>)}
    {toast && <div key={toast.key} data-toast="" onPointerEnter={() => setPointerOn(toast.key)} onPointerLeave={() => setPointerOn(null)} onFocus={() => setFocusOn(toast.key)} onBlur={() => setFocusOn(null)}
      className={cn(pill, "motion-enter")}>
      <span className="min-w-0 truncate py-1">{toast.text}</span>
      {toast.undo && <button type="button" data-press="control" aria-keyshortcuts="Meta+Z Control+Z" onClick={undo} className={pillButton}>{t("action.undo")}</button>}
    </div>}
  </div>, document.body);
}
const TOAST_MS = 6000;
