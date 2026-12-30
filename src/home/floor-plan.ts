import { SMOOTHABLE, WALK_RULE_FACTOR, WALK_SPEED_LIMITS, WANDER_EVERY_LIMITS, type HomeMover, type HomePart, type HomeReaction, type HomeScene, type HomeSpot, type HomeWalk, type HomeWander } from "./scene.js";
import { centre, num, placeScene, vec, whatOf, type Box, type Placement, type Vec3 } from "./geometry.js";
import type { HomeModelMeta } from "./model.js";
import { landings, NAV_PET, NAV_WALKER, type NavGrid, type RouteResult, type WalkerSize } from "./nav.js";
import { characterReach, moverName, moversOf, SceneReach, walkerOf, wanderOnly, type CharacterPlace, type CharacterReach, type Mover } from "./reach.js";

/**
 * The text Tomo "sees" of its home without a picture: a top-down character
 * map with a legend, every object in words, the spots, who goes where. Pure,
 * deterministic (snapshot-tested), bounded by MAP_COLUMNS × MAP_ROWS and
 * MAX_PLAN_CHARS.
 */

const MAP_COLUMNS = 48;
const MAP_ROWS = 24;
export const MAX_PLAN_CHARS = 24_000;
/** Nested parts listed per object; the rest are counted. */
const PARTS_LISTED = 12;
const MARKS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** A condition as words: "while working", "while not idle", "at night". */
export function describeCondition(condition: string): string {
  const negated = condition.startsWith("not:");
  const bare = negated ? condition.slice(4) : condition;
  const words: Record<string, [string, string]> = {
    working: ["while working", "while not working"],
    idle: ["while idle", "while not idle"],
    subagents: ["while a subagent is running", "while no subagent is running"],
    tasks: ["while a background task is running", "while no background task is running"],
    cron: ["just after a scheduled job fires", "except just after a scheduled job fires"],
    compacting: ["while compacting context", "while not compacting context"],
    trouble: ["while in trouble (retrying, rate-limited or errored)", "while not in trouble"],
    day: ["by day (outside the window)", "except by day"],
    night: ["at night (outside the window)", "except at night"],
    walking: ["while the character it is on walks", "while the character it is on stands still"],
  };
  if (words[bare]) return words[bare][negated ? 1 : 0];
  const by = /^by:(.+)$/.exec(bare)?.[1];
  if (by !== undefined) {
    const who = { owner: "for the owner", cron: "on a scheduled job", heartbeat: "on a heartbeat", group: "in a group chat" }[by] ?? by;
    return negated ? `except while working ${who}` : `while working ${who}`;
  }
  const tool = /^tool:(.+)$/.exec(bare)?.[1];
  if (tool !== undefined) {
    const what = { shell: "the shell", files: "files", web: "the web", search: "search", subagent: "a subagent", other: "another tool" }[tool] ?? tool;
    return negated ? `while not using ${what}` : `while using ${what}`;
  }
  const weather = /^weather:(.+)$/.exec(bare)?.[1];
  if (weather !== undefined) {
    const words = { clear: "clear", clouds: "cloudy", overcast: "overcast", fog: "foggy", rain: "raining", snow: "snowing", storm: "stormy" }[weather] ?? weather;
    return negated ? `unless it is ${words} outside` : `while it is ${words} outside`;
  }
  const pet = /^pet:(.+)$/.exec(bare);
  if (pet) return negated ? `while the pet is not ${pet[1]}` : `while the pet is ${pet[1]}`;
  return condition;
}
function describeWhen(when: HomeReaction["when"]): string {
  const list = Array.isArray(when) ? when : [when];
  return list.map(describeCondition).join(" and ");
}
export function describeReaction(reaction: HomeReaction): string {
  const when = describeWhen(reaction.when);
  switch (reaction.do) {
    case "show": return `shown only ${when}`;
    case "hide": return `hidden ${when}`;
    case "glow": return `glows${reaction.color ? ` ${reaction.color}` : ""} ${when}`;
    case "tint": return `turns ${reaction.color ?? "another colour"} ${when}`;
    case "bob": return `bobs up and down${reaction.amount !== undefined ? ` by ${num(reaction.amount)} m` : ""} ${when}`;
    case "spin": return `spins${reaction.speed !== undefined ? ` at ${num(reaction.speed)} turns a second` : ""} ${when}`;
    case "swing": return `swings${reaction.amount !== undefined ? ` by ${num(reaction.amount)}°` : ""} ${when}`;
    case "pulse": return `pulses${reaction.amount !== undefined ? ` by ${num(reaction.amount * 100)}%` : ""} ${when}`;
  }
}

/** The models a scene draws, by file name (check.ts); a model not among them is said to be not drawn. */
type Models = ReadonlyMap<string, HomeModelMeta>;

function describePart(part: HomePart, models?: Models): string {
  const what = whatOf(part);
  const size = part.size ?? [1, 1, 1];
  const dims = `${num(size[0])}×${num(size[1])}×${num(size[2])} m`;
  const bits: string[] = [];
  if (what.includes("shape")) bits.push(`${part.smooth && SMOOTHABLE.includes(part.shape!) ? "smooth " : ""}${part.shape} ${dims}`);
  if (what.includes("kind")) bits.push(`a ${part.kind}`);
  if (what.includes("picture")) bits.push(`picture ${part.picture} ${num(size[0])}×${num(size[1])} m`);
  if (what.includes("sign")) bits.push(`sign ${JSON.stringify(part.sign)} ${num(size[0])}×${num(size[1])} m`);
  if (what.includes("window")) bits.push(`window ${num(size[0])}×${num(size[1])} m (the app draws the sky in it)${part.color ? `, frame ${part.color}` : ""}`);
  if (part.model !== undefined) {
    const model = models?.get(part.model);
    bits.push(model ? `model ${part.model} ${num(model.size[0])}×${num(model.size[1])}×${num(model.size[2])} m before scale, ${model.triangles} triangles` : `model ${part.model} (not drawn)`);
  }
  if (what.length === 0) bits.push(`group of ${part.parts?.length ?? 0} part${part.parts?.length === 1 ? "" : "s"}`);
  if (part.color && !what.includes("window")) bits.push(part.color);
  if (part.background) bits.push(`on ${part.background}`);
  if (part.turn && part.turn.some((t) => t !== 0)) bits.push(`turned ${vec(part.turn)}°`);
  if (part.scale !== undefined && part.scale !== 1) bits.push(`scaled ×${num(part.scale)}`);
  return bits.join(", ");
}

/** "towards the back wall", "left of centre", …: where a point is in the room. */
function region(point: Readonly<Vec3>, scene: HomeScene): string {
  const [w, , d] = scene.room.size;
  const x = point[0] / (w / 2);
  const z = point[2] / (d / 2);
  const across = x < -0.33 ? "left" : x > 0.33 ? "right" : "centre";
  const deep = z < -0.33 ? "back" : z > 0.33 ? "front" : "middle";
  if (across === "centre" && deep === "middle") return "middle of the room";
  if (across === "centre") return `${deep} centre`;
  if (deep === "middle") return `${across} side`;
  return `${deep} ${across}`;
}

export function renderFloorPlan(scene: HomeScene, models?: Models): string {
  const plan = new FloorPlan(scene, models);
  const lines = [...plan.room(), "", ...plan.floorMap(), "", ...plan.walkableMaps(), ...plan.objectList(), "", ...plan.kindList(), ...plan.spotList(), "", ...plan.whoGoesWhere()];
  let text = lines.join("\n");
  if (text.length > MAX_PLAN_CHARS) text = `${text.slice(0, MAX_PLAN_CHARS - 40)}\n…(floor plan cut short here)`;
  return text;
}

/** A spot's mark on the maps and in the lists: its number, the first nine; `*` after. */
const spotMark = (i: number): string => (i < 9 ? String(i + 1) : "*");
/** Where a character is: its rules in order, then its own spot. */
const whereWords = (mover: HomeMover): string => {
  const rules = (mover.rules ?? []).map((rule) => `at ${rule.spot} ${describeWhen(rule.when)}`);
  return `${rules.length ? `${rules.join("; otherwise ")}; otherwise ` : ""}at ${mover.spot}${mover.wander ? ", or wandering" : ""}`;
};

/**
 * The plan's sections, each its own lines: the room, the map from above, the
 * floor each size of character walks on, the objects, the kinds, the spots and
 * who goes where. They share the room's size, where each object landed, its
 * letter on the map, and who reaches where.
 */
class FloorPlan {
  private readonly w: number;
  private readonly h: number;
  private readonly d: number;
  private readonly placement: Placement;
  /** The maps' size in characters: the room's proportions, within MAP_COLUMNS × MAP_ROWS. */
  private readonly cols: number;
  private readonly rows: number;
  /** Each object that draws something, by its index in `scene.objects`: its letter on the map. */
  private readonly marks = new Map<number, string>();
  private readonly spotEntries: Array<[string, HomeSpot]>;
  private readonly reach: SceneReach;
  private readonly reached: CharacterReach[];

  constructor(private readonly scene: HomeScene, private readonly models?: Models) {
    [this.w, this.h, this.d] = scene.room.size;
    const { w, d } = this;
    this.placement = placeScene(scene, models);
    this.cols = Math.max(8, Math.min(MAP_COLUMNS, Math.round((MAP_COLUMNS * w) / Math.max(w, d))));
    this.rows = Math.max(4, Math.min(MAP_ROWS, Math.round((MAP_ROWS * d) / Math.max(w, d))));
    this.placement.objects.forEach((o, i) => { if (o.box) this.marks.set(o.index, MARKS[i] ?? "#"); });
    this.spotEntries = Object.entries(scene.spots ?? {});
    this.reach = new SceneReach(scene, this.placement);
    this.reached = characterReach(this.reach, scene);
  }

  room(): string[] {
    const { scene, w, h, d } = this;
    const title = scene.name ? `"${scene.name}": ` : "";
    const backdrop = scene.room.backdrop ? `, backdrop ${scene.room.backdrop}` : "";
    const lines = [`${title}room ${num(w)} m wide × ${num(d)} m deep × ${num(h)} m high; floor ${scene.room.floor}, walls ${scene.room.walls}${backdrop}.`];
    if (scene.light) {
      const l = scene.light;
      const from = l.angle !== undefined ? `, from ${num(l.angle)}° around the room` : "";
      const level = l.level !== undefined ? `, level ${num(l.level)}` : "";
      lines.push(`Light: ${l.color ?? "default colour"}${from}${level}.`);
    }
    return lines;
  }

  /** Top-down, back wall at the top, the viewer below; then its legend. */
  floorMap(): string[] {
    const { w, d, cols, rows } = this;
    const grid = Array.from({ length: rows }, () => Array.from({ length: cols }, () => "."));
    // Lower things first, so what stands on something is drawn over it.
    const order = this.placement.objects.filter((o) => o.box).sort((a, b) => a.box!.max[1] - b.box!.max[1] || a.index - b.index);
    const inside = (box: Box) => box.max[0] > -w / 2 && box.min[0] < w / 2 && box.max[2] > -d / 2 && box.min[2] < d / 2;
    for (const object of order) {
      const box = object.box!;
      if (!inside(box)) continue;
      const mark = this.marks.get(object.index)!;
      // Every cell the footprint covers; at least one.
      const c0 = this.clampC(this.col(box.min[0])); const c1 = this.clampC(Math.max(c0, Math.ceil(((box.max[0] + w / 2) / w) * cols) - 1));
      const r0 = this.clampR(this.row(box.min[2])); const r1 = this.clampR(Math.max(r0, Math.ceil(((box.max[2] + d / 2) / d) * rows) - 1));
      for (const line of grid.slice(r0, r1 + 1)) line.fill(mark, c0, c1 + 1);
    }
    this.markSpots(grid);
    const lines = ["Floor plan from above (back wall at the top, the viewer at the bottom; letters are objects, digits are spots):"];
    lines.push(`+${"-".repeat(cols)}+  back wall`);
    for (const r of grid) lines.push(`|${r.join("")}|`);
    lines.push(`+${"-".repeat(cols)}+  viewer's side`);
    lines.push(`One column is ${num(w / cols)} m across, one row ${num(d / rows)} m deep.`);
    const legend: string[] = [];
    for (const object of this.placement.objects) {
      const mark = this.marks.get(object.index);
      if (mark) legend.push(`${mark} ${this.label(object.index)}`);
    }
    this.spotEntries.forEach(([name], i) => legend.push(`${spotMark(i)} spot ${name}`));
    if (legend.length) lines.push(`Legend: ${legend.join(", ")}.`);
    return lines;
  }

  /** Where the characters can walk: one map per walker size in use. */
  walkableMaps(): string[] {
    const { scene, reach, reached, cols, rows } = this;
    const names = (who: Mover) => who === "visitors" ? "the visitors" : moverName(who);
    const lines: string[] = [];
    for (const walker of [...new Set(reached.map((r) => walkerOf(r.who, scene)))]) {
      const sharing = reached.filter((r) => walkerOf(r.who, scene) === walker);
      // Every place of every character this size, grouped by the floor it walks on.
      const areas = new Map<string, CharacterPlace[]>();
      for (const r of sharing) for (const area of r.areas) {
        const [first] = area;
        if (!first) continue;
        const key = reach.regions(first.at, walker).join();
        areas.set(key, [...(areas.get(key) ?? []), ...area]);
      }
      const regions = new Set([...areas.keys()].flatMap((k) => k.split(",").map(Number)));
      const map = walkableMap(reach.grid(walker), regions, cols, rows, this.w, this.d);
      this.markSpots(map);
      const one = sharing.length === 1;
      const split = areas.size > 1
        ? ` ${one ? "Its" : "Their"} spots are in ${areas.size} areas that cannot reach each other: ${[...areas.values()].map(areaWords).join("; ")}.` : "";
      lines.push(`Floor ${sharing.map((r) => names(r.who)).join(" and ")} can walk on (${sizeWords(walker)}): . floor one of ${one ? "its" : "their"} spots leads to, # in the way, ~ floor none of them gets to, digits are spots.${split}`);
      lines.push(`+${"-".repeat(cols)}+`);
      for (const r of map) lines.push(`|${r.join("")}|`);
      lines.push(`+${"-".repeat(cols)}+`);
      lines.push("");
    }
    return lines;
  }

  objectList(): string[] {
    const lines = [`Objects (${this.scene.objects.length}):`];
    if (this.scene.objects.length === 0) lines.push("  (none)");
    for (const object of this.placement.objects) lines.push(...this.objectLines(object));
    if (this.placement.truncated) lines.push("  (the scene is too large to place in full; some parts are left out above)");
    return lines;
  }

  /** One object: what it is and where, its reactions, and its parts (the first PARTS_LISTED, the rest counted). */
  private objectLines(object: Placement["objects"][number]): string[] {
    const { scene } = this;
    const part = object.part;
    const mark = this.marks.get(object.index);
    // What it really takes up, where its own size does not say: a kind or group (sized by its parts), or anything scaled.
    const shaped = whatOf(part).some((w) => w !== "kind" && w !== "model");
    const extent = object.box && (!shaped || (part.scale ?? 1) !== 1)
      ? `, takes up ${num(object.box.max[0] - object.box.min[0])} m wide × ${num(object.box.max[2] - object.box.min[2])} m deep × ${num(object.box.max[1] - object.box.min[1])} m high` : "";
    const where = object.box ? `${region(centre(object.box), scene)}, base at ${vec(object.frame.t)}, top at ${num(object.box.max[1])} m${extent}` : `base at ${vec(object.frame.t)}, draws nothing`;
    let on = "";
    if (object.on !== undefined) on = `; on ${this.label(object.on)}`;
    else if (part.on) on = `; on ${part.on} (not found: on the floor)`;
    const marked = mark ? `[${mark}] ` : "";
    const lines = [`- ${marked}${this.label(object.index)}: ${describePart(part, this.models)}; ${where}${on}.`];
    for (const reaction of part.reactions ?? []) lines.push(`    ${describeReaction(reaction)}`);
    let listed = 0;
    let more = 0;
    const walk = (parts: HomePart[] | undefined, depth: number) => {
      for (const sub of parts ?? []) {
        if (listed >= PARTS_LISTED) { more++; walk(sub.parts, depth + 1); continue; }
        listed++;
        const indent = "    ".repeat(depth);
        const name = sub.id ? ` ${sub.id}` : "";
        const reactions = (sub.reactions ?? []).map(describeReaction);
        const reacts = reactions.length ? `; ${reactions.join("; ")}` : "";
        lines.push(`${indent}  part${name}: ${describePart(sub, this.models)} at ${vec(sub.at ?? [0, 0, 0])}${reacts}`);
        walk(sub.parts, depth + 1);
      }
    };
    walk(part.parts, 1);
    if (more) lines.push(`      …and ${more} more part${more === 1 ? "" : "s"}.`);
    return lines;
  }

  kindList(): string[] {
    const kinds = Object.entries(this.scene.kinds ?? {});
    if (!kinds.length) return [];
    return [`Kinds (${kinds.length}): ${kinds.map(([name, kind]) => `${name} (${kind.parts.length} part${kind.parts.length === 1 ? "" : "s"}: ${kind.parts.slice(0, 3).map((part) => describePart(part, this.models)).join("; ")}${kind.parts.length > 3 ? "; …" : ""})`).join(", ")}.`, ""];
  }

  /** Each spot: where, facing which way, and how each character stands there. */
  spotList(): string[] {
    const lines = [`Spots (${this.spotEntries.length}):`];
    if (this.spotEntries.length === 0) lines.push("  (none)");
    const standings = this.standings();
    this.spotEntries.forEach(([name, spot], i) => {
      const facing = spot.facing ?? 0;
      const towards = facingWords(facing);
      const how = [...(standings.get(name) ?? new Map<Mover, string>())].map(([who, words]) => `${moverName(who)}: ${words}`);
      const what = new Set(how.map((h) => h.slice(h.indexOf(": ") + 2)));
      const words = what.size === 1 ? `; ${[...what][0]}` : how.length ? `; ${how.join("; ")}` : "";
      lines.push(`- ${spotMark(i)} ${name}: at ${vec(spot.at)}, ${region(spot.at, this.scene)}, facing ${num(facing)}° (${towards})${words}.`);
    });
    return lines;
  }

  /** How each character stands at each spot it can be at, and which of its places it cannot walk there from. */
  private standings(): Map<string, Map<Mover, string>> {
    const standings = new Map<string, Map<Mover, string>>();
    for (const r of this.reached) {
      for (const at of r.places) {
        if (at.queue) continue;
        const stuck = r.stuck.some((x) => x.at === at);
        const from = r.cut.find((x) => x.to === at)?.from ?? [];
        const words = stuck ? "cannot be walked to or from (it fades out and back in)"
          : `${standing(this.reach.grid(walkerOf(r.who, this.scene)), at.at)}${from.length ? `, but cannot be walked to from ${joinWords(from.map(placeName), "or")}` : ""}`;
        const map = standings.get(at.spot) ?? new Map<Mover, string>();
        if (!map.has(r.who)) map.set(r.who, words);
        standings.set(at.spot, map);
      }
    }
    return standings;
  }

  whoGoesWhere(): string[] {
    const lines = ["Who goes where:"];
    const c = this.scene.characters;
    if (!c || (!c.tomo && !c.visitors && !c.pet && !Object.keys(c.others ?? {}).length)) lines.push("  Nobody: there are no characters, so Tomo is not drawn.");
    if (c?.tomo) {
      lines.push(`- Tomo (a ${c.tomo.kind}): ${whereWords(c.tomo)}.`);
      lines.push(...this.strolls(c.tomo.wander, c.tomo.walk, true), ...this.walks("tomo"));
    }
    if (c?.visitors) {
      const v = c.visitors;
      const kinds = Object.entries(v.kinds ?? {});
      lines.push(`- Subagents (a ${v.kind}${kinds.length ? `; ${kinds.map(([type, kind]) => `${type} as a ${kind}`).join(", ")}` : ""}): one each at ${v.spots.join(", ")}, in order; ${v.overflow ? `the rest wait at ${v.overflow}` : `more than ${v.spots.length} are not drawn`}.`);
      lines.push(...this.walks("visitors"));
    }
    if (c?.pet) {
      lines.push(`- The pet (a ${c.pet.kind}), when Tomo has one: ${whereWords(c.pet)}.`);
      lines.push(...this.strolls(c.pet.wander, c.pet.walk, false), ...this.walks("pet"));
    }
    for (const [who, other] of moversOf(this.scene)) {
      if (!who.startsWith("others.")) continue;
      lines.push(`- ${moverName(who)} (a ${other.kind}, one of the others): ${whereWords(other)}.`);
      lines.push(...this.strolls(other.wander, other.walk, false), ...this.walks(who));
    }
    return lines;
  }

  /** The trips from where a character usually is (for the visitors: the head of the queue) to its other spots. */
  private walks(who: Mover): string[] {
    const places = this.reached.find((r) => r.who === who)?.places ?? [];
    const home = who === "visitors" ? places.find((p) => p.queue === 0) : places[0];
    if (!home) return [];
    const list = places.filter((p) => p !== home && p.queue === undefined && p.spot !== home.spot);
    if (!list.length) return [];
    return [`    Walks from ${home.spot}: ${list.map((p) => `to ${p.spot}: ${trip(this.reach.route(home.at, p.at, walkerOf(who, this.scene)), wanderOnly(p))}`).join("; ")}.`];
  }

  /** How a character wanders, and how fast it walks. */
  private strolls(wander: HomeWander | undefined, walk: HomeWalk | undefined, tomo: boolean): string[] {
    const speed = walk?.speed ?? WALK_SPEED_LIMITS.default;
    const pace = `walks at ${num(speed)} m/s (${num(speed * WALK_RULE_FACTOR)} m/s when a rule sends it somewhere)${walk?.radius !== undefined ? `, with a ${num(walk.radius)} m footprint radius` : ""}${walk?.height !== undefined ? `, needing ${num(walk.height)} m above it to pass under something` : ""}`;
    if (!wander) return walk ? [`    It ${pace}.`] : [];
    const [low, high] = wander.every ?? WANDER_EVERY_LIMITS.default;
    const spots = [...new Set(wander.spots)];
    const between = joinWords(spots, "and");
    const when = [tomo ? "while idle" : "", wander.when !== undefined ? describeWhen(wander.when) : ""].filter(Boolean).join(" and ");
    return [`    When no rule holds, it wanders between ${between}${when ? ` ${when}` : ""}, staying ${num(low)}–${num(high)} s at each; it ${pace}. Not under the viewer's reduced-motion setting: then it stays at its spot.`];
  }

  private label(index: number): string {
    const object = this.scene.objects[index];
    const fallback = object?.kind ? `(${object.kind})` : `objects[${index}]`;
    return object?.id ?? fallback;
  }

  /** Each spot inside the room as its digit on a map of the room. */
  private markSpots(map: string[][]): void {
    const { w, d } = this;
    this.spotEntries.forEach(([, { at }], i) => {
      if (Math.abs(at[0]) > w / 2 || Math.abs(at[2]) > d / 2) return;
      const line = map[this.clampR(this.row(at[2]))];
      if (line) line[this.clampC(this.col(at[0]))] = spotMark(i);
    });
  }

  private col(x: number): number { return Math.floor(((x + this.w / 2) / this.w) * this.cols); }
  private row(z: number): number { return Math.floor(((z + this.d / 2) / this.d) * this.rows); }
  private clampC(c: number): number { return Math.min(this.cols - 1, Math.max(0, c)); }
  private clampR(r: number): number { return Math.min(this.rows - 1, Math.max(0, r)); }
}

/** `.` reached, `~` other free floor, `#` all in the way. */
function walkableMap(grid: NavGrid, reached: ReadonlySet<number>, cols: number, rows: number, w: number, d: number): string[][] {
  return Array.from({ length: rows }, (_, r) => Array.from({ length: cols }, (_, c) => {
    const x0 = -w / 2 + (c * w) / cols, x1 = -w / 2 + ((c + 1) * w) / cols;
    const z0 = -d / 2 + (r * d) / rows, z1 = -d / 2 + ((r + 1) * d) / rows;
    // The grid cells the map cell overlaps (at least the one under its centre).
    const c0 = Math.floor((x0 - grid.origin[0]) / grid.cell + 1e-9), c1 = Math.max(c0, Math.ceil((x1 - grid.origin[0]) / grid.cell - 1e-9) - 1);
    const r0 = Math.floor((z0 - grid.origin[1]) / grid.cell + 1e-9), r1 = Math.max(r0, Math.ceil((z1 - grid.origin[1]) / grid.cell - 1e-9) - 1);
    let mark = "#";
    for (let gr = Math.max(0, r0); gr <= Math.min(grid.rows - 1, r1); gr++) {
      const first = gr * grid.cols;
      for (const region of grid.region.subarray(first + Math.max(0, c0), first + Math.min(grid.cols - 1, c1) + 1)) {
        if (region < 0) continue;
        if (reached.has(region)) return ".";
        mark = "~";
      }
    }
    return mark;
  }));
}
/** Which size a walkable-floor map is for. */
function sizeWords(walker: WalkerSize): string {
  if (walker === NAV_PET) return "the pet's size";
  if (walker === NAV_WALKER) return "Tomo's size";
  // The clearance only when it is not a preset's (a pet with its own radius keeps the pet's).
  const own = walker.headroom !== NAV_WALKER.headroom && walker.headroom !== NAV_PET.headroom;
  return `a ${num(walker.radius)} m footprint radius${own ? `, ${num(walker.headroom)} m tall` : ""}`;
}
/** How a character stands at a place it can get to the floor from: on the floor, or on a perch it hops to. */
function standing(grid: NavGrid, at: Vec3): string {
  const hop = Math.min(...landings(grid, at).map((l) => l.hop));
  return hop > 0 ? `a perch: a ${num(hop)} m hop from the floor` : "on the floor";
}
function placeName(at: CharacterPlace): string {
  return at.queue ? `the ${at.queue + 1 === 2 ? "2nd" : at.queue + 1 === 3 ? "3rd" : `${at.queue + 1}th`} place in the queue at ${at.spot}` : at.spot;
}
function areaWords(places: CharacterPlace[]): string {
  return joinWords([...new Set(places.map((p) => (p.queue !== undefined ? `the queue at ${p.spot}` : p.spot)))], "and");
}
/** "a, b and c"; "a" alone. */
function joinWords(items: readonly string[], conjunction: "and" | "or"): string {
  const last = items.at(-1) ?? "";
  return items.length > 1 ? `${items.slice(0, -1).join(", ")} ${conjunction} ${last}` : last;
}
/** One trip in words: "1.7 m on foot and a 1.16 m hop up". */
function trip(found: RouteResult, wandering = false): string {
  if (!found.ok) return wandering ? "it cannot walk there (so it does not wander there from here)" : "it cannot walk (it fades out and back in)";
  const { length, hopOff, hopOn } = found.route;
  const bits = [hopOff > 0 ? `a ${num(hopOff)} m hop down` : "", `${num(length)} m on foot`, hopOn > 0 ? `a ${num(hopOn)} m hop up` : ""].filter(Boolean);
  return joinWords(bits, "and");
}

function facingWords(degrees: number): string {
  const d = ((Math.round(degrees) % 360) + 360) % 360;
  if (d < 23 || d >= 338) return "toward the viewer";
  if (d < 68) return "toward the viewer and right";
  if (d < 113) return "toward the right wall";
  if (d < 158) return "toward the back and right";
  if (d < 203) return "toward the back wall";
  if (d < 248) return "toward the back and left";
  if (d < 293) return "toward the left wall";
  return "toward the viewer and left";
}
