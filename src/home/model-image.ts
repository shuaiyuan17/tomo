import { MODEL_LIMITS } from "./model-limits.js";

/**
 * An image inside a model, sized by its own header and never decoded here.
 * No Buffer and no fs: model.ts uses this on the server, and the page's
 * reader (web/src/home/three/models.ts) before it hands an image to the
 * browser.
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
/** Why an image of this size cannot be in a model; undefined when it can. `pixels`: those of the model's images before it. */
export function imageOver(size: { width: number; height: number }, pixels: number): string | undefined {
  const side = Math.max(size.width, size.height), total = pixels + size.width * size.height;
  if (side > MODEL_LIMITS.imageSide) return `an image in it is ${size.width}×${size.height} pixels, ${side - MODEL_LIMITS.imageSide} over the ${MODEL_LIMITS.imageSide} a side can be; make it smaller before exporting`;
  if (total > MODEL_LIMITS.imagePixels) return `its images come to ${total} pixels together, ${total - MODEL_LIMITS.imagePixels} over the ${MODEL_LIMITS.imagePixels} a model's images can have; use fewer or smaller images`;
  return undefined;
}

/**
 * The textures a model is drawn with, and the image behind each: those a
 * material names as its colour (`baseColorTexture`) or its glow
 * (`emissiveTexture`), in the order the materials name them, each once.
 * These are the only images ever decoded. The one place that says so: the
 * server counts and sizes exactly these, and the page's reader decodes
 * exactly these, so the two cannot come apart. `image` is -1 when the file
 * does not say which image a texture shows.
 *
 * An image no material draws this way (a normal map, a metal map, one
 * nothing names) is never read, sized or decoded by anyone: it is bytes in
 * the file, held only by the file's size limit.
 */
export function drawnTextures(json: Readonly<Record<string, unknown>>): Array<{ texture: number; image: number }> {
  const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
  const index = (value: unknown): number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : -1;
  const textures = Array.isArray(json.textures) ? json.textures as unknown[] : [];
  const found = new Map<number, number>();
  for (const material of Array.isArray(json.materials) ? json.materials as unknown[] : []) {
    if (!isObject(material)) continue;
    const pbr = isObject(material.pbrMetallicRoughness) ? material.pbrMetallicRoughness : {};
    for (const slot of [pbr.baseColorTexture, material.emissiveTexture]) {
      if (!isObject(slot) || found.has(index(slot.index))) continue;
      const texture: unknown = textures[index(slot.index)];
      found.set(index(slot.index), isObject(texture) ? index(texture.source) : -1);
    }
  }
  return [...found].map(([texture, image]) => ({ texture, image }));
}
