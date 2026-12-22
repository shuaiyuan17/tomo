import { memo, useContext, useMemo, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FocusEvent as ReactFocusEvent, type Ref } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, m, useIsPresent } from "motion/react";
import { AlertCircle, ArrowLeft, Check, ChevronRight, Download, Layers, Trash2, ExternalLink, Folder as FolderIcon, LayoutGrid, Library, List, ListFilter, Maximize2, Minimize2, RefreshCw, Search, SearchX, X, Pin } from "lucide-react";
import type { ShelfKind } from "../../../src/shelf/files.js";
import type { WebShelf, WebShelfFolder, WebShelfItem } from "../../../src/web/protocol.js";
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
import { APPEARED_HOLD_MS, entrance, PANE, popMotion, useWaitShown } from "../motion.js";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia } from "@/components/ui/empty";
import { useToday } from "../subsessions.js";
import { trapTab, useMediaQuery } from "../layers.js";
import { isWebKit, NO_PDF_FRAME_QUERY } from "../pdf-frame.js";
import { isVideoName, VideoPlayer } from "../video-player.js";
import { shelfPath } from "./route.js";
import { SHELF_FRAME_SANDBOX, SHELF_ICONS, SHELF_IMAGE_TYPES, OPEN_OVERLAY, shelfFileUrl, shelfPdfUrl, shelfVideoUrl } from "./shared.js";
import type { ShelfAsk } from "./ask.js";
import { PanePicture, ShelfPicturesContext, useShelfPictures } from "./pictures.js";
import { usePdfCheck, useShelfRead } from "./reads.js";
import { ShelfSelectionBar, ShelfSelectionContext, useShelfSelection, useUnfolded } from "./selection.js";
import { downloadShelfFile, useRestore, useShelfDelete, type ShelfDeleteTarget, type ShelfMutator } from "./bulk.js";
import { ShelfGlide } from "./glide.js";
import { closeToList, enterFolder, fromList, leaveFolder, onList, openShelfItem, topListState } from "./history.js";
import { DeleteDialog, PinItem, ShelfActionsContext, ShelfItemMenu, ShelfToast, useLongPress, type ShelfActions, type ShelfNotice } from "./item-actions.js";
import { shelfIndex, shelfSearch, shelfWords, type ShelfIndexed, type ShelfRange } from "./search.js";
import { dayStart, SHELF_WHENS, shelfCategories, shelfCategory, shelfEverything, shelfFiltered, shelfFoldersPinnedFirst, shelfHome, isShelfBatch, shelfSectionsBatched, shelfPinned, shelfSections, shelfSorted, weekStart, type ShelfBatch, type ShelfCategory, type ShelfSort, type ShelfWhen } from "./groups.js";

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
 * `crowded`: narrowed by a panel beside it (the conversation or Tasks) in a wide window.
 */
export function ShelfPage({ folder, name, inert, mutator, onAsk, side, crowded = false }: {
  folder: string | null; name: string | null; inert: boolean; mutator?: ShelfMutator; onAsk?: (ask: ShelfAsk) => void; side?: boolean; crowded?: boolean }) {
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
  const keepRow = useRowFocusKept(wide);
  const today = useToday();
  const read = resource.state === "ready" ? resource.value : undefined;
  // Deleted here and not yet gone from a fresh read: left out meanwhile.
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => { setHidden(new Set()); }, [read]);
  const listing = useMemo(() => read && (hidden.size ? withoutPaths(read, hidden) : read), [read, hidden]);
  const [toast, setToast] = useState<ShelfNotice | null>(null);
  const notify = useCallback((text: string, undo?: () => void) => setToast({ key: Date.now(), text, ...(undo ? { undo } : {}) }), []);
  const endToast = useCallback(() => setToast(null), []);
  const [deleting, setDeleting] = useState<ShelfDeleteTarget | null>(null);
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
  const focusPastRow = useFocusPastRow(listing);
  const { restore, restoreMany, quarantined, keep, stuck, dismissStuck } = useRestore(mutator, notify, refresh);
  const gone = useCallback((went: readonly WebShelfItem[], folderGone?: string) => {
    if (went.length === 1) focusPastRow(shelfPath(went[0]!));
    setHidden((current) => new Set([...current, ...went.map(shelfPath), ...folderGone ? [`${folderGone}/`] : []]));
    // What the address names closes with it; a folder gone is left.
    if (folderGone && folder === folderGone) leaveFolder();
    else if (went.some((w) => name === w.name && folder === (w.folder ?? null))) closeToList();
  }, [name, folder, focusPastRow]);
  const remove = useShelfDelete({ mutator, notify, refresh, restore, restoreMany, quarantined, keep, gone });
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
  const unfolded = useUnfolded(`${listFolder ?? ""}:${searching}`);
  const order = useMemo(() => (list?.sections ?? []).flatMap((s) => s.items.flatMap((e) => !isShelfBatch(e) ? [e] : unfolded.open.has(e.batch) ? e.items : [])), [list, unfolded.open]);
  const selection = useShelfSelection(useMemo(() => order.map(shelfPath), [order]), !inert && !deleting);
  const chosen = useMemo(() => order.filter((item) => selection.selected.has(shelfPath(item))), [order, selection.selected]);
  const actions = useMemo<ShelfActions>(() => ({ canDelete, askDelete: setDeleting, chosen, notify, canPin, pinned, pin, ask: onAsk, select: selection.start, ...(linkOrigin ? { linkOrigin } : {}) }),
    [canDelete, chosen, notify, canPin, pinned, pin, onAsk, linkOrigin, selection.start]);
  // As tall as the Study's tab strip (a 36 px line, then 4 px to the rule): the rule stays put between the two.
  const header = <div className="flex items-center gap-2 border-b border-transparent pb-1">
    {listFolder && <Tip label={t("back")} side="bottom">
      <Button variant="ghost" size="icon" aria-label={t("back")} onClick={leaveFolder} data-shelf-back=""
        className="motion-fade -ml-1.5 size-8 shrink-0 rounded-lg text-muted-foreground max-phone:size-9 pointer-coarse:size-9 hover:bg-foreground/[0.07] hover:text-foreground"><ArrowLeft strokeWidth={1.75} /></Button>
    </Tip>}
    <h1 data-glide-title="" className={cn("m-0 flex min-w-0 flex-1 items-baseline gap-2 px-0.5 leading-9", query !== null && "sr-only")}>
      <span className="truncate text-[15px] font-semibold text-foreground">{listFolder ?? t("label")}</span>
      {shownFolder && <span className="shrink-0 text-[12px] text-muted-foreground">{t("count", { count: shownFolder.count })}</span>}</h1>
    <ShelfSearch query={query} onQuery={onQuery} disabled={!listing} inert={inert} />
    <ShelfMenu view={view} onView={setView} category={picked} categories={list?.categories ?? []} onCategory={setCategory} sort={sort} onSort={setSort} onRefresh={refresh} />
  </div>;
  const body = <div data-glide-view="" className="-mx-2 min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-2 pt-4 pb-10 [scrollbar-color:var(--scrollbar)_transparent] [scrollbar-width:thin]">
    <ChosenBar />
    <div data-glide-stage="">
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
        className={cn("group/chip relative h-7 rounded-full bg-card px-3 text-[12.5px] transition-[background-color,scale] outline-none focus-visible:ring-2 focus-visible:ring-ring/60 pointer-coarse:h-8",
          picked !== value && "hover:bg-foreground/[0.09]")}>
        {picked === value && <SelectionPill layoutId={chipPill} selected={value} radius={999} className="inset-0 bg-foreground" />}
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
      folders={list.folders ?? (listFolder || picked !== "all" ? [] : folders)} marks={list.marks} listFolder={listFolder} view={view} sort={sort} folder={folder} name={name} select={wide || crowded} enter={waited && !searching} unfolded={unfolded} />}
    </div>
  </div>;
  // Narrowed by the conversation or Tasks beside it, an open item takes the Shelf's place, never a dialog over it.
  const alone = !wide && crowded && !!name && !!item;
  const split = wide || alone, pageView = !split && name && item?.kind === "page" ? item : null;
  // The list takes the width until something is opened; the same element either way, so it keeps its scroll.
  // The pane stays where it is in the tree whether the list is beside it or not: a panel opening beside the
  // Shelf rebuilds nothing in it (a video plays on, focus stays).
  const main = !pageView && <main id="shelf" tabIndex={-1} inert={inert} data-testid="shelf" data-layout={alone ? "item" : wide ? "split" : "list"} data-pane={split && name ? "open" : undefined} data-view={view}
    className={cn("flex min-h-0 min-w-0 flex-1 outline-none", !split && "mx-auto w-full max-w-[1040px] pt-2 max-phone:pt-1", !split && (side ? "px-4" : "px-10 max-overlay:px-6 max-[800px]:px-5 max-phone:px-4"))}>
    {alone ? null : <section data-glide-section="" aria-label={wide ? t("label") : undefined}
      className={cn("flex min-h-0 flex-col", !wide ? "min-w-0 flex-1" : name ? "w-[min(440px,40%)] shrink-0 border-r px-6 pt-2" : "mx-auto w-full max-w-[1040px] min-w-0 flex-1 px-10 pt-2")}>{header}{body}</section>}
    <AnimatePresence initial={false} custom={!!name}>
      {split && name && <PaneSlot key={`${folder ?? ""}/${name}`} beside={!alone}>
        {items && !item && !folderGone ? <div className="flex-1 p-6"><Missing name={name} /></div> : <ShelfPane key={item ? shelfPath(item) : ""} item={item} />}</PaneSlot>}
    </AnimatePresence>
  </main>;
  return <ShelfActionsContext.Provider value={actions}><ShelfSelectionContext.Provider value={selection}><ShelfPicturesContext.Provider value={picturesIn}><div ref={measure} data-side={side || undefined} onFocus={keepRow.onFocus} onBlur={keepRow.onBlur}
    // `order`, not a move in the document, so neither the Shelf nor the conversation is rebuilt.
    className={cn("relative flex min-h-0 overflow-x-clip", side ? "order-1 w-[clamp(280px,28vw,420px)] shrink-0 border-l" : "min-w-0 flex-1")}>
    <ShelfGlide folder={list ? listFolder : undefined} scope={[searching ? `search ${query}` : "list", category, sort, view].join("\n")}
      layout={[wide, alone, !!name, !!pageView, selection.selecting, chosen.length > 0].join()}>
      {main}
      <AnimatePresence initial={false}>{pageView && <PageView key={shelfPath(pageView)} item={pageView} inert={inert} />}</AnimatePresence>
    </ShelfGlide></div>
    <DeleteDialog target={deleting} onClose={() => setDeleting(null)} onDelete={remove} onGone={refresh} />
    <ShelfToast toast={toast} onDone={endToast} stuck={stuck} onDismissStuck={dismissStuck} />
  </ShelfPicturesContext.Provider></ShelfSelectionContext.Provider></ShelfActionsContext.Provider>;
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

/** The chosen files' bar (selection.tsx), with what it does to them all: one at a time, in the list's order. */
function ChosenBar() {
  const { t } = useTranslation("shelf");
  const selection = useContext(ShelfSelectionContext);
  const actions = useContext(ShelfActionsContext);
  const { chosen } = actions;
  // What is chosen of the rows shown: it goes with the last of them, in one step.
  if (!chosen.length && !selection.selecting) return null;
  const allPinned = chosen.length > 0 && chosen.every((item) => actions.pinned.has(shelfPath(item)));
  const download = async () => { for (const item of chosen) { try { await downloadShelfFile(item); } catch { actions.notify(t("failed")); } } };
  const pin = async () => { for (const item of chosen) if (actions.pinned.has(shelfPath(item)) === allPinned) await actions.pin(shelfPath(item), !allPinned); };
  return <ShelfSelectionBar count={chosen.length} selecting={selection.selecting} allPinned={allPinned} onDownload={() => void download()} onDone={selection.clear}
    {...actions.canPin ? { onPin: () => void pin() } : {}} {...actions.canDelete ? { onDelete: () => actions.askDelete({ items: [...chosen] }) } : {}} />;
}

/** The listing without these paths (`<name>` or `<folder>/<name>`, a folder `<folder>/`); a folder's count goes down with its files. */
function withoutPaths(listing: WebShelf, paths: ReadonlySet<string>): WebShelf {
  const keep = (item: WebShelfItem) => !paths.has(shelfPath(item));
  return { ...listing, items: listing.items.filter(keep), folders: listing.folders.filter((f) => !paths.has(`${f.name}/`)).map((f) => {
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

interface ShelfSection { key: ShelfWhen | "pinned" | "all" | "results"; items: Array<WebShelfItem | ShelfBatch<WebShelfItem>> }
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
 * with every type, Today (in folders too), This week, Earlier, a batch of
 * files written in one go (groups.ts shelfBatches) one row there. A type
 * picked at the top looks through every file, folders included, unbatched.
 * Another order than Recent is one list of the same files, unbatched.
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
  const timed = SHELF_WHENS.map((key) => ({ key, items: split[key].filter((item) => !once.has(item)) }));
  if (sort !== "recent") return { sections: [{ key: "all" as const, items: shelfSorted([...pinned, ...timed.flatMap((s) => s.items)], sort) }].filter((s) => s.items.length > 0), categories };
  const sections: ShelfSection[] = [{ key: "pinned", items: pinned }, ...home ? shelfSectionsBatched(timed) : timed];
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
      if (document.querySelector(`[data-file-preview], ${OPEN_OVERLAY}`)) return;
      e.preventDefault();
      onQuery("");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, disabled, inert, onQuery]);
  const close = () => { onQuery(null); requestAnimationFrame(() => button.current?.focus()); };
  if (!open) return <Tip label={t("search.label")} side="bottom">
    <Button ref={button} variant="ghost" size="icon" aria-label={t("search.label")} aria-keyshortcuts="/" disabled={disabled} onClick={() => onQuery("")} data-shelf-search-open="" data-glide-tool="search"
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
        <Button variant="ghost" size="icon" aria-label={filtered ? t("menu.labelFiltered", { type: t(`filter.${category}`) }) : t("menu.label")} data-shelf-menu="" data-glide-tool="menu" data-filtered={filtered || undefined}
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

/** Tries `focus` on each of the next few frames until it finds what it focuses. */
function focusWhenThere(focus: () => boolean, frames = 10): void {
  if (frames > 0) requestAnimationFrame(() => { if (!focus()) focusWhenThere(focus, frames - 1); });
}

/**
 * A row with focus keeps it when the layout flips between the split and the list alone (a panel beside the
 * Shelf sliding in or out): the row is rebuilt then, and focus would fall to the page.
 */
function useRowFocusKept(layout: boolean) {
  const kept = useRef<string | null>(null);
  useLayoutEffect(() => {
    const path = kept.current;
    if (path && (!document.activeElement || document.activeElement === document.body)) document.querySelector<HTMLElement>(`[data-shelf-path="${CSS.escape(path)}"] > button`)?.focus();
  }, [layout]);
  return useMemo(() => ({
    onFocus: (e: ReactFocusEvent) => { kept.current = e.target.matches("[data-shelf-path] > button") ? e.target.parentElement?.getAttribute("data-shelf-path") ?? null : null; },
    // Removed from the page, an element has nowhere it went: only a move elsewhere lets the row go.
    onBlur: (e: ReactFocusEvent) => { if (e.relatedTarget) kept.current = null; },
  }), []);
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
 * after another; arrived at once, they are simply there. What comes, goes or
 * moves later is glide.tsx's (`data-glide`; an item is a row of its section,
 * so one that is pinned leaves one place and comes in at the other).
 */
function ShelfList({ sections, folders, marks, listFolder, view, sort, folder, name, select, enter, unfolded }: {
  sections: readonly ShelfSection[]; folders: readonly WebShelfFolder[]; marks?: ReadonlyMap<string, ShelfMarks>; listFolder: string | null; view: ShelfView; sort: ShelfSort;
  folder: string | null; name: string | null; select: boolean; enter: boolean; unfolded: ReturnType<typeof useUnfolded>;
}) {
  const { t } = useTranslation("shelf");
  const grid = view === "grid";
  const arriving = useArrivingOnce(enter);
  let index = 0;
  const row = (section: string, key: string, child: React.ReactNode, inner = false) => <li key={key} data-glide={`${section}|${key}`} data-glide-card={grid ? "" : undefined}
    className={cn("flex min-w-0", !grid && offscreenRow, inner && !grid && "pl-5", arriving && "motion-enter")} style={arriving ? { animationDelay: `${Math.min(index++, 12) * 24}ms` } : undefined}>{child}</li>;
  const itemRow = (section: string, entry: WebShelfItem, inner = false) => {
    const path = shelfPath(entry);
    const addressed = entry.name === name && (entry.folder ?? null) === folder;
    return row(section, path, <ShelfCard item={entry} view={view} inFolder={!!listFolder} mark={marks?.get(path)} autoOpen={!select && addressed} selected={select && addressed} select={select} />, inner);
  };
  return <>
    {folders.length > 0 && <nav aria-label={t("folder.section")} data-shelf-section="folders" className="mb-5">
      <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
        {folders.map((f) => <li key={f.name} data-glide={`folder|${f.name}`} data-glide-card="" className={cn("flex min-w-0", arriving && "motion-enter")}><FolderTag folder={f} /></li>)}
      </ul>
    </nav>}
    <div data-glide="start" />
    {sections.map(({ key, items }) => <section key={key} aria-labelledby={key === "all" || key === "results" ? undefined : `shelf-${key}`}
      aria-label={key === "all" ? (sort === "size" ? t("section.bySize") : t("section.byName")) : key === "results" ? t("search.results", { count: items.length }) : undefined} data-shelf-section={key} className="mb-6 last:mb-0">
      {key !== "all" && key !== "results" && <h2 data-glide={`${key}|`} id={`shelf-${key}`} className="m-0 mb-1.5 px-3 text-[12px] font-medium text-muted-foreground">{t(`week.${key}`)}</h2>}
      <ul className={cn("m-0 list-none p-0", grid ? "grid grid-cols-[repeat(auto-fill,minmax(168px,1fr))] gap-3 max-phone:grid-cols-2 max-phone:gap-2" : "flex flex-col gap-px")}>
        {items.flatMap((entry) => {
          if (!isShelfBatch(entry)) return [itemRow(key, entry)];
          const shown = unfolded.open.has(entry.batch);
          return [row(key, `//${entry.batch}`, <BatchRow batch={entry} view={view} open={shown} onToggle={() => unfolded.toggle(entry.batch)} />), ...shown ? entry.items.map((item) => itemRow(key, item, true)) : []];
        })}
      </ul>
    </section>)}
    <div data-glide="end" />
  </>;
}

/** True while a list that arrived after a wait has its rows rise in; never again after. */
function useArrivingOnce(enter: boolean): boolean {
  const [arriving, setArriving] = useState(enter);
  useEffect(() => {
    if (!arriving) return;
    const timer = setTimeout(() => setArriving(false), 12 * 24 + APPEARED_HOLD_MS);
    return () => clearTimeout(timer);
  }, [arriving]);
  return arriving;
}

/** A batch (files of one place written in one go) as one row: where, how many, the newest one's time; it opens in place. */
function BatchRow({ batch, view, open, onToggle }: { batch: ShelfBatch<WebShelfItem>; view: ShelfView; open: boolean; onToggle: () => void }) {
  const { t } = useTranslation("shelf");
  const time = useShelfTime(batch.updatedAt);
  const grid = view === "grid";
  const pictures = batch.items.every((item) => item.kind === "image");
  const Icon = pictures ? SHELF_ICONS.image : Layers;
  const count = pictures ? t("batch.pictures", { count: batch.items.length }) : t("batch.files", { count: batch.items.length });
  return <button type="button" data-shelf-batch={batch.folder ?? ""} data-press={grid ? "card" : "row"} aria-expanded={open} onClick={onToggle}
    className={cn("group/batch flex min-w-0 flex-1 text-left outline-none select-none focus-visible:ring-2 focus-visible:ring-ring/60", grid ? gridCard : cn(listRow, "focus-visible:ring-inset"))}>
    {grid
      ? <span className="grid aspect-[4/3] w-full place-items-center" aria-hidden="true">
        <span className={cn("grid size-11 place-items-center rounded-xl", pictures ? TINTS.image : NEUTRAL)}><Icon className="size-5" strokeWidth={1.75} /></span></span>
      : <span className={cn("grid size-9 shrink-0 place-items-center rounded-lg", pictures ? TINTS.image : NEUTRAL)} aria-hidden="true"><Icon className="size-[18px]" strokeWidth={1.75} /></span>}
    <span className={cn("flex min-w-0 flex-1 flex-col gap-0.5", grid && "px-3 pt-2 pb-2.5")}>
      <span className="truncate text-[14px] leading-snug font-medium text-foreground">{batch.folder ?? t("label")}</span>
      <span className="truncate text-[12px] text-muted-foreground">{[count, time].join(" · ")}</span>
    </span>
    {!grid && <ChevronRight aria-hidden="true" className="mr-1 size-4 shrink-0 self-center text-muted-foreground transition-transform duration-(--motion-quick) group-aria-expanded/batch:rotate-90" strokeWidth={1.75} />}
  </button>;
}

/** A row in the list: no box, a faint fill on hover; chosen, the accent. */
const listRow = "items-center gap-3 rounded-lg px-3 py-2.5 transition-colors hover:bg-foreground/[0.04]";
/** A card in the grid: a faint fill, no outline. */
const gridCard = "flex-col overflow-hidden rounded-xl bg-foreground/[0.03] transition-[translate,scale,background-color] duration-(--motion-quick) ease-(--ease-soft) hover:-translate-y-px hover:bg-foreground/[0.055]";

/** Rows off screen are not laid out or painted: a list of hundreds opens and moves as a short one does. The size is a row's own. */
const offscreenRow = "[contain-intrinsic-size:auto_60px] [content-visibility:auto]";

function EmptyText() {
  const { t } = useTranslation("shelf");
  const agent = useAgentName();
  return <>{t("empty", { agent })}</>;
}

function ShelfSkeleton() {
  return <div className="motion-wait flex flex-col gap-0.5" aria-hidden="true">
    {Array.from({ length: 5 }, (_, i) => <div key={i} className="flex items-center gap-3 px-3 py-2.5">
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
 * key) or a long press opens its menu (Pin or Unpin when the server keeps pins,
 * Delete folder… when it can delete).
 */
const FolderTag = memo(function FolderTag({ folder }: { folder: WebShelfFolder }) {
  const { t } = useTranslation("shelf");
  const actions = useContext(ShelfActionsContext);
  const [menu, setMenu] = useState(false);
  const hasMenu = actions.canPin || actions.canDelete;
  const press = useLongPress(() => { if (hasMenu) setMenu(true); });
  const tag = useRef<HTMLButtonElement>(null);
  const pinned = actions.pinned.has(`${folder.name}/`);
  const Icon = pinned ? Pin : FolderIcon;
  return <div className="relative flex min-w-0 max-w-full" {...(hasMenu ? press : {})}>
    <button ref={tag} type="button" data-shelf-folder={folder.name} data-pinned={pinned || undefined} data-press="control" onClick={() => enterFolder(folder.name)}
      aria-haspopup={hasMenu ? "menu" : undefined} aria-keyshortcuts={hasMenu ? "Shift+F10" : undefined}
      onKeyDown={(e) => { if (hasMenu && e.key === "F10" && e.shiftKey) { e.preventDefault(); setMenu(true); } }}
      aria-label={pinned ? t("folder.openPinned", { name: folder.name, count: folder.count }) : t("folder.open", { name: folder.name, count: folder.count })}
      className="flex h-7 max-w-full min-w-0 items-center gap-1.5 rounded-full bg-foreground/[0.05] px-2.5 text-[12.5px] text-foreground transition-[background-color,scale] outline-none select-none hover:bg-foreground/[0.09] focus-visible:ring-2 focus-visible:ring-ring/60 pointer-coarse:h-9 [-webkit-touch-callout:none]">
      <Icon className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
      <span className="truncate">{folder.name}</span>
      <span className="shrink-0 text-[11px] text-muted-foreground/70 tabular-nums">{folder.count}</span>
    </button>
    {hasMenu && <DropdownMenu modal={false} open={menu} onOpenChange={setMenu}>
      <DropdownMenuTrigger asChild><span aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-0" /></DropdownMenuTrigger>
      {/* Its trigger only places it and takes no focus: closed, focus left nowhere goes back to the tag. */}
      <DropdownMenuContent align="start" className="w-44 rounded-xl p-1" onCloseAutoFocus={() => { if (!document.activeElement || document.activeElement === document.body) tag.current?.focus(); }}>
        {actions.canPin && <PinItem path={`${folder.name}/`} className="rounded-lg py-1.5 text-[13px]" />}
        {actions.canDelete && <>{actions.canPin && <DropdownMenuSeparator />}
          <DropdownMenuItem className="rounded-lg py-1.5 text-[13px]" variant="destructive" data-shelf-delete-folder="" onSelect={() => actions.askDelete({ items: folder.items, folder })}>
            <Trash2 strokeWidth={1.75} />{t("actions.deleteFolder")}</DropdownMenuItem></>}
      </DropdownMenuContent>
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
  const file = useFileOpener(item.name, url, backToList, shelfPdfUrl(shelfPath(item)), isVideoName(item.name) ? shelfVideoUrl(shelfPath(item)) : undefined);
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
  const selection = useContext(ShelfSelectionContext);
  const chosen = selection.selected.has(shelfPath(item));
  return <div data-shelf-item={item.name} data-shelf-path={shelfPath(item)} data-kind={item.kind} data-press={grid ? "card" : "row"} data-chosen={chosen || undefined} {...press}
    className={cn("group relative flex min-w-0 flex-1 items-stretch select-none [-webkit-touch-callout:none]",
      grid ? "overflow-hidden rounded-xl bg-foreground/[0.03] transition-[translate,scale,background-color] duration-(--motion-quick) ease-(--ease-soft) hover:-translate-y-px hover:bg-foreground/[0.055]"
        : "rounded-lg transition-colors hover:bg-foreground/[0.04]",
      selected && "bg-accent hover:bg-accent", chosen && "bg-primary/[0.09] hover:bg-primary/[0.12]")}>
    <button type="button" onClick={(e) => { if (!selection.click(shelfPath(item), e)) open(); }} aria-current={selected || undefined}
      {...selection.selecting ? { role: "checkbox", "aria-checked": chosen, "aria-label": item.title } : { "aria-label": t("open", { title: item.title }) }}
      aria-keyshortcuts={actions.canDelete ? "Delete Meta+Backspace" : undefined}
      onKeyDown={(e) => { if (actions.canDelete && (e.key === "Delete" || (e.key === "Backspace" && e.metaKey))) { e.preventDefault(); actions.askDelete({ items: actions.chosen.length ? [...actions.chosen] : [item] }); } }}
      className={cn("flex min-w-0 flex-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset", grid ? "flex-col rounded-xl" : "items-center gap-3 rounded-lg px-3 py-2.5")}>
      {selection.selecting && <span aria-hidden="true" data-shelf-check="" className={cn("grid size-5 shrink-0 place-items-center rounded-full border-[1.5px] transition-colors",
        grid && "absolute top-2 left-2 z-10 bg-card", chosen ? "border-primary bg-primary text-primary-foreground" : "border-muted-foreground/50")}>
        <Check className={cn("size-3 transition-[opacity,scale]", !chosen && "scale-50 opacity-0")} strokeWidth={3} /></span>}
      {grid
        ? <span className="grid aspect-[4/3] w-full place-items-center bg-foreground/[0.025]" aria-hidden="true">
          <span className={cn("grid size-11 place-items-center rounded-xl", TINTS[item.kind])}><Icon className="size-5" strokeWidth={1.75} /></span></span>
        : <span data-glide-face="" className={cn("grid size-9 shrink-0 place-items-center rounded-lg", TINTS[item.kind])} aria-hidden="true"><Icon className="size-[18px]" strokeWidth={1.75} /></span>}
      <span data-glide-face="" className={cn("flex min-w-0 flex-1 flex-col gap-0.5", grid ? "px-3 pt-2 pb-2.5" : "pr-7")}>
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

/** `inert` leaves a focused frame its keys (Chromium): one on its way out lets go of them itself. */
function useReleaseFrame(present: boolean) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const focused = document.activeElement;
    if (!present && focused instanceof HTMLIFrameElement && box.current?.contains(focused)) focused.blur();
  }, [present]);
  return box;
}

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
  // Closing, it goes over the list, which is back already and is the Shelf.
  const present = useIsPresent();
  const box = useReleaseFrame(present);
  return <m.main ref={box} {...popMotion(0.95)} id={present ? "shelf" : undefined} tabIndex={-1} inert={inert || !present} aria-hidden={present ? undefined : true} data-testid={present ? "shelf-page" : undefined}
    className={cn("flex min-h-0 min-w-0 flex-col gap-2 px-4 pt-2 pb-4 outline-none max-phone:px-2 max-phone:pb-2", present ? "w-full flex-1" : "absolute inset-0 bg-background")}>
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
    <iframe key={`${shelfPath(item)}:${item.updatedAt}`} src={url} title={item.title} sandbox={SHELF_FRAME_SANDBOX} referrerPolicy="no-referrer" data-testid={present ? "shelf-frame" : undefined}
      className="min-h-0 w-full flex-1 rounded-xl border bg-white shadow-xs" />
  </m.main>;
}

/**
 * Where the preview is, coming in, going out, and giving its place to another (PANE in motion.ts). On its way out it
 * lies over what took its place, out of reach; `beside`: right of the list, else all of the Shelf. The outer box is
 * moved by glide.tsx, the inner one by Motion.
 */
function PaneSlot({ beside, children }: { beside: boolean; children: React.ReactNode }) {
  const present = useIsPresent();
  const box = useReleaseFrame(present);
  return <div ref={box} data-glide-pane={present ? "" : undefined} aria-hidden={present ? undefined : true} inert={!present}
    className={cn("flex min-h-0", present ? "min-w-0 flex-1" : cn("absolute inset-y-0 right-0", beside ? "left-[min(440px,40%)]" : "left-0"))}>
    <m.div variants={PANE} initial={entrance("from")} animate="in" exit="out" className={cn("flex min-h-0 min-w-0 flex-1", !present && "bg-background")}>{children}</m.div></div>;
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
  const present = useIsPresent();
  const pane = useRef<HTMLElement>(null);
  // Full screen is modal: focus stays inside (the page's frame included, so its controls can be reached),
  // Escape leaves. Inside the sandboxed frame its keys are its own: Tab out of it lands outside the pane and
  // is brought back by focusin; the Exit button is always there.
  useEffect(() => {
    if (!expanded || !present) return;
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
  }, [expanded, present]);
  const path = item ? shelfPath(item) : null;
  const close = useCallback(() => {
    if (path === null) return;
    const focusRow = () => {
      const row = document.querySelector<HTMLElement>(`[data-shelf-path="${CSS.escape(path)}"] > button`);
      row?.focus();
      return !!row;
    };
    // Back to `#shelf` focuses the element with that id (the page) once it arrives: the row takes it after.
    if (!onList() && fromList()) window.addEventListener("popstate", () => focusWhenThere(focusRow), { once: true });
    closeToList();
    // With the item alone in the Shelf's place (a panel beside it), the list comes back a render or two later.
    if (!focusRow()) focusWhenThere(focusRow);
  }, [path]);
  useEffect(() => {
    if (expanded || path === null || !present) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const target = e.target instanceof HTMLElement ? e.target : null;
      // A field's Escape is its own (the search clears); so is any menu, dialog or viewer's, and chosen files' (selection.tsx).
      if (target?.closest("input, textarea, [contenteditable]") || document.querySelector(`${OPEN_OVERLAY}, [data-lightbox], [data-shelf-selection]`)) return;
      if (target && target !== document.body && !target.closest("#shelf")) return;
      e.preventDefault();
      close();
    };
    // Capturing, before a tooltip's own Escape and the conversation's beside the Shelf (both on the document).
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [expanded, path, close, present]);
  // Not there (yet): the list is still on its way, or the folder went.
  if (!item) return <section data-testid={present ? "shelf-pane" : undefined} aria-busy="true" className="min-w-0 flex-1" />;
  return <PaneContent ref={pane} item={item} expanded={expanded} onExpanded={setExpanded} onClose={close} />;
}

function PaneContent({ ref, item, expanded, onExpanded, onClose }: { ref: Ref<HTMLElement>; item: WebShelfItem; expanded: boolean; onExpanded: (expanded: boolean) => void; onClose: () => void }) {
  const { t } = useTranslation("shelf");
  // One on its way out is not the pane any more: only the one there answers to its name.
  const present = useIsPresent();
  const named = (id: string) => present ? id : undefined;
  const url = shelfFileUrl(shelfPath(item));
  // pdfUrl lets the pane's new-tab button frame the PDF route (useFileOpener openPdfTab), not open a blank blob: tab.
  const file = useFileOpener(item.name, url, undefined, shelfPdfUrl(shelfPath(item)));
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
    content = <iframe key={`${shelfPath(item)}:${item.updatedAt}`} src={url} title={item.title} sandbox={SHELF_FRAME_SANDBOX} referrerPolicy="no-referrer" data-testid={named("shelf-frame")}
      className="size-full rounded-xl border bg-white shadow-xs" />;
  } else if (item.kind === "pdf" && framesPdf && pdf === "pdf") {
    // The browser's own viewer, from the PDF route. No sandbox attribute: no browser shows a PDF in a
    // sandboxed frame; the response's CSP sandboxes it where the viewer allows (src/web/api/shelf.ts shelfPdfCsp).
    content = <iframe key={`${shelfPath(item)}:${item.updatedAt}`} src={shelfPdfUrl(shelfPath(item), isWebKit())} title={item.title} referrerPolicy="no-referrer" data-testid={named("shelf-pdf")}
      className="size-full rounded-xl border bg-muted/30 shadow-xs" />;
  } else if (video) {
    content = <div className="grid size-full place-items-center">
      <VideoPlayer key={version} src={shelfVideoUrl(shelfPath(item))} title={item.title} onFailed={() => setFailedVideo(version)} data-testid={named("shelf-video")}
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
  return <section ref={ref} data-testid={named("shelf-pane")} data-expanded={expanded || undefined} aria-label={item.title}
    role={expanded && present ? "dialog" : undefined} aria-modal={(expanded && present) || undefined}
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
          <Button variant="ghost" size="icon" aria-label={t("pane.newTabLabel", { name: item.name })} onClick={() => void file.openPdfTab()} className={paneIcon}>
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

