import { sniffImageType } from "../image-type.js";

/**
 * What a fetched picture or sound must be before the page gets it: one of a
 * few types, by its bytes (never its header alone), within a byte limit and,
 * for a picture, within a size a browser decodes cheaply (a small PNG can
 * declare a huge canvas).
 */

export const IMAGE_MAX_BYTES = 3 * 1024 * 1024;
export const IMAGE_MAX_SIDE = 4096;
export const IMAGE_MAX_PIXELS = 4096 * 4096;
export const AUDIO_MAX_BYTES = 4 * 1024 * 1024;

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export const acceptImage = (type: string) => IMAGE_TYPES.has(type) || type === "image/jpg" || type === "application/octet-stream" || type === "binary/octet-stream";
export const acceptAudio = (type: string) => /^audio\/(?:mp4|x-m4a|x-m4p|m4a|aac|mpeg|mp3)$/.test(type) || type === "application/octet-stream" || type === "binary/octet-stream";

/** The picture's type when it is one served, of a size allowed; undefined otherwise. */
export function checkedImage(bytes: Buffer): string | undefined {
  const type = sniffImageType(bytes);
  if (!type || !IMAGE_TYPES.has(type)) return undefined;
  const size = imageSize(bytes, type);
  if (!size || size.width < 1 || size.height < 1) return undefined;
  if (size.width > IMAGE_MAX_SIDE || size.height > IMAGE_MAX_SIDE || size.width * size.height > IMAGE_MAX_PIXELS) return undefined;
  return type;
}

/** The sound's type when it is an MPEG-4 audio file or an MP3; undefined otherwise. */
export function checkedAudio(bytes: Buffer): string | undefined {
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString("latin1") === "ftyp" && /^(M4A |M4B |mp42|mp41|isom|iso[2-6]|dash)$/.test(bytes.subarray(8, 12).toString("latin1"))) return "audio/mp4";
  if (bytes.length >= 3 && bytes.subarray(0, 3).toString("latin1") === "ID3") return "audio/mpeg";
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return "audio/mpeg";
  return undefined;
}

/** Width and height from the header of a PNG, JPEG, GIF or WebP. */
export function imageSize(b: Buffer, type: string): { width: number; height: number } | undefined {
  if (type === "image/png") return b.length >= 24 ? { width: b.readUInt32BE(16), height: b.readUInt32BE(20) } : undefined;
  if (type === "image/gif") return b.length >= 10 ? { width: b.readUInt16LE(6), height: b.readUInt16LE(8) } : undefined;
  if (type === "image/webp") {
    if (b.length < 30) return undefined;
    const chunk = b.subarray(12, 16).toString("latin1");
    if (chunk === "VP8 ") return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
    if (chunk === "VP8L") { const bits = b.readUInt32LE(21); return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }; }
    if (chunk === "VP8X") return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
    return undefined;
  }
  if (type === "image/jpeg") {
    let at = 2;
    while (at + 9 < b.length) {
      if (b[at] !== 0xff) { at++; continue; }
      const marker = b[at + 1];
      if (marker === 0xff) { at++; continue; }
      // Start of frame (baseline, progressive, …), not DHT / JPG / DAC.
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { width: b.readUInt16BE(at + 7), height: b.readUInt16BE(at + 5) };
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { at += 2; continue; }
      at += 2 + b.readUInt16BE(at + 2);
    }
    return undefined;
  }
  return undefined;
}
