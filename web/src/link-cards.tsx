import { createContext, memo, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { Check, Globe, Link2, MapPin, Music2, Pause, Play } from "lucide-react";
import { IconSwap } from "@/components/ui/icon-swap";
import { linkKind, type LinkKind } from "../../src/web/link-kind.js";
import type { WebLinkPreview } from "../../src/web/protocol.js";
import { api } from "./api.js";
import { LINK_PROPS, safeHref, sourceHost } from "./links.js";
import { useWaitShown } from "./motion.js";
import { cn } from "@/lib/utils";
import { i18n, useTranslation } from "./i18n/index.js";

/**
 * Link cards: under a message, a card for a link in it. The server fetches
 * what a card shows (src/web/link-preview/), and every picture and sound
 * comes from the server too, so the browser never connects to the site.
 *
 * A card's size is known from the link alone (link-kind.ts), before anything
 * has come back: its room is held from the first frame and nothing moves when
 * it fills in. A link with nothing to show (the site could not be read) gets a
 * plain card of the same size, its address in full, so the chat still does not
 * move. In a conversation without cards, links stay in the text.
 *
 * Which links get one: an Apple Music or map link always (up to
 * MAX_CARDS a message); any other page only when it is the message's only
 * link, so a reply that cites ten sources is not followed by ten cards.
 */

/** The conversation shows link cards (the server says which may: WebSession.linkPreviews). */
export const LinkCardsEnabled = createContext<{ sessionId: string } | null>(null);

export const MAX_CARDS = 3;

/** The links of a message's text, in order, once each: bare URLs and markdown link targets, never inside code. */
export function messageLinks(text: string): string[] {
  // Code, and a markdown picture's address (never fetched, never a link), are not links.
  const prose = text.replace(/```[\s\S]*?(?:```|$)/g, " ").replace(/`[^`\n]*`/g, " ").replace(/!\[[^\]\n]*\]\([^)\n]*\)/g, " ");
  const found: string[] = [];
  for (const match of prose.matchAll(/\]\((https?:\/\/[^\s)]+)\)|<(https?:\/\/[^\s>]+)>|(https?:\/\/[^\s<>"'`\])\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uff00-\uffef]+(?:\([^\s<>()]*\)[^\s<>"'`\])]*)*)/gu)) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? "").replace(/[.,;:!?*_~'"”’）。，；：！？]+$/u, "");
    if (safeHref(raw) && !found.includes(raw)) found.push(raw);
  }
  return found;
}

/** The links that get a card, with their kind. */
export function cardLinks(text: string): Array<{ url: string; kind: LinkKind }> {
  const links = messageLinks(text);
  const kinds = links.flatMap((url) => { const kind = linkKind(url); return kind ? [{ url, kind }] : []; });
  const special = kinds.filter((link) => link.kind.kind !== "page");
  if (special.length) return special.slice(0, MAX_CARDS);
  return links.length === 1 && kinds.length === 1 ? kinds : [];
}

/** A message's cards, for the conversation that shows them; nothing elsewhere. */
export const LinkCards = memo(function LinkCards({ text }: { text: string }) {
  const enabled = useContext(LinkCardsEnabled);
  if (!enabled) return null;
  const links = cardLinks(text);
  if (!links.length) return null;
  return <div data-link-cards="" className="my-2 flex flex-col gap-2">
    {links.map((link) => <LinkCard key={link.url} url={link.url} kind={link.kind} sessionId={enabled.sessionId} />)}
  </div>;
});

// ---- the server's answers, kept for the page's life -------------------------------------------

/** `retry`: when a failed request (not the server's "nothing to show") may be made again. */
type Answer = { state: "loading" } | { state: "none"; retry?: number } | { state: "shown"; preview: WebLinkPreview };
const answers = new Map<string, Answer>();
const listeners = new Set<() => void>();
const ANSWERS_KEPT = 300;
const RETRY_MS = 30_000;

const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
const tellAll = () => { for (const fn of listeners) fn(); };

/** Asks the server for a link's card, unless the answer is in (a failed request, after a while, is asked again). */
export function ask(sessionId: string, url: string, now = Date.now()): Promise<void> {
  const known = answers.get(url);
  if (known && !(known.state === "none" && known.retry !== undefined && known.retry <= now)) return Promise.resolve();
  // A card asked again keeps what it shows until something better comes.
  if (!known) answers.set(url, { state: "loading" });
  if (answers.size > ANSWERS_KEPT) {
    // The oldest goes; a card still showing it asks again (useAnswer).
    answers.delete(answers.keys().next().value!);
    tellAll();
  }
  const done = (answer: Answer) => { answers.set(url, answer); tellAll(); };
  return api<WebLinkPreview | null>(`/sessions/${encodeURIComponent(sessionId)}/link-preview?url=${encodeURIComponent(url)}`)
    .then((preview) => done(preview ? { state: "shown", preview } : { state: "none" }),
      () => done({ state: "none", retry: Date.now() + RETRY_MS }));
}

/** Tests: what the page knows of a link. */
export function linkAnswer(url: string): Answer | undefined { return answers.get(url); }

function useAnswer(sessionId: string, url: string): Answer {
  const read = () => answers.get(url);
  const answer = useSyncExternalStore(subscribe, read, read);
  const missing = answer === undefined;
  useEffect(() => { if (missing) void ask(sessionId, url); }, [sessionId, url, missing]);
  // Shown again (a scroll, a switch back): a failed request may be tried again.
  useEffect(() => { void ask(sessionId, url); }, [sessionId, url]);
  return answer ?? { state: "loading" };
}

/**
 * The links of `text` a card stands for, one per line, for the text to leave
 * out (markdown.tsx, remarkHideLinks). Known from the text alone, so the text
 * never changes size later: a card with nothing to show still shows its link.
 */
export function useHiddenLinks(text: string): string | undefined {
  const enabled = useContext(LinkCardsEnabled);
  if (!enabled) return undefined;
  return cardLinks(text).map((link) => link.url).join("\n") || undefined;
}

/** Tests: forget every answer. */
export function forgetLinkAnswers(): void { answers.clear(); }

// ---- the cards ------------------------------------------------------------------------------

const CARD = "relative block w-[340px] max-w-full overflow-hidden rounded-xl border bg-card text-left font-sans text-foreground no-underline shadow-(--shadow-card)";
const HEIGHT = { page: "h-[88px]", music: "h-[88px]", place: "h-[196px]" } as const;

function LinkCard({ url, kind, sessionId }: { url: string; kind: LinkKind; sessionId: string }) {
  useTranslation("chat");
  const answer = useAnswer(sessionId, url);
  const fade = useWaitShown(answer.state === "loading");
  const height = HEIGHT[kind.kind];
  if (answer.state === "loading") return <div role="status" aria-label={i18n.t("chat:linkCard.loading", { host: sourceHost(url) })} data-link-card="loading"
    className={cn(CARD, height, "motion-wait")}><Skeleton kind={kind.kind} /></div>;
  if (answer.state === "none") return <div data-link-card="plain" className={cn("max-w-full", fade && "motion-fade")}>
    <PlainCard url={url} kind={kind.kind} className={height} />
  </div>;
  const preview = answer.preview;
  return <div data-link-card={preview.kind} className={cn("max-w-full", fade && "motion-fade")}>
    {preview.kind === "music" ? <MusicCard preview={preview} className={height} />
      : preview.kind === "place" ? <PlaceCard preview={preview} className={height} />
        : <PageCard preview={preview} className={height} />}
  </div>;
}

function Skeleton({ kind }: { kind: LinkKind["kind"] }) {
  const bar = "block rounded-full bg-foreground/[0.07]";
  if (kind === "place") return <span aria-hidden="true" className="flex h-full flex-col">
    <span className="block h-[128px] bg-foreground/[0.05]" />
    <span className="flex flex-1 flex-col justify-center gap-2 px-3.5"><span className={cn(bar, "h-3 w-2/5")} /><span className={cn(bar, "h-2.5 w-3/5")} /></span></span>;
  return <span aria-hidden="true" className="flex h-full">
    <span className="block aspect-square h-full shrink-0 bg-foreground/[0.05]" />
    <span className="flex flex-1 flex-col justify-center gap-2 px-3.5"><span className={cn(bar, "h-3 w-4/5")} /><span className={cn(bar, "h-2.5 w-1/2")} /></span></span>;
}

/** A picture the server serves for a card; if it fails, the card's quiet background shows through. */
function CardImage({ src, className, children }: { src?: string; className?: string; children?: ReactNode }) {
  const [failed, setFailed] = useState(false);
  return <span className={cn("relative block shrink-0 overflow-hidden bg-foreground/[0.05]", className)}>
    {src && !failed ? <img src={src} alt="" loading="lazy" decoding="async" draggable={false} onError={() => setFailed(true)} className="absolute inset-0 block size-full object-cover" />
      : <span aria-hidden="true" className="absolute inset-0 grid place-items-center text-muted-foreground/60">{children}</span>}
  </span>;
}

/** A link with nothing to show: the card it would have had, with the address in full where the title goes. */
function PlainCard({ url, kind, className }: { url: string; kind: LinkKind["kind"]; className: string }) {
  const host = sourceHost(url);
  const icon = kind === "music" ? <Music2 className="size-6" strokeWidth={1.5} /> : kind === "place" ? <MapPin className="size-6" strokeWidth={1.5} /> : <Globe className="size-6" strokeWidth={1.5} />;
  return <div className={cn(CARD, className, "group/card flex", kind === "place" && "flex-col")}>
    <a href={url} {...LINK_PROPS} data-press="card" aria-label={i18n.t("chat:linkCard.open", { title: url, site: host })}
      className={cn("flex min-h-0 min-w-0 flex-1 text-inherit no-underline transition-[background-color,scale] hover:bg-foreground/[0.025]", kind === "place" && "flex-col")}>
      <span aria-hidden="true" className={cn("grid shrink-0 place-items-center bg-foreground/[0.05] text-muted-foreground/60", kind === "place" ? "h-[128px] border-b" : "aspect-square h-full border-r")}>{icon}</span>
      <span className="flex min-w-0 flex-1 flex-col justify-center gap-0.5 py-2 pr-10 pl-3.5">
        <span className="truncate text-[13px] leading-snug font-medium">{host}</span>
        <span className="line-clamp-2 text-[12px] leading-snug break-all text-muted-foreground">{url}</span>
      </span>
    </a>
    <CopyLink url={url} />
  </div>;
}

function PageCard({ preview, className }: { preview: Extract<WebLinkPreview, { kind: "page" }>; className: string }) {
  const site = preview.site ?? sourceHost(preview.url);
  return <div className={cn(CARD, className, "group/card flex")}>
    <a href={preview.url} {...LINK_PROPS} data-press="card" aria-label={i18n.t("chat:linkCard.open", { title: preview.title, site })}
      className="flex min-w-0 flex-1 text-inherit no-underline transition-[background-color,scale] hover:bg-foreground/[0.025]">
      <CardImage src={preview.image} className="aspect-square h-full border-r"><Globe className="size-6" strokeWidth={1.5} /></CardImage>
      <span className="flex min-w-0 flex-1 flex-col justify-center gap-0.5 py-2 pr-10 pl-3.5">
        <span className="line-clamp-2 text-[13px] leading-[1.35] font-medium">{preview.title}</span>
        {preview.description && <span className="truncate text-[12px] leading-snug text-muted-foreground">{preview.description}</span>}
        <span className="truncate text-[11px] leading-snug text-muted-foreground/80">{site}</span>
      </span>
    </a>
    <CopyLink url={preview.url} />
  </div>;
}

/**
 * The card's own link, copied: its text may leave the link out (remarkHideLinks), so the card
 * offers it. Shown on hover and on keyboard focus, always on a touch screen; a right click on
 * the card is the browser's own (the card is a real link).
 */
function CopyLink({ url, className }: { url: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return null;
  const label = copied ? i18n.t("chat:linkCard.copied") : i18n.t("chat:linkCard.copy");
  return <>
    <button type="button" data-press="icon" data-copy-link="" aria-label={label} title={label}
      onClick={() => { navigator.clipboard.writeText(url).then(() => setCopied(true), () => {}); }}
      className={cn("absolute top-2 right-2 z-[1] grid size-7 place-items-center rounded-md bg-card/90 text-muted-foreground opacity-0 shadow-[0_0_0_1px_var(--border)] transition-[opacity,color,scale] hover:text-foreground focus-visible:opacity-100 group-hover/card:opacity-100 group-focus-within/card:opacity-100 [@media(hover:none)]:opacity-100",
        copied && "opacity-100", className)}>
      <IconSwap swap={copied ? "copied" : "copy"}>{copied ? <Check className="size-3.5" strokeWidth={2} /> : <Link2 className="size-3.5" strokeWidth={1.75} />}</IconSwap>
    </button>
    <span aria-live="polite" className="sr-only">{copied ? i18n.t("chat:linkCard.copied") : ""}</span>
  </>;
}

function MusicCard({ preview, className }: { preview: Extract<WebLinkPreview, { kind: "music" }>; className: string }) {
  const site = i18n.t("chat:linkCard.appleMusic");
  const meta = preview.type === "song" ? [preview.artist, preview.album].filter(Boolean).join(" · ")
    : preview.type === "album" ? [preview.artist, preview.year ? i18n.t("chat:linkCard.albumMeta", { year: String(preview.year) }) : i18n.t("chat:linkCard.album"),
      preview.trackCount ? i18n.t("chat:linkCard.songs", { count: preview.trackCount }) : undefined].filter(Boolean).join(" · ")
      : [i18n.t("chat:linkCard.playlist"), preview.artist].filter(Boolean).join(" · ");
  return <div className={cn(CARD, className, "group/card flex")}>
    <a href={preview.url} {...LINK_PROPS} data-press="card" aria-label={i18n.t("chat:linkCard.open", { title: preview.title, site })}
      className="flex min-w-0 flex-1 text-inherit no-underline transition-[background-color,scale] hover:bg-foreground/[0.025]">
      <CardImage src={preview.image} className="aspect-square h-full border-r"><Music2 className="size-6" strokeWidth={1.5} /></CardImage>
      <span className={cn("flex min-w-0 flex-1 flex-col justify-center gap-0.5 py-2 pl-3.5", preview.audio ? "pr-14" : "pr-3.5")}>
        <span className="truncate text-[13.5px] leading-snug font-medium">{preview.title}</span>
        {meta && <span className="truncate text-[12px] leading-snug text-muted-foreground">{meta}</span>}
        <span className="truncate text-[11px] leading-snug text-muted-foreground/80">{site}</span>
      </span>
    </a>
    {preview.audio && <PreviewButton src={preview.audio} title={preview.title} />}
    <CopyLink url={preview.url} className={preview.audio ? "top-1.5 right-1.5" : undefined} />
  </div>;
}

// ---- one sound at a time ----------------------------------------------------------------------

let player: HTMLAudioElement | undefined;
let playing: string | undefined;
const playerListeners = new Set<() => void>();
const tell = () => { for (const fn of playerListeners) fn(); };
function toggle(src: string): void {
  if (!player) {
    player = new Audio();
    player.preload = "none";
    for (const event of ["play", "pause", "ended", "timeupdate", "error"]) player.addEventListener(event, tell);
    player.addEventListener("ended", () => { playing = undefined; tell(); });
    player.addEventListener("error", () => { playing = undefined; tell(); });
  }
  if (playing === src && !player.paused) { player.pause(); return; }
  if (playing !== src) { player.src = src; playing = src; }
  void player.play().catch(() => { playing = undefined; tell(); });
  tell();
}
function usePlayer(src: string): { on: boolean; progress: number } {
  const read = () => playing === src && player ? `${player.paused ? 0 : 1}:${Math.floor(player.currentTime * 4)}:${Math.round(player.duration || 30)}` : "";
  const snapshot = useSyncExternalStore((fn) => { playerListeners.add(fn); return () => { playerListeners.delete(fn); }; }, read, () => "");
  if (!snapshot || !player) return { on: false, progress: 0 };
  const duration = player.duration || 30;
  return { on: !player.paused, progress: Math.min(1, player.currentTime / duration) };
}

function PreviewButton({ src, title }: { src: string; title: string }) {
  const { on, progress } = usePlayer(src);
  const ring = 2 * Math.PI * 17;
  useEffect(() => () => { if (playing === src) player?.pause(); }, [src]);
  return <button type="button" data-press="icon" onClick={() => toggle(src)}
    aria-label={on ? i18n.t("chat:linkCard.pause", { title }) : i18n.t("chat:linkCard.play", { title })} title={on ? i18n.t("chat:linkCard.pause", { title }) : i18n.t("chat:linkCard.play", { title })}
    className="absolute top-1/2 right-3 grid size-10 -translate-y-1/2 place-items-center rounded-full text-foreground transition-[background-color,scale] hover:bg-foreground/[0.06]">
    <svg aria-hidden="true" viewBox="0 0 40 40" className="absolute inset-0 size-10 -rotate-90">
      <circle cx="20" cy="20" r="17" fill="none" stroke="currentColor" strokeOpacity="0.14" strokeWidth="2" />
      {progress > 0 && <circle cx="20" cy="20" r="17" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeDasharray={ring} strokeDashoffset={ring * (1 - progress)} />}
    </svg>
    {on ? <Pause className="size-4" fill="currentColor" strokeWidth={0} /> : <Play className="ml-0.5 size-4" fill="currentColor" strokeWidth={0} />}
  </button>;
}

// ---- places -----------------------------------------------------------------------------------

function PlaceCard({ preview, className }: { preview: Extract<WebLinkPreview, { kind: "place" }>; className: string }) {
  const site = preview.provider === "apple" ? i18n.t("chat:linkCard.appleMaps") : i18n.t("chat:linkCard.googleMaps");
  const name = preview.name ?? preview.address ?? i18n.t("chat:linkCard.unnamedPlace");
  const address = preview.name ? preview.address : undefined;
  const point = preview.lat !== undefined && preview.lng !== undefined ? { lat: preview.lat, lng: preview.lng } : undefined;
  return <div className={cn(CARD, className, "group/card flex flex-col")}>
    <a href={preview.url} {...LINK_PROPS} data-press="card" aria-label={i18n.t("chat:linkCard.open", { title: name, site })}
      className="flex min-h-0 flex-1 flex-col text-inherit no-underline transition-[background-color,scale] hover:bg-foreground/[0.025]">
      <span aria-hidden="true" className="relative block h-[128px] shrink-0 overflow-hidden border-b bg-foreground/[0.05]">
        {point ? <><Tiles lat={point.lat} lng={point.lng} /><Pin /></>
          : <span aria-hidden="true" className="absolute inset-0 grid place-items-center text-muted-foreground/60"><MapPin className="size-6" strokeWidth={1.5} /></span>}
      </span>
      <span className="flex min-w-0 flex-1 flex-col justify-center gap-0.5 px-3.5">
        <span className="truncate text-[13.5px] leading-snug font-medium">{name}</span>
        <span className="truncate text-[12px] leading-snug text-muted-foreground">{[address, site].filter(Boolean).join(" · ")}</span>
      </span>
    </a>
    {/* OpenStreetMap's licence: the credit is on the map, and links to it. */}
    {point && <a href="https://www.openstreetmap.org/copyright" {...LINK_PROPS}
      className="absolute top-[108px] right-1 rounded-[4px] bg-card/80 px-1 text-[10.5px] leading-[15px] text-muted-foreground no-underline hover:text-foreground">{i18n.t("chat:linkCard.osm")}</a>}
    <CopyLink url={preview.url} />
  </div>;
}

const ZOOM = 15;
const TILE = 256;
/** The tiles under a 448 × 128 view centred on the point (wider than any card, so a phone's narrower card is still full). */
function Tiles({ lat, lng }: { lat: number; lng: number }) {
  const scale = TILE * 2 ** ZOOM;
  const x = ((lng + 180) / 360) * scale;
  const sin = Math.sin((lat * Math.PI) / 180);
  const y = (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * scale;
  const tiles: Array<{ tx: number; ty: number; dx: number; dy: number }> = [];
  for (let tx = Math.floor((x - 224) / TILE); tx <= Math.floor((x + 224) / TILE); tx++) {
    for (let ty = Math.floor((y - 64) / TILE); ty <= Math.floor((y + 64) / TILE); ty++) {
      if (ty < 0 || ty >= 2 ** ZOOM) continue;
      tiles.push({ tx, ty, dx: tx * TILE - x, dy: ty * TILE - y });
    }
  }
  return <span aria-hidden="true" className="link-map absolute inset-0 block">
    {tiles.map(({ tx, ty, dx, dy }) => <TileImage key={`${tx}/${ty}`} src={`/api/v1/link-tiles/${ZOOM}/${((tx % 2 ** ZOOM) + 2 ** ZOOM) % 2 ** ZOOM}/${ty}`} dx={dx} dy={dy} />)}
  </span>;
}

function TileImage({ src, dx, dy }: { src: string; dx: number; dy: number }) {
  // React sets these through the CSSOM, which the page's CSP allows (it refuses style attributes in markup).
  return <img src={src} alt="" width={TILE} height={TILE} loading="lazy" decoding="async" draggable={false} style={{ left: `calc(50% + ${dx}px)`, top: `calc(50% + ${dy}px)` }} className="absolute block max-w-none" />;
}

function Pin() {
  return <span aria-hidden="true" className="absolute top-1/2 left-1/2 block size-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-[2.5px] border-card bg-primary shadow-[0_1px_4px_rgb(0_0_0/0.3)]" />;
}
