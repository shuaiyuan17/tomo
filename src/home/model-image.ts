import { MODEL_LIMITS } from "./model-limits.js";

/**
 * The images inside a model: which of them are drawn, and how large those
 * may be (their size is read by image-size.ts). No Buffer and no fs: model.ts
 * uses this on the server, and the page's reader
 * (web/src/home/three/models.ts) before it hands an image to the browser.
 */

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
