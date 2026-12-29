import { defineTool, textResult } from "./define-tool.js";
import type { RuntimeTool, RuntimeToolResult } from "../runtime/types.js";
import { z } from "zod";
import { isAbsolute, normalize } from "node:path";
import { checkHomeSceneText, placedModels, type HomeCheckResult } from "../home/check.js";
import { describeHomeReadError, DRAFT_NAME, HOME_DIR, listHomeAssets, readHomeJson, SCENE_FILE, type HomeAssets } from "../home/files.js";
import { mib, MODEL_LIMITS } from "../home/model.js";
import { renderFloorPlan } from "../home/floor-plan.js";
import { homeSceneSchema, type HomeScene } from "../home/scene.js";
import type { HomeService } from "../home/service.js";
import type { HomeSky } from "../home/status.js";
import { checkOptionsFor, ensureStarterScene, type HomeView } from "../home/store.js";

/**
 * `home_check`: the scene's (or a draft's) problems, warnings and floor plan,
 * and a picture when a browser has the Home page open. Owner DM only:
 * registered only there, and refused for a turn a summoned group steers.
 */

export interface HomeToolDeps {
  workspaceDir: string;
  /** Is the turn in flight the owner's own? Asked on every call. */
  allowed(): boolean;
  /** The daemon's home service (scene store and picture broker); absent: no picture. */
  service(): HomeService | undefined;
}

export const HOME_TOOL_REFUSAL = "home_check is only available in the owner's own conversation; this turn belongs to a group (or a group summoned into this one). Ask again in the owner's DM.";

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** Anything not a .json file directly in home/ is refused. */
export function resolveHomeFile(input: string | undefined, workspaceDir: string): { name: string } | { error: string } {
  const raw = (input ?? "").trim();
  if (!raw) return { name: SCENE_FILE };
  let rest = raw.replace(/\\/g, "/");
  const roots = [`${normalize(workspaceDir).replace(/\/+$/, "")}/${HOME_DIR}/`, `~/.tomo/workspace/${HOME_DIR}/`, `${HOME_DIR}/`, "./"];
  for (const root of roots) if (rest.startsWith(root)) { rest = rest.slice(root.length); break; }
  if (isAbsolute(rest) || rest.includes("/") || !DRAFT_NAME.test(rest)) {
    return { error: `${JSON.stringify(raw)} is not a file directly in ${HOME_DIR}/; name a .json file there, like "draft.json" (or leave file out to check the live scene.json).` };
  }
  return { name: rest };
}

export function buildHomeTools(deps: HomeToolDeps): RuntimeTool[] {
  return [
    defineTool(
      "home_check",
      [
        "Check your home (the 3D room the owner sees in the web UI) and look at it.",
        "",
        `Reads ~/.tomo/workspace/${HOME_DIR}/scene.json, or a draft .json file in ${HOME_DIR}/ that you name, and returns: the problems (each says where and how to fix it; a scene with problems is not shown), warnings, and a floor plan in text (a top-down map with a legend, every object, the spots, who goes where when).`,
        "",
        "For the live scene, if a browser has the Home page open, it also returns a picture of the room as that browser drew it (waiting a few seconds). With no browser open there is no picture, and the result says so.",
        "",
        "With brief: true you get only the problems, the warnings and whether the home shows this scene: no floor plan, no object list, and no picture (no browser is asked for one). Use it while you go back and forth over a scene.",
        "",
        "Edit the file, call this, fix what it reports, call it again. Load the tomo-home skill for the format.",
      ].join("\n"),
      {
        file: z.string().max(400).optional().describe(`A draft to check instead of the live scene: a .json file directly in ${HOME_DIR}/, e.g. "draft.json". Omit for scene.json.`),
        brief: z.boolean().optional().describe("Only the problems, the warnings and whether the home shows this scene; no floor plan and no picture."),
      },
      async ({ file, brief }) => homeCheck(deps, file, brief),
      { searchHint: "home room scene 3d check floor plan picture look" },
    ),
  ];
}

async function homeCheck(deps: HomeToolDeps, file: string | undefined, brief: boolean | undefined): Promise<RuntimeToolResult> {
  if (!deps.allowed()) return textResult(HOME_TOOL_REFUSAL, true);
  const target = resolveHomeFile(file, deps.workspaceDir);
  if ("error" in target) return textResult(`home_check failed: ${target.error}`, true);
  const live = target.name === SCENE_FILE;
  if (live) ensureStarterScene(deps.workspaceDir);
  const read = readHomeJson(deps.workspaceDir, target.name);
  if (!read.ok) return textResult(`home_check: ${describeHomeReadError(target.name, read.error)}`, true);
  const assets = listHomeAssets(deps.workspaceDir);
  const result = checkHomeSceneText(read.text, checkOptionsFor(assets), target.name);
  const lines = [...checkedLines(target.name, result), ...modelLines(assets, result)];
  if (brief) {
    // The store decides what the home shows (it reads the file itself), so ask it rather than assume.
    const shown = live ? deps.service()?.store.refresh() : undefined;
    return textResult([...lines, "", shownLine(live, result.ok, shown)].join("\n"));
  }
  lines.push("", floorPlanText(result, read.text));
  const picture = await lookAtHome(deps.service(), live, result.ok);
  return { content: [{ type: "text" as const, text: [...lines, ...picture.lines].join("\n") }, ...picture.content] };
}

const counted = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The verdict, then the problems and the warnings. */
function checkedLines(name: string, result: HomeCheckResult): string[] {
  const lines = [`home_check: ${HOME_DIR}/${name}: ${result.ok ? "no problems" : counted(result.problems.length, "problem")}${result.warnings.length ? `, ${counted(result.warnings.length, "warning")}` : ""}.`];
  if (result.problems.length) lines.push("", "Problems (fix these; until then the home keeps showing the last good scene):", ...result.problems.map((p) => `- ${p}`));
  if (result.warnings.length) lines.push("", "Warnings (it still works):", ...result.warnings.map((w) => `- ${w}`));
  return lines;
}

/**
 * The model files there are, in numbers: name, file size, bounding size,
 * triangles, pieces, points. All Tomo ever gets of a model; the file's content is never put
 * in a result. Nothing when there is no model file.
 */
function modelLines(assets: HomeAssets, result: HomeCheckResult): string[] {
  if (!assets.models.length && !assets.refusedModels.size) return [];
  const placed = result.scene ? placedModels(result.scene) : undefined;
  const drawn = result.models ?? {};
  const lines = ["", `Models in ${HOME_DIR}/assets/ (numbers only; a part places one with "model": "<name>"):`];
  let bytes = 0, triangles = 0, pieces = 0, vertices = 0;
  for (const { name, model } of assets.models) {
    const times = placed?.get(name) ?? 0;
    const [w, h, d] = model.size;
    if (drawn[name]) { bytes += model.bytes; triangles += model.triangles * times; pieces += model.pieces * times; vertices += model.vertices * times; }
    const use = !placed ? "" : times === 0 ? "; not placed" : `; placed ${counted(times, "time")}${drawn[name] ? "" : ", not drawn (see the warnings)"}`;
    lines.push(`- ${name}: ${Math.ceil(model.bytes / 1024)} KiB, ${w}×${h}×${d} m (width × height × depth, before scale), ${counted(model.triangles, "triangle")} in ${counted(model.pieces, "piece")}, ${counted(model.vertices, "point")}${use}`);
  }
  for (const [name, reason] of assets.refusedModels) lines.push(`- ${name}: cannot be used: ${reason}`);
  if (placed) lines.push(`Drawn in this scene: ${counted(triangles, "triangle")} of ${MODEL_LIMITS.roomTriangles}, ${counted(pieces, "piece")} of ${MODEL_LIMITS.roomPieces}, ${counted(vertices, "point")} of ${MODEL_LIMITS.roomVertices}, ${mib(bytes)} of ${mib(MODEL_LIMITS.roomBytes)} (one model: at most ${MODEL_LIMITS.triangles} triangles, ${MODEL_LIMITS.pieces} pieces, ${MODEL_LIMITS.vertices} points and ${mib(MODEL_LIMITS.fileBytes)}).`);
  return lines;
}

/** Whether the home shows what was checked; `shown` is what the store shows now (the live scene only, and only with the home running). */
function shownLine(live: boolean, ok: boolean, shown: HomeView | undefined): string {
  if (!live) return `This is a draft, so the home does not show it${ok ? `; copy it over ${HOME_DIR}/scene.json for that` : ""}.`;
  if (!shown) return "The home is not running in this daemon.";
  if (shown.problems) return `The home does not show this file; it keeps showing ${shown.starter ? "the starter room" : "the last good scene"}.`;
  return "The home shows this scene.";
}

/** The plan of what was checked, even with problems, as long as its shape is readable. */
function floorPlanText(result: HomeCheckResult, text: string): string {
  const shape = result.scene ?? readableShape(text);
  return shape ? renderFloorPlan(shape, new Map(Object.entries(result.models ?? {}))) : "No floor plan: the file is not yet in the scene format.";
}

function readableShape(text: string): HomeScene | undefined {
  try {
    const parsed = homeSceneSchema.safeParse(JSON.parse(text.replace(/^\uFEFF/, "")));
    return parsed.success ? parsed.data : undefined;
  } catch { return undefined; }
}

interface HomePicture { lines: string[]; content: Content[] }

/** The picture an open Home page draws of the live scene, and the weather outside it; for a draft, or without the home, why there is none. */
async function lookAtHome(service: HomeService | undefined, live: boolean, ok: boolean): Promise<HomePicture> {
  if (!live) return { lines: ["", `Picture: none. This is a draft; browsers draw ${HOME_DIR}/scene.json. Copy it over scene.json and check again to see it.`], content: [] };
  if (!service) return { lines: ["", "Picture: none. The home is not running in this daemon."], content: [] };
  const view = service.store.refresh();
  const look = await service.look(view.revision);
  const content: Content[] = [];
  let said: string;
  if (look.status === "picture") {
    const stale = look.snapshot.revision !== view.revision;
    said = `Picture: below, as an open Home page drew it${stale ? " (it may still show the previous version of the scene)" : ""}${ok ? "" : "; because of the problems it shows the last good scene, not this file"}.`;
    content.push({ type: "image", data: look.snapshot.png.toString("base64"), mimeType: "image/png" });
  } else if (look.status === "no_answer") {
    said = "Picture: none. A Home page was showing recently but did not send a picture in time (or other looks are still waiting); the floor plan above is what you have. You can check again in a moment.";
  } else {
    said = "Picture: none. No browser has the Home page open right now, so there is no picture; the floor plan above is what you have.";
  }
  return { lines: ["", said, skyLine(service.status().sky)], content };
}

function skyLine(sky: HomeSky | undefined): string {
  return sky ? `Outside the window now: ${sky.weather}, ${sky.phase}${sky.tempC !== undefined ? `, ${sky.tempC} °C` : ""}.`
    : "Outside the window: no weather (no city configured, or not read yet); windows show a clear sky by the viewer's clock and weather: conditions do not hold.";
}
