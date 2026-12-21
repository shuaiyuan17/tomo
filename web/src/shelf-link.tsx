import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Download, File as FileIcon } from "lucide-react";
import type { WebShelf, WebShelfItem } from "../../src/web/protocol.js";
import { api } from "./api.js";
import { i18n, useTranslation } from "./i18n/index.js";
import { Lightbox, useFileOpener } from "./message-body.js";
import { shelfPath } from "./shelf/route.js";
import { SHELF_ICONS, SHELF_IMAGE_TYPES, shelfFileUrl, shelfPdfUrl, shelfVideoUrl } from "./shelf/shared.js";
import { isVideoName } from "./video-player.js";
import { framesPdf } from "./pdf-frame.js";

/**
 * A Shelf file named in a message: a markdown link to `shelf://<path in the
 * shelf>` (`[Plan](shelf://Reports/plan.pdf)`), the form the agent's prompt
 * asks for (src/workspace/index.ts SHELF_NOTE). Nothing else in a message is
 * taken for a Shelf path.
 */
const SHELF_SCHEME = "shelf://";

export const isShelfHref = (href: string | undefined | null): href is string => !!href && href.startsWith(SHELF_SCHEME);

/** One path component as the Shelf names it (src/shelf/files.ts SHELF_NAME): no `..`, dot file, separator or control character. */
const SHELF_NAME = /^[^./\\\s\p{Cc}\p{Cf}][^/\\\p{Cc}\p{Cf}]{0,199}$/u;

export interface ShelfTarget { folder?: string; name: string }

/**
 * The Shelf paths a `shelf://` link may mean, most literal first: as written,
 * then percent-decoded once (a link whose name has spaces or `%` in it). Only
 * `<name>` or `<folder>/<name>`, each one Shelf name; anything else (`..`, an
 * absolute path, a deeper path, a backslash) means nothing. The link only ever
 * opens an item the Shelf's own listing holds (shelfLinkItem), so this is a
 * first filter, not the guard.
 */
export function shelfLinkTargets(href: string): ShelfTarget[] {
  if (!isShelfHref(href)) return [];
  const raw = href.slice(SHELF_SCHEME.length);
  const paths = [raw];
  try { const decoded = decodeURIComponent(raw); if (decoded !== raw) paths.push(decoded); } catch { /* as written only */ }
  return paths.flatMap((path): ShelfTarget[] => {
    const [first = "", second, ...deeper] = path.split("/");
    if (deeper.length || ![first, ...(second === undefined ? [] : [second])].every((part) => SHELF_NAME.test(part))) return [];
    return [second === undefined ? { name: first } : { folder: first, name: second }];
  });
}

/**
 * What a link finds in the Shelf's listing: the item, `missing` (moved,
 * deleted, never there, or not a path the Shelf could hold), or `unknown`
 * when the listing was cut short where it would be.
 */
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

/** Every card on the page shares one read of the listing; a click reads it again, so a file moved since says so. */
const FRESH_MS = 15_000;
let listingRead: { at: number; value: Promise<WebShelf> } | undefined;
function readShelfListing(fresh = false): Promise<WebShelf> {
  if (fresh || !listingRead || Date.now() - listingRead.at > FRESH_MS) {
    const value = api<WebShelf>("/shelf");
    listingRead = { at: Date.now(), value };
    value.catch(() => { if (listingRead?.value === value) listingRead = undefined; });
  }
  return listingRead.value;
}

type Found = { state: "checking" } | { state: "found"; item: WebShelfItem } | { state: "missing" } | { state: "unknown" } | { state: "failed" };

async function find(targets: readonly ShelfTarget[], fresh: boolean): Promise<Found> {
  if (!targets.length) return { state: "missing" };
  try {
    const found = shelfLinkItem(await readShelfListing(fresh), targets);
    return typeof found === "string" ? { state: found } : { state: "found", item: found };
  } catch { return { state: "failed" }; }
}

const extensionOf = (name: string) => /\.([a-z0-9]{1,8})$/i.exec(name)?.[1] ?? "";
const box = "inline-flex min-w-0 max-w-[min(320px,100%)] items-center gap-1 rounded-xl border bg-card/70 align-middle";

/**
 * A `shelf://` link as a small card (icon, name, type) that opens the file in
 * place over the chat, as the Shelf previews it: a page in its sandboxed
 * iframe, a PDF in the browser's viewer, Markdown and text read in, a picture
 * in the Lightbox, a video in the browser's player; anything else downloads.
 * Only through the Shelf's own routes, and only an item its listing holds: a
 * path it does not list (moved, deleted, a link, outside the Shelf) is "not
 * on the Shelf" and opens nothing.
 */
export function ShelfLink({ href, label }: { href: string; /** The link's text. */ label: string }) {
  useTranslation();
  const targets = useMemo(() => shelfLinkTargets(href), [href]);
  const [found, setFound] = useState<Found>({ state: "checking" });
  useEffect(() => {
    let live = true;
    setFound({ state: "checking" });
    void find(targets, false).then((next) => { if (live) setFound(next); });
    return () => { live = false; };
  }, [targets]);
  const fallback = targets[0]?.name ?? href.slice(SHELF_SCHEME.length);
  const title = label.trim() && label !== href ? label : fallback;
  if (found.state === "found") return <FoundCard key={shelfPath(found.item)} item={found.item} title={title} targets={targets} onMissing={() => setFound({ state: "missing" })} />;
  const icon = <FileIcon className="size-5 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />;
  if (found.state === "missing") return <span role="group" aria-label={i18n.t("chat:shelfLink.missingLabel", { name: title })} data-shelf-link="missing"
    className={`${box} px-3 py-2 opacity-70`}>{icon}<Caption title={title} detail={i18n.t("chat:shelfLink.missing")} /></span>;
  // Not looked up yet, or the listing could not be read or was cut short: a click looks again, then opens what it finds.
  const retry = async () => {
    const next = await find(targets, true);
    setFound(next.state === "unknown" ? { state: "failed" } : next);
  };
  return <span data-shelf-link={found.state} className={`${box} py-1 pr-1.5 pl-1`}>
    <button type="button" onClick={() => void retry()} disabled={found.state === "checking"} aria-label={i18n.t("chat:shelfLink.open", { name: title })}
      data-press="card" className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 py-1 text-left transition-[background-color,scale] hover:bg-foreground/[0.04]">
      {icon}<Caption title={title} detail={found.state === "failed" ? undefined : extensionOf(fallback).toUpperCase()} failed={found.state === "failed"} /></button>
  </span>;
}

function Caption({ title, detail, failed }: { title: string; detail?: string; failed?: boolean }) {
  return <span className="flex min-w-0 flex-1 flex-col leading-tight">
    <span className="truncate font-sans text-[13px] text-foreground">{title}</span>
    {failed ? <span className="font-sans text-[11px] text-destructive">{i18n.t("chat:file.failed")}</span>
      : detail && <span className="truncate font-sans text-[11px] text-muted-foreground">{detail}</span>}</span>;
}

function FoundCard({ item, title, targets, onMissing }: { item: WebShelfItem; title: string; targets: readonly ShelfTarget[]; onMissing: () => void }) {
  const path = shelfPath(item);
  const file = useFileOpener(item.name, shelfFileUrl(path), undefined, shelfPdfUrl(path), isVideoName(item.name) ? shelfVideoUrl(path) : undefined, shelfFileUrl(path));
  const [picture, setPicture] = useState<string>();
  const shown = useRef<string | undefined>(undefined);
  shown.current = picture;
  const opening = useRef(0);
  useEffect(() => () => { opening.current++; if (shown.current) URL.revokeObjectURL(shown.current); }, []);
  const closePicture = () => { opening.current++; if (picture) URL.revokeObjectURL(picture); setPicture(undefined); };
  const open = async () => {
    const mine = ++opening.current;
    // A PDF that opens in a new tab opens in the click (a browser takes a later one for a pop-up); a file gone meanwhile fails to read and closes it.
    if (file.kind === "pdf" && !framesPdf()) {
      void find(targets, true).then((now) => { if (now.state === "missing") onMissing(); });
      void file.open();
      return;
    }
    // Looked up again: a file moved or deleted since the card appeared says so instead of opening an empty view.
    const now = await find(targets, true);
    if (opening.current !== mine) return;
    if (now.state === "missing") { onMissing(); return; }
    if (item.kind !== "image") { void file.open(); return; }
    try {
      const blob = await file.read();
      if (opening.current !== mine) return;
      setPicture(URL.createObjectURL(new Blob([blob], { type: SHELF_IMAGE_TYPES[extensionOf(item.name).toLowerCase()] ?? "application/octet-stream" })));
      file.setFailed(false);
    } catch { if (opening.current === mine) file.setFailed(true); }
  };
  const Icon = SHELF_ICONS[item.kind];
  const ext = extensionOf(item.name).toUpperCase();
  const detail = title === item.name ? ext : [ext, item.name].filter(Boolean).join(" · ");
  const iconButton = "grid size-8 shrink-0 place-items-center rounded-lg text-muted-foreground transition-[color,background-color,scale] hover:bg-foreground/[0.06] hover:text-foreground";
  return <span role="group" aria-label={i18n.t("chat:file.label", { name: item.name })} data-shelf-link="found" data-kind={item.kind} className={`${box} py-1 pr-1.5 pl-1`}>
    <button type="button" onClick={() => void open()} aria-label={i18n.t("chat:shelfLink.open", { name: title })} title={path}
      data-press="card" className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 py-1 text-left transition-[background-color,scale] hover:bg-foreground/[0.04]">
      <Icon className="size-5 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
      <Caption title={title} detail={detail} failed={file.failed} /></button>
    <button type="button" data-press="icon" onClick={() => void file.download()} aria-label={i18n.t("chat:file.download", { name: item.name })} title={i18n.t("chat:file.download", { name: item.name })}
      className={iconButton}><Download className="size-4" strokeWidth={1.75} /></button>
    {/* To <body>: the card sits inside a paragraph (no block may) and a chat row a transform moves (it would trap a fixed overlay). */}
    {createPortal(<>{file.overlay}
      {item.kind === "image" && <Lightbox src={picture} pictures={picture ? [picture] : []} onShow={() => {}} onClose={closePicture} />}</>, document.body)}
  </span>;
}
