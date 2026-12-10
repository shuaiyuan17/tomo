import { useCallback, useEffect, useRef, useState, type ComponentType } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, AppWindow, ArrowLeft, Download, File as FileIcon, FileSpreadsheet, FileText, Image as ImageIcon, Library, Presentation, RefreshCw, ScrollText } from "lucide-react";
import type { ShelfKind } from "../../../src/shelf/files.js";
import type { WebShelf, WebShelfItem } from "../../../src/web/protocol.js";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { registerNamespace, useTranslation } from "../i18n/index.js";
import { shelf as enShelf } from "../i18n/catalogs/en/shelf.js";
import { shelf as zhShelf } from "../i18n/catalogs/zh-Hans/shelf.js";
import { formatDate, formatRelative } from "../i18n/format.js";
import { useAgentName } from "../agent-name.js";
import { Lightbox, saveBlob, useFileOpener } from "../message-body.js";
import { onResume } from "../resume.js";
import { useResource } from "../study-data.js";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia } from "@/components/ui/empty";
import { useNow } from "../use-now.js";
import { shelfHash } from "./route.js";

registerNamespace("shelf", enShelf, zhShelf);

/** The Study's card surface (study-ui.ts), restated so this chunk does not pull the Study's in. */
const card = "rounded-xl border bg-card shadow-xs";

/** Keys this file picks at runtime, from a literal map (tests/i18n-catalogs.test.ts). */
// i18n-dynamic: shelf:kind.*

/** The route that serves a shelf file: bytes to a fetch, a sandboxed page to the iframe below. */
export const shelfFileUrl = (name: string) => `/api/v1/shelf/file?name=${encodeURIComponent(name)}`;
/**
 * The iframe's sandbox. The response carries the same one in its CSP; never
 * allow-same-origin, which would hand the page the app's origin (its cookie,
 * every API).
 */
export const SHELF_FRAME_SANDBOX = "allow-scripts allow-forms allow-modals";

const ICONS: Record<ShelfKind, ComponentType<{ className?: string; strokeWidth?: number }>> = {
  page: AppWindow, markdown: ScrollText, text: FileText, pdf: FileText, image: ImageIcon,
  slides: Presentation, document: FileText, spreadsheet: FileSpreadsheet, file: FileIcon,
};
/** A soft tint per kind, from the palette's syntax tokens (set for both themes): kinds apart at a glance, without shouting. Literal classes: Tailwind finds them by reading this file. */
const NEUTRAL = "bg-foreground/[0.06] text-muted-foreground";
const TINTS: Record<ShelfKind, string> = {
  page: "bg-[color-mix(in_oklab,var(--tok-fn)_14%,transparent)] text-(--tok-fn)",
  markdown: "bg-[color-mix(in_oklab,var(--tok-str)_14%,transparent)] text-(--tok-str)",
  text: NEUTRAL,
  pdf: "bg-[color-mix(in_oklab,var(--tok-del)_14%,transparent)] text-(--tok-del)",
  image: "bg-[color-mix(in_oklab,var(--tok-type)_14%,transparent)] text-(--tok-type)",
  slides: "bg-[color-mix(in_oklab,var(--tok-num)_14%,transparent)] text-(--tok-num)",
  document: "bg-[color-mix(in_oklab,var(--tok-kw)_14%,transparent)] text-(--tok-kw)",
  spreadsheet: "bg-[color-mix(in_oklab,var(--tok-add)_14%,transparent)] text-(--tok-add)",
  file: NEUTRAL,
};
const IMAGE_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", heic: "image/heic" };

/**
 * The Shelf: what Tomo made for the owner (`~/.tomo/workspace/shelf/`, one
 * file each), as a grid of cards, newest first. Read-only: removing or
 * renaming is asked of Tomo in the chat. The list is read again when the
 * page opens and when the tab comes back to the front; there is no live event.
 *
 * Opening: a page (.html) fills the view in a sandboxed iframe (`#shelf/<name>`);
 * Markdown, text and PDF open as chat attachments do; a picture in the
 * Lightbox; anything else (Word, PowerPoint, Excel) is downloaded.
 */
export function ShelfPage({ name, inert }: { name: string | null; inert: boolean }) {
  const { t } = useTranslation("shelf");
  const [reload, setReload] = useState(0);
  useEffect(() => onResume(() => setReload((n) => n + 1)), []);
  const [resource, refresh] = useResource<WebShelf>("/shelf", reload);
  const [spinning, setSpinning] = useState(false);
  const items = resource.state === "ready" ? resource.value.items : undefined;
  const item = name && items ? items.find((i) => i.name === name) : undefined;
  if (name && item?.kind === "page") return <PageView item={item} inert={inert} />;
  return <main id="shelf" tabIndex={-1} inert={inert} data-testid="shelf"
    className="mx-auto flex min-h-0 w-full max-w-[1040px] min-w-0 flex-1 flex-col px-10 pt-2 outline-none max-overlay:px-6 max-[800px]:px-5 max-phone:px-4 max-phone:pt-1">
    <div className="flex items-center gap-2 border-b pb-1">
      <h1 className="m-0 min-w-0 flex-1 truncate px-0.5 text-[13px] font-medium text-muted-foreground">
        {items ? t("count", { count: items.length }) : t("label")}</h1>
      <Tip label={t("refresh")} side="bottom">
        <Button variant="ghost" size="icon" aria-label={t("refresh")} onClick={() => { setSpinning(true); refresh(); }}
          className="size-8 shrink-0 rounded-lg text-muted-foreground max-phone:size-9 pointer-coarse:size-9 hover:bg-foreground/[0.07] hover:text-foreground [&_svg:not([class*='size-'])]:size-4">
          <RefreshCw strokeWidth={1.75} className={cn(spinning && "animate-spin")} onAnimationIteration={() => setSpinning(false)} /></Button>
      </Tip>
    </div>
    <div className="min-h-0 flex-1 overflow-y-auto pt-5 pb-10 [scrollbar-color:var(--scrollbar)_transparent] [scrollbar-width:thin]">
      {resource.state === "loading" && <ShelfSkeleton />}
      {resource.state === "error" && <Alert variant="destructive"><AlertCircle aria-hidden="true" />
        <AlertDescription>{resource.code === "shelf_unreadable" ? t("error.unreadable") : t("error.other")}</AlertDescription></Alert>}
      {items && name && !item && <p role="status" className="m-0 mb-4 rounded-lg border bg-muted/40 px-3 py-2 text-[13px] text-muted-foreground">{t("missing", { name })}</p>}
      {items && !items.length && <Empty className={card}><EmptyHeader><EmptyMedia variant="icon"><Library strokeWidth={1.75} /></EmptyMedia><EmptyDescription><EmptyText /></EmptyDescription></EmptyHeader></Empty>}
      {items && items.length > 0 && <ul aria-label={t("label")} className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(232px,1fr))] gap-3 p-0 max-phone:grid-cols-1 max-phone:gap-2">
        {items.map((entry, index) => <li key={entry.name} className="motion-enter flex" style={{ animationDelay: `${Math.min(index, 12) * 24}ms` }}>
          <ShelfCard item={entry} autoOpen={entry.name === name} /></li>)}
      </ul>}
    </div>
  </main>;
}

function EmptyText() {
  const { t } = useTranslation("shelf");
  const agent = useAgentName();
  return <>{t("empty", { agent })}</>;
}

function ShelfSkeleton() {
  return <div className="grid grid-cols-[repeat(auto-fill,minmax(232px,1fr))] gap-3 max-phone:grid-cols-1" aria-hidden="true">
    {Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-[92px] rounded-xl" />)}</div>;
}

/** "3 hours ago" under a day; a date after that. */
function useUpdated(at: number): string {
  const now = useNow(true);
  const age = now - at;
  return age < 86_400_000 && age > -60_000 ? formatRelative(-Math.max(0, age)) : formatDate(at, { month: "short", day: "numeric", ...(new Date(at).getFullYear() !== new Date(now).getFullYear() ? { year: "numeric" } : {}) });
}

/**
 * One item. A page opens at its own address (`#shelf/<name>`); Markdown,
 * text, PDF and pictures open in place; the rest downloads. `autoOpen`: the
 * address named it (`#shelf/<name>`), so a preview opens as the list arrives.
 */
function ShelfCard({ item, autoOpen }: { item: WebShelfItem; autoOpen: boolean }) {
  const { t } = useTranslation("shelf");
  const url = shelfFileUrl(item.name);
  // Closing a preview opened by its address puts the list's address back (replacing it: Back then leaves the Shelf),
  // and says so, as replaceState alone does not: the route follows, and the same link opens it again.
  const backToList = useCallback(() => {
    if (window.location.hash === shelfHash()) return;
    history.replaceState(null, "", shelfHash());
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  }, []);
  const file = useFileOpener(item.name, url, backToList);
  const [picture, setPicture] = useState<string | undefined>();
  const Icon = ICONS[item.kind];
  const updated = useUpdated(item.updatedAt);
  // Which opening a read belongs to: one dismissed meanwhile (Back) shows nothing when it lands.
  const pictureOpening = useRef(0);
  const openPicture = async () => {
    const mine = ++pictureOpening.current;
    try {
      const blob = await file.read();
      if (pictureOpening.current !== mine) return;
      const ext = /\.([a-z0-9]+)$/i.exec(item.name)?.[1]?.toLowerCase() ?? "";
      setPicture(URL.createObjectURL(new Blob([blob], { type: IMAGE_TYPES[ext] ?? "application/octet-stream" })));
      file.setFailed(false);
    } catch { if (pictureOpening.current === mine) file.setFailed(true); }
  };
  const closePicture = () => { pictureOpening.current++; if (picture) URL.revokeObjectURL(picture); setPicture(undefined); backToList(); };
  const open = () => {
    if (item.kind === "page") { window.location.hash = shelfHash(item.name); return; }
    if (item.kind === "image") { void openPicture(); return; }
    void file.open();
  };
  // Opened once by its address; a PDF or a download needs a click (a browser refuses them unasked).
  const opened = useRef(false);
  useEffect(() => {
    // The address left this item (Back, another item): what it opened closes with it.
    if (!autoOpen) {
      if (opened.current) { file.dismiss(); pictureOpening.current++; setPicture((src) => { if (src) URL.revokeObjectURL(src); return undefined; }); }
      opened.current = false;
      return;
    }
    if (opened.current) return;
    opened.current = true;
    if (item.kind === "image") void openPicture();
    else if (file.kind === "markdown" || file.kind === "text") void file.open();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the address names this item
  }, [autoOpen]);
  const downloadLabel = t("download", { name: item.name });
  return <div data-shelf-item={item.name} data-kind={item.kind}
    className={cn(card, "group relative flex min-w-0 flex-1 items-stretch transition-[translate,box-shadow,border-color] duration-(--motion-quick) ease-(--ease-soft) hover:-translate-y-px hover:border-foreground/20 hover:shadow-sm", autoOpen && "border-foreground/25")}>
    <button type="button" onClick={open} aria-label={t("open", { title: item.title })}
      className="flex min-w-0 flex-1 items-start gap-3 rounded-xl p-3.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/60">
      <span className={cn("grid size-10 shrink-0 place-items-center rounded-lg", TINTS[item.kind])} aria-hidden="true"><Icon className="size-5" strokeWidth={1.75} /></span>
      <span className="flex min-w-0 flex-1 flex-col gap-1 pr-6">
        <span className="line-clamp-2 text-[14px] leading-snug font-medium text-foreground [overflow-wrap:anywhere]">{item.title}</span>
        <span className="truncate text-[11.5px] text-muted-foreground">
          {file.failed ? <span className="text-destructive">{t("failed")}</span> : t("meta", { kind: t(`kind.${item.kind}`), time: updated })}</span>
      </span>
    </button>
    <Tip label={downloadLabel} side="bottom">
      <button type="button" aria-label={downloadLabel} onClick={() => void file.download()}
        className="absolute top-2 right-2 grid size-7 place-items-center rounded-md text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 hover:bg-foreground/[0.07] hover:text-foreground focus-visible:opacity-100 pointer-coarse:opacity-100">
        <Download className="size-3.5" strokeWidth={1.75} /></button>
    </Tip>
    {/* Overlays go to <body>: the card moves (hover lift, entrance), and a transformed ancestor would trap a fixed overlay inside it. */}
    {createPortal(<>{file.overlay}
      {item.kind === "image" && <Lightbox src={picture} pictures={picture ? [picture] : []} onShow={() => {}} onClose={closePicture} />}</>, document.body)}
  </div>;
}

/**
 * A page or small app, full size, in an iframe sandboxed twice: this
 * attribute and the response's CSP (src/web/http.ts shelfPageCsp). It runs
 * in an opaque origin with no network and no storage.
 */
function PageView({ item, inert }: { item: WebShelfItem; inert: boolean }) {
  const { t } = useTranslation("shelf");
  const url = shelfFileUrl(item.name);
  const [failed, setFailed] = useState(false);
  const download = async () => {
    try {
      const response = await fetch(url, { credentials: "same-origin", headers: { "x-tomo-request": "1" } });
      if (!response.ok) throw new Error(String(response.status));
      saveBlob(await response.blob(), item.name);
      setFailed(false);
    } catch { setFailed(true); }
  };
  const updated = useUpdated(item.updatedAt);
  return <main id="shelf" tabIndex={-1} inert={inert} data-testid="shelf-page"
    className="motion-fade flex min-h-0 w-full min-w-0 flex-1 flex-col gap-2 px-4 pt-2 pb-4 outline-none max-phone:px-2 max-phone:pb-2">
    <div className="flex min-w-0 items-center gap-1.5">
      <Tip label={t("back")} side="bottom">
        <Button variant="ghost" size="icon" aria-label={t("back")} onClick={() => { window.location.hash = shelfHash(); }}
          className="size-8 shrink-0 rounded-lg text-muted-foreground max-phone:size-9 hover:bg-foreground/[0.07] hover:text-foreground"><ArrowLeft strokeWidth={1.75} /></Button>
      </Tip>
      <div className="flex min-w-0 flex-1 flex-col leading-tight">
        <h1 className="m-0 truncate text-[14px] font-medium">{item.title}</h1>
        <span className="truncate text-[11.5px] text-muted-foreground">{failed ? <span className="text-destructive">{t("failed")}</span> : t("sandboxed", { time: updated })}</span>
      </div>
      <Tip label={t("download", { name: item.name })} side="bottom">
        <Button variant="ghost" size="icon" aria-label={t("download", { name: item.name })} onClick={() => void download()}
          className="size-8 shrink-0 rounded-lg text-muted-foreground max-phone:size-9 hover:bg-foreground/[0.07] hover:text-foreground"><Download strokeWidth={1.75} /></Button>
      </Tip>
    </div>
    {/* A page brings its own colours; white behind it, as a browser tab would be. */}
    <iframe key={`${item.name}:${item.updatedAt}`} src={url} title={item.title} sandbox={SHELF_FRAME_SANDBOX} referrerPolicy="no-referrer" data-testid="shelf-frame"
      className="min-h-0 w-full flex-1 rounded-xl border bg-white shadow-xs" />
  </main>;
}
