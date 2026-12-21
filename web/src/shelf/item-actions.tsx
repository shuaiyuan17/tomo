import { createContext, useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, CircleCheck, Download, Ellipsis, Link2, MessageCircleQuestion, Pin, PinOff, Trash2, X } from "lucide-react";
import type { ShelfAsk } from "./ask.js";
import type { WebShelfItem } from "../../../src/web/protocol.js";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { ApiError } from "../api.js";
import { useTranslation } from "../i18n/index.js";
import { formatList } from "../i18n/format.js";
import { useAgentName } from "../agent-name.js";
import { shelfHash, shelfPath } from "./route.js";
import { folderDeletable, type ShelfDeleteTarget } from "./bulk.js";

/**
 * What a Shelf item or folder offers beyond opening it: its menu (a button,
 * a right click, a long press), Pin, Delete with its confirmation, and the
 * short notice with Undo.
 */

/** How many files a delete of several names before "and others". */
const DIALOG_NAMES = 3;

/**
 * "Delete “title”?" (or so many files, or a folder and its files) with what happens to them. One file's
 * refusal is said in place, and the list read again; several are tried one by one, the count shown as they go.
 */
export function DeleteDialog({ target, onClose, onDelete, onGone }: {
  target: ShelfDeleteTarget | null; onClose: () => void; onDelete: (target: ShelfDeleteTarget, progress: (done: number) => void) => Promise<void>; onGone: () => void;
}) {
  const { t } = useTranslation("shelf");
  const { t: common } = useTranslation("common");
  const agent = useAgentName();
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(0);
  // `stale`: the file changed or went, so deleting it again cannot work; any other failure can be tried again.
  const [error, setError] = useState<{ text: string; stale: boolean } | null>(null);
  // The last target shown, so the card keeps its words while it fades out; each opening starts without an error.
  const [shown, setShown] = useState(target);
  const [last, setLast] = useState(target);
  if (target !== last) { setLast(target); if (target) { setShown(target); setError(null); setDone(0); } }
  const count = shown?.items.length ?? 0;
  const folder = shown?.folder;
  const tooBig = !!folder && !folderDeletable(folder);
  const confirm = async () => {
    if (!target) return;
    setBusy(true);
    setError(null);
    try { await onDelete(target, setDone); onClose(); }
    catch (e) {
      const code = e instanceof ApiError ? e.code : "";
      const stale = code === "shelf_file_changed" || code === "shelf_file_not_found";
      setError({ text: code === "shelf_file_changed" ? t("error.changed") : code === "shelf_file_not_found" ? t("error.gone") : t("error.delete"), stale });
      if (stale) onGone();
    } finally { setBusy(false); }
  };
  const title = folder ? t("deleteDialog.folder", { name: folder.name }) : count === 1 ? t("deleteDialog.title", { title: shown?.items[0]?.title ?? "" }) : t("deleteDialog.many", { count });
  const body = folder ? t("deleteDialog.folderBody", { count }) : count === 1 ? t("deleteDialog.body") : t("deleteDialog.manyBody");
  // More than one: which ones, not only how many (the first few, then how many in all).
  const listed = shown?.items.slice(0, DIALOG_NAMES).map((item) => `“${item.title}”`) ?? [];
  const names = count > 1 ? (count > DIALOG_NAMES
    ? t("deleteDialog.namesMore", { names: formatList(listed, "unit"), count })
    : formatList(listed)) : null;
  return <AlertDialog open={!!target} busy={busy} onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
    <AlertDialogContent data-shelf-delete-dialog="">
      <AlertDialogHeader>
        <AlertDialogTitle>{title}</AlertDialogTitle>
        {names && <p data-shelf-delete-names="" className="m-0 text-[13px] break-words text-foreground">{names}</p>}
        <AlertDialogDescription>{body}</AlertDialogDescription>
      </AlertDialogHeader>
      {(error !== null || tooBig) && <Alert variant="destructive"><AlertCircle aria-hidden="true" /><AlertDescription>{tooBig ? t("deleteDialog.folderTooBig", { agent }) : error?.text}</AlertDescription></Alert>}
      {/* Cancel is the strong one (on a phone, on top); Delete is red text in an outline, as iOS draws a destructive choice. */}
      <AlertDialogFooter className="flex-col">
        <AlertDialogCancel variant="default" data-shelf-delete-cancel="">{common("action.cancel")}</AlertDialogCancel>
        <AlertDialogAction variant="outline" disabled={busy || tooBig || !!error?.stale} onClick={() => void confirm()} data-shelf-delete-confirm=""
          className="border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive">
          {busy ? (count > 1 || folder ? t("deleteDialog.progress", { done, count }) : t("deleteDialog.working")) : t("deleteDialog.action")}</AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>;
}

/** Pin to the top, or Unpin, in an item's or a folder's menu. */
export function PinItem({ path, className }: { path: string; className: string }) {
  const { t } = useTranslation("shelf");
  const actions = useContext(ShelfActionsContext);
  const pinned = actions.pinned.has(path);
  return <DropdownMenuItem className={className} data-shelf-pin={pinned ? "off" : "on"} onSelect={() => void actions.pin(path, !pinned)}>
    {pinned ? <PinOff strokeWidth={1.75} /> : <Pin strokeWidth={1.75} />}{pinned ? t("actions.unpin") : t("actions.pin")}</DropdownMenuItem>;
}

/**
 * What an item's menu does beyond the item itself: delete (with the page's confirmation), a short notice,
 * and pins (`pinned`: shelf paths, a folder's ending with a slash).
 */
export interface ShelfActions {
  canDelete: boolean; askDelete: (target: ShelfDeleteTarget) => void; notify: (text: string) => void;
  /** The files chosen (selection.tsx), in list order: Delete on any row deletes these while there are some. */
  chosen: readonly WebShelfItem[];
  /** "Select" in an item's menu: choosing by taps begins with it (selection.tsx). */
  select?: (path: string) => void;
  canPin: boolean; pinned: ReadonlySet<string>; pin: (path: string, pinned: boolean) => Promise<void>;
  /** "Ask about this": to the owner's conversation, the file in its composer (absent: no owner conversation). */
  ask?: (ask: ShelfAsk) => void;
  /** The origin a copied link names (the Tailscale Serve address when the server has one), else this page's. */
  linkOrigin?: string;
}
export const ShelfActionsContext = createContext<ShelfActions>({ canDelete: false, askDelete: () => {}, chosen: [], notify: () => {}, canPin: false, pinned: new Set(), pin: async () => {} });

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
      if (!inThisRow(e) || e.pointerType !== "touch") return;
      start.current = { x: e.clientX, y: e.clientY };
      timer.current = setTimeout(() => { fired.current = true; start.current = null; onLong(); }, LONG_PRESS_MS);
    },
    onPointerMove: (e: React.PointerEvent) => { if (start.current && Math.hypot(e.clientX - start.current.x, e.clientY - start.current.y) > 8) cancel(); },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onClickCapture: (e: React.MouseEvent) => { if (fired.current && inThisRow(e)) { fired.current = false; e.preventDefault(); e.stopPropagation(); } },
    onContextMenu: (e: React.MouseEvent) => { if (!inThisRow(e)) return; e.preventDefault(); cancel(); onLong(); },
  };
}

/**
 * React passes events from a portal (the file overlay, the picture viewer, a menu) up through the row that
 * rendered it: only an event from the row's own DOM is the row's.
 */
const inThisRow = (e: React.SyntheticEvent) => e.target instanceof Node && e.currentTarget.contains(e.target);
const LONG_PRESS_MS = 450;

/**
 * An item's menu: Download, Copy link (to this item in the app; it opens only
 * where the owner is signed in), then Delete when the server can. Its button
 * shows on hover and keyboard focus; on a touch screen a long press opens it
 * (the button stays for assistive technology).
 */
export function ShelfItemMenu({ item, open, onOpen, onDownload, className }: { item: WebShelfItem; open: boolean; onOpen: (open: boolean) => void; onDownload: () => void; className: string }) {
  const { t } = useTranslation("shelf");
  const actions = useContext(ShelfActionsContext);
  const copyLink = async () => {
    const url = `${actions.linkOrigin ?? window.location.origin}${window.location.pathname}${shelfHash(item.name, item.folder ?? null)}`;
    let copied: boolean;
    try { await navigator.clipboard.writeText(url); copied = true; } catch { copied = copyBySelection(url); }
    actions.notify(copied ? t("toast.copied") : t("toast.copyFailed"));
  };
  const row = "rounded-lg py-1.5 text-[13px]";
  return <DropdownMenu modal={false} open={open} onOpenChange={onOpen}>
    <DropdownMenuTrigger asChild>
      <button type="button" data-press="icon" aria-label={t("actions.more", { title: item.title })} data-shelf-more=""
        className={cn("absolute grid size-7 place-items-center rounded-md text-muted-foreground opacity-0 transition-[opacity,scale] group-hover:opacity-100 hover:bg-foreground/[0.07] hover:text-foreground focus-visible:opacity-100 data-[state=open]:opacity-100 pointer-coarse:pointer-events-none pointer-coarse:opacity-0 pointer-coarse:focus-visible:opacity-100 pointer-coarse:data-[state=open]:opacity-100",
          className)}>
        <Ellipsis className="size-4" strokeWidth={1.75} /></button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" className="w-48 rounded-xl p-1" onCloseAutoFocus={(e) => { if (!document.activeElement || document.activeElement === document.body) return; e.preventDefault(); }}>
      {actions.ask && <><DropdownMenuItem className={row} data-shelf-ask="" onSelect={() => actions.ask?.({ path: shelfPath(item), title: item.title })}>
        <MessageCircleQuestion strokeWidth={1.75} />{t("actions.ask")}</DropdownMenuItem><DropdownMenuSeparator /></>}
      <DropdownMenuItem className={row} onSelect={onDownload}><Download strokeWidth={1.75} />{t("actions.download")}</DropdownMenuItem>
      <DropdownMenuItem className={row} onSelect={() => void copyLink()}><Link2 strokeWidth={1.75} />{t("actions.copyLink")}</DropdownMenuItem>
      {actions.canPin && <PinItem path={shelfPath(item)} className={row} />}
      {actions.select && <DropdownMenuItem className={row} data-shelf-select="" onSelect={() => actions.select?.(shelfPath(item))}><CircleCheck strokeWidth={1.75} />{t("select.action")}</DropdownMenuItem>}
      {actions.canDelete && <>
        <DropdownMenuSeparator />
        <DropdownMenuItem className={row} variant="destructive" data-shelf-delete="" onSelect={() => actions.askDelete({ items: [item] })}><Trash2 strokeWidth={1.75} />{t("actions.delete")}</DropdownMenuItem>
      </>}
    </DropdownMenuContent>
  </DropdownMenu>;
}

/** Where the Clipboard API is refused (an insecure origin, an older WebView): the old way, a selection and the copy command. */
function copyBySelection(text: string): boolean {
  const area = document.createElement("textarea");
  area.value = text;
  area.readOnly = true;
  area.className = "fixed top-0 left-0 size-px opacity-0";
  const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  document.body.append(area);
  area.select();
  let copied = false;
  try { copied = document.execCommand("copy"); } catch { /* refused too */ }
  area.remove();
  before?.focus();
  return copied;
}

/**
 * A short notice at the bottom (deleted, put back, copied), with Undo when it
 * can be undone. Gone after six seconds, unless the pointer or focus is on it.
 */
/** A notice; `undo` is its button (Undo, or Try again with `retry`). */
/** A notice; `undo` is its button. */
export interface ShelfNotice { key: number; text: string; undo?: () => void }
/** Kept until dismissed (or, with `retry`, until that works): an Undo that failed, a file quarantined. One per trash `id`. */
export interface ShelfStuckNotice { key: number; id: string; text: string; retry?: () => void; undo?: () => void }

const pill = "pointer-events-auto flex max-w-full min-w-0 items-center gap-2 rounded-full bg-foreground py-1 pr-1 pl-4 text-[13px] text-background shadow-lg";
const pillButton = "min-h-11 min-w-11 shrink-0 rounded-full px-3 font-semibold text-background transition-[background-color,scale] outline-none hover:bg-background/15 focus-visible:ring-2 focus-visible:ring-background/60";

export function ShelfToast({ toast, onDone, stuck, onDismissStuck }: { toast: ShelfNotice | null; onDone: () => void; stuck: readonly ShelfStuckNotice[]; onDismissStuck: (id: string) => void }) {
  const { t } = useTranslation("shelf");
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
    {stuck.map((notice) => <div key={notice.id} data-shelf-toast-stuck={notice.id} className={cn(pill, "motion-enter max-w-[min(100%,32rem)] rounded-2xl")}>
      <span className="min-w-0 flex-1 py-1.5 leading-snug break-words">{notice.text}</span>
      {notice.retry && <button type="button" data-press="control" onClick={notice.retry} className={pillButton}>{t("toast.retry")}</button>}
      {notice.undo && <button type="button" data-press="control" onClick={() => { onDismissStuck(notice.id); notice.undo!(); }} className={pillButton}>{t("toast.undo")}</button>}
      <button type="button" data-press="icon" aria-label={t("toast.dismiss")} onClick={() => onDismissStuck(notice.id)} className={cn(pillButton, "grid place-items-center px-0")}>
        <X className="size-4" strokeWidth={2} aria-hidden="true" /></button>
    </div>)}
    {toast && <div key={toast.key} data-shelf-toast="" onPointerEnter={() => setPointerOn(toast.key)} onPointerLeave={() => setPointerOn(null)} onFocus={() => setFocusOn(toast.key)} onBlur={() => setFocusOn(null)}
      className={cn(pill, "motion-enter")}>
      <span className="min-w-0 truncate py-1">{toast.text}</span>
      {toast.undo && <button type="button" data-press="control" aria-keyshortcuts="Meta+Z Control+Z" onClick={undo} className={pillButton}>{t("toast.undo")}</button>}
    </div>}
  </div>, document.body);
}
const TOAST_MS = 6000;
