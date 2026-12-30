import type { HomePart, HomeReaction, HomeScene, HomeShape } from "../../../src/home/scene.js";
import { perAxis } from "../../../src/home/geometry.js";
import type { ServedModel } from "../../../src/home/model.js";
import type { Vec3 } from "./evaluate.js";

/** The scene as a buildable tree, without three.js: kinds expanded, `on` resolved, bounding boxes. Placement: scene.ts PLACEMENT; a part's `scale` does not reach what rests on it. */

export interface Box { min: Vec3; max: Vec3 }
type NodeType = "shape" | "group" | "picture" | "sign" | "window" | "model";
/** The models the scene draws, by file name (WebHome.models). */
export type SceneModels = Readonly<Record<string, ServedModel>>;
export interface LayoutNode {
  /** Stable path through the scene ("o3/p1"), for phases and diffing. */
  key: string;
  type: NodeType;
  shape?: HomeShape;
  smooth?: boolean;
  /** The mesh's size (shape, panel, window), a model's bounding size; unused for a group. */
  size: Vec3;
  scale: number;
  at: Vec3;
  turn: Vec3;
  color: string;
  background?: string;
  sign?: string;
  picture?: string;
  /** A model that is drawn, and where its file's origin goes so that its bounding box stands on the node's base centre. */
  model?: string;
  modelAt?: Vec3;
  reactions: HomeReaction[];
  children: LayoutNode[];
  /** Top-level objects resting on this one (their `at` already measured from its top centre). */
  carried: LayoutNode[];
  /** Bounding box in the node's own (motion) frame, `scale` applied, carried objects excluded. */
  box: Box;
}

const DEFAULT_COLOR = "#bfb3a0";
const DEFAULT_SIGN_COLOR = "#2a2622";
const DEFAULT_SIGN_BACKGROUND = "#f4efe6";
const DEFAULT_WINDOW_FRAME = "#f1ead9";
/** Nodes built at most, whatever the scene says (the server's own limit is MAX_OBJECTS). */
const NODE_BUDGET = 2_000;
/** Nesting followed at most, kinds included (the server checks MAX_DEPTH). */
const MAX_NESTING = 8;

const ONE: Vec3 = [1, 1, 1], ZERO: Vec3 = [0, 0, 0];
const EMPTY_BOX: Box = { min: [0, 0, 0], max: [0, 0, 0] };

/** three.js's default Euler order (XYZ), degrees. */
export function rotationRows(turn: Vec3): [Vec3, Vec3, Vec3] {
  const radians = (deg: number): number => deg * Math.PI / 180;
  const [x, y, z] = [radians(turn[0]), radians(turn[1]), radians(turn[2])];
  const a = Math.cos(x), b = Math.sin(x), c = Math.cos(y), d = Math.sin(y), e = Math.cos(z), f = Math.sin(z);
  const ae = a * e, af = a * f, be = b * e, bf = b * f;
  return [[c * e, -c * f, d], [af + be * d, ae - bf * d, -b * c], [bf - ae * d, be + af * d, a * c]];
}
export function transformBox(box: Box, at: Vec3, turn: Vec3, scale: Vec3 = ONE): Box {
  const [row0, row1, row2] = rotationRows(turn);
  const dot = ([rx, ry, rz]: Vec3, [px, py, pz]: Vec3) => rx * px + ry * py + rz * pz;
  let min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < 8; i++) {
    const p: Vec3 = [(i & 1 ? box.max[0] : box.min[0]) * scale[0], (i & 2 ? box.max[1] : box.min[1]) * scale[1], (i & 4 ? box.max[2] : box.min[2]) * scale[2]];
    const value: Vec3 = [dot(row0, p) + at[0], dot(row1, p) + at[1], dot(row2, p) + at[2]];
    min = perAxis(min, value, Math.min); max = perAxis(max, value, Math.max);
  }
  return { min, max };
}
function union(boxes: Box[]): Box {
  const [first, ...rest] = boxes;
  if (!first) return EMPTY_BOX;
  return rest.reduce((all, b) => ({ min: perAxis(all.min, b.min, Math.min), max: perAxis(all.max, b.max, Math.max) }), { min: [...first.min], max: [...first.max] });
}
/** A group or kind instance: the top centre of its bounding box. */
function topCentre(node: LayoutNode): Vec3 {
  if (node.type !== "group") return [0, node.size[1] * node.scale, 0];
  if (!node.children.length) return [0, 0, 0];
  return [(node.box.min[0] + node.box.max[0]) / 2, node.box.max[1], (node.box.min[2] + node.box.max[2]) / 2];
}
function childBox(child: LayoutNode): Box { return transformBox(child.box, child.at, child.turn); }

interface Context { kinds: NonNullable<HomeScene["kinds"]>; budget: { left: number }; kindStack: string[]; models: SceneModels }

/** One of shape / picture / sign / window / model says what a part is; a part that is none of them is a group, and so is a model that is not drawn. */
function nodeType(part: HomePart, models: SceneModels): NodeType {
  if (part.shape) return "shape";
  if (part.model && Object.hasOwn(models, part.model)) return "model";
  if (part.picture) return "picture";
  if (part.sign !== undefined) return "sign";
  return part.window ? "window" : "group";
}
const DEFAULT_COLORS: Record<NodeType, string> = { shape: DEFAULT_COLOR, group: DEFAULT_COLOR, picture: DEFAULT_COLOR, sign: DEFAULT_SIGN_COLOR, window: DEFAULT_WINDOW_FRAME, model: DEFAULT_COLOR };

/** A part's own node, before its children are built. */
function ownNode(part: HomePart, key: string, type: NodeType, models: SceneModels): LayoutNode {
  const model = type === "model" ? models[part.model!] : undefined;
  return {
    key, type, size: model ? [...model.size] : part.size ?? ONE, scale: part.scale ?? 1, at: part.at ?? ZERO, turn: part.turn ?? ZERO,
    color: part.color ?? DEFAULT_COLORS[type], reactions: part.reactions ?? [],
    children: [], carried: [], box: EMPTY_BOX,
    ...(part.shape ? { shape: part.shape } : {}), ...(part.shape && part.smooth ? { smooth: true } : {}), ...(part.picture ? { picture: part.picture } : {}),
    ...(type === "sign" ? { sign: part.sign, background: part.background ?? DEFAULT_SIGN_BACKGROUND } : {}),
    ...(model ? { model: part.model, modelAt: [-(model.min[0] + model.size[0] / 2), -model.min[1], -(model.min[2] + model.size[2] / 2)] as Vec3 } : {}),
  };
}

/** Only a part that is nothing else is a kind instance; a kind already being expanded above it is not expanded again. */
function kindParts(part: HomePart, type: NodeType, ctx: Context): HomePart[] {
  if (type !== "group" || !part.kind || ctx.kindStack.includes(part.kind)) return [];
  return ctx.kinds[part.kind]?.parts ?? [];
}

function layoutPart(part: HomePart, key: string, depth: number, ctx: Context): LayoutNode | null {
  if (ctx.budget.left <= 0 || depth > MAX_NESTING) return null;
  ctx.budget.left--;
  const type = nodeType(part, ctx.models);
  const node = ownNode(part, key, type, ctx.models);
  const fromKind = kindParts(part, type, ctx);
  if (fromKind.length) ctx.kindStack.push(part.kind!);
  fromKind.forEach((child, i) => { const built = layoutPart(child, `${key}/k${i}`, depth + 1, ctx); if (built) node.children.push(built); });
  if (fromKind.length) ctx.kindStack.pop();
  (part.parts ?? []).forEach((child, i) => { const built = layoutPart(child, `${key}/p${i}`, depth + 1, ctx); if (built) node.children.push(built); });
  node.box = boxOf(node);
  return node;
}

function boxOf(node: LayoutNode): Box {
  const inside = union(node.children.map(childBox));
  const [w, h, d] = node.size;
  const unscaled = node.type === "group" ? (node.children.length ? inside : EMPTY_BOX)
    : node.children.length ? union([{ min: [-w / 2, 0, -d / 2], max: [w / 2, h, d / 2] }, inside]) : { min: [-w / 2, 0, -d / 2], max: [w / 2, h, d / 2] } as Box;
  const s = node.scale;
  return s === 1 ? unscaled : { min: unscaled.min.map((v) => v * s) as Vec3, max: unscaled.max.map((v) => v * s) as Vec3 };
}

export interface SceneLayout {
  /** Objects standing in the room (carried ones hang off their bearer). */
  roots: LayoutNode[];
  /** Nodes built, carried ones included. */
  count: number;
  /** Top-level objects whose `on` could not be followed (missing, itself, or a loop): they stand in the room. */
  unresolved: string[];
}

/** The scene's objects, kinds expanded and `on` resolved. */
export function layoutScene(scene: HomeScene, budget = NODE_BUDGET, models: SceneModels = {}): SceneLayout {
  const ctx: Context = { kinds: scene.kinds ?? {}, budget: { left: budget }, kindStack: [], models };
  const built = scene.objects.map((part, i) => ({ part, node: layoutPart(part, `o${i}`, 0, ctx) }));
  const byId = new Map<string, { part: HomePart; node: LayoutNode | null }>();
  for (const entry of built) if (entry.part.id && entry.node && !byId.has(entry.part.id)) byId.set(entry.part.id, entry);
  // An `on` is followed when its target exists and the chain from there never
  // comes back to this object. (A loop further up breaks where it closes.)
  const resolvable = (start: HomePart): boolean => {
    if (!start.on || start.on === start.id || !byId.has(start.on)) return false;
    const seen = new Set<string>();
    let current: HomePart | undefined = byId.get(start.on)!.part;
    while (current?.id && !seen.has(current.id)) {
      seen.add(current.id);
      if (!current.on) return true;
      if (current.on === start.id) return false;
      current = byId.get(current.on)?.part;
    }
    return true;
  };
  const roots: LayoutNode[] = [], unresolved: string[] = [];
  for (const { part, node } of built) {
    if (!node) continue;
    if (!part.on) { roots.push(node); continue; }
    if (!resolvable(part)) { unresolved.push(part.id ?? node.key); roots.push(node); continue; }
    const bearer = byId.get(part.on)!.node!;
    const top = topCentre(bearer);
    node.at = [top[0] + node.at[0], top[1] + node.at[1], top[2] + node.at[2]];
    bearer.carried.push(node);
  }
  return { roots, count: budget - ctx.budget.left, unresolved };
}

/** A character's body: an instance of `kind`, standing at its own origin. */
export function layoutKind(scene: HomeScene, kind: string, key: string, budget = 400, models: SceneModels = {}): LayoutNode | null {
  if (!scene.kinds?.[kind]) return null;
  return layoutPart({ kind }, key, 0, { kinds: scene.kinds, budget: { left: budget }, kindStack: [], models });
}
