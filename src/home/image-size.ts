import { PICTURE_LIMITS } from "./model-limits.js";

/**
 * An image's size in pixels by its own header, never by decoding it, and
 * what that means for a hung picture. No Buffer and no fs: the server uses
 * this (files.ts for pictures, model.ts for a model's images), and so does
 * the page, before it hands a picture or a model's image to the browser. On
 * its own, apart from what only models need: the page loads this with the
 * room, for pictures.
 */

/**
 * A PNG's, JPEG's or WebP's kind and size in pixels, from its first bytes,
 * without decoding it; undefined when they do not say. No Buffer: the page's
 * reader uses it too, before it hands an image to the browser.
 */
export function imagePixelSize(bytes: Uint8Array): { type: string; width: number; height: number } | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = (at: number, length: number): string => String.fromCharCode(...bytes.subarray(at, at + length));
  try {
    const found = view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a && text(12, 4) === "IHDR" ? { type: "image/png", width: view.getUint32(16), height: view.getUint32(20) }
      : view.getUint16(0) === 0xffd8 ? jpegSize(view)
      : text(0, 4) === "RIFF" && text(8, 4) === "WEBP" ? webpSize(view, text(12, 4)) : undefined;
    return found && found.width > 0 && found.height > 0 ? found : undefined;
  } catch { return undefined; } // Cut short: a read past the end throws.
}
function jpegSize(view: DataView): { type: string; width: number; height: number } | undefined {
  for (let at = 2; ;) {
    if (view.getUint8(at) !== 0xff) return undefined;
    const marker = view.getUint8(at + 1);
    if (marker === 0xff) { at++; continue; }
    // Markers that stand alone, with no length after them.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { at += 2; continue; }
    // SOF0 to SOF15, less the three in that range that are not frames (DHT, JPG, DAC).
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { type: "image/jpeg", height: view.getUint16(at + 5), width: view.getUint16(at + 7) };
    at += 2 + view.getUint16(at + 2);
  }
}
function webpSize(view: DataView, form: string): { type: string; width: number; height: number } | undefined {
  const u24 = (at: number): number => view.getUint16(at, true) + view.getUint8(at + 2) * 65536;
  if (form === "VP8X") return { type: "image/webp", width: u24(24) + 1, height: u24(27) + 1 };
  if (form === "VP8L") { const bits = view.getUint32(21, true); return { type: "image/webp", width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }; }
  return form === "VP8 " ? { type: "image/webp", width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff } : undefined;
}
/**
 * Why a hung picture (a PNG, JPEG or WebP whose first bytes are `head`) cannot
 * be used, by its own header and without decoding it; undefined when it can.
 * A clause that follows "it cannot be used:". The server says it to Tomo; the
 * page asks the same question before it hands a picture to the browser.
 */
export function pictureRefusal(head: Uint8Array): string | undefined {
  const size = imagePixelSize(head);
  if (!size) return "its header does not give its size in pixels (it is cut off or damaged); save it again as a plain PNG, JPEG or WebP";
  const side = Math.max(size.width, size.height);
  if (side > PICTURE_LIMITS.side) return `it is ${size.width}×${size.height} pixels, ${side - PICTURE_LIMITS.side} over the ${PICTURE_LIMITS.side} a side of a picture can be; make it smaller (the room draws it at 1024 at most)`;
  return undefined;
}
