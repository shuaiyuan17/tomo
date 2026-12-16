import "./no-eval.js";
import { HomeStage } from "../three/stage.js";
import type { FromPage } from "./protocol.js";
import { EmbeddedRoom } from "./room.js";
import "./embed.css";

/**
 * The embedded page's entry (built into one file by vite.embed.config.ts).
 * An app calls `tomoHome.receive(message)`; the page answers through the
 * WebKit message handler `tomoHome`.
 */
declare global {
  interface Window {
    tomoHome?: { receive(message: unknown): void };
    webkit?: { messageHandlers?: Record<string, { postMessage(message: unknown): void } | undefined> };
  }
}

const box = document.getElementById("room") as HTMLDivElement;
const canvas = document.getElementById("canvas") as HTMLCanvasElement;
const tell = (message: FromPage): void => { window.webkit?.messageHandlers?.tomoHome?.postMessage(message); };

const room = new EmbeddedRoom({ page: document.body, box }, canvas, (pictures) => new HomeStage(canvas, pictures), tell);
// "ready" has been posted, not answered: the app hears it after this script has run.
window.tomoHome = { receive: (message) => room.receive(message) };
new ResizeObserver(() => room.resize()).observe(box);
room.resize();
canvas.addEventListener("webglcontextlost", (event) => { event.preventDefault(); room.lost(); });
canvas.addEventListener("dblclick", () => room.receive({ v: 1, type: "reset-view" }));
