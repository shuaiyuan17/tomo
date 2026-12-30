/**
 * WebP files cut short, taken out of a model call. OpenCode decodes a picture
 * before it stores it, but its decoder accepts a lossy or animated WebP whose
 * end is missing. A provider may refuse such a picture, and since it stays in
 * the stored history, every later request would be refused with it. Done per
 * call and not when a picture arrives: this covers every source (a message, a
 * tool, a `read`) and a conversation that already holds one.
 */
import { isRecord } from "../../is-record.js";

const OMITTED = "[1 image omitted: the file is cut short and cannot be decoded.]";

/** Whether base64 `data` is a WebP shorter than its own header says. One missing byte is let pass: it may be only the padding of an odd-sized chunk, and the Anthropic API reads a picture without it. */
function isCutShortWebp(data: string): boolean {
  const head = Buffer.from(data.slice(0, 16), "base64");
  if (head.length < 12 || head.toString("latin1", 0, 4) !== "RIFF" || head.toString("latin1", 8, 12) !== "WEBP") return false;
  return Buffer.byteLength(data, "base64") + 1 < head.readUInt32LE(4) + 8;
}

/** The base64 of a picture as OpenCode holds it: a `media` part of a message, or a `file` in a tool result. */
function pictureData(part: Record<string, unknown>): string | undefined {
  if (part.type === "media" && isRecord(part.media) && isRecord(part.media.source)) {
    return typeof part.media.source.data === "string" ? part.media.source.data : undefined;
  }
  if (part.type === "file" && typeof part.uri === "string") return /^data:[^,]*;base64,/.test(part.uri) ? part.uri.slice(part.uri.indexOf(",") + 1) : undefined;
  return undefined;
}

function replaced(part: unknown): unknown {
  if (!isRecord(part)) return part;
  if (part.type === "tool-result" && isRecord(part.result) && Array.isArray(part.result.value)) {
    const value = replacedAll(part.result.value);
    return value === part.result.value ? part : { ...part, result: { ...part.result, value } };
  }
  const data = pictureData(part);
  return data !== undefined && isCutShortWebp(data) ? { type: "text", text: OMITTED } : part;
}

/** The same array when nothing changes. */
function replacedAll(parts: unknown[]): unknown[] {
  const next = parts.map(replaced);
  return next.some((part, i) => part !== parts[i]) ? next : parts;
}

/** `messages` with each picture cut short replaced by a line saying so. The messages given are not changed. */
export function withoutCutShortImages(messages: readonly unknown[]): unknown[] {
  return messages.map((message) => {
    if (!isRecord(message) || !Array.isArray(message.content)) return message;
    const content = replacedAll(message.content);
    return content === message.content ? message : { ...message, content };
  });
}
