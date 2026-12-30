import { z } from "zod";

/**
 * The home scene format (`<workspace>/home/scene.json`), shared by the daemon,
 * the web server (validates before serving) and the browser (types only).
 * Data only: behaviour comes from the closed lists below (src/home/AGENTS.md).
 * Whole-scene checks live in check.ts.
 *
 * Metres; +x right, +y up, +z toward the viewer; the room centred on the
 * origin at y = 0. `at` is a part's base centre in its parent's frame; `turn`
 * is degrees around x, then y, then z; `size` sizes a shape or panel only,
 * `scale` multiplies a part and all in it; `on` measures `at` from the top
 * centre of the object below, in its turned frame (a loop is a problem).
 */

export const HOME_SCENE_VERSION = 1;

// ---- limits (also enforced by check.ts where they span the scene) ----
export const MAX_SCENE_BYTES = 256 * 1024;
export const MAX_OBJECTS = 400;          // every part of every placed object, kinds expanded
export const MAX_KINDS = 64;
export const MAX_PARTS_PER_NODE = 48;
export const MAX_DEPTH = 4;              // object → part → part → part
export const MAX_SPOTS = 32;
export const MAX_REACTIONS = 6;
export const MAX_SIGN_CHARS = 80;
export const ROOM_MIN = 2;
export const ROOM_MAX = 20;
export const SIZE_MAX = 20;

/** `desk`, `guest-seat-2`: what ids, kinds, spots and asset names look like. */
const SLUG = /^[a-z][a-z0-9-]{0,39}$/;
/** A file in `home/assets/`. */
export const ASSET_NAME = /^[a-z0-9][a-z0-9._-]{0,63}\.(png|jpe?g|webp|svg)$/;
/** A 3D model file in `home/assets/` (binary glTF; what one may hold: model.ts). */
export const MODEL_NAME = /^[a-z0-9][a-z0-9._-]{0,63}\.glb$/;

const slug = z.string().regex(SLUG);
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const coord = z.number().finite().min(-ROOM_MAX).max(ROOM_MAX);
const vec3 = z.tuple([coord, coord, coord]);
const size3 = z.tuple([z.number().finite().min(0.01).max(SIZE_MAX), z.number().finite().min(0.01).max(SIZE_MAX), z.number().finite().min(0.01).max(SIZE_MAX)]);
const degrees = z.number().finite().min(-360).max(360);

/** Round edges never stretch (geometry.ts edgeRadius). */
export const SHAPES = ["box", "cylinder", "cone", "sphere", "rounded-box", "capsule"] as const;
export type HomeShape = typeof SHAPES[number];
/** The shapes `smooth` changes; on anything else it does nothing (check.ts says so). */
export const SMOOTHABLE: readonly HomeShape[] = ["cylinder", "cone", "sphere"];

/**
 * Conditions, closed list, `not:` negates: working / idle, by:<who>,
 * tool:<kind>, subagents / tasks, cron (just fired), compacting, trouble,
 * day / night (the city's sun, else the viewer's clock), weather:<kind> (none
 * holds when unknown), walking (on a character's own body only), pet:<mood>.
 */
export const WEATHERS = ["clear", "clouds", "overcast", "fog", "rain", "snow", "storm"] as const;
export type HomeWeather = typeof WEATHERS[number];
export const CONDITIONS = ["working", "idle", "by:owner", "by:cron", "by:heartbeat", "by:group",
  "tool:shell", "tool:files", "tool:web", "tool:search", "tool:subagent", "tool:other",
  "subagents", "tasks", "cron", "compacting", "trouble", "day", "night",
  "weather:clear", "weather:clouds", "weather:overcast", "weather:fog", "weather:rain", "weather:snow", "weather:storm", "walking"] as const;
export const CONDITION = /^(not:)?(working|idle|by:(owner|cron|heartbeat|group)|tool:(shell|files|web|search|subagent|other)|subagents|tasks|cron|compacting|trouble|day|night|weather:(clear|clouds|overcast|fog|rain|snow|storm)|walking|pet:[a-z]{1,20})$/;
const condition = z.string().regex(CONDITION);
/** One condition, or several that must all hold. */
const when = z.union([condition, z.array(condition).min(1).max(4)]);

/**
 * Reactions while a condition holds, closed list: show / hide (`hide` wins),
 * glow, tint (`color` required), bob, spin, swing, pulse. Same kind several
 * times: the first wins. Movement stops under reduced motion.
 */
export const REACTION_DEFAULTS = { bob: { amount: 0.06, max: 1, speed: 1.2 }, spin: { speed: 0.25 }, swing: { amount: 12, max: 45, speed: 1 }, pulse: { amount: 0.08, max: 0.5, speed: 1 } } as const;
export const REACTIONS = ["show", "hide", "glow", "tint", "bob", "spin", "swing", "pulse"] as const;
const reaction = z.object({
  when,
  do: z.enum(REACTIONS),
  color: color.optional(),
  amount: z.number().finite().min(0).max(45).optional(),
  speed: z.number().finite().min(0.05).max(4).optional(),
}).strict();
export type HomeReaction = z.infer<typeof reaction>;

/** `{task}` only on a visitor's own sign. */
export const SIGN_VALUES = ["subagents", "tasks", "tool", "idle", "next_job", "status", "task"] as const;

export interface HomePart {
  /** Names this part, so something else can sit `on` it. Unique among top-level objects. */
  id?: string;
  /** Exactly one of shape / kind / picture / sign / window / model says what this part is; none of them makes it an empty group of `parts`. */
  shape?: HomeShape;
  /** A reusable group defined under `kinds`. */
  kind?: string;
  /** A flat panel showing `home/assets/<picture>`. `size` is [width, height, thickness]. */
  picture?: string;
  /** A flat panel showing a short line of text; `{values}` are filled in live. `color` is the text, `background` the panel. */
  sign?: string;
  background?: string;
  /** A panel showing the real sky, drawn by the app; `size` is [width, height, thickness], `color` the frame. */
  window?: true;
  /** A ready-made 3D model, `home/assets/<model>` (a .glb), standing with the base centre of its bounding box at `at`. Its size is the file's: only `scale` changes it. Optional; a model that cannot be used is left out and the rest is drawn. */
  model?: string;
  /** Bounding size [width, height, depth] of a shape or panel. A cylinder or cone stands on its base; a sphere is faceted unless `smooth`. Default [1, 1, 1]. Not for groups or kind instances: see `scale`. */
  size?: [number, number, number];
  /** A sphere, cylinder or cone drawn round instead of faceted (SMOOTHABLE). This part only: not passed on to `parts`. */
  smooth?: boolean;
  /** Makes this part and everything in it uniformly bigger or smaller (0.1–10, default 1). */
  scale?: number;
  /** Where its base centre is, relative to its parent (the room for a top-level object). Default [0, 0, 0]. */
  at?: [number, number, number];
  /** Rotation in degrees around x, y, z. Default [0, 0, 0]. */
  turn?: [number, number, number];
  color?: string;
  /** Top-level only: the id of another top-level object this one rests on. Its `at` is then measured from that object's top centre, and it moves with it. */
  on?: string;
  reactions?: HomeReaction[];
  parts?: HomePart[];
}

const partFields = {
  id: slug.optional(),
  shape: z.enum(SHAPES).optional(),
  kind: slug.optional(),
  picture: z.string().regex(ASSET_NAME).optional(),
  sign: z.string().min(1).max(MAX_SIGN_CHARS).optional(),
  background: color.optional(),
  window: z.literal(true).optional(),
  model: z.string().regex(MODEL_NAME).optional(),
  size: size3.optional(),
  smooth: z.boolean().optional(),
  scale: z.number().finite().min(0.1).max(10).optional(),
  at: vec3.optional(),
  turn: z.tuple([degrees, degrees, degrees]).optional(),
  color: color.optional(),
  on: slug.optional(),
  reactions: z.array(reaction).max(MAX_REACTIONS).optional(),
};
const part: z.ZodType<HomePart> = z.lazy(() => z.object({ ...partFields, parts: z.array(part).max(MAX_PARTS_PER_NODE).optional() }).strict());

const spot = z.object({
  at: vec3,
  /** Which way a character there faces: degrees around the vertical axis, 0 = toward the viewer. */
  facing: degrees.optional(),
}).strict();

/**
 * `radius` is set, not worked out from the body (a crab's claws would block
 * everything); `height` is the clearance needed. Rule moves go
 * WALK_RULE_FACTOR times faster, a few seconds at most.
 */
export const WALK_SPEED_LIMITS = { min: 0.2, max: 3, default: 1 } as const;
export const WALK_RULE_FACTOR = 1.5;
export const WALK_RADIUS_LIMITS = { min: 0.1, max: 0.6 } as const;
export const WALK_HEIGHT_LIMITS = { min: 0.2, max: 2.5 } as const;
const walk = z.object({
  speed: z.number().finite().min(WALK_SPEED_LIMITS.min).max(WALK_SPEED_LIMITS.max).optional(),
  radius: z.number().finite().min(WALK_RADIUS_LIMITS.min).max(WALK_RADIUS_LIMITS.max).optional(),
  height: z.number().finite().min(WALK_HEIGHT_LIMITS.min).max(WALK_HEIGHT_LIMITS.max).optional(),
}).strict();
export type HomeWalk = z.infer<typeof walk>;

/** While no rule holds; Tomo only while idle, nobody under reduced motion. */
export const WANDER_SPOT_LIMITS = { min: 2, max: 8 } as const;
export const WANDER_EVERY_LIMITS = { min: 5, max: 3600, default: [30, 90] as readonly [number, number] } as const;
const seconds = z.number().finite().min(WANDER_EVERY_LIMITS.min).max(WANDER_EVERY_LIMITS.max);
const wander = z.object({
  spots: z.array(slug).min(WANDER_SPOT_LIMITS.min).max(WANDER_SPOT_LIMITS.max),
  every: z.tuple([seconds, seconds]).refine(([a, b]) => a <= b, { message: "shortest after longest" }).optional(),
  when: when.optional(),
}).strict();
export type HomeWander = z.infer<typeof wander>;

/** At most this many characters under `characters.others` (check.ts says so). */
export const MAX_OTHERS = 4;

const mover = z.object({
  kind: slug,
  spot: slug,
  rules: z.array(z.object({ when, spot: slug }).strict()).max(8).optional(),
  walk: walk.optional(),
  wander: wander.optional(),
}).strict();

const characters = z.object({
  /** Tomo itself. The first rule whose condition holds decides where it is; otherwise it wanders (`wander`) or stands at `spot`. */
  tomo: mover.optional(),
  /** One per running subagent at `spots`, the rest at `overflow`; `kinds` by lowercased subagent_type. */
  visitors: z.object({
    kind: slug,
    kinds: z.record(z.string().regex(/^[a-z0-9][a-z0-9:_-]{0,39}$/), slug).optional(),
    spots: z.array(slug).min(1).max(12),
    overflow: slug.optional(),
  }).strict().optional(),
  /** First holding rule, else wander, else `spot`; unlike Tomo it may wander while Tomo works. */
  pet: mover.optional(),
  /** Like the pet but always drawn, Tomo-sized by default; at most MAX_OTHERS. */
  others: z.record(slug, mover).optional(),
}).strict();

export const homeSceneSchema = z.object({
  version: z.literal(HOME_SCENE_VERSION),
  /** What Tomo calls this design. */
  name: z.string().min(1).max(60).optional(),
  room: z.object({
    /** [width, height, depth]. */
    size: z.tuple([z.number().min(ROOM_MIN).max(ROOM_MAX), z.number().min(ROOM_MIN).max(8), z.number().min(ROOM_MIN).max(ROOM_MAX)]),
    floor: color,
    walls: color,
    /** What is behind the room in the web UI's dark theme (the light theme sits it in a warm dusk of its own). Default: a dark neutral. */
    backdrop: color.optional(),
  }).strict(),
  light: z.object({
    color: color.optional(),
    /** Where the light comes from: degrees around the room, 0 = from the viewer's side. */
    angle: degrees.optional(),
    /** 0 = dim and moody, 1 = bright. */
    level: z.number().min(0).max(1).optional(),
  }).strict().optional(),
  kinds: z.record(slug, z.object({ parts: z.array(part).min(1).max(MAX_PARTS_PER_NODE) }).strict()).optional(),
  objects: z.array(part).max(MAX_OBJECTS),
  spots: z.record(slug, spot).optional(),
  characters: characters.optional(),
}).strict();

export type HomeScene = z.infer<typeof homeSceneSchema>;
export type HomeSpot = z.infer<typeof spot>;
export type HomeCharacters = z.infer<typeof characters>;
export type HomeMover = z.infer<typeof mover>;
