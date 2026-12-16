import type { HomeScene } from "../../../../src/home/scene.js";
import type { HomeStatus } from "../../../../src/home/status.js";
import { cronFlashing, localizeHomeStatus, newerStatus, type LocalHomeStatus } from "../caption.js";
import { DEFAULT_BACKDROP } from "../contract.js";
import { stageSignature, stageState } from "../stage-state.js";
import type { HomeStage } from "../three/stage.js";
import { i18n } from "../../i18n/index.js"; // the built page has embed/i18n.ts here
import { claimedType, EMBED_PROTOCOL, toPageSchema, type FromPage, type ToPage } from "./protocol.js";

/**
 * The room in an app's web view: the Home page's stage, told everything by
 * the app (protocol.ts) instead of reading it from the server. It draws and
 * nothing else; words around the room are the app's.
 */

export interface RoomElements {
  /** Behind the room, edge to edge. */
  page: { className: string; style: { backgroundColor: string } };
  /** Holds the canvas, edge to edge. */
  box: { clientWidth: number; clientHeight: number };
}
type Stage = Pick<HomeStage, "setScene" | "setState" | "setBackdrop" | "setInsets" | "resize" | "redraw" | "pause" | "resume" | "invalidate" | "resetView" | "isMoved" | "maxFps" | "reducedMotion" | "onFrame" | "onView">;
export type MakeStage = (pictures: (name: string, revision: string) => Promise<string>) => Stage;

interface Waiting { resolve(url: string): void; reject(): void }

export class EmbeddedRoom {
  private readonly stage: Stage | null;
  private room: { scene: HomeScene; revision: string } | null = null;
  private status: LocalHomeStatus | undefined;
  private signature = "";
  /** Stays paused until the app has said how to draw. */
  private paused = true;
  private theme: "light" | "dark" = "light";
  private drawn = "";
  private moved = false;
  /** Pictures asked for, of the current revision only. */
  private waiting = new Map<string, Waiting>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private frames: Array<{ cpuMs: number; sinceLastMs: number }> = [];

  constructor(private readonly elements: RoomElements, private readonly canvas: { width: number; height: number }, makeStage: MakeStage,
    private readonly tell: (message: FromPage) => void, private readonly now: () => number = Date.now) {
    let stage: Stage | null = null;
    try { stage = makeStage((name, revision) => this.picture(name, revision)); } catch { /* no WebGL: said below */ }
    this.stage = stage;
    if (!stage) { this.tell({ v: EMBED_PROTOCOL, type: "failed", reason: "webgl" }); return; }
    stage.setBackdrop("clear"); // the page behind the canvas is the backdrop, under the app's controls too
    stage.pause();
    stage.onFrame = (cpuMs, sinceLastMs) => this.framed(cpuMs, sinceLastMs);
    stage.onView = () => {
      const moved = stage.isMoved();
      if (moved !== this.moved) { this.moved = moved; this.tell({ v: EMBED_PROTOCOL, type: "view", moved }); }
    };
    this.tell({ v: EMBED_PROTOCOL, type: "ready" });
  }

  /** Every message comes in here, whatever it is. */
  receive(value: unknown): void {
    const parsed = toPageSchema.safeParse(value);
    if (!parsed.success) { this.tell({ v: EMBED_PROTOCOL, type: "refused", what: claimedType(value) }); return; }
    if (this.stage) this.take(parsed.data, this.stage);
  }

  resize(): void {
    this.stage?.resize(this.elements.box.clientWidth, this.elements.box.clientHeight);
    if (this.paused) this.stage?.redraw(); // a new size clears the canvas, and the app may still show it
  }

  /** The drawing context went away: the app loads the page again. */
  lost(): void { this.tell({ v: EMBED_PROTOCOL, type: "failed", reason: "lost" }); }

  private take(message: ToPage, stage: Stage): void {
    switch (message.type) {
      case "room":
        this.hear(message.status, message.heardAgoMs);
        if (message.revision !== this.room?.revision) {
          for (const waiting of this.waiting.values()) waiting.reject();
          this.waiting.clear();
          this.room = { scene: message.scene, revision: message.revision };
          this.signature = "";
          this.applyTheme();
          stage.setScene(message.scene, message.revision);
        }
        this.evaluate();
        return;
      case "status":
        this.hear(message.status);
        this.evaluate();
        return;
      case "picture": {
        const waiting = message.revision === this.room?.revision ? this.waiting.get(message.name) : undefined;
        if (!waiting) return;
        this.waiting.delete(message.name);
        if (message.data === null) waiting.reject(); else waiting.resolve(message.data);
        return;
      }
      case "display": {
        this.theme = message.theme;
        this.applyTheme();
        if (i18n.language !== message.locale) void i18n.changeLanguage(message.locale);
        stage.maxFps = message.maxFps ?? Infinity;
        stage.reducedMotion = message.reducedMotion;
        stage.setInsets(message.insets);
        this.measure(message.stats);
        this.paused = message.paused;
        if (message.paused) { stage.pause(); stage.redraw(); } else { stage.resume(); stage.invalidate(); }
        this.evaluate();
        return;
      }
      case "reset-view": stage.resetView();
    }
  }

  private hear(status: HomeStatus, agoMs = 0): void {
    this.status = newerStatus(this.status, localizeHomeStatus(status, this.now() - agoMs));
  }

  /** Hands the stage what holds now, if it changed, and comes back when time alone may change it (never while paused). */
  private evaluate(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.room || !this.status || !this.stage || this.paused) return;
    const now = Math.max(this.now(), this.status.status.at);
    const state = stageState(this.status.status, now);
    const signature = stageSignature(state);
    if (signature !== this.signature) { this.signature = signature; this.stage.setState(state); }
    this.timer = setTimeout(() => this.evaluate(), cronFlashing(this.status.status, now) ? 1_000 : 15_000);
  }

  private applyTheme(): void {
    this.elements.page.className = this.theme;
    this.elements.page.style.backgroundColor = this.theme === "dark" ? this.room?.scene.room.backdrop ?? DEFAULT_BACKDROP : "";
  }

  private picture(name: string, revision: string): Promise<string> {
    return new Promise((resolve, reject) => {
      this.waiting.set(name, { resolve, reject: () => reject(new Error("no picture")) });
      this.tell({ v: EMBED_PROTOCOL, type: "need", revision, name });
    });
  }

  private framed(cpuMs: number, sinceLastMs: number): void {
    if (this.statsTimer) this.frames.push({ cpuMs, sinceLastMs });
    if (this.room && this.status && this.drawn !== this.room.revision) {
      this.drawn = this.room.revision;
      this.tell({ v: EMBED_PROTOCOL, type: "drawn", revision: this.drawn });
    }
  }

  private measure(on: boolean): void {
    if (on === (this.statsTimer !== null)) return;
    if (this.statsTimer) clearInterval(this.statsTimer);
    this.frames = [];
    this.statsTimer = on ? setInterval(() => {
      if (this.paused) { this.frames = []; return; }
      const frames = this.frames.splice(0);
      const tenth = (value: number) => Math.round(value * 10) / 10;
      this.tell({ v: EMBED_PROTOCOL, type: "stats", fps: frames.length, cpuMs: tenth(frames.reduce((sum, frame) => sum + frame.cpuMs, 0) / (frames.length || 1)),
        worstMs: tenth(Math.max(0, ...frames.map((frame) => frame.sinceLastMs))), width: this.canvas.width, height: this.canvas.height });
    }, 1_000) : null;
  }
}
