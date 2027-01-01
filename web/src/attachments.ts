import { i18n } from "./i18n/index.js";
/**
 * Attachment markers a channel writes into transcripts (src/channels/imageStore.ts, documentStore.ts,
 * fileStore.ts), e.g. `[Sent 2 images, saved to: /a.png, /b.jpg; …]`, `[Sent a file: notes.md
 * (text/markdown, 1.2 KB) saved to /…; …]`. The UI never shows the raw path.
 */
export type MessagePart =
  | { kind: "text"; text: string }
  | { kind: "images"; paths: string[]; sticker: boolean; missing: number; more: number }
  /** `files[].path`: opened through the session's file route, never shown. */
  | { kind: "attachment"; label: string; names: string[]; files?: InboundFile[] }
  /** Pictures the agent sent, by outgoing-store id; null: no longer available. */
  | { kind: "sent"; ids: (string | null)[] }
  | { kind: "sentFiles"; files: SentFile[] }
  /** The Shelf file a message asked about (src/shelf/ask.ts formatShelfMarker): opened on the Shelf. */
  | { kind: "shelf"; path: string; title: string }
  /** The todo it asked about (src/channels/todo-ask.ts formatTodoMarker). */
  | { kind: "todo"; todo: string; title: string };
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

/** From the stored name `HHMMSS_telegram_<chat>_<guid8>_<name>.<ext>` (documentStore.ts); any other name as it is. */
export function documentName(stored: string): string {
  return /^\d{6}_telegram_-?[A-Za-z0-9-]+_[A-Za-z0-9]{1,8}_(.+\.[A-Za-z0-9]+)$/.exec(stored)?.[1] ?? stored;
}

/** `[Asking about a Shelf file: "<title>" (shelf:<encoded path>) at …]`, leading the message. */
const SHELF_MARKER = /^\s*\[Asking about a Shelf file: "([^"\]]*)" \(shelf:([^)\s\]]+)\)[^\]]*\]\s*/;
/** `[Asking about a todo: "<title>" (todo:<id>), …]`, likewise. */
const TODO_MARKER = /^\s*\[Asking about a todo: "([^"\]]*)" \(todo:(t-\d+)\)[^\]]*\]\s*/;
const FULLWIDTH: Record<string, string> = { "［": "[", "］": "]", "＜": "<", "＞": ">" };

const shownTitle = (title: string) => title.replace(/[［］＜＞]/g, (c) => FULLWIDTH[c] ?? c);

function askPart(content: string): { part: MessagePart; rest: string } | undefined {
  const todo = TODO_MARKER.exec(content);
  if (todo) return { part: { kind: "todo", todo: todo[2]!, title: shownTitle(todo[1]!) }, rest: content.slice(todo[0].length) };
  const match = SHELF_MARKER.exec(content);
  if (!match) return undefined;
  let path: string;
  try { path = match[2]!.split("/").map(decodeURIComponent).join("/"); } catch { return undefined; }
  return { part: { kind: "shelf", path, title: shownTitle(match[1]!) }, rest: content.slice(match[0].length) };
}

export function splitAttachments(content: string): MessagePart[] {
  const asked = askPart(content);
  if (asked) return [asked.part, ...(asked.rest.trim() ? splitAttachments(asked.rest) : [])];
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
      // fileStore's notice: "<name> (<type>, <size>) saved to …" or "… NOT …". The name (displayAttachmentFilename) holds no
      // ";", "/" or square bracket, but may hold spaces, parentheses and a status's own words ("a (b, 1 KB) NOT saved.pdf"): it
      // is taken as long as it can be, so it ends at the notice's last "(type, size)" that a status follows, in its whole wording.
      const files = [...rest.matchAll(/(?:^:\s*|;\s*)([^;]+) \((?:[^()]*), ([^(),]+)\)(?: saved to (\/.+?)(?=; |\. Contents |\. Nothing |\.?$)| NOT (?:saved|here yet) — )/g)]
        .flatMap(([, name, size, path]) => name === undefined || size === undefined ? [] : [{ name: shownTitle(name), size: size.trim(), ...(path ? { path } : {}) }]);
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
 * The server rewrites every MEDIA:/STICKER: tag (so the model cannot write a token of its own) to
 * `MEDIA:web:<id>`, `MEDIA:web:file:<id>:<bytes>:<name>`, or `MEDIA:web:gone` when never filed.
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

export const PREVIEW_LIMIT = 512 * 1024;
const MARKDOWN_NAME = /\.(?:md|markdown|mdown|mkd)$/i;
const TEXT_NAME = /\.(?:txt|text|log|csv|tsv|json|jsonl|ndjson|ya?ml|toml|ini|cfg|conf|xml|html?|css|scss|s?js|mjs|cjs|tsx?|jsx|py|rb|go|rs|swift|kt|kts|java|c|h|cc|cpp|hpp|m|mm|cs|php|pl|lua|r|sh|zsh|bash|fish|sql|diff|patch|env|example|gitignore|srt|vtt)$/i;
/** Text files known by their whole name. */
const TEXT_FILE = /^(?:Dockerfile|Makefile|Procfile|Gemfile|README|LICENSE|CHANGELOG)$/i;
export type PreviewKind = "markdown" | "text" | "pdf";
/** By name (the stores keep no type); undefined: downloaded. */
export function previewKind(name: string): PreviewKind | undefined {
  if (MARKDOWN_NAME.test(name)) return "markdown";
  if (TEXT_NAME.test(name) || TEXT_FILE.test(name)) return "text";
  if (/\.pdf$/i.test(name)) return "pdf";
  return undefined;
}

/** A character cut at the limit is dropped. */
export function previewText(bytes: Uint8Array): { text: string; truncated: boolean } {
  const truncated = bytes.length > PREVIEW_LIMIT;
  const text = new TextDecoder().decode(truncated ? bytes.subarray(0, PREVIEW_LIMIT) : bytes);
  return { text: truncated ? text.replace(/\uFFFD+$/, "") : text, truncated };
}
