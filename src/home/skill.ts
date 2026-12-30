import {
  ASSET_NAME, CONDITIONS, HOME_SCENE_VERSION, MAX_DEPTH, MAX_KINDS, MAX_OBJECTS, MAX_PARTS_PER_NODE, MAX_REACTIONS, MAX_SCENE_BYTES,
  MAX_SIGN_CHARS, MAX_SPOTS, MODEL_NAME, REACTION_DEFAULTS, REACTIONS, ROOM_MAX, ROOM_MIN, SHAPES, SIGN_VALUES, SIZE_MAX, SMOOTHABLE,
  MAX_OTHERS, WALK_HEIGHT_LIMITS, WALK_RADIUS_LIMITS, WALK_RULE_FACTOR, WALK_SPEED_LIMITS, WANDER_EVERY_LIMITS, WANDER_SPOT_LIMITS,
} from "./scene.js";
import { NAV_PET, NAV_WALKER } from "./nav.js";
import { ROUNDED_BOX_EDGE } from "./geometry.js";
import { PET_MOODS } from "./check.js";
import { MAX_ASSET_BYTES } from "./files.js";
import { mib, MODEL_EXTENSIONS, MODEL_LIMITS } from "./model.js";
import { PICTURE_LIMITS } from "./model-limits.js";
import { STARTER_SCENE } from "./starter.js";

/**
 * Fills the skill's `{{home:<name>}}` placeholders from scene.ts. Keyed by the
 * constants' types, so a new condition, reaction or sign value without words
 * here fails to compile.
 */

const CONDITION_WORDS: Record<typeof CONDITIONS[number], string> = {
  working: "a turn is running (you are answering, or doing a job)",
  idle: "no turn is running",
  "by:owner": "the running turn is the owner's conversation",
  "by:cron": "the running turn is a scheduled job",
  "by:heartbeat": "the running turn is a heartbeat (your free time)",
  "by:group": "the running turn is in a group chat",
  "tool:shell": "the tool in use is the shell (Bash, Monitor)",
  "tool:files": "the tool in use reads or writes files",
  "tool:web": "the tool in use is on the web (fetch, search, a browser)",
  "tool:search": "the tool in use searches (Grep, Glob, recall)",
  "tool:subagent": "the tool in use starts or talks to a subagent",
  "tool:other": "some other tool is in use",
  subagents: "at least one subagent is running",
  tasks: "at least one background task (shell, monitor) is running",
  cron: "a scheduled job fired in the last few seconds",
  compacting: "your context is being compacted",
  trouble: "the turn is retrying, rate-limited or hit an error",
  day: "it is day outside the window (the configured city's sun; the viewer's clock without a city; dawn and dusk count as day)",
  night: "it is night outside the window",
  "weather:clear": "the sky outside is clear (only with a city configured and the weather known, like every weather condition)",
  "weather:clouds": "partly cloudy outside",
  "weather:overcast": "overcast outside",
  "weather:fog": "fog or mist outside",
  "weather:rain": "rain or drizzle outside",
  "weather:snow": "snow or sleet outside",
  "weather:storm": "a thunderstorm outside",
  walking: "only on a character's own body (a part of the kind it is drawn with): it is walking or hopping right now. Use `not:walking` to keep, say, closed eyes for when it stands still. Anywhere else it never holds, and a rule or `wander.when` cannot use it",
};
const REACTION_WORDS: Record<typeof REACTIONS[number], string> = {
  show: "visible only while the condition holds",
  hide: "hidden while it holds",
  glow: "gives off light of `color` (default: its own colour)",
  tint: "takes `color` instead of its own (needs `color`)",
  bob: "moves up and down by `amount` metres",
  spin: "turns around its vertical axis, `speed` turns a second",
  swing: "rocks side to side by `amount` degrees",
  pulse: "grows and shrinks by `amount` (0.1 = 10%)",
};
const SHAPE_WORDS: Record<typeof SHAPES[number], string> = {
  box: "flat sides, sharp edges",
  cylinder: "stands on its base; faceted round the side unless `smooth`",
  cone: "stands on its base, point up; faceted unless `smooth`",
  sphere: "a ball, or an egg when the three sizes differ; faceted unless `smooth`",
  "rounded-box": `a box with soft edges: cushions, appliances, a chunky body. The edge radius is ${ROUNDED_BOX_EDGE * 100}% of its shortest side and is never stretched, so a long thin one keeps neat edges`,
  capsule: "a pill: limbs, sausages, bolsters. It runs along its longest side (tall: it stands; wide or deep: it lies down), as thick as its shortest. Make the other two sides equal for true half-sphere ends; when they differ it has a flat strip along it. If no one side is the longest (a standing one made too low, say) it becomes a cushion with fully round edges; it is never squashed",
};
const SIGN_WORDS: Record<typeof SIGN_VALUES[number], string> = {
  subagents: "how many subagents are running",
  tasks: "how many background tasks are running",
  tool: "the kind of tool in use (shell, files, …), or nothing",
  idle: "how long you have been idle (\"20 min\")",
  next_job: "when the next scheduled job runs (\"in 12 min\"), or nothing",
  status: "the caption under the room",
  task: "on a visitor's own sign only: what that subagent is doing",
};

/** "; default amount 0.06 (at most 1), speed 1.2", from REACTION_DEFAULTS. */
function defaultsOf(reaction: typeof REACTIONS[number]): string {
  const d = (REACTION_DEFAULTS as Record<string, { amount?: number; max?: number; speed?: number }>)[reaction];
  if (!d) return "";
  const bits = [
    ...(d.amount !== undefined ? [`default amount ${d.amount}${d.max !== undefined ? ` (at most ${d.max}; more is drawn as ${d.max})` : ""}`] : []),
    ...(d.speed !== undefined ? [`speed ${d.speed}`] : []),
  ];
  return bits.length ? `; ${bits.join(", ")}` : "";
}

const list = (entries: Array<[string, string]>) => entries.map(([name, words]) => `- \`${name}\`: ${words}`).join("\n");

const MODEL_LIMIT_WORDS: Array<[string, string]> = [
  ["a model file", `at most ${mib(MODEL_LIMITS.fileBytes)}, ${MODEL_LIMITS.triangles} triangles, ${MODEL_LIMITS.pieces} separate pieces (every mesh primitive, once for each node that shows it: join meshes and materials before exporting) and ${MODEL_LIMITS.vertices} points (vertices, summed over the pieces)`],
  ["images inside a model", `at most ${MODEL_LIMITS.images}. The ones it is drawn with (a material's colour and glow images): each at most ${MODEL_LIMITS.imageSide} pixels a side, ${MODEL_LIMITS.imagePixels} pixels together (two at ${MODEL_LIMITS.imageSide}×${MODEL_LIMITS.imageSide}, or eight at 1024×1024). Normal, metal and other maps are not drawn and count only toward the file's size`],
  ["all models in the room", `at most ${MODEL_LIMITS.roomTriangles} triangles, ${MODEL_LIMITS.roomPieces} pieces and ${MODEL_LIMITS.roomVertices} points, counting a model each time it is placed (a visitor's body: once per seat); and ${mib(MODEL_LIMITS.roomBytes)} of files and ${MODEL_LIMITS.roomImagePixels} image pixels, each file once`],
];

export const HOME_SKILL_VALUES: Record<string, () => string> = {
  version: () => String(HOME_SCENE_VERSION),
  shapes: () => SHAPES.map((s) => `\`${s}\``).join(", "),
  "shape-words": () => list(SHAPES.map((s) => [s, SHAPE_WORDS[s]])),
  smoothable: () => `${SMOOTHABLE.slice(0, -1).map((s) => `\`${s}\``).join(", ")} or \`${SMOOTHABLE.at(-1)}\``,
  conditions: () => list(CONDITIONS.map((c) => [c, CONDITION_WORDS[c]])),
  reactions: () => list(REACTIONS.map((r) => [r, `${REACTION_WORDS[r]}${defaultsOf(r)}`])),
  "scale-range": () => "0.1–10",
  "max-others": () => String(MAX_OTHERS),
  "sign-values": () => list(SIGN_VALUES.map((v) => [`{${v}}`, SIGN_WORDS[v]])),
  "pet-moods": () => PET_MOODS.map((m) => `\`${m}\``).join(", "),
  "asset-name": () => `\`${ASSET_NAME.source}\``,
  "asset-kib": () => String(MAX_ASSET_BYTES / 1024),
  "picture-side": () => String(PICTURE_LIMITS.side),
  "model-name": () => `\`${MODEL_NAME.source}\`: lowercase, no folders, ending \`.glb\``,
  "model-extensions": () => MODEL_EXTENSIONS.map((name) => `\`${name}\``).join(", "),
  "model-limits": () => list(MODEL_LIMIT_WORDS).replace(/^/gm, "  "),
  "limits-depth": () => `${MAX_DEPTH} levels: object → part → part → part`,
  limits: () => list([
    ["scene file", `at most ${MAX_SCENE_BYTES / 1024} KiB`],
    ["room size", `width and depth ${ROOM_MIN}–${ROOM_MAX} m, height ${ROOM_MIN}–8 m`],
    ["a part's size", `0.01–${SIZE_MAX} m on each side`],
    ["parts in the whole scene", `at most ${MAX_OBJECTS}, counting every part of every object with kinds expanded`],
    ["nesting", `at most ${MAX_DEPTH} levels (object → part → part → part), kinds expanded`],
    ["parts directly in one object or kind", `at most ${MAX_PARTS_PER_NODE}`],
    ["kinds", `at most ${MAX_KINDS}`],
    ["spots", `at most ${MAX_SPOTS}`],
    ["characters.others", `at most ${MAX_OTHERS}`],
    ["reactions on one part", `at most ${MAX_REACTIONS}`],
    ["sign text", `at most ${MAX_SIGN_CHARS} characters`],
    ["a picture file", `at most ${MAX_ASSET_BYTES / 1024} KiB, and (PNG, JPEG, WebP) at most ${PICTURE_LIMITS.side} pixels on its longer side`],
    ...MODEL_LIMIT_WORDS,
  ]),
  "walk-wander": () => list([
    ["walk.speed", `metres a second when it wanders, ${WALK_SPEED_LIMITS.min}–${WALK_SPEED_LIMITS.max}, default ${WALK_SPEED_LIMITS.default}; a move a rule makes goes ${WALK_RULE_FACTOR} times as fast, and takes a few seconds at most however far`],
    ["walk.radius", `how much floor it needs round its middle to get past things, in metres, ${WALK_RADIUS_LIMITS.min}–${WALK_RADIUS_LIMITS.max}; default ${NAV_WALKER.radius} for you and the others, ${NAV_PET.radius} for the pet (not worked out from the body: a crab's claws would make it too wide to pass anything)`],
    ["walk.height", `how much clearance it needs, in metres, ${WALK_HEIGHT_LIMITS.min}–${WALK_HEIGHT_LIMITS.max}: it walks under anything that starts at least this high, and anything lower is in its way; default ${NAV_WALKER.headroom} for you and the others, ${NAV_PET.headroom} for the pet`],
    ["wander.spots", `the spots it strolls between, ${WANDER_SPOT_LIMITS.min}–${WANDER_SPOT_LIMITS.max} of them, each once; your own \`spot\` may be one of them`],
    ["wander.every", `[shortest, longest] seconds it stays at each, ${WANDER_EVERY_LIMITS.min}–${WANDER_EVERY_LIMITS.max}, default [${WANDER_EVERY_LIMITS.default.join(", ")}]`],
    ["wander.when", "optional: a condition (or up to four) that must also hold, like `day`"],
  ]),
  starter: () => JSON.stringify(STARTER_SCENE, null, 2),
};

/** Fills `{{home:<name>}}` in a bundled skill file. An unknown name throws: a typo must not ship as literal braces. */
export function renderSkillTemplate(text: string): string {
  return text.replace(/\{\{home:([a-z-]+)\}\}/g, (_match, name: string) => {
    const value = HOME_SKILL_VALUES[name];
    if (!value) throw new Error(`Unknown skill placeholder {{home:${name}}}`);
    return value();
  });
}
