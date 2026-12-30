import type { core } from "zod";
import {
  ASSET_NAME, CONDITIONS, homeSceneSchema, MODEL_NAME, MAX_DEPTH, MAX_KINDS, MAX_OBJECTS, MAX_OTHERS, MAX_REACTIONS, MAX_SCENE_BYTES, MAX_SIGN_CHARS,
  MAX_SPOTS, REACTION_DEFAULTS, REACTIONS, SHAPES, SIGN_VALUES, SMOOTHABLE, type HomePart, type HomeReaction, type HomeScene,
} from "./scene.js";
import { centre, num, perAxis, placeScene, roomBox, vec, whatOf, type Box, type ModelSizes, type Placement, type Vec3 } from "./geometry.js";
import { budgetModels, type HomeModelMeta } from "./model.js";
import { MAX_WAITING_DRAWN } from "./waiting.js";
import { describeReaction } from "./floor-plan.js";
import { NAV_MAX_HOP, type Hurdle } from "./nav.js";
import { characterReach, moverName, moversOf, SceneReach, walkerOf, wanderOnly, type CharacterPlace, type Unreachable } from "./reach.js";
import { PET_MOODS } from "../mcp/pet-types.js";

/**
 * What the zod schema cannot see (references, cycles, counts, bounds,
 * assets), plus warnings. Pure. Tomo reads each problem and edits the file,
 * so each is one sentence naming the place and saying what to change.
 */

export interface HomeCheckResult {
  /** No problems: `scene` is safe to draw. Warnings never make it false. */
  ok: boolean;
  scene?: HomeScene;
  problems: string[];
  warnings: string[];
  /** The models this scene draws, by file name; one it names that is not here is left out of the room, and a warning says why. Only with `options.models`. */
  models?: Record<string, HomeModelMeta>;
}
export interface HomeCheckOptions {
  /** Files present in `home/assets/`. Undefined: pictures are not checked against the folder. */
  assets?: ReadonlySet<string>;
  /** Files in `home/assets/` that cannot be used, with the reason (files.ts listHomeAssets). */
  refusedAssets?: ReadonlyMap<string, string>;
  /** Model files in `home/assets/` that can be used, as model.ts judged them. Undefined: models are not checked, and none counts as drawn. */
  models?: ReadonlyMap<string, HomeModelMeta>;
  /** Model files there that cannot be used, with the reason. */
  refusedModels?: ReadonlyMap<string, string>;
  /** `home/assets/` could not be listed. Not knowing what is there is a problem of its own for a scene that names a file in it: no picture or model is called missing for it. */
  assetsUnlistable?: boolean;
}

/** At most this many problems (and warnings) are listed; the rest are counted. */
export const MAX_LISTED = 40;
/** A part whose centre is further than this outside a wall, the floor or the ceiling is a problem. */
const FAR_OUTSIDE_M = 1;
/** The pet's mood words; a `pet:` condition naming another can never hold. */
export { PET_MOODS };

const PART_KEYS = ["id", "shape", "kind", "picture", "sign", "window", "model", "background", "size", "smooth", "scale", "at", "turn", "color", "on", "reactions", "parts"];
const KNOWN_KEYS = [...PART_KEYS, "version", "name", "room", "light", "kinds", "objects", "spots", "characters", "floor", "walls", "backdrop",
  "angle", "level", "when", "do", "amount", "speed", "facing", "tomo", "visitors", "pet", "spot", "rules", "overflow", "walk", "wander", "radius", "every", "others", "height"];
/** The smallest a sign's text is drawn, as a share of the panel's height, before it is cut with an ellipsis. */
const SIGN_MIN_TEXT_HEIGHT = 0.3;
/** Rough width of the text a `{value}` turns into, in characters. */
const VALUE_WIDTH: Record<string, number> = { subagents: 2, tasks: 2, tool: 8, idle: 6, next_job: 10, status: 28, task: 36 };

class Report {
  problems: string[] = [];
  warnings: string[] = [];
  problem(text: string): void { this.problems.push(text); }
  warn(text: string): void { this.warnings.push(text); }
  models: Record<string, HomeModelMeta> | undefined;
  result(scene?: HomeScene): HomeCheckResult {
    const clip = (list: string[]) => list.length <= MAX_LISTED ? list : [...list.slice(0, MAX_LISTED), `…and ${list.length - MAX_LISTED} more like these.`];
    const ok = this.problems.length === 0 && scene !== undefined;
    return { ok, ...(ok ? { scene } : {}), problems: clip(this.problems), warnings: clip(this.warnings), ...(this.models ? { models: this.models } : {}) };
  }
}

/** Checks the text of a scene file. */
export function checkHomeSceneText(text: string, options: HomeCheckOptions = {}, fileName = "scene.json"): HomeCheckResult {
  const report = new Report();
  if (Buffer.byteLength(text) > MAX_SCENE_BYTES) {
    report.problem(`${fileName} is ${Math.ceil(Buffer.byteLength(text) / 1024)} KiB; the most is ${MAX_SCENE_BYTES / 1024} KiB. Use kinds for repeated things instead of copying them.`);
    return report.result();
  }
  let value: unknown;
  const body = text.replace(/^\uFEFF/, "");
  try { value = JSON.parse(body); }
  catch (error) {
    // Only where, never the parser's message: it quotes the file's text.
    const message = error instanceof Error ? error.message : "";
    const position = Number(/position (\d+)/.exec(message)?.[1] ?? NaN);
    let where = body.trim() === "" ? " (the file is empty)" : message.includes("end of JSON") ? " (it ends too early)" : "";
    if (Number.isFinite(position)) {
      const before = body.slice(0, position).split("\n");
      where = ` near line ${before.length}, column ${before.at(-1)!.length + 1}`;
    }
    report.problem(`${fileName} is not valid JSON${where}. Fix the syntax there: a missing comma or quote, a trailing comma, or a comment (JSON has none).`);
    return report.result();
  }
  return checkHomeScene(value, options);
}

/** Checks a parsed scene. */
export function checkHomeScene(value: unknown, options: HomeCheckOptions = {}): HomeCheckResult {
  const report = new Report();
  const parsed = homeSceneSchema.safeParse(value);
  if (!parsed.success) {
    const seen = new Set<string>();
    for (const issue of parsed.error.issues) {
      const text = describeIssue(issue, value);
      if (!seen.has(text)) { seen.add(text); report.problem(text); }
    }
    return report.result();
  }
  checkWhole(parsed.data, options, report);
  return report.result(parsed.data);
}

// ---------------------------------------------------------------------------
// Schema problems, in words
// ---------------------------------------------------------------------------

/** `objects[3] "screen".parts[1].color`, naming objects by id where they have one. */
function placeName(path: readonly PropertyKey[], root: unknown): string {
  let out = "";
  let node: unknown = root;
  for (const key of path) {
    if (typeof key === "number") out += `[${key}]`;
    else out += out ? `.${String(key)}` : String(key);
    node = node && typeof node === "object" ? (node as Record<PropertyKey, unknown>)[key] : undefined;
    if (typeof key === "number" && node && typeof node === "object" && !Array.isArray(node)) {
      const id = (node as { id?: unknown }).id;
      if (typeof id === "string" && id.length <= 40) out += ` ${JSON.stringify(id)}`;
    }
  }
  return out || "the scene";
}
function valueAt(path: readonly PropertyKey[], root: unknown): unknown {
  let node = root;
  for (const key of path) node = node && typeof node === "object" ? (node as Record<PropertyKey, unknown>)[key] : undefined;
  return node;
}
function shown(value: unknown): string {
  const text = typeof value === "string" ? JSON.stringify(value) : JSON.stringify(value) ?? String(value);
  return text.length > 60 ? `${text.slice(0, 57)}…` : text;
}
/** What a field's string should look like, by the field's name. */
function formatHint(field: string | undefined, parent: string | undefined): string {
  if (field && ["color", "background", "floor", "walls", "backdrop"].includes(field)) return "a colour written as # and six hex digits, like #a9825b";
  if (field === "picture") return `a file name in home/assets/ (lowercase, ending .png, .jpg, .webp or .svg, like ${shown("poster.png")})`;
  if (field === "model") return `a file name in home/assets/ (lowercase, ending .glb, like ${shown("lamp.glb")})`;
  if (field === "when" || parent === "when") return `a condition from the list (${CONDITIONS.join(", ")}), optionally with not: in front, or pet:<mood>`;
  return "lowercase letters, digits and dashes, starting with a letter, at most 40 characters (like desk-lamp)";
}
function didYouMean(word: string, options: readonly string[]): string {
  let best: string | undefined;
  let bestScore = Infinity;
  for (const option of options) {
    const score = distance(word.toLowerCase(), option.toLowerCase());
    if (score < bestScore) { best = option; bestScore = score; }
  }
  return best && bestScore <= Math.max(1, Math.floor(word.length / 3)) ? ` (did you mean ${JSON.stringify(best)}?)` : "";
}
/** Edit distance, one row of the table at a time: `left`, `up` and `diagonal` are the cell's three neighbours. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  let last = b.length;
  for (let i = 1; i <= a.length; i++) {
    let diagonal = i - 1;
    let left = i;
    const next = [left];
    for (const [j, up] of row.slice(1).entries()) {
      left = Math.min(up + 1, left + 1, diagonal + (a[i - 1] === b[j] ? 0 : 1));
      diagonal = up;
      next.push(left);
    }
    row = next;
    last = left;
  }
  return last;
}

/** Where an issue is: its place in words, the field and its parent's name, and the value there. */
interface IssueAt { place: string; field: string | undefined; parent: string | undefined; value: unknown }

function describeIssue(issue: core.$ZodIssue, root: unknown): string {
  const path = issue.path;
  const at: IssueAt = {
    place: placeName(path, root),
    field: typeof path.at(-1) === "string" ? String(path.at(-1)) : undefined,
    parent: path.length > 1 && typeof path.at(-2) === "string" ? String(path.at(-2)) : undefined,
    value: valueAt(path, root),
  };
  const { place, field, value } = at;
  switch (issue.code) {
    case "invalid_type":
      if (value === undefined) return `${place} is missing; add it.`;
      return `${place}: ${shown(value)} should be ${issue.expected === "tuple" ? "a list of three numbers like [1, 0.5, 2]" : `a ${issue.expected}`}.`;
    case "unrecognized_keys":
      return issue.keys.map((key) => `${place}: ${JSON.stringify(key)} is not part of the scene format${didYouMean(key, KNOWN_KEYS)}; remove it or rename it.`).join(" ");
    case "invalid_value":
      return valueIssue(issue, at);
    case "invalid_format":
      if (field === "picture" && typeof value === "string" && !ASSET_NAME.test(value)) {
        return `${place}: ${shown(value)} is not a picture name; it must be ${formatHint(field, at.parent)}, with no folder in front.`;
      }
      if (field === "model" && typeof value === "string" && !MODEL_NAME.test(value)) {
        return `${place}: ${shown(value)} is not a model name; it must be ${formatHint(field, at.parent)}, with no folder in front and never an address: a model is a file in home/assets/.`;
      }
      return `${place}: ${shown(value)} should be ${formatHint(field, at.parent)}.`;
    case "invalid_key":
      return `${place}: the name ${shown(path.at(-1))} should be ${formatHint(undefined, undefined)}; rename it.`;
    case "too_big":
    case "too_small":
      return sizeIssue(issue, at);
    case "invalid_union":
      if (field === "when") return `${place}: ${shown(value)} should be a condition, or a list of one to four conditions; a condition is ${formatHint("when", undefined)}.`;
      return `${place}: ${shown(value)} is not in a shape the format accepts.`;
    case "custom":
      if (field === "every" && Array.isArray(value)) return `${place}: ${shown(value)} has the shortest stay after the longest; write it as [shortest, longest] in seconds, like [${num(Math.min(...value as number[]))}, ${num(Math.max(...value as number[]))}].`;
      return `${place}: ${issue.message}.`;
    default:
      return `${place}: ${issue.message}.`;
  }
}

/** A value off a list: a reaction, a shape, the version, a window, or any other. */
function valueIssue(issue: core.$ZodIssueInvalidValue, { place, field, value }: IssueAt): string {
  if (field === "do") return `${place}: ${shown(value)} is not a reaction${didYouMean(String(value), REACTIONS)}; use one of ${REACTIONS.join(", ")}.`;
  if (field === "shape") return `${place}: ${shown(value)} is not a shape${didYouMean(String(value), SHAPES)}; use one of ${SHAPES.join(", ")}.`;
  if (field === "version") return `${place} must be 1.`;
  if (field === "window") return `${place}: window can only be true (the app draws the sky in it); remove it to make this something else.`;
  return `${place}: ${shown(value)} is not allowed here; use one of ${issue.values.map((v) => JSON.stringify(v)).join(", ")}.`;
}

/** A number, list or text over or under its limit. */
function sizeIssue(issue: core.$ZodIssueTooBig | core.$ZodIssueTooSmall, at: IssueAt): string {
  const { place, field, value } = at;
  const big = issue.code === "too_big";
  const limit = big ? issue.maximum : issue.minimum;
  if (issue.origin === "number") return `${place}: ${shown(value)} is too ${big ? "large" : "small"}; the ${big ? "most" : "least"} is ${String(limit)}.`;
  if (issue.origin === "array") return countIssue(big, limit, at);
  if (issue.origin === "string") {
    if (field === "sign") return `${place}: the sign text is ${String(value).length} characters; the most is ${MAX_SIGN_CHARS}. Shorten it.`;
    return `${place} is too ${big ? "long" : "short"}; the ${big ? "most" : "least"} is ${String(limit)} characters.`;
  }
  return `${place} is too ${big ? "large" : "small"} (limit ${String(limit)}).`;
}

/** A list with too many or too few entries, said for what the list is. */
function countIssue(big: boolean, limit: number | bigint, { place, field, parent, value }: IssueAt): string {
  const n = Array.isArray(value) ? value.length : 0;
  if (field === "size" || field === "at" || field === "turn") return `${place} must be exactly three numbers [x, y, z]; it has ${n}.`;
  if (field === "reactions") return `${place} has ${n} reactions; the most is ${MAX_REACTIONS}. Split them over parts.`;
  if (field === "every") return `${place} must be two numbers [shortest, longest], the seconds it stays at each spot, like [30, 90]; it has ${n}.`;
  if (field === "spots" && parent === "wander") {
    return big ? `${place} has ${n} entries; the most is ${String(limit)}. Keep the spots it strolls between to a few.`
      : `${place} has ${n} ${n === 1 ? "entry" : "entries"}; the least is ${String(limit)}. With one spot there is nowhere to walk to: add another, or remove wander.`;
  }
  return `${place} has ${n} entries; the ${big ? "most" : "least"} is ${String(limit)}.`;
}

// ---------------------------------------------------------------------------
// Whole-scene problems
// ---------------------------------------------------------------------------

type HomeKind = NonNullable<HomeScene["kinds"]>[string];

interface Visit { part: HomePart; place: string; top: boolean; kind?: string }

/** What every part is checked against, the same for each: the kinds, the top-level ids, the kinds characters are drawn with. */
interface PartRules {
  readonly kinds: ReadonlyMap<string, HomeKind>;
  readonly firstId: ReadonlyMap<string, number>;
  readonly visitorKinds: ReadonlySet<string>;
  readonly bodyKinds: ReadonlySet<string>;
  readonly options: HomeCheckOptions;
  /** The models that are drawn (undefined: not checked). */
  readonly drawn: ModelSizes | undefined;
}

function checkWhole(scene: HomeScene, given: HomeCheckOptions, report: Report): void {
  let options = given;
  if (given.assetsUnlistable && (namedPictures(scene).size > 0 || placedModels(scene).size > 0)) {
    report.problem("home/assets/ could not be listed, so the pictures and models this scene names cannot be looked at; make the folder readable (it must be an ordinary folder Tomo can open).");
    options = {};
  }
  const kinds = new Map(Object.entries(scene.kinds ?? {}));
  const kindNames = [...kinds.keys()];
  const spots = scene.spots ?? {};

  if (kindNames.length > MAX_KINDS) report.problem(`kinds has ${kindNames.length} entries; the most is ${MAX_KINDS}. Merge kinds that look alike.`);
  if (Object.keys(spots).length > MAX_SPOTS) report.problem(`spots has ${Object.keys(spots).length} entries; the most is ${MAX_SPOTS}. Remove spots nothing uses.`);

  const drawn = checkModelBudget(scene, options, report);
  const rules: PartRules = { kinds, firstId: topLevelIds(scene, report), visitorKinds: bodyKindSet(scene, "visitors"), bodyKinds: bodyKindSet(scene, "all"), options, drawn };
  const visits = everyPart(scene, kinds);
  for (const visit of visits) checkPart(visit, rules, report);
  const usedKinds = new Set(visits.flatMap(({ part }) => (part.kind !== undefined ? [part.kind] : [])));
  checkOnCycles(scene, rules.firstId, report);
  checkKindCycles(kinds, report);
  checkCounts(scene, report);
  checkCharacters(scene, usedKinds, report);
  for (const name of kindNames) if (!usedKinds.has(name)) report.warn(`kinds.${name} is defined but nothing uses it; remove it, or use it with "kind": ${JSON.stringify(name)}.`);
  checkPlacement(scene, drawn, report);
  if (report.problems.length === 0) checkReach(scene, drawn, report);
}

/**
 * How often each model is placed, kinds expanded, in the order they first
 * appear. A character's body counts once; a visitor's as often as visitors
 * are drawn (every seat, and the queue at `overflow`), by the heaviest of
 * the visitor kinds.
 */
export function placedModels(scene: HomeScene): Map<string, number> {
  const kinds = new Map(Object.entries(scene.kinds ?? {}));
  const memo = new Map<string, Map<string, number>>();
  const add = (into: Map<string, number>, from: ReadonlyMap<string, number>, times = 1) => { for (const [name, n] of from) into.set(name, Math.min(1e9, (into.get(name) ?? 0) + n * times)); };
  const ofKind = (name: string, stack: string[]): Map<string, number> => {
    const known = memo.get(name);
    if (known) return known;
    const kind = kinds.get(name);
    const found = new Map<string, number>();
    if (!kind || stack.includes(name)) return found;
    for (const part of kind.parts) add(found, ofPart(part, [...stack, name]));
    memo.set(name, found);
    return found;
  };
  const ofPart = (part: HomePart, stack: string[]): Map<string, number> => {
    const found = new Map<string, number>();
    if (part.model !== undefined) found.set(part.model, 1);
    if (part.kind !== undefined) add(found, ofKind(part.kind, stack));
    for (const sub of part.parts ?? []) add(found, ofPart(sub, stack));
    return found;
  };
  const placed = new Map<string, number>();
  for (const object of scene.objects) add(placed, ofPart(object, []));
  for (const [, mover] of moversOf(scene)) add(placed, ofKind(mover.kind, []));
  const visitors = scene.characters?.visitors;
  if (visitors) {
    const drawn = visitors.spots.length + (visitors.overflow !== undefined ? MAX_WAITING_DRAWN : 0);
    const heaviest = new Map<string, number>();
    for (const kind of new Set([visitors.kind, ...Object.values(visitors.kinds ?? {})])) for (const [name, n] of ofKind(kind, [])) heaviest.set(name, Math.max(heaviest.get(name) ?? 0, n));
    add(placed, heaviest, drawn);
  }
  return placed;
}

/** The models a scene draws from the usable files there are: each named file that exists and can be used, as far as the room's totals go (model.ts). */
export function drawnModels(scene: HomeScene, models: ReadonlyMap<string, HomeModelMeta>): { drawn: Map<string, HomeModelMeta>; over: Map<string, string> } {
  return budgetModels(placedModels(scene), models);
}

/** A model over the room's totals is left out, and said once. */
function checkModelBudget(scene: HomeScene, options: HomeCheckOptions, report: Report): ModelSizes | undefined {
  if (!options.models) return undefined;
  const { drawn, over } = drawnModels(scene, options.models);
  for (const [name, reason] of over) report.warn(`model ${JSON.stringify(name)} is not drawn (the rest of the room is): ${reason}. Place fewer models, or lighter ones.`);
  report.models = Object.fromEntries(drawn);
  return drawn;
}

/** Each top-level id and the first object that has it; a repeated one is a problem. */
function topLevelIds(scene: HomeScene, report: Report): Map<string, number> {
  const firstId = new Map<string, number>();
  scene.objects.forEach((object, index) => {
    if (!object.id) return;
    const first = firstId.get(object.id);
    if (first === undefined) firstId.set(object.id, index);
    else report.problem(`objects[${index}] ${JSON.stringify(object.id)}: objects[${first}] already has this id; give each top-level object its own id.`);
  });
  return firstId;
}

/** Every node, in the objects and in the kinds, with its place in words. */
function everyPart(scene: HomeScene, kinds: Map<string, HomeKind>): Visit[] {
  const visits: Visit[] = [];
  const collect = (part: HomePart, place: string, top: boolean, kind?: string) => {
    if (visits.length > 20_000) return;
    visits.push({ part, place, top, ...(kind ? { kind } : {}) });
    (part.parts ?? []).forEach((sub, i) => collect(sub, `${place}.parts[${i}]${sub.id ? ` ${JSON.stringify(sub.id)}` : ""}`, false, kind));
  };
  scene.objects.forEach((object, i) => collect(object, `objects[${i}]${object.id ? ` ${JSON.stringify(object.id)}` : ""}`, true));
  for (const [name, kind] of kinds) kind.parts.forEach((part, i) => collect(part, `kinds.${name}.parts[${i}]${part.id ? ` ${JSON.stringify(part.id)}` : ""}`, false, name));
  return visits;
}

function checkPart({ part, place, top, kind }: Visit, rules: PartRules, report: Report): void {
  const what = whatOf(part);
  if (what.length > 1) report.problem(`${place}: it is a ${what.join(" and a ")} at once; a part is exactly one of shape, kind, picture, sign, window or model. Split it into separate parts.`);
  if (what.length === 0 && !(part.parts?.length)) report.problem(`${place}: it is nothing: give it a shape, kind, picture, sign, window or model, or parts to group.`);
  if (part.kind !== undefined && !rules.kinds.has(part.kind)) {
    const kindNames = [...rules.kinds.keys()];
    report.problem(`${place}: kind ${JSON.stringify(part.kind)} is not defined${didYouMean(part.kind, kindNames)}; add it under kinds or use one of ${kindNames.length ? kindNames.join(", ") : "(none defined)"}.`);
  }
  if (part.on !== undefined) checkOn(part, place, top, rules.firstId, report);
  if (part.picture !== undefined) checkPicture(part.picture, place, rules.options, report);
  if (part.model !== undefined) checkModel(part, place, rules.options, report);
  warnIdleFields(part, place, what, report);
  if (part.sign !== undefined) checkSign(part, place, kind !== undefined && rules.visitorKinds.has(kind), report);
  (part.reactions ?? []).forEach((reaction, i) => checkReaction(reaction, `${place}.reactions[${i}]`, kind, rules.bodyKinds, report));
}

/** size, smooth and background where they do nothing (`what`: what the part is). */
function warnIdleFields(part: HomePart, place: string, what: readonly string[], report: Report): void {
  if (part.model !== undefined) {
    const idle = [...(part.size !== undefined ? ["size"] : []), ...(part.color !== undefined ? ["color"] : [])];
    if (idle.length) report.warn(`${place}: ${idle.join(" and ")} ${idle.length > 1 ? "do" : "does"} nothing on a model: it has the size and colours of its file; to make it bigger or smaller use "scale" (like "scale": 0.5). Remove ${idle.length > 1 ? "them" : "it"} here.`);
    const recolour = (part.reactions ?? []).find((r) => r.do === "glow" || r.do === "tint");
    if (recolour) report.warn(`${place}: ${recolour.do} does not change a model (it keeps its file's own materials); show, hide, bob, spin, swing and pulse do. Remove it, or put a shape beside the model to ${recolour.do}.`);
  }
  if (part.size !== undefined && part.model === undefined && !what.some((w) => w === "shape" || w === "picture" || w === "sign" || w === "window")) {
    report.warn(`${place}: size means nothing on a ${what.includes("kind") ? "kind instance" : "group"}; to make it bigger or smaller use "scale" (like "scale": 1.5), which grows it and everything in it.`);
  }
  if (part.smooth && !(part.shape && (SMOOTHABLE.includes(part.shape) || part.shape === "rounded-box" || part.shape === "capsule"))) {
    report.warn(`${place}: smooth does nothing on a ${part.shape ?? what[0] ?? "group"}; ${part.shape ? 'for soft edges use "shape": "rounded-box"' : `it works on a ${SMOOTHABLE.join(", ")}, and is not passed on to the parts inside, so set it on those`}. Remove it here.`);
  }
  if (part.background !== undefined && part.sign === undefined) report.warn(`${place}: background only colours a sign's panel, and this part is not a sign; remove it or use color.`);
}

function checkOn(part: HomePart, place: string, top: boolean, firstId: ReadonlyMap<string, number>, report: Report): void {
  if (!top) report.problem(`${place}: on is only for top-level objects; place a part with at, relative to its parent, instead.`);
  else if (part.on === part.id) report.problem(`${place}: it sits on itself; on must name another top-level object.`);
  else if (!firstId.has(part.on!)) report.problem(`${place}: on ${JSON.stringify(part.on)} names no top-level object${didYouMean(part.on!, [...firstId.keys()])}; use the id of the object it rests on.`);
}

/**
 * What a picture that cannot be used is to the check. "warn": it costs only
 * itself, like a model: its panel stays empty, the scene is served and later
 * edits take effect. ("problem" would hold the whole scene back at the last
 * good one until the picture is put right.) The one place that decides.
 */
const PICTURE_TROUBLE: "warn" | "problem" = "warn";

function checkPicture(picture: string, place: string, options: HomeCheckOptions, report: Report): void {
  const refused = options.refusedAssets?.get(picture);
  if (refused) report[PICTURE_TROUBLE](`${place}: picture ${JSON.stringify(picture)} is in home/assets/ but cannot be used: ${refused}. Its panel stays empty (the rest of the room is drawn); replace the file, or remove the picture.`);
  else if (options.assets && !options.assets.has(picture)) report[PICTURE_TROUBLE](`${place}: picture ${JSON.stringify(picture)} is not in home/assets/, so its panel stays empty (the rest of the room is drawn); put the image file there under exactly that name, or remove the picture.`);
}

/** Every picture a scene names, in its objects and its kinds. */
export function namedPictures(scene: HomeScene): Set<string> {
  const found = new Set<string>();
  const walk = (parts: readonly HomePart[] | undefined, depth: number): void => {
    if (depth > 16) return;
    for (const part of parts ?? []) { if (part.picture !== undefined) found.add(part.picture); walk(part.parts, depth + 1); }
  };
  walk(scene.objects, 0);
  for (const kind of Object.values(scene.kinds ?? {})) walk(kind.parts, 0);
  return found;
}

/** A model that is missing or refused costs only itself: a warning, never a problem. */
function checkModel(part: HomePart, place: string, options: HomeCheckOptions, report: Report): void {
  const model = part.model!;
  if (!options.models) return;
  const refused = options.refusedModels?.get(model);
  if (refused) report.warn(`${place}: model ${JSON.stringify(model)} is in home/assets/ but cannot be used: ${refused}. It is not drawn (the rest of the room is); replace the file, or remove this part.`);
  else if (!options.models.has(model)) report.warn(`${place}: model ${JSON.stringify(model)} is not in home/assets/, so it is not drawn (the rest of the room is); put the .glb file there under exactly that name, or remove this part.`);
}

/** `at`: the reaction's place in words. */
function checkReaction(reaction: HomeReaction, at: string, kind: string | undefined, bodyKinds: ReadonlySet<string>, report: Report): void {
  const cap = (REACTION_DEFAULTS as Record<string, { max?: number }>)[reaction.do]?.max;
  if (cap !== undefined && reaction.amount !== undefined && reaction.amount > cap) {
    report.warn(`${at}: ${reaction.do} amount ${num(reaction.amount)} is above its cap of ${num(cap)} and will be drawn as ${num(cap)}; use ${num(cap)} or less.`);
  }
  if (reaction.do === "tint" && !reaction.color) report.problem(`${at}: tint needs a color to change to; add "color": "#rrggbb".`);
  for (const condition of Array.isArray(reaction.when) ? reaction.when : [reaction.when]) {
    const mood = /^(?:not:)?pet:(.+)$/.exec(condition)?.[1];
    if (mood && !(PET_MOODS as readonly string[]).includes(mood)) report.warn(`${at}: pet:${mood} can never hold; the pet's moods are ${PET_MOODS.join(", ")}.`);
  }
  if (asksWalking(reaction.when) && (kind === undefined || !bodyKinds.has(kind))) {
    report.warn(`${at}: walking only holds on a character's own body (a part of the kind it is drawn with), and this is ${kind === undefined ? "an object in the room" : `in kind ${JSON.stringify(kind)}, which no character is drawn with`}, so ${reaction.when.includes("not:walking") ? "not:walking always holds" : "it never holds"} here; move the reaction into the character's kind, or remove it.`);
  }
}

/** `on` cycles (a → b → a): each object is on the floor otherwise. */
function checkOnCycles(scene: HomeScene, firstId: ReadonlyMap<string, number>, report: Report): void {
  scene.objects.forEach((object, index) => {
    const chain: number[] = [index];
    let at = object.on !== undefined ? firstId.get(object.on) : undefined;
    while (at !== undefined && at !== index && !chain.includes(at)) { chain.push(at); const on = scene.objects[at]?.on; at = on !== undefined ? firstId.get(on) : undefined; }
    if (at === index && chain.length > 1 && Math.min(...chain) === index) {
      report.problem(`objects[${index}]: ${chain.map((i) => JSON.stringify(scene.objects[i]?.id ?? `objects[${i}]`)).join(" sits on ")} sits on ${JSON.stringify(object.id)} again; something must stand on the floor. Remove one of these on.`);
    }
  });
}

/** The kinds characters are drawn with and every kind those are built from: `{task}` on a visitor, `walking` on any character. */
function bodyKindSet(scene: HomeScene, which: "visitors" | "all"): Set<string> {
  const c = scene.characters;
  const visitors = c?.visitors ? [c.visitors.kind, ...Object.values(c.visitors.kinds ?? {})] : [];
  const queue = which === "visitors" ? visitors : [...visitors, ...moversOf(scene).map(([, m]) => m.kind)];
  const found = new Set<string>();
  const visit = (parts: readonly HomePart[] | undefined): void => {
    for (const part of parts ?? []) { if (part.kind) queue.push(part.kind); visit(part.parts); }
  };
  while (queue.length) {
    const name = queue.pop()!;
    if (found.has(name)) continue;
    found.add(name);
    visit(scene.kinds?.[name]?.parts);
  }
  return found;
}

/** Whether a `when` asks `walking` (or `not:walking`). */
function asksWalking(when: string | readonly string[]): boolean {
  return (typeof when === "string" ? [when] : when).some((c) => c === "walking" || c === "not:walking");
}

function checkSign(part: HomePart, place: string, onVisitor: boolean, report: Report): void {
  const text = part.sign!;
  let width = 0;
  let rest = text;
  for (const match of text.matchAll(/\{([^{}]*)\}/g)) {
    const [whole, name] = match;
    if (name === undefined) continue;
    if (!(SIGN_VALUES as readonly string[]).includes(name)) report.problem(`${place}: the sign shows {${name}}, which is not a value; use ${SIGN_VALUES.map((v) => `{${v}}`).join(", ")}, or remove the braces.`);
    else {
      if (name === "task" && !onVisitor) report.warn(`${place}: {task} is only filled in on a visitor's own sign (a part of the visitors kind); here it stays empty.`);
      width += VALUE_WIDTH[name] ?? 8;
    }
    rest = rest.replace(whole, "");
  }
  width += [...rest].length;
  // The page shrinks a sign's line to 30% of the panel and then cuts it
  // (web/src/home/three/resources.ts drawSign); glyphs are about 0.55 as wide
  // as tall. Warns only for text cut even at the smallest size.
  const [w, h] = part.size ?? [1, 1, 1];
  const needed = width * h * SIGN_MIN_TEXT_HEIGHT * 0.55;
  if (needed > w * 1.05) report.warn(`${place}: the sign ${JSON.stringify(text)} needs about ${num(needed)} m even at its smallest text, but the panel is ${num(w)} m wide, so it will be cut short; make it wider, lower, or shorten the text.`);
}

function checkKindCycles(kinds: ReadonlyMap<string, { parts: HomePart[] }>, report: Report): void {
  const uses = new Map<string, Set<string>>();
  const gather = (part: HomePart, into: Set<string>) => { if (part.kind !== undefined) into.add(part.kind); for (const sub of part.parts ?? []) gather(sub, into); };
  for (const [name, kind] of kinds) { const set = new Set<string>(); for (const part of kind.parts) gather(part, set); uses.set(name, set); }
  const reported = new Set<string>();
  const state = new Map<string, "open" | "done">();
  const visit = (name: string, stack: string[]) => {
    state.set(name, "open");
    for (const next of uses.get(name) ?? []) {
      if (!uses.has(next)) continue;
      if (state.get(next) === "open") {
        const cycle = [...stack.slice(stack.indexOf(next)), next];
        const key = [...new Set(cycle)].sort().join(",");
        if (!reported.has(key)) {
          reported.add(key);
          report.problem(cycle.length === 2
            ? `kinds.${next}: it uses itself; a kind cannot contain itself. Remove "kind": ${JSON.stringify(next)} from its parts.`
            : `kinds.${next}: ${cycle.map((k) => JSON.stringify(k)).join(" uses ")}, a circle; a kind cannot contain itself. Remove one of these kind references.`);
        }
      } else if (!state.has(next)) visit(next, [...stack, next]);
    }
    state.set(name, "done");
  };
  for (const name of uses.keys()) if (!state.has(name)) visit(name, [name]);
}

/** Expanded part count and depth, kinds included; cycles count as nothing more. */
function checkCounts(scene: HomeScene, report: Report): void {
  const kinds = new Map(Object.entries(scene.kinds ?? {}));
  const memo = new Map<string, { count: number; depth: number }>();
  const ofKind = (name: string, stack: string[]): { count: number; depth: number } => {
    const known = memo.get(name);
    if (known) return known;
    const kind = kinds.get(name);
    if (!kind || stack.includes(name)) return { count: 0, depth: 0 };
    let count = 0; let depth = 0;
    for (const part of kind.parts) { const r = ofPart(part, [...stack, name]); count += r.count; depth = Math.max(depth, r.depth); }
    const result = { count: Math.min(count, 1e9), depth };
    memo.set(name, result);
    return result;
  };
  const ofPart = (part: HomePart, stack: string[]): { count: number; depth: number } => {
    let count = 1; let below = 0;
    if (part.kind !== undefined) { const k = ofKind(part.kind, stack); count += k.count; below = Math.max(below, k.depth); }
    for (const sub of part.parts ?? []) { const r = ofPart(sub, stack); count += r.count; below = Math.max(below, r.depth); }
    return { count: Math.min(count, 1e9), depth: below + 1 };
  };
  let total = 0;
  scene.objects.forEach((object, index) => {
    const r = ofPart(object, []);
    total += r.count;
    if (r.depth > MAX_DEPTH) report.problem(`objects[${index}]${object.id ? ` ${JSON.stringify(object.id)}` : ""}: it nests ${r.depth} levels deep once kinds are expanded; the most is ${MAX_DEPTH} (object → part → part → part). Flatten it, or make the inner parts direct parts.`);
  });
  if (total > MAX_OBJECTS) {
    const heavy = [...kinds.keys()].map((name) => ({ name, count: ofKind(name, []).count })).filter((k) => k.count > 1).sort((a, b) => b.count - a.count).slice(0, 3);
    report.problem(`The scene has ${total} parts once kinds are expanded; the most is ${MAX_OBJECTS}. Use fewer copies or simpler kinds${heavy.length ? ` (${heavy.map((k) => `${k.name}: ${k.count} parts each`).join(", ")})` : ""}.`);
  }
}

function checkCharacters(scene: HomeScene, usedKinds: Set<string>, report: Report): void {
  const kindNames = Object.keys(scene.kinds ?? {});
  const spotNames = Object.keys(scene.spots ?? {});
  const characters = scene.characters;
  if (!characters) return;
  const needKind = (place: string, name: string) => {
    usedKinds.add(name);
    if (!kindNames.includes(name)) report.problem(`${place}: kind ${JSON.stringify(name)} is not defined${didYouMean(name, kindNames)}; add it under kinds, or use one of ${kindNames.length ? kindNames.join(", ") : "(none defined)"}.`);
  };
  const needSpot = (place: string, name: string) => {
    if (!spotNames.includes(name)) report.problem(`${place}: spot ${JSON.stringify(name)} is not defined${didYouMean(name, spotNames)}; add it under spots, or use one of ${spotNames.length ? spotNames.join(", ") : "(none defined)"}.`);
  };
  /** A `pet:` mood a condition names must be one the pet can have. */
  const checkMoods = (place: string, when: string | string[]) => {
    for (const condition of Array.isArray(when) ? when : [when]) {
      const mood = /^(?:not:)?pet:(.+)$/.exec(condition)?.[1];
      if (mood && !(PET_MOODS as readonly string[]).includes(mood)) report.warn(`${place}: pet:${mood} can never hold; the pet's moods are ${PET_MOODS.join(", ")}.`);
    }
  };
  /** `walking` says how a body looks on the way; where a character goes cannot hang on it. */
  const noWalking = (place: string, when: string | string[]) => {
    if (asksWalking(when)) report.warn(`${place}: walking only holds for reactions on a character's own body; where a character goes cannot depend on it, so here it never holds (and not:walking always does). Remove it.`);
  };
  /** A rule's spot must exist, and its moods be real. */
  const checkRule = (place: string, rule: { when: string | string[]; spot: string }) => {
    needSpot(`${place}.spot`, rule.spot);
    checkMoods(place, rule.when);
    noWalking(`${place}.when`, rule.when);
  };
  /** Every wander spot must exist, each listed once; its `when` must be able to hold (Tomo wanders only while idle). */
  const checkWander = (place: string, wander: NonNullable<NonNullable<typeof characters.tomo>["wander"]>, tomo: boolean) => {
    wander.spots.forEach((spot, i) => {
      needSpot(`${place}.spots[${i}]`, spot);
      if (wander.spots.indexOf(spot) !== i) report.warn(`${place}.spots[${i}]: ${JSON.stringify(spot)} is listed twice; list each spot once.`);
    });
    if (wander.when === undefined) return;
    checkMoods(`${place}.when`, wander.when);
    noWalking(`${place}.when`, wander.when);
    const never = (Array.isArray(wander.when) ? wander.when : [wander.when]).find((c) => c === "working" || c === "not:idle" || /^by:/.test(c));
    if (tomo && never) report.warn(`${place}.when: ${JSON.stringify(never)} never holds while you are idle, and you only wander while idle, so you never wander; remove it from when.`);
  };
  const others = Object.keys(characters.others ?? {});
  if (others.length > MAX_OTHERS) report.problem(`characters.others has ${others.length} entries; the most is ${MAX_OTHERS}. Keep the ones that matter most.`);
  const checkMover = (who: string, mover: NonNullable<typeof characters.tomo>) => {
    const place = `characters.${who}`;
    needKind(`${place}.kind`, mover.kind);
    needSpot(`${place}.spot`, mover.spot);
    (mover.rules ?? []).forEach((rule, i) => checkRule(`${place}.rules[${i}]`, rule));
    if (mover.wander) checkWander(`${place}.wander`, mover.wander, who === "tomo");
  };
  if (characters.tomo) checkMover("tomo", characters.tomo);
  if (characters.visitors) {
    const visitors = characters.visitors;
    needKind("characters.visitors.kind", visitors.kind);
    for (const [type, kind] of Object.entries(visitors.kinds ?? {})) needKind(`characters.visitors.kinds.${type}`, kind);
    visitors.spots.forEach((spot, i) => {
      needSpot(`characters.visitors.spots[${i}]`, spot);
      if (visitors.spots.indexOf(spot) !== i) report.warn(`characters.visitors.spots[${i}]: ${JSON.stringify(spot)} is listed twice, so two visitors would sit in one place; list each spot once.`);
    });
    if (visitors.overflow !== undefined) needSpot("characters.visitors.overflow", visitors.overflow);
  }
  for (const [who, mover] of moversOf(scene)) if (who !== "tomo") checkMover(who, mover);
}

type Axis = 0 | 1 | 2;
const AXES: readonly Axis[] = [0, 1, 2];
function outsideBy(point: Readonly<Vec3>, room: Box): { axis: Axis; side: "min" | "max"; by: number } | undefined {
  let worst: { axis: Axis; side: "min" | "max"; by: number } | undefined;
  for (const axis of AXES) {
    const below = room.min[axis] - point[axis];
    const above = point[axis] - room.max[axis];
    if (below > (worst?.by ?? 0)) worst = { axis, side: "min", by: below };
    if (above > (worst?.by ?? 0)) worst = { axis, side: "max", by: above };
  }
  return worst;
}
const WALL = [["left wall", "right wall"], ["floor", "ceiling"], ["back wall", "front (the viewer's side)"]] as const;

function checkPlacement(scene: HomeScene, models: ModelSizes | undefined, report: Report): void {
  const room = roomBox(scene);
  const [w, h, d] = scene.room.size;
  const extent = `the room is ${num(w)} m wide (x from ${num(-w / 2)} to ${num(w / 2)}), ${num(h)} m high and ${num(d)} m deep (z from ${num(-d / 2)} to ${num(d / 2)})`;
  const placement = placeScene(scene, models);
  const name = ({ index, part }: { index: number; part: HomePart }) => `objects[${index}]${part.id ? ` ${JSON.stringify(part.id)}` : ""}`;
  for (const object of placement.objects) {
    // A model made in other units (centimetres, millimetres) comes out many times too big.
    const huge = object.leaves.find((leaf) => leaf.part.model !== undefined && AXES.some((axis) => leaf.box.max[axis] - leaf.box.min[axis] > scene.room.size[axis] + 0.01));
    if (huge) {
      const sides = perAxis(huge.box.max, huge.box.min, (hi, lo) => hi - lo);
      report.warn(`${name(object)}: model ${JSON.stringify(huge.part.model)} is ${num(sides[0])} m wide, ${num(sides[1])} m high and ${num(sides[2])} m deep as placed, larger than the room; ${extent}. Make it smaller with "scale" (0.1 to 10; a group around it can scale again).`);
    }
    for (const leaf of object.leaves) {
      const at = centre(leaf.box);
      const out = outsideBy(at, room);
      if (out && out.by > FAR_OUTSIDE_M) {
        report.problem(`${name(object)}: a part of it is centred at ${vec(at)}, ${num(out.by)} m beyond the ${WALL[out.axis][out.side === "min" ? 0 : 1]}; ${extent}. Move it inside.`);
        break;
      }
    }
  }
  for (const [spot, value] of Object.entries(scene.spots ?? {})) {
    const out = outsideBy(value.at, room);
    if (out && out.by > FAR_OUTSIDE_M) report.problem(`spots.${spot}: it is at ${vec(value.at)}, ${num(out.by)} m beyond the ${WALL[out.axis][out.side === "min" ? 0 : 1]}; ${extent}. Move it inside.`);
  }
  // Two solid objects in the same space (a desk through a bed). Parts of one
  // object, and an object with what it sits on, are meant to touch.
  const onChain = (object: { on?: number }): Set<number> => {
    const chain = new Set<number>();
    let at = object.on;
    while (at !== undefined && !chain.has(at)) { chain.add(at); at = placement.objects[at]?.on; }
    return chain;
  };
  const chained = placement.objects.map((object) => ({ object, chain: onChain(object) }));
  let warned = 0;
  for (const [i, a] of chained.entries()) {
    if (warned >= MAX_LISTED) break;
    for (const b of chained.slice(i + 1)) {
      if (warned >= MAX_LISTED) break;
      if (a.chain.has(b.object.index) || b.chain.has(a.object.index)) continue;
      const hit = overlap(a.object.leaves, b.object.leaves);
      if (hit) {
        warned++;
        report.warn(`${name(a.object)} and ${name(b.object)} occupy the same space around ${vec(hit)}; move one of them, or put one on the other with on.`);
      }
    }
  }
}

/** Warnings only: the page fades the character out and in there instead. */
function checkReach(scene: HomeScene, models: ModelSizes | undefined, report: Report): void {
  const reach = new SceneReach(scene, placeScene(scene, models));
  const room = scene.room.size;
  const extent = `x from ${num(-room[0] / 2)} to ${num(room[0] / 2)}, z from ${num(-room[2] / 2)} to ${num(room[2] / 2)}`;
  const say = (found: Unreachable, at: CharacterPlace, radius: number, stuck: boolean, many: boolean) => {
    const noun = at.queue ? "the place" : "the spot";
    const instead = wanderOnly(at)
      ? (stuck ? "So it never wanders there." : `So it does not wander there from ${many ? "those places" : "there"}.`)
      : `${stuck ? "Every move to or from there fades out and back in instead" : "It fades out and back in instead"} (it still gets there).`;
    return `${whyNot(found, scene, reach.placement, noun, extent)} ${instead} ${howToFix(found, radius, reach.placement, !!at.queue)}`;
  };
  for (const { who, stuck, cut } of characterReach(reach, scene)) {
    const radius = walkerOf(who, scene).radius;
    for (const { at, found } of stuck) {
      report.warn(`${at.place}: ${moverName(who)} cannot walk to or from ${placeWords(at)}: ${say(found, at, radius, true, false)}`);
    }
    for (const { to, from, found } of cut) {
      const list = from.slice(0, 4).map(placeWords);
      const more = from.length > 4 ? ` or ${from.length - 4} more places` : "";
      const froms = list.length > 1 && !more ? `${list.slice(0, -1).join(", ")} or ${list.at(-1)}` : `${list.join(", ")}${more}`;
      report.warn(`${to.place}: ${moverName(who)} cannot walk to ${placeWords(to)} from ${froms}: ${say(found, to, radius, false, from.length > 1)}`);
    }
  }
}
/** A place in words: `"desk-chair"`, or `the 3rd place in the queue at "hall", at (x, y, z)`. */
function placeWords(at: CharacterPlace): string {
  return at.queue ? `the ${ordinal(at.queue + 1)} place in the queue at ${JSON.stringify(at.spot)}, at ${vec(at.at)}` : JSON.stringify(at.spot);
}
function ordinal(n: number): string {
  const tens = n % 100;
  return `${n}${tens >= 11 && tens <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th"}`;
}
function whyNot(found: Unreachable, scene: HomeScene, placement: Placement, noun: string, extent: string): string {
  const near = Number.isFinite(found.nearest) ? `${num(found.nearest)} m from ${noun}` : "nowhere (there is no free floor)";
  const what = blockerWords(found.blockers, scene, placement);
  switch (found.why) {
    case "outside": return `${noun} is outside the room (${extent}).`;
    case "hop": return `the nearest floor it can reach is ${near}, but every hop from the floor within ${num(NAV_MAX_HOP)} m of it is blocked by ${what}.`;
    case "far": return `the nearest floor it can reach is ${near} (it hops at most ${num(NAV_MAX_HOP)} m)${what ? `; the nearest thing in the way is ${what}` : ""}.`;
    case "crowded": return `${noun} is on the floor but too close to ${what || "the wall"} for it to stand there.`;
    case "walled": return `${noun} is on the floor, cut off from where it can walk; the nearest floor it can reach is ${near}${what ? `, and the nearest thing in the way is ${what}` : ""}.`;
  }
}
function howToFix(found: Unreachable, radius: number, placement: Placement, queue: boolean): string {
  const gap = num(Math.ceil((2 * radius + 0.1) * 10 - 1e-9) / 10);
  const fix = queue ? "Move the overflow spot, or turn it so the queue runs into the open."
    : found.why === "outside" ? "Move the spot inside the room."
      : found.why === "hop" ? "Move the spot, or move what is in the way of the hop."
        : found.why === "crowded" ? "Move the spot into the open, or move what it is too close to."
          : `Move the spot, or open a gap at least ${gap} m wide next to it.`;
  const toggled = found.blockers.some((h) => placement.objects[h.object]?.leaves[h.leaf]?.toggles);
  return toggled ? `${fix} A part that is shown or hidden by a reaction is in the way even while it is not drawn.` : fix;
}
/** "objects[31] (a tidepool), with parts shown only while the pet is sleeping", for at most three objects. */
function blockerWords(blockers: readonly Hurdle[], scene: HomeScene, placement: Placement): string {
  const byObject = new Map<number, Set<string>>();
  for (const h of blockers) {
    const words = byObject.get(h.object) ?? new Set<string>();
    const leaf = placement.objects[h.object]?.leaves[h.leaf];
    for (const toggle of leaf?.toggles ?? []) words.add(describeReaction(toggle));
    byObject.set(h.object, words);
  }
  const named = [...byObject].slice(0, 3).map(([index, toggles]) => {
    const object = scene.objects[index];
    const name = `objects[${index}]${object?.id ? ` ${JSON.stringify(object.id)}` : object?.kind ? ` (a ${object.kind})` : ""}`;
    const list = [...toggles];
    return list.length ? `${name}, including a part ${list.length > 1 ? `${list.slice(0, -1).join(", ")} and another ${list.at(-1)}` : list[0]}` : name;
  });
  const more = byObject.size > 3 ? ` and ${byObject.size - 3} more` : "";
  return named.length ? `${named.join("; ")}${more}` : "";
}

function overlap(left: { box: Box; solid: boolean }[], right: { box: Box; solid: boolean }[]): Vec3 | undefined {
  const sidesOf = (lo: Vec3, hi: Vec3) => perAxis(hi, lo, (h, l) => h - l);
  const volume = (box: Box) => sidesOf(box.min, box.max).reduce((v, side) => v * side, 1);
  for (const a of left) {
    if (!a.solid) continue;
    for (const b of right) {
      if (!b.solid) continue;
      const lo = perAxis(a.box.min, b.box.min, Math.max);
      const hi = perAxis(a.box.max, b.box.max, Math.min);
      const sides = sidesOf(lo, hi);
      if (sides.some((s) => s < 0.05)) continue;
      if (sides[0] * sides[1] * sides[2] >= 0.25 * Math.min(volume(a.box), volume(b.box))) return perAxis(lo, hi, (l, h) => (l + h) / 2);
    }
  }
  return undefined;
}
