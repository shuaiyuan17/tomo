import { memo, useMemo, useCallback, useEffect, useId, useRef, useState, type ComponentType, type Ref } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, AppWindow, ArrowLeft, Download, ExternalLink, File as FileIcon, FileSpreadsheet, FileText, Folder as FolderIcon, Image as ImageIcon, Library, Maximize2, Minimize2, Presentation, RefreshCw, ScrollText } from "lucide-react";
import type { ShelfKind } from "../../../src/shelf/files.js";
import type { WebShelf, WebShelfFolder, WebShelfItem } from "../../../src/web/protocol.js";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { SelectionPill, selectionContent } from "@/components/ui/selection-pill";
import { Skeleton } from "@/components/ui/skeleton";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { registerNamespace, useTranslation } from "../i18n/index.js";
import { shelf as enShelf } from "../i18n/catalogs/en/shelf.js";
import { shelf as zhShelf } from "../i18n/catalogs/zh-Hans/shelf.js";
import { formatDate, formatRelative } from "../i18n/format.js";
import { useAgentName } from "../agent-name.js";
import { Lightbox, saveBlob, useFileOpener } from "../message-body.js";
import { Text } from "../markdown.js";
import { PREVIEW_LIMIT, previewText } from "../attachments.js";
import { formatSize } from "../uploads.js";
import { onResume } from "../resume.js";
import { useResource } from "../study-data.js";
import { useWaitShown } from "../motion.js";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia } from "@/components/ui/empty";
import { useToday } from "../subsessions.js";
import { useItemTime } from "../use-now.js";
import { trapTab, useMediaQuery } from "../layers.js";
import { shelfHash, shelfPath, shelfRouteOf } from "./route.js";
import { shelfCategory, shelfChips, shelfFiltered, shelfWeeks, type ShelfCategory } from "./groups.js";

registerNamespace("shelf", enShelf, zhShelf);

/** The Study's card surface (study-ui.ts), restated so this chunk does not pull the Study's in. */
const card = "rounded-xl border bg-card shadow-(--shadow-card)";

/** Keys this file picks at runtime, from a literal map (tests/i18n-catalogs.test.ts). */
// i18n-dynamic: shelf:kind.*
// i18n-dynamic: shelf:filter.*
// i18n-dynamic: shelf:week.*

/** The route that serves a shelf file: bytes to a fetch, a sandboxed page to the iframe below. */
export const shelfFileUrl = (name: string) => `/api/v1/shelf/file?name=${encodeURIComponent(name)}`;
/**
 * The route that shows a shelf PDF in the pane's iframe with the browser's
 * own viewer (src/web/http.ts shelfPdfCsp): only for a file whose bytes are a
 * PDF, only to an iframe of this page. Sandboxed, but for Safari (`webkit`),
 * whose viewer shows nothing in a sandboxed document. Fetched (with the API
 * header) it only says whether there is a PDF to frame: 204 or 404.
 */
export const shelfPdfUrl = (name: string, webkit = false) => `/api/v1/shelf/pdf?name=${encodeURIComponent(name)}${webkit ? "&viewer=webkit" : ""}`;
/** Safari, on a Mac or not (Apple's WebKit); every other engine's viewer works sandboxed. */
const isWebKit = () => navigator.vendor === "Apple Computer, Inc.";
/**
 * Where a PDF is not framed: a touch screen, since iPadOS Safari draws only a
 * framed PDF's first page (seen in Safari on iPadOS 27) and Chrome on Android
 * has no viewer to frame; and a browser whose viewer is off (it would
 * download the file on each pick). There the pane offers the new tab.
 */
const NO_PDF_FRAME_QUERY = "(pointer: coarse)";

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

/** The content width from which the Shelf shows its list and a preview side by side. */
export const SHELF_SPLIT_PX = 1100;

/**
 * The Shelf: what Tomo made for the owner (`~/.tomo/workspace/shelf/`, one
 * file each), newest first, in this week's and earlier ones, with a chip per
 * kind of thing (groups.ts). Read-only: removing or renaming is asked of Tomo
 * in the chat. The list is read again when the page opens and when the tab
 * comes back to the front; there is no live event.
 *
 * Narrower than SHELF_SPLIT_PX, a grid of cards. A page (.html) fills the view
 * in a sandboxed iframe (`#shelf/<name>`); Markdown, text and PDF open as chat
 * attachments do; a picture in the Lightbox; anything else (Word, PowerPoint,
 * Excel) is downloaded. Wider, the list on the left and the item the address
 * names previewed on the right (ShelfPane).
 *
 * Folders (one level, src/shelf/files.ts) come first at the top, under All;
 * one opens at its own address (`#shelf/<folder>/`), with the same chips over
 * its files, and its back button (or Back) returns to the top.
 */
export function ShelfPage({ folder, name, inert }: { folder: string | null; name: string | null; inert: boolean }) {
  const { t } = useTranslation("shelf");
  const [reload, setReload] = useState(0);
  useEffect(() => onResume(() => setReload((n) => n + 1)), []);
  const [resource, refresh] = useResource<WebShelf>("/shelf", reload);
  // The list arrives with its cards rising in only when its skeleton had shown; a quick read is simply there.
  const waited = useWaitShown(resource.state === "loading");
  const [spinning, setSpinning] = useState(false);
  const [chip, setChip] = useState<ShelfCategory | "all">("all");
  const [measure, wide] = useWiderThan(SHELF_SPLIT_PX);
  const listing = resource.state === "ready" ? resource.value : undefined;
  // A server from before folders sends none.
  const folders = useMemo(() => listing?.folders ?? [], [listing]);
  const inFolder = folder && listing ? folders.find((f) => f.name === folder) : undefined;
  const folderGone = !!folder && !!listing && !inFolder;
  const items = listing ? (folder ? inFolder?.items ?? [] : listing.items) : undefined;
  const item = name && items ? items.find((i) => i.name === name) : undefined;
  // Each list starts on All: a chip picked at the top is not carried into a folder, nor back.
  useEffect(() => { setChip("all"); }, [folder]);
  // The item the address names is never filtered out of sight (a link, Back): the chips go back to All.
  // When the address changes, the list arrives, or the split goes (the narrow list is then all there is to
  // show it): a chip picked beside a preview still filters, the preview staying.
  useEffect(() => {
    if (item) setChip((current) => current !== "all" && shelfCategory(item.kind) !== current ? "all" : current);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- not on each chip
  }, [folder, name, !!item, wide]);
  // As tall as the Study's tab strip (a 36 px line, then 4 px to the rule): the rule stays put between the two.
  const header = <div className="flex items-center gap-2 border-b pb-1">
    {folder && <Tip label={t("back")} side="bottom">
      <Button variant="ghost" size="icon" aria-label={t("back")} onClick={leaveFolder} data-shelf-back=""
        className="-ml-1.5 size-8 shrink-0 rounded-lg text-muted-foreground max-phone:size-9 pointer-coarse:size-9 hover:bg-foreground/[0.07] hover:text-foreground"><ArrowLeft strokeWidth={1.75} /></Button>
    </Tip>}
    {folder
      ? <h1 className="m-0 flex min-w-0 flex-1 items-baseline gap-2 px-0.5 leading-9">
        <span className="truncate text-[14px] font-medium text-foreground">{folder}</span>
        {inFolder && <span className="shrink-0 text-[12px] text-muted-foreground">{t("count", { count: inFolder.count })}</span>}</h1>
      : <h1 className="m-0 min-w-0 flex-1 truncate px-0.5 text-[13px] leading-9 font-medium text-muted-foreground">
        {items ? t("count", { count: items.length + folders.length }) : t("label")}</h1>}
    <Tip label={t("refresh")} side="bottom">
      <Button variant="ghost" size="icon" aria-label={t("refresh")} onClick={() => { setSpinning(true); refresh(); }}
        className="size-8 shrink-0 rounded-lg text-muted-foreground max-phone:size-9 pointer-coarse:size-9 hover:bg-foreground/[0.07] hover:text-foreground [&_svg:not([class*='size-'])]:size-4">
        <RefreshCw strokeWidth={1.75} className={cn(spinning && "animate-spin")} onAnimationIteration={() => setSpinning(false)} /></Button>
    </Tip>
  </div>;
  const list = <div className="min-h-0 flex-1 overflow-y-auto pt-4 pb-10 [scrollbar-color:var(--scrollbar)_transparent] [scrollbar-width:thin]">
    {resource.state === "loading" && <ShelfSkeleton />}
    {resource.state === "error" && <Alert variant="destructive" className={cn(waited && "motion-fade")}><AlertCircle aria-hidden="true" />
      <AlertDescription>{resource.code === "shelf_unreadable" ? t("error.unreadable") : t("error.other")}</AlertDescription></Alert>}
    {(folder ? inFolder?.truncated : listing?.truncated) && <p data-shelf-truncated="" className="m-0 mb-3 px-0.5 text-[12px] text-muted-foreground">{t("truncated")}</p>}
    {folderGone && <p role="status" className="m-0 mb-4 rounded-lg border bg-muted/40 px-3 py-2 text-[13px] text-muted-foreground">{t("folder.missing", { name: folder })}</p>}
    {!wide && items && name && !item && !folderGone && <Missing name={name} />}
    {items && !items.length && !folder && !folders.length && <Empty className={cn(card, waited && "motion-fade")}><EmptyHeader><EmptyMedia variant="icon"><Library strokeWidth={1.75} /></EmptyMedia><EmptyDescription><EmptyText /></EmptyDescription></EmptyHeader></Empty>}
    {items && !items.length && inFolder && !inFolder.count && <p role="status" className={cn("m-0 px-0.5 text-[13px] text-muted-foreground", waited && "motion-fade")}>{t("folder.nothing")}</p>}
    {items && (items.length > 0 || (!folder && folders.length > 0)) && <ShelfList key={folder ?? ""} items={items} folders={folder ? [] : folders} chip={chip} onChip={setChip} name={name} select={wide} enter={waited} />}
  </div>;
  let body;
  if (wide) {
    body = <main id="shelf" tabIndex={-1} inert={inert} data-testid="shelf" data-layout="split" className="flex min-h-0 min-w-0 flex-1 outline-none">
      <section aria-label={t("label")} className="flex min-h-0 w-[min(440px,40%)] shrink-0 flex-col border-r px-6 pt-2">{header}{list}</section>
      {items && name && !item && !folderGone ? <div className="flex-1 p-6"><Missing name={name} /></div> : <ShelfPane key={item ? shelfPath(item) : ""} item={item} />}
    </main>;
  } else if (name && item?.kind === "page") {
    body = <PageView item={item} inert={inert} />;
  } else {
    body = <main id="shelf" tabIndex={-1} inert={inert} data-testid="shelf" data-layout="list"
      className="mx-auto flex min-h-0 w-full max-w-[1040px] min-w-0 flex-1 flex-col px-10 pt-2 outline-none max-overlay:px-6 max-[800px]:px-5 max-phone:px-4 max-phone:pt-1">
      {header}{list}
    </main>;
  }
  return <div ref={measure} className="flex min-h-0 min-w-0 flex-1">{body}</div>;
}

/** Whether the element (given by the ref) is at least `px` wide, following it as it resizes; measured before the first paint. */
function useWiderThan(px: number): [(node: HTMLElement | null) => void, boolean] {
  const [wide, setWide] = useState(false);
  const observer = useRef<ResizeObserver | null>(null);
  const measure = useCallback((node: HTMLElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!node) return;
    setWide(node.getBoundingClientRect().width >= px);
    observer.current = new ResizeObserver(([entry]) => setWide(entry.contentRect.width >= px));
    observer.current.observe(node);
  }, [px]);
  return [measure, wide];
}

function Missing({ name }: { name: string }) {
  const { t } = useTranslation("shelf");
  return <p role="status" className="m-0 mb-4 rounded-lg border bg-muted/40 px-3 py-2 text-[13px] text-muted-foreground">{t("missing", { name })}</p>;
}

/**
 * The chips, then this week's and earlier items. `select`: a card selects its item for the preview beside the list instead of opening it.
 * `enter`: the list arrived after a visible wait, and its cards rise in, one after another. Arrived at once, the cards it opened with are
 * simply there; one shown later (another chip, a new item) still rises in.
 */
function ShelfList({ items, folders, chip, onChip, name, select, enter }: { items: readonly WebShelfItem[]; folders: readonly WebShelfFolder[]; chip: ShelfCategory | "all"; onChip: (chip: ShelfCategory | "all") => void; name: string | null; select: boolean; enter: boolean }) {
  const { t } = useTranslation("shelf");
  // A folder is kept by `/<name>`: a file's name never holds a slash, so the two never meet.
  const [there] = useState(() => new Set(enter ? [] : [...items.map((item) => item.name), ...folders.map((folder) => `/${folder.name}`)]));
  const today = useToday();
  const chips = useMemo(() => shelfChips(items), [items]);
  const current = chip !== "all" && chips.includes(chip) ? chip : "all";
  // The selected chip's dark fill: one shared element, gliding to the chip picked.
  const chipPill = useId();
  const weeks = useMemo(() => shelfWeeks(shelfFiltered(items, current), today), [items, current, today]);
  let index = 0;
  const section = (key: "thisWeek" | "earlier", entries: WebShelfItem[]) => entries.length > 0 && <section key={key} aria-labelledby={`shelf-${key}`} data-shelf-section={key} className="mb-6 last:mb-0">
    <h2 id={`shelf-${key}`} className="m-0 mb-2 px-0.5 text-[12px] font-medium text-muted-foreground">{t(`week.${key}`)}</h2>
    <ul aria-label={t(`week.${key}`)} className={cn("m-0 grid list-none gap-3 p-0", select ? "grid-cols-1 gap-2" : "grid-cols-[repeat(auto-fill,minmax(232px,1fr))] max-phone:grid-cols-1 max-phone:gap-2")}>
      {entries.map((entry) => <li key={entry.name} className={cn("flex", !there.has(entry.name) && "motion-enter")} style={there.has(entry.name) ? undefined : { animationDelay: `${Math.min(index++, 12) * 24}ms` }}>
        <ShelfCard item={entry} autoOpen={!select && entry.name === name} selected={select && entry.name === name} select={select} /></li>)}
    </ul>
  </section>;
  return <>
    {chips.length > 0 && <div role="group" aria-label={t("filter.label")} className="group/chips isolate mb-4 flex flex-wrap gap-1.5">
      {(["all", ...chips] as const).map((value) => <button key={value} type="button" data-press="control" aria-pressed={current === value} data-shelf-chip={value} onClick={() => onChip(value)}
        className={cn("group/chip relative h-7 rounded-full border bg-card px-3 text-[12.5px] transition-[border-color,scale] outline-none focus-visible:ring-2 focus-visible:ring-ring/60 pointer-coarse:h-8",
          current !== value && "hover:border-foreground/25")}>
        {current === value && <SelectionPill layoutId={chipPill} selected={value} radius={999} className="-inset-px bg-foreground" />}
        {/* Readable all the way while the pill travels (under any of them, over the card or the pill): every label takes a
            midtone that reads on both, at once, until the pill has arrived; then the picked one turns light. */}
        <span className={cn(selectionContent, current === value ? "text-background transition-colors" : "text-muted-foreground group-hover/chip:text-foreground",
          "group-has-[[data-gliding]]/chips:text-(--foreground-mid) group-has-[[data-gliding]]/chips:transition-none")}>{t(`filter.${value}`)}</span></button>)}
    </div>}
    {current === "all" && folders.length > 0 && <section aria-labelledby="shelf-folders" data-shelf-section="folders" className="mb-6 last:mb-0">
      <h2 id="shelf-folders" className="m-0 mb-2 px-0.5 text-[12px] font-medium text-muted-foreground">{t("folder.section")}</h2>
      <ul aria-label={t("folder.section")} className={cn("m-0 grid list-none gap-3 p-0", select ? "grid-cols-1 gap-2" : "grid-cols-[repeat(auto-fill,minmax(232px,1fr))] max-phone:grid-cols-1 max-phone:gap-2")}>
        {folders.map((folder) => <li key={folder.name} className={cn("flex", !there.has(`/${folder.name}`) && "motion-enter")}><FolderCard folder={folder} /></li>)}
      </ul>
    </section>}
    {WEEKS.map((key) => section(key, weeks[key]))}
  </>;
}

const WEEKS = ["thisWeek", "earlier"] as const;

/**
 * The Shelf's history: an item opened from the list is a step over the list's
 * entry, marked in `history.state` (so it holds across a remount, a resize
 * past the split), and closing it, Back, or the page's own back button all
 * land on the list. Back never leaves the Shelf from an item opened here.
 */
const FROM_LIST = { shelfFromList: true } as const;
const fromList = () => (history.state as { shelfFromList?: unknown } | null)?.shelfFromList === true;
/** An item over a folder's list that was itself a step over the top list (FROM_TOP): leaving the folder from it is two steps back. */
const FROM_LIST_OVER_FOLDER = { shelfFromList: true, shelfFolderFromTop: true } as const;
const folderFromTop = () => (history.state as { shelfFolderFromTop?: unknown } | null)?.shelfFolderFromTop === true;
type ShelfState = typeof FROM_LIST | typeof FROM_LIST_OVER_FOLDER | typeof FROM_TOP | null;
const onList = () => shelfRouteOf(window.location.hash)?.name == null;
/** A folder opened from the top list is a step over it, as an item is over its list: its back button is Back. */
const FROM_TOP = { shelfFromTop: true } as const;
const fromTop = () => (history.state as { shelfFromTop?: unknown } | null)?.shelfFromTop === true;
const currentFolder = () => shelfRouteOf(window.location.hash)?.folder ?? null;
/** A history.back() asked for and not yet arrived: a second close in the meantime (a click that bubbles to two handlers) does nothing. */
let backPending = false;
/** What to do once that Back has arrived (leaving a folder opened from a link, from one of its items). */
let afterBack: (() => void) | undefined;
window.addEventListener("popstate", () => { backPending = false; const then = afterBack; afterBack = undefined; then?.(); });

function setShelfHash(name: string | null, how: "push" | "replace", state: ShelfState, folder: string | null) {
  if (how === "push") history.pushState(state, "", shelfHash(name, folder));
  else history.replaceState(state, "", shelfHash(name, folder));
  window.dispatchEvent(new HashChangeEvent("hashchange"));
}

/** Opens an item over its list. From an item's own link (no list behind it), the list is put in its entry first. */
function openShelfItem(name: string, folder: string | null) {
  const route = shelfRouteOf(window.location.hash);
  if (route?.name === name && route.folder === folder) return;
  // A change of pick: still one step, over the same list as before.
  if (route?.folder === folder && !onList() && fromList()) { setShelfHash(name, "replace", folderFromTop() ? FROM_LIST_OVER_FOLDER : FROM_LIST, folder); return; }
  if (!onList() || route?.folder !== folder) setShelfHash(null, "replace", null, folder);
  setShelfHash(name, "push", folder !== null && fromTop() ? FROM_LIST_OVER_FOLDER : FROM_LIST, folder);
}

/** Closes the open item onto its list (the folder's, inside one). */
function closeToList() {
  if (backPending || onList()) return;
  if (fromList()) { backPending = true; history.back(); return; }
  setShelfHash(null, "replace", null, currentFolder());
}

/** Opens a folder over the top list. */
function enterFolder(folder: string) {
  if (backPending || currentFolder() === folder) return;
  setShelfHash(null, "push", FROM_TOP, folder);
}

/**
 * Leaves the open folder for the top list, whether its list or one of its
 * items (beside the list, on a wide screen) is showing: back over the steps
 * taken into it, so no entry of the folder is left ahead in the history; the
 * top list in its place where the folder was not opened from it (a link).
 */
function leaveFolder() {
  if (backPending || currentFolder() === null) return;
  if (onList()) {
    if (fromTop()) { backPending = true; history.back(); return; }
    setShelfHash(null, "replace", null, null);
    return;
  }
  if (fromList()) {
    backPending = true;
    if (folderFromTop()) { history.go(-2); return; }
    afterBack = () => setShelfHash(null, "replace", null, null);
    history.back();
    return;
  }
  setShelfHash(null, "replace", null, null);
}

function EmptyText() {
  const { t } = useTranslation("shelf");
  const agent = useAgentName();
  return <>{t("empty", { agent })}</>;
}

function ShelfSkeleton() {
  return <div className="motion-wait grid grid-cols-[repeat(auto-fill,minmax(232px,1fr))] gap-3 max-phone:grid-cols-1" aria-hidden="true">
    {Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-[92px] rounded-xl" />)}</div>;
}

/** "3 hours ago" under a day; a date after that. */
function useShelfTime(at: number): string {
  const now = useItemTime(at);
  const age = now - at;
  return age < 86_400_000 && age > -60_000 ? formatRelative(-Math.max(0, age)) : formatDate(at, { month: "short", day: "numeric", ...(new Date(at).getFullYear() !== new Date(now).getFullYear() ? { year: "numeric" } : {}) });
}

function ShelfTime({ item, sandboxed }: { item: WebShelfItem; sandboxed?: boolean }) {
  const { t } = useTranslation("shelf");
  const time = useShelfTime(item.updatedAt);
  return sandboxed ? t("sandboxed", { time }) : t("meta", { kind: t(`kind.${item.kind}`), time });
}

function FolderTime({ at, files }: { at: number; files: string }) {
  const { t } = useTranslation("shelf");
  return t("folder.meta", { files, time: useShelfTime(at) });
}

/** A folder: its name, how many files, its newest file's time. Opens at its own address. */
const FolderCard = memo(function FolderCard({ folder }: { folder: WebShelfFolder }) {
  const { t } = useTranslation("shelf");
  const files = folder.count ? t("folder.files", { count: folder.count }) : t("folder.empty");
  return <div data-shelf-folder={folder.name} data-press="card"
    className={cn(card, "group relative flex min-w-0 flex-1 items-stretch transition-[translate,scale,box-shadow,border-color] duration-(--motion-quick) ease-(--ease-soft) hover:-translate-y-px hover:border-foreground/20 hover:shadow-sm")}>
    <button type="button" onClick={() => enterFolder(folder.name)} aria-label={t("folder.open", { name: folder.name })}
      className="flex min-w-0 flex-1 items-start gap-3 rounded-xl p-3.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/60">
      <span className={cn("grid size-10 shrink-0 place-items-center rounded-lg", NEUTRAL)} aria-hidden="true"><FolderIcon className="size-5" strokeWidth={1.75} /></span>
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="line-clamp-2 text-[14px] leading-snug font-medium text-foreground [overflow-wrap:anywhere]">{folder.name}</span>
        <span className="truncate text-[11.5px] text-muted-foreground">{folder.updatedAt !== undefined ? <FolderTime at={folder.updatedAt} files={files} /> : files}</span>
      </span>
    </button>
  </div>;
});

/**
 * One item. A page opens at its own address (`#shelf/<name>`); Markdown,
 * text, PDF and pictures open in place; the rest downloads. `autoOpen`: the
 * address named it (`#shelf/<name>`), so a preview opens as the list arrives.
 */
const ShelfCard = memo(function ShelfCard({ item, autoOpen, selected, select }: { item: WebShelfItem; autoOpen: boolean; selected: boolean; select: boolean }) {
  const { t } = useTranslation("shelf");
  const url = shelfFileUrl(shelfPath(item));
  // Closing a preview opened by its address puts the list's address back (replacing it: Back then leaves the Shelf),
  // and says so, as replaceState alone does not: the route follows, and the same link opens it again.
  const backToList = closeToList;
  const file = useFileOpener(item.name, url, backToList);
  const [picture, setPicture] = useState<string | undefined>();
  const Icon = ICONS[item.kind];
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
    // Beside the list: the first pick is a step (Back returns to the list), a change of pick is not.
    if (select || item.kind === "page") { openShelfItem(item.name, item.folder ?? null); return; }
    // A note, text or picture opens through its address too, so the address always says what is open
    // (and a window widened past the split shows the same item in the pane).
    if (item.kind === "image" || file.kind === "markdown" || file.kind === "text") { openShelfItem(item.name, item.folder ?? null); return; }
    void file.open();
  };
  // A picture read or shown when the card goes (a filter, the split, leaving the Shelf) is let go.
  const pictureShown = useRef<string | undefined>(undefined);
  pictureShown.current = picture;
  useEffect(() => () => { pictureOpening.current++; if (pictureShown.current) URL.revokeObjectURL(pictureShown.current); }, []);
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
  return <div data-shelf-item={item.name} data-kind={item.kind} data-press="card"
    className={cn(card, "group relative flex min-w-0 flex-1 items-stretch transition-[translate,scale,box-shadow,border-color] duration-(--motion-quick) ease-(--ease-soft) hover:-translate-y-px hover:border-foreground/20 hover:shadow-sm", autoOpen && "border-foreground/25", selected && "border-foreground/30 bg-accent")}>
    <button type="button" onClick={open} aria-label={t("open", { title: item.title })} aria-current={selected || undefined}
      className="flex min-w-0 flex-1 items-start gap-3 rounded-xl p-3.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/60">
      <span className={cn("grid size-10 shrink-0 place-items-center rounded-lg", TINTS[item.kind])} aria-hidden="true"><Icon className="size-5" strokeWidth={1.75} /></span>
      <span className="flex min-w-0 flex-1 flex-col gap-1 pr-6">
        <span className="line-clamp-2 text-[14px] leading-snug font-medium text-foreground [overflow-wrap:anywhere]">{item.title}</span>
        <span className="truncate text-[11.5px] text-muted-foreground">
          {file.failed ? <span className="text-destructive">{t("failed")}</span> : <ShelfTime item={item} />}</span>
      </span>
    </button>
    <Tip label={downloadLabel} side="bottom">
      <button type="button" data-press="icon" aria-label={downloadLabel} onClick={() => void file.download()}
        className="absolute top-2 right-2 grid size-7 place-items-center rounded-md text-muted-foreground opacity-0 transition-[opacity,scale] group-hover:opacity-100 hover:bg-foreground/[0.07] hover:text-foreground focus-visible:opacity-100 pointer-coarse:opacity-100">
        <Download className="size-3.5" strokeWidth={1.75} /></button>
    </Tip>
    {/* Overlays go to <body>: the card moves (hover lift, entrance), and a transformed ancestor would trap a fixed overlay inside it. */}
    {createPortal(<>{file.overlay}
      {item.kind === "image" && <Lightbox src={picture} pictures={picture ? [picture] : []} onShow={() => {}} onClose={closePicture} />}</>, document.body)}
  </div>;
});

/**
 * A page or small app, full size, in an iframe sandboxed twice: this
 * attribute and the response's CSP (src/web/http.ts shelfPageCsp). It runs
 * in an opaque origin with no network and no storage.
 */
function PageView({ item, inert }: { item: WebShelfItem; inert: boolean }) {
  const { t } = useTranslation("shelf");
  const url = shelfFileUrl(shelfPath(item));
  const [failed, setFailed] = useState(false);
  const download = async () => {
    try {
      const response = await fetch(url, { credentials: "same-origin", headers: { "x-tomo-request": "1" } });
      if (!response.ok) throw new Error(String(response.status));
      saveBlob(await response.blob(), item.name);
      setFailed(false);
    } catch { setFailed(true); }
  };
  return <main id="shelf" tabIndex={-1} inert={inert} data-testid="shelf-page"
    className="motion-fade flex min-h-0 w-full min-w-0 flex-1 flex-col gap-2 px-4 pt-2 pb-4 outline-none max-phone:px-2 max-phone:pb-2">
    <div className="flex min-w-0 items-center gap-1.5">
      <Tip label={t("back")} side="bottom">
        <Button variant="ghost" size="icon" aria-label={t("back")} onClick={closeToList}
          className="size-8 shrink-0 rounded-lg text-muted-foreground max-phone:size-9 hover:bg-foreground/[0.07] hover:text-foreground"><ArrowLeft strokeWidth={1.75} /></Button>
      </Tip>
      <div className="flex min-w-0 flex-1 flex-col leading-tight">
        <h1 className="m-0 truncate text-[14px] font-medium">{item.title}</h1>
        <span className="truncate text-[11.5px] text-muted-foreground">{failed ? <span className="text-destructive">{t("failed")}</span> : <ShelfTime item={item} sandboxed />}</span>
      </div>
      <Tip label={t("download", { name: item.name })} side="bottom">
        <Button variant="ghost" size="icon" aria-label={t("download", { name: item.name })} onClick={() => void download()}
          className="size-8 shrink-0 rounded-lg text-muted-foreground max-phone:size-9 hover:bg-foreground/[0.07] hover:text-foreground"><Download strokeWidth={1.75} /></Button>
      </Tip>
    </div>
    {/* A page brings its own colours; white behind it, as a browser tab would be. */}
    <iframe key={`${shelfPath(item)}:${item.updatedAt}`} src={url} title={item.title} sandbox={SHELF_FRAME_SANDBOX} referrerPolicy="no-referrer" data-testid="shelf-frame"
      className="min-h-0 w-full flex-1 rounded-xl border bg-white shadow-xs" />
  </main>;
}

/**
 * The item the address names, beside the list (wide screens): a page in the
 * same doubly sandboxed iframe as PageView, Markdown and text read in place,
 * a picture shown, a PDF in the browser's own viewer (with a way to open it
 * in a new tab), and the rest offer their download. Full screen covers the
 * window with it; Escape or the button leaves.
 */
function ShelfPane({ item }: { item: WebShelfItem | undefined }) {
  const { t } = useTranslation("shelf");
  const [expanded, setExpanded] = useState(false);
  const pane = useRef<HTMLElement>(null);
  // Full screen is modal: focus stays inside (the page's frame included, so its controls can be reached),
  // Escape leaves. Inside the sandboxed frame its keys are its own: Tab out of it lands outside the pane and
  // is brought back by focusin; the Exit button is always there.
  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); setExpanded(false); return; }
      if (e.key === "Tab" && pane.current) trapTab(pane.current, e, "iframe");
    };
    const onFocus = (e: FocusEvent) => {
      if (pane.current && e.target instanceof Node && !pane.current.contains(e.target)) pane.current.querySelector<HTMLElement>("button")?.focus();
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("focusin", onFocus);
    return () => { window.removeEventListener("keydown", onKey); document.removeEventListener("focusin", onFocus); };
  }, [expanded]);
  if (!item) return <section data-testid="shelf-pane" className="grid min-w-0 flex-1 place-items-center p-6">
    <p className="m-0 text-[13px] text-muted-foreground">{t("pane.pick")}</p></section>;
  return <PaneContent ref={pane} item={item} expanded={expanded} onExpanded={setExpanded} />;
}

function PaneContent({ ref, item, expanded, onExpanded }: { ref: Ref<HTMLElement>; item: WebShelfItem; expanded: boolean; onExpanded: (expanded: boolean) => void }) {
  const { t } = useTranslation("shelf");
  const url = shelfFileUrl(shelfPath(item));
  const file = useFileOpener(item.name, url);
  const reads = item.kind === "markdown" || item.kind === "text" || item.kind === "image";
  const read = useShelfRead(item, reads);
  const iconLabel = expanded ? t("pane.collapse") : t("pane.expand");
  const toggle = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (expanded) toggle.current?.focus(); }, [expanded]);
  const framesPdf = !useMediaQuery(NO_PDF_FRAME_QUERY) && navigator.pdfViewerEnabled !== false;
  const pdf = usePdfCheck(item, item.kind === "pdf" && framesPdf);
  let content;
  if (item.kind === "page") {
    content = <iframe key={`${shelfPath(item)}:${item.updatedAt}`} src={url} title={item.title} sandbox={SHELF_FRAME_SANDBOX} referrerPolicy="no-referrer" data-testid="shelf-frame"
      className="size-full rounded-xl border bg-white shadow-xs" />;
  } else if (item.kind === "pdf" && framesPdf && pdf === "pdf") {
    // The browser's own viewer, from the PDF route. No sandbox attribute: no browser shows a PDF in a
    // sandboxed frame; the response's CSP sandboxes it where the viewer allows (src/web/http.ts shelfPdfCsp).
    content = <iframe key={`${shelfPath(item)}:${item.updatedAt}`} src={shelfPdfUrl(shelfPath(item), isWebKit())} title={item.title} referrerPolicy="no-referrer" data-testid="shelf-pdf"
      className="size-full rounded-xl border bg-muted/30 shadow-xs" />;
  } else if ((reads && read.state !== "ready") || (item.kind === "pdf" && framesPdf && pdf !== "other")) {
    const failed = reads ? read.state === "failed" : pdf === "failed";
    content = <p className={cn("m-0 p-4 text-[13px]", failed ? "text-destructive" : "text-muted-foreground")}>{failed ? t("failed") : t("pane.loading")}</p>;
  } else if (read.state === "ready" && read.picture) {
    content = <div className="grid size-full place-items-center overflow-auto rounded-xl border bg-muted/30 p-4"><img src={read.picture} alt={item.title} className="max-h-full max-w-full object-contain" /></div>;
  } else if (read.state === "ready") {
    content = <div className={cn(card, "size-full overflow-auto")}>
      {read.truncated && <p className="m-0 border-b bg-muted/40 px-4 py-1.5 text-[12px] text-muted-foreground">{t("pane.truncated", { shown: formatSize(PREVIEW_LIMIT) })}</p>}
      {item.kind === "markdown" ? <div className="markdown px-6 py-5" data-preview-markdown=""><Text>{read.text ?? ""}</Text></div>
        : <pre className="!m-0 !rounded-none !bg-transparent !p-4 font-mono !text-[12.5px] !leading-relaxed break-words whitespace-pre-wrap text-foreground" data-preview-text="">{read.text}</pre>}
    </div>;
  } else {
    const Icon = ICONS[item.kind];
    content = <div className={cn(card, "flex size-full flex-col items-center justify-center gap-3 p-6 text-center")}>
      <span className={cn("grid size-12 place-items-center rounded-xl", TINTS[item.kind])} aria-hidden="true"><Icon className="size-6" strokeWidth={1.75} /></span>
      <p className="m-0 text-[13px] text-muted-foreground">{item.kind === "pdf" && !framesPdf ? item.name : t("pane.noPreview")}</p>
      {item.kind === "pdf" && !framesPdf
        ? <Button variant="outline" size="sm" aria-label={t("pane.newTabLabel", { name: item.name })} onClick={() => void file.open()}><ExternalLink strokeWidth={1.75} />{t("pane.newTab")}</Button>
        : <Button variant="outline" size="sm" onClick={() => void file.download()}><Download strokeWidth={1.75} />{t("download", { name: item.name })}</Button>}
    </div>;
  }
  return <section ref={ref} data-testid="shelf-pane" data-expanded={expanded || undefined} aria-label={item.title}
    role={expanded ? "dialog" : undefined} aria-modal={expanded || undefined}
    className={cn("flex min-h-0 min-w-0 flex-col gap-2", expanded ? "fixed inset-0 z-50 bg-background p-4" : "flex-1 px-6 pt-3 pb-4")}>
    <div className="flex min-w-0 items-center gap-2">
      <div className="flex min-w-0 flex-1 flex-col leading-tight">
        <h2 className="m-0 truncate text-[15px] font-medium">{item.title}</h2>
        <span className="truncate text-[11.5px] text-muted-foreground">{file.failed ? <span className="text-destructive">{t("failed")}</span>
          : <ShelfTime item={item} sandboxed={item.kind === "page"} />}</span>
      </div>
      <Button ref={toggle} variant="outline" size="sm" aria-pressed={expanded} onClick={() => onExpanded(!expanded)}>
        {expanded ? <Minimize2 strokeWidth={1.75} /> : <Maximize2 strokeWidth={1.75} />}{iconLabel}</Button>
      {item.kind === "pdf" && framesPdf && pdf === "pdf" && <Button variant="outline" size="sm" aria-label={t("pane.newTabLabel", { name: item.name })} onClick={() => void file.open()}>
        <ExternalLink strokeWidth={1.75} />{t("pane.newTab")}</Button>}
      <Button variant="outline" size="sm" aria-label={t("download", { name: item.name })} onClick={() => void file.download()}>
        <Download strokeWidth={1.75} />{t("pane.download")}</Button>
    </div>
    <div className="min-h-0 flex-1">{content}</div>
    {!expanded && <p className="m-0 truncate text-[11.5px] text-muted-foreground">shelf/{shelfPath(item)} · {formatSize(item.size)}</p>}
  </section>;
}

/**
 * Whether the PDF route has a PDF to frame for this item (it asks before the frame does, so a file named
 * .pdf that is not one, or one gone since the list, gets the no-preview card and not a browser error page).
 */
function usePdfCheck(item: WebShelfItem, wanted: boolean): "checking" | "pdf" | "other" | "failed" {
  const [state, setState] = useState<"checking" | "pdf" | "other" | "failed">("checking");
  const path = shelfPath(item);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    setState("checking");
    void (async () => {
      try {
        const response = await fetch(shelfPdfUrl(path), { credentials: "same-origin", headers: { "x-tomo-request": "1" } });
        if (live) setState(response.status === 204 ? "pdf" : response.status === 404 ? "other" : "failed");
      } catch { if (live) setState("failed"); }
    })();
    return () => { live = false; };
  }, [path, item.updatedAt, wanted]);
  return state;
}

type ShelfRead = { state: "loading" | "failed" } | { state: "ready"; text?: string; truncated?: boolean; picture?: string };

/** A Markdown or text file's beginning, or a picture as a blob URL (revoked when the item changes); nothing for other kinds. */
function useShelfRead(item: WebShelfItem, wanted: boolean): ShelfRead {
  const [read, setRead] = useState<ShelfRead>({ state: "loading" });
  const path = shelfPath(item);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    let picture: string | undefined;
    setRead({ state: "loading" });
    void (async () => {
      try {
        const response = await fetch(shelfFileUrl(path), { credentials: "same-origin", headers: { "x-tomo-request": "1" } });
        if (!response.ok) throw new Error(String(response.status));
        const blob = await response.blob();
        if (!live) return;
        if (item.kind === "image") {
          const ext = /\.([a-z0-9]+)$/i.exec(item.name)?.[1]?.toLowerCase() ?? "";
          picture = URL.createObjectURL(new Blob([blob], { type: IMAGE_TYPES[ext] ?? "application/octet-stream" }));
          setRead({ state: "ready", picture });
        } else {
          const text = previewText(new Uint8Array(await blob.arrayBuffer()));
          if (live) setRead({ state: "ready", ...text });
        }
      } catch { if (live) setRead({ state: "failed" }); }
    })();
    return () => { live = false; if (picture) URL.revokeObjectURL(picture); };
  }, [path, item.name, item.kind, item.updatedAt, wanted]);
  return read;
}
