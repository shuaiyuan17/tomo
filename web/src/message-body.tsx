import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, m, useIsPresent, useMotionValue, type MotionValue } from "motion/react";
import { ChevronLeft, ChevronRight, Download, FileIcon, ImageIcon, X } from "lucide-react";
import { Text } from "./markdown.js";
import { LinkCards, useHiddenLinks } from "./link-cards.js";
import { AskCard } from "./ask.js";
import { PREVIEW_LIMIT, previewKind, previewText, splitMessage, type SentFile } from "./attachments.js";
import { formatSize } from "./uploads.js";
import { dragDismisses, placeDrag, releaseDrag, useDragDismiss } from "./drag-dismiss.js";
import { focusOrigin } from "./input-modality.js";
import { trapTab } from "./layers.js";
import { entrance, FADE, MOTION_MS, pointerVelocity, SPRING, useMountedFor } from "./motion.js";
import { quoteWords } from "./quote-words.js";
import type { ReplyContext } from "./reply.js";
import type { SentPicture } from "./sent-pictures.js";
import { splitThinking } from "./thinking.js";
import { Thinking } from "./tool-calls.js";
import { SelectionArea, type SelectionAction } from "./selection-area.js";
import { cn } from "@/lib/utils";
import { i18n, useTranslation } from "./i18n/index.js";
import { framesPdf, openPdfFrameTab, pdfFrameSrc } from "./pdf-frame.js";
import { isVideoName, VideoPlayer, wasPlaying } from "./video-player.js";
import { SHELF_FRAME_SANDBOX } from "./shelf/shared.js";

type SentPictures = ReadonlyArray<SentPicture | undefined>;

/** `thinking` (Tomo's replies only): see splitThinking. Memoized: the chat re-renders on every keystroke and SSE event. */
export const MessageBody = memo(function MessageBody({ body, reply, sessionId, onQuote, sent, thinking }:
  { body: string; reply?: ReplyContext; sessionId: string; onQuote?: () => void; /** Its pictures as this tab sent them (sent-pictures.ts). */ sent?: SentPictures; thinking?: "block" | "joined" }) {
  // Memoized: subscribe, so a language switch re-renders the body.
  useTranslation();
  const [viewing, setViewing] = useState<string>();
  const segments = thinking ? splitThinking(body, thinking) : [{ kind: "reply" as const, text: body }];
  // Every picture of the message, in order: the viewer pages through them.
  const pictures = useMemo(() => messagePictures(segments, sessionId), [body, thinking, sessionId]); // eslint-disable-line react-hooks/exhaustive-deps
  return <>
    {reply && <ReplyQuote reply={reply} onClick={onQuote} />}
    {segments.map((segment, at) => segment.kind === "thinking"
      ? <Thinking key={`t${at}`} text={segment.text} className="my-1" />
      : <ReplyParts key={`r${at}`} body={segment.text} sessionId={sessionId} onView={setViewing} sent={sent} />)}
    <Lightbox src={viewing} pictures={pictures} onShow={setViewing} onClose={() => setViewing(undefined)} />
  </>;
});

function ReplyParts({ body, sessionId, onView, sent }: { body: string; sessionId: string; onView: (src: string) => void; sent?: SentPictures }) {
  const setViewing = onView;
  const hide = useHiddenLinks(body);
  return <>
    {splitMessage(body).map((part, index) => {
      if (part.kind === "text") return <Text key={index} breaks hide={hide}>{part.text}</Text>;
      if (part.kind === "sent") return <div key={index} className="my-1.5 flex flex-wrap gap-2">
        {part.ids.map((id, i) => id ? <Thumbnail key={`${id}:${i}`} src={sentUrl(sessionId, id)} sticker={false} onOpen={() => setViewing(sentUrl(sessionId, id))} />
          : <Placeholder key={`gone${i}`} label={i18n.t("chat:image.gone")} />)}
      </div>;
      if (part.kind === "shelf" || part.kind === "todo") return <div key={index}><AskCard ask={part} /></div>;
      if (part.kind === "sentFiles") return <div key={index} className="my-1.5 flex flex-wrap items-start gap-2">
        {part.files.map((file, i) => <SentFileCard key={`${file.id}:${i}`} file={file} sessionId={sessionId} />)}</div>;
      if (part.kind === "images") return <div key={index} className="my-1.5 flex flex-wrap gap-2">
        {part.paths.map((path, i) => <Thumbnail key={path} src={mediaUrl(sessionId, path)} sent={part.paths.length === sent?.length ? sent[i] : undefined} sticker={part.sticker} onOpen={() => setViewing(mediaUrl(sessionId, path))} />)}
        {Array.from({ length: part.missing }, (_, i) => <Placeholder key={`m${i}`} />)}
        {part.more > 0 && <span className="inline-flex h-16 items-center rounded-lg bg-block px-3 text-meta text-muted-foreground">{i18n.t("chat:trace.more", { count: part.more })}</span>}
      </div>;
      if (part.files) return <div key={index} className="my-1.5 flex flex-wrap items-start gap-2">
        {part.files.map((file, i) => <OwnFileCard key={`${file.name}:${i}`} file={file} sessionId={sessionId} />)}</div>;
      return <span key={index} className="my-1 mr-1.5 inline-flex items-center gap-1.5 rounded-md bg-block px-2 py-1 text-meta text-muted-foreground">
        <FileIcon className="size-3.5" aria-hidden="true" />{part.names.length ? part.names.join(", ") : part.label}</span>;
    })}
    <LinkCards text={body} />
  </>;
}

/**
 * A file in a message (not an image): icon, name, size, never the path.
 * With `url` (the session's route for it) the card opens it (useFileOpener);
 * Download is always there.
 */
/** `title`: what to call it, shown above its name (the name still names the download). `expired`: the server no longer has it; give no `url`. */
export function FileCard({ name, title, size, url, pdfUrl, expired = false, className }: { className?: string; expired?: boolean; name: string; title?: string | undefined; size?: string; url?: string; /** The session's PDF route for it, to frame a PDF. */ pdfUrl?: string }) {
  const file = useFileOpener(name, url, undefined, pdfUrl);
  const shown = title ?? name;
  const label = expired ? i18n.t("chat:file.expiredLabel", { name: shown }) : size ? i18n.t("chat:file.labelSize", { name: shown, size }) : i18n.t("chat:file.label", { name: shown });
  const icon = <FileIcon className="size-5 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />;
  // The name gives way when they do not fit, never the size.
  const last = expired ? i18n.t("chat:file.expired") : size;
  const caption = <span className="flex min-w-0 flex-1 flex-col *:leading-tight">
    <span className={cn("truncate font-sans text-ui", expired ? "text-muted-foreground" : "text-foreground")}>{shown}</span>
    {file.failed ? <span className="font-sans text-micro text-destructive">{i18n.t("chat:file.failed")}</span>
      : (title || last) && <span className="flex min-w-0 font-sans text-micro text-muted-foreground tabular-nums">
        {title && <span className="truncate">{name}</span>}{last && <span className="shrink-0 whitespace-pre">{title ? ` · ${last}` : last}</span>}</span>}</span>;
  if (!url) return <span role="group" aria-label={label} data-file-card=""
    className={cn("inline-flex min-w-0 max-w-[min(280px,100%)] items-center gap-2.5 rounded-lg bg-block px-3 py-2", className)}>{icon}{caption}</span>;
  const { kind } = file;
  const iconButton = "grid size-8 shrink-0 place-items-center rounded-lg text-muted-foreground transition-[color,background-color,scale] hover:bg-hover hover:text-foreground";
  // The press settles the open button, not the card: the card holds the (fixed) preview, which a scaled ancestor would trap.
  return <span role="group" aria-label={label} data-file-card="" data-openable=""
    className={cn("inline-flex min-w-0 max-w-[min(320px,100%)] items-center gap-1 rounded-lg bg-block py-1 pr-1.5 pl-1", className)}>
    <button type="button" onClick={() => void file.open()} aria-label={kind ? i18n.t("chat:file.preview", { name }) : i18n.t("chat:file.download", { name })}
      title={kind ? i18n.t("chat:file.previewTitle") : i18n.t("chat:file.download", { name })}
      data-press="card" className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 py-1 text-left transition-[background-color,scale] hover:bg-hover">{icon}{caption}</button>
    <button type="button" data-press="icon" onClick={() => void file.download()} aria-label={i18n.t("chat:file.download", { name })} title={i18n.t("chat:file.download", { name })}
      className={iconButton}><Download className="size-4" strokeWidth={1.75} /></button>
    {file.overlay}
  </span>;
}

/**
 * Opening a file the server holds (a chat attachment, a Shelf item) by its
 * route: Markdown and other text in an overlay like the Lightbox, a PDF in
 * the browser's own viewer, anything else as a download. The
 * bytes are read with fetch (same origin, the session's cookie and the API
 * header), never by navigating to the route: they stay opaque to the page
 * until the owner asks, and are handed over as a blob. `overlay` is the
 * preview; render it where the opener lives.
 *
 * A PDF with `pdfUrl` (a PDF route, as the Shelf's pane frames one) shows in
 * that overlay, in an iframe of the route, once the route says it is a PDF;
 * a file named .pdf that is not one says there is no preview. Without
 * `pdfUrl`, or where a PDF is not framed (framesPdf: a touch screen, or the
 * browser's viewer off), it opens in a new tab from a `blob:` URL of the
 * bytes, as the Shelf's pane does there.
 *
 * A video with `videoUrl` (a route that serves it in ranges) plays in that
 * overlay in the browser's own player; one the browser cannot show says
 * there is no preview, beside Download. Without `videoUrl` it is downloaded.
 *
 * `selection`: what a passage selected in the text offers (the Shelf).
 *
 * `pageUrl`: a Shelf `.html` page runs in the overlay in the Shelf's sandboxed iframe.
 */
export function useFileOpener(name: string, url: string | undefined, onPreviewClosed?: () => void, pdfUrl?: string, videoUrl?: string, pageUrl?: string, selection?: SelectionAction) {
  const [preview, setPreview] = useState<FilePreviewState | null>(null);
  const [failed, setFailed] = useState(false);
  // Which opening a read belongs to: one that answers after its preview was closed does not open it again.
  const opening = useRef(0);
  const read = async () => {
    if (!url) throw new Error("no url");
    const response = await fetch(url, { credentials: "same-origin", headers: { "x-tomo-request": "1" } });
    if (!response.ok) throw new Error(String(response.status));
    return response.blob();
  };
  const download = async (blob?: Blob) => {
    try {
      saveBlob(blob ?? await read(), name);
      setFailed(false);
    } catch { setFailed(true); }
  };
  // A PDF in a new tab, pointed at a blob: of the bytes once read (the browser's viewer on its own).
  // Opened within the click so a pop-up blocker does not swallow it; no tab (blocked): downloaded instead.
  const openPdfBlob = async () => {
    const tab = window.open("", "_blank");
    if (!tab) { await download(); return; }
    try {
      const href = URL.createObjectURL(new Blob([await read()], { type: "application/pdf" }));
      tab.opener = null; tab.location.href = href;
      setTimeout(() => URL.revokeObjectURL(href), 10 * 60_000);
      setFailed(false);
    } catch { tab.close(); setFailed(true); }
  };
  /**
   * The Shelf's pane opens a framed PDF in its own tab, framing the PDF route
   * as the inline preview does (openPdfFrameTab); a blob: would open blank
   * (object-src 'none'). Where a PDF is not framed, or a pop-up blocker took
   * the tab, it falls back to the blob tab (or a download).
   */
  const openPdfTab = async () => {
    if (pdfUrl && framesPdf() && openPdfFrameTab(pdfUrl, name)) { setFailed(false); return; }
    await openPdfBlob();
  };
  const kind = pageUrl && /\.html?$/i.test(name) ? "page" : previewKind(name) ?? (videoUrl && isVideoName(name) ? "video" : undefined);
  const open = async () => {
    if (!kind) { await download(); return; }
    if (kind === "video" && videoUrl) { opening.current++; setPreview({ kind, video: videoUrl }); return; }
    if (kind === "page" && pageUrl) { opening.current++; setPreview({ kind, page: pageUrl }); return; }
    if (kind === "pdf" && pdfUrl && framesPdf()) {
      const mine = ++opening.current;
      setPreview({ kind });
      let next: FilePreviewState;
      try {
        // The route answers a fetch with whether there is a PDF to frame (204 or 404), never the bytes.
        const response = await fetch(pdfUrl, { credentials: "same-origin", headers: { "x-tomo-request": "1" } });
        next = response.status === 204 ? { kind, frame: pdfFrameSrc(pdfUrl) } : response.status === 404 ? { kind, noPreview: true } : { kind, failed: true };
      } catch { next = { kind, failed: true }; }
      if (opening.current === mine) setPreview(next);
      return;
    }
    if (kind === "pdf") { await openPdfBlob(); return; }
    const mine = ++opening.current;
    setPreview({ kind });
    let next: FilePreviewState;
    try {
      const blob = await read();
      next = { kind, blob, ...previewText(new Uint8Array(await blob.arrayBuffer())) };
    } catch { next = { kind, failed: true }; }
    if (opening.current === mine) setPreview(next);
  };
  const closePreview = () => { opening.current++; setPreview(null); onPreviewClosed?.(); };
  // A video the player gave up on: only if it is still the one open.
  const videoFailed = () => setPreview((shown) => shown?.kind === "video" ? { kind: "video", noPreview: true } : shown);
  const overlay = <FilePreview name={name} preview={preview} onClose={closePreview} onDownload={(blob) => void download(blob)} onVideoFailed={videoFailed} selection={selection && { ...selection, act: (text) => { closePreview(); selection.act(text); } }} />;
  /** Closes the preview without telling `onPreviewClosed` (the address already moved on). */
  const dismiss = () => { opening.current++; setPreview(null); };
  return { kind, failed, setFailed, open, openPdfTab, download, overlay, read, dismiss };
}

/** Hands a blob to the browser as a download named `name`. */
export function saveBlob(blob: Blob, name: string): void {
  const href = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = href; link.download = name; link.rel = "noopener";
  document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(href), 60_000);
}

/** A file the agent sent, by its outgoing-store id. */
export function SentFileCard({ file, sessionId }: { file: SentFile; sessionId: string }) {
  return <MessageFile name={file.name} size={formatSize(file.size)} url={sentUrl(sessionId, file.id)} pdfUrl={sentPdfUrl(sessionId, file.id)} videoUrl={`/api/v1/sessions/${sessionId}/video?sent=${file.id}`} />;
}

/** A file a person sent, by where it was saved; without a path (it was not kept) a card that does not open. `sending`: on its way, a video holds the place it will have. */
export function OwnFileCard({ file: { name, size, path }, sessionId, className, sending = false }: { file: { name: string; size?: string; path?: string }; sessionId: string; className?: string; sending?: boolean }) {
  if (sending && isVideoName(name)) return <MessageVideo name={name} size={size} />;
  if (!path) return <FileCard name={name} size={size} className={className} />;
  return <MessageFile name={name} size={size} className={className} url={fileUrl(sessionId, path)} pdfUrl={filePdfUrl(sessionId, path)} videoUrl={`/api/v1/sessions/${sessionId}/video?path=${encodeURIComponent(path)}`} />;
}

type MessageFileProps = { name: string; size?: string; url: string; pdfUrl: string; /** The session's route that serves it in ranges, for a video. */ videoUrl: string; className?: string };

/** A file in a message: a video in its player, anything else (and a video the browser cannot show) as its card. */
function MessageFile({ videoUrl, ...file }: MessageFileProps) {
  const [unplayable, setUnplayable] = useState(false);
  if (!isVideoName(file.name) || unplayable) return <FileCard {...file} />;
  return <MessageVideo name={file.name} size={file.size} url={file.url} videoUrl={videoUrl} onFailed={() => setUnplayable(true)} />;
}

/**
 * A video played where it stands. Its box has one size whatever the video's
 * is, which is only known once it is read: nothing in the chat moves as it
 * loads. It is read only once it is near the view, and then only its start.
 * `#t`: Safari on a phone draws no first frame without a time to show.
 */
function MessageVideo({ name, size, url, videoUrl, onFailed }: { name: string; size?: string } & ({ url: string; videoUrl: string; onFailed: () => void } | { url?: undefined; videoUrl?: undefined; onFailed?: undefined })) {
  const box = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(() => !!videoUrl && wasPlaying(videoUrl));
  const file = useFileOpener(name, url);
  useEffect(() => {
    if (near || !box.current) return;
    const seen = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) setNear(true); }, { rootMargin: "200px" });
    seen.observe(box.current);
    return () => seen.disconnect();
  }, [near]);
  const download = i18n.t("chat:file.download", { name });
  return <div role="group" aria-label={size ? i18n.t("chat:file.labelSize", { name, size }) : i18n.t("chat:file.label", { name })} data-message-video="" className="w-[420px] max-w-full min-w-0">
    <div ref={box} className="aspect-video w-full overflow-hidden rounded-xl bg-black">
      {near && videoUrl && <VideoPlayer src={`${videoUrl}#t=0.001`} title={name} onFailed={onFailed} playsOnAs={videoUrl} className="size-full" />}</div>
    <div className="flex h-8 items-center gap-2 pl-1 font-sans text-meta text-muted-foreground">
      <span className="min-w-0 truncate">{name}</span>
      {file.failed ? <span className="shrink-0 text-destructive">{i18n.t("chat:file.failed")}</span> : size && <span className="shrink-0 tabular-nums">{size}</span>}
      {url && <button type="button" data-press="icon" onClick={() => void file.download()} aria-label={download} title={download}
        className="ml-auto grid size-8 shrink-0 place-items-center rounded-lg transition-[color,background-color,scale] hover:bg-hover hover:text-foreground"><Download className="size-4" strokeWidth={1.75} /></button>}</div>
  </div>;
}

interface FilePreviewState {
  kind: "markdown" | "text" | "pdf" | "video" | "page"; blob?: Blob; text?: string; truncated?: boolean; failed?: boolean;
  /** A PDF: the PDF route's address for the frame, once it said there is one; `noPreview` when it is not a PDF (or a video the browser cannot show). */
  frame?: string; noPreview?: boolean;
  /** A video: the route it plays from. */
  video?: string;
  page?: string;
}

/**
 * What gets focus back from an overlay: `from`, or the control drawn in its place since (`data-opens`: a
 * reply is drawn anew once it is written); the conversation, when neither is there any more.
 */
function focusBack(from: HTMLElement | null): () => void {
  const opens = from?.dataset.opens;
  const alike = () => opens === undefined ? [] : [...document.querySelectorAll<HTMLElement>("[data-opens]")].filter((el) => el.dataset.opens === opens);
  const at = from ? alike().indexOf(from) : -1;
  return () => { if (from) (from.isConnected ? from : alike()[at] ?? document.getElementById("conversation"))?.focus(); };
}

/**
 * An overlay's keyboard contract: focus moves to its close button, Tab stays
 * inside, Escape closes, and closing hands focus back to what had it.
 */
function useOverlayFocus(open: boolean, mounted: boolean, onClose: () => void) {
  const dialog = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    const giveBack = focusBack(focusOrigin());
    const onKey = (e: KeyboardEvent) => {
      // Pressed in another overlay, opened from this one or this from it: its keys are its own.
      const pressedIn = e.target instanceof Element ? e.target.closest("[data-file-preview], [data-lightbox]") : null;
      if (pressedIn && dialog.current && pressedIn !== dialog.current) return;
      if (e.key === "Escape") { e.preventDefault(); onCloseRef.current(); return; }
      if (e.key === "Tab" && dialog.current) trapTab(dialog.current, e);
    };
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("keydown", onKey); giveBack(); };
  }, [open]);
  // After the effect above has noted what had focus. The overlay mounts a render after `open` (useMountedFor).
  useEffect(() => { if (open && mounted) close.current?.focus(); }, [open, mounted]);
  return { dialog, close };
}

/** What a preview shows of its file: why not, the player, the page or PDF in its frame, that it is loading, or the text. */
function previewBody(shown: FilePreviewState | null, pdf: boolean, name: string, onVideoFailed: () => void): ReactNode {
  if (shown?.failed) return <p className="m-0 p-4 text-ui text-destructive">{i18n.t("chat:file.failed")}</p>;
  if (shown?.noPreview) return <p className="m-0 p-4 text-ui text-muted-foreground" data-preview-none="">{i18n.t("chat:file.noPreview")}</p>;
  if (shown?.video) return <div className="grid size-full place-items-center bg-black"><VideoPlayer src={shown.video} title={name} onFailed={onVideoFailed} data-preview-video=""
    className="max-h-[calc(88vh-3rem)] max-w-full" /></div>;
  // A page brings its own colours: white behind it, as a browser tab would be.
  if (shown?.page) return <iframe src={shown.page} title={name} sandbox={SHELF_FRAME_SANDBOX} referrerPolicy="no-referrer" data-preview-page="" className="block size-full border-0 bg-white" />;
  if (pdf && shown?.frame) return <iframe src={shown.frame} title={name} referrerPolicy="no-referrer" data-preview-pdf="" className="block size-full border-0 bg-muted/30" />;
  if (pdf || shown?.text === undefined) return <p className="m-0 p-4 text-ui text-muted-foreground">{i18n.t("chat:file.loading")}</p>;
  if (shown.kind === "markdown") return <div className="markdown px-6 py-5 max-phone:px-4" data-preview-markdown=""><Text>{shown.text}</Text></div>;
  return <pre className="!m-0 !rounded-none !bg-transparent !p-4 font-mono !text-meta !leading-relaxed break-words whitespace-pre-wrap text-foreground" data-preview-text="">{shown.text}</pre>;
}

/**
 * A text file read in place, in an overlay like the Lightbox: Markdown
 * rendered as chat messages are (no raw HTML, no remote images, safe links
 * only), anything else as plain monospaced text. A file past PREVIEW_LIMIT
 * shows its beginning and says so. A PDF fills a taller box with the
 * browser's own viewer, in an iframe of its PDF route (no sandbox attribute:
 * no browser shows a PDF in a sandboxed frame; the response's CSP sandboxes
 * it where the viewer allows, src/web/api/shelf.ts shelfPdfCsp).
 */
function FilePreview({ name, preview, onClose, onDownload, onVideoFailed, selection }:
  { name: string; preview: FilePreviewState | null; onClose: () => void; onDownload: (blob?: Blob) => void; onVideoFailed: () => void; selection?: SelectionAction }) {
  const open = preview !== null;
  const motion = useMountedFor(open, 180);
  const last = useRef<FilePreviewState | null>(null);
  if (preview) last.current = preview;
  const { dialog, close } = useOverlayFocus(open, motion.mounted, onClose);
  // Its header drags down to close it, as the picture viewer does.
  const panel = useRef<HTMLDivElement>(null);
  const drag = useDragDismiss(onClose, panel, dialog);
  useEffect(() => { if (open) placeDrag(panel.current, dialog.current, 0); }, [open, dialog]);
  if (!motion.mounted) return null;
  const shown = preview ?? last.current;
  const pdf = shown?.kind === "pdf";
  const tall = pdf || !!shown?.page;
  const body = previewBody(shown, pdf, name, onVideoFailed);
  const iconButton = "grid size-8 place-items-center rounded-lg text-muted-foreground transition-[color,background-color,scale] hover:bg-hover hover:text-foreground";
  // On <body>: a card can sit in a panel whose own transform would hold a fixed overlay inside it (the Tasks rail).
  return createPortal(<div ref={dialog} role="dialog" aria-modal="true" aria-label={i18n.t("chat:file.preview", { name })} onClick={onClose} data-file-preview=""
    data-state={motion.shown ? "open" : "closed"}
    className="group/dialog fixed inset-0 z-50 flex items-center justify-center overscroll-contain select-text bg-black/60 p-4 transition-opacity duration-(--motion-enter) data-[state=closed]:pointer-events-none data-[state=closed]:opacity-0 sm:p-8">
    <div ref={panel} onClick={(e) => e.stopPropagation()} data-preview-panel=""
      className={cn("flex max-h-[88vh] w-full max-w-[860px] flex-col overflow-hidden rounded-xl border bg-background shadow-2xl transition-[opacity,scale] duration-(--motion-enter) group-data-[state=closed]/dialog:scale-95 group-data-[state=closed]/dialog:opacity-0",
        tall && "h-[88vh] max-w-[1100px]")}>
      <div {...drag} data-preview-header="" className="flex shrink-0 touch-none items-center gap-2 border-b py-2 pr-2 pl-4">
        <FileIcon className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-ui font-medium">{name}</span>
        <button ref={close} type="button" data-press="icon" aria-label={i18n.t("chat:file.closePreview")} onClick={onClose} className={cn(iconButton, "order-last")}><X className="size-4" /></button>
        <button type="button" data-press="icon" aria-label={i18n.t("chat:file.download", { name })} title={i18n.t("chat:file.download", { name })} onClick={() => onDownload(shown?.blob)}
          className={iconButton}><Download className="size-4" strokeWidth={1.75} /></button></div>
      {shown?.truncated && <p className="m-0 shrink-0 border-b bg-muted/40 px-4 py-1.5 text-meta text-muted-foreground" data-preview-truncated="">
        {i18n.t("chat:file.truncated", { shown: formatSize(PREVIEW_LIMIT), size: formatSize(shown.blob?.size ?? 0) })}</p>}
      {selection && shown?.text !== undefined ? <SelectionArea {...selection} className="min-h-24" scroller="overflow-auto">{body}</SelectionArea> : <div className={cn("min-h-24 flex-1", (pdf && shown.frame) || shown?.video || shown?.page ? "overflow-hidden" : "overflow-auto")}>{body}</div>}
    </div>
  </div>, document.body);
}

const sentUrl = (sessionId: string, id: string) => `/api/v1/sessions/${sessionId}/outgoing/${id}`;
const fileUrl = (sessionId: string, path: string) => `/api/v1/sessions/${sessionId}/file?path=${encodeURIComponent(path)}`;
/** A chat's PDF route (src/web/api/files.ts): the frame's address for one the agent sent (`sent`) or the owner sent (`path`). */
const sentPdfUrl = (sessionId: string, id: string) => `/api/v1/sessions/${sessionId}/pdf?sent=${id}`;
const filePdfUrl = (sessionId: string, path: string) => `/api/v1/sessions/${sessionId}/pdf?path=${encodeURIComponent(path)}`;
export const mediaUrl = (sessionId: string, path: string) => `/api/v1/sessions/${sessionId}/media?path=${encodeURIComponent(path)}`;

/**
 * `look`: `framed` in Tomo's replies; `bare`, the picture's own shape with nothing round it; `tile`, a square
 * as wide as its cell. `local`: this tab's own copy, there at once.
 */
export function Thumbnail({ src, sticker, sent, local = false, look = "framed", className: extra, onOpen }: {
  src: string; sticker: boolean; /** The size it shows at, and for one sent from here the local copy to show until this one is in. */ sent?: SentPicture;
  local?: boolean; look?: "framed" | "bare" | "tile"; className?: string; onOpen?: () => void;
}) {
  const [failed, setFailed] = useState(false);
  // Until the picture arrives the button holds a box of its own (not a zero-size sliver that jumps
  // open), and the picture fades in over it instead of popping in line by line.
  const [loaded, setLoaded] = useState(local);
  const seen = useCallback((img: HTMLImageElement | null) => { if (img?.complete && img.naturalWidth > 0) setLoaded(true); }, []);
  const [preview] = useState(local ? undefined : sent?.preview);
  const tile = look === "tile", framed = look === "framed";
  if (failed) return <Placeholder className={framed ? undefined : cn("rounded-[18px]", extra, tile && "aspect-square h-auto w-full")} />;
  const fit = tile ? "object-cover" : "object-contain";
  const className = cn("w-fit max-w-[min(280px,100%)] overflow-hidden rounded-xl border bg-muted/40 p-0",
    !framed && cn("rounded-[18px] border-0", (loaded || preview) && "bg-transparent"), tile && "aspect-square w-full max-w-full",
    sticker && "max-w-[140px]", !framed && "picture-edge", preview && "relative", !tile && !loaded && !sent?.width && (sticker ? "min-h-20 min-w-20" : "min-h-32 min-w-32"), extra);
  const picture = <>
    {preview && !loaded && <img src={preview} alt="" className={cn("absolute inset-0 size-full", fit)} />}
    <img ref={seen} src={src} width={tile ? undefined : sent?.width} height={tile ? undefined : sent?.height}
      // Its size as sent is in whole pixels: kept once it is in, or the row would change by a fraction.
      style={sent?.width && !tile ? { aspectRatio: `${sent.width} / ${sent.height}` } : undefined} alt={sticker ? i18n.t("chat:image.sticker") : i18n.t("chat:image.alt")} loading={preview || local ? undefined : "lazy"}
      onLoad={() => setLoaded(true)} onError={() => setFailed(true)}
      className={cn("block max-h-[280px] max-w-full", fit, tile && "size-full",
        !preview && "transition-opacity duration-(--motion-enter) ease-out",
        !loaded && "opacity-0", sticker && "max-h-[140px]")} /></>;
  if (!onOpen) return <span className={className}>{picture}</span>;
  return <button type="button" onClick={onOpen} aria-label={sticker ? i18n.t("chat:image.openSticker") : i18n.t("chat:image.open")}
    data-loaded={loaded || undefined} data-press="card" className={cn(className, "transition-[--fade,scale] hover:fade-90")}>{picture}</button>;
}

export function Placeholder({ label, className }: { label?: string; className?: string }) {
  return <span className={cn("inline-flex h-16 flex-col items-center justify-center gap-1 rounded-lg bg-block px-3 text-micro text-muted-foreground", !label && "w-24", className)}>
    <ImageIcon className="size-4" aria-hidden="true" />{label ?? i18n.t("chat:image.alt")}</span>;
}

/**
 * A message's pictures as the viewer pages through them: thumbnails' sources, in order, gone ones
 * left out. The same picture twice is one page: the viewer knows a picture by its source.
 */
export function messagePictures(segments: ReadonlyArray<{ kind: string; text: string }>, sessionId: string): string[] {
  const out: string[] = [];
  for (const segment of segments) {
    if (segment.kind === "thinking") continue;
    for (const part of splitMessage(segment.text)) {
      if (part.kind === "sent") for (const id of part.ids) { if (id) out.push(sentUrl(sessionId, id)); }
      else if (part.kind === "images") for (const path of part.paths) out.push(mediaUrl(sessionId, path));
    }
  }
  return [...new Set(out)];
}

/** How far a swipe must travel sideways, in CSS pixels, to turn the page (a flick, less: FLICK_PX_S). */
const SWIPE_PX = 50;
/** A flick at least this fast (px/s) when let go turns the page after a short travel (FLICK_MIN_PX). */
const FLICK_PX_S = 500;
const FLICK_MIN_PX = 12;
/** A press becomes a drag once it has moved this far sideways (less is a tap). */
const DRAG_START_PX = 6;
/** Past the first or the last picture, the picture follows the finger only this much: an end gives, then springs back. */
const EDGE_GIVE = 0.3;

/** Whether a swipe let go `dx` px sideways (`dy` down), at `velocity` px/s, turns the page. */
export function swipeTurns(dx: number, dy: number, velocity: number): boolean {
  if (Math.abs(dx) <= Math.abs(dy)) return false;
  if (Math.abs(dx) >= SWIPE_PX) return true;
  return Math.abs(dx) >= FLICK_MIN_PX && Math.abs(velocity) >= FLICK_PX_S && Math.sign(velocity) === Math.sign(dx);
}

const loadAnimate = () => import("./motion-animate.js");

/** How far a picture travels as it leaves or arrives (it also fades): enough to read as a page turn. */
const pageTravel = () => Math.round(Math.min(typeof window === "undefined" ? 800 : window.innerWidth, 900) * 0.45);
/** `custom`: the direction of the turn (1 = to the next picture, -1 = back) and the speed (px/s) it was let go with, which the leaving picture's spring takes over. */
type Turn = { direction: number; velocity: number };
const SLIDE = {
  enter: ({ direction }: Turn) => ({ x: direction * pageTravel(), opacity: 0 }),
  center: { x: 0, opacity: 1, transition: { x: SPRING.page, opacity: FADE.in } },
  exit: ({ direction, velocity }: Turn) => ({ x: -direction * pageTravel(), opacity: 0, transition: { x: { ...SPRING.page, velocity }, opacity: FADE.out } }),
};

/** One picture in the viewer. Present, it is the one shown, and hands its x to the viewer to follow the finger. `src` undefined: still being read. */
function Slide({ src, alt, turn, onCurrent, onTap, onZoom }: { src?: string; alt: string; turn: Turn; onCurrent: (x: MotionValue<number>) => void; onTap: () => void; onZoom: (e: React.MouseEvent) => void }) {
  const x = useMotionValue(0);
  const present = useIsPresent();
  useLayoutEffect(() => { if (present) onCurrent(x); }, [present, x, onCurrent]);
  const shared = { variants: SLIDE, custom: turn, initial: entrance("enter"), animate: "center", exit: "exit", style: { x } } as const;
  if (!src) return <m.span {...shared} data-current={present || undefined} aria-label={alt} role="img" data-lightbox-loading=""
    className="[grid-area:1/1] grid size-40 place-items-center rounded-lg bg-white/10 text-white/70"><ImageIcon className="size-6 animate-pulse" aria-hidden="true" /></m.span>;
  return <m.img src={src} alt={alt} draggable={false} data-current={present || undefined} aria-hidden={present ? undefined : true} {...shared}
    onClick={(e) => { e.stopPropagation(); onTap(); }} onDoubleClick={(e) => { e.stopPropagation(); onZoom(e); }}
    className="[grid-area:1/1] max-h-[90vh] max-w-[92vw] rounded-lg object-contain shadow-2xl select-none" />;
}

/** Zoom limits; a double click or tap zooms to ZOOM_IN at the point, or back to fit. */
const ZOOM_MAX = 5;
const ZOOM_IN = 2.5;
/** The zoom and pan the shown picture has, applied to its stage (`translate` then `scale`, about the stage's middle). */
interface Zoom { scale: number; x: number; y: number }
const FIT: Zoom = { scale: 1, x: 0, y: 0 };
/** Panned no further than keeps the picture over the middle of the screen. */
export function clampZoom(zoom: Zoom, box: { width: number; height: number }): Zoom {
  const scale = Math.min(ZOOM_MAX, Math.max(1, zoom.scale));
  if (scale === 1) return FIT;
  const limitX = (box.width * (scale - 1)) / 2, limitY = (box.height * (scale - 1)) / 2;
  return { scale, x: Math.min(limitX, Math.max(-limitX, zoom.x)), y: Math.min(limitY, Math.max(-limitY, zoom.y)) };
}
/** Zoomed to `scale` keeping the point (`px`, `py`, from the stage's middle) where it is on screen. */
export function zoomAt(zoom: Zoom, scale: number, px: number, py: number): Zoom {
  const ratio = scale / zoom.scale;
  return { scale, x: px - (px - zoom.x) * ratio, y: py - (py - zoom.y) * ratio };
}

/** The viewer's zoom: the shown picture's stage, scaled and panned (back to fit with each picture and each opening). */
function usePictureZoom(dialog: React.RefObject<HTMLDivElement | null>, open: boolean, shown: string | undefined) {
  const stage = useRef<HTMLDivElement>(null);
  const zoom = useRef<Zoom>(FIT);
  const [zoomed, setZoomed] = useState(false);
  const paint = (next: Zoom, settle = false) => {
    const el = stage.current;
    const box = el?.querySelector("[data-current]")?.getBoundingClientRect();
    const plain = box ? { width: box.width / zoom.current.scale, height: box.height / zoom.current.scale } : { width: 0, height: 0 };
    zoom.current = clampZoom(next, plain);
    setZoomed(zoom.current.scale > 1);
    if (!el) return;
    el.style.transition = settle && !matchMedia("(prefers-reduced-motion: reduce)").matches ? `transform ${MOTION_MS.move}ms cubic-bezier(0.2, 0.9, 0.3, 1)` : "none";
    el.style.transform = zoom.current.scale === 1 ? "" : `translate(${zoom.current.x}px, ${zoom.current.y}px) scale(${zoom.current.scale})`;
  };
  useEffect(() => { zoom.current = FIT; setZoomed(false); if (stage.current) stage.current.style.transform = ""; }, [shown, open]);
  /** A point on screen, from the stage's middle as drawn at fit. */
  const fromMiddle = (clientX: number, clientY: number) => {
    const r = dialog.current?.getBoundingClientRect();
    return r ? { px: clientX - (r.left + r.width / 2), py: clientY - (r.top + r.height / 2) } : { px: 0, py: 0 };
  };
  const zoomTo = (scale: number, clientX?: number, clientY?: number, settle = true) => {
    const { px, py } = clientX === undefined || clientY === undefined ? { px: 0, py: 0 } : fromMiddle(clientX, clientY);
    paint(zoomAt(zoom.current, scale, px, py), settle);
  };
  const zoomRef = useRef(zoomTo);
  zoomRef.current = zoomTo;
  // A trackpad pinch (a wheel event with Ctrl) or Ctrl/⌘ + the wheel: zoom at the pointer. Not passive, so the page itself does not zoom.
  useEffect(() => {
    const el = dialog.current;
    if (!open || !el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      zoomRef.current(zoom.current.scale * Math.exp(-e.deltaY / 100), e.clientX, e.clientY, false);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [open, dialog]);
  return { stage, zoom, zoomed, paint, zoomTo, fromMiddle };
}

/**
 * Full-size view. A hand-rolled overlay, not shadcn's Dialog: a modal Radix
 * dialog injects an inline <style> (scroll lock) that the CSP refuses.
 *
 * With more than one picture, it pages through them: the arrow keys, the
 * buttons at either side, or a drag sideways (a finger, a pen or the mouse):
 * the picture follows it, and let go far enough or fast enough it carries on
 * out at that speed while the next one springs in; otherwise it springs back.
 * The first and the last are ends, not a loop. It says where it is ("2 / 4").
 *
 * As the system's photo viewer: a drag down closes it (the picture follows,
 * the backdrop fades; not far enough, it springs back). A double click or
 * tap zooms in at that point (again: back to fit); two fingers pinch, a
 * trackpad pinch or Ctrl/⌘ + the wheel zoom too, and + / − / 0 from the
 * keyboard. Zoomed, a drag pans instead, and paging or closing by a drag
 * waits until it is back to fit.
 *
 * `pictures` and `src` are keys; `resolve` turns a key into the picture's
 * address (undefined: still being read, a placeholder shows). Without it the
 * keys are the addresses.
 */
export function Lightbox({ src, pictures, onShow, onClose, resolve, download }: { src?: string; pictures: readonly string[]; onShow: (src: string) => void; onClose: () => void; resolve?: (key: string) => string | undefined; /** A Download button beside Close, where what opened the picture has none. */ download?: { name: string; save: () => void } }) {
  const open = !!src;
  const motion = useMountedFor(open, 180);
  const last = useRef<string | undefined>(undefined);
  if (src) last.current = src;
  const { dialog, close } = useOverlayFocus(open, motion.mounted, onClose);
  const shown = src ?? last.current;
  const at = shown ? pictures.indexOf(shown) : -1;
  const paged = at >= 0 && pictures.length > 1;
  // Which way the last turn went: the leaving picture goes out that way, the new one comes in from the other side.
  const [turn, setTurn] = useState<Turn>({ direction: 0, velocity: 0 });
  const { stage, zoom, zoomed, paint, zoomTo, fromMiddle } = usePictureZoom(dialog, open, shown);
  const go = (step: number, velocity = 0) => {
    const picture = pictures[at + step];
    if (paged && picture !== undefined) { setTurn({ direction: step, velocity }); onShow(picture); return true; }
    return false;
  };
  const goRef = useRef(go);
  goRef.current = go;
  const zoomRef = useRef(zoomTo);
  zoomRef.current = zoomTo;
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (paged && (e.key === "ArrowLeft" || e.key === "ArrowRight")) { e.preventDefault(); goRef.current(e.key === "ArrowLeft" ? -1 : 1); }
      else if (e.key === "+" || e.key === "=") { e.preventDefault(); zoomRef.current(Math.min(ZOOM_MAX, zoom.current.scale * 1.5)); }
      else if (e.key === "-" || e.key === "_") { e.preventDefault(); zoomRef.current(zoom.current.scale / 1.5); }
      else if (e.key === "0") { e.preventDefault(); zoomRef.current(1); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, paged, zoom]);
  // A side button that paging to an end removes had focus: keep focus in the dialog.
  useEffect(() => {
    if (open && dialog.current && !dialog.current.contains(document.activeElement)) close.current?.focus();
  }, [at]); // eslint-disable-line react-hooks/exhaustive-deps
  // A drag: where the press went down, which way it went once it moved enough to be one (the click it
  // ends in is then not a tap to close). Every new press starts afresh. `slide` is the shown picture's x.
  const down = useRef<{ id: number; x: number; y: number; mode: "none" | "page" | "close" | "pan"; base: number; zoom: Zoom; speed: ReturnType<typeof pointerVelocity> } | null>(null);
  // Two fingers on it: a pinch, from the distance and zoom they started at.
  const touches = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ distance: number; zoom: Zoom } | null>(null);
  const swiped = useRef(false);
  const slide = useRef<MotionValue<number> | null>(null);
  const onCurrent = useCallback((x: MotionValue<number>) => { slide.current = x; }, []);
  const onTap = useCallback(() => { swiped.current = false; }, []);
  const onZoom = (e: React.MouseEvent) => zoomTo(zoom.current.scale > 1 ? 1 : ZOOM_IN, e.clientX, e.clientY);
  const settle = (velocity = 0) => {
    const x = slide.current;
    if (x && x.get() !== 0) void loadAnimate().then(({ animate }) => animate(x, 0, { ...SPRING.page, velocity }), () => x.set(0));
  };
  const backdrop = () => dialog.current?.querySelector<HTMLElement>("[data-lightbox-backdrop]") ?? null;
  // The spring back, fetched with the viewer (not with the chat's first paint).
  useEffect(() => { if (open) void loadAnimate().catch(() => {}); }, [open]);
  useEffect(() => { if (open) placeDrag(stage.current?.parentElement ?? null, backdrop(), 0); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!motion.mounted || !shown) return null;
  const sideButton = "absolute top-1/2 grid size-11 -translate-y-1/2 place-items-center rounded-full bg-black/40 text-white transition-[background-color,scale] hover:bg-black/60 max-phone:size-9";
  // On <body>, not in the message: an overlay inside `.markdown` would be its last child, and the
  // text above it would get back the bottom margin `:last-child` takes away (the bubble would grow
  // while the picture is open). The message's own styles do not reach it there either.
  const alt = paged ? i18n.t("chat:image.position", { index: at + 1, count: pictures.length }) : i18n.t("chat:image.alt");
  /** What a drag this far is: a pan when zoomed, else a page turn sideways or a close downward. */
  const dragMode = (from: Zoom, dx: number, dy: number) => from.scale > 1 ? "pan" as const
    : Math.abs(dx) > Math.abs(dy) ? (paged ? "page" as const : "none" as const) : dy > 0 ? "close" as const : "none" as const;
  return createPortal(<div ref={dialog} role="dialog" aria-modal="true" aria-label={i18n.t("chat:image.alt")} data-lightbox="" data-zoomed={zoomed || undefined}
    onClick={() => { if (swiped.current) { swiped.current = false; return; } onClose(); }}
    onPointerDown={(e) => {
      swiped.current = false;
      if (e.pointerType === "touch") touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (touches.current.size === 2) {
        const [a, b] = [...touches.current.values()];
        pinch.current = { distance: Math.hypot(a!.x - b!.x, a!.y - b!.y), zoom: zoom.current };
        down.current = null; settle();
        return;
      }
      down.current = e.button === 0 && !(e.target as Element).closest("button")
        ? { id: e.pointerId, x: e.clientX, y: e.clientY, mode: "none", base: 0, zoom: zoom.current, speed: pointerVelocity() } : null;
      // Caught while it springs back or in: it stops there, and the drag carries on from where it is.
      // Read where it is drawn: a transform Motion plays as a Web Animation is not in the value until the next sync.
      if (down.current && slide.current && paged) {
        const shownAt = dialog.current?.querySelector("[data-current]");
        const drawn = shownAt ? new DOMMatrix(getComputedStyle(shownAt).transform).e : slide.current.get();
        slide.current.stop(); slide.current.set(drawn); down.current.base = drawn;
      }
      down.current?.speed.add(e.clientX, e.clientY, e.timeStamp);
    }}
    onPointerMove={(e) => {
      if (touches.current.has(e.pointerId)) touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pinch.current && touches.current.size === 2) {
        const [a, b] = [...touches.current.values()];
        const mid = { x: (a!.x + b!.x) / 2, y: (a!.y + b!.y) / 2 };
        const scale = pinch.current.zoom.scale * Math.hypot(a!.x - b!.x, a!.y - b!.y) / Math.max(1, pinch.current.distance);
        const { px, py } = fromMiddle(mid.x, mid.y);
        paint(zoomAt(pinch.current.zoom, Math.min(ZOOM_MAX, Math.max(1, scale)), px, py));
        swiped.current = true;
        return;
      }
      const from = down.current;
      if (!from || from.id !== e.pointerId) return;
      const dx = e.clientX - from.x, dy = e.clientY - from.y;
      from.speed.add(e.clientX, e.clientY, e.timeStamp);
      if (from.mode === "none") {
        if (Math.hypot(dx, dy) < DRAG_START_PX) return;
        from.mode = dragMode(from.zoom, dx, dy);
        if (from.mode === "none") { down.current = null; return; }
        // Held from here on, so the drag goes on outside the window (only once moving: a tap on the picture stays the picture's).
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* Not every pointer can be captured. */ }
      }
      if (from.mode === "pan") paint({ ...from.zoom, x: from.zoom.x + dx, y: from.zoom.y + dy });
      else if (from.mode === "close") placeDrag(stage.current?.parentElement ?? null, backdrop(), Math.max(0, dy));
      else {
        const end = (dx > 0 && at === 0) || (dx < 0 && at === pictures.length - 1);
        slide.current?.set(from.base + (end ? dx * EDGE_GIVE : dx));
      }
    }}
    onPointerUp={(e) => {
      touches.current.delete(e.pointerId);
      if (pinch.current) { if (touches.current.size < 2) pinch.current = null; down.current = null; return; }
      const from = down.current;
      down.current = null;
      if (!from) return;
      const dx = e.clientX - from.x, dy = e.clientY - from.y;
      // Let go with no move between (a quick swipe can come so): what it was, from where it ended.
      if (from.mode === "none" && Math.hypot(dx, dy) >= DRAG_START_PX) from.mode = dragMode(from.zoom, dx, dy);
      if (from.mode !== "none") swiped.current = true;
      if (from.mode === "close") {
        if (dragDismisses(dx, dy, from.speed.at(e.timeStamp).y)) { releaseDrag(stage.current?.parentElement ?? null, backdrop()); onClose(); }
        else placeDrag(stage.current?.parentElement ?? null, backdrop(), 0, false);
        return;
      }
      if (from.mode !== "page") return;
      const velocity = from.speed.at(e.timeStamp).x;
      if (!(swipeTurns(dx, dy, velocity) && go(dx < 0 ? 1 : -1, velocity))) settle(velocity);
    }}
    onPointerCancel={(e) => {
      touches.current.delete(e.pointerId); pinch.current = null;
      if (down.current?.mode === "close") placeDrag(stage.current?.parentElement ?? null, backdrop(), 0, false);
      down.current = null; settle();
    }}
    data-state={motion.shown ? "open" : "closed"}
    className="group/dialog fixed inset-0 z-50 flex touch-none items-center justify-center overscroll-contain p-6 select-none transition-opacity duration-(--motion-enter) data-[state=closed]:pointer-events-none data-[state=closed]:opacity-0">
    <div aria-hidden="true" data-lightbox-backdrop="" className="absolute inset-0 bg-black/70" />
    <button ref={close} type="button" data-press="icon" aria-label={i18n.t("chat:image.close")} onClick={onClose}
      className="absolute top-[max(1rem,env(safe-area-inset-top))] right-[max(1rem,env(safe-area-inset-right))] z-10 grid size-10 place-items-center rounded-xl bg-black/40 text-white transition-[background-color,scale] hover:bg-black/60"><X className="size-5" /></button>
    {download && <LightboxDownload {...download} />}
    {paged && <span aria-live="polite" aria-label={i18n.t("chat:image.position", { index: at + 1, count: pictures.length })} data-lightbox-position=""
      className="absolute top-[max(1.25rem,calc(env(safe-area-inset-top)+0.25rem))] left-1/2 z-10 -translate-x-1/2 rounded-full bg-black/40 px-3 py-1 font-sans text-ui text-white tabular-nums">
      {at + 1} / {pictures.length}</span>}
    {paged && at > 0 && <button type="button" data-press="icon" aria-label={i18n.t("chat:image.previous")} onClick={(e) => { e.stopPropagation(); go(-1); }}
      className={cn(sideButton, "left-[max(1rem,env(safe-area-inset-left))] z-10 max-phone:left-[max(0.5rem,env(safe-area-inset-left))]")}><ChevronLeft className="size-6" /></button>}
    {paged && at < pictures.length - 1 && <button type="button" data-press="icon" aria-label={i18n.t("chat:image.next")} onClick={(e) => { e.stopPropagation(); go(1); }}
      className={cn(sideButton, "right-[max(1rem,env(safe-area-inset-right))] z-10 max-phone:right-[max(0.5rem,env(safe-area-inset-right))]")}><ChevronRight className="size-6" /></button>}
    {/* The pictures share one grid cell: the leaving one and the arriving one cross there. Opening and closing scale this (CSS);
        a drag down moves it (`translate`); the stage inside holds the zoom (`transform`). */}
    <div data-lightbox-drag="" className="relative grid place-items-center transition-[opacity,scale] duration-(--motion-enter) group-data-[state=closed]/dialog:scale-95 group-data-[state=closed]/dialog:opacity-0">
      <div ref={stage} data-lightbox-stage="" className="grid place-items-center">
        <AnimatePresence initial={false} custom={turn}>
          <Slide key={shown} src={resolve ? resolve(shown) : shown} alt={alt} turn={turn} onCurrent={onCurrent} onTap={onTap} onZoom={onZoom} />
        </AnimatePresence>
      </div>
    </div>
  </div>, document.body);
}

function LightboxDownload({ name, save }: { name: string; save: () => void }) {
  const label = i18n.t("chat:file.download", { name });
  return <button type="button" data-press="icon" aria-label={label} title={label} onClick={(e) => { e.stopPropagation(); save(); }}
    className="absolute top-[max(1rem,env(safe-area-inset-top))] right-[calc(max(1rem,env(safe-area-inset-right))+3rem)] z-10 grid size-10 place-items-center rounded-xl bg-black/40 text-white transition-[background-color,scale] hover:bg-black/60"><Download className="size-[18px]" /></button>;
}

/** The message a reply quotes: one or two muted lines over the reply, a hairline between; clickable when the original is in view. */
export function ReplyQuote({ reply, onClick }: { reply: ReplyContext; onClick?: () => void }) {
  const label = reply.verb === "reacting" ? i18n.t("chat:reply.reacting") : i18n.t("chat:reply.replying");
  const content = <>
    <span className="sr-only">{label} </span>
    <span data-snug-pad="" className="line-clamp-2 text-meta leading-snug whitespace-pre-line">{reply.excerpt ? quoteWords(reply.excerpt) : i18n.t("chat:reaction.earlier")}</span>
  </>;
  const className = "mb-1.5 block w-full border-b border-foreground/10 pb-1.5 text-left text-muted-foreground last:border-b-0 last:pb-0 [&+*]:mt-1.5";
  return onClick
    ? <button type="button" data-slot="reply-quote" onClick={onClick} title={i18n.t("chat:reaction.showOriginal")} className={cn(className, "cursor-pointer transition-colors hover:text-foreground")}>{content}</button>
    : <div data-slot="reply-quote" className={className}>{content}</div>;
}
