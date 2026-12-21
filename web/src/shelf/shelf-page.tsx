import { memo, useContext, useMemo, useCallback, useEffect, useId, useRef, useState, type Ref } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, ArrowLeft, Download, ExternalLink, Folder as FolderIcon, LayoutGrid, Library, List, ListFilter, Maximize2, Minimize2, RefreshCw, Search, SearchX, X, Pin } from "lucide-react";
import type { ShelfKind } from "../../../src/shelf/files.js";
import type { WebBootstrap, WebShelf, WebShelfFolder, WebShelfItem, WebShelfTrashed } from "../../../src/web/protocol.js";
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
import { PREVIEW_LIMIT } from "../attachments.js";
import { formatSize } from "../uploads.js";
import { onResume } from "../resume.js";
import { useResource } from "../study-data.js";
import { useWaitShown } from "../motion.js";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia } from "@/components/ui/empty";
import { useToday } from "../subsessions.js";
import { trapTab, useMediaQuery } from "../layers.js";
import { isWebKit, NO_PDF_FRAME_QUERY } from "../pdf-frame.js";
import { isVideoName, VideoPlayer } from "../video-player.js";
import { shelfHash, shelfPath, shelfRouteOf } from "./route.js";
import { SHELF_FRAME_SANDBOX, SHELF_ICONS, SHELF_IMAGE_TYPES, shelfFileUrl, shelfPdfUrl, shelfVideoUrl } from "./shared.js";
import type { ShelfAsk } from "./ask.js";
import { PanePicture, ShelfPicturesContext, useShelfPictures } from "./pictures.js";
import { usePdfCheck, useShelfRead } from "./reads.js";
import { DeleteDialog, PinItem, ShelfActionsContext, ShelfItemMenu, ShelfToast, useLongPress, type ShelfActions, type ShelfNotice, type ShelfStuckNotice } from "./item-actions.js";
import { shelfIndex, shelfSearch, shelfWords, type ShelfIndexed, type ShelfRange } from "./search.js";
import { dayStart, SHELF_WHENS, shelfCategories, shelfCategory, shelfEverything, shelfFiltered, shelfFoldedByFolder, shelfFoldersPinnedFirst, shelfHome, isShelfFolderGroup, shelfPinned, shelfSections, shelfSorted, weekStart, type ShelfCategory, type ShelfFolderGroup, type ShelfSort, type ShelfWhen } from "./groups.js";

registerNamespace("shelf", enShelf, zhShelf);

/** The Study's card surface (study-ui.tsx), restated so this chunk does not pull the Study's in. */
const card = "rounded-xl border bg-card shadow-(--shadow-card)";

// i18n-dynamic: shelf:kind.*
// i18n-dynamic: shelf:filter.*
// i18n-dynamic: shelf:week.*
// i18n-dynamic: shelf:sort.*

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
 * Excel) is downloaded. Wider, the list takes the width; with an item open
 * (the address names it), the list goes left and the item is previewed on
 * the right (ShelfPane).
 *
 * A folder (one level, src/shelf/files.ts) opens at its own address
 * (`#shelf/<folder>/`), and its back button (or Back) returns to the top. A
 * folder's file opened from the top list (Today, a filter) keeps the top list
 * under it (`shelfTopList` in history.state).
 *
 * `side`: a column beside the conversation in the middle (main.tsx), narrow whatever the window.
 */
export function ShelfPage({ folder, name, inert, mutator, onAsk, side }: {
  folder: string | null; name: string | null; inert: boolean; mutator?: ShelfMutator; onAsk?: (ask: ShelfAsk) => void; side?: boolean }) {
  const { t } = useTranslation("shelf");
  const [reload, setReload] = useState(0);
  useEffect(() => onResume(() => setReload((n) => n + 1)), []);
  const [resource, refresh] = useResource<WebShelf>("/shelf", reload);
  const waited = useWaitShown(resource.state === "loading");
  const [category, setCategory] = useState<ShelfCategory | "all">("all");
  // The search field, open (with its words, kept while an item it found is open) or not.
  const [query, setQuery] = useState<string | null>(null);
  const searching = query !== null && shelfWords(query).length > 0;
  const chipPill = useId();
  const [view, setView] = useStoredChoice(VIEW_KEY, VIEWS, "list");
  const [sort, setSort] = useStoredChoice(SORT_KEY, SORTS, "recent");
  // Closing the search gives back the type picked before it opened (a chip picked while searching is the search's).
  const typeBeforeSearch = useRef<ShelfCategory | "all">("all");
  const onQuery = useCallback((next: string | null) => {
    if (query === null && next !== null) typeBeforeSearch.current = category;
    if (query !== null && next === null) setCategory(typeBeforeSearch.current);
    setQuery(next);
  }, [query, category]);
  const [measure, wide] = useWiderThan(SHELF_SPLIT_PX);
  const today = useToday();
  const read = resource.state === "ready" ? resource.value : undefined;
  // Deleted here and not yet gone from a fresh read: left out meanwhile.
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => { setHidden(new Set()); }, [read]);
  const listing = useMemo(() => read && (hidden.size ? withoutPaths(read, hidden) : read), [read, hidden]);
  const [toast, setToast] = useState<ShelfNotice | null>(null);
  const notify = useCallback((text: string, undo?: () => void) => setToast({ key: Date.now(), text, ...(undo ? { undo } : {}) }), []);
  const endToast = useCallback(() => setToast(null), []);
  const [deleting, setDeleting] = useState<WebShelfItem | null>(null);
  const canDelete = mutator?.bootstrap?.capabilities?.shelfDelete === true;
  // What the owner pinned (newest first): the last answer of a pin change, until the next read.
  const [pinsNow, setPinsNow] = useState<string[] | null>(null);
  useEffect(() => { setPinsNow(null); }, [read]);
  const canPin = mutator?.bootstrap?.capabilities?.shelfPin === true;
  const refocusAfterPin = useRefocusAfterPin(pinsNow);
  const pinned = useMemo(() => new Set(pinsNow ?? read?.pins ?? []), [pinsNow, read]);
  const pin = useCallback(async (path: string, on: boolean) => {
    if (!mutator?.bootstrap) return;
    try { setPinsNow((await mutate<{ pins: string[] }>("/shelf/pin", "PUT", { path, pinned: on }, mutator.bootstrap, mutator.refresh)).pins); }
    catch (error) {
      const code = error instanceof ApiError ? error.code : "";
      notify(code === "shelf_pins_full" ? t("error.pinsFull") : code === "shelf_file_not_found" ? t("error.pinGone") : t("error.pin"));
      refresh();
    }
    refocusAfterPin(path);
  }, [mutator, notify, refresh, t, refocusAfterPin]);
  const linkOrigin = mutator?.bootstrap?.externalOrigin;
  const actions = useMemo<ShelfActions>(() => ({ canDelete, askDelete: setDeleting, notify, canPin, pinned, pin, ask: onAsk, ...(linkOrigin ? { linkOrigin } : {}) }),
    [canDelete, notify, canPin, pinned, pin, onAsk, linkOrigin]);
  const focusPastRow = useFocusPastRow(listing);
  const { restore, quarantined, stuck, dismissStuck } = useRestore(mutator, notify, refresh);
  const remove = useCallback(async (target: WebShelfItem) => {
    if (!mutator?.bootstrap) throw new ApiError(0, "unavailable");
    let trashed: WebShelfTrashed;
    try { ({ trashed } = await mutate<{ trashed: WebShelfTrashed }>("/shelf/file", "DELETE", { name: shelfPath(target), updatedAt: target.updatedAt, confirm: true }, mutator.bootstrap, mutator.refresh)); }
    catch (error) {
      if (!(error instanceof ApiError) || error.code !== "shelf_file_quarantined") throw error;
      quarantined(error.detail.trashId ?? "", error.detail.trashPath ?? "shelf/.trash", error.detail.reason === "unverified");
      refresh();
      return;
    }
    focusPastRow(shelfPath(target));
    setHidden((current) => new Set(current).add(shelfPath(target)));
    // What the address names closes with it.
    if (name === target.name && folder === (target.folder ?? null)) closeToList();
    notify(t("toast.deleted", { title: target.title }), () => void restore(trashed.id, target.title));
    refresh();
  }, [mutator, name, folder, notify, restore, refresh, t, focusPastRow, quarantined]);
  const pins = useMemo(() => pinsNow ?? listing?.pins ?? [], [pinsNow, listing]);
  // A server from before folders sends none; pinned folders lead.
  const folders = useMemo(() => shelfFoldersPinnedFirst(listing?.folders ?? [], pins), [listing, pins]);
  const inFolder = folder && listing ? folders.find((f) => f.name === folder) : undefined;
  // The pictures a picture's viewer pages through: its folder's (or the top's), newest first.
  const picturesIn = useCallback((where: string | undefined) => {
    const pool = where === undefined ? listing?.items ?? [] : folders.find((f) => f.name === where)?.items ?? [];
    return shelfSorted(pool.filter((entry) => entry.kind === "image"), "recent");
  }, [listing, folders]);
  const folderGone = !!folder && !!listing && !inFolder;
  const items = listing ? (folder ? inFolder?.items ?? [] : listing.items) : undefined;
  const item = name && items ? items.find((i) => i.name === name) : undefined;
  // The top list stays under a folder's file opened from it (Today, a type, a search), whatever is picked
  // or typed afterwards: the list never jumps into the file's folder.
  const searchIndex = useMemo(() => listing ? shelfIndex(shelfEverything(listing.items, listing.folders)) : [], [listing]);
  const topList = useMemo(() => listing && (searching ? shelfSearchList(searchIndex, query, category)
    : shelfList(listing.items, folders, null, category, sort, today, pins)), [listing, folders, category, sort, today, searching, query, pins, searchIndex]);
  const overTop = !!name && !!folder && topListState();
  const listFolder = overTop ? null : folder;
  const shownFolder = listFolder ? inFolder : undefined;
  const list = useMemo(() => !listing ? undefined : !listFolder ? topList : shownFolder && (searching ? shelfSearchList(searchIndex.filter((entry) => entry.item.folder === listFolder), query, category)
    : shelfList(shownFolder.items, [], listFolder, category, sort, today, pins)), [listing, listFolder, shownFolder, category, sort, today, topList, searching, query, pins, searchIndex]);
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
    <ShelfSearch query={query} onQuery={onQuery} disabled={!listing} inert={inert} />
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
    {searching && list && list.sections.length > 0 && <p role="status" className="sr-only">{t("search.results", { count: list.sections[0]?.items.length ?? 0 })}</p>}
    {searching && list && !list.sections.length && <div role="status" data-shelf-no-results="" className={cn(card, "flex flex-col items-center gap-2 px-6 py-10 text-center")}>
      <SearchX className="size-6 text-muted-foreground" strokeWidth={1.5} aria-hidden="true" />
      <p className="m-0 max-w-full text-[13px] break-words text-muted-foreground">{t("search.none", { query: query?.trim() ?? "" })}</p></div>}
    {!searching && picked !== "all" && <button type="button" data-press="control" data-shelf-filter={picked} aria-label={t("filter.clear", { type: t(`filter.${picked}`) })} onClick={() => setCategory("all")}
      className="mb-4 inline-flex h-7 items-center gap-1 rounded-full bg-foreground pr-2 pl-3 text-[12.5px] text-background transition-[scale] outline-none focus-visible:ring-2 focus-visible:ring-ring/60 pointer-coarse:h-8">
      {t(`filter.${picked}`)}<X className="size-3.5 opacity-70" strokeWidth={2} aria-hidden="true" /></button>}
    {list && (list.sections.length > 0 || (list.folders ?? (picked === "all" && !listFolder ? folders : [])).length > 0) && <ShelfList key={`${listFolder ?? ""}:${searching}`} sections={list.sections}
      folders={list.folders ?? (listFolder || picked !== "all" ? [] : folders)} marks={list.marks} listFolder={listFolder} view={view} sort={sort} folder={folder} name={name} select={wide} enter={waited && !searching} />}
  </div>;
  let page;
  if (wide) {
    // The list takes the width until something is opened; the same element either way, so it keeps its scroll.
    page = <main id="shelf" tabIndex={-1} inert={inert} data-testid="shelf" data-layout="split" data-pane={name ? "open" : undefined} data-view={view} className="flex min-h-0 min-w-0 flex-1 outline-none">
      <section aria-label={t("label")} className={cn("flex min-h-0 flex-col pt-2", name ? "w-[min(440px,40%)] shrink-0 border-r px-6" : "mx-auto w-full max-w-[1040px] min-w-0 flex-1 px-10")}>{header}{body}</section>
      {name && (items && !item && !folderGone ? <div className="flex-1 p-6"><Missing name={name} /></div> : <ShelfPane key={item ? shelfPath(item) : ""} item={item} />)}
    </main>;
  } else if (name && item?.kind === "page") {
    page = <PageView item={item} inert={inert} />;
  } else {
    page = <main id="shelf" tabIndex={-1} inert={inert} data-testid="shelf" data-layout="list" data-view={view}
      className={cn("mx-auto flex min-h-0 w-full max-w-[1040px] min-w-0 flex-1 flex-col pt-2 outline-none max-phone:pt-1", side ? "px-4" : "px-10 max-overlay:px-6 max-[800px]:px-5 max-phone:px-4")}>
      {header}{body}
    </main>;
  }
  return <ShelfActionsContext.Provider value={actions}><ShelfPicturesContext.Provider value={picturesIn}><div ref={measure} data-side={side || undefined}
    // `order`, not a move in the document, so neither the Shelf nor the conversation is rebuilt.
    className={side ? "order-1 flex min-h-0 w-[clamp(280px,28vw,420px)] shrink-0 border-l" : "flex min-h-0 min-w-0 flex-1"}>{page}</div>
    <DeleteDialog item={deleting} onClose={() => setDeleting(null)} onDelete={remove} onGone={refresh} />
    <ShelfToast toast={toast} onDone={endToast} stuck={stuck} onDismissStuck={dismissStuck} />
  </ShelfPicturesContext.Provider></ShelfActionsContext.Provider>;
}

/**
 * Moves focus past a row about to leave the list (deleted): to the next row, or the one before it at
 * the end, once the list without it has rendered.
 */
function useFocusPastRow(listing: unknown): (path: string) => void {
  const [target, setTarget] = useState<string | null>(null);
  useEffect(() => {
    if (target === null) return;
    const frame = requestAnimationFrame(() => {
      document.querySelector<HTMLElement>(`[data-shelf-path="${CSS.escape(target)}"] > button`)?.focus();
      setTarget(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [target, listing]);
  return useCallback((path: string) => {
    const rows = [...document.querySelectorAll<HTMLElement>("[data-shelf-path]")].map((row) => row.dataset.shelfPath ?? "");
    const at = rows.indexOf(path);
    if (at >= 0) setTarget(rows[at + 1] ?? rows[at - 1] ?? null);
  }, []);
}

/**
 * A pinned or unpinned row (or tag) moves to another place in the list and loses focus on the way:
 * once the list has rendered with the new pins, it gets it back (when focus was left nowhere).
 */
function useRefocusAfterPin(pins: unknown): (path: string) => void {
  const [path, setPath] = useState<string | null>(null);
  useEffect(() => {
    if (path === null) return;
    setPath(null);
    if (document.activeElement && document.activeElement !== document.body) return;
    const selector = path.endsWith("/") ? `[data-shelf-folder="${CSS.escape(path.slice(0, -1))}"]` : `[data-shelf-path="${CSS.escape(path)}"] [data-shelf-more]`;
    document.querySelector<HTMLElement>(selector)?.focus();
  }, [path, pins]);
  return setPath;
}

/**
 * Puts a trashed file back (Undo). A failure is a notice kept apart from the passing ones, one per trash id
 * (so failures of several files never replace each other), with Try again, until it works or is dismissed.
 * So is a file quarantined by a delete, or one it moved but could not mark as safe to put back
 * (its trash entry named, for a person to look at).
 */
function useRestore(mutator: ShelfMutator | undefined, notify: (text: string) => void, refresh: () => void) {
  const { t } = useTranslation("shelf");
  const agent = useAgentName();
  const [stuck, setStuck] = useState<ShelfStuckNotice[]>([]);
  const keep = useCallback((notice: ShelfStuckNotice) => setStuck((current) => {
    const at = current.findIndex((n) => n.id === notice.id);
    return at < 0 ? [...current, notice] : current.map((n, i) => i === at ? notice : n);
  }), []);
  const dismissStuck = useCallback((id: string) => setStuck((current) => current.filter((n) => n.id !== id)), []);
  const restore = useCallback(async (id: string, title: string) => {
    if (!mutator?.bootstrap) return;
    try {
      await mutate("/shelf/restore", "POST", { id }, mutator.bootstrap, mutator.refresh);
      dismissStuck(id);
      notify(t("toast.restored", { title }));
    } catch (error) {
      const text = error instanceof ApiError && error.code === "shelf_name_taken" ? t("error.restoreTaken", { agent }) : t("error.restore", { agent });
      keep({ key: Date.now(), id, text, retry: () => void restore(id, title) });
    }
    refresh();
  }, [mutator, notify, refresh, t, agent, keep, dismissStuck]);
  const quarantined = useCallback((id: string, path: string, unmarked: boolean) =>
    keep({ key: Date.now(), id, text: unmarked ? t("error.unverified", { path, agent }) : t("error.quarantined", { path, agent }) }), [keep, t, agent]);
  return { restore, quarantined, stuck, dismissStuck };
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

interface ShelfSection { key: ShelfWhen | "pinned" | "all" | "results"; items: Array<WebShelfItem | ShelfFolderGroup> }
/**
 * What one list shows: its sections, and the types it can be narrowed to.
 * A search's also says which folders it found (in place of the tags) and
 * where each title matched (by path).
 */
interface ShelfListContent { sections: ShelfSection[]; categories: ShelfCategory[]; folders?: WebShelfFolder[]; marks?: ReadonlyMap<string, ShelfMarks> }
/** Where a search's words matched: in the title, and in the file name for words the title lacks. */
interface ShelfMarks { title: readonly ShelfRange[]; name: readonly ShelfRange[] }

/**
 * A search's results (search.ts), best first, one list; narrowed by a type when one is picked.
 * No folder tags: each result names its folder.
 */
function shelfSearchList(index: readonly ShelfIndexed<WebShelfItem>[], query: string | null, category: ShelfCategory | "all"): ShelfListContent {
  const hits = shelfSearch(index, query ?? "");
  const found = hits.map((hit) => hit.item);
  const categories = shelfCategories(found);
  const shown = new Set(shelfFiltered(found, category !== "all" && categories.includes(category) ? category : "all"));
  const marks = new Map<string, ShelfMarks>();
  for (const hit of hits) marks.set(shelfPath(hit.item), { title: hit.title, name: hit.name });
  return { sections: shown.size ? [{ key: "results", items: found.filter((item) => shown.has(item)) }] : [], categories, marks, folders: [] };
}

/**
 * A folder's files, or the top's. Recent: Pinned first, then, at the top
 * with every type, Today (in folders too, several files of one folder as one row for it), This week, Earlier. A type picked at the top looks through
 * every file, folders included. Another order than Recent is one list of
 * the same files.
 */
function shelfList(top: readonly WebShelfItem[], folders: readonly WebShelfFolder[], folder: string | null, category: ShelfCategory | "all", sort: ShelfSort, today: number,
  pins: readonly string[]): ShelfListContent {
  const everything = folder ? [...top] : shelfEverything(top, folders);
  const categories = shelfCategories(everything);
  const picked = category !== "all" && categories.includes(category) ? category : "all";
  const home = picked === "all" && !folder;
  const pool = home ? [...top] : [...shelfFiltered(everything, picked)];
  // Pinned first (at the top with every type, a folder's pinned files too), each file once.
  const pinned = shelfPinned(home ? everything : pool, pins);
  const once = new Set(pinned);
  const split = home ? shelfHome(top, folders, today) : shelfSections(shelfSorted(pool, "recent"), today);
  const sections: ShelfSection[] = [{ key: "pinned", items: pinned }, ...SHELF_WHENS.map((key) => {
    const items = split[key].filter((item) => !once.has(item));
    return { key, items: home ? shelfFoldedByFolder(items) : items };
  })];
  if (sort !== "recent") return { sections: [{ key: "all" as const, items: shelfSorted(sections.flatMap((s) => s.items), sort) }].filter((s) => s.items.length > 0), categories };
  return { sections: sections.filter((s) => s.items.length > 0), categories };
}

/** Text with what a search matched in it marked (ranges in order, apart): the accent, bolder, no fill. */
function Marked({ text, at }: { text: string; at: readonly ShelfRange[] }) {
  const parts = [];
  let from = 0;
  for (const [start, length] of at) {
    if (length <= 0 || start < from) continue;
    if (start > from) parts.push(text.slice(from, start));
    parts.push(<mark key={start} data-shelf-mark="" className="bg-transparent font-semibold text-primary">{text.slice(start, start + length)}</mark>);
    from = start + length;
  }
  parts.push(text.slice(from));
  return <>{parts}</>;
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
      if (document.querySelector("[data-file-preview], [role=dialog], [role=menu]")) return;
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
        onKeyDown={(e) => { if (e.key !== "Escape" || e.nativeEvent.isComposing || e.keyCode === 229) return; e.preventDefault(); e.stopPropagation(); if (query) onQuery(""); else close(); }}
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
        <Button variant="ghost" size="icon" aria-label={filtered ? t("menu.labelFiltered", { type: t(`filter.${category}`) }) : t("menu.label")} data-shelf-menu="" data-filtered={filtered || undefined}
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
function ShelfList({ sections, folders, marks, listFolder, view, sort, folder, name, select, enter }: {
  sections: readonly ShelfSection[]; folders: readonly WebShelfFolder[]; marks?: ReadonlyMap<string, ShelfMarks>; listFolder: string | null; view: ShelfView; sort: ShelfSort;
  folder: string | null; name: string | null; select: boolean; enter: boolean;
}) {
  const { t } = useTranslation("shelf");
  // A folder is kept by `/<name>`: an item's path never starts with a slash, so the two never meet.
  const [there] = useState(() => new Set(enter ? [] : [...sections.flatMap((s) => s.items.map(entryKey)), ...folders.map((f) => `/${f.name}`)]));
  let index = 0;
  const delay = () => ({ animationDelay: `${Math.min(index++, 12) * 24}ms` });
  return <>
    {folders.length > 0 && <nav aria-label={t("folder.section")} data-shelf-section="folders" className="mb-5">
      <ul className="m-0 flex list-none flex-wrap gap-2 p-0">
        {folders.map((f) => <li key={f.name} className={cn("flex min-w-0", !there.has(`/${f.name}`) && "motion-enter")}><FolderTag folder={f} /></li>)}
      </ul>
    </nav>}
    {sections.map(({ key, items }) => <section key={key} aria-labelledby={key === "all" || key === "results" ? undefined : `shelf-${key}`}
      aria-label={key === "all" ? (sort === "size" ? t("section.bySize") : t("section.byName")) : key === "results" ? t("search.results", { count: items.length }) : undefined} data-shelf-section={key} className="mb-6 last:mb-0">
      {key !== "all" && key !== "results" && <h2 id={`shelf-${key}`} className="m-0 mb-2 px-0.5 text-[12px] font-medium text-muted-foreground">{t(`week.${key}`)}</h2>}
      <ul className={cn("m-0 list-none p-0", view === "list" ? cn(card, "overflow-hidden") : "grid grid-cols-[repeat(auto-fill,minmax(168px,1fr))] gap-3 max-phone:grid-cols-2 max-phone:gap-2")}>
        {items.map((entry) => {
          const path = entryKey(entry);
          if (isShelfFolderGroup(entry)) return <li key={path} className={cn("flex min-w-0", view === "list" && "[&+&]:border-t", !there.has(path) && "motion-enter")} style={there.has(path) ? undefined : delay()}>
            <FolderGroupRow group={entry} view={view} /></li>;
          const addressed = entry.name === name && (entry.folder ?? null) === folder;
          return <li key={path} className={cn("flex min-w-0", view === "list" && "[&+&]:border-t", !there.has(path) && "motion-enter")} style={there.has(path) ? undefined : delay()}>
            <ShelfCard item={entry} view={view} inFolder={!!listFolder} mark={marks?.get(path)} autoOpen={!select && addressed} selected={select && addressed} select={select} /></li>;
        })}
      </ul>
    </section>)}
  </>;
}

/** A row's key, and what `there` keeps: a file's path; a folder's group `/<folder>`, as a tag's (never in the same list). */
const entryKey = (entry: WebShelfItem | ShelfFolderGroup) => isShelfFolderGroup(entry) ? `/${entry.group}` : shelfPath(entry);

/** Several files of one folder changed today (only Today takes a folder's files), as one row (or card) that opens the folder. */
function FolderGroupRow({ group, view }: { group: ShelfFolderGroup; view: ShelfView }) {
  const { t } = useTranslation("shelf");
  const time = useShelfTime(group.updatedAt);
  const grid = view === "grid";
  const count = t("group.today", { count: group.count });
  return <button type="button" data-shelf-group={group.group} data-press={grid ? "card" : "row"} onClick={() => enterFolder(group.group)}
    aria-label={t("group.open", { name: group.group, files: count })}
    className={cn("flex min-w-0 flex-1 text-left outline-none select-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset",
      grid ? cn(card, "flex-col overflow-hidden transition-[translate,scale,box-shadow,border-color] duration-(--motion-quick) ease-(--ease-soft) hover:-translate-y-px hover:border-foreground/20 hover:shadow-sm")
        : "items-center gap-3 px-3 py-2.5 transition-colors hover:bg-foreground/[0.03]")}>
    {grid
      ? <span className="grid aspect-[4/3] w-full place-items-center border-b bg-muted/40" aria-hidden="true">
        <span className={cn("grid size-11 place-items-center rounded-xl", NEUTRAL)}><FolderIcon className="size-5" strokeWidth={1.75} /></span></span>
      : <span className={cn("grid size-9 shrink-0 place-items-center rounded-lg", NEUTRAL)} aria-hidden="true"><FolderIcon className="size-[18px]" strokeWidth={1.75} /></span>}
    <span className={cn("flex min-w-0 flex-1 flex-col gap-0.5", grid && "px-3 pt-2 pb-2.5")}>
      <span className="truncate text-[14px] leading-snug font-medium text-foreground">{group.group}</span>
      <span className="truncate text-[12px] text-muted-foreground">{[t("group.kind"), count, time].join(" · ")}</span>
    </span>
  </button>;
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
  if (at >= today) return formatDate(at, { hour: "numeric", minute: "2-digit" });
  if (at >= dayStart(today - 1)) { const day = formatRelativeUnit(-1, "day"); return day.charAt(0).toLocaleUpperCase() + day.slice(1); }
  if (at >= weekStart(today)) return formatDate(at, { weekday: "long" });
  return formatDate(at, { month: "short", day: "numeric", ...(new Date(at).getFullYear() !== new Date(today).getFullYear() ? { year: "numeric" } : {}) });
}

/** Kind (in a list), folder (outside it), time; "Updated … · runs sandboxed, offline" above a page. */
function ShelfMeta({ item, kind = true, folder = false, sandboxed }: { item: WebShelfItem; kind?: boolean; folder?: boolean; sandboxed?: boolean }) {
  const { t } = useTranslation("shelf");
  const time = useShelfTime(item.updatedAt);
  if (sandboxed) return t("sandboxed", { time });
  return [kind ? t(`kind.${item.kind}`) : undefined, folder ? item.folder : undefined, time].filter(Boolean).join(" · ");
}

/**
 * A folder as a small tag. A pinned one shows a pin for its icon. A right
 * click, the context-menu key, Shift+F10 (a Mac keyboard has no context-menu
 * key) or a long press opens its menu (Pin or Unpin) when the server keeps pins.
 */
const FolderTag = memo(function FolderTag({ folder }: { folder: WebShelfFolder }) {
  const { t } = useTranslation("shelf");
  const actions = useContext(ShelfActionsContext);
  const [menu, setMenu] = useState(false);
  const press = useLongPress(() => { if (actions.canPin) setMenu(true); });
  const pinned = actions.pinned.has(`${folder.name}/`);
  const Icon = pinned ? Pin : FolderIcon;
  return <div className="relative flex min-w-0 max-w-full" {...(actions.canPin ? press : {})}>
    <button type="button" data-shelf-folder={folder.name} data-pinned={pinned || undefined} data-press="control" onClick={() => enterFolder(folder.name)}
      aria-haspopup={actions.canPin ? "menu" : undefined} aria-keyshortcuts={actions.canPin ? "Shift+F10" : undefined}
      onKeyDown={(e) => { if (actions.canPin && e.key === "F10" && e.shiftKey) { e.preventDefault(); setMenu(true); } }}
      aria-label={pinned ? t("folder.openPinned", { name: folder.name, count: folder.count }) : t("folder.open", { name: folder.name, count: folder.count })}
      className="flex h-8 max-w-full min-w-0 items-center gap-1.5 rounded-full border bg-card px-3 text-[13px] text-foreground shadow-(--shadow-card) transition-[border-color,scale] outline-none select-none hover:border-foreground/25 focus-visible:ring-2 focus-visible:ring-ring/60 pointer-coarse:h-9 [-webkit-touch-callout:none]">
      <Icon className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
      <span className="truncate">{folder.name}</span>
      <span className="shrink-0 text-[11.5px] text-muted-foreground tabular-nums">{folder.count}</span>
    </button>
    {actions.canPin && <DropdownMenu modal={false} open={menu} onOpenChange={setMenu}>
      <DropdownMenuTrigger asChild><span aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-0" /></DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-44 rounded-xl p-1"><PinItem path={`${folder.name}/`} className="rounded-lg py-1.5 text-[13px]" /></DropdownMenuContent>
    </DropdownMenu>}
  </div>;
});


/**
 * One item, a row (list) or a card (grid). A page opens at its own address
 * (`#shelf/<name>`); Markdown, text, PDF and pictures open in place; the rest
 * downloads. `autoOpen`: the address named it, so a preview opens as the list
 * arrives. `inFolder`: the list is its folder's, so the folder goes unsaid.
 */
const ShelfCard = memo(function ShelfCard({ item, view, inFolder, mark, autoOpen, selected, select }: {
  item: WebShelfItem; view: ShelfView; inFolder: boolean; mark?: ShelfMarks; autoOpen: boolean; selected: boolean; select: boolean;
}) {
  const { t } = useTranslation("shelf");
  const url = shelfFileUrl(shelfPath(item));
  const backToList = closeToList;
  const file = useFileOpener(item.name, url, backToList, undefined, isVideoName(item.name) ? shelfVideoUrl(shelfPath(item)) : undefined);
  const [picture, setPicture] = useState<string | undefined>();
  const Icon = SHELF_ICONS[item.kind];
  const listFolder = inFolder ? item.folder ?? null : null;
  // Which opening a read belongs to: one dismissed meanwhile (Back) shows nothing when it lands.
  const pictureOpening = useRef(0);
  const openPicture = async () => {
    const mine = ++pictureOpening.current;
    try {
      const blob = await file.read();
      if (pictureOpening.current !== mine) return;
      const ext = /\.([a-z0-9]+)$/i.exec(item.name)?.[1]?.toLowerCase() ?? "";
      setPicture(URL.createObjectURL(new Blob([blob], { type: SHELF_IMAGE_TYPES[ext] ?? "application/octet-stream" })));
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
  const pictures = useShelfPictures(item, picture);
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
        <span className="truncate text-[14px] leading-snug font-medium text-foreground">{mark?.title.length ? <Marked text={item.title} at={mark.title} /> : item.title}</span>
        <span className="flex min-w-0 items-center gap-1.5 text-[12px] text-muted-foreground">
          {grid && <Icon className={cn("size-3.5 shrink-0", tintText(item.kind))} strokeWidth={1.75} aria-hidden="true" />}
          <span className="truncate">{mark?.name.length && !file.failed ? <><span data-shelf-file-name=""><Marked text={item.name} at={mark.name} /></span>{!inFolder && item.folder ? ` · ${item.folder}` : ""}</> : meta}</span></span>
      </span>
    </button>
    <ShelfItemMenu item={item} open={menu} onOpen={setMenu} onDownload={() => void file.download()}
      className={grid ? "top-2 right-2 bg-card/90" : "top-1/2 right-2 -translate-y-1/2"} />
    {/* Overlays go to <body>: the card moves (hover lift, entrance), and a transformed ancestor would trap a fixed overlay inside it. */}
    {createPortal(<>{file.overlay}
      {item.kind === "image" && <Lightbox src={pictures.src} pictures={pictures.pictures} resolve={pictures.resolve} onShow={pictures.show} onClose={closePicture} />}</>, document.body)}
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
 * window with it; Escape or the button leaves. Out of full screen, Escape
 * (from the Shelf, nothing else open) or the close button closes the preview,
 * and focus goes back to the item's row.
 */
function ShelfPane({ item }: { item: WebShelfItem | undefined }) {
  const [expanded, setExpanded] = useState(false);
  const pane = useRef<HTMLElement>(null);
  // Full screen is modal: focus stays inside (the page's frame included, so its controls can be reached),
  // Escape leaves. Inside the sandboxed frame its keys are its own: Tab out of it lands outside the pane and
  // is brought back by focusin; the Exit button is always there.
  useEffect(() => {
    if (!expanded) return;
    // The picture viewer opened from the pane is its own modal, over this one.
    const viewing = () => !!document.querySelector("[data-lightbox]");
    const onKey = (e: KeyboardEvent) => {
      if (viewing()) return;
      if (e.key === "Escape") { e.preventDefault(); setExpanded(false); return; }
      if (e.key === "Tab" && pane.current) trapTab(pane.current, e, "iframe");
    };
    const onFocus = (e: FocusEvent) => {
      if (!viewing() && pane.current && e.target instanceof Node && !pane.current.contains(e.target)) pane.current.querySelector<HTMLElement>("button")?.focus();
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("focusin", onFocus);
    return () => { window.removeEventListener("keydown", onKey); document.removeEventListener("focusin", onFocus); };
  }, [expanded]);
  const path = item ? shelfPath(item) : null;
  const close = useCallback(() => {
    if (path === null) return;
    const focusRow = () => document.querySelector<HTMLElement>(`[data-shelf-path="${CSS.escape(path)}"] > button`)?.focus();
    // Back to `#shelf` focuses the element with that id (the page) once it arrives: the row takes it after.
    if (!onList() && fromList()) window.addEventListener("popstate", () => requestAnimationFrame(focusRow), { once: true });
    closeToList();
    focusRow();
  }, [path]);
  useEffect(() => {
    if (expanded || path === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const target = e.target instanceof HTMLElement ? e.target : null;
      // A field's Escape is its own (the search clears); so is any menu, dialog or viewer's.
      if (target?.closest("input, textarea, [contenteditable]") || document.querySelector("[role=menu], [role=dialog], [role=alertdialog], [data-lightbox]")) return;
      if (target && target !== document.body && !target.closest("#shelf")) return;
      e.preventDefault();
      close();
    };
    // Capturing, before a tooltip's own Escape and the conversation's beside the Shelf (both on the document).
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [expanded, path, close]);
  // Not there (yet): the list is still on its way, or the folder went.
  if (!item) return <section data-testid="shelf-pane" aria-busy="true" className="min-w-0 flex-1" />;
  return <PaneContent ref={pane} item={item} expanded={expanded} onExpanded={setExpanded} onClose={close} />;
}

function PaneContent({ ref, item, expanded, onExpanded, onClose }: { ref: Ref<HTMLElement>; item: WebShelfItem; expanded: boolean; onExpanded: (expanded: boolean) => void; onClose: () => void }) {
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
    content = <PanePicture key={version} item={item} src={read.picture} />;
  } else if (read.state === "ready") {
    content = <div className={cn(card, "size-full overflow-auto")}>
      {read.truncated && <p className="m-0 border-b bg-muted/40 px-4 py-1.5 text-[12px] text-muted-foreground">{t("pane.truncated", { shown: formatSize(PREVIEW_LIMIT) })}</p>}
      {item.kind === "markdown" ? <div className="markdown px-6 py-5" data-preview-markdown=""><Text>{read.text ?? ""}</Text></div>
        : <pre className="!m-0 !rounded-none !bg-transparent !p-4 font-mono !text-[12.5px] !leading-relaxed break-words whitespace-pre-wrap text-foreground" data-preview-text="">{read.text}</pre>}
    </div>;
  } else {
    const Icon = SHELF_ICONS[item.kind];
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
      <div className="flex shrink-0 items-center gap-0.5">
        <Tip label={iconLabel} side="bottom">
          <Button ref={toggle} variant="ghost" size="icon" aria-label={iconLabel} aria-pressed={expanded} onClick={() => onExpanded(!expanded)} data-shelf-pane-expand="" className={paneIcon}>
            {expanded ? <Minimize2 strokeWidth={1.75} /> : <Maximize2 strokeWidth={1.75} />}</Button></Tip>
        {item.kind === "pdf" && framesPdf && pdf === "pdf" && <Tip label={t("pane.newTab")} side="bottom">
          <Button variant="ghost" size="icon" aria-label={t("pane.newTabLabel", { name: item.name })} onClick={() => void file.open()} className={paneIcon}>
            <ExternalLink strokeWidth={1.75} /></Button></Tip>}
        <Tip label={t("pane.download")} side="bottom">
          <Button variant="ghost" size="icon" aria-label={t("download", { name: item.name })} onClick={() => void file.download()} className={paneIcon}>
            <Download strokeWidth={1.75} /></Button></Tip>
        <Tip label={t("pane.close")} side="bottom">
          <Button variant="ghost" size="icon" aria-label={t("pane.close")} aria-keyshortcuts="Escape" onClick={onClose} data-shelf-pane-close="" className={paneIcon}>
            <X strokeWidth={1.75} /></Button></Tip>
      </div>
    </div>
    <div className="min-h-0 flex-1">{content}</div>
    {!expanded && <p className="m-0 truncate text-[11.5px] text-muted-foreground">shelf/{shelfPath(item)} · {formatSize(item.size)}</p>}
  </section>;
}

const paneIcon = "size-8 rounded-lg text-muted-foreground hover:bg-foreground/[0.07] hover:text-foreground aria-pressed:text-foreground";

