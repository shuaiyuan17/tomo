/**
 * The limits on 3D models in the home (model.ts judges a file by them, the
 * page's reader holds them again), the glTF extensions that are read, and
 * the size in pixels a hung picture may have.
 * On their own, with nothing else in the module: the page loads these few
 * numbers with the room, and everything else about models only on demand.
 */

/**
 * Every limit on models, in one place. Starting values chosen to be small;
 * none was measured on a phone.
 */
export const MODEL_LIMITS = {
  /** One model file. */
  fileBytes: 2 * 1024 * 1024,
  /** One model, as it is drawn once. */
  triangles: 20_000,
  /** Every different model file a scene places, together. */
  roomBytes: 6 * 1024 * 1024,
  /** Every placed model together, each counted as often as it is placed. */
  roomTriangles: 50_000,
  /**
   * Pieces of one model: every primitive of every mesh, once for each node
   * that shows it. Each is drawn on its own (twice, with the shadow), and
   * that costs far more than its triangles do. `nodes` does not bound it: a
   * node's mesh may hold any number of primitives.
   */
  pieces: 100,
  /** The pieces of every placed model together, each placement counted. */
  roomPieces: 300,
  /**
   * Points (vertices) of one model: the POSITION entries of every piece,
   * summed. A piece is read with all the points its accessor holds, however
   * few its triangles use, so this is what the read costs in memory. Three
   * times `triangles`: what that many triangles need when no point is shared.
   */
  vertices: 60_000,
  /** The points of every placed model together, each placement counted. */
  roomVertices: 150_000,
  /** The longer side of an image a model is drawn with (model-image.ts drawnTextures), in pixels, read from the image's own header. */
  imageSide: 2_048,
  /** The pixels of all the images one model is drawn with (two at the full side, or eight at 1024). Decoded, each pixel is four bytes. An image that is not drawn is never decoded and counts only as bytes of the file. */
  imagePixels: 2 * 2_048 * 2_048,
  /** The image pixels of every different model file a scene places, together. */
  roomImagePixels: 4 * 2_048 * 2_048,
  /** The most of an embedded image read to find its size. */
  imageHeadBytes: 256 * 1024,
  /** The JSON chunk (what is read and parsed to judge a file). */
  jsonBytes: 256 * 1024,
  /** Images inside one model. */
  images: 8,
  /** Nodes followed in one model. */
  nodes: 2_000,
  /** The longest side of a model's own bounding box, in its own units. */
  extent: 1_000,
} as const;

/** The one extension the page's reader acts on (web/src/home/three/models.ts): a single number, how strongly a material glows. */
export const MODEL_EXTENSIONS: readonly string[] = ["KHR_materials_emissive_strength"];

/**
 * A picture hung in the room (`home/assets/<name>`, PNG, JPEG or WebP; an
 * SVG has no pixels of its own and is drawn at the size it is shown).
 * Provisional, like the limits above: not measured on a phone.
 */
export const PICTURE_LIMITS = {
  /**
   * The longer side, in pixels, read from the picture's own header. A
   * picture is drawn at 1024 at most, but the browser decodes it whole
   * first, four bytes a pixel: at this side, 64 MiB at most. Twice the side
   * of a model's image, so a photo as a phone or a camera saves it small
   * enough to be a picture at all (files.ts MAX_ASSET_BYTES) still passes.
   */
  side: 4_096,
  /** The most of a picture read to find its size (a JPEG's comes after its EXIF block and preview). */
  headBytes: 256 * 1024,
} as const;
