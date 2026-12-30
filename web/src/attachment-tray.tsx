import { useState, type MouseEvent } from "react";
import { FileIcon, RotateCw, X } from "lucide-react";
import { AnimatePresence, m, useIsPresent, type HTMLMotionProps } from "motion/react";
import { Reveal } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import { Lightbox } from "./message-body.js";
import { entrance, TRAY_ITEM } from "./motion.js";
import { attachmentLabel, formatSize, type Attachment } from "./uploads.js";
import { i18n } from "./i18n/index.js";
import { say } from "./i18n/message.js";

/**
 * The composer's tray: each attachment with its upload progress, a retry when it failed, and a remove button.
 * One added rises in; one removed sinks out and the others close up; the tray opens and closes with its first
 * and last, so the composer grows and shrinks rather than jumps. A picture opens in the chat's viewer, from
 * its local copy, and pages through the others here. `scope`: the conversation (see Reveal).
 */
export function AttachmentTray({ items, filesOn, onRetry, onRemove, scope }: { items: readonly Attachment[]; filesOn: boolean; onRetry: (key: string) => void; onRemove: (key: string) => void; scope?: string }) {
  const [viewing, setViewing] = useState<string>();
  // Previews this browser cannot draw (HEIC, outside Safari): nothing to open.
  const [undrawn, setUndrawn] = useState<ReadonlySet<string>>(() => new Set());
  const pictures = items.filter((item) => item.kind !== "file" && item.preview && !undrawn.has(item.preview));
  const nameOf = (item: Attachment, index: number) => item.file.name || (item.kind === "file" ? i18n.t("chat:attach.fileN", { n: index + 1 }) : i18n.t("chat:attach.imageN", { n: index + 1 }));
  return <><Reveal open={items.length > 0} scope={scope} className="pb-2">
    <ul aria-label={filesOn ? i18n.t("chat:attach.list") : i18n.t("chat:attach.images")} className="m-0 flex list-none flex-wrap gap-2 p-0">
    <AnimatePresence initial={false}>{items.map((item, index) => {
      const failed = item.status === "failed";
      const error = say(item.error);
      const retryLabel = error ? i18n.t("chat:attach.retryWith", { error }) : i18n.t("chat:attach.retry");
      const remove = <button type="button" data-press="icon" onMouseDown={keepFieldFocus} onClick={() => onRemove(item.key)} aria-label={i18n.t("chat:attach.remove", { name: nameOf(item, index) })}
        className="absolute top-1 right-1 grid size-6 place-items-center rounded-full bg-foreground/70 text-background transition-[background-color,scale] hover:bg-foreground focus-visible:outline-offset-0 pointer-coarse:after:absolute pointer-coarse:after:-inset-2 pointer-coarse:after:content-['']"><X className="size-3" strokeWidth={2.5} /></button>;
      if (item.kind === "file") return <TrayItem key={item.key} aria-label={attachmentLabel(item, index)} data-kind="file"
        className={cn("relative flex h-16 max-w-[260px] items-center gap-2.5 overflow-hidden rounded-xl border bg-muted/40 py-2 pr-9 pl-3", failed && "border-destructive/60")}>
        <FileIcon className="size-5 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
        <span className={cn("flex min-w-0 flex-col", item.status !== "done" && "opacity-60")}>
          <span className="truncate text-ui text-foreground">{nameOf(item, index)}</span>
          <span className="text-micro text-muted-foreground tabular-nums">{failed ? error || i18n.t("chat:attach.failed")
            : item.status === "uploading" ? i18n.t("chat:attach.sizeProgress", { size: formatSize(item.file.size), percent: Math.round(item.progress * 100) }) : formatSize(item.file.size)}</span></span>
        {item.status === "uploading" && <UploadProgress progress={item.progress} className="inset-x-3" />}
        {failed && <button type="button" data-press="icon" onMouseDown={keepFieldFocus} onClick={() => onRetry(item.key)} title={error || undefined} aria-label={retryLabel}
          className="absolute top-1 right-8 grid size-6 place-items-center rounded-full text-destructive transition-[background-color,scale] hover:bg-background/60 pointer-coarse:after:absolute pointer-coarse:after:-inset-2 pointer-coarse:after:content-['']"><RotateCw className="size-3.5" /></button>}
        {remove}
      </TrayItem>;
      return <TrayItem key={item.key} aria-label={attachmentLabel(item, index)}
        className={cn("relative size-16 shrink-0 overflow-hidden rounded-xl border bg-muted/40", failed && "border-destructive/60")}>
        <button type="button" data-press="card" disabled={!pictures.includes(item)} aria-label={i18n.t("chat:attach.open", { name: nameOf(item, index) })}
          onMouseDown={keepFieldFocus} onClick={(e) => { if (document.activeElement === document.body) e.currentTarget.focus(); setViewing(item.key); }}
          className="block size-full rounded-xl transition-[--fade,scale] enabled:hover:fade-90 focus-visible:outline-offset-[-3px]">
          <img src={item.preview} alt="" draggable={false} onError={() => { if (item.preview) setUndrawn((old) => new Set(old).add(item.preview)); }}
            className={cn("size-full object-cover", item.status !== "done" && "opacity-60")} /></button>
        {item.status === "uploading" && <UploadProgress progress={item.progress} className="inset-x-1.5" />}
        {failed && <button type="button" onMouseDown={keepFieldFocus} onClick={() => onRetry(item.key)} title={error || undefined} aria-label={retryLabel}
          className="absolute inset-0 grid place-items-center bg-background/60 text-destructive hover:bg-background/40"><RotateCw className="size-4" /></button>}
        {remove}
      </TrayItem>;
    })}</AnimatePresence></ul>
  </Reveal>
  <Lightbox src={pictures.find((item) => item.key === viewing)?.key} pictures={pictures.map((item) => item.key)} resolve={(key) => pictures.find((item) => item.key === key)?.preview}
    onShow={setViewing} onClose={() => setViewing(undefined)} /></>;
}

/** Used with the pointer while writing, the tray leaves the focus in the field: the next Enter still sends, and the viewer returns there. */
function keepFieldFocus(event: MouseEvent) {
  if (document.activeElement instanceof HTMLTextAreaElement) event.preventDefault();
}

/** One attachment: it rises in and, removed, sinks out as the others close up (on its way, hidden from assistive technology and not focusable or clickable). */
function TrayItem(props: HTMLMotionProps<"li">) {
  const present = useIsPresent();
  return <m.li {...props} {...TRAY_ITEM} initial={entrance(TRAY_ITEM.initial)} aria-hidden={present ? undefined : true} inert={!present || undefined}
    style={present ? props.style : { ...props.style, pointerEvents: "none" }} />;
}

function UploadProgress({ progress, className }: { progress: number; className: string }) {
  const percent = Math.round(progress * 100);
  return <span className={cn("absolute bottom-1.5 h-1 overflow-hidden rounded-full bg-background/70", className)} role="progressbar" aria-label={i18n.t("chat:attach.progress")}
    aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}><span className="block h-full origin-left bg-primary transition-transform duration-(--motion-quick)" style={{ transform: `scaleX(${percent / 100})` }} /></span>;
}
