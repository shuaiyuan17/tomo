import { i18n } from "./i18n/index.js";
/**
 * Attachment markers tomo writes into transcripts for things sent from a
 * messaging channel (see src/channels/imageStore.ts, documentStore.ts,
 * fileStore.ts), e.g.
 *   [Sent an image, saved to: /…/memory/incoming-images/2026-11-14/123533_….png]
 *   [Sent 2 images, saved to: /a.png, /b.jpg; 1 still downloading — will follow …]
 *   [Sent a sticker, saved to: /…png; resend with STICKER:<saved path>]
 *   [Sent a document, saved to: /…/incoming-documents/…pdf]
 *   [Sent a file: notes.md (text/markdown, 1.2 KB) saved to /…/incoming-files/…; … Contents not attached …]
 *   [Sent a file: name.zip — saved to /…; … Contents not attached …]   (older form)
 * The UI shows images as thumbnails and other attachments as a named chip,
 * never the raw path.
 */
export type MessagePart =
  | { kind: "text"; text: string }
  | { kind: "images"; paths: string[]; sticker: boolean; missing: number; more: number }
  /**
   * `files`: each file's name and size, where the marker gives them (shown as
   * a card each), and where it was filed (`path`: the page opens it by that,
   * through the session's file route; the path itself is never shown).
   */
  | { kind: "attachment"; label: string; names: string[]; files?: InboundFile[] }
  /** Pictures the agent sent, by outgoing-store id; null: no longer available. */
  | { kind: "sent"; ids: (string | null)[] }
  /** Files (not pictures) the agent sent, by outgoing-store id: a download card each. */
  | { kind: "sentFiles"; files: SentFile[] };
export interface SentFile { id: string; name: string; size: number }
interface InboundFile { name: string; size?: string; path?: string }

/** Thumbnails shown per message; the rest are counted as "+N more". */
const MAX_IMAGES = 20;
const MARKER = /\[Sent (an image|a sticker|\d+ images|\d+ stickers|a document|\d+ documents|a file|\d+ files)([^\]]*)\]/g;
const count = (noun: string) => (/^\d+/.test(noun) ? Number.parseInt(noun, 10) : 1);
const fileName = (path: string) => path.replace(/^.*\//, "");

function savedPaths(rest: string): string[] {
  const list = /saved to:? ([^;]+?)(?:;|$|\s—|\. )/.exec(rest)?.[1];
  if (list === undefined) return [];
  return list.split(/,\s+/).map((p) => p.trim()).filter((p) => p.startsWith("/") || p.startsWith("~"));
}

/**
 * A Telegram document's name as sent, from the name it was stored under
 * (`HHMMSS_telegram_<chat>_<guid8>_<name>.<ext>`, documentStore.ts); any
 * other name as it is.
 */
export function documentName(stored: string): string {
  return /^\d{6}_telegram_-?[A-Za-z0-9-]+_[A-Za-z0-9]{1,8}_(.+\.[A-Za-z0-9]+)$/.exec(stored)?.[1] ?? stored;
}

/** Split a message into text and attachment parts (text keeps its own line breaks). */
export function splitAttachments(content: string): MessagePart[] {
  const parts: MessagePart[] = [];
  let last = 0;
  let shown = 0;
  for (const match of content.matchAll(MARKER)) {
    const [whole, noun, rest] = match;
    if (noun === undefined || rest === undefined) continue;
    const before = content.slice(last, match.index);
    if (before.trim()) parts.push({ kind: "text", text: before });
    last = match.index! + whole.length;
    if (/image|sticker/.test(noun)) {
      const all = savedPaths(rest);
      const paths = all.slice(0, Math.max(0, MAX_IMAGES - shown));
      shown += paths.length;
      const missing = Math.min(Math.max(0, count(noun) - all.length), Math.max(0, MAX_IMAGES - shown));
      shown += missing;
      parts.push({ kind: "images", paths, sticker: noun.includes("sticker"), missing, more: Math.max(0, count(noun) - paths.length - missing) });
    } else if (/document/.test(noun)) {
      const paths = savedPaths(rest);
      parts.push({ kind: "attachment", label: i18n.t("chat:file.documents", { count: count(noun) }), names: paths.map((path) => documentName(fileName(path))),
        ...(paths.length ? { files: paths.map((path) => ({ name: documentName(fileName(path)), path })) } : {}) });
    } else {
      // fileStore's notice: "<name> (<type>, <size>) saved to …"; the name is sanitised to [A-Za-z0-9._-].
      const files = [...rest.matchAll(/(?:^:\s*|;\s*)([A-Za-z0-9._-]+) \((?:[^()]*), ([^(),]+)\)(?: saved to (\/.+?)(?=; |\. Contents |\. Nothing |\.?$))?/g)]
        .flatMap(([, name, size, path]) => name === undefined || size === undefined ? [] : [{ name, size: size.trim(), ...(path ? { path } : {}) }]);
      const names = files.length ? files.map((file) => file.name)
        : [...rest.matchAll(/(?:^:\s*|;\s*)([^;—]+?)\s+—/g)].map((m) => m[1]?.trim() ?? "").filter(Boolean);
      parts.push({ kind: "attachment", label: i18n.t("chat:file.files", { count: count(noun) }), names, ...(files.length ? { files } : {}) });
    }
  }
  const after = content.slice(last);
  if (after.trim() || !parts.length) parts.push({ kind: "text", text: parts.length ? after.replace(/^\s+/, "") : after });
  return parts;
}

/**
 * The server rewrites each picture the agent sent (`MEDIA:<path>`,
 * `STICKER:<path>`) to `MEDIA:web:<id>`, any other file to
 * `MEDIA:web:file:<id>:<bytes>:<name>`, or `MEDIA:web:gone` when it was
 * never filed (an older message). Consecutive pictures form one row of
 * thumbnails, consecutive files one row of cards; the text between is parsed
 * as usual. (Every MEDIA: tag of a message is rewritten, so the model cannot
 * write a token of its own.)
 */
const SENT_TOKEN = /MEDIA:web:(?:([a-f0-9]{32})|gone|file:([a-f0-9]{32}):(\d{1,12}):([A-Za-z0-9._-]{1,120}))(?![A-Za-z0-9_-])/g;
export function splitMessage(content: string): MessagePart[] {
  const parts: MessagePart[] = [];
  let run: MessagePart & { kind: "sent" | "sentFiles" } | null = null;
  let last = 0;
  const flush = () => { if (run) parts.push(run); run = null; };
  const text = (chunk: string) => {
    if (!chunk.trim()) return;
    flush();
    parts.push(...splitAttachments(chunk.replace(/^[ \t]*\n/, "").replace(/\n[ \t]*$/, "")));
  };
  for (const match of content.matchAll(SENT_TOKEN)) {
    text(content.slice(last, match.index));
    const [token, picture, fileId, bytes, name] = match;
    last = match.index! + token.length;
    if (fileId && name) {
      if (run?.kind !== "sentFiles") { flush(); run = { kind: "sentFiles", files: [] }; }
      run.files.push({ id: fileId, size: Number(bytes), name });
    } else {
      if (run?.kind !== "sent") { flush(); run = { kind: "sent", ids: [] }; }
      run.ids.push(picture ?? null);
    }
  }
  if (!parts.length && !run) return splitAttachments(content);
  text(content.slice(last));
  flush();
  return parts;
}

/**
 * How much of a text file a preview shows; past it, the preview says so and
 * offers the download.
 */
export const PREVIEW_LIMIT = 512 * 1024;
const MARKDOWN_NAME = /\.(?:md|markdown|mdown|mkd)$/i;
const TEXT_NAME = /\.(?:txt|text|log|csv|tsv|json|jsonl|ndjson|ya?ml|toml|ini|cfg|conf|xml|html?|css|scss|s?js|mjs|cjs|tsx?|jsx|py|rb|go|rs|swift|kt|kts|java|c|h|cc|cpp|hpp|m|mm|cs|php|pl|lua|r|sh|zsh|bash|fish|sql|diff|patch|env|example|gitignore|srt|vtt)$/i;
/** Text files known by their whole name. */
const TEXT_FILE = /^(?:Dockerfile|Makefile|Procfile|Gemfile|README|LICENSE|CHANGELOG)$/i;
export type PreviewKind = "markdown" | "text" | "pdf";
/**
 * How a file opens in the page, by its name (the stores keep no type):
 * Markdown rendered, other text as plain monospaced text, a PDF in the
 * browser's own viewer. Anything else (undefined) is downloaded.
 */
export function previewKind(name: string): PreviewKind | undefined {
  if (MARKDOWN_NAME.test(name)) return "markdown";
  if (TEXT_NAME.test(name) || TEXT_FILE.test(name)) return "text";
  if (/\.pdf$/i.test(name)) return "pdf";
  return undefined;
}

/**
 * A text file's beginning for a preview: at most PREVIEW_LIMIT bytes, decoded
 * as UTF-8 (a character cut at the limit is dropped).
 */
export function previewText(bytes: Uint8Array): { text: string; truncated: boolean } {
  const truncated = bytes.length > PREVIEW_LIMIT;
  const text = new TextDecoder().decode(truncated ? bytes.subarray(0, PREVIEW_LIMIT) : bytes);
  return { text: truncated ? text.replace(/\uFFFD+$/, "") : text, truncated };
}
