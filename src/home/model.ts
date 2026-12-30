/**
 * A 3D model file (`home/assets/<name>.glb`) as the home accepts it, judged
 * from its header and JSON chunk alone: the binary chunk (vertices, images)
 * is never read here, and nothing of the file but the numbers below leaves
 * this module. Pure: no fs, no logger (it runs in the web process too).
 *
 * A model is data like the rest of the scene. It must hold everything it
 * draws (no `uri` anywhere, so nothing is ever fetched for it), and use no
 * glTF extension outside MODEL_EXTENSIONS: an extension is refused, not
 * skipped, because skipping one draws something other than what the file
 * says (or nothing: compressed geometry), and a refusal names it so the file
 * can be exported again without it. The page reads it with a reader of its
 * own that has no other path (web/src/home/three/models.ts). Animations,
 * skins, morph targets and cameras are not read: the model stands still.
 */

import { imagePixelSize } from "./image-size.js";
import { drawnTextures, imageOver } from "./model-image.js";
import { MODEL_EXTENSIONS, MODEL_LIMITS } from "./model-limits.js";

export { MODEL_EXTENSIONS, MODEL_LIMITS };

/** The most of a file's start `inspectGlb` needs: the header, the JSON chunk, and the header of the chunk after it. */
export const MODEL_HEAD_BYTES = 12 + 8 + MODEL_LIMITS.jsonBytes + 8;

const IMAGE_TYPES: readonly string[] = ["image/png", "image/jpeg", "image/webp"];

type Vec3 = [number, number, number];
/** All the home keeps of a model. */
export interface HomeModelMeta {
  /** The file's size. */
  bytes: number;
  /** Triangles drawn when it is placed once. */
  triangles: number;
  /** Pieces drawn on their own when it is placed once (MODEL_LIMITS.pieces). */
  pieces: number;
  /** Points read for it (MODEL_LIMITS.vertices). */
  vertices: number;
  /** Pixels of the images inside it, by their headers. */
  pixels: number;
  /** Its bounding box [width, height, depth] in its own units (metres, by glTF's rule), before `scale`. */
  size: Vec3;
  /** That box's lowest corner, in the model's own frame: the page moves the model so its base centre is the part's `at`. */
  min: Vec3;
}
/** A model the served scene draws, as the page gets it: the numbers, and a token that changes when the file does. */
export interface ServedModel extends HomeModelMeta { version: string }
export type ModelInspection = { ok: true; model: HomeModelMeta } | { ok: false; reason: string };

/** Bytes of the file from `offset`, at most `length` of them (fewer at its end): how an embedded image's header is reached without reading the file whole. */
export type ReadAt = (offset: number, length: number) => Uint8Array;

const GLB_MAGIC = 0x46546c67, CHUNK_JSON = 0x4e4f534a, CHUNK_BIN = 0x004e4942;

const kib = (bytes: number): string => `${Math.ceil(bytes / 1024)} KiB`;
/** "1.5 MiB", or "340 KiB" under one. */
export function mib(bytes: number): string { return bytes < 1024 * 1024 ? kib(bytes) : `${Math.round(bytes / (1024 * 1024) * 100) / 100} MiB`; }
const refuse = (reason: string): ModelInspection => ({ ok: false, reason });
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const count = (value: unknown): number | undefined => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

/**
 * Judges a model from `head`, the first MODEL_HEAD_BYTES of the file (all of
 * it when it is shorter), and the file's size. A reason is one clause that
 * follows "it cannot be used:".
 */
export function inspectGlb(head: Uint8Array, fileSize: number, read: ReadAt = (offset, length) => head.subarray(offset, offset + length)): ModelInspection {
  if (fileSize > MODEL_LIMITS.fileBytes) return refuse(`it is ${mib(fileSize)}, ${kib(fileSize - MODEL_LIMITS.fileBytes)} over the ${mib(MODEL_LIMITS.fileBytes)} a model file can be`);
  if (head.length < 20 || fileSize < 20) return refuse("it is too short to be a glb file (it may be cut off)");
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  if (view.getUint32(0, true) !== GLB_MAGIC) return refuse("it is not a glb file (a binary glTF starts with the letters glTF); a .gltf with files beside it, or another format, must be exported as one .glb");
  if (view.getUint32(4, true) !== 2) return refuse("it is not glTF version 2, the only one read");
  const declared = view.getUint32(8, true);
  if (declared !== fileSize) return refuse(`its header says ${declared} bytes but the file has ${fileSize}; it is cut off or damaged`);
  const jsonLength = view.getUint32(12, true);
  if (view.getUint32(16, true) !== CHUNK_JSON) return refuse("its first chunk is not the JSON chunk; it is damaged");
  if (jsonLength > MODEL_LIMITS.jsonBytes) return refuse(`its JSON chunk is ${kib(jsonLength)}, ${kib(jsonLength - MODEL_LIMITS.jsonBytes)} over the ${kib(MODEL_LIMITS.jsonBytes)} read; a model with fewer nodes and no animation data is smaller`);
  const jsonEnd = 20 + jsonLength;
  if (jsonEnd > fileSize || jsonEnd > head.length) return refuse("its JSON chunk runs past the end of the file; it is cut off or damaged");
  let binLength = 0;
  if (jsonEnd < fileSize) {
    if (jsonEnd + 8 > fileSize || jsonEnd + 8 > head.length) return refuse("it ends in the middle of a chunk; it is cut off or damaged");
    binLength = view.getUint32(jsonEnd, true);
    if (view.getUint32(jsonEnd + 4, true) !== CHUNK_BIN) return refuse("its second chunk is not the binary chunk; it is damaged");
    if (jsonEnd + 8 + binLength > fileSize) return refuse("its binary chunk runs past the end of the file; it is cut off or damaged");
  }
  let json: unknown;
  // Never the parser's message: it quotes the file.
  try { json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(head.subarray(20, jsonEnd))); }
  catch { return refuse("its JSON chunk is not valid JSON; it is damaged"); }
  if (!isObject(json)) return refuse("its JSON chunk is not a glTF document; it is damaged");
  return inspectDocument(json, binLength, fileSize, (offset, length) => read(jsonEnd + 8 + offset, length));
}

/**
 * Extension names a reason may say. A reason goes to Tomo, and nothing of a
 * file's own choosing may: a name off this list is only counted.
 */
const NAMEABLE = new Set(["KHR_draco_mesh_compression", "EXT_meshopt_compression", "KHR_mesh_quantization", "KHR_texture_basisu", "KHR_texture_transform",
  "EXT_texture_webp", "EXT_texture_avif", "KHR_lights_punctual", "EXT_mesh_gpu_instancing", "KHR_materials_unlit", "KHR_materials_variants", "KHR_materials_clearcoat",
  "KHR_materials_ior", "KHR_materials_specular", "KHR_materials_sheen", "KHR_materials_transmission", "KHR_materials_volume", "KHR_materials_iridescence",
  "KHR_materials_anisotropy", "KHR_materials_dispersion", "KHR_materials_pbrSpecularGlossiness", "KHR_animation_pointer", "KHR_xmp_json_ld"]);
function extensionWords(unknown: readonly string[]): string {
  const known = unknown.filter((name) => NAMEABLE.has(name)), others = unknown.length - known.length;
  const bits = [...(known.length ? [known.join(", ")] : []), ...(others ? [`${others} the home has no name for`] : [])];
  return `${unknown.length === 1 ? "a glTF extension" : `${unknown.length} glTF extensions`} (${bits.join(", and ")})`;
}

/** Every extension the document names: declared, or sitting in an `extensions` object anywhere (the loader acts on those undeclared too). */
function extensionsOf(json: Record<string, unknown>): Set<string> {
  const found = new Set<string>();
  for (const key of ["extensionsUsed", "extensionsRequired"]) for (const name of list(json[key])) found.add(typeof name === "string" ? name : "?");
  let budget = 200_000;
  const walk = (value: unknown, depth: number): void => {
    if (--budget < 0 || depth > 32) { found.add("?"); return; }
    if (Array.isArray(value)) { for (const item of value) if (typeof item === "object" && item !== null) walk(item, depth + 1); return; }
    if (!isObject(value)) return;
    for (const [key, inner] of Object.entries(value)) {
      if (key === "extensions" && isObject(inner)) for (const name of Object.keys(inner)) found.add(name);
      if (typeof inner === "object" && inner !== null) walk(inner, depth + 1);
    }
  };
  walk(json, 0);
  return found;
}

/** What is self-contained: one buffer, the binary chunk; every image in it. */
function checkContained(json: Record<string, unknown>, binLength: number): string | undefined {
  const buffers = list(json.buffers);
  if (buffers.length > 1) return `it has ${buffers.length} buffers; a glb the home reads keeps everything in its one binary chunk`;
  for (const buffer of buffers) {
    if (!isObject(buffer)) return "a buffer in it is not readable; it is damaged";
    if (buffer.uri !== undefined) return "a buffer in it points to another file or address (uri); the home never fetches anything for a model, so export it as one self-contained .glb";
    const length = count(buffer.byteLength);
    if (length === undefined || length > binLength) return "its buffer is longer than its binary chunk; it is cut off or damaged";
  }
  const views = list(json.bufferViews);
  for (const view of views) {
    const offset = isObject(view) ? count(view.byteOffset ?? 0) : undefined, length = isObject(view) ? count(view.byteLength) : undefined;
    if (!isObject(view) || offset === undefined || length === undefined || view.buffer !== 0 || offset + length > binLength) return "a part of it lies outside its binary chunk; it is cut off or damaged";
  }
  const images = list(json.images);
  if (images.length > MODEL_LIMITS.images) return `it has ${images.length} images, ${images.length - MODEL_LIMITS.images} over the ${MODEL_LIMITS.images} a model can have`;
  for (const image of images) {
    if (!isObject(image)) return "an image in it is not readable; it is damaged";
    if (image.uri !== undefined) return "an image in it points to another file or address (uri); the home never fetches anything for a model, so export it with its images embedded";
    const view = count(image.bufferView);
    if (view === undefined || view >= views.length) return "an image in it is not in its binary chunk; it is damaged";
    if (typeof image.mimeType !== "string" || !IMAGE_TYPES.includes(image.mimeType)) return "an image in it is not a PNG, JPEG or WebP; export it with its images in one of those";
  }
  return undefined;
}

/**
 * The pixels of the images the model is drawn with, each read from its own
 * header and never decoded. A string is the reason one cannot be used: too
 * large, not the kind it says, or a header that does not give its size.
 */
function imagePixels(json: Record<string, unknown>, readBin: ReadAt): number | string {
  const views = list(json.bufferViews), images = list(json.images);
  let pixels = 0;
  // Only the images the page decodes (model-image.ts drawnTextures), each once: the others are never looked at, here or there.
  for (const at of new Set(drawnTextures(json).map(({ image }) => image))) {
    const image = images[at];
    if (!isObject(image)) return "a material in it shows an image the file does not have; it is damaged";
    const view = views[(image as { bufferView: number }).bufferView] as { byteOffset?: number; byteLength: number };
    // The whole image, not its start: a JPEG says its size after its metadata, however much of that there is.
    const size = imagePixelSize(readBin(view.byteOffset ?? 0, view.byteLength));
    if (!size) return "an image in it does not give its size in its header (it is damaged, or not the PNG, JPEG or WebP it says); the home reads no image it cannot size first";
    if (size.type !== (image as { mimeType: string }).mimeType) return "an image in it is not the kind it says it is (PNG, JPEG or WebP); export it again";
    const over = imageOver(size, pixels);
    if (over) return over;
    pixels += size.width * size.height;
  }
  return pixels;
}

const COMPONENT_BYTES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const TYPE_WIDTH: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
/** Every accessor's count against the bytes it really has: a count is what memory is set aside by, so one that says more than its view holds is refused. */
function checkAccessors(json: Record<string, unknown>): string | undefined {
  const views = list(json.bufferViews);
  for (const accessor of list(json.accessors)) {
    if (!isObject(accessor)) return "an accessor in it is not readable; it is damaged";
    if (accessor.bufferView === undefined) continue;
    const view = views[count(accessor.bufferView) ?? -1];
    const item = (COMPONENT_BYTES[count(accessor.componentType) ?? -1] ?? 0) * (TYPE_WIDTH[String(accessor.type)] ?? 0);
    const entries = count(accessor.count), offset = count(accessor.byteOffset ?? 0);
    if (!isObject(view) || !item || entries === undefined || offset === undefined) return "an accessor in it is not readable; it is damaged";
    const stride = count(view.byteStride ?? 0) || item, held = count(view.byteLength) ?? 0;
    if (stride < item || (entries > 0 && offset + stride * (entries - 1) + item > held)) {
      const fit = Math.max(0, Math.floor((held - offset - item) / stride) + 1);
      return `an accessor in it says it holds ${entries} entries but its bytes hold ${fit}, ${entries - fit} fewer; it is cut off or damaged`;
    }
  }
  return undefined;
}

/** Column-major 4×4, as glTF writes them. */
type Mat4 = number[];
const IDENTITY: Mat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
function multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Array<number>(16);
  for (let column = 0; column < 4; column++) for (let row = 0; row < 4; row++) {
    let sum = 0;
    for (let k = 0; k < 4; k++) sum += a[k * 4 + row]! * b[column * 4 + k]!;
    out[column * 4 + row] = sum;
  }
  return out;
}
const numbers = (value: unknown, length: number): number[] | undefined =>
  Array.isArray(value) && value.length === length && value.every((n) => typeof n === "number" && Number.isFinite(n)) ? value as number[] : undefined;
/** A node's own transform: its `matrix`, or translation · rotation · scale. Undefined when a number in it is not one. */
function localMatrix(node: Record<string, unknown>): Mat4 | undefined {
  if (node.matrix !== undefined) return numbers(node.matrix, 16);
  const t = node.translation === undefined ? [0, 0, 0] : numbers(node.translation, 3);
  const q = node.rotation === undefined ? [0, 0, 0, 1] : numbers(node.rotation, 4);
  const s = node.scale === undefined ? [1, 1, 1] : numbers(node.scale, 3);
  if (!t || !q || !s) return undefined;
  const [x, y, z, w] = q as [number, number, number, number];
  const [sx, sy, sz] = s as Vec3;
  return [
    (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
    2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
    2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    t[0]!, t[1]!, t[2]!, 1,
  ];
}

interface MeshFacts { triangles: number; vertices: number; boxes: Array<{ min: Vec3; max: Vec3 }> }

/** A POSITION accessor's entries and declared reach, when it is plain three-number points that say both. */
function pointsOf(position: unknown): { points: number; min: Vec3; max: Vec3 } | undefined {
  if (!isObject(position) || position.type !== "VEC3" || position.componentType !== 5126) return undefined;
  const points = count(position.count), min = numbers(position.min, 3), max = numbers(position.max, 3);
  return points === undefined || !min || !max ? undefined : { points, min: min as Vec3, max: max as Vec3 };
}

/** One mesh: its triangles and the declared bounds of each primitive. A string is the reason it cannot be drawn. */
function meshFacts(mesh: unknown, accessors: unknown[]): MeshFacts | string {
  const facts: MeshFacts = { triangles: 0, vertices: 0, boxes: [] };
  if (!isObject(mesh) || !Array.isArray(mesh.primitives)) return "a mesh in it is not readable; it is damaged";
  for (const primitive of mesh.primitives) {
    if (!isObject(primitive) || !isObject(primitive.attributes)) return "a mesh in it is not readable; it is damaged";
    const mode = primitive.mode ?? 4;
    if (mode !== 4 && mode !== 5 && mode !== 6) return "it draws points or lines; only triangles are drawn";
    const position = accessors[count(primitive.attributes.POSITION) ?? -1];
    const drawn = primitive.indices === undefined ? position : accessors[count(primitive.indices) ?? -1];
    const vertices = isObject(drawn) ? count(drawn.count) : undefined;
    if ([position, drawn].some((accessor) => isObject(accessor) && accessor.sparse !== undefined)) return "a mesh in it stores its points sparsely (a sparse accessor), which the home does not read; export it again with plain geometry";
    const held = pointsOf(position);
    if (!held || vertices === undefined) {
      return "a mesh in it does not say where its points are or how far they reach (POSITION with min and max); it is damaged or not standard glTF";
    }
    facts.triangles += mode === 4 ? Math.floor(vertices / 3) : Math.max(0, vertices - 2);
    facts.vertices = Math.min(1e12, facts.vertices + held.points);
    facts.boxes.push({ min: held.min, max: held.max });
  }
  return facts;
}

/** A scene drawn once: its triangles, pieces and points, and the box around them. */
interface Measured { triangles: number; pieces: number; vertices: number; min: Vec3; max: Vec3 }

/** A mesh's triangles and corners where `world` puts it, added to `into`. */
function addMesh(into: Measured, facts: MeshFacts, world: Mat4): void {
  into.triangles = Math.min(1e9, into.triangles + facts.triangles);
  into.pieces = Math.min(1e9, into.pieces + facts.boxes.length);
  into.vertices = Math.min(1e12, into.vertices + facts.vertices);
  for (const box of facts.boxes) for (let corner = 0; corner < 8; corner++) {
    const x = corner & 1 ? box.max[0] : box.min[0], y = corner & 2 ? box.max[1] : box.min[1], z = corner & 4 ? box.max[2] : box.min[2];
    for (const axis of [0, 1, 2] as const) {
      const value = world[axis]! * x + world[4 + axis]! * y + world[8 + axis]! * z + world[12 + axis]!;
      into.min[axis] = Math.min(into.min[axis], value); into.max[axis] = Math.max(into.max[axis], value);
    }
  }
}

/** The scene's nodes followed once each from its roots: a mesh counts for every node that shows it. A string is the reason it cannot be drawn. */
function measure(json: Record<string, unknown>): Measured | string {
  const nodes = list(json.nodes), meshes = list(json.meshes), accessors = list(json.accessors);
  const scene = list(json.scenes)[count(json.scene ?? 0) ?? -1];
  if (!isObject(scene)) return "it has no scene to draw";
  const known = new Map<number, MeshFacts | string>();
  const seen = new Set<number>();
  const measured: Measured = { triangles: 0, pieces: 0, vertices: 0, min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  const stack: Array<{ index: unknown; parent: Mat4 }> = list(scene.nodes).map((index) => ({ index, parent: IDENTITY })).reverse();
  while (stack.length) {
    const { index, parent } = stack.pop()!;
    const at = count(index);
    const node = at === undefined ? undefined : nodes[at];
    if (at === undefined || !isObject(node)) return "it names a node it does not have; it is damaged";
    if (seen.has(at)) return "a node in it is used twice; it is damaged or not standard glTF";
    seen.add(at);
    if (seen.size > MODEL_LIMITS.nodes) return `it has more than the ${MODEL_LIMITS.nodes} nodes a model can have; join its pieces before exporting`;
    const own = localMatrix(node);
    if (!own) return "a node in it has a position, turn or scale that is not numbers; it is damaged";
    const world = multiply(parent, own);
    if (node.mesh !== undefined) {
      const meshIndex = count(node.mesh) ?? -1;
      let facts = known.get(meshIndex);
      if (facts === undefined) { facts = meshFacts(meshes[meshIndex], accessors); known.set(meshIndex, facts); }
      if (typeof facts === "string") return facts;
      addMesh(measured, facts, world);
    }
    for (const child of list(node.children)) stack.push({ index: child, parent: world });
  }
  return measured;
}

/** The document judged whole: what it names, what it holds, what it draws. */
function inspectDocument(json: Record<string, unknown>, binLength: number, fileSize: number, readBin: ReadAt): ModelInspection {
  if (!isObject(json.asset) || typeof json.asset.version !== "string" || !json.asset.version.startsWith("2.")) return refuse("it does not say it is glTF 2; it is damaged or another version");
  const unknown = [...extensionsOf(json)].filter((name) => !MODEL_EXTENSIONS.includes(name)).sort();
  if (unknown.length) {
    return refuse(`it uses ${extensionWords(unknown)} that the home does not read (it reads only ${MODEL_EXTENSIONS.join(", ")}); export it again without ${unknown.length === 1 ? "it" : "them"} (no compression such as Draco or meshopt, no lights, plain materials)`);
  }
  const contained = checkContained(json, binLength) ?? checkAccessors(json);
  if (contained) return refuse(contained);
  const measured = measure(json);
  if (typeof measured === "string") return refuse(measured);
  const { triangles, pieces, vertices, min, max } = measured;
  if (triangles === 0) return refuse("it has nothing to draw (no triangles in its scene)");
  const over = overModel(measured);
  if (over) return refuse(over);
  const pixels = imagePixels(json, readBin);
  if (typeof pixels === "string") return refuse(pixels);
  const size: Vec3 = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  if (![...min, ...size].every((n) => Number.isFinite(n)) || Math.max(...size) <= 0) return refuse("its size cannot be worked out (its bounds are not numbers, or it is a single point); it is damaged");
  const longest = Math.max(...size, ...min.map(Math.abs));
  if (longest > MODEL_LIMITS.extent) return refuse(`it reaches ${Math.round(longest)} units from its origin, over the ${MODEL_LIMITS.extent} a model can; it was probably made in millimetres, so scale it to metres before exporting`);
  const round = (n: number): number => Math.round(n * 1e4) / 1e4;
  return { ok: true, model: { bytes: fileSize, triangles, pieces, vertices, pixels, size: size.map(round) as Vec3, min: min.map(round) as Vec3 } };
}

/** Which of one model's limits what it draws is over, and by how much. */
function overModel({ triangles, pieces, vertices }: Measured): string | undefined {
  if (triangles > MODEL_LIMITS.triangles) return `it has ${triangles} triangles, ${triangles - MODEL_LIMITS.triangles} over the ${MODEL_LIMITS.triangles} a model can have; simplify it (decimate) before exporting`;
  if (vertices > MODEL_LIMITS.vertices) return `its pieces hold ${vertices} points (vertices) together, ${vertices - MODEL_LIMITS.vertices} over the ${MODEL_LIMITS.vertices} a model can have (a piece counts every point its POSITION data holds, used or not); export each piece with only its own points`;
  if (pieces > MODEL_LIMITS.pieces) return `it is drawn in ${pieces} separate pieces, ${pieces - MODEL_LIMITS.pieces} over the ${MODEL_LIMITS.pieces} a model can have (each mesh primitive counts, once for every node that shows it); join its meshes and materials before exporting`;
  return undefined;
}

/** How often each model is placed, and what a scene's models cost together. */
export interface ModelBudget {
  /** Models that are drawn. */
  drawn: Map<string, HomeModelMeta>;
  /** Models left out to keep the room under its limits, with the reason. */
  over: Map<string, string>;
  bytes: number;
  triangles: number;
  pieces: number;
  vertices: number;
  pixels: number;
}

/**
 * The room's totals, in the order models first appear: one that would take
 * the room over a limit is left out, and later, smaller ones may still fit.
 * A file and its images count once however often it is placed; its
 * triangles, pieces and points count each time.
 */
export function budgetModels(placed: ReadonlyMap<string, number>, models: ReadonlyMap<string, HomeModelMeta>): ModelBudget {
  const budget: ModelBudget = { drawn: new Map(), over: new Map(), bytes: 0, triangles: 0, pieces: 0, vertices: 0, pixels: 0 };
  for (const [name, times] of placed) {
    const model = models.get(name);
    if (!model || times <= 0) continue;
    const next = { bytes: budget.bytes + model.bytes, triangles: budget.triangles + model.triangles * times, pieces: budget.pieces + model.pieces * times,
      vertices: budget.vertices + model.vertices * times, pixels: budget.pixels + model.pixels };
    const each = (n: number): string => times === 1 ? "" : ` (placed ${times} times, ${n} each)`;
    const said = (what: string, total: number, limit: number, can: string): string => `with it the room's models come to ${total} ${what}, ${total - limit} over the ${limit} all of a room's models can ${can}`;
    const over = next.bytes > MODEL_LIMITS.roomBytes ? `with it the room's model files come to ${mib(next.bytes)}, ${kib(next.bytes - MODEL_LIMITS.roomBytes)} over the ${mib(MODEL_LIMITS.roomBytes)} all of a room's models can be`
      : next.triangles > MODEL_LIMITS.roomTriangles ? said(`triangles${each(model.triangles)}`, next.triangles, MODEL_LIMITS.roomTriangles, "have")
      : next.pieces > MODEL_LIMITS.roomPieces ? said(`separate pieces${each(model.pieces)}`, next.pieces, MODEL_LIMITS.roomPieces, "have")
      : next.vertices > MODEL_LIMITS.roomVertices ? said(`points (vertices)${each(model.vertices)}`, next.vertices, MODEL_LIMITS.roomVertices, "have")
      : next.pixels > MODEL_LIMITS.roomImagePixels ? said("image pixels", next.pixels, MODEL_LIMITS.roomImagePixels, "have") : undefined;
    if (over) budget.over.set(name, over);
    else { budget.drawn.set(name, model); Object.assign(budget, next); }
  }
  return budget;
}
