import { memo, useEffect, useRef, useState } from "react";
import { Download, FileIcon, ImageIcon, X } from "lucide-react";
import { Text } from "./markdown.js";
import { PREVIEW_LIMIT, previewKind, previewText, splitMessage, type SentFile } from "./attachments.js";
import { formatSize } from "./uploads.js";
import { trapTab } from "./layers.js";
import { useMountedFor } from "./motion.js";
import type { ReplyContext } from "./reply.js";
import { splitThinking } from "./thinking.js";
import { Thinking } from "./tool-calls.js";
import { cn } from "@/lib/utils";
import { i18n, useTranslation } from "./i18n/index.js";

/**
 * A chat message's body: the reply quote (if any), text with single line
 * breaks kept, images from messaging channels as thumbnails (never the raw
 * path), and other attachments as a named chip.
 *
 * `thinking` (Tomo's replies only): text marked as a thinking block shows as
 * a folded "Thinking" row, never as the reply. `block`: one live content
 * block; `joined`: a recorded turn (see splitThinking).
 *
 * Memoized: the chat re-renders on every keystroke and SSE event; an
 * unchanged body (streamed blocks, the pending bubbles) is skipped.
 */
export const MessageBody = memo(function MessageBody({ body, reply, sessionId, onQuote, thinking }:
  { body: string; reply?: ReplyContext; sessionId: string; onQuote?: () => void; thinking?: "block" | "joined" }) {
  // Memoized: subscribe, so a language switch re-renders the body.
  useTranslation();
  const [viewing, setViewing] = useState<string>();
  const segments = thinking ? splitThinking(body, thinking) : [{ kind: "reply" as const, text: body }];
  return <>
    {reply && <ReplyQuote reply={reply} onClick={onQuote} />}
    {segments.map((segment, at) => segment.kind === "thinking"
      ? <Thinking key={`t${at}`} text={segment.text} className="my-1" />
      : <ReplyParts key={`r${at}`} body={segment.text} sessionId={sessionId} onView={setViewing} />)}
    <Lightbox src={viewing} onClose={() => setViewing(undefined)} />
  </>;
});

function ReplyParts({ body, sessionId, onView }: { body: string; sessionId: string; onView: (src: string) => void }) {
  const setViewing = onView;
  return <>
    {splitMessage(body).map((part, index) => {
      if (part.kind === "text") return <Text key={index} breaks>{part.text}</Text>;
      if (part.kind === "sent") return <div key={index} className="my-1.5 flex flex-wrap gap-2">
        {part.ids.map((id, i) => id ? <Thumbnail key={`${id}:${i}`} src={sentUrl(sessionId, id)} sticker={false} onOpen={() => setViewing(sentUrl(sessionId, id))} />
          : <Placeholder key={`gone${i}`} label={i18n.t("chat:image.gone")} />)}
      </div>;
      if (part.kind === "sentFiles") return <div key={index} className="my-1.5 flex flex-wrap gap-2">
        {part.files.map((file, i) => <SentFileCard key={`${file.id}:${i}`} file={file} sessionId={sessionId} />)}</div>;
      if (part.kind === "images") return <div key={index} className="my-1.5 flex flex-wrap gap-2">
        {part.paths.map((path) => <Thumbnail key={path} src={mediaUrl(sessionId, path)} sticker={part.sticker} onOpen={() => setViewing(mediaUrl(sessionId, path))} />)}
        {Array.from({ length: part.missing }, (_, i) => <Placeholder key={`m${i}`} />)}
        {part.more > 0 && <span className="inline-flex h-16 items-center rounded-xl border bg-muted/50 px-3 text-[12px] text-muted-foreground">{i18n.t("chat:trace.more", { count: part.more })}</span>}
      </div>;
      if (part.files) return <div key={index} className="my-1.5 flex flex-wrap gap-2">
        {part.files.map((file, i) => <FileCard key={`${file.name}:${i}`} name={file.name} size={file.size} url={file.path ? fileUrl(sessionId, file.path) : undefined} />)}</div>;
      return <span key={index} className="my-1 mr-1.5 inline-flex items-center gap-1.5 rounded-lg border bg-card/70 px-2 py-1 text-[12px] text-muted-foreground">
        <FileIcon className="size-3.5" aria-hidden="true" />{part.names.length ? part.names.join(", ") : part.label}</span>;
    })}
  </>;
}

/**
 * A file in a message (not an image): icon, name, size — never the path.
 * With `url` (the session's route for it) the card opens it: Markdown and
 * other text in an overlay like the Lightbox, a PDF in the browser's own
 * viewer (a new tab), anything else as a download; Download is always there.
 * The bytes are read with fetch (same origin, the session's cookie and the
 * API header), never by navigating to the route: they stay opaque to the
 * page until the owner asks, and are handed over as a blob.
 */
export function FileCard({ name, size, url }: { name: string; size?: string; url?: string }) {
  const [preview, setPreview] = useState<FilePreviewState | null>(null);
  const [failed, setFailed] = useState(false);
  // Which opening a read belongs to: one that answers after its preview was closed does not open it again.
  const opening = useRef(0);
  const label = size ? i18n.t("chat:file.labelSize", { name, size }) : i18n.t("chat:file.label", { name });
  const icon = <FileIcon className="size-5 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />;
  const caption = <span className="flex min-w-0 flex-1 flex-col leading-tight">
    <span className="truncate font-sans text-[13px] text-foreground">{name}</span>
    {failed ? <span className="font-sans text-[11px] text-destructive">{i18n.t("chat:file.failed")}</span>
      : size && <span className="font-sans text-[11px] text-muted-foreground tabular-nums">{size}</span>}</span>;
  if (!url) return <span role="group" aria-label={label} data-file-card=""
    className="inline-flex max-w-[280px] items-center gap-2.5 rounded-xl border bg-card/70 px-3 py-2">{icon}{caption}</span>;
  const read = async () => {
    const response = await fetch(url, { credentials: "same-origin", headers: { "x-tomo-request": "1" } });
    if (!response.ok) throw new Error(String(response.status));
    return response.blob();
  };
  const download = async (blob?: Blob) => {
    try {
      const href = URL.createObjectURL(blob ?? await read());
      const link = document.createElement("a");
      link.href = href; link.download = name; link.rel = "noopener";
      document.body.append(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(href), 60_000);
      setFailed(false);
    } catch { setFailed(true); }
  };
  const kind = previewKind(name);
  const open = async () => {
    if (!kind) { await download(); return; }
    if (kind === "pdf") {
      // Opened now, in the click, or a browser takes it for a pop-up; it is pointed at the file once read.
      // No tab (a pop-up blocker): downloaded instead, never opened over the chat.
      const tab = window.open("", "_blank");
      if (!tab) { await download(); return; }
      try {
        const href = URL.createObjectURL(new Blob([await read()], { type: "application/pdf" }));
        tab.opener = null; tab.location.href = href;
        setTimeout(() => URL.revokeObjectURL(href), 10 * 60_000);
        setFailed(false);
      } catch { tab.close(); setFailed(true); }
      return;
    }
    const mine = ++opening.current;
    setPreview({ kind });
    let next: FilePreviewState;
    try {
      const blob = await read();
      next = { kind, blob, ...previewText(new Uint8Array(await blob.arrayBuffer())) };
    } catch { next = { kind, failed: true }; }
    if (opening.current === mine) setPreview(next);
  };
  const closePreview = () => { opening.current++; setPreview(null); };
  const iconButton = "grid size-8 shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground";
  return <span role="group" aria-label={label} data-file-card="" data-openable=""
    className="inline-flex max-w-[320px] items-center gap-1 rounded-xl border bg-card/70 py-1 pr-1.5 pl-1">
    <button type="button" onClick={() => void open()} aria-label={kind ? i18n.t("chat:file.preview", { name }) : i18n.t("chat:file.download", { name })}
      title={kind ? i18n.t("chat:file.previewTitle") : i18n.t("chat:file.download", { name })}
      className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 py-1 text-left hover:bg-foreground/[0.04]">{icon}{caption}</button>
    <button type="button" onClick={() => void download()} aria-label={i18n.t("chat:file.download", { name })} title={i18n.t("chat:file.download", { name })}
      className={iconButton}><Download className="size-4" strokeWidth={1.75} /></button>
    <FilePreview name={name} preview={preview} onClose={closePreview} onDownload={(blob) => void download(blob)} />
  </span>;
}

/** A file the agent sent, by its outgoing-store id. */
export function SentFileCard({ file, sessionId }: { file: SentFile; sessionId: string }) {
  return <FileCard name={file.name} size={formatSize(file.size)} url={sentUrl(sessionId, file.id)} />;
}

interface FilePreviewState { kind: "markdown" | "text"; blob?: Blob; text?: string; truncated?: boolean; failed?: boolean }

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
    const previous = document.activeElement as HTMLElement | null;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); onCloseRef.current(); return; }
      if (e.key === "Tab" && dialog.current) trapTab(dialog.current, e);
    };
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("keydown", onKey); previous?.focus(); };
  }, [open]);
  // After the effect above has noted what had focus. The overlay mounts a render after `open` (useMountedFor).
  useEffect(() => { if (open && mounted) close.current?.focus(); }, [open, mounted]);
  return { dialog, close };
}

/**
 * A text file read in place, in an overlay like the Lightbox: Markdown
 * rendered as chat messages are (no raw HTML, no remote images, safe links
 * only), anything else as plain monospaced text. A file past PREVIEW_LIMIT
 * shows its beginning and says so.
 */
function FilePreview({ name, preview, onClose, onDownload }: { name: string; preview: FilePreviewState | null; onClose: () => void; onDownload: (blob?: Blob) => void }) {
  const open = preview !== null;
  const motion = useMountedFor(open, 180);
  const last = useRef<FilePreviewState | null>(null);
  if (preview) last.current = preview;
  const { dialog, close } = useOverlayFocus(open, motion.mounted, onClose);
  if (!motion.mounted) return null;
  const shown = preview ?? last.current;
  const body = shown?.failed ? <p className="m-0 p-4 text-[13px] text-destructive">{i18n.t("chat:file.failed")}</p>
    : shown?.text === undefined ? <p className="m-0 p-4 text-[13px] text-muted-foreground">{i18n.t("chat:file.loading")}</p>
    : shown.kind === "markdown" ? <div className="markdown px-6 py-5 max-phone:px-4" data-preview-markdown=""><Text>{shown.text}</Text></div>
    : <pre className="!m-0 !rounded-none !bg-transparent !p-4 font-mono !text-[12.5px] !leading-relaxed break-words whitespace-pre-wrap text-foreground" data-preview-text="">{shown.text}</pre>;
  const iconButton = "grid size-8 place-items-center rounded-lg text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground";
  return <div ref={dialog} role="dialog" aria-modal="true" aria-label={i18n.t("chat:file.preview", { name })} onClick={onClose} data-file-preview=""
    data-state={motion.shown ? "open" : "closed"}
    className="group/dialog fixed inset-0 z-50 flex items-center justify-center overscroll-contain bg-black/60 p-4 transition-opacity duration-[180ms] data-[state=closed]:pointer-events-none data-[state=closed]:opacity-0 sm:p-8">
    <div onClick={(e) => e.stopPropagation()}
      className="flex max-h-[88vh] w-full max-w-[860px] flex-col overflow-hidden rounded-xl border bg-background shadow-2xl transition-[opacity,scale] duration-[180ms] group-data-[state=closed]/dialog:scale-95 group-data-[state=closed]/dialog:opacity-0">
      <div className="flex shrink-0 items-center gap-2 border-b py-2 pr-2 pl-4">
        <FileIcon className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{name}</span>
        <button ref={close} type="button" aria-label={i18n.t("chat:file.closePreview")} onClick={onClose} className={cn(iconButton, "order-last")}><X className="size-4" /></button>
        <button type="button" aria-label={i18n.t("chat:file.download", { name })} title={i18n.t("chat:file.download", { name })} onClick={() => onDownload(shown?.blob)}
          className={iconButton}><Download className="size-4" strokeWidth={1.75} /></button></div>
      {shown?.truncated && <p className="m-0 shrink-0 border-b bg-muted/40 px-4 py-1.5 text-[12px] text-muted-foreground" data-preview-truncated="">
        {i18n.t("chat:file.truncated", { shown: formatSize(PREVIEW_LIMIT), size: formatSize(shown.blob?.size ?? 0) })}</p>}
      <div className="min-h-24 flex-1 overflow-auto">{body}</div>
    </div>
  </div>;
}

const sentUrl = (sessionId: string, id: string) => `/api/v1/sessions/${sessionId}/outgoing/${id}`;
const fileUrl = (sessionId: string, path: string) => `/api/v1/sessions/${sessionId}/file?path=${encodeURIComponent(path)}`;
const mediaUrl = (sessionId: string, path: string) => `/api/v1/sessions/${sessionId}/media?path=${encodeURIComponent(path)}`;

function Thumbnail({ src, sticker, onOpen }: { src: string; sticker: boolean; onOpen: () => void }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <Placeholder />;
  return <button type="button" onClick={onOpen} aria-label={sticker ? i18n.t("chat:image.openSticker") : i18n.t("chat:image.open")}
    className="overflow-hidden rounded-xl border bg-muted/40 p-0 transition-opacity hover:opacity-90">
    <img src={src} alt={sticker ? i18n.t("chat:image.sticker") : i18n.t("chat:image.alt")} loading="lazy" onError={() => setFailed(true)}
      className={cn("block max-h-[280px] max-w-[280px] object-contain", sticker && "max-h-[140px] max-w-[140px]")} /></button>;
}

function Placeholder({ label }: { label?: string }) {
  return <span className={cn("inline-flex h-16 flex-col items-center justify-center gap-1 rounded-xl border bg-muted/50 px-3 text-[11px] text-muted-foreground", !label && "w-24")}>
    <ImageIcon className="size-4" aria-hidden="true" />{label ?? i18n.t("chat:image.alt")}</span>;
}

/**
 * Full-size view. A hand-rolled overlay, not shadcn's Dialog: a modal Radix
 * dialog injects an inline <style> (scroll lock) that the CSP refuses.
 */
function Lightbox({ src, onClose }: { src?: string; onClose: () => void }) {
  const open = !!src;
  const motion = useMountedFor(open, 180);
  const last = useRef<string | undefined>(undefined);
  if (src) last.current = src;
  const { dialog, close } = useOverlayFocus(open, motion.mounted, onClose);
  if (!motion.mounted || !(src ?? last.current)) return null;
  return <div ref={dialog} role="dialog" aria-modal="true" aria-label={i18n.t("chat:image.alt")} onClick={onClose}
    data-state={motion.shown ? "open" : "closed"}
    className="group/dialog fixed inset-0 z-50 flex items-center justify-center overscroll-contain bg-black/70 p-6 transition-opacity duration-[180ms] data-[state=closed]:pointer-events-none data-[state=closed]:opacity-0">
    <button ref={close} type="button" aria-label={i18n.t("chat:image.close")} onClick={onClose}
      className="absolute top-4 right-4 grid size-10 place-items-center rounded-xl bg-black/40 text-white transition-colors hover:bg-black/60"><X className="size-5" /></button>
    <img src={src ?? last.current} alt={i18n.t("chat:image.alt")} onClick={(e) => e.stopPropagation()}
      className="max-h-[90vh] max-w-[92vw] rounded-lg object-contain shadow-2xl transition-[opacity,scale] duration-[180ms] group-data-[state=closed]/dialog:scale-95 group-data-[state=closed]/dialog:opacity-0" />
  </div>;
}

/** The message a reply quotes: one or two muted lines; clickable when the original is in view. */
export function ReplyQuote({ reply, onClick }: { reply: ReplyContext; onClick?: () => void }) {
  const label = reply.verb === "reacting" ? i18n.t("chat:reply.reacting") : i18n.t("chat:reply.replying");
  const content = <>
    <span className="block text-[10.5px] font-medium tracking-[0.02em] text-muted-foreground">{label}</span>
    <span className="line-clamp-2 text-[12.5px] leading-snug whitespace-pre-line text-muted-foreground">{reply.excerpt ?? i18n.t("chat:reaction.earlier")}</span>
  </>;
  const className = "mb-2 block w-full rounded-r-md border-l-2 border-muted-foreground/40 bg-foreground/[0.04] py-1 pr-2 pl-2.5 text-left";
  return onClick
    ? <button type="button" onClick={onClick} title={i18n.t("chat:reaction.showOriginal")} className={cn(className, "cursor-pointer transition-colors hover:bg-foreground/[0.07]")}>{content}</button>
    : <div className={className}>{content}</div>;
}
