import { Fragment, memo, useMemo, useRef, useState, type ReactNode } from "react";
import { FileIcon } from "lucide-react";
import type { HistoryMessage } from "../../src/web/protocol.js";
import { cn } from "@/lib/utils";
import { splitAttachments, type MessagePart } from "./attachments.js";
import { i18n, useTranslation } from "./i18n/index.js";
import { LinkCards, useHiddenLinks } from "./link-cards.js";
import { Text } from "./markdown.js";
import { FileCard, filePdfUrl, fileUrl, Lightbox, mediaUrl, Placeholder, ReplyQuote, Thumbnail } from "./message-body.js";
import type { ReplyContext } from "./reply.js";
import { thumbSize, type SentPicture } from "./sent-pictures.js";
import { AskCard, type Ask } from "./ask.js";
import { useSnug } from "./snug.js";
import { formatSize } from "./uploads.js";

/**
 * A person's message: a stack of pieces with one corner and one gap. Its words are in the bubble; a picture
 * is its own shape, with no frame round it (a screenshot often brings rounded, see-through corners that no
 * frame would match); a file or a link is a card. The stack's last piece carries the reactions.
 */
const CORNER = "rounded-[18px]";
const CARD = `${CORNER} my-0 border-transparent bg-bubble`;

/** A quote or a code block in the bubble keeps one 10px margin to its edge, and the corner that goes with it. */
const INSET_CODE = "[&>[data-slot=code-block]]:-mx-2 [&>[data-slot=code-block]]:max-w-none [&>[data-slot=code-block]]:my-2.5 [&>[data-slot=code-block]]:rounded-[10px] [&>[data-slot=code-block]]:bg-card [&>[data-slot=code-block]:first-child]:mt-0 [&>[data-slot=code-block]:last-child]:mb-0";

/** What this tab still holds of a message on its way. */
export interface LocalAttachments { images?: readonly string[]; files: ReadonlyArray<{ name: string; size?: number }>; ask?: Ask }

const Words = memo(function Words({ text, reply, onQuote, hide }: { text: string; reply?: ReplyContext; onQuote?: () => void; hide?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useSnug(ref, `${reply?.excerpt ?? ""}\n${text}\n${hide ?? ""}`);
  return <div ref={ref} data-slot="user-bubble" className={cn("markdown min-w-0 max-w-full bg-bubble px-[18px] py-2.5 max-phone:px-4", CORNER, INSET_CODE)}>
    {reply && <ReplyQuote reply={reply} onClick={onQuote} />}
    {text && <Text breaks hide={hide}>{text}</Text>}</div>;
});

interface Shot { src: string; sent?: SentPicture; local?: boolean; onOpen?: () => void }

/** One picture keeps its shape; several are square tiles, their size known before any has loaded. */
function Pictures({ shots, missing = 0, more = 0, sticker = false }: { shots: readonly Shot[]; missing?: number; more?: number; sticker?: boolean }) {
  const count = shots.length + missing + (more > 0 ? 1 : 0);
  const look = count > 1 && !sticker ? "tile" : "bare";
  // Rows of three, with rows of two first for what three does not divide: always a full rectangle.
  const large = count % 3 === 1 ? 4 : count % 3 === 2 ? 2 : 0;
  const span = (i: number) => look === "tile" ? i < large ? "col-span-3" : "col-span-2" : undefined;
  const gone = (i: number) => cn(CORNER, "border-transparent", span(i), look === "tile" && "aspect-square h-auto w-full");
  const items = <>
    {shots.map((shot, i) => <Thumbnail key={`${shot.src}:${i}`} {...shot} sticker={sticker} look={look} className={span(i)} />)}
    {Array.from({ length: missing }, (_, i) => <Placeholder key={`m${i}`} className={gone(shots.length + i)} />)}
    {more > 0 && <span className={cn("inline-flex h-16 items-center justify-center bg-muted/50 px-3 text-[12px] text-muted-foreground", gone(count - 1))}>{i18n.t("chat:trace.more", { count: more })}</span>}</>;
  if (look === "bare") return <div data-slot="user-pictures" className="flex max-w-full flex-wrap justify-end gap-1.5">{items}</div>;
  return <div data-slot="user-pictures" className={cn("grid max-w-full grid-cols-6 gap-1.5", count === large ? "w-[286px]" : "w-[366px]")}>{items}</div>;
}

const Files = ({ children }: { children: ReactNode }) => <div className="flex max-w-full flex-col items-[inherit] gap-1.5">{children}</div>;

/** Nothing but the links its cards stand for. */
function saidByCards(text: string, hide: string | undefined): boolean {
  return !!hide && !hide.split("\n").reduce((rest, url) => rest.replaceAll(url, ""), text).trim();
}

/** `side`: the owner's own on the right; a group's participants on the left. */
export function UserMessage({ side, body, reply, sessionId, onQuote, sent, sizes, local, children }: {
  side: "left" | "right"; body: string; reply?: ReplyContext; sessionId: string; onQuote?: () => void;
  /** Its pictures as this tab sent them (sent-pictures.ts). */ sent?: ReadonlyArray<SentPicture | undefined>;
  /** Its pictures' natural sizes (HistoryMessage.pictureSizes). */ sizes?: HistoryMessage["pictureSizes"];
  local?: LocalAttachments;
  /** Lays the pieces out: the last one is where the reactions go. */ children: (above: ReactNode, last: ReactNode) => ReactNode;
}) {
  useTranslation("chat");
  const [viewing, setViewing] = useState<string>();
  const hide = useHiddenLinks(body);
  const parts = useMemo(() => splitAttachments(body).filter((part) => part.kind !== "text" || (part.text.trim() && !saidByCards(part.text, hide))), [body, hide]);
  // In order, each once: the viewer knows a picture by its source.
  const pictures = useMemo(() => [...new Set(parts.flatMap((part) => part.kind === "images" ? part.paths.map((path) => mediaUrl(sessionId, path)) : []))], [parts, sessionId]);
  const pieces: ReactNode[] = [];
  const add = (piece: ReactNode) => { pieces.push(<Fragment key={pieces.length}>{piece}</Fragment>); };
  const firstText = parts.findIndex((part) => part.kind === "text");
  if (reply && firstText < 0) add(<Words text="" reply={reply} onQuote={onQuote} />);
  if (local?.ask) add(<AskCard ask={local.ask} className={CARD} />);
  if (local?.images?.length) add(<Pictures shots={local.images.map((src, i) => ({ src, sent: sent?.[i], local: true }))} />);
  if (local?.files.length) add(<Files>{local.files.map((file, i) => <FileCard key={i} name={file.name} size={file.size === undefined ? undefined : formatSize(file.size)} className={CARD} />)}</Files>);
  parts.forEach((part, i) => add(piece(part, i === firstText)));
  if (hide) add(<LinkCards text={body} className="my-0 max-w-full gap-1.5 [&_[data-link-card]>*]:rounded-[18px] [&_[data-link-card]>*]:bg-bubble [&>[data-link-card=loading]]:rounded-[18px] [&>[data-link-card=loading]]:bg-bubble" />);

  function piece(part: MessagePart, quotes: boolean): ReactNode {
    switch (part.kind) {
      case "text": return <Words text={part.text} hide={hide} reply={quotes ? reply : undefined} onQuote={onQuote} />;
      case "shelf": case "todo": return <AskCard ask={part} className={CARD} />;
      case "images": return <Pictures sticker={part.sticker} missing={part.missing} more={part.more} shots={part.paths.map((path, i) => {
        const src = mediaUrl(sessionId, path);
        return { src, sent: (part.paths.length === sent?.length ? sent[i] : undefined) ?? (sizes?.[path] && thumbSize(...sizes[path], part.sticker ? 140 : undefined)), onOpen: () => setViewing(src) };
      })} />;
      case "attachment": return part.files
        ? <Files>{part.files.map((file, i) => <FileCard key={`${file.name}:${i}`} name={file.name} size={file.size} className={CARD}
          url={file.path ? fileUrl(sessionId, file.path) : undefined} pdfUrl={file.path ? filePdfUrl(sessionId, file.path) : undefined} />)}</Files>
        : <span className={cn("inline-flex max-w-full items-center gap-2 bg-bubble px-4 py-2.5 text-[13px] text-muted-foreground", CORNER)}>
          <FileIcon className="size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" /><span className="min-w-0 wrap-anywhere">{part.names.length ? part.names.join(", ") : part.label}</span></span>;
      // What Tomo sent is in Tomo's own messages only.
      case "sent": case "sentFiles": return null;
    }
  }
  const above = pieces.slice(0, -1);
  return <>
    {children(above.length > 0 && <div data-slot="user-above" className={cn("mb-1.5 flex max-w-full flex-col gap-1.5", side === "right" ? "items-end" : "items-start")}>{above}</div>, pieces.at(-1))}
    <Lightbox src={viewing} pictures={pictures} onShow={setViewing} onClose={() => setViewing(undefined)} />
  </>;
}
