import { createContext, useCallback, useContext, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { Download, File as FileIcon } from "lucide-react";
import type { WebShelf, WebShelfItem } from "../../src/web/protocol.js";
import { cn } from "@/lib/utils";
import { api, ApiError } from "./api.js";
import { i18n, useTranslation } from "./i18n/index.js";
import { Lightbox, useFileOpener } from "./message-body.js";
import { shelfPath } from "./shelf/route.js";
import { projectFileUrls, SHELF_ICONS, SHELF_IMAGE_TYPES, shelfFileUrl, shelfPdfUrl, shelfVideoUrl } from "./shelf/shared.js";
import { isVideoName } from "./video-player.js";
import { framesPdf } from "./pdf-frame.js";

/** Only a markdown link to `shelf://<path>` or `project://<path>` is a file's link; no path in plain text is guessed. */
const SCHEME = /^(?:shelf|project):\/\//;

export const isShelfHref = (href: string | undefined | null): href is string => !!href && href.startsWith("shelf://");
export const isProjectHref = (href: string | undefined | null): href is string => !!href && href.startsWith("project://");

/**
 * The project whose files a `project://` link names, by its session id: given by its conversation and by
 * its tasks' pages. The link says no project, so it opens another's nowhere; without one it is words.
 */
export const LinkedProject = createContext<string | undefined>(undefined);

/** Mirrors src/shelf/files.ts SHELF_NAME. */
const SHELF_NAME = /^[^./\\\s\p{Cc}\p{Cf}][^/\\\p{Cc}\p{Cf}]{0,199}$/u;

export interface ShelfTarget { folder?: string; name: string }

/** As written, then decoded once. A first filter only: the guard is that a card opens nothing the listing does not hold. */
export function shelfLinkTargets(href: string): ShelfTarget[] {
  if (!SCHEME.test(href)) return [];
  const raw = href.replace(SCHEME, "");
  const paths = [raw];
  try { const decoded = decodeURIComponent(raw); if (decoded !== raw) paths.push(decoded); } catch { /* as written only */ }
  return paths.flatMap((path): ShelfTarget[] => {
    const [first = "", second, ...deeper] = path.split("/");
    if (deeper.length || ![first, ...(second === undefined ? [] : [second])].every((part) => SHELF_NAME.test(part))) return [];
    return [second === undefined ? { name: first } : { folder: first, name: second }];
  });
}

/** `unknown`: the listing was cut short where the file would be, so its absence proves nothing. */
export function shelfLinkItem(listing: WebShelf, targets: readonly ShelfTarget[]): WebShelfItem | "missing" | "unknown" {
  let cut = false;
  for (const target of targets) {
    const folder = target.folder === undefined ? undefined : (listing.folders ?? []).find((f) => f.name === target.folder);
    const items = target.folder === undefined ? listing.items : folder?.items ?? [];
    const item = items.find((i) => i.name === target.name);
    if (item) return item;
    if (target.folder === undefined ? listing.truncated : folder?.truncated ?? listing.truncated) cut = true;
  }
  return cut ? "unknown" : "missing";
}

/** The folder a link is into: where it is listed and served, and what a card says of it. */
interface LinkFolder {
  /** Its listing, as `api` takes it. */
  listing: string;
  urls: (path: string) => { file: string; pdf: string; video: string };
  open: (name: string) => string;
  missing: () => string;
  missingLabel: (name: string) => string;
}
const SHELF: LinkFolder = {
  listing: "/shelf",
  urls: (path) => ({ file: shelfFileUrl(path), pdf: shelfPdfUrl(path), video: shelfVideoUrl(path) }),
  open: (name) => i18n.t("chat:shelfLink.open", { name }),
  missing: () => i18n.t("chat:shelfLink.missing"),
  missingLabel: (name) => i18n.t("chat:shelfLink.missingLabel", { name }),
};
const projectFolder = (id: string): LinkFolder => ({
  listing: `/spaces/${id}/files`,
  urls: (path) => projectFileUrls(id, path),
  open: (name) => i18n.t("chat:projectLink.open", { name }),
  missing: () => i18n.t("chat:projectLink.missing"),
  missingLabel: (name) => i18n.t("chat:projectLink.missingLabel", { name }),
});

/** One read of a folder's listing shared by every card on the page. */
const FRESH_MS = 15_000;
const listingReads = new Map<string, { at: number; value: Promise<WebShelf> }>();
/** A read begun at `since` or later will do; a new one otherwise. */
function readListing(folder: LinkFolder, since: number): Promise<WebShelf> {
  const kept = listingReads.get(folder.listing);
  if (kept && kept.at >= since) return kept.value;
  const value = api<WebShelf>(folder.listing);
  listingReads.set(folder.listing, { at: Date.now(), value });
  value.catch(() => { if (listingReads.get(folder.listing)?.value === value) listingReads.delete(folder.listing); });
  return value;
}

type Found = { state: "checking" } | { state: "found"; item: WebShelfItem } | { state: "missing" } | { state: "unknown" } | { state: "failed" };

async function find(folder: LinkFolder, targets: readonly ShelfTarget[], fresh: boolean): Promise<Found> {
  if (!targets.length) return { state: "missing" };
  try {
    const asked = Date.now();
    let found = shelfLinkItem(await readListing(folder, fresh ? Infinity : asked - FRESH_MS), targets);
    // A listing read for an earlier card does not know a file written since.
    if (found === "missing" && !fresh) found = shelfLinkItem(await readListing(folder, asked), targets);
    return typeof found === "string" ? { state: found } : { state: "found", item: found };
  } catch (error) {
    // The project was deleted.
    return { state: error instanceof ApiError && error.code === "project_files_not_found" ? "missing" : "failed" };
  }
}

const extensionOf = (name: string) => /\.([a-z0-9]{1,8})$/i.exec(name)?.[1] ?? "";
const box = "inline-flex min-w-0 max-w-[min(320px,100%)] items-center gap-1 rounded-lg bg-block align-middle";

/** Whether a link to a file is a chip in the line of text (a task's narrow view) instead of a card. */
export const ShelfLinksInline = createContext(false);
/** Sized in em, no taller than the line it stands in: a line with one is as high as its neighbours. */
const CHIP = "relative inline-flex h-[1.55em] max-w-full items-center gap-[0.35em] rounded-[6px] bg-block pr-[0.55em] pl-[0.4em] align-[-0.22em] font-sans text-[0.92em] leading-none font-normal text-foreground/82";
const CHIP_BUTTON = "text-left transition-[color,background-color,scale] hover:bg-pressed hover:text-foreground pointer-coarse:after:absolute pointer-coarse:after:-inset-y-1 pointer-coarse:after:inset-x-0";
const CHIP_ICON = "size-[1.05em] shrink-0 text-muted-foreground";
const CHIP_NOTE = "shrink-0 whitespace-nowrap";

/** How many letters of the full name in `ref` fit before an ellipsis; undefined while all of it does. */
function useNameCut(ref: RefObject<HTMLSpanElement | null>, text: string): number | undefined {
  const [cut, setCut] = useState<number>();
  useLayoutEffect(() => {
    const box = ref.current;
    const letters = box?.firstElementChild?.firstChild;
    if (!box || !letters) return;
    const measure = () => {
      const room = box.clientWidth;
      if (box.scrollWidth <= room + 1) { setCut(undefined); return; }
      const ellipsis = parseFloat(getComputedStyle(box).fontSize);
      const range = document.createRange();
      let fits = 0, over = text.length;
      while (over - fits > 1) {
        const middle = (fits + over) >> 1;
        range.setStart(letters, 0); range.setEnd(letters, middle);
        if (range.getBoundingClientRect().width + ellipsis <= room) fits = middle; else over = middle;
      }
      setCut(fits);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, [ref, text]);
  return cut;
}

/**
 * A name too long for its line is cut before its last letters, so its type stays readable. Not by
 * `text-overflow`: it leaves up to a letter's width after the ellipsis, a gap in the middle of the name.
 */
function ChipName({ name }: { name: string }) {
  const [, head = name, tail] = /^(.+)(.{4}\.[a-z0-9]{1,8})$/iu.exec(name) ?? [];
  const box = useRef<HTMLSpanElement>(null);
  const cut = useNameCut(box, head);
  return <span className="flex min-w-[3em] leading-[1.4] whitespace-pre"><span ref={box} className="relative min-w-0 overflow-hidden">
    <span className={cn(cut !== undefined && "invisible")}>{head}</span>
    {cut !== undefined && <span data-cut="" className="absolute top-0 right-0">{head.slice(0, cut).replace(/[\ud800-\udbff]$/, "").trimEnd()}…</span>}</span>
    {tail && <span className="shrink-0">{tail}</span>}</span>;
}

export function ShelfLink({ href, label }: { href: string; label: string }) {
  return <FolderLink folder={SHELF} href={href} label={label} />;
}

/** A link to one of the project's own files; its words where the page is no project's. */
export function ProjectLink({ href, label }: { href: string; label: string }) {
  const project = useContext(LinkedProject);
  const folder = useMemo(() => project === undefined ? undefined : projectFolder(project), [project]);
  return folder ? <FolderLink key={project} folder={folder} href={href} label={label} /> : <span>{label.trim() || shelfLinkTargets(href)[0]?.name || href.replace(SCHEME, "")}</span>;
}

function FolderLink({ folder, href, label }: { folder: LinkFolder; href: string; label: string }) {
  useTranslation();
  const inline = useContext(ShelfLinksInline);
  const targets = useMemo(() => shelfLinkTargets(href), [href]);
  const [found, setFound] = useState<Found>({ state: "checking" });
  useEffect(() => {
    let live = true;
    setFound({ state: "checking" });
    void find(folder, targets, false).then((next) => { if (live) setFound(next); });
    return () => { live = false; };
  }, [folder, targets]);
  const fallback = targets[0]?.name ?? href.replace(SCHEME, "");
  const title = label.trim() && label !== href ? label : fallback;
  if (found.state === "found") return <FoundLink key={shelfPath(found.item)} folder={folder} inline={inline} item={found.item} title={title} targets={targets} onMissing={() => setFound({ state: "missing" })} />;
  const retry = async () => {
    const next = await find(folder, targets, true);
    setFound(next.state === "unknown" ? { state: "failed" } : next);
  };
  if (inline) {
    const icon = <FileIcon className={CHIP_ICON} strokeWidth={2} aria-hidden="true" />;
    if (found.state === "missing") return <span role="group" aria-label={folder.missingLabel(title)} title={title} data-shelf-link="missing"
      className={cn(CHIP, "text-muted-foreground")}>{icon}<ChipName name={title} /><span className={CHIP_NOTE}>· {folder.missing()}</span></span>;
    return <button type="button" onClick={() => void retry()} disabled={found.state === "checking"} aria-label={folder.open(title)} title={title}
      data-shelf-link={found.state} data-press="control" className={cn(CHIP, CHIP_BUTTON)}>{icon}<ChipName name={title} />{found.state === "failed" && <ChipFailed />}</button>;
  }
  const icon = <FileIcon className="size-5 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />;
  if (found.state === "missing") return <span role="group" aria-label={folder.missingLabel(title)} data-shelf-link="missing"
    className={`${box} px-3 py-2 opacity-70`}>{icon}<Caption title={title} detail={folder.missing()} /></span>;
  return <span data-shelf-link={found.state} className={`${box} py-1 pr-1.5 pl-1`}>
    <button type="button" onClick={() => void retry()} disabled={found.state === "checking"} aria-label={folder.open(title)}
      data-press="card" className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 py-1 text-left transition-[background-color,scale] hover:bg-hover">
      {icon}<Caption title={title} detail={found.state === "failed" ? undefined : extensionOf(fallback).toUpperCase()} failed={found.state === "failed"} /></button>
  </span>;
}

const ChipFailed = () => <span role="status" className={cn(CHIP_NOTE, "text-destructive")}>{i18n.t("chat:file.failed")}</span>;

function Caption({ title, detail, failed }: { title: string; detail?: string; failed?: boolean }) {
  return <span className="flex min-w-0 flex-1 flex-col *:leading-tight">
    <span className="truncate font-sans text-ui text-foreground">{title}</span>
    {failed ? <span className="font-sans text-micro text-destructive">{i18n.t("chat:file.failed")}</span>
      : detail && <span className="truncate font-sans text-micro text-muted-foreground">{detail}</span>}</span>;
}

interface LinkedFile { item: WebShelfItem; urls: ReturnType<LinkFolder["urls"]>; inline: boolean; /** Whether it is still there. */ check: () => Promise<boolean>; onFailed: (failed: boolean) => void }
type View = (file: LinkedFile) => void;
const Viewer = createContext<View | undefined>(undefined);

/** The viewer of a file a link names: `view` opens one in `overlay`, `close` closes it, or gives up on one not there yet. */
function useLinkedFile(): { view: View; close: () => void; overlay: ReactNode } {
  const [shown, setShown] = useState<LinkedFile>();
  const file = useFileOpener(shown?.item.name ?? "", shown?.urls.file, undefined, shown?.urls.pdf, shown && isVideoName(shown.item.name) ? shown.urls.video : undefined, shown?.urls.file);
  const [picture, setPicture] = useState<string>();
  const opening = useRef(0);
  useEffect(() => () => { if (picture) URL.revokeObjectURL(picture); }, [picture]);
  const close = () => { opening.current++; file.dismiss(); setPicture(undefined); };
  useEffect(() => () => { opening.current++; }, []);
  const view = useCallback((next: LinkedFile) => {
    const mine = ++opening.current;
    void next.check().then((there) => { if (there && opening.current === mine) setShown(next); });
  }, []);
  const show = useEffectEvent((shown: LinkedFile) => {
    if (shown.item.kind !== "image") { void file.open(); return; }
    const mine = opening.current;
    void file.read().then((blob) => {
      if (opening.current !== mine) return;
      setPicture(URL.createObjectURL(new Blob([blob], { type: SHELF_IMAGE_TYPES[extensionOf(shown.item.name).toLowerCase()] ?? "application/octet-stream" })));
      shown.onFailed(false);
    }).catch(() => { if (opening.current === mine) shown.onFailed(true); });
  });
  useEffect(() => { if (shown) show(shown); }, [shown]);
  const overlay = <>{file.overlay}
    <Lightbox src={picture} pictures={picture ? [picture] : []} onShow={() => {}} onClose={close}
      {...(shown?.inline ? { download: { name: shown.item.name, save: () => void file.download() } } : {})} /></>;
  return { view, close, overlay };
}

/**
 * Shows the files that links in a conversation name, over it rather than in the link: a reply is drawn anew
 * once it is written, and a viewer inside it would close under whoever is reading. It closes when `page`, what
 * the conversation shows, changes. Everywhere else, in an open file too, a link has a viewer of its own.
 */
export function LinkedFileViewer({ page, children }: { page: string | undefined; children: ReactNode }) {
  const { view, close, overlay } = useLinkedFile();
  const leave = useEffectEvent(close);
  useEffect(() => { leave(); }, [page]);
  return <><Viewer value={view}>{children}</Viewer>{overlay}</>;
}

function FoundLink({ folder, inline, item, title, targets, onMissing }: { folder: LinkFolder; inline: boolean; item: WebShelfItem; title: string; targets: readonly ShelfTarget[]; onMissing: () => void }) {
  const path = shelfPath(item);
  const urls = folder.urls(path);
  const file = useFileOpener(item.name, urls.file, undefined, urls.pdf, isVideoName(item.name) ? urls.video : undefined, urls.file);
  const own = useLinkedFile();
  const view = useContext(Viewer) ?? own.view;
  const open = async () => {
    // Opened within the click, or the browser blocks the new tab as a pop-up.
    if (file.kind === "pdf" && !framesPdf()) {
      void find(folder, targets, true).then((now) => { if (now.state === "missing") onMissing(); });
      void file.open();
      return;
    }
    // The file may have moved since the card appeared.
    const check = async () => { const now = await find(folder, targets, true); if (now.state === "missing") onMissing(); return now.state !== "missing"; };
    if (item.kind === "image" || file.kind) view({ item, urls, inline, check, onFailed: file.setFailed });
    else if (await check()) void file.open();
  };
  const Icon = SHELF_ICONS[item.kind];
  if (inline) return <><button type="button" onClick={() => void open()} aria-label={folder.open(title)} title={path}
    data-shelf-link="found" data-opens={urls.file} data-kind={item.kind} data-press="control" className={cn(CHIP, CHIP_BUTTON)}>
    <Icon className={CHIP_ICON} strokeWidth={2} aria-hidden="true" /><ChipName name={title} />{file.failed && <ChipFailed />}</button>{own.overlay}</>;
  const ext = extensionOf(item.name).toUpperCase();
  const detail = title === item.name ? ext : [ext, item.name].filter(Boolean).join(" · ");
  const iconButton = "grid size-8 shrink-0 place-items-center rounded-lg text-muted-foreground transition-[color,background-color,scale] hover:bg-hover hover:text-foreground";
  return <span role="group" aria-label={i18n.t("chat:file.label", { name: item.name })} data-shelf-link="found" data-kind={item.kind} className={`${box} py-1 pr-1.5 pl-1`}>
    <button type="button" onClick={() => void open()} aria-label={folder.open(title)} title={path}
      data-opens={urls.file} data-press="card" className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 py-1 text-left transition-[background-color,scale] hover:bg-hover">
      <Icon className="size-5 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
      <Caption title={title} detail={detail} failed={file.failed} /></button>
    <button type="button" data-press="icon" onClick={() => void file.download()} aria-label={i18n.t("chat:file.download", { name: item.name })} title={i18n.t("chat:file.download", { name: item.name })}
      className={iconButton}><Download className="size-4" strokeWidth={1.75} /></button>
    {own.overlay}
  </span>;
}
