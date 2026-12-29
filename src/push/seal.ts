import { createCipheriv, randomBytes } from "node:crypto";

/**
 * What a notification says, sealed for one phone. The relay and Apple only
 * see the sealed form; the app's notification extension opens it with the key
 * it registered. The format is shared with the iOS app: change both or neither.
 */
type PushKind = "message" | "waiting";
export interface PushNote {
  kind: PushKind;
  body: string;
  title?: string;
  /** The task a `waiting` note is about (`s12`). */
  task?: string;
  /** The space a `message` note was said in, as its web session id; absent: the owner's own conversation. */
  space?: string;
}

const BODY_MAX_BYTES = 1200;
const TITLE_MAX_BYTES = 120;
/** The relay refuses more (Apple takes 4096 bytes for the whole notification). */
export const ENC_MAX_CHARS = 2800;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const PLAIN_MAX_BYTES = (ENC_MAX_CHARS / 4) * 3 - NONCE_BYTES - TAG_BYTES;

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** At most `maxBytes` of UTF-8, never through a character as a reader sees it; `…` when something was cut. */
export function clip(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  const room = maxBytes - Buffer.byteLength("…");
  let kept = "";
  let bytes = 0;
  // Every character takes a byte or more: no need to segment past `maxBytes` units.
  for (const { segment } of segmenter.segment(text.slice(0, maxBytes + 64))) {
    const size = Buffer.byteLength(segment);
    if (bytes + size > room) break;
    kept += segment;
    bytes += size;
  }
  return `${kept.trimEnd()}…`;
}

/** Markdown as a lock screen should show it: the words, without the marks. Only as much of it as could be shown. */
export function withoutMarkdown(text: string): string {
  return text.slice(0, BODY_MAX_BYTES * 5)
    .replace(/^[ \t]*(?:`{3,}|~{3,})[^\n]*$/gm, "")
    .replace(/^[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)*\|?[ \t]*$/gm, "")
    .replace(/^[ \t]*([*_])(?:[ \t]*\1){2,}[ \t]*$/gm, "")
    .replace(/!?\[([^\]\n]*)\]\((?:[^()\s]|\([^()]*\))+(?:[ \t]+"[^"\n]*")?\)/g, "$1")
    .replace(/<(https?:\/\/[^\s>]+)>/g, "$1")
    .replace(/^[ \t]*(?:>[ \t]?)+/gm, "")
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
    .replace(/^([ \t]*)[*+-][ \t]+(?:\[[ xX]\][ \t]+)?/gm, "$1• ")
    .replace(/(`+)([^`\n]+)\1/g, "$2")
    .replace(/(\*\*|~~)(?=\S)([^\n]*?\S)\1/g, "$2")
    .replace(/(?<![\p{L}\p{N}_])__(?=\S)([^\n]*?\S)__(?![\p{L}\p{N}_])/gu, "$1")
    .replace(/(?<![\p{L}\p{N}*])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![\p{L}\p{N}*])/gu, "$1")
    .replace(/(?<![\p{L}\p{N}_])_(?=[^\s_])([^_\n]*?[^\s_])_(?![\p{L}\p{N}_])/gu, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function plaintext(note: PushNote, at: number, bodyBytes: number): Buffer {
  return Buffer.from(JSON.stringify({
    v: 1, ts: Math.floor(at / 1000), body: clip(note.body, bodyBytes),
    ...(note.title ? { title: clip(note.title, TITLE_MAX_BYTES) } : {}),
    ...(note.task ? { task: note.task } : {}),
    ...(note.space ? { space: note.space } : {}),
  }));
}

/** base64 of nonce, ciphertext and tag in one: CryptoKit's `AES.GCM.SealedBox(combined:)`. `nonce` only for a test vector. */
export function seal(note: PushNote, device: { kid: string; key: string }, at: number, nonce: Buffer = randomBytes(NONCE_BYTES)): string {
  // Quotes and newlines take more room in JSON than they do as text.
  let bodyBytes = BODY_MAX_BYTES;
  let plain = plaintext(note, at, bodyBytes);
  while (plain.length > PLAIN_MAX_BYTES && bodyBytes > 100) {
    bodyBytes = Math.floor(bodyBytes * 0.8);
    plain = plaintext(note, at, bodyBytes);
  }
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(device.key, "base64"), nonce);
  cipher.setAAD(Buffer.from(`tomo-push/1|${note.kind}|${device.kid}`, "utf8"));
  const sealed = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([nonce, sealed, cipher.getAuthTag()]).toString("base64");
}
