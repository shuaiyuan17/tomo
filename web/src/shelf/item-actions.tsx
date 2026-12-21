import { createContext, useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, Download, Ellipsis, Link2, MessageCircleQuestion, Pin, PinOff, Trash2 } from "lucide-react";
import type { ShelfAsk } from "./ask.js";
import type { WebShelfItem } from "../../../src/web/protocol.js";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { ApiError } from "../api.js";
import { useTranslation } from "../i18n/index.js";
import { shelfHash, shelfPath } from "./route.js";

/**
 * What a Shelf item or folder offers beyond opening it: its menu (a button,
 * a right click, a long press), Pin, Delete with its confirmation, and the
 * short notice with Undo.
 */

/** "Delete “title”?" with what happens to it; a refusal is said in place, and the list read again. */
export function DeleteDialog({ item, onClose, onDelete, onGone }: { item: WebShelfItem | null; onClose: () => void; onDelete: (item: WebShelfItem) => Promise<void>; onGone: () => void }) {
  const { t } = useTranslation("shelf");
  const { t: common } = useTranslation("common");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The last item shown, so the card keeps its words while it fades out.
  const [shown, setShown] = useState(item);
  if (item && item !== shown) { setShown(item); setError(null); }
  const confirm = async () => {
    if (!item) return;
    setBusy(true);
    try { await onDelete(item); onClose(); }
    catch (e) {
      const code = e instanceof ApiError ? e.code : "";
      setError(code === "shelf_file_changed" ? t("error.changed") : code === "shelf_file_not_found" ? t("error.gone") : t("error.delete"));
      if (code === "shelf_file_changed" || code === "shelf_file_not_found") onGone();
    } finally { setBusy(false); }
  };
  return <AlertDialog open={!!item} busy={busy} onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
    <AlertDialogContent data-shelf-delete-dialog="">
      <AlertDialogHeader>
        <AlertDialogTitle>{t("deleteDialog.title", { title: shown?.title ?? "" })}</AlertDialogTitle>
        <AlertDialogDescription>{t("deleteDialog.body")}</AlertDialogDescription>
      </AlertDialogHeader>
      {error !== null && <Alert variant="destructive"><AlertCircle aria-hidden="true" /><AlertDescription>{error}</AlertDescription></Alert>}
      <AlertDialogFooter>
        <AlertDialogCancel>{common("action.cancel")}</AlertDialogCancel>
        <AlertDialogAction disabled={busy || error !== null} onClick={() => void confirm()} className="bg-destructive text-primary-foreground hover:bg-destructive/90">
          {busy ? t("deleteDialog.working") : t("deleteDialog.action")}</AlertDialogAction>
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
  canDelete: boolean; askDelete: (item: WebShelfItem) => void; notify: (text: string) => void;
  canPin: boolean; pinned: ReadonlySet<string>; pin: (path: string, pinned: boolean) => Promise<void>;
  /** "Ask about this": to the owner's conversation, the file in its composer (absent: no owner conversation). */
  ask?: (ask: ShelfAsk) => void;
}
export const ShelfActionsContext = createContext<ShelfActions>({ canDelete: false, askDelete: () => {}, notify: () => {}, canPin: false, pinned: new Set(), pin: async () => {} });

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
      if (e.pointerType !== "touch") return;
      fired.current = false;
      start.current = { x: e.clientX, y: e.clientY };
      timer.current = setTimeout(() => { fired.current = true; start.current = null; onLong(); }, LONG_PRESS_MS);
    },
    onPointerMove: (e: React.PointerEvent) => { if (start.current && Math.hypot(e.clientX - start.current.x, e.clientY - start.current.y) > 8) cancel(); },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onClickCapture: (e: React.MouseEvent) => { if (fired.current) { fired.current = false; e.preventDefault(); e.stopPropagation(); } },
    onContextMenu: (e: React.MouseEvent) => { e.preventDefault(); cancel(); onLong(); },
  };
}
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
    const url = `${window.location.origin}${window.location.pathname}${shelfHash(item.name, item.folder ?? null)}`;
    try { await navigator.clipboard.writeText(url); actions.notify(t("toast.copied")); } catch { actions.notify(t("toast.copyFailed")); }
  };
  const row = "rounded-lg py-1.5 text-[13px]";
  return <DropdownMenu modal={false} open={open} onOpenChange={onOpen}>
    <DropdownMenuTrigger asChild>
      <button type="button" data-press="icon" aria-label={t("actions.more", { title: item.title })} data-shelf-more=""
        className={cn("absolute grid size-7 place-items-center rounded-md text-muted-foreground opacity-0 transition-[opacity,scale] group-hover:opacity-100 hover:bg-foreground/[0.07] hover:text-foreground focus-visible:opacity-100 data-[state=open]:opacity-100 pointer-coarse:pointer-events-none pointer-coarse:opacity-0",
          className)}>
        <Ellipsis className="size-4" strokeWidth={1.75} /></button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" className="w-48 rounded-xl p-1" onCloseAutoFocus={(e) => { if (!document.activeElement || document.activeElement === document.body) return; e.preventDefault(); }}>
      {actions.ask && <><DropdownMenuItem className={row} data-shelf-ask="" onSelect={() => actions.ask?.({ path: shelfPath(item), title: item.title })}>
        <MessageCircleQuestion strokeWidth={1.75} />{t("actions.ask")}</DropdownMenuItem><DropdownMenuSeparator /></>}
      <DropdownMenuItem className={row} onSelect={onDownload}><Download strokeWidth={1.75} />{t("actions.download")}</DropdownMenuItem>
      <DropdownMenuItem className={row} onSelect={() => void copyLink()}><Link2 strokeWidth={1.75} />{t("actions.copyLink")}</DropdownMenuItem>
      {actions.canPin && <PinItem path={shelfPath(item)} className={row} />}
      {actions.canDelete && <>
        <DropdownMenuSeparator />
        <DropdownMenuItem className={row} variant="destructive" data-shelf-delete="" onSelect={() => actions.askDelete(item)}><Trash2 strokeWidth={1.75} />{t("actions.delete")}</DropdownMenuItem>
      </>}
    </DropdownMenuContent>
  </DropdownMenu>;
}

/**
 * A short notice at the bottom (deleted, put back, copied), with Undo when it
 * can be undone. Gone after six seconds, unless the pointer or focus is on it.
 */
export function ShelfToast({ toast, onDone }: { toast: { key: number; text: string; undo?: () => void } | null; onDone: () => void }) {
  const { t } = useTranslation("shelf");
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!toast || held) return;
    const timer = setTimeout(onDone, TOAST_MS);
    return () => clearTimeout(timer);
  }, [toast, held, onDone]);
  return createPortal(<div role="status" aria-live="polite" className="pointer-events-none fixed inset-x-0 bottom-6 z-50 flex justify-center px-4 max-phone:bottom-4">
    {toast && <div key={toast.key} data-shelf-toast="" onPointerEnter={() => setHeld(true)} onPointerLeave={() => setHeld(false)} onFocus={() => setHeld(true)} onBlur={() => setHeld(false)}
      className="motion-enter pointer-events-auto flex max-w-full min-w-0 items-center gap-3 rounded-full bg-foreground py-2 pr-2 pl-4 text-[13px] text-background shadow-lg">
      <span className="min-w-0 truncate">{toast.text}</span>
      {toast.undo && <button type="button" data-press="control" onClick={() => { const undo = toast.undo; onDone(); undo?.(); }}
        className="shrink-0 rounded-full px-2.5 py-1 font-semibold text-background transition-[background-color,scale] outline-none hover:bg-background/15 focus-visible:ring-2 focus-visible:ring-background/60">{t("toast.undo")}</button>}
    </div>}
  </div>, document.body);
}
const TOAST_MS = 6000;
