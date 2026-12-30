import { BufferGeometry, CanvasTexture, Color, Float32BufferAttribute, Group, Mesh, MeshStandardMaterial, SRGBColorSpace, type Object3D } from "three";
import { imagePixelSize } from "../../../../src/home/image-size.js";
import { drawnTextures, imageOver } from "../../../../src/home/model-image.js";
import { MODEL_LIMITS } from "../../../../src/home/model-limits.js";
import type { LoadedModel } from "./resources.js";

/**
 * Turns a model file's bytes (a .glb) into three.js objects. Loaded on
 * demand, by room-view.tsx, the first time a scene draws a model: a room
 * without one never fetches this chunk, and it brings no three.js of its own
 * (only classes the room already uses), so the three.js chunk is the same
 * with or without it (tests/web-home-models.test.ts).
 *
 * The home's own reader, not three.js's glTF loader, so that what a file can
 * make happen is what is written here: numbers are copied into geometry and
 * materials, embedded images are drawn to canvases. There is no code path
 * that opens an address, runs anything from the file, or acts on a glTF
 * extension (the server refuses a file that has one off its list, a `uri`,
 * or more triangles, pieces, points or image pixels than MODEL_LIMITS:
 * src/home/model.ts). The same limits are held here again, each before the
 * memory it guards is set aside: a file that reads as more is not drawn. Not read at all: animations,
 * skins (a rigged model stands as its mesh is stored), morph targets,
 * cameras, normal and occlusion maps.
 */

/** A model's images are drawn no larger than this, as pictures are. One larger than MODEL_LIMITS allows is refused by its header, before it is decoded. */
const TEXTURE_MAX_PX = 1024;
/** The room has no surroundings to mirror, so a fully metallic surface would be drawn black: metal is held to this. */
const METALNESS_MAX = 0.4;
/** three.js's `DoubleSide` and wrapping constants, by glTF's sampler codes (their values are part of three.js's API). */
const DOUBLE_SIDE = 2;
const WRAP: Record<number, 1000 | 1001 | 1002> = { 10497: 1000, 33071: 1001, 33648: 1002 };

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const index = (value: unknown): number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : -1;
const numbers = (value: unknown, length: number, fallback: number[]): number[] =>
  Array.isArray(value) && value.length === length && value.every((n) => typeof n === "number" && Number.isFinite(n)) ? value as number[] : fallback;
function fail(): never { throw new Error("model not readable"); }

/** An embedded image as a canvas of at most TEXTURE_MAX_PX a side. */
export type DecodeImage = (bytes: Uint8Array, type: string) => Promise<HTMLCanvasElement>;
/** Through an <img> and a blob: address of the bytes themselves, as a home picture is drawn: nothing in an image runs. */
const decodeImage: DecodeImage = (bytes, type) => new Promise((resolve, reject) => {
  const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type }));
  const image = new Image();
  image.decoding = "async";
  image.onload = () => {
    URL.revokeObjectURL(url);
    const longest = Math.max(image.naturalWidth, image.naturalHeight);
    if (!longest) { reject(new Error("empty image")); return; }
    const scale = Math.min(1, TEXTURE_MAX_PX / longest);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    canvas.getContext("2d")?.drawImage(image, 0, 0, canvas.width, canvas.height);
    resolve(canvas);
  };
  image.onerror = () => { URL.revokeObjectURL(url); reject(new Error("image not readable")); };
  image.src = url;
});

const COMPONENTS: Record<number, { size: number; read: (view: DataView, at: number) => number; max: number }> = {
  5120: { size: 1, read: (v, at) => v.getInt8(at), max: 127 }, 5121: { size: 1, read: (v, at) => v.getUint8(at), max: 255 },
  5122: { size: 2, read: (v, at) => v.getInt16(at, true), max: 32767 }, 5123: { size: 2, read: (v, at) => v.getUint16(at, true), max: 65535 },
  5125: { size: 4, read: (v, at) => v.getUint32(at, true), max: 1 }, 5126: { size: 4, read: (v, at) => v.getFloat32(at, true), max: 1 },
};
/** What else a point may have; each must hold as many entries as there are points. */
const POINT_ATTRIBUTES = ["NORMAL", "TEXCOORD_0", "COLOR_0"] as const;
const WIDTH: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };

class Reader {
  private readonly accessors: unknown[];
  private readonly views: unknown[];
  private readonly data: DataView;
  constructor(private readonly json: Json, private readonly bin: Uint8Array) {
    this.accessors = list(json.accessors); this.views = list(json.bufferViews);
    this.data = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  }

  /** The bytes of a buffer view, inside the binary chunk or not at all. */
  view(at: unknown): { offset: number; length: number; stride: number } {
    const view = this.views[index(at)];
    if (!isObject(view)) fail();
    const offset = index(view.byteOffset ?? 0), length = index(view.byteLength);
    if (offset < 0 || length < 0 || offset + length > this.bin.length) fail();
    return { offset, length, stride: view.byteStride === undefined ? 0 : index(view.byteStride) };
  }
  bytes(at: unknown): Uint8Array { const { offset, length } = this.view(at); return this.bin.subarray(offset, offset + length); }
  /** How many entries an accessor says it has, before any of them is read. */
  count(at: unknown): number { const accessor = this.accessors[index(at)]; return isObject(accessor) ? index(accessor.count) : -1; }

  /** An accessor's numbers, `width` of them for each of its `count` entries; whole-number types become 0–1 when `normalized`. */
  numbers(at: unknown, widths: readonly number[]): { values: number[]; width: number; count: number } {
    const accessor = this.accessors[index(at)];
    if (!isObject(accessor) || accessor.sparse !== undefined) fail();
    const component = COMPONENTS[index(accessor.componentType)], width = WIDTH[String(accessor.type)] ?? 0, count = index(accessor.count);
    if (!component || !widths.includes(width) || count < 0 || count > MODEL_LIMITS.triangles * 3) fail();
    const values = new Array<number>(count * width).fill(0);
    if (accessor.bufferView === undefined) return { values, width, count };
    const view = this.view(accessor.bufferView), start = view.offset + index(accessor.byteOffset ?? 0);
    const stride = view.stride || component.size * width;
    if (start < view.offset || stride < component.size * width || (count > 0 && start + stride * (count - 1) + component.size * width > view.offset + view.length)) fail();
    const scale = accessor.normalized === true ? 1 / component.max : 1;
    for (let i = 0; i < count; i++) for (let k = 0; k < width; k++) values[i * width + k] = component.read(this.data, start + i * stride + k * component.size) * scale;
    return { values, width, count };
  }
}

/** A strip or fan as plain triangles. */
function triangleList(order: number[], mode: number): number[] {
  if (mode === 4) return order.slice(0, order.length - order.length % 3);
  const out: number[] = [];
  for (let i = 2; i < order.length; i++) {
    if (mode === 6) out.push(order[0]!, order[i - 1]!, order[i]!);
    else if (i % 2 === 0) out.push(order[i - 2]!, order[i - 1]!, order[i]!);
    else out.push(order[i - 1]!, order[i - 2]!, order[i]!);
  }
  return out;
}

/** The two parts of a .glb: its JSON, and its binary chunk (empty when it has none). */
function chunks(bytes: ArrayBuffer): { json: Json; bin: Uint8Array } {
  const view = new DataView(bytes);
  if (bytes.byteLength < 20 || view.getUint32(0, true) !== 0x46546c67 || view.getUint32(4, true) !== 2 || view.getUint32(16, true) !== 0x4e4f534a) fail();
  const jsonEnd = 20 + view.getUint32(12, true);
  if (jsonEnd > bytes.byteLength) fail();
  const json: unknown = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, jsonEnd - 20)));
  if (!isObject(json)) fail();
  if (jsonEnd + 8 > bytes.byteLength) return { json, bin: new Uint8Array(0) };
  const length = view.getUint32(jsonEnd, true);
  if (view.getUint32(jsonEnd + 4, true) !== 0x004e4942 || jsonEnd + 8 + length > bytes.byteLength) fail();
  return { json, bin: new Uint8Array(bytes, jsonEnd + 8, length) };
}

/** Rejects for a file it cannot read whole: the caller then draws the room without this model. */
export async function parseModel(bytes: ArrayBuffer, decode: DecodeImage = decodeImage): Promise<LoadedModel> {
  const { json, bin } = chunks(bytes);
  const reader = new Reader(json, bin);
  const owned: Array<{ dispose(): void }> = [];
  try { return await build(json, reader, decode, owned); }
  catch (error) { for (const item of owned) item.dispose(); throw error; }
}

async function build(json: Json, reader: Reader, decode: DecodeImage, owned: Array<{ dispose(): void }>): Promise<LoadedModel> {
  const materialDefs = list(json.materials), textureDefs = list(json.textures), imageDefs = list(json.images), samplerDefs = list(json.samplers);

  const textureOf = (slot: unknown): number => isObject(slot) ? index(slot.index) : -1;
  const canvases = new Map<number, Promise<HTMLCanvasElement>>();
  let pixels = 0;
  const textures = new Map<number, CanvasTexture>(), shared = new Map<string, CanvasTexture>();
  // The images the server counted and sized, and no others (drawnTextures is its list too): each decoded once.
  for (const { texture: at, image: source } of drawnTextures(json)) {
    const texture = textureDefs[at];
    const image = imageDefs[source];
    if (!isObject(texture) || !isObject(image) || image.uri !== undefined || typeof image.mimeType !== "string") fail();
    let canvas = canvases.get(source);
    if (!canvas) {
      // Its size by its own header, before the browser decodes it: one too large, or that does not say, is never decoded.
      const bytes = reader.bytes(image.bufferView), size = imagePixelSize(bytes);
      if (!size || size.type !== image.mimeType || imageOver(size, pixels)) fail();
      pixels += size.width * size.height;
      canvas = decode(bytes, image.mimeType); canvases.set(source, canvas);
    }
    const sampler = samplerDefs[index(texture.sampler)];
    const wrapS = WRAP[isObject(sampler) ? index(sampler.wrapS) : 10497] ?? 1000, wrapT = WRAP[isObject(sampler) ? index(sampler.wrapT) : 10497] ?? 1000;
    // One texture for an image shown the same way, however many glTF textures and materials name it: each
    // texture object is sent to the graphics card on its own, so two of one image would be the image twice.
    const look = `${source}:${wrapS}:${wrapT}`;
    let made = shared.get(look);
    if (!made) {
      made = new CanvasTexture(await canvas);
      owned.push(made);
      // glTF's picture coordinates start at the top, a canvas texture's at the bottom unless told.
      made.flipY = false; made.colorSpace = SRGBColorSpace; made.anisotropy = 4;
      made.wrapS = wrapS; made.wrapT = wrapT;
      shared.set(look, made);
    }
    textures.set(at, made);
  }

  /** One material per look: a glTF material, with or without the mesh's own colours and normals. */
  const materials = new Map<string, MeshStandardMaterial>();
  const materialFor = (at: unknown, coloured: boolean, flat: boolean): MeshStandardMaterial => {
    const key = `${index(at)}:${coloured}:${flat}`;
    const known = materials.get(key);
    if (known) return known;
    const def = materialDefs[index(at)];
    const material = isObject(def) ? def : {};
    const pbr = isObject(material.pbrMetallicRoughness) ? material.pbrMetallicRoughness : {};
    const [r, g, b, a] = numbers(pbr.baseColorFactor, 4, [1, 1, 1, 1]) as [number, number, number, number];
    const map = textures.get(textureOf(pbr.baseColorTexture)), glow = textures.get(textureOf(material.emissiveTexture));
    const emissive = numbers(material.emissiveFactor, 3, [0, 0, 0]) as [number, number, number];
    const strength = isObject(material.extensions) && isObject(material.extensions.KHR_materials_emissive_strength) ? material.extensions.KHR_materials_emissive_strength.emissiveStrength : 1;
    const made = new MeshStandardMaterial({
      color: new Color().setRGB(r, g, b), flatShading: flat, vertexColors: coloured,
      roughness: typeof pbr.roughnessFactor === "number" ? Math.min(1, Math.max(0, pbr.roughnessFactor)) : 1,
      // With a metal map the factor is left at 1 and the map says where the metal is; the map is not read, so nothing is metal.
      metalness: pbr.metallicRoughnessTexture !== undefined ? 0 : Math.min(METALNESS_MAX, typeof pbr.metallicFactor === "number" ? Math.max(0, pbr.metallicFactor) : 1),
      emissive: new Color().setRGB(...emissive), emissiveIntensity: typeof strength === "number" && Number.isFinite(strength) ? Math.min(10, Math.max(0, strength)) : 1,
      ...(map ? { map } : {}), ...(glow ? { emissiveMap: glow } : {}),
    });
    if (material.doubleSided === true) made.side = DOUBLE_SIDE;
    if (material.alphaMode === "BLEND") { made.transparent = true; made.opacity = Math.min(1, Math.max(0, a)); made.depthWrite = false; }
    else if (material.alphaMode === "MASK") made.alphaTest = typeof material.alphaCutoff === "number" ? material.alphaCutoff : 0.5;
    owned.push(made); materials.set(key, made);
    return made;
  };

  let triangles = 0, pieces = 0, vertices = 0, copied = 0;
  /** A mesh's primitives as geometry, made once however many nodes show it. */
  const meshes = new Map<number, Array<{ geometry: BufferGeometry; material: MeshStandardMaterial }>>();
  const meshParts = (at: number): Array<{ geometry: BufferGeometry; material: MeshStandardMaterial }> => {
    const known = meshes.get(at);
    if (known) return known;
    const mesh = list(json.meshes)[at];
    if (!isObject(mesh)) fail();
    const parts = list(mesh.primitives).map((primitive) => {
      if (!isObject(primitive) || !isObject(primitive.attributes)) fail();
      const mode = primitive.mode === undefined ? 4 : index(primitive.mode);
      if (mode !== 4 && mode !== 5 && mode !== 6) fail();
      const attributes = primitive.attributes;
      // Every point of the accessor is copied, used or not: counted before the copy is made.
      copied += Math.max(0, reader.count(attributes.POSITION));
      if (copied > MODEL_LIMITS.vertices) fail();
      const position = reader.numbers(attributes.POSITION, [3]);
      for (const name of POINT_ATTRIBUTES) if (attributes[name] !== undefined && reader.count(attributes[name]) !== position.count) fail();
      const geometry = new BufferGeometry();
      owned.push(geometry);
      geometry.setAttribute("position", new Float32BufferAttribute(position.values, 3));
      const flat = attributes.NORMAL === undefined;
      if (!flat) geometry.setAttribute("normal", new Float32BufferAttribute(reader.numbers(attributes.NORMAL, [3]).values, 3));
      if (attributes.TEXCOORD_0 !== undefined) geometry.setAttribute("uv", new Float32BufferAttribute(reader.numbers(attributes.TEXCOORD_0, [2]).values, 2));
      const coloured = attributes.COLOR_0 !== undefined;
      if (coloured) { const colour = reader.numbers(attributes.COLOR_0, [3, 4]); geometry.setAttribute("color", new Float32BufferAttribute(colour.values, colour.width)); }
      const order = primitive.indices === undefined ? Array.from({ length: position.count }, (_, i) => i) : reader.numbers(primitive.indices, [1]).values;
      if (order.some((i) => i >= position.count)) fail();
      const drawn = triangleList(order, mode);
      geometry.setIndex(drawn);
      return { geometry, material: materialFor(primitive.material, coloured, flat), triangles: drawn.length / 3 };
    });
    meshes.set(at, parts);
    return parts;
  };

  const nodes = list(json.nodes);
  const scene = list(json.scenes)[index(json.scene ?? 0)];
  if (!isObject(scene)) fail();
  const seen = new Set<number>();
  const nodeObject = (at: unknown, depth: number): Object3D => {
    const node = nodes[index(at)];
    if (!isObject(node) || seen.has(index(at)) || seen.size >= MODEL_LIMITS.nodes || depth > 64) fail();
    seen.add(index(at));
    const group = new Group();
    if (node.matrix !== undefined) { group.matrix.fromArray(numbers(node.matrix, 16, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])); group.matrix.decompose(group.position, group.quaternion, group.scale); }
    else {
      group.position.fromArray(numbers(node.translation, 3, [0, 0, 0]));
      group.quaternion.fromArray(numbers(node.rotation, 4, [0, 0, 0, 1]));
      group.scale.fromArray(numbers(node.scale, 3, [1, 1, 1]));
    }
    if (node.mesh !== undefined) for (const part of meshParts(index(node.mesh))) {
      triangles += part.geometry.getIndex()!.count / 3;
      pieces += 1;
      vertices += part.geometry.getAttribute("position").count;
      // Never more than the server counted for a file it lets through; one that reads as more is not drawn.
      if (triangles > MODEL_LIMITS.triangles || pieces > MODEL_LIMITS.pieces || vertices > MODEL_LIMITS.vertices) fail();
      const mesh = new Mesh(part.geometry, part.material);
      mesh.castShadow = true; mesh.receiveShadow = true;
      group.add(mesh);
    }
    for (const child of list(node.children)) group.add(nodeObject(child, depth + 1));
    return group;
  };
  const root = new Group();
  for (const at of list(scene.nodes)) root.add(nodeObject(at, 0));
  if (triangles === 0) fail();
  return { triangles, instance: () => root.clone(true), dispose: () => { for (const item of owned) item.dispose(); } };
}
