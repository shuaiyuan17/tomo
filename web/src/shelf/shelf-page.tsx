import { createContext, memo, useContext, useMemo, useCallback, useEffect, useId, useRef, useState, type ComponentType, type Ref } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, AppWindow, ArrowLeft, Download, ExternalLink, File as FileIcon, FileSpreadsheet, FileText, Film, Folder as FolderIcon, Image as ImageIcon, LayoutGrid, Library, List, ListFilter, Maximize2, Minimize2, Presentation, RefreshCw, ScrollText, Search, SearchX, Trash2, X, Ellipsis, Link2 } from "lucide-react";
import type { ShelfKind } from "../../../src/shelf/files.js";
import type { WebBootstrap, WebShelf, WebShelfFolder, WebShelfItem, WebShelfTrashed } from "../../../src/web/protocol.js";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { SelectionPill, selectionContent } from "@/components/ui/selection-pill";
import { Skeleton } from "@/components/ui/skeleton";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { registerNamespace, useTranslation } from "../i18n/index.js";
import { shelf as enShelf } from "../i18n/catalogs/en/shelf.js";
import { shelf as zhShelf } from "../i18n/catalogs/zh-Hans/shelf.js";
import { formatDate, formatRelativeUnit } from "../i18n/format.js";
import { useAgentName } from "../agent-name.js";
import { ApiError, mutate } from "../api.js";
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
import { isWebKit, NO_PDF_FRAME_QUERY } from "../pdf-frame.js";
import { isVideoName, VideoPlayer } from "../video-player.js";
import { shelfHash, shelfPath, shelfRouteOf } from "./route.js";
import { shelfFolderSearch, shelfQuery, shelfSearch } from "./search.js";
import { dayStart, SHELF_WHENS, shelfCategories, shelfCategory, shelfEverything, shelfFiltered, shelfHome, shelfSections, shelfSorted, weekStart, type ShelfCategory, type ShelfSort, type ShelfWhen } from "./groups.js";

registerNamespace("shelf", enShelf, zhShelf);

/** The Study's card surface (study-ui.tsx), restated so this chunk does not pull the Study's in. */
const card = "rounded-xl border bg-card shadow-(--shadow-card)";

// i18n-dynamic: shelf:kind.*
// i18n-dynamic: shelf:filter.*
// i18n-dynamic: shelf:week.*
// i18n-dynamic: shelf:sort.*

/** The route that serves a shelf file: bytes to a fetch, a sandboxed page to the iframe below. */
export const shelfFileUrl = (name: string) => `/api/v1/shelf/file?name=${encodeURIComponent(name)}`;
/**
 * The route that shows a shelf PDF in the pane's iframe with the browser's
 * own viewer (src/web/api/shelf.ts shelfPdfCsp): only for a file whose bytes are a
 * PDF, only to an iframe of this page. Sandboxed, but for Safari (`webkit`),
 * whose viewer shows nothing in a sandboxed document. Fetched (with the API
 * header) it only says whether there is a PDF to frame: 204 or 404.
 */
export const shelfPdfUrl = (name: string, webkit = false) => `/api/v1/shelf/pdf?name=${encodeURIComponent(name)}${webkit ? "&viewer=webkit" : ""}`;
/** The route a shelf video plays from in the page's `<video>`, in ranges (src/web/api/shelf.ts shelfVideo). */
export const shelfVideoUrl = (name: string) => `/api/v1/shelf/video?name=${encodeURIComponent(name)}`;

/**
 * The iframe's sandbox. The response carries the same one in its CSP; never
 * allow-same-origin, which would hand the page the app's origin (its cookie,
 * every API).
 */
export const SHELF_FRAME_SANDBOX = "allow-scripts allow-forms allow-modals";

const ICONS: Record<ShelfKind, ComponentType<{ className?: string; strokeWidth?: number }>> = {
  page: AppWindow, markdown: ScrollText, text: FileText, pdf: FileText, image: ImageIcon,
  slides: Presentation, document: FileText, spreadsheet: FileSpreadsheet, video: Film, file: FileIcon,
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
  video: "bg-[color-mix(in_oklab,var(--tok-fn)_14%,transparent)] text-(--tok-fn)",
  file: NEUTRAL,
};
/** The tint's colour alone, for a small icon on the card's own surface. */
const tintText = (kind: ShelfKind) => TINTS[kind].split(" ").filter((c) => c.startsWith("text-")).join(" ");
const IMAGE_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", heic: "image/heic" };

/** The content width from which the Shelf shows its list and a preview side by side. */
export const SHELF_SPLIT_PX = 1100;

/**
 * The Shelf: what Tomo made for the owner (`~/.tomo/workspace/shelf/`, one
 * file each). The top shows the folders as small tags (wrapped, all of them),
 * then Today (what changed since midnight, in a folder too), This week and
 * Earlier (groups.ts). One menu holds the view (list or grid), a type filter
 * (across folders: a picked type shows every file of it, folders folded
 * away) and the order. The list is read again when the page opens and when
 * the tab comes back to the front; there is no live event.
 *
 * Narrower than SHELF_SPLIT_PX, the list alone. A page (.html) fills the view
 * in a sandboxed iframe (`#shelf/<name>`); Markdown, text and PDF open as chat
 * attachments do; a picture in the Lightbox; anything else (Word, PowerPoint,
 * Excel) is downloaded. Wider, the list on the left and the item the address
 * names previewed on the right (ShelfPane).
 *
 * A folder (one level, src/shelf/files.ts) opens at its own address
 * (`#shelf/<folder>/`), and its back button (or Back) returns to the top. A
 * folder's file opened from the top list (Today, a filter) keeps the top list
 * under it (`shelfTopList` in history.state).
 */
export function ShelfPage({ folder, name, inert, mutator }: { folder: string | null; name: string | null; inert: boolean; mutator?: ShelfMutator }) {
  const { t } = useTranslation("shelf");
  const agent = useAgentName();
  const [reload, setReload] = useState(0);
  useEffect(() => onResume(() => setReload((n) => n + 1)), []);
  const [resource, refresh] = useResource<WebShelf>("/shelf", reload);
  const waited = useWaitShown(resource.state === "loading");
  const [category, setCategory] = useState<ShelfCategory | "all">("all");
  // The search field, open (with its words, kept while an item it found is open) or not.
  const [query, setQuery] = useState<string | null>(null);
  const searching = query !== null && shelfQuery(query) !== "";
  const chipPill = useId();
  const [view, setView] = useStoredChoice(VIEW_KEY, VIEWS, "list");
  const [sort, setSort] = useStoredChoice(SORT_KEY, SORTS, "recent");
  const [measure, wide] = useWiderThan(SHELF_SPLIT_PX);
  const today = useToday();
  const read = resource.state === "ready" ? resource.value : undefined;
  // Deleted here and not yet gone from a fresh read: left out meanwhile.
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => { setHidden(new Set()); }, [read]);
  const listing = useMemo(() => read && (hidden.size ? withoutPaths(read, hidden) : read), [read, hidden]);
  const [toast, setToast] = useState<{ key: number; text: string; undo?: () => void } | null>(null);
  const notify = useCallback((text: string, undo?: () => void) => setToast({ key: Date.now(), text, ...(undo ? { undo } : {}) }), []);
  const endToast = useCallback(() => setToast(null), []);
  const [deleting, setDeleting] = useState<WebShelfItem | null>(null);
  const canDelete = mutator?.bootstrap?.capabilities?.shelfDelete === true;
  const actions = useMemo<ShelfActions>(() => ({ canDelete, askDelete: setDeleting, notify }), [canDelete, notify]);
  const restore = useCallback(async (id: string, title: string) => {
    if (!mutator?.bootstrap) return;
    try {
      await mutate("/shelf/restore", "POST", { id }, mutator.bootstrap, mutator.refresh);
      notify(t("toast.restored", { title }));
    } catch (error) { notify(error instanceof ApiError && error.code === "shelf_name_taken" ? t("error.restoreTaken", { agent }) : t("error.restore")); }
    refresh();
  }, [mutator, notify, refresh, t, agent]);
  const remove = useCallback(async (target: WebShelfItem) => {
    if (!mutator?.bootstrap) throw new ApiError(0, "unavailable");
    const { trashed } = await mutate<{ trashed: WebShelfTrashed }>("/shelf/file", "DELETE", { name: shelfPath(target), updatedAt: target.updatedAt, confirm: true }, mutator.bootstrap, mutator.refresh);
    setHidden((current) => new Set(current).add(shelfPath(target)));
    // What the address names closes with it.
    if (name === target.name && folder === (target.folder ?? null)) closeToList();
    notify(t("toast.deleted", { title: target.title }), () => void restore(trashed.id, target.title));
    refresh();
  }, [mutator, name, folder, notify, restore, refresh, t]);
  // A server from before folders sends none.
  const folders = useMemo(() => listing?.folders ?? [], [listing]);
  const inFolder = folder && listing ? folders.find((f) => f.name === folder) : undefined;
  const folderGone = !!folder && !!listing && !inFolder;
  const items = listing ? (folder ? inFolder?.items ?? [] : listing.items) : undefined;
  const item = name && items ? items.find((i) => i.name === name) : undefined;
  // The top list stays under a folder's file opened from it, while it still shows that file.
  const topList = useMemo(() => listing && (searching ? shelfSearchList(shelfEverything(listing.items, folders), folders, query, category)
    : shelfList(listing.items, folders, null, category, sort, today)), [listing, folders, category, sort, today, searching, query]);
  const overTop = !!item && !!folder && topListState() && !!topList?.sections.some((s) => s.items.includes(item));
  const listFolder = overTop ? null : folder;
  const shownFolder = listFolder ? inFolder : undefined;
  const list = useMemo(() => !listing ? undefined : !listFolder ? topList : shownFolder && (searching ? shelfSearchList(shownFolder.items, [], query, category)
    : shelfList(shownFolder.items, [], listFolder, category, sort, today)), [listing, listFolder, shownFolder, category, sort, today, topList, searching, query]);
  // Each list starts on every type: one picked at the top is not carried into a folder, nor back.
  useEffect(() => { setCategory("all"); }, [listFolder]);
  // The item the address names is never filtered out of sight (a link, Back): the filter goes back to every type.
  // Only when the address changes, the list arrives or the split goes (then the narrow list is all that
  // shows it): beside a preview, a type picked afterwards still filters.
  useEffect(() => {
    if (item) setCategory((current) => current !== "all" && shelfCategory(item.kind) !== current ? "all" : current);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- not on each pick
  }, [folder, name, !!item, wide]);
  const picked = list && category !== "all" && list.categories.includes(category) ? category : "all";
  // As tall as the Study's tab strip (a 36 px line, then 4 px to the rule): the rule stays put between the two.
  const header = <div className="flex items-center gap-2 border-b pb-1">
    {listFolder && <Tip label={t("back")} side="bottom">
      <Button variant="ghost" size="icon" aria-label={t("back")} onClick={leaveFolder} data-shelf-back=""
        className="-ml-1.5 size-8 shrink-0 rounded-lg text-muted-foreground max-phone:size-9 pointer-coarse:size-9 hover:bg-foreground/[0.07] hover:text-foreground"><ArrowLeft strokeWidth={1.75} /></Button>
    </Tip>}
    <h1 className={cn("m-0 flex min-w-0 flex-1 items-baseline gap-2 px-0.5 leading-9", query !== null && "sr-only")}>
      <span className="truncate text-[15px] font-semibold text-foreground">{listFolder ?? t("label")}</span>
      {shownFolder && <span className="shrink-0 text-[12px] text-muted-foreground">{t("count", { count: shownFolder.count })}</span>}</h1>
    <ShelfSearch query={query} onQuery={setQuery} disabled={!listing} inert={inert} />
    <ShelfMenu view={view} onView={setView} category={picked} categories={list?.categories ?? []} onCategory={setCategory} sort={sort} onSort={setSort} onRefresh={refresh} />
  </div>;
  const body = <div className="min-h-0 flex-1 overflow-y-auto pt-4 pb-10 [scrollbar-color:var(--scrollbar)_transparent] [scrollbar-width:thin]">
    {resource.state === "loading" && <ShelfSkeleton />}
    {resource.state === "error" && <Alert variant="destructive" className={cn(waited && "motion-fade")}><AlertCircle aria-hidden="true" />
      <AlertDescription>{resource.code === "shelf_unreadable" ? t("error.unreadable") : t("error.other")}</AlertDescription></Alert>}
    {(listFolder ? shownFolder?.truncated : listing?.truncated) && <p data-shelf-truncated="" className="m-0 mb-3 px-0.5 text-[12px] text-muted-foreground">{t("truncated")}</p>}
    {folderGone && <p role="status" className="m-0 mb-4 rounded-lg border bg-muted/40 px-3 py-2 text-[13px] text-muted-foreground">{t("folder.missing", { name: folder })}</p>}
    {!wide && items && name && !item && !folderGone && <Missing name={name} />}
    {listing && !listFolder && !listing.items.length && !folders.length && <Empty className={cn(card, waited && "motion-fade")}><EmptyHeader><EmptyMedia variant="icon"><Library strokeWidth={1.75} /></EmptyMedia><EmptyDescription><EmptyText /></EmptyDescription></EmptyHeader></Empty>}
    {shownFolder && !shownFolder.count && <p role="status" className={cn("m-0 px-0.5 text-[13px] text-muted-foreground", waited && "motion-fade")}>{t("folder.nothing")}</p>}
    {searching && list && list.categories.length > 0 && <div role="group" aria-label={t("menu.type")} className="group/chips isolate mb-4 flex flex-wrap gap-1.5">
      {(["all", ...list.categories] as const).map((value) => <button key={value} type="button" data-press="control" data-shelf-chip={value} aria-pressed={picked === value} onClick={() => setCategory(value)}
        className={cn("group/chip relative h-7 rounded-full border bg-card px-3 text-[12.5px] transition-[border-color,scale] outline-none focus-visible:ring-2 focus-visible:ring-ring/60 pointer-coarse:h-8",
          picked !== value && "hover:border-foreground/25")}>
        {picked === value && <SelectionPill layoutId={chipPill} selected={value} radius={999} className="-inset-px bg-foreground" />}
        {/* Readable all the way while the pill travels: every label takes a midtone that reads on the card and on the pill
            until the pill has arrived; then the picked one turns light. */}
        <span className={cn(selectionContent, picked === value ? "text-background transition-colors" : "text-muted-foreground group-hover/chip:text-foreground",
          "group-has-[[data-gliding]]/chips:text-(--foreground-mid) group-has-[[data-gliding]]/chips:transition-none")}>{t(`filter.${value}`)}</span></button>)}
    </div>}
    {searching && list && !list.sections.length && !list.folders?.length && <div role="status" data-shelf-no-results="" className={cn(card, "flex flex-col items-center gap-2 px-6 py-10 text-center")}>
      <SearchX className="size-6 text-muted-foreground" strokeWidth={1.5} aria-hidden="true" />
      <p className="m-0 text-[13px] text-muted-foreground">{t("search.none", { query: query?.trim() ?? "" })}</p></div>}
    {!searching && picked !== "all" && <button type="button" data-press="control" data-shelf-filter={picked} aria-label={t("filter.clear", { type: t(`filter.${picked}`) })} onClick={() => setCategory("all")}
      className="mb-4 inline-flex h-7 items-center gap-1 rounded-full bg-foreground pr-2 pl-3 text-[12.5px] text-background transition-[scale] outline-none focus-visible:ring-2 focus-visible:ring-ring/60 pointer-coarse:h-8">
      {t(`filter.${picked}`)}<X className="size-3.5 opacity-70" strokeWidth={2} aria-hidden="true" /></button>}
    {list && (list.sections.length > 0 || (list.folders ?? (picked === "all" && !listFolder ? folders : [])).length > 0) && <ShelfList key={`${listFolder ?? ""}:${searching}`} sections={list.sections}
      folders={list.folders ?? (listFolder || picked !== "all" ? [] : folders)} marks={list.marks} listFolder={listFolder} view={view} folder={folder} name={name} select={wide} enter={waited && !searching} />}
  </div>;
  let page;
  if (wide) {
    page = <main id="shelf" tabIndex={-1} inert={inert} data-testid="shelf" data-layout="split" data-view={view} className="flex min-h-0 min-w-0 flex-1 outline-none">
      <section aria-label={t("label")} className="flex min-h-0 w-[min(440px,40%)] shrink-0 flex-col border-r px-6 pt-2">{header}{body}</section>
      {items && name && !item && !folderGone ? <div className="flex-1 p-6"><Missing name={name} /></div> : <ShelfPane key={item ? shelfPath(item) : ""} item={item} />}
    </main>;
  } else if (name && item?.kind === "page") {
    page = <PageView item={item} inert={inert} />;
  } else {
    page = <main id="shelf" tabIndex={-1} inert={inert} data-testid="shelf" data-layout="list" data-view={view}
      className="mx-auto flex min-h-0 w-full max-w-[1040px] min-w-0 flex-1 flex-col px-10 pt-2 outline-none max-overlay:px-6 max-[800px]:px-5 max-phone:px-4 max-phone:pt-1">
      {header}{body}
    </main>;
  }
  return <ShelfActionsContext.Provider value={actions}><div ref={measure} className="flex min-h-0 min-w-0 flex-1">{page}</div>
    <DeleteDialog item={deleting} onClose={() => setDeleting(null)} onDelete={remove} onGone={refresh} />
    <ShelfToast toast={toast} onDone={endToast} />
  </ShelfActionsContext.Provider>;
}

/** The page's way to write: the session's bootstrap (with its capabilities) and how to renew it (Study's Mutator). */
interface ShelfMutator { bootstrap?: WebBootstrap; refresh: () => Promise<WebBootstrap> }

/** The listing without these paths (`<name>` or `<folder>/<name>`); a folder's count goes down with them. */
function withoutPaths(listing: WebShelf, paths: ReadonlySet<string>): WebShelf {
  const keep = (item: WebShelfItem) => !paths.has(shelfPath(item));
  return { ...listing, items: listing.items.filter(keep), folders: listing.folders.map((f) => {
    const items = f.items.filter(keep);
    return items.length === f.items.length ? f : { ...f, items, count: f.count - (f.items.length - items.length) };
  }) };
}

/** "Delete “title”?" with what happens to it; a refusal is said in place, and the list read again. */
function DeleteDialog({ item, onClose, onDelete, onGone }: { item: WebShelfItem | null; onClose: () => void; onDelete: (item: WebShelfItem) => Promise<void>; onGone: () => void }) {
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

type ShelfView = "list" | "grid";
const VIEWS: readonly ShelfView[] = ["list", "grid"];
const SORTS: readonly ShelfSort[] = ["recent", "name", "size"];
const VIEW_KEY = "tomo.shelf.view";
const SORT_KEY = "tomo.shelf.sort";

/** One of `values`, kept on this device (localStorage, which may be unavailable: then for this page only). */
function useStoredChoice<T extends string>(key: string, values: readonly T[], fallback: T): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() => {
    try { const stored = localStorage.getItem(key); return values.find((v) => v === stored) ?? fallback; } catch { return fallback; }
  });
  const set = useCallback((next: T) => {
    setValue(next);
    try { localStorage.setItem(key, next); } catch { /* Storage can be unavailable. */ }
  }, [key]);
  return [value, set];
}

interface ShelfSection { key: ShelfWhen | "all" | "results"; items: WebShelfItem[] }
/**
 * What one list shows: its sections, and the types it can be narrowed to.
 * A search's also says which folders it found (in place of the tags) and
 * where each title matched (by path).
 */
interface ShelfListContent { sections: ShelfSection[]; categories: ShelfCategory[]; folders?: WebShelfFolder[]; marks?: ReadonlyMap<string, readonly [number, number]> }

/** A search's results (search.ts), best first, one list; narrowed by a type when one is picked. */
function shelfSearchList(everything: readonly WebShelfItem[], folders: readonly WebShelfFolder[], query: string | null, category: ShelfCategory | "all"): ShelfListContent {
  const hits = shelfSearch(everything, query ?? "");
  const found = hits.map((hit) => hit.item);
  const categories = shelfCategories(found);
  const shown = new Set(shelfFiltered(found, category !== "all" && categories.includes(category) ? category : "all"));
  const marks = new Map<string, readonly [number, number]>();
  for (const hit of hits) if (hit.title) marks.set(shelfPath(hit.item), hit.title);
  return { sections: shown.size ? [{ key: "results", items: hits.map((hit) => hit.item).filter((item) => shown.has(item)) }] : [], categories, marks,
    folders: shelfFolderSearch(folders, query ?? "") };
}

/**
 * A folder's files, or the top's. At the top with every type: Today (in
 * folders too), This week, Earlier. A type picked at the top looks through
 * every file, folders included. Another order than Recent is one list (at
 * the top with every type, the top's files: a folder's stay in it).
 */
function shelfList(top: readonly WebShelfItem[], folders: readonly WebShelfFolder[], folder: string | null, category: ShelfCategory | "all", sort: ShelfSort, today: number): ShelfListContent {
  const everything = folder ? [...top] : shelfEverything(top, folders);
  const categories = shelfCategories(everything);
  const picked = category !== "all" && categories.includes(category) ? category : "all";
  const pool = picked === "all" && !folder ? [...top] : [...shelfFiltered(everything, picked)];
  let sections: ShelfSection[];
  if (sort !== "recent") sections = [{ key: "all", items: shelfSorted(pool, sort) }];
  else {
    const split = picked === "all" && !folder ? shelfHome(top, folders, today) : shelfSections(shelfSorted(pool, "recent"), today);
    sections = SHELF_WHENS.map((key) => ({ key, items: split[key] }));
  }
  return { sections: sections.filter((s) => s.items.length > 0), categories };
}

/** The title with what a search matched in it marked: the accent, bolder, no fill. */
function Marked({ text, at: [start, length] }: { text: string; at: readonly [number, number] }) {
  return <>{text.slice(0, start)}<mark data-shelf-mark="" className="bg-transparent font-semibold text-primary">{text.slice(start, start + length)}</mark>{text.slice(start + length)}</>;
}

/**
 * Search by name: a button that opens a field in the header (or `/` anywhere
 * on the page but a text field). Escape clears the words, then closes; closing
 * gives focus back to the button.
 */
function ShelfSearch({ query, onQuery, disabled, inert }: { query: string | null; onQuery: (query: string | null) => void; disabled: boolean; inert: boolean }) {
  const { t } = useTranslation("shelf");
  const field = useRef<HTMLInputElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const open = query !== null;
  useEffect(() => { if (open) field.current?.focus(); }, [open]);
  useEffect(() => {
    if (open || disabled || inert) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
      if (document.querySelector("[data-file-preview], [role=dialog]")) return;
      e.preventDefault();
      onQuery("");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, disabled, inert, onQuery]);
  const close = () => { onQuery(null); requestAnimationFrame(() => button.current?.focus()); };
  if (!open) return <Tip label={t("search.label")} side="bottom">
    <Button ref={button} variant="ghost" size="icon" aria-label={t("search.label")} aria-keyshortcuts="/" disabled={disabled} onClick={() => onQuery("")} data-shelf-search-open=""
      className="size-8 shrink-0 rounded-lg text-muted-foreground max-phone:size-9 pointer-coarse:size-9 hover:bg-foreground/[0.07] hover:text-foreground [&_svg:not([class*='size-'])]:size-4">
      <Search strokeWidth={1.75} /></Button>
  </Tip>;
  return <div role="search" className="motion-fade flex min-w-0 flex-1 items-center gap-1.5">
    <div className="relative flex min-w-0 flex-1 items-center">
      <Search className="pointer-events-none absolute left-2.5 size-4 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
      <Input ref={field} type="search" value={query} onChange={(e) => onQuery(e.target.value)} placeholder={t("search.placeholder")} aria-label={t("search.label")} data-shelf-search=""
        enterKeyHint="search" autoComplete="off" spellCheck={false}
        onKeyDown={(e) => { if (e.key !== "Escape") return; e.preventDefault(); e.stopPropagation(); if (query) onQuery(""); else close(); }}
        className="h-8 rounded-lg bg-card pl-8 text-[14px] shadow-none max-phone:h-9 pointer-coarse:h-9 [&::-webkit-search-cancel-button]:hidden" />
    </div>
    <Button variant="ghost" size="sm" onClick={close} data-shelf-search-close="" className="h-8 shrink-0 rounded-lg px-2 text-[13px] text-muted-foreground hover:text-foreground max-phone:h-9">{t("search.cancel")}</Button>
  </div>;
}

/** The one menu: view, type, order, and a refresh. Filled while a type narrows the list. */
function ShelfMenu({ view, onView, category, categories, onCategory, sort, onSort, onRefresh }: {
  view: ShelfView; onView: (view: ShelfView) => void; category: ShelfCategory | "all"; categories: readonly ShelfCategory[]; onCategory: (category: ShelfCategory | "all") => void;
  sort: ShelfSort; onSort: (sort: ShelfSort) => void; onRefresh: () => void;
}) {
  const { t } = useTranslation("shelf");
  const filtered = category !== "all";
  const label = "px-2 pt-1.5 pb-1 text-[11px] font-medium text-muted-foreground";
  const row = "rounded-lg py-1.5 text-[13px]";
  return <DropdownMenu modal={false}>
    <Tip label={t("menu.label")} side="bottom">
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" aria-label={t("menu.label")} data-shelf-menu="" data-filtered={filtered || undefined}
          className={cn("size-8 shrink-0 rounded-lg max-phone:size-9 pointer-coarse:size-9 [&_svg:not([class*='size-'])]:size-4",
            filtered ? "bg-foreground text-background hover:bg-foreground/85 hover:text-background" : "text-muted-foreground hover:bg-foreground/[0.07] hover:text-foreground")}>
          <ListFilter strokeWidth={1.75} /></Button>
      </DropdownMenuTrigger>
    </Tip>
    <DropdownMenuContent align="end" className="w-52 rounded-xl p-1">
      <DropdownMenuLabel className={label}>{t("menu.view")}</DropdownMenuLabel>
      <DropdownMenuRadioGroup value={view} onValueChange={(value) => onView(value === "grid" ? "grid" : "list")}>
        <DropdownMenuRadioItem value="list" className={row}><List strokeWidth={1.75} />{t("view.list")}</DropdownMenuRadioItem>
        <DropdownMenuRadioItem value="grid" className={row}><LayoutGrid strokeWidth={1.75} />{t("view.grid")}</DropdownMenuRadioItem>
      </DropdownMenuRadioGroup>
      {categories.length > 0 && <>
        <DropdownMenuSeparator />
        <DropdownMenuLabel className={label}>{t("menu.type")}</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={category} onValueChange={(value) => onCategory(categories.find((c) => c === value) ?? "all")}>
          {(["all", ...categories] as const).map((value) => <DropdownMenuRadioItem key={value} value={value} className={row} data-shelf-type={value}>{t(`filter.${value}`)}</DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
      </>}
      <DropdownMenuSeparator />
      <DropdownMenuLabel className={label}>{t("menu.sort")}</DropdownMenuLabel>
      <DropdownMenuRadioGroup value={sort} onValueChange={(value) => onSort(SORTS.find((s) => s === value) ?? "recent")}>
        {SORTS.map((value) => <DropdownMenuRadioItem key={value} value={value} className={row}>{t(`sort.${value}`)}</DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup>
      <DropdownMenuSeparator />
      <DropdownMenuItem className={row} onSelect={onRefresh}><RefreshCw strokeWidth={1.75} />{t("refresh")}</DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>;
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
    observer.current = new ResizeObserver(([entry]) => { if (entry) setWide(entry.contentRect.width >= px); });
    observer.current.observe(node);
  }, [px]);
  return [measure, wide];
}

function Missing({ name }: { name: string }) {
  const { t } = useTranslation("shelf");
  return <p role="status" className="m-0 mb-4 rounded-lg border bg-muted/40 px-3 py-2 text-[13px] text-muted-foreground">{t("missing", { name })}</p>;
}

/**
 * The folder tags (all of them, wrapping), then the sections. `select`: an
 * item selects itself for the preview beside the list instead of opening.
 * `enter`: the list arrived after a visible wait, and its items rise in, one
 * after another. Arrived at once, the items it opened with are simply there;
 * one shown later (another type, a new item) still rises in.
 */
function ShelfList({ sections, folders, marks, listFolder, view, folder, name, select, enter }: {
  sections: readonly ShelfSection[]; folders: readonly WebShelfFolder[]; marks?: ReadonlyMap<string, readonly [number, number]>; listFolder: string | null; view: ShelfView;
  folder: string | null; name: string | null; select: boolean; enter: boolean;
}) {
  const { t } = useTranslation("shelf");
  // A folder is kept by `/<name>`: an item's path never starts with a slash, so the two never meet.
  const [there] = useState(() => new Set(enter ? [] : [...sections.flatMap((s) => s.items.map(shelfPath)), ...folders.map((f) => `/${f.name}`)]));
  let index = 0;
  const delay = () => ({ animationDelay: `${Math.min(index++, 12) * 24}ms` });
  return <>
    {folders.length > 0 && <nav aria-label={t("folder.section")} data-shelf-section="folders" className="mb-5">
      <ul className="m-0 flex list-none flex-wrap gap-2 p-0">
        {folders.map((f) => <li key={f.name} className={cn("flex min-w-0", !there.has(`/${f.name}`) && "motion-enter")}><FolderTag folder={f} /></li>)}
      </ul>
    </nav>}
    {sections.map(({ key, items }) => <section key={key} aria-labelledby={key === "all" || key === "results" ? undefined : `shelf-${key}`}
      aria-label={key === "all" ? t("label") : key === "results" ? t("search.results", { count: items.length }) : undefined} data-shelf-section={key} className="mb-6 last:mb-0">
      {key !== "all" && key !== "results" && <h2 id={`shelf-${key}`} className="m-0 mb-2 px-0.5 text-[12px] font-medium text-muted-foreground">{t(`week.${key}`)}</h2>}
      <ul className={cn("m-0 list-none p-0", view === "list" ? cn(card, "overflow-hidden") : "grid grid-cols-[repeat(auto-fill,minmax(168px,1fr))] gap-3 max-phone:grid-cols-2 max-phone:gap-2")}>
        {items.map((entry) => {
          const path = shelfPath(entry);
          const addressed = entry.name === name && (entry.folder ?? null) === folder;
          return <li key={path} className={cn("flex min-w-0", view === "list" && "[&+&]:border-t", !there.has(path) && "motion-enter")} style={there.has(path) ? undefined : delay()}>
            <ShelfCard item={entry} view={view} inFolder={!!listFolder} mark={marks?.get(path)} autoOpen={!select && addressed} selected={select && addressed} select={select} /></li>;
        })}
      </ul>
    </section>)}
  </>;
}

/**
 * The Shelf's history: an item opened from the list is a step over the list's
 * entry, marked in `history.state` (so it holds across a remount, a resize
 * past the split), and closing it, Back, or the page's own back button all
 * land on the list. Back never leaves the Shelf from an item opened here.
 */
type ShelfState = { shelfFromList?: true; shelfFolderFromTop?: true; shelfFromTop?: true; shelfTopList?: true } | null;
const stateOf = (): NonNullable<ShelfState> => (history.state as ShelfState) ?? {};
const fromList = () => stateOf().shelfFromList === true;
/** An item over a folder's list that was itself a step over the top list (shelfFromTop): leaving the folder from it is two steps back. */
const folderFromTop = () => stateOf().shelfFolderFromTop === true;
/** A folder's item opened from the top list (Today, a type): the top list stays under it. */
const topListState = () => stateOf().shelfTopList === true;
const onList = () => shelfRouteOf(window.location.hash)?.name == null;
/** A folder opened from the top list is a step over it, as an item is over its list: its back button is Back. */
const fromTop = () => stateOf().shelfFromTop === true;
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

/**
 * Opens an item over the list showing it (`listFolder`: the folder whose list
 * that is; null for the top list, which can show a folder's file too). From
 * an item's own link (no list behind it), the list is put in its entry first.
 */
function openShelfItem(name: string, folder: string | null, listFolder: string | null) {
  const route = shelfRouteOf(window.location.hash);
  if (route?.name === name && route.folder === folder) return;
  const overTop = listFolder === null && folder !== null;
  const over = (state: NonNullable<ShelfState>): ShelfState => ({ ...state, ...(overTop ? { shelfTopList: true as const } : {}) });
  const listOf = (r: typeof route) => r && (r.name === null ? r.folder : topListState() ? null : r.folder);
  // A change of pick: still one step, over the same list as before.
  if (!onList() && fromList() && listOf(route) === listFolder) {
    setShelfHash(name, "replace", over(folderFromTop() ? { shelfFromList: true, shelfFolderFromTop: true } : { shelfFromList: true }), folder);
    return;
  }
  if (!onList() || listOf(route) !== listFolder) setShelfHash(null, "replace", null, listFolder);
  setShelfHash(name, "push", over(listFolder !== null && fromTop() ? { shelfFromList: true, shelfFolderFromTop: true } : { shelfFromList: true }), folder);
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
  setShelfHash(null, "push", { shelfFromTop: true }, folder);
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
  return <div className={cn(card, "motion-wait overflow-hidden")} aria-hidden="true">
    {Array.from({ length: 5 }, (_, i) => <div key={i} className="flex items-center gap-3 border-t px-3 py-2.5 first:border-t-0">
      <Skeleton className="size-9 rounded-lg" /><div className="flex flex-1 flex-col gap-1.5"><Skeleton className="h-3.5 w-1/2" /><Skeleton className="h-3 w-1/3" /></div></div>)}</div>;
}

/** Today: the time. Yesterday, then the weekday within this week. Earlier: the date (with the year when another). */
function useShelfTime(at: number): string {
  const today = useToday();
  const now = useItemTime(at);
  if (at >= today) return formatDate(at, { hour: "numeric", minute: "2-digit" });
  if (at >= dayStart(today - 1)) { const day = formatRelativeUnit(-1, "day"); return day.charAt(0).toLocaleUpperCase() + day.slice(1); }
  if (at >= weekStart(today)) return formatDate(at, { weekday: "long" });
  return formatDate(at, { month: "short", day: "numeric", ...(new Date(at).getFullYear() !== new Date(now).getFullYear() ? { year: "numeric" } : {}) });
}

/** Kind (in a list), folder (outside it), time; "Updated … · runs sandboxed, offline" above a page. */
function ShelfMeta({ item, kind = true, folder = false, sandboxed }: { item: WebShelfItem; kind?: boolean; folder?: boolean; sandboxed?: boolean }) {
  const { t } = useTranslation("shelf");
  const time = useShelfTime(item.updatedAt);
  if (sandboxed) return t("sandboxed", { time });
  return [kind ? t(`kind.${item.kind}`) : undefined, folder ? item.folder : undefined, time].filter(Boolean).join(" · ");
}

/** A folder: a small tag, its name and how many files. Opens at its own address. */
const FolderTag = memo(function FolderTag({ folder }: { folder: WebShelfFolder }) {
  const { t } = useTranslation("shelf");
  return <button type="button" data-shelf-folder={folder.name} data-press="control" onClick={() => enterFolder(folder.name)} aria-label={t("folder.open", { name: folder.name })}
    className="flex h-8 max-w-full min-w-0 items-center gap-1.5 rounded-full border bg-card px-3 text-[13px] text-foreground shadow-(--shadow-card) transition-[border-color,scale] outline-none hover:border-foreground/25 focus-visible:ring-2 focus-visible:ring-ring/60 pointer-coarse:h-9">
    <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
    <span className="truncate">{folder.name}</span>
    <span className="shrink-0 text-[11.5px] text-muted-foreground tabular-nums">{folder.count}</span>
  </button>;
});

/** What an item's menu does beyond the item itself: delete (with the page's confirmation), and a short notice. */
interface ShelfActions { canDelete: boolean; askDelete: (item: WebShelfItem) => void; notify: (text: string) => void }
const ShelfActionsContext = createContext<ShelfActions>({ canDelete: false, askDelete: () => {}, notify: () => {} });

/**
 * Touch and hold (a finger, half a second, not moving) or a right click opens
 * the item's menu, as a long press does on iOS; the tap that ends the hold
 * opens nothing.
 */
function useLongPress(onLong: () => void) {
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
function ShelfItemMenu({ item, open, onOpen, onDownload, className }: { item: WebShelfItem; open: boolean; onOpen: (open: boolean) => void; onDownload: () => void; className: string }) {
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
      <DropdownMenuItem className={row} onSelect={onDownload}><Download strokeWidth={1.75} />{t("actions.download")}</DropdownMenuItem>
      <DropdownMenuItem className={row} onSelect={() => void copyLink()}><Link2 strokeWidth={1.75} />{t("actions.copyLink")}</DropdownMenuItem>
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
function ShelfToast({ toast, onDone }: { toast: { key: number; text: string; undo?: () => void } | null; onDone: () => void }) {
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

/**
 * One item, a row (list) or a card (grid). A page opens at its own address
 * (`#shelf/<name>`); Markdown, text, PDF and pictures open in place; the rest
 * downloads. `autoOpen`: the address named it, so a preview opens as the list
 * arrives. `inFolder`: the list is its folder's, so the folder goes unsaid.
 */
const ShelfCard = memo(function ShelfCard({ item, view, inFolder, mark, autoOpen, selected, select }: {
  item: WebShelfItem; view: ShelfView; inFolder: boolean; mark?: readonly [number, number]; autoOpen: boolean; selected: boolean; select: boolean;
}) {
  const { t } = useTranslation("shelf");
  const url = shelfFileUrl(shelfPath(item));
  const backToList = closeToList;
  const file = useFileOpener(item.name, url, backToList, undefined, isVideoName(item.name) ? shelfVideoUrl(shelfPath(item)) : undefined);
  const [picture, setPicture] = useState<string | undefined>();
  const Icon = ICONS[item.kind];
  const listFolder = inFolder ? item.folder ?? null : null;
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
    // A page, note, text or picture opens through its address, so the address always says what is open
    // (and a window widened past the split shows the same item in the pane).
    if (select || item.kind === "page" || item.kind === "image" || file.kind === "markdown" || file.kind === "text") { openShelfItem(item.name, item.folder ?? null, listFolder); return; }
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
  const actions = useContext(ShelfActionsContext);
  const [menu, setMenu] = useState(false);
  const press = useLongPress(() => setMenu(true));
  const meta = file.failed ? <span className="text-destructive">{t("failed")}</span> : <ShelfMeta item={item} kind={view === "list"} folder={!inFolder && !!item.folder} />;
  const grid = view === "grid";
  return <div data-shelf-item={item.name} data-shelf-path={shelfPath(item)} data-kind={item.kind} data-press={grid ? "card" : "row"} {...press}
    className={cn("group relative flex min-w-0 flex-1 items-stretch select-none [-webkit-touch-callout:none]",
      grid ? cn(card, "overflow-hidden transition-[translate,scale,box-shadow,border-color] duration-(--motion-quick) ease-(--ease-soft) hover:-translate-y-px hover:border-foreground/20 hover:shadow-sm", selected && "border-foreground/30")
        : "transition-colors hover:bg-foreground/[0.03]",
      selected && "bg-accent hover:bg-accent")}>
    <button type="button" onClick={open} aria-label={t("open", { title: item.title })} aria-current={selected || undefined}
      aria-keyshortcuts={actions.canDelete ? "Delete Meta+Backspace" : undefined}
      onKeyDown={(e) => { if (actions.canDelete && (e.key === "Delete" || (e.key === "Backspace" && e.metaKey))) { e.preventDefault(); actions.askDelete(item); } }}
      className={cn("flex min-w-0 flex-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset", grid ? "flex-col rounded-xl" : "items-center gap-3 px-3 py-2.5")}>
      {grid
        ? <span className="grid aspect-[4/3] w-full place-items-center border-b bg-muted/40" aria-hidden="true">
          <span className={cn("grid size-11 place-items-center rounded-xl", TINTS[item.kind])}><Icon className="size-5" strokeWidth={1.75} /></span></span>
        : <span className={cn("grid size-9 shrink-0 place-items-center rounded-lg", TINTS[item.kind])} aria-hidden="true"><Icon className="size-[18px]" strokeWidth={1.75} /></span>}
      <span className={cn("flex min-w-0 flex-1 flex-col gap-0.5", grid ? "px-3 pt-2 pb-2.5" : "pr-7")}>
        <span className="truncate text-[14px] leading-snug font-medium text-foreground">{mark ? <Marked text={item.title} at={mark} /> : item.title}</span>
        <span className="flex min-w-0 items-center gap-1.5 text-[12px] text-muted-foreground">
          {grid && <Icon className={cn("size-3.5 shrink-0", tintText(item.kind))} strokeWidth={1.75} aria-hidden="true" />}
          <span className="truncate">{meta}</span></span>
      </span>
    </button>
    <ShelfItemMenu item={item} open={menu} onOpen={setMenu} onDownload={() => void file.download()}
      className={grid ? "top-2 right-2 bg-card/90" : "top-1/2 right-2 -translate-y-1/2"} />
    {/* Overlays go to <body>: the card moves (hover lift, entrance), and a transformed ancestor would trap a fixed overlay inside it. */}
    {createPortal(<>{file.overlay}
      {item.kind === "image" && <Lightbox src={picture} pictures={picture ? [picture] : []} onShow={() => {}} onClose={closePicture} />}</>, document.body)}
  </div>;
});

/**
 * A page or small app, full size, in an iframe sandboxed twice: this
 * attribute and the response's CSP (src/web/api/shelf.ts shelfPageCsp). It runs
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
        <span className="truncate text-[11.5px] text-muted-foreground">{failed ? <span className="text-destructive">{t("failed")}</span> : <ShelfMeta item={item} sandboxed />}</span>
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
  // The item whose video the browser could not show: it gets the no-preview card (and its download) instead.
  const version = `${shelfPath(item)}:${item.updatedAt}`;
  const [failedVideo, setFailedVideo] = useState<string>();
  const video = isVideoName(item.name) && failedVideo !== version;
  let content;
  if (item.kind === "page") {
    content = <iframe key={`${shelfPath(item)}:${item.updatedAt}`} src={url} title={item.title} sandbox={SHELF_FRAME_SANDBOX} referrerPolicy="no-referrer" data-testid="shelf-frame"
      className="size-full rounded-xl border bg-white shadow-xs" />;
  } else if (item.kind === "pdf" && framesPdf && pdf === "pdf") {
    // The browser's own viewer, from the PDF route. No sandbox attribute: no browser shows a PDF in a
    // sandboxed frame; the response's CSP sandboxes it where the viewer allows (src/web/api/shelf.ts shelfPdfCsp).
    content = <iframe key={`${shelfPath(item)}:${item.updatedAt}`} src={shelfPdfUrl(shelfPath(item), isWebKit())} title={item.title} referrerPolicy="no-referrer" data-testid="shelf-pdf"
      className="size-full rounded-xl border bg-muted/30 shadow-xs" />;
  } else if (video) {
    content = <div className="grid size-full place-items-center">
      <VideoPlayer key={version} src={shelfVideoUrl(shelfPath(item))} title={item.title} onFailed={() => setFailedVideo(version)} data-testid="shelf-video"
        className="max-h-full max-w-full rounded-xl shadow-xs" /></div>;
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
          : <ShelfMeta item={item} sandboxed={item.kind === "page"} />}</span>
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
