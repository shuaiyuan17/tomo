/** The browser takeover's part of the web protocol (src/web/takeover.ts, web/src/takeover-*.ts). */
import { z } from "zod";

/**
 * An agent asks the owner to operate one tab of its browser (src/browser-takeover/).
 * The card shows the host only, the task space's name, and the agent's one-line reason. `task`: one of the owner's tasks asked.
 */
export interface WebTakeover {
  id: string; site: string; space: string; reason: string; state: "pending" | "active"; expiresAt: number;
  requester: { kind: "owner" } | { kind: "task"; taskId: string; title?: string };
}
/** POST /takeovers/<id>/accept and /token: a one-time key for the stream, good for a short while. */
export interface WebTakeoverTicket { token: string; expiresAt: number }
/**
 * How the web side ends a takeover: `unreachable`, the bridge could not reach
 * the tab; `changed`, the space or tab under those names is no longer the one asked about.
 */
export const TAKEOVER_ENDINGS = ["done", "failed", "expired", "unreachable", "changed"] as const;
export type WebTakeoverEnding = typeof TAKEOVER_ENDINGS[number];
/** How a takeover ends from the viewer or the card. */
export const takeoverFinishSchema = z.object({ result: z.enum(["done", "failed"]) }).strict();
const takeoverPoint = { x: z.number().finite().min(0).max(100_000), y: z.number().finite().min(0).max(100_000) };
const takeoverModifiers = z.number().int().min(0).max(15);
/** What the viewer sends, in page CSS pixels. Nothing else reaches the tab. */
const takeoverInputEventSchema = z.discriminatedUnion("t", [
  z.object({ t: z.literal("mouse"), type: z.enum(["move", "down", "up"]), ...takeoverPoint, button: z.enum(["none", "left", "middle", "right"]),
    buttons: z.number().int().min(0).max(31), clickCount: z.number().int().min(0).max(3), modifiers: takeoverModifiers }).strict(),
  z.object({ t: z.literal("wheel"), ...takeoverPoint, dx: z.number().finite().min(-10_000).max(10_000), dy: z.number().finite().min(-10_000).max(10_000), modifiers: takeoverModifiers }).strict(),
  z.object({ t: z.literal("key"), type: z.enum(["down", "up"]), key: z.string().max(32), code: z.string().max(32), keyCode: z.number().int().min(0).max(255),
    text: z.string().max(8).optional(), modifiers: takeoverModifiers, location: z.number().int().min(0).max(3),
    commands: z.array(z.enum(["selectAll", "undo", "redo", "cut", "copy", "paste"])).max(2).optional() }).strict(),
  z.object({ t: z.literal("text"), text: z.string().min(1).max(10_000) }).strict(),
  z.object({ t: z.literal("compose"), text: z.string().max(1_000), start: z.number().int().min(0).max(1_000), end: z.number().int().min(0).max(1_000) }).strict(),
  z.object({ t: z.literal("dialog"), accept: z.boolean(), text: z.string().max(10_000).optional() }).strict(),
  /** The viewer lost the pointer or focus: let go of any pressed button. */
  z.object({ t: z.literal("release") }).strict(),
  /** A fresh picture (a still page sends none of its own). */
  z.object({ t: z.literal("shot") }).strict(),
  /** The owner saw where the page went (`hold`) and goes on there. */
  z.object({ t: z.literal("resume") }).strict(),
]);
export type WebTakeoverInputEvent = z.infer<typeof takeoverInputEventSchema>;
export const takeoverInputSchema = z.object({ viewer: z.string().regex(/^[A-Za-z0-9_-]{22}$/), events: z.array(takeoverInputEventSchema).min(1).max(64) }).strict();
/**
 * One event of GET /takeovers/<id>/stream. `viewer` comes first: the key input
 * must carry (a newer stream replaces this one). Frames are JPEG, `width` and
 * `height` the page's CSS size the picture shows.
 */
export type WebTakeoverEvent =
  | { type: "viewer"; viewer: string; site: string; idleMs: number; endsAt: number }
  | { type: "frame"; seq: number; jpeg: string; width: number; height: number }
  | { type: "page"; url: string; label: string; opened?: boolean }
  | { type: "visible"; visible: boolean }
  | { type: "dialog"; kind: string; message: string; defaultPrompt?: string }
  | { type: "dialog-closed" }
  /**
   * Input is held: the page went to another origin (`origin`) or the view moved
   * to another tab (`tab`). Nothing reaches the tab until the owner says go on (`resume`).
   */
  | { type: "hold"; url: string; reason: "origin" | "tab" }
  | { type: "resumed" }
  /** The tab cannot be reached any more (the bridge stopped): the takeover is ending. */
  | { type: "ended"; reason: string }
  /** Another stream took over the view (another tab or device). */
  | { type: "replaced" };
/** The daemon's answer to `takeover-accept`: what the bridge binds (stays in the web process). */
export interface WebTakeoverTarget { space: string; tab: string; spaceId: string; targetId: string; site: string }
