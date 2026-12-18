import { z } from "zod";
import { LOCALES } from "../../../../src/i18n/locales.js";
import { ASSET_NAME, homeSceneSchema, WEATHERS } from "../../../../src/home/scene.js";
import type { HomeStatus } from "../../../../src/home/status.js";

/**
 * What an app and the embedded room page say to each other (docs/web-ui.md,
 * "Home in an app"). The page has no network: everything it draws arrives
 * here, checked, and what it lacks it asks for. A message of another version,
 * an unknown type or with an unknown field is refused, never guessed at.
 */
export const EMBED_PROTOCOL = 1;
/** A picture is at most 512 KiB (src/home/files.ts MAX_ASSET_BYTES; pinned by tests/web-home-embed.test.ts), as base64 with its prefix. */
export const MAX_PICTURE_CHARS = Math.ceil(512 * 1024 * 4 / 3) + 64;

const v = z.literal(EMBED_PROTOCOL);
const revision = z.string().min(1).max(80);
const time = z.number().finite();
const unit = z.number().min(0).max(1);

/** HomeStatus as the daemon sends it. Fields it does not know are dropped: none of them is drawn. */
export const homeStatusSchema: z.ZodType<HomeStatus> = z.object({
  working: z.boolean(),
  by: z.enum(["owner", "cron", "heartbeat", "group", "other"]).optional(),
  tool: z.enum(["shell", "files", "web", "search", "subagent", "other"]).optional(),
  subagents: z.array(z.object({ id: z.string().min(1).max(200), type: z.string().max(200).optional(), task: z.string().max(2000).optional(), fill: unit.optional() })).max(200),
  tasks: z.number().int().min(0),
  cronAt: time.optional(), nextJobAt: time.optional(),
  compacting: z.boolean(),
  fill: unit.optional(),
  trouble: z.enum(["retry", "rate_limit", "error"]).optional(),
  idleSince: time.optional(),
  pet: z.string().max(40).optional(),
  sky: z.object({ weather: z.enum(WEATHERS), phase: z.enum(["night", "dawn", "day", "dusk"]), progress: unit, tempC: time.optional() }).optional(),
  at: time,
});

/** App → page. */
export const toPageSchema = z.discriminatedUnion("type", [
  /**
   * GET /api/v1/home: a new revision builds the room again; the same one only brings the status.
   * `heardAgoMs`: how long ago the app heard the status, when it hands on one it kept (the page was loaded again).
   */
  z.object({ v, type: z.literal("room"), revision, scene: homeSceneSchema, status: homeStatusSchema, heardAgoMs: z.number().int().min(0).optional() }).strict(),
  /** A `home-status` event. */
  z.object({ v, type: z.literal("status"), status: homeStatusSchema }).strict(),
  /** A picture the page asked for (`need`); null when there is none to be had. */
  z.object({ v, type: z.literal("picture"), revision, name: z.string().regex(ASSET_NAME),
    data: z.string().max(MAX_PICTURE_CHARS).regex(/^data:image\/(?:png|jpeg|webp|svg\+xml);base64,[A-Za-z0-9+/]+={0,2}$/).nullable() }).strict(),
  /** How to draw. `insets`: the edges (CSS px) the app's own controls cover; the room is framed inside them, and drawn on under them when the owner moves it there. */
  z.object({ v, type: z.literal("display"), theme: z.enum(["light", "dark"]), locale: z.enum(LOCALES), paused: z.boolean(), reducedMotion: z.boolean(),
    maxFps: z.number().int().min(1).max(240).nullable(), stats: z.boolean(),
    insets: z.object({ top: z.number().min(0).max(2000), right: z.number().min(0).max(2000), bottom: z.number().min(0).max(2000), left: z.number().min(0).max(2000) }).strict() }).strict(),
  /** Back to the default view. */
  z.object({ v, type: z.literal("reset-view") }).strict(),
]);
export type ToPage = z.infer<typeof toPageSchema>;

/** Page → app. */
export type FromPage =
  /** Listening: send `display`, then `room`. */
  | { v: 1; type: "ready" }
  /** Draws without this picture until it arrives; asked once per revision. */
  | { v: 1; type: "need"; revision: string; name: string }
  /** The room of this revision has been drawn. */
  | { v: 1; type: "drawn"; revision: string }
  /** Whether the owner moved the view from the default. */
  | { v: 1; type: "view"; moved: boolean }
  /** Nothing can be drawn: no WebGL, or its context was lost. */
  | { v: 1; type: "failed"; reason: "webgl" | "lost" }
  /** A message was not taken (`what`: its type, if it had a known one). */
  | { v: 1; type: "refused"; what: ToPage["type"] | "unknown" }
  /** Once a second while `display.stats`: frames drawn (0: at rest), the drawing's CPU time, the longest wait between two frames, the canvas in device pixels. */
  | { v: 1; type: "stats"; fps: number; cpuMs: number; worstMs: number; width: number; height: number };

const TYPES: readonly ToPage["type"][] = ["room", "status", "picture", "display", "reset-view"];
/** The type a refused message claimed, when it is one of ours. */
export function claimedType(value: unknown): ToPage["type"] | "unknown" {
  const type = typeof value === "object" && value !== null ? (value as { type?: unknown }).type : undefined;
  return TYPES.find((known) => known === type) ?? "unknown";
}
