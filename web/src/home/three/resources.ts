import { BoxGeometry, BufferGeometry, CanvasTexture, Color, ConeGeometry, CylinderGeometry, DataTexture, IcosahedronGeometry, MeshStandardMaterial, SRGBColorSpace, type Object3D, type Texture } from "three";
import { edgeRadius } from "../../../../src/home/geometry.js";
import type { HomeShape } from "../../../../src/home/scene.js";
import { MODEL_LIMITS } from "../../../../src/home/model-limits.js";
import type { Vec3 } from "../evaluate.js";
import { softBox } from "./soft-box.js";
import { checkedPicture } from "../picture-source.js";

/**
 * Geometry, materials and textures shared across a scene: one unit geometry
 * per faceted shape (a mesh scales it to its size), one per level of detail
 * for a smooth one, one per proportions and level for a rounded box or
 * capsule (scaled uniformly, so its round edges stay round), one material per
 * colour (and smoothness) for parts nothing recolours, one texture per picture. Everything made here is
 * disposed with the scene.
 */

/** Unit shapes standing on their base (y from 0 to 1), low-poly. */
function unit(geometry: BufferGeometry): BufferGeometry { geometry.translate(0, 0.5, 0); return geometry; }

/** Drawn with smooth normals: a part that asks for it, and the shapes that are round by nature. */
export function isSmooth(shape: HomeShape, smooth = false): boolean {
  return shape === "rounded-box" || shape === "capsule" || (smooth && shape !== "box");
}
/**
 * How finely a round part is cut: steps per 45° of its curve, by the curve's
 * radius as it stands in the room (metres). The room is seen from several
 * metres away, so 32 sides round a sphere the size of furniture are off a
 * true circle by about a pixel at most (one that fills the room shows its
 * sides a little), and a dog's nose costs a quarter of a dog.
 */
export function roundSteps(radius: number): number { return radius < 0.015 ? 1 : radius < 0.06 ? 2 : radius < 0.3 ? 3 : 4; }

const PICTURE_MAX_PX = 1024;

/** A model file as three.js objects (three/models.ts makes them, in a chunk of its own). */
export interface LoadedModel {
  /** Triangles in one copy, as loaded. */
  triangles: number;
  /** A copy to stand in the room; copies share geometry and materials. */
  instance(): Object3D;
  dispose(): void;
}
/** Where a scene's models come from. The embedded page has none: it draws a room without them. */
export type ModelSource = (name: string) => Promise<LoadedModel>;
/** All sign canvases together stay under this many pixels (GPU memory). */
export const SIGN_PIXEL_BUDGET = 8_000_000;

export class Resources {
  private geometries = new Map<string, BufferGeometry>();
  private materials = new Map<string, MeshStandardMaterial>();
  private owned = new Set<{ dispose(): void }>();
  private pictures = new Map<string, { texture: Texture | null; waiting: Array<(texture: Texture) => void> }>();
  private models = new Map<string, { loaded: LoadedModel | null; waiting: Array<(model: LoadedModel) => void> }>();
  private disposed = false;
  /** A 1×1 stand-in, so a panel's material never changes shape when its texture arrives. */
  readonly blank: DataTexture;

  constructor(private readonly assetUrl: (name: string) => string | Promise<string>, private readonly onChange: () => void, private readonly modelSource?: ModelSource) {
    this.blank = new DataTexture(new Uint8Array([233, 225, 208, 255]), 1, 1);
    this.blank.colorSpace = SRGBColorSpace; this.blank.needsUpdate = true;
    this.owned.add(this.blank);
  }

  geometry(shape: HomeShape | "panel"): BufferGeometry {
    let geometry = this.geometries.get(shape);
    if (!geometry) {
      geometry = shape === "box" || shape === "panel" ? unit(new BoxGeometry(1, 1, 1))
        : shape === "cylinder" ? unit(new CylinderGeometry(0.5, 0.5, 1, 12))
        : shape === "cone" ? unit(new ConeGeometry(0.5, 1, 10))
        : unit(new IcosahedronGeometry(0.5, 1));
      this.geometries.set(shape, geometry);
    }
    return geometry;
  }

  /** The geometry of a part and the scale its mesh needs to come out at `size`; `scale` is how much the part is scaled in the room. */
  shape(shape: HomeShape, size: Vec3, smooth = false, scale = 1): { geometry: BufferGeometry; scale: Vec3 } {
    if (!isSmooth(shape, smooth)) return { geometry: this.geometry(shape), scale: size };
    if (shape === "rounded-box" || shape === "capsule") {
      // Cut at its own proportions (longest side 1), so a uniform scale brings it to size.
      const longest = Math.max(...size);
      const unitSize = size.map((side) => Number((side / longest).toPrecision(5))) as Vec3;
      const radius = edgeRadius(shape, unitSize);
      const steps = roundSteps(radius * longest * scale);
      return { geometry: this.made(`${shape}:${unitSize.join("x")}:${steps}`, () => softBox(unitSize, radius, steps)), scale: [longest, longest, longest] };
    }
    const steps = Math.max(2, roundSteps(Math.max(size[0], size[2], shape === "sphere" ? size[1] : 0) / 2 * scale));
    // A cylinder's and a cone's caps have normals of their own in three.js, so their rims stay sharp.
    return { geometry: this.made(`${shape}:smooth:${steps}`, () => shape === "sphere" ? softBox([1, 1, 1], 0.5, steps)
      : shape === "cylinder" ? unit(new CylinderGeometry(0.5, 0.5, 1, steps * 12)) : unit(new ConeGeometry(0.5, 1, steps * 12))), scale: size };
  }
  private made(key: string, make: () => BufferGeometry): BufferGeometry {
    let geometry = this.geometries.get(key);
    if (!geometry) { geometry = make(); this.geometries.set(key, geometry); }
    return geometry;
  }

  /** The shared material of a colour. Never change it: ask for `own` instead. */
  shared(color: string, smooth = false): MeshStandardMaterial {
    const key = smooth ? `${color}:smooth` : color;
    let material = this.materials.get(key);
    if (!material) { material = this.own(color, undefined, smooth); this.materials.set(key, material); }
    return material;
  }
  /** A material of its own, for a part that glows or changes colour. */
  own(color: string, map?: Texture, smooth = false): MeshStandardMaterial {
    const material = new MeshStandardMaterial({ color: new Color(color), flatShading: !smooth, roughness: 0.88, metalness: 0, ...(map ? { map } : {}) });
    this.owned.add(material);
    return material;
  }
  /** A canvas texture this scene owns (signs). */
  canvasTexture(canvas: HTMLCanvasElement): CanvasTexture {
    const texture = new CanvasTexture(canvas);
    texture.colorSpace = SRGBColorSpace; texture.anisotropy = 4;
    this.owned.add(texture);
    return texture;
  }

  /**
   * `home/assets/<name>`, only ever loaded as an image, and only once its
   * own header has said it is no larger than PICTURE_LIMITS; drawn to a canvas
   * no larger than PICTURE_MAX_PX. `use` runs once it is there (now, if it is).
   */
  picture(name: string, use: (texture: Texture) => void): void {
    const known = this.pictures.get(name);
    // eslint-disable-next-line react-hooks/rules-of-hooks -- a callback parameter named `use`, not React's use() hook
    if (known) { if (known.texture) use(known.texture); else known.waiting.push(use); return; }
    const entry = { texture: null as Texture | null, waiting: [use] };
    this.pictures.set(name, entry);
    const image = new Image();
    image.decoding = "async";
    image.onload = () => {
      release();
      if (this.disposed) return;
      const natural = Math.max(image.naturalWidth, image.naturalHeight);
      const scale = natural ? Math.min(1, PICTURE_MAX_PX / natural) : 1;
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round((image.naturalWidth || 512) * scale));
      canvas.height = Math.max(1, Math.round((image.naturalHeight || 512) * scale));
      canvas.getContext("2d")?.drawImage(image, 0, 0, canvas.width, canvas.height);
      entry.texture = this.canvasTexture(canvas);
      for (const waiting of entry.waiting.splice(0)) waiting(entry.texture);
      this.onChange();
    };
    // A missing, unreadable or refused picture keeps its blank panel.
    let release = (): void => {};
    image.onerror = () => { release(); entry.waiting = []; };
    // Its header is read first (picture-source.ts): one too large in pixels, or that does not say, is never handed to the browser to decode.
    Promise.resolve(this.assetUrl(name)).then(checkedPicture).then((source) => {
      release = source.release;
      if (this.disposed) { release(); return; }
      image.src = source.src;
    }, () => { entry.waiting = []; });
  }

  /**
   * `home/assets/<name>` as a model, loaded once however often it is placed.
   * `place` runs for each placement once it is there (now, if it is). One
   * that cannot be loaded (gone, refused, damaged, no loader) is never
   * placed: its part stays empty and everything else is drawn.
   */
  model(name: string, place: (model: LoadedModel) => void): void {
    const known = this.models.get(name);
    if (known) { if (known.loaded) place(known.loaded); else known.waiting.push(place); return; }
    const entry = { loaded: null as LoadedModel | null, waiting: [place] };
    this.models.set(name, entry);
    if (!this.modelSource) { entry.waiting = []; return; }
    let asked: Promise<LoadedModel>;
    try { asked = this.modelSource(name); } catch { entry.waiting = []; return; }
    asked.then((loaded) => {
      // The server counted the file's triangles before it served it; a file that loads as more is not placed.
      if (this.disposed || loaded.triangles > MODEL_LIMITS.triangles) { loaded.dispose(); entry.waiting = []; return; }
      entry.loaded = loaded;
      this.owned.add(loaded);
      for (const waiting of entry.waiting.splice(0)) { try { waiting(loaded); } catch { /* one placement, not the room */ } }
      this.onChange();
    }, () => { entry.waiting = []; });
  }

  /** Disposes a scoped subset of resources (e.g. a departing visitor's own materials and sign textures). */
  release(items: Iterable<{ dispose(): void }>): void {
    for (const item of items) {
      if (this.owned.delete(item)) item.dispose();
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const geometry of this.geometries.values()) geometry.dispose();
    for (const item of this.owned) item.dispose();
    this.geometries.clear(); this.materials.clear(); this.owned.clear(); this.pictures.clear(); this.models.clear();
  }
}

/** Pixels for a sign of `width`×`height` metres: ~256 px per metre, at most 1024 wide. */
export function signCanvasSize(width: number, height: number, scale = 1): [number, number] {
  let h = Math.max(24, Math.min(256, Math.round(height * 256))) * scale;
  let w = h * width / height;
  if (w > 1024) { h = h * 1024 / w; w = 1024; }
  return [Math.max(16, Math.round(w)), Math.max(8, Math.round(h))];
}

export const SIGN_FONT = '"Source Serif 4", Georgia, serif';
/** One line of text on its background, as large as fits; an ellipsis if even the smallest size does not. */
export function drawSign(canvas: HTMLCanvasElement, text: string, color: string, background: string): void {
  const context = canvas.getContext("2d");
  if (!context) return;
  const { width, height } = canvas;
  context.fillStyle = background; context.fillRect(0, 0, width, height);
  if (!text) return;
  const pad = Math.max(4, height * 0.14), room = width - pad * 2;
  let size = height * 0.6;
  const font = (px: number) => `600 ${px}px ${SIGN_FONT}`;
  context.font = font(size);
  let measured = context.measureText(text).width;
  if (measured > room) { size = Math.max(height * 0.3, size * room / measured); context.font = font(size); measured = context.measureText(text).width; }
  let shown = text;
  while (measured > room && shown.length > 1) { shown = shown.slice(0, -1); measured = context.measureText(`${shown}…`).width; }
  if (shown !== text) shown = `${shown.trimEnd()}…`;
  context.fillStyle = color; context.textAlign = "center"; context.textBaseline = "middle";
  context.fillText(shown, width / 2, height / 2 + size * 0.04);
}
